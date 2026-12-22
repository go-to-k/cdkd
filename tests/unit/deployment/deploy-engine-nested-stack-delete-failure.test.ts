import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { provisionResource } from '../../../src/deployment/deploy-engine/provision.js';
// Import from this leaf module: `providers/nested-stack-provider.js` pulls in every provider and
// closes an import cycle.
import { nestedStackChildFailureMessage } from '../../../src/provisioning/nested-stack-messages.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState } from '../../../src/types/state.js';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});

vi.mock('p-limit', () => ({
  default: vi.fn(() => <T>(fn: () => T) => fn()),
}));

vi.mock('../../../src/deployment/resource-deadline.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/deployment/resource-deadline.js')>()),
  withResourceDeadline: vi.fn(async (operation: () => Promise<unknown>) => operation()),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const NESTED_TYPE = 'AWS::CloudFormation::Stack';
const CHILD_FAILURE_MESSAGE = nestedStackChildFailureMessage('MyStack~Child', 1, 0, false, "cdkd state show 'MyStack~Child'");

describe('DeployEngine DELETE branch — nested stack whose child failed (#1777)', () => {
  let deleteProvider: ResourceProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    deleteProvider = {
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn().mockResolvedValue(undefined),
      getAttribute: vi.fn(),
      // Matches the real NestedStackProvider; without it the delete runs through the outer retry
      // loop.
      disableOuterRetry: true,
    } as unknown as ResourceProvider;
  });

  function makeEngine(): InstanceType<typeof DeployEngine> {
    const mockStateBackend = {
      getState: vi.fn(),
      saveState: vi.fn().mockResolvedValue('etag'),
    };
    const mockLockManager = {
      acquireLockWithRetry: vi.fn().mockResolvedValue(true),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    };
    const mockDagBuilder = {
      buildGraph: vi.fn().mockReturnValue({}),
      getExecutionLevels: vi.fn().mockReturnValue([]),
      getDirectDependencies: vi.fn().mockReturnValue([]),
    };
    const mockDiffCalculator = {
      calculateDiff: vi.fn().mockResolvedValue(new Map()),
      hasChanges: vi.fn().mockReturnValue(false),
      filterByType: vi.fn().mockReturnValue([]),
    };
    const mockProviderRegistry = {
      getProvider: vi.fn().mockReturnValue(deleteProvider),
      getProviderFor: vi.fn().mockReturnValue({ provider: deleteProvider, provisionedBy: 'sdk' }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    };
    return new DeployEngine(
      mockStateBackend as unknown as never,
      mockLockManager as unknown as never,
      mockDagBuilder as unknown as never,
      mockDiffCalculator as unknown as never,
      mockProviderRegistry as unknown as never,
      {},
      'us-east-1'
    );
  }

  async function invokeNestedDelete(
    engine: InstanceType<typeof DeployEngine>
  ): Promise<{ run: Promise<unknown>; stateResources: Record<string, unknown> }> {
    const change: ResourceChange = {
      logicalId: 'Child',
      changeType: 'DELETE',
      resourceType: NESTED_TYPE,
      currentProperties: {},
    };
    const stateResources: Record<string, unknown> = {
      Child: {
        physicalId: 'arn:cdkd-local:us-east-1:123456789012:nested-stack/MyStack/Child',
        resourceType: NESTED_TYPE,
        properties: {},
        attributes: {},
        dependencies: [],
      },
    };
    const run = provisionResource(
      engine,
      'Child',
      change,
      stateResources as Record<string, ResourceState>,
      'MyStack',
      { Resources: {} }
    );
    return { run, stateResources };
  }

  it("propagates the provider's throw — the deploy FAILS instead of recording the row deleted", async () => {
    (deleteProvider.delete as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error(CHILD_FAILURE_MESSAGE)
    );

    const { run, stateResources } = await invokeNestedDelete(makeEngine());

    const err = await run.then(
      () => undefined,
      (e: unknown) => e as Error & { cause?: unknown }
    );
    expect(err).toBeInstanceOf(Error);
    expect(err!.message).toContain('Failed to delete resource Child');
    expect(String((err!.cause as Error | undefined)?.message)).toContain(
      'Nested stack MyStack~Child failed to destroy'
    );
    expect(Object.keys(stateResources)).toEqual(['Child']);
    expect(deleteProvider.delete).toHaveBeenCalledTimes(1);
  });

  it("the message is not mistaken for the engine's already-deleted arm", async () => {
    (deleteProvider.delete as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error(CHILD_FAILURE_MESSAGE)
    );

    const { run, stateResources } = await invokeNestedDelete(makeEngine());

    await expect(run).rejects.toThrow();
    expect(Object.keys(stateResources)).toContain('Child');
  });

  it('control: an already-gone child IS swallowed and the row is dropped', async () => {
    (deleteProvider.delete as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error('Stack MyStack~Child does not exist')
    );

    const { run, stateResources } = await invokeNestedDelete(makeEngine());

    await expect(run).resolves.toBeUndefined();
    expect(Object.keys(stateResources)).toEqual([]);
  });

  it('control: a CLEAN nested-stack delete still drops the row', async () => {
    (deleteProvider.delete as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);

    const { run, stateResources } = await invokeNestedDelete(makeEngine());

    await expect(run).resolves.toBeUndefined();
    expect(Object.keys(stateResources)).toEqual([]);
  });
});
