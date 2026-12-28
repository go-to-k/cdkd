/**
 * go-to-k/cdkd#9452: the automatic rollback reversing a completed replacement stamps the op in the
 * journal segment it wrote once the step's save landed, so a `cdkd rollback` after a kill still
 * knows the new copy it deleted. Driven through the engine's own `performRollback`.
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
import type { CompletedOperation } from '../../../src/deployment/rollback-executor.js';
import type { RollbackJournalSegment } from '../../../src/types/rollback-journal.js';
import { RevertWriteMarks } from '../../../src/deployment/rollback-executor/revert-write-marks.js';
import type { RollbackStepSaves } from '../../../src/deployment/deploy-engine/rollback/step-saves.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

const TOPIC = 'AWS::SNS::Topic';

const record = (physicalId: string): ResourceState => ({
  physicalId,
  resourceType: TOPIC,
  properties: { DisplayName: physicalId },
  attributes: {},
  dependencies: [],
  provisionedBy: 'sdk',
});

const completedOp = (): CompletedOperation => ({
  logicalId: 'T',
  changeType: 'UPDATE',
  resourceType: TOPIC,
  provisionedBy: 'sdk',
  physicalId: 't-new',
  properties: { DisplayName: 't-new' },
  previousState: record('t-old'),
  oldResourceRetained: false,
});

describe('the automatic rollback stamps a finished reversal in its journal (#9452)', () => {
  let provider: ResourceProvider;
  let segments: RollbackJournalSegment[];

  beforeEach(() => {
    provider = {
      create: vi.fn().mockResolvedValue({ physicalId: 't-old', attributes: {} }),
      update: vi.fn(),
      delete: vi.fn().mockResolvedValue(undefined),
      getAttribute: vi.fn(),
    } as unknown as ResourceProvider;
    segments = [
      { runId: 'run-0', timestamp: 1, reason: 'auto-rollback-started', operations: [completedOp()] },
      { runId: 'run-1', timestamp: 2, reason: 'no-rollback-failure', operations: [completedOp()] },
      { runId: 'run-1', timestamp: 3, reason: 'auto-rollback-started', operations: [completedOp()] },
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
      rewriteRollbackJournalOperations: vi.fn(
        async (
          _s: string,
          _r: string,
          rewrite: (op: CompletedOperation, segment: RollbackJournalSegment) => CompletedOperation
        ) => {
          for (const segment of segments) {
            segment.operations = segment.operations.map((op) => rewrite(op, segment));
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
      resources: { T: record('t-old') },
      outputs: {},
      lastModified: 1,
    }) as unknown as StackState;

  it('stamps its own segment and the op the engine holds', async () => {
    const held = completedOp();
    const state = { T: record('t-new') };
    await performRollback(engine().rollbackDeps(), [held], state, 'MyStack', previousState(), [], [], undefined, true, steps(state));
    expect(state.T.physicalId).toBe('t-old');
    expect(segments.map((s) => s.operations[0]?.reversal?.newCopy)).toEqual([undefined, undefined, 'deleted']);
    expect(held.reversal).toEqual({
      newCopy: 'deleted',
      newCopyId: 't-new',
      oldCopy: 'recreated',
      newCopyDeleted: 'after',
    });
  });

  it('records the landed delete although the save after it did not land (#9579)', async () => {
    const held = completedOp();
    const state = { T: record('t-new') };
    const step = steps(state);
    // Every save after the delete is sent fails.
    const deleted = (): boolean => vi.mocked(provider.delete).mock.calls.length > 0;
    let failedAfter = 0;
    step.save = vi.fn(async () => {
      if (!deleted()) return true;
      failedAfter++;
      return false;
    });
    await performRollback(engine().rollbackDeps(), [held], state, 'MyStack', previousState(), [], [], undefined, true, step);
    expect(deleted()).toBe(true);
    expect(failedAfter).toBeGreaterThan(0);
    expect(segments[2]!.operations[0]?.reversal).toMatchObject({ newCopy: 'deleted', newCopyDeleted: 'after' });
  });

  for (const [name, landed, withSteps, journaled] of [
    ['the step save did not land', false, true, true],
    ['the rollback saves no step', true, false, true],
    ['its journal segment was not written', true, true, false],
  ] as const) {
    it(`stamps nothing when ${name}`, async () => {
      const state = { T: record('t-new') };
      const deps = engine().rollbackDeps();
      const held = completedOp();
      await performRollback(deps, [held], state, 'MyStack', previousState(), [], [], undefined, journaled, withSteps ? steps(state, landed) : undefined);
      expect(provider.create).toHaveBeenCalledTimes(1);
      expect(vi.mocked(deps.stateBackend.rewriteRollbackJournalOperations)).not.toHaveBeenCalled();
      expect(segments.every((s) => s.operations[0]?.reversal === undefined)).toBe(true);
    });
  }
});
