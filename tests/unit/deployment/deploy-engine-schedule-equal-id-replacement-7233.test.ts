import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { provisionResource } from '../../../src/deployment/deploy-engine/provision.js';
import type { CloudFormationTemplate, ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceChange } from '../../../src/types/state.js';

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

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  IntrinsicFunctionResolver: vi.fn(() => ({
    getPhysicalIdFallbackCount: vi.fn().mockReturnValue(0),
    resetPhysicalIdFallbackCount: vi.fn(),
    resolve: vi.fn().mockImplementation((value: unknown) => Promise.resolve(value)),
    resolveParameters: vi.fn().mockReturnValue({}),
    evaluateConditions: vi.fn().mockResolvedValue({}),
  })),
}));

vi.mock('../../../src/deployment/resource-deadline.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/deployment/resource-deadline.js')>()),
  withResourceDeadline: vi.fn(async (operation: () => Promise<unknown>) => operation()),
}));

type StateRecord = {
  physicalId: string;
  resourceType: string;
  properties: Record<string, unknown>;
  attributes: Record<string, unknown>;
  dependencies: string[];
  provisionedBy?: 'sdk' | 'cc-api';
};

/**
 * go-to-k/cdkd#7233: a schedule's id is its bare Name, scoped by a group the id
 * does not carry, so a forward create-first replacement moving it to another
 * group (g1 -> g2) creates a NEW schedule under the old id. The engine keeps
 * it and deletes the old schedule through the old record (its own group), as
 * CloudFormation does; under UpdateReplacePolicy: Retain it keeps the old
 * schedule, where it used to refuse the move as a name-idempotent create.
 */
describe('DeployEngine — an equal AWS::Scheduler::Schedule id in another group (go-to-k/cdkd#7233)', () => {
  const TYPE = 'AWS::Scheduler::Schedule';
  const ID = 'nightly';
  const base = { Name: ID, ScheduleExpression: 'rate(1 day)', FlexibleTimeWindow: { Mode: 'OFF' } };
  const OLD = { ...base, GroupName: 'group-one' };
  const NEW = { ...base, GroupName: 'group-two' };

  let provider: ResourceProvider;
  let callOrder: string[];

  beforeEach(() => {
    callOrder = [];
    provider = {
      create: vi.fn().mockImplementation(async () => {
        callOrder.push('create');
        return { physicalId: ID, attributes: {} };
      }),
      update: vi.fn(),
      delete: vi.fn().mockImplementation(async () => {
        callOrder.push('delete');
      }),
      getAttribute: vi.fn(),
    };
  });

  function makeEngine(): InstanceType<typeof DeployEngine> {
    const mockStateBackend = { getState: vi.fn(), saveState: vi.fn().mockResolvedValue('etag-2') };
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
      calculateDiff: vi.fn().mockResolvedValue(new Map<string, ResourceChange>()),
      hasChanges: vi.fn().mockReturnValue(false),
      filterByType: vi.fn().mockReturnValue([]),
    };
    const mockProviderRegistry = {
      getProvider: vi.fn().mockReturnValue(provider),
      getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' as const }),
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

  async function invokeProvision(
    oldProps: Record<string, unknown>,
    newProps: Record<string, unknown>,
    changedPath: string,
    retain = false
  ): Promise<Record<string, StateRecord>> {
    const change: ResourceChange = {
      logicalId: 'Schedule',
      changeType: 'UPDATE',
      resourceType: TYPE,
      currentProperties: oldProps,
      desiredProperties: newProps,
      propertyChanges: [
        {
          path: changedPath,
          oldValue: oldProps[changedPath],
          newValue: newProps[changedPath],
          requiresReplacement: true,
        },
      ],
    };
    const stateResources: Record<string, StateRecord> = {
      Schedule: {
        physicalId: ID,
        resourceType: TYPE,
        properties: oldProps,
        attributes: {},
        dependencies: [],
        provisionedBy: 'sdk',
      },
    };
    const template: CloudFormationTemplate = {
      Resources: {
        Schedule: { Type: TYPE, Properties: newProps, ...(retain && { UpdateReplacePolicy: 'Retain' }) },
      },
    };
    await provisionResource(makeEngine(), 'Schedule', change, stateResources, 'MyStack', template);
    return stateResources;
  }

  const codeOf = (err: unknown): string | undefined => {
    const e = err as { code?: string; cause?: { code?: string } } | null;
    return e?.cause?.code ?? e?.code;
  };

  it('creates the schedule in the new group and deletes the old one from the OLD group', async () => {
    const state = await invokeProvision(OLD, NEW, 'GroupName');

    expect(callOrder).toEqual(['create', 'delete']);
    expect((provider.create as ReturnType<typeof vi.fn>).mock.calls[0]![2]).toMatchObject({ GroupName: 'group-two' });
    expect(provider.delete).toHaveBeenCalledWith('Schedule', ID, TYPE, OLD, expect.anything());
    expect(state['Schedule']!.properties).toEqual(NEW);
  });

  it('under UpdateReplacePolicy: Retain, creates in the new group and keeps the old schedule, with no refusal', async () => {
    const state = await invokeProvision(OLD, NEW, 'GroupName', true);

    expect(callOrder).toEqual(['create']);
    expect((provider.create as ReturnType<typeof vi.fn>).mock.calls[0]![2]).toMatchObject({ GroupName: 'group-two' });
    expect(provider.delete).not.toHaveBeenCalled();
    expect(state['Schedule']!.properties).toEqual(NEW);
  });

  it.each([false, true])('CONTROL: the same group keeps the name-idempotent refusal (Retain: %s)', async (retain) => {
    const err = await invokeProvision(
      { ...OLD, Description: 'a' },
      { ...OLD, Description: 'b' },
      'Description',
      retain
    ).then(
      () => null,
      (e: unknown) => e
    );

    expect(codeOf(err)).toBe('NAMED_REPLACEMENT_IDEMPOTENT_CREATE');
    expect(provider.delete).not.toHaveBeenCalled();
  });
});
