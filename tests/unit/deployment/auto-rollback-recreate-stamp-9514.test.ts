/**
 * go-to-k/cdkd#9514: the automatic rollback re-creating a failed delete-first replacement's old
 * copy under its old id stamps the op in the journal segment it wrote, so a `cdkd rollback` after
 * a kill or a failure does not create the copy again. Driven through the engine's own
 * `performRollback`.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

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

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { performRollback } from '../../../src/deployment/deploy-engine/rollback.js';
import type { FailedOperation } from '../../../src/deployment/rollback-executor.js';
import { classifyFailedOp } from '../../../src/deployment/rollback-executor/plan/failed-ops.js';
import type { RollbackJournalSegment } from '../../../src/types/rollback-journal.js';
import { RevertWriteMarks } from '../../../src/deployment/rollback-executor/revert-write-marks.js';
import type { RollbackStepSaves } from '../../../src/deployment/deploy-engine/rollback/step-saves.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

const TOPIC = 'AWS::SNS::Topic';
const OLD = 'arn:aws:sns:us-east-1:123456789012:t-old-0001';

const record = (physicalId: string): ResourceState => ({
  physicalId,
  resourceType: TOPIC,
  properties: { DisplayName: 'v1' },
  attributes: {},
  dependencies: [],
  provisionedBy: 'sdk',
});

const failedOp = (): FailedOperation =>
  ({
    logicalId: 'T',
    changeType: 'UPDATE',
    resourceType: TOPIC,
    provisionedBy: 'sdk',
    physicalId: OLD,
    previousState: record(OLD),
    oldDeletedBeforeCreate: true,
    attemptedProperties: { DisplayName: 'v2' },
  }) as FailedOperation;

describe('the automatic rollback stamps a re-create under the old id in its journal (#9514)', () => {
  let provider: ResourceProvider;
  let segments: RollbackJournalSegment[];

  beforeEach(() => {
    provider = {
      create: vi.fn().mockResolvedValue({ physicalId: OLD, attributes: {} }),
      update: vi.fn(),
      delete: vi.fn().mockResolvedValue(undefined),
      getAttribute: vi.fn(),
    } as unknown as ResourceProvider;
    segments = [
      { runId: 'run-0', timestamp: 1, reason: 'auto-rollback-started', operations: [], failedOperations: [failedOp()] },
      { runId: 'run-1', timestamp: 2, reason: 'no-rollback-failure', operations: [], failedOperations: [failedOp()] },
      { runId: 'run-1', timestamp: 3, reason: 'auto-rollback-started', operations: [], failedOperations: [failedOp()] },
    ] as unknown as RollbackJournalSegment[];
  });

  function engine(): InstanceType<typeof DeployEngine> {
    const registry = {
      getProvider: vi.fn().mockReturnValue(provider),
      getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    };
    const stateBackend = {
      getState: vi.fn(),
      saveState: vi.fn(),
      rewriteRollbackJournalFailedOperations: vi.fn(
        async (
          _s: string,
          _r: string,
          rewrite: (op: FailedOperation, segment: RollbackJournalSegment) => FailedOperation | null
        ) => {
          for (const segment of segments) {
            segment.failedOperations = (segment.failedOperations ?? []).map(
              (op) => rewrite(op, segment)!
            );
          }
          return 1;
        }
      ),
    };
    return new DeployEngine(
      stateBackend as unknown as never,
      { acquireLockWithRetry: vi.fn(), releaseLock: vi.fn() } as unknown as never,
      { buildGraph: vi.fn(), getExecutionLevels: vi.fn(), getDirectDependencies: vi.fn() } as never,
      { calculateDiff: vi.fn(), hasChanges: vi.fn(), filterByType: vi.fn() } as never,
      registry as unknown as never,
      { eventRecorder: { runId: 'run-1', record: vi.fn() } } as never,
      'us-east-1'
    );
  }

  const steps = (state: Record<string, ResourceState>, landed = true): RollbackStepSaves => ({
    host: {},
    stackName: 'MyStack',
    reverts: new RevertWriteMarks([], state),
    save: vi.fn(async () => landed),
  });

  const previousState = (): StackState =>
    ({
      version: 8,
      stackName: 'MyStack',
      region: 'us-east-1',
      resources: { T: record(OLD) },
      outputs: {},
      lastModified: 1,
    }) as unknown as StackState;

  it('stamps its own segment and the op the engine holds, and a later rollback skips it', async () => {
    const held = failedOp();
    const state = { T: record(OLD) };
    const stepSaves = steps(state);
    await performRollback(engine().rollbackDeps(), [], state, 'MyStack', previousState(), [held], [], undefined, true, stepSaves);
    expect(provider.create).toHaveBeenCalledTimes(1);
    expect(stepSaves.save).toHaveBeenCalled();
    expect(segments.map((s) => s.failedOperations?.[0]?.recreatedPhysicalId)).toEqual([
      undefined,
      undefined,
      OLD,
    ]);
    expect(held.recreatedPhysicalId).toBe(OLD);
    expect(classifyFailedOp(segments[2]!.failedOperations![0]!, state)).toBe('skip-failed-noop');
  });

  for (const [name, landed, withSteps] of [
    ['the step save did not land', false, true],
    ['the rollback saves no step', true, false],
  ] as const) {
    it(`stamps nothing when ${name}`, async () => {
      const state = { T: record(OLD) };
      const deps = engine().rollbackDeps();
      const held = failedOp();
      await performRollback(deps, [], state, 'MyStack', previousState(), [held], [], undefined, true, withSteps ? steps(state, landed) : undefined);
      expect(provider.create).toHaveBeenCalledTimes(1);
      expect(held.recreatedPhysicalId).toBeUndefined();
      expect(vi.mocked(deps.stateBackend.rewriteRollbackJournalFailedOperations)).not.toHaveBeenCalled();
    });
  }

  it('writes nothing when its journal segment was not written', async () => {
    const deps = engine().rollbackDeps();
    const state = { T: record(OLD) };
    await performRollback(deps, [], state, 'MyStack', previousState(), [failedOp()], [], undefined, false, steps(state));
    expect(provider.create).toHaveBeenCalledTimes(1);
    expect(vi.mocked(deps.stateBackend.rewriteRollbackJournalFailedOperations)).not.toHaveBeenCalled();
  });

  it('writes nothing for a re-create under a new id', async () => {
    vi.mocked(provider.create).mockResolvedValue({ physicalId: `${OLD}-2`, attributes: {} });
    const deps = engine().rollbackDeps();
    const state = { T: record(OLD) };
    await performRollback(deps, [], state, 'MyStack', previousState(), [failedOp()], [], undefined, true, steps(state));
    expect(vi.mocked(deps.stateBackend.rewriteRollbackJournalFailedOperations)).not.toHaveBeenCalled();
  });
});
