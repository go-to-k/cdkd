/**
 * Mocks copied from deploy-engine-parameter-refusal.test.ts.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState, StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';

const logged = vi.hoisted(() => [] as string[]);
// No real AWS client: the create-only DescribeType prefetch reads the
// process-global client factory (see _inert-cloudformation-client.ts).
vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('./_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);

vi.mock('../../../src/utils/logger.js', () => {
  const record = (...args: unknown[]): void => {
    logged.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  };
  const fns = {
    debug: vi.fn(record),
    info: vi.fn(record),
    warn: vi.fn(record),
    error: vi.fn(record),
    child: () => fns,
  };
  return { getLogger: () => fns };
});

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  IntrinsicFunctionResolver: vi.fn(() => ({
    getPhysicalIdFallbackCount: vi.fn().mockReturnValue(0),
    resetPhysicalIdFallbackCount: vi.fn(),
    resolve: vi.fn().mockImplementation((props: unknown) => Promise.resolve(props)),
    resolveParameters: vi.fn().mockReturnValue({}),
    evaluateConditions: vi.fn().mockResolvedValue({}),
  })),
}));

// Issue #3468 (orphan adoption runs AFTER the deploy-start stamp): the real
// planner unless a test installs its own.
const orphanPlanOverride = vi.hoisted(() => ({ plan: undefined as unknown }));
vi.mock('../../../src/deployment/orphan-adoption.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>();
  return {
    ...original,
    planOrphanAdoption: (...args: unknown[]) =>
      orphanPlanOverride.plan !== undefined
        ? Promise.resolve(orphanPlanOverride.plan)
        : (original['planOrphanAdoption'] as (...a: unknown[]) => unknown)(...args),
  };
});

vi.mock('p-limit', () => ({
  default: vi.fn(() => <T>(fn: () => T) => fn()),
}));

import { getStackRecords } from '../../../src/deployment/stack-records-scope.js';

/**
 * go-to-k/cdkd#7784: execute.ts wires the deploy's records view to the
 * engine's pending observed captures, so a delete-time detach
 * (`recordObservedDropped`, a stage's canary on its deployment's refused
 * delete) of a record UPDATED in the same deploy also drops the key from that
 * record's pending readback. The readback was taken before the detach; without
 * the wiring the drain installs the detached value back into the baseline.
 */
describe('DeployEngine - a detach drops the key from a pending readback (#7784)', () => {
  const stackName = 'pending-drop-stack';

  it('the saved baseline of an updated record lacks the key a later delete detached', async () => {
    logged.length = 0;
    const provider = {
      create: vi.fn(),
      update: vi.fn(async (_l: string, physicalId: string) => ({ physicalId, wasReplaced: false })),
      delete: vi.fn(async (logicalId: string) => {
        // What stage-referent-detach.ts does once it detached the live value.
        if (logicalId === 'Gone') getStackRecords()?.recordObservedDropped?.('Holder', 'Held');
      }),
      getAttribute: vi.fn(),
      readCurrentState: vi.fn(async () => ({ Held: 'gone-referent', Kept: 1 })),
    };
    const state: StackState = {
      version: STATE_SCHEMA_VERSION_CURRENT,
      region: 'us-east-1',
      stackName,
      resources: {
        Holder: {
          physicalId: 'phys-holder',
          resourceType: 'AWS::SQS::Queue',
          properties: { QueueName: 'q', DelaySeconds: 1 },
          observedProperties: { Held: 'gone-referent', Kept: 1 },
        },
        Gone: { physicalId: 'phys-gone', resourceType: 'AWS::SNS::Topic', properties: {} },
      },
      outputs: {},
      lastModified: 0,
    };
    const stateBackend = {
      getState: vi.fn().mockResolvedValue({ state, etag: 'etag-old' }),
      saveState: vi.fn().mockResolvedValue('etag-new'),
    };
    const changes = new Map<string, ResourceChange>([
      [
        'Holder',
        {
          logicalId: 'Holder',
          changeType: 'UPDATE',
          resourceType: 'AWS::SQS::Queue',
          desiredProperties: { QueueName: 'q', DelaySeconds: 2 },
          currentProperties: { QueueName: 'q', DelaySeconds: 1 },
        } as unknown as ResourceChange,
      ],
      [
        'Gone',
        {
          logicalId: 'Gone',
          changeType: 'DELETE',
          resourceType: 'AWS::SNS::Topic',
          currentProperties: {},
        } as unknown as ResourceChange,
      ],
    ]);
    const engine = new DeployEngine(
      stateBackend as never,
      {
        acquireLockWithRetry: vi.fn().mockResolvedValue(true),
        releaseLock: vi.fn().mockResolvedValue(undefined),
      } as never,
      {
        buildGraph: vi.fn().mockReturnValue({}),
        getExecutionLevels: vi.fn().mockReturnValue([['Holder']]),
        getDirectDependencies: vi.fn().mockReturnValue([]),
      } as never,
      {
        calculateDiff: vi.fn().mockResolvedValue(changes),
        hasChanges: vi.fn().mockReturnValue(true),
        filterByType: vi.fn((c: Map<string, ResourceChange>, type: string) =>
          Array.from(c.values()).filter((x) => x.changeType === type)
        ),
      } as never,
      {
        getProvider: vi.fn().mockReturnValue(provider),
        getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' }),
        getRegisteredTypes: vi.fn().mockReturnValue([]),
        validateResourceTypes: vi.fn(),
        validateResourceProperties: vi.fn(),
      } as never,
      { dryRun: false, captureObservedState: true },
      'us-east-1'
    );
    const template = {
      Resources: {
        Holder: { Type: 'AWS::SQS::Queue', Properties: { QueueName: 'q', DelaySeconds: 2 } },
      },
    } as unknown as CloudFormationTemplate;

    await engine.deploy(stackName, template);

    expect(provider.update).toHaveBeenCalledTimes(1);
    expect(provider.delete).toHaveBeenCalledWith('Gone', 'phys-gone', 'AWS::SNS::Topic', expect.anything(), expect.anything());
    const saved = stateBackend.saveState.mock.calls.at(-1)![2] as StackState;
    expect(saved.resources['Gone']).toBeUndefined();
    // The readback landed (the capture ran), minus the detached key.
    expect(saved.resources['Holder']!.observedProperties).toEqual({ Kept: 1 });
  });
});
