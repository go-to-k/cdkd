import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { provisionResource } from '../../../src/deployment/deploy-engine/provision.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState as StateRecord } from '../../../src/types/state.js';

const STATEFUL_TYPE = 'AWS::S3::Bucket';
const PARENT_STACK = 'MyStack';
/**
 * Written out, not derived, to pin the child name shape NestedStackProvider.deriveChildStackName
 * builds.
 */
const CHILD_STACK = 'MyStack~Child';
const SHARED_LOGICAL_ID = 'MyBucket';

describe('recreate targets apply only to the stack they were validated against (#2567)', () => {
  let provider: ResourceProvider;

  beforeEach(() => {
    provider = {
      create: vi.fn().mockResolvedValue({ physicalId: 'new-pid', attributes: {} }),
      update: vi.fn().mockResolvedValue({ physicalId: 'old-name' }),
      delete: vi.fn().mockResolvedValue(undefined),
      getAttribute: vi.fn(),
      // Single-shot: the outer retry loop would obscure which arm was taken.
      disableOuterRetry: true,
    } as unknown as ResourceProvider;
  });

  function makeEngine(opts: {
    targetsStack: string;
    direction: 'to-cc-api' | 'to-sdk';
  }): InstanceType<typeof DeployEngine> {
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
        recreateTargets: {
          stackName: opts.targetsStack,
          viaCcApi:
            opts.direction === 'to-cc-api' ? new Set([SHARED_LOGICAL_ID]) : new Set<string>(),
          viaSdkProvider:
            opts.direction === 'to-sdk' ? new Set([SHARED_LOGICAL_ID]) : new Set<string>(),
        },
      },
      'us-east-1'
    );
  }

  function provisionOf(engine: InstanceType<typeof DeployEngine>) {
    return (
      logicalId: string,
      change: ResourceChange,
      stateResources: Record<string, unknown>,
      stackName: string,
      template: CloudFormationTemplate
    ) =>
      provisionResource(
        engine,
        logicalId,
        change,
        stateResources as unknown as Record<string, StateRecord>,
        stackName,
        template
      );
  }

  let recordExtra: Record<string, unknown> = {};
  // provisionedBy must be a value the CLI pre-flight accepts for the recreate direction.
  function stateFor(direction: 'to-cc-api' | 'to-sdk'): Record<string, StateRecord> {
    return {
      [SHARED_LOGICAL_ID]: {
        physicalId: 'old-name',
        resourceType: STATEFUL_TYPE,
        properties: { BucketName: 'old-name', VersioningConfiguration: { Status: 'Suspended' } },
        attributes: {},
        dependencies: [],
        provisionedBy: direction === 'to-cc-api' ? 'sdk' : 'cc-api',
        ...recordExtra,
      } as unknown as StateRecord,
    };
  }

  async function invokeInPlaceUpdate(
    engine: InstanceType<typeof DeployEngine>,
    stackName: string,
    direction: 'to-cc-api' | 'to-sdk'
  ): Promise<unknown> {
    const change: ResourceChange = {
      logicalId: SHARED_LOGICAL_ID,
      changeType: 'UPDATE',
      resourceType: STATEFUL_TYPE,
      currentProperties: { BucketName: 'old-name', VersioningConfiguration: { Status: 'Suspended' } },
      desiredProperties: { BucketName: 'old-name', VersioningConfiguration: { Status: 'Enabled' } },
      propertyChanges: [
        {
          path: 'VersioningConfiguration.Status',
          oldValue: 'Suspended',
          newValue: 'Enabled',
          requiresReplacement: false,
        },
      ],
    } as unknown as ResourceChange;
    return provisionOf(engine)(SHARED_LOGICAL_ID, change, stateFor(direction), stackName, {
      Resources: {
        [SHARED_LOGICAL_ID]: {
          Type: STATEFUL_TYPE,
          Properties: { BucketName: 'old-name', VersioningConfiguration: { Status: 'Enabled' } },
        },
      },
    });
  }

  async function invokeStatefulReplacement(
    engine: InstanceType<typeof DeployEngine>,
    stackName: string,
    direction: 'to-cc-api' | 'to-sdk'
  ): Promise<unknown> {
    const change: ResourceChange = {
      logicalId: SHARED_LOGICAL_ID,
      changeType: 'UPDATE',
      resourceType: STATEFUL_TYPE,
      currentProperties: { BucketName: 'old-name' },
      desiredProperties: { BucketName: 'new-name' },
      propertyChanges: [
        {
          path: 'BucketName',
          requiresReplacement: true,
          oldValue: 'old-name',
          newValue: 'new-name',
        },
      ],
    } as unknown as ResourceChange;
    return provisionOf(engine)(SHARED_LOGICAL_ID, change, stateFor(direction), stackName, {
      Resources: {
        [SHARED_LOGICAL_ID]: { Type: STATEFUL_TYPE, Properties: { BucketName: 'new-name' } },
      },
    });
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

  for (const direction of ['to-cc-api', 'to-sdk'] as const) {
    const flag =
      direction === 'to-cc-api' ? '--recreate-via-cc-api' : '--recreate-via-sdk-provider';

    it(`${flag}: an in-place update in the VALIDATED stack is forced to a destroy + recreate`, async () => {
      const engine = makeEngine({ targetsStack: PARENT_STACK, direction });
      await invokeInPlaceUpdate(engine, PARENT_STACK, direction);
      expect(provider.delete).toHaveBeenCalled();
      expect(provider.create).toHaveBeenCalled();
      expect(provider.update).not.toHaveBeenCalled();
      expect((provider.delete as ReturnType<typeof vi.fn>).mock.calls[0]?.[4]).toEqual(
        expect.objectContaining({ deletionPolicy: 'Delete' })
      );
    });

    it(`${flag}: the recreate delete carries the record's noEchoLeaves (go-to-k/cdkd#4043)`, async () => {
      recordExtra = {
        noEchoLeaves: [['VersioningConfiguration', 'Status']],
        typedPayloadLeaves: [['Count']],
      };
      try {
        const engine = makeEngine({ targetsStack: PARENT_STACK, direction });
        await invokeInPlaceUpdate(engine, PARENT_STACK, direction);
        expect((provider.delete as ReturnType<typeof vi.fn>).mock.calls[0]?.[4]).toEqual(
          expect.objectContaining({
            recordedNoEchoLeaves: [['VersioningConfiguration', 'Status']],
            recordedTypedPayloadLeaves: [['Count']],
          })
        );
      } finally {
        recordExtra = {};
      }
    });

    it(`${flag}: the SAME id in a nested CHILD stack is not a target — the update stays in place`, async () => {
      const engine = makeEngine({ targetsStack: PARENT_STACK, direction });
      await invokeInPlaceUpdate(engine, CHILD_STACK, direction);
      expect(provider.delete).not.toHaveBeenCalled();
      expect(provider.create).not.toHaveBeenCalled();
      expect(provider.update).toHaveBeenCalled();
    });

    it(`${flag}: the stateful guard is exempted in the VALIDATED stack`, async () => {
      const engine = makeEngine({ targetsStack: PARENT_STACK, direction });
      await invokeStatefulReplacement(engine, PARENT_STACK, direction);
      expect(provider.delete).toHaveBeenCalled();
      expect(provider.create).toHaveBeenCalled();
    });

    it(`${flag}: the stateful guard is BACK IN FORCE for the same id in a nested CHILD stack`, async () => {
      const engine = makeEngine({ targetsStack: PARENT_STACK, direction });
      const err = await invokeStatefulReplacement(engine, CHILD_STACK, direction).then(
        () => undefined,
        (e: unknown) => e
      );
      expect(err, 'the child stateful replacement did not throw').toBeDefined();
      // Read the cause chain: the refusal is wrapped in ProvisioningError.
      expect(chainText(err)).toMatch(/force-stateful-recreation/);
      expect(provider.delete).not.toHaveBeenCalled();
    });
  }

  it('a target set naming a DIFFERENT top-level stack is ignored too (not a nested-only guard)', async () => {
    const engine = makeEngine({ targetsStack: PARENT_STACK, direction: 'to-cc-api' });
    await invokeInPlaceUpdate(engine, 'SomeOtherStack', 'to-cc-api');
    expect(provider.delete).not.toHaveBeenCalled();
    expect(provider.update).toHaveBeenCalled();
  });
});
