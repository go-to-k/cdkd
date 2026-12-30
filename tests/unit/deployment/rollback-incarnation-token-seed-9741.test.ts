/**
 * go-to-k/cdkd#9741: what a run seeds from the journal and from its own re-creates. A link vouches
 * only for the record carrying the token its re-create minted, whatever a journal write reported;
 * an older cdkd's `recreatedCopies` is named in a warning, never trusted. The automatic rollback's
 * own re-create mints the token too, and evidence it fails to save leaves only a safe skip.
 */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = { setLevel: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => fns };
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

import {
  loadSegmentMoves,
  recreatedCopiesSaver,
  replayMovesOf,
  type RevisionMoves,
} from '../../../src/deployment/rollback-executor/revision-readers.js';
import { classifyRollbackOp } from '../../../src/deployment/rollback-executor/plan.js';
import { withRecreatedId } from '../../../src/deployment/rollback-executor/plan/classify.js';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { performRollback } from '../../../src/deployment/deploy-engine/rollback.js';
import { RevertWriteMarks } from '../../../src/deployment/rollback-executor/revert-write-marks.js';
import type { RollbackStepSaves } from '../../../src/deployment/deploy-engine/rollback/step-saves.js';
import type { CompletedOperation, FailedOperation } from '../../../src/deployment/rollback-executor.js';
import type { RollbackJournalSegment } from '../../../src/types/rollback-journal.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

const TOPIC = 'AWS::SNS::Topic';
const rec = (physicalId: string, token?: string): ResourceState =>
  ({
    physicalId,
    resourceType: TOPIC,
    properties: { DisplayName: 'v1' },
    attributes: {},
    dependencies: [],
    provisionedBy: 'sdk',
    ...(token !== undefined && { incarnation: { id: physicalId, token } }),
  }) as ResourceState;
const seg = (extra: Partial<RollbackJournalSegment> = {}): RollbackJournalSegment =>
  ({ runId: 'r', timestamp: 1, reason: 'no-rollback-failure', initialDeploy: false, operations: [], ...extra }) as RollbackJournalSegment;
const silent = { warn: () => undefined };

/** A run whose reversal re-created `from`'s copy of T as `to`, with the record the re-create wrote. */
function ranRecreate(from: string, to: string, token: string, prevToken?: string) {
  const moves: RevisionMoves = new Map();
  const view = replayMovesOf(moves);
  const state = { T: rec(to, token) };
  view.noteRecreated?.(state, { logicalId: 'T', fromId: from, createdId: to, replacedId: 'topic-e', prevToken });
  return { moves, view, state };
}

describe("a run's own re-create vouches through its token (#9741)", () => {
  it('for the record it wrote, and not for another incarnation of the same id', () => {
    const { view, state } = ranRecreate('topic-d', 'topic-c', 't1');
    expect(view.recreatedFrom?.('T', 'topic-d', state.T)).toBe(true);
    expect(view.recreatedFrom?.('T', 'topic-d', rec('topic-c'))).toBe(false);
    expect(view.recreatedFrom?.('T', 'topic-d', rec('topic-c', 't2'))).toBe(false);
  });

  it('a re-create whose record does not name the created id mints no link', () => {
    const moves: RevisionMoves = new Map();
    const view = replayMovesOf(moves);
    const state = { T: rec('topic-other', 't1') };
    view.noteRecreated?.(state, { logicalId: 'T', fromId: 'topic-d', createdId: 'topic-c', replacedId: 'topic-e' });
    expect(view.recreatedFrom?.('T', 'topic-d', rec('topic-c', 't1'))).toBe(false);
  });

  it('the save sends the link with its token and prevToken', async () => {
    const sent: unknown[] = [];
    const { moves } = ranRecreate('topic-d', 'topic-c', 't2', 't1');
    const saver = recreatedCopiesSaver(
      { addRollbackJournalEvidence: async (_s: string, _r: string, evidence: unknown) => void sent.push(evidence) },
      'S',
      'us-east-1',
      silent
    );
    saver.replaying(moves, seg());
    await saver.save();
    expect(sent).toEqual([{ provenCopies: { T: { 'topic-d': { to: 'topic-c', token: 't2', prevToken: 't1' } } } }]);
  });

  it('a save whose outcome is unseen voids nothing: the link still vouches, and the next save resends it', async () => {
    const sent: unknown[] = [];
    let fail = true;
    const { moves, view, state } = ranRecreate('topic-d', 'topic-c', 't1');
    const saver = recreatedCopiesSaver(
      {
        addRollbackJournalEvidence: async (_s: string, _r: string, evidence: unknown) => {
          if (fail) throw new Error('test: acknowledgement lost');
          sent.push(evidence);
        },
      },
      'S',
      'us-east-1',
      silent
    );
    saver.replaying(moves, seg());
    await saver.save();
    expect(view.recreatedFrom?.('T', 'topic-d', state.T)).toBe(true);
    fail = false;
    await saver.save();
    expect(sent).toEqual([{ provenCopies: { T: { 'topic-d': { to: 'topic-c', token: 't1' } } } }]);
  });
});

describe('what a run seeds from the journal (#9741)', () => {
  it("another logical id's link to the same copy id vouches for neither record of the other", () => {
    const moves: RevisionMoves = new Map();
    loadSegmentMoves(moves, seg({ provenCopies: { U: { 'topic-u': { to: 'topic-c', token: 'tu' } } } }));
    const view = replayMovesOf(moves);
    view.noteRecreated?.({ T: rec('topic-c', 'tt') }, { logicalId: 'T', fromId: 'topic-d', createdId: 'topic-c', replacedId: 'topic-e' });
    expect(view.recreatedFrom?.('T', 'topic-d', rec('topic-c', 'tt'))).toBe(true);
    expect(view.recreatedFrom?.('U', 'topic-u', rec('topic-c', 'tt'))).toBe(false);
    expect(view.recreatedFrom?.('T', 'topic-u', rec('topic-c', 'tu'))).toBe(false);
  });

  it('a legacy recreatedCopies link is named for the warning, never trusted', () => {
    const moves: RevisionMoves = new Map();
    loadSegmentMoves(moves, seg({ recreatedCopies: { T: { 'topic-a': 'topic-c' } } }));
    const view = replayMovesOf(moves);
    expect(view.recreatedFrom?.('T', 'topic-a', rec('topic-c'))).toBe(false);
    expect(view.recreatedFrom?.('T', 'topic-a', rec('topic-c', 'any'))).toBe(false);
    expect(view.linkNames?.('T', 'topic-a', 'topic-c')).toBe(true);
  });

  it('a carried link chained to this run by prevToken vouches; one chained to another token does not', () => {
    for (const [prevToken, vouched] of [['t1', true], ['t0', false]] as const) {
      const moves: RevisionMoves = new Map();
      loadSegmentMoves(moves, seg({ provenCopies: { T: { 'topic-a': { to: 'topic-b', token: 't1' } } } }));
      const view = replayMovesOf(moves);
      const state = { T: rec('topic-c', 't2') };
      view.noteRecreated?.(state, { logicalId: 'T', fromId: 'topic-b', createdId: 'topic-c', replacedId: 'topic-e', prevToken });
      expect(view.recreatedFrom?.('T', 'topic-a', state.T), prevToken).toBe(vouched);
    }
  });

  it('a CREATE moved at plan time is decided again over the record it meets (r3 #1)', () => {
    const moves: RevisionMoves = new Map();
    loadSegmentMoves(moves, seg({ provenCopies: { T: { 'topic-d': { to: 'topic-c', token: 't1' } } } }));
    const view = replayMovesOf(moves);
    const create = { logicalId: 'T', changeType: 'CREATE', resourceType: TOPIC, physicalId: 'topic-d', properties: { DisplayName: 'v1' } } as CompletedOperation;
    const planned = withRecreatedId(create, { T: rec('topic-c', 't1') }, view);
    expect(planned.physicalId).toBe('topic-c');
    // Before it acts, a later writer recreated the id: the record carries no token.
    const atUse = { T: rec('topic-c') };
    expect(withRecreatedId(create, atUse, view).physicalId).toBe('topic-d');
    expect(classifyRollbackOp(withRecreatedId(create, atUse, view), atUse, new Set(), view)).toBe('skip-mismatch');
    // Or another row of the type now holds it.
    const held = { T: rec('topic-c', 't1'), U: rec('topic-c') };
    expect(withRecreatedId(create, held, view).physicalId).toBe('topic-d');
  });
});

describe("the automatic rollback's re-create mints the token (r3 #4)", () => {
  const OLD = 'cr-1';
  const NEW = 'cr-2';
  let provider: ResourceProvider;

  beforeEach(() => {
    provider = {
      create: vi.fn().mockResolvedValue({ physicalId: NEW, attributes: {} }),
      update: vi.fn(),
      delete: vi.fn().mockResolvedValue(undefined),
      getAttribute: vi.fn(),
    } as unknown as ResourceProvider;
  });

  const failedOp = (): FailedOperation =>
    ({
      logicalId: 'T',
      changeType: 'UPDATE',
      resourceType: TOPIC,
      provisionedBy: 'sdk',
      physicalId: OLD,
      previousState: rec(OLD),
      oldDeletedBeforeCreate: true,
      attemptedProperties: { DisplayName: 'v2' },
    }) as FailedOperation;

  function engine(): InstanceType<typeof DeployEngine> {
    const registry = {
      getProvider: vi.fn().mockReturnValue(provider),
      getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    };
    return new DeployEngine(
      { getState: vi.fn(), saveState: vi.fn(), rewriteRollbackJournalFailedOperations: vi.fn(async () => 1) } as unknown as never,
      { acquireLockWithRetry: vi.fn(), releaseLock: vi.fn() } as unknown as never,
      { buildGraph: vi.fn(), getExecutionLevels: vi.fn(), getDirectDependencies: vi.fn() } as never,
      { calculateDiff: vi.fn(), hasChanges: vi.fn(), filterByType: vi.fn() } as never,
      registry as unknown as never,
      { eventRecorder: { runId: 'run-1', record: vi.fn() } } as never,
      'us-east-1'
    );
  }

  const previousState = (): StackState =>
    ({ version: 8, stackName: 'S', region: 'us-east-1', resources: { T: rec(OLD) }, outputs: {}, lastModified: 1 }) as unknown as StackState;

  it('the record carries a token bound to the new id; evidence it fails to save leaves an older CREATE a skip', async () => {
    const state: Record<string, ResourceState> = { T: rec(OLD) };
    const steps: RollbackStepSaves = {
      host: {},
      stackName: 'S',
      reverts: new RevertWriteMarks([], state),
      save: vi.fn(async () => true),
      saveRecreatedCopies: vi.fn(async () => {
        throw new Error('test: evidence write failed');
      }),
    };
    await performRollback(engine().rollbackDeps(), [], state, 'S', previousState(), [failedOp()], [], undefined, true, steps).catch(
      () => undefined
    );
    expect(provider.create).toHaveBeenCalledTimes(1);
    expect(state.T?.physicalId).toBe(NEW);
    expect(state.T?.incarnation).toMatchObject({ id: NEW, from: OLD });
    expect(typeof state.T?.incarnation?.token).toBe('string');
    // A later `cdkd rollback` of an older CREATE of OLD loads a segment with no saved link.
    const moves: RevisionMoves = new Map();
    loadSegmentMoves(moves, seg());
    const view = replayMovesOf(moves);
    const create = { logicalId: 'T', changeType: 'CREATE', resourceType: TOPIC, physicalId: OLD, properties: { DisplayName: 'v1' } } as CompletedOperation;
    const planned = withRecreatedId(create, state, view);
    expect(planned.physicalId).toBe(OLD);
    expect(classifyRollbackOp(planned, state, new Set(), view)).toBe('skip-mismatch');
  });
});
