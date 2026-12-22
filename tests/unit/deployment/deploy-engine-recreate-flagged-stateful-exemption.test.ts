import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { provisionResource } from '../../../src/deployment/deploy-engine/provision.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState as StateRecord } from '../../../src/types/state.js';

const STATEFUL_TYPE = 'AWS::S3::Bucket';
const STACK_NAME = 'MyStack';

describe('the property-driven stateful guard exempts a --recreate-via-* target (#2554)', () => {
  let provider: ResourceProvider;

  beforeEach(() => {
    provider = {
      create: vi.fn().mockResolvedValue({ physicalId: 'new-pid', attributes: {} }),
      update: vi.fn().mockResolvedValue({ physicalId: 'old-pid' }),
      delete: vi.fn().mockResolvedValue(undefined),
      getAttribute: vi.fn(),
      // Single-shot: the outer retry loop would obscure which arm was taken.
      disableOuterRetry: true,
    } as unknown as ResourceProvider;
  });

  function makeEngine(
    opts: { recreateViaCcApi?: boolean; recreateViaSdkProvider?: boolean } = {}
  ): InstanceType<typeof DeployEngine> {
    const mockStateBackend = { getState: vi.fn(), saveState: vi.fn().mockResolvedValue('etag') };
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
      ccRouteUnavailableReason: vi.fn().mockReturnValue(undefined),
    };
    return new DeployEngine(
      mockStateBackend as unknown as never,
      mockLockManager as unknown as never,
      mockDagBuilder as unknown as never,
      mockDiffCalculator as unknown as never,
      mockProviderRegistry as unknown as never,
      {
        ...((opts.recreateViaCcApi === true || opts.recreateViaSdkProvider === true) && {
          recreateTargets: {
            stackName: STACK_NAME,
            viaCcApi: opts.recreateViaCcApi === true ? new Set(['MyBucket']) : new Set<string>(),
            viaSdkProvider:
              opts.recreateViaSdkProvider === true ? new Set(['MyBucket']) : new Set<string>(),
          },
        }),
      },
      'us-east-1'
    );
  }

  function provisionOf(engine: InstanceType<typeof DeployEngine>) {
    return (
      logicalId: string,
      change: ResourceChange,
      stateResources: Record<string, StateRecord>,
      stackName: string,
      template: CloudFormationTemplate,
      parameterValues?: Record<string, unknown>,
      conditions?: Record<string, boolean>,
      counts?: Parameters<typeof provisionResource>[8]
    ) =>
      provisionResource(
        engine,
        logicalId,
        change,
        stateResources,
        stackName,
        template,
        parameterValues,
        conditions,
        counts
      );
  }

  async function invokeReplacement(engine: InstanceType<typeof DeployEngine>): Promise<unknown> {
    const change: ResourceChange = {
      logicalId: 'MyBucket',
      changeType: 'UPDATE',
      resourceType: STATEFUL_TYPE,
      currentProperties: { BucketName: 'old-name' },
      desiredProperties: { BucketName: 'new-name' },
      propertyChanges: [
        { path: 'BucketName', requiresReplacement: true, oldValue: 'old-name', newValue: 'new-name' },
      ],
    } as unknown as ResourceChange;
    const stateResources: Record<string, StateRecord> = {
      MyBucket: {
        physicalId: 'old-name',
        resourceType: STATEFUL_TYPE,
        properties: { BucketName: 'old-name' },
        attributes: {},
        dependencies: [],
        provisionedBy: 'sdk',
      },
    };
    return provisionOf(engine)(
      'MyBucket',
      change,
      stateResources,
      STACK_NAME,
      { Resources: { MyBucket: { Type: STATEFUL_TYPE, Properties: { BucketName: 'new-name' } } } },
      undefined,
      undefined,
      undefined
    );
  }

  function chainText(e: unknown): string {
    const parts: string[] = [];
    let cur: unknown = e;
    for (let i = 0; i < 10 && cur != null; i++) {
      if (cur instanceof Error) parts.push(cur.message);
      cur = (cur as { cause?: unknown }).cause;
    }
    return parts.join('\n');
  }

  it('REFUSES an unflagged stateful property-driven replacement', async () => {
    const engine = makeEngine();
    // Read the cause chain: the refusal is wrapped in ProvisioningError.
    const err = await invokeReplacement(engine).then(
      () => undefined,
      (e: unknown) => e
    );
    expect(err, 'the unflagged stateful replacement did not throw').toBeDefined();
    expect(chainText(err)).toMatch(/force-stateful-recreation/);
    expect(provider.delete).not.toHaveBeenCalled();
  });

  for (const direction of ['recreateViaCcApi', 'recreateViaSdkProvider'] as const) {
    it(`PROCEEDS when the same resource is a --${
      direction === 'recreateViaCcApi' ? 'recreate-via-cc-api' : 'recreate-via-sdk-provider'
    } target — the pre-flight already validated it`, async () => {
      const engine = makeEngine({ [direction]: true });
      await invokeReplacement(engine);
      expect(provider.delete).toHaveBeenCalledTimes(1);
      expect(provider.create).toHaveBeenCalledTimes(1);
      expect(provider.delete).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.objectContaining({ forceDataDelete: false })
      );
      expect(vi.mocked(provider.delete).mock.calls[0]![4]).not.toHaveProperty(
        'stackHoldersStillAttached'
      );
    });
  }
});
