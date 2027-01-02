/**
 * go-to-k/cdkd#9446: how re-create evidence is saved, carried and read. A copy a newer segment's op
 * made is never an older op's (ids recur); a self-link or an unsafe key is never saved; a failed
 * save warns and is retried; the automatic rollback saves only on its own journaled segment.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { classifyRollbackOp } from '../../../src/deployment/rollback-executor/plan.js';
import { withRecreatedId } from '../../../src/deployment/rollback-executor/plan/classify.js';
import { deleteFirstBlocker } from '../../../src/deployment/rollback-executor/plan/delete-first.js';
import { newerReaderHit } from '../../../src/deployment/rollback-executor/newer-readers-preflight.js';
import {
  addRecreatedCopies,
  leftNewCopies,
  loadNewerSegmentMoves,
  loadSegmentMoves,
  noteLeftCopies,
  takeLeftCopies,
  recreatedCopiesSaver,
  replayMovesOf,
  saveRecreatedCopies,
  type RevisionMoves,
} from '../../../src/deployment/rollback-executor/revision-readers.js';
import { rollbackStepSaves } from '../../../src/deployment/deploy-engine/execute/rollback-step-save.js';
import { rollbackStepHooks } from '../../../src/deployment/deploy-engine/rollback/step-saves.js';
import {
  previewNestedChildRevert,
  printRollbackPlanSegments,
} from '../../../src/cli/commands/rollback/preview.js';
import {
  replayRollback,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { markNonRetryable } from '../../../src/deployment/retryable-errors.js';
import { CdkdError } from '../../../src/utils/error-handler.js';
import { settleJournalAfterCleanRollback } from '../../../src/deployment/deploy-engine/rollback/settle.js';
import { withoutPendingParentSegments } from '../../../src/cli/commands/rollback/superseded-segments.js';
import {
  classifyFailedOp,
  planFailedOps,
} from '../../../src/deployment/rollback-executor/plan/failed-ops.js';
import type { FailedOperation } from '../../../src/deployment/rollback-executor/types.js';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor/types.js';
import { parseRollbackJournal } from '../../../src/types/rollback-journal.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const TYPE = 'AWS::EC2::Route';
const rec = (physicalId: string): ResourceState => ({
  physicalId,
  resourceType: TYPE,
  properties: { Dest: 'd' },
  attributes: {},
  dependencies: [],
  provisionedBy: 'sdk',
});
const create = (physicalId: string): CompletedOperation => ({
  logicalId: 'R',
  changeType: 'CREATE',
  resourceType: TYPE,
  provisionedBy: 'sdk',
  physicalId,
  properties: { Dest: 'd' },
});
const replace = (from: string, to: string): CompletedOperation => ({
  logicalId: 'R',
  changeType: 'UPDATE',
  resourceType: TYPE,
  provisionedBy: 'sdk',
  physicalId: to,
  properties: { Dest: 'd' },
  previousState: rec(from),
  wasReplaced: true,
  oldDeletedBeforeCreate: true,
});
const seg = (operations: CompletedOperation[], extra: Record<string, unknown> = {}) => ({
  timestamp: 1,
  operations,
  ...extra,
});

describe('a copy a newer segment left in the record is no older op\u2019s (#9446, ids recur)', () => {
  const sameId = (id: string): CompletedOperation => ({ ...replace(id, id), oldDeletedBeforeCreate: true });

  it('a held mark voids evidence naming the copy, and the CREATE never takes it by its own id', () => {
    const moves: RevisionMoves = new Map();
    const state = { R: rec('b') };
    // The newest segment replaced R back to B and its reversal was held; the oldest CREATEd A, and
    // an earlier rollback re-created A as B.
    loadSegmentMoves(moves, seg([create('a')], { recreatedCopies: { R: { a: 'b' } }, heldCopies: { R: ['b'] } }));
    const view = replayMovesOf(moves);
    expect(view.recreatedFrom!('R', 'a', rec('b'))).toBe(false);
    expect(view.heldCopy!('R', 'b')).toBe(true);
    expect(classifyRollbackOp(withRecreatedId(create('a'), state, view), state, new Set(), view)).toBe(
      'skip-mismatch'
    );
    expect(classifyRollbackOp(create('b'), state, new Set(), view)).toBe('skip-mismatch');
    expect(classifyRollbackOp(replace('z', 'b'), state, new Set(), view)).toBe('skip-mismatch');
    // An in-place update skips the newer deploy's copy and the run goes on, its own id included.
    expect(classifyRollbackOp({ ...replace('b', 'b'), wasReplaced: false }, state, new Set(), view)).toBe(
      'skip-mismatch'
    );
    expect(classifyRollbackOp({ ...replace('a', 'a'), wasReplaced: false }, state, new Set(), view)).toBe(
      'skip-mismatch'
    );
    // A journaled in-place op may omit its physical id: the held copy is skipped all the same.
    const noId = { ...replace('a', 'a'), wasReplaced: false } as Partial<CompletedOperation>;
    delete noId.physicalId;
    expect(classifyRollbackOp(noId as CompletedOperation, state, new Set(), view)).toBe('skip-mismatch');
    // Unmarked, another copy still refuses (#9445 / #9449).
    expect(
      classifyRollbackOp({ ...replace('a', 'a'), wasReplaced: false }, { R: rec('c') }, new Set(), view)
    ).toBe('refuse-stale-update');
  });

  it('a segment that left its new copy in the record marks it; one whose reversal ran marks nothing', () => {
    const state = { R: rec('b') };
    expect(leftNewCopies([replace('c', 'b')], state, () => false)).toEqual({ R: ['b'] });
    expect(leftNewCopies([create('b')], state, () => false)).toEqual({ R: ['b'] });
    // A same-id replacement: by outcome, since a reversal that ran puts the old copy back on that id.
    expect(leftNewCopies([sameId('b')], state, () => false)).toEqual({});
    expect(leftNewCopies([sameId('b')], state, () => true)).toEqual({ R: ['b'] });
    // An in-place update, a reversal that moved the record off, and a record elsewhere: none.
    expect(leftNewCopies([{ ...replace('b', 'b'), wasReplaced: false }], state, () => true)).toEqual({});
    expect(leftNewCopies([replace('b', 'c')], state, () => false)).toEqual({});
    // Held after an earlier run re-created its new copy c as b: the copy it left is the record's.
    expect(leftNewCopies([replace('a', 'c')], state, () => true)).toEqual({ R: ['b'] });
    expect(leftNewCopies([{ ...create('b'), logicalId: '__proto__' }], { ['__proto__']: rec('b') } as never, () => true)).toEqual({});
  });

  it('a re-run with a fresh map reads the marks the pop carried', () => {
    const fresh: RevisionMoves = new Map();
    loadSegmentMoves(fresh, seg([sameId('x')], { heldCopies: { R: ['x'] } }));
    const state = { R: rec('x') };
    expect(classifyRollbackOp(create('x'), state, new Set(), replayMovesOf(fresh))).toBe('skip-mismatch');
    expect(classifyRollbackOp(create('x'), state, new Set(), replayMovesOf(new Map()))).toBe('delete');
  });

  it('a failed same-id replacement its replay put back is not marked; any logical id is safe', () => {
    const moves: RevisionMoves = new Map();
    const failed = { ...sameId('x') } as unknown as FailedOperation;
    expect(takeLeftCopies(moves, { failedOperations: [failed] }, { R: rec('x') })).toEqual({});
    const odd = { ...create('c'), logicalId: 'constructor' };
    expect(() => leftNewCopies([odd], { constructor: rec('c') } as never, () => true)).not.toThrow();
    noteLeftCopies(moves, { constructor: ['c'] });
    expect(takeLeftCopies(moves, {}, {})).toEqual({ constructor: ['c'] });
    const failedOdd = { ...create('c'), logicalId: 'constructor' } as unknown as FailedOperation;
    expect(takeLeftCopies(moves, { failedOperations: [failedOdd] }, { constructor: rec('c') } as never)).toEqual({
      constructor: ['c'],
    });
    // An inherited property is no record of the logical id.
    const inherited: RevisionMoves = new Map();
    loadNewerSegmentMoves(inherited, [seg([]), seg([{ ...create('c'), logicalId: 'toString' }])], [seg([])], {});
    expect(replayMovesOf(inherited).heldCopy!('toString', 'c')).toBe(false);
  });

  it('the --revert-failed plan honours a saved mark, top-level and in a nested child', async () => {
    const failed = { ...create('b'), timestamp: undefined } as unknown as FailedOperation;
    const info: string[] = [];
    await printRollbackPlanSegments({
      journal: {
        journalVersion: 1,
        stackName: 'S',
        region: 'us-east-1',
        segments: [
          { ...seg([]), reason: 'no-rollback-failure', initialDeploy: false, failedOperations: [failed], heldCopies: { R: ['b'] } },
        ],
      },
      logger: { info: (m: unknown) => info.push(String(m)), warn: vi.fn(), debug: vi.fn() },
      options: { revertFailed: true },
      inSegmentScope: (_s: unknown, fn: () => Promise<unknown>) => fn(),
      planStateView: { R: rec('b') },
      providerRegistry: {},
      region: 'us-east-1',
      setup: { stateBackend: {} },
      stackName: 'S',
      orphanLogicalIds: new Set(),
    } as never);
    expect(info.join('\n')).not.toMatch(/delete.*\bR\b/i);
    expect(info.join('\n')).toMatch(/skip.*\bR\b/i);
    const backend = {
      getState: vi.fn(async () => ({
        state: { version: 10, stackName: 'P~C', region: 'us-east-1', resources: { R: rec('b') }, outputs: {}, lastModified: 0 },
      })),
      loadRollbackJournal: vi.fn().mockResolvedValue({
        segments: [
          { ...seg([]), runId: 'r1', reason: 'no-rollback-failure', initialDeploy: false, failedOperations: [failed], heldCopies: { R: ['b'] } },
        ],
      }),
    };
    const child = (await previewNestedChildRevert(backend as never, 'P~C', 'us-east-1', 'r1', true)).join('\n');
    expect(child).not.toMatch(/delete.*\bR\b/i);
    expect(child).toMatch(/skip.*\bR\b/i);
  });

  it('the --revert-failed plan honours the marks, as the run does', () => {
    const moves: RevisionMoves = new Map();
    noteLeftCopies(moves, { R: ['b'] });
    const failedCreate = { ...create('b') } as FailedOperation;
    expect(planFailedOps([failedCreate], { R: rec('b') }, moves)[0]!.action).toBe('skip-failed-mismatch');
    expect(planFailedOps([failedCreate], { R: rec('b') })[0]!.action).toBe('delete-failed-create');
  });

  it.each([
    ['no saved outcome', {}],
    ["an earlier run's saved outcome", { leftCopies: { R: ['x'] } }],
  ])("a nested child's plan does not mark what a newer parent run it already planned left (%s)", async (_what, saved) => {
    const segments = [
      { ...seg([create('x')]), runId: 'r1', reason: 'nested-pending-parent', initialDeploy: false },
      {
        ...seg([{ ...sameId('x'), previousState: { ...rec('x'), properties: { Dest: 'old' } } }]),
        timestamp: 2,
        runId: 'r2',
        reason: 'nested-pending-parent',
        initialDeploy: false,
        ...saved,
      },
    ];
    const backend = {
      getState: vi.fn(async () => ({
        state: { version: 10, stackName: 'P~C', region: 'us-east-1', resources: { R: rec('x') }, outputs: {}, lastModified: 0 },
      })),
      loadRollbackJournal: vi.fn().mockResolvedValue({ segments }),
    };
    const views = new Map();
    const shared = new Map<string, RevisionMoves>();
    const newer = (await previewNestedChildRevert(backend as never, 'P~C', 'us-east-1', 'r2', false, views, shared)).join('\n');
    expect(newer).toMatch(/reverse-replace R\b/);
    const older = (await previewNestedChildRevert(backend as never, 'P~C', 'us-east-1', 'r1', false, views, shared)).join('\n');
    expect(older).toMatch(/- delete +R\b/);
  });

  it('what a segment left, its unreplayed failed ops included, is taken once for the pop', () => {
    const moves: RevisionMoves = new Map();
    noteLeftCopies(moves, { R: ['b'] });
    const failed = { ...create('q'), logicalId: 'Q' } as never;
    const state = { R: rec('b'), Q: { ...rec('q') } };
    expect(takeLeftCopies(moves, { failedOperations: [failed] }, state)).toEqual({ R: ['b'], Q: ['q'] });
    expect(takeLeftCopies(moves, {}, state)).toEqual({});
    expect(replayMovesOf(moves).heldCopy!('Q', 'q')).toBe(true);
  });

  it("a nested child's newer segment a replay already ran reads its saved leftCopies, not its ops", () => {
    const moves: RevisionMoves = new Map();
    const older = seg([create('x')]);
    // Its same-id replacement was reversed: the old copy is back under x, and it left nothing.
    const newer = seg([sameId('x')], { leftCopies: {} });
    loadNewerSegmentMoves(moves, [older, newer], [older], { R: rec('x') });
    expect(replayMovesOf(moves).heldCopy!('R', 'x')).toBe(false);
    const unreplayed = seg([sameId('x')]);
    const fresh: RevisionMoves = new Map();
    loadNewerSegmentMoves(fresh, [older, unreplayed], [older], { R: rec('x') });
    expect(replayMovesOf(fresh).heldCopy!('R', 'x')).toBe(true);
  });

  it("a nested child's newer segments the run does not replay still load, and mark the copies they made", () => {
    const moves: RevisionMoves = new Map();
    const older = seg([create('a')]);
    const newer = seg([replace('a', 'c')], { recreatedCopies: { R: { a: 'b' } } });
    loadNewerSegmentMoves(moves, [older, newer], [older], { R: rec('c') });
    loadSegmentMoves(moves, older);
    const view = replayMovesOf(moves);
    // Loaded, but an older cdkd's link has no identity, so it never vouches (#9741).
    expect(view.linkNames!('R', 'a', 'b')).toBe(true);
    expect(view.recreatedFrom!('R', 'a', rec('b'))).toBe(false);
    expect(view.heldCopy!('R', 'c')).toBe(true);
  });
});

describe('a segment replay notes what it left (#9446)', () => {
  it('a delete-first reversal whose new-copy delete fails leaves its copy marked for the pop', async () => {
    const provider = {
      create: vi.fn(async () => ({ physicalId: 'z2', attributes: {} })),
      update: vi.fn(),
      delete: vi.fn(async () => {
        throw markNonRetryable(new Error('test: the copy is in use'));
      }),
    };
    const ctx = {
      region: 'us-east-1',
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) },
    } as unknown as RollbackExecutorContext;
    const moves: RevisionMoves = new Map();
    const state = { R: rec('b') };
    const result = await replayRollback([replace('z', 'b')], state, 'S', ctx, { revisionMoves: moves });
    expect(result.failures).toBe(1);
    expect(state.R.physicalId).toBe('b');
    expect(takeLeftCopies(moves, {}, state)).toEqual({ R: ['b'] });
  });

  it('a same-id reversal that did not run leaves its copy marked through the replay', async () => {
    const provider = {
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(async () => {
        throw markNonRetryable(new Error('test: the copy is in use'));
      }),
    };
    const ctx = {
      region: 'us-east-1',
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) },
    } as unknown as RollbackExecutorContext;
    const moves: RevisionMoves = new Map();
    const state = { R: { ...rec('x'), properties: { Dest: 'new' } } };
    const op = { ...replace('x', 'x'), properties: { Dest: 'new' }, previousState: { ...rec('x'), properties: { Dest: 'old' } } };
    await replayRollback([op as CompletedOperation], state, 'S', ctx, { revisionMoves: moves });
    expect(provider.create).not.toHaveBeenCalled();
    expect(takeLeftCopies(moves, {}, state)).toEqual({ R: ['x'] });
  });

  it('a same-id replacement whose new copy a kept reader holds leaves it marked', async () => {
    const provider = {
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(async () => {
        throw new CdkdError('test: a kept copy reads it', 'ROLLBACK_NEW_COPY_HELD');
      }),
    };
    const ctx = {
      region: 'us-east-1',
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) },
    } as unknown as RollbackExecutorContext;
    const moves: RevisionMoves = new Map();
    const state = { R: { ...rec('x'), properties: { Dest: 'new' } } };
    const op = { ...replace('x', 'x'), properties: { Dest: 'new' }, previousState: { ...rec('x'), properties: { Dest: 'old' } } };
    const result = await replayRollback([op as CompletedOperation], state, 'S', ctx, { revisionMoves: moves });
    expect(provider.delete).toHaveBeenCalled();
    expect(result.failures).toBe(0);
    expect(takeLeftCopies(moves, {}, state)).toEqual({ R: ['x'] });
  });

  it('a failed op (--revert-failed) never takes a marked copy for its own', () => {
    const moves: RevisionMoves = new Map();
    noteLeftCopies(moves, { R: ['b'] });
    const state = { R: rec('b') };
    const failedCreate = { ...create('b') } as FailedOperation;
    const failedUpdate = { ...replace('b', 'b'), wasReplaced: false } as unknown as FailedOperation;
    expect(classifyFailedOp(failedCreate, state, [], moves)).toBe('skip-failed-mismatch');
    expect(classifyFailedOp(failedUpdate, state, [], moves)).toBe('skip-failed-mismatch');
    expect(classifyFailedOp(failedCreate, state, [], new Map())).toBe('delete-failed-create');
  });

  it("an older op's skip of a marked copy says a newer deploy made it", async () => {
    const warn = vi.fn();
    const ctx = {
      region: 'us-east-1',
      logger: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() },
      providerRegistry: { getProviderFor: () => ({ provider: {}, provisionedBy: 'sdk' }) },
    } as unknown as RollbackExecutorContext;
    const moves: RevisionMoves = new Map();
    noteLeftCopies(moves, { R: ['b'] });
    await replayRollback([create('b')], { R: rec('b') }, 'S', ctx, { revisionMoves: moves });
    expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).toContain(
      'Rollback: Skipping R — its record holds the copy a newer deploy made'
    );
  });
});

describe('cdkd rollback marks what a popped segment left (#9446)', () => {
  it("in the pop's own write, and only when there is something to mark", async () => {
    const pop = vi.fn(async () => 1);
    const saver = recreatedCopiesSaver({ addRollbackJournalEvidence: vi.fn() }, 'S', 'us-east-1', { warn: vi.fn() });
    const moves: RevisionMoves = new Map();
    noteLeftCopies(moves, { R: ['b'] });
    moves.set('R', new Map([['a', 'b']]));
    await saver.pop({ popRollbackJournalSegment: pop }, moves, seg([]), {});
    expect(pop).toHaveBeenLastCalledWith('S', 'us-east-1', { R: { a: 'b' } }, new Set(), { R: ['b'] });
    await saver.pop({ popRollbackJournalSegment: pop }, new Map(), seg([]), {});
    expect(pop).toHaveBeenLastCalledWith('S', 'us-east-1', {}, new Set());
  });
});

describe("a nested child's leftCopies write (#9446)", () => {
  it('is skipped when it would change nothing, and replaces a stale outcome', async () => {
    const write = vi.fn(async () => undefined);
    const saver = recreatedCopiesSaver({ addRollbackJournalEvidence: write }, 'S', 'us-east-1', { warn: vi.fn() });
    // A segment never marked gets `{}`: it ran here, so nothing is derived for it later.
    expect(await saver.markLeft(new Map(), seg([]) as never, {})).toBe(true);
    expect(write).toHaveBeenLastCalledWith('S', 'us-east-1', { leftCopies: {} }, { timestamp: 1 });
    write.mockClear();
    expect(await saver.markLeft(new Map(), seg([], { leftCopies: {} }) as never, {})).toBe(true);
    expect(write).not.toHaveBeenCalled();
    const moves: RevisionMoves = new Map();
    noteLeftCopies(moves, { R: ['b'] });
    expect(await saver.markLeft(moves, seg([], { leftCopies: { R: ['b'] } }) as never, {})).toBe(true);
    expect(write).not.toHaveBeenCalled();
    // Same size, other copies: replaced too.
    const other: RevisionMoves = new Map();
    noteLeftCopies(other, { R: ['y'] });
    write.mockClear();
    expect(await saver.markLeft(other, seg([], { leftCopies: { R: ['x'] } }) as never, {})).toBe(true);
    expect(write).toHaveBeenLastCalledWith('S', 'us-east-1', { leftCopies: { R: ['y'] } }, { timestamp: 1 });
    expect(await saver.markLeft(new Map(), seg([], { leftCopies: { R: ['x'] } }) as never, {})).toBe(true);
    expect(write).toHaveBeenCalledWith('S', 'us-east-1', { leftCopies: {} }, { timestamp: 1 });
  });
});

describe("an orphaned child segment's in-memory drop carries what the on-disk drop carries (#9446)", () => {
  it('the older CREATE never takes the copy the dropped segment left', () => {
    const older = seg([create('x')], { reason: 'no-rollback-failure', initialDeploy: false });
    const dropped = seg([replace('x', 'x')], {
      timestamp: 2,
      reason: 'nested-pending-parent',
      initialDeploy: false,
      leftCopies: { R: ['x'] },
      recreatedCopies: { R: { a: 'x' } },
    });
    const [kept, ...rest] = withoutPendingParentSegments([older, dropped] as never) as unknown as ReturnType<typeof seg>[];
    expect(rest).toEqual([]);
    expect(kept).toMatchObject({ heldCopies: { R: ['x'] }, recreatedCopies: { R: { a: 'x' } } });
    expect(older).not.toHaveProperty('heldCopies');
    const moves: RevisionMoves = new Map();
    loadSegmentMoves(moves, kept as never);
    const view = replayMovesOf(moves);
    expect(classifyRollbackOp(create('x'), { R: rec('x') }, new Set(), view)).toBe('skip-mismatch');
  });
});

describe("the automatic rollback's pop marks what its replay left (#9446)", () => {
  it('carries the held copy onto the older segment in the same write', async () => {
    const pop = vi.fn(async () => 1);
    const deps = {
      stateBackend: { popRollbackJournalSegment: pop },
      stackRegion: 'us-east-1',
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as never;
    const moves: RevisionMoves = new Map();
    noteLeftCopies(moves, { R: ['b'] });
    expect(await settleJournalAfterCleanRollback(deps, 'S', [], false, moves)).toBe(true);
    expect(pop).toHaveBeenLastCalledWith('S', 'us-east-1', {}, undefined, { R: ['b'] });
    await settleJournalAfterCleanRollback(deps, 'S', [], false, new Map());
    expect(pop).toHaveBeenLastCalledWith('S', 'us-east-1', {}, undefined);
    // The ids the rollback put back go in the same write (#9601).
    await settleJournalAfterCleanRollback(deps, 'S', [], false, new Map(), undefined, undefined, undefined, { Q: 'q' });
    expect(pop).toHaveBeenLastCalledWith('S', 'us-east-1', {}, undefined, {}, { Q: 'q' });
  });
});

describe('the plan reads what the run reads (#9446)', () => {
  const role = (physicalId: string, roleId = 'AROAEXAMPLE1'): ResourceState => ({
    ...rec(physicalId),
    resourceType: 'AWS::IAM::Role',
    attributes: { RoleId: roleId },
  });
  const plan = async (
    extra: Record<string, unknown>,
    record: ResourceState = rec('b')
  ): Promise<string> => {
    const info: string[] = [];
    await printRollbackPlanSegments({
      journal: {
        journalVersion: 1,
        stackName: 'S',
        region: 'us-east-1',
        segments: [
          {
            ...seg([{ ...create('a'), resourceType: record.resourceType }], extra),
            reason: 'no-rollback-failure',
            initialDeploy: false,
          },
        ],
      },
      logger: { info: (m: unknown) => info.push(String(m)), warn: vi.fn(), debug: vi.fn() },
      options: {},
      inSegmentScope: (_s: unknown, fn: () => Promise<unknown>) => fn(),
      planStateView: { R: record },
      providerRegistry: {},
      region: 'us-east-1',
      setup: { stateBackend: {} },
      stackName: 'S',
      orphanLogicalIds: new Set(),
    } as never);
    return info.join('\n');
  };

  it("a segment's saved re-create is a delete in the plan, and a held mark a skip", async () => {
    const linked = {
      recreatedCopies: { R: { a: 'b' } },
      recreatedLinks: { R: [{ from: 'a', to: 'b', identity: 'AROAEXAMPLE1' }] },
    };
    // #9741: the record carries the link's identity, which the provider's delete compares.
    expect(await plan(linked, role('b'))).not.toContain('physical id changed');
    // A record that carries another identity, or none, the run skips.
    expect(await plan(linked, role('b', 'AROAEXAMPLE2'))).toContain('physical id changed');
    expect(await plan(linked, { ...role('b'), attributes: {} })).toContain('physical id changed');
    expect(await plan(linked, { ...role('b'), properties: { Other: 'x' } })).toContain('physical id changed');
    // A link with no identity (an older cdkd's), or of a type with none, the run skips.
    expect(await plan({ recreatedCopies: { R: { a: 'b' } } }, role('b'))).toContain('physical id changed');
    expect(await plan(linked)).toContain('physical id changed');
    expect(await plan({})).toContain('physical id changed');
    expect(await plan({ recreatedCopies: { R: { a: 'b' } }, heldCopies: { R: ['b'] } })).toContain(
      'physical id changed'
    );
  });
});

describe('the plan predicts a reversal a listed copy holds, as the run does (#9446)', () => {
  const op = (logicalId: string, changeType: 'CREATE' | 'UPDATE', id: string, extra: Record<string, unknown> = {}) =>
    ({ logicalId, changeType, resourceType: TYPE, provisionedBy: 'sdk', physicalId: id, properties: { Dest: 'new' }, ...extra }) as unknown as CompletedOperation;
  const record = (id: string, deps: string[] = [], dest = 'new'): ResourceState => ({ ...rec(id), properties: { Dest: dest }, dependencies: deps });
  const preview = async (listed: unknown[], deleteFirst = true): Promise<string> => {
    const info: string[] = [];
    await printRollbackPlanSegments({
      journal: {
        journalVersion: 1,
        stackName: 'S',
        region: 'us-east-1',
        segments: [
          { ...seg([op('R', 'CREATE', deleteFirst ? 'r' : 'r0'), op('D', 'CREATE', 'd'), op('T', 'CREATE', 't')]), reason: 'no-rollback-failure', initialDeploy: false },
          {
            ...seg([
              op('R', 'UPDATE', 'r', { previousState: record(deleteFirst ? 'r' : 'r0', [], 'old'), wasReplaced: true, oldDeletedBeforeCreate: deleteFirst }),
              op('D', 'UPDATE', 'd', { previousState: record('d', ['R'], 'old') }),
            ]),
            timestamp: 2,
            reason: 'no-rollback-failure',
            initialDeploy: false,
          },
        ],
      },
      logger: { info: (m: unknown) => info.push(String(m)), warn: vi.fn(), debug: vi.fn() },
      options: {},
      inSegmentScope: (_s: unknown, fn: () => Promise<unknown>) => fn(),
      planStateView: { R: record('r'), D: record('d', ['R']), T: record('t') },
      listedCopies: listed,
      providerRegistry: {},
      region: 'us-east-1',
      setup: { stateBackend: {} },
      stackName: 'S',
      orphanLogicalIds: new Set(),
    } as never);
    return info.join('\n');
  };

  it('keeps the held copy, so the older segment skips it and deletes the rest', async () => {
    const listed = [{ logicalId: 'Q', state: record('q-old', ['R']) }];
    const shown = await preview(listed);
    // A listed copy may hold a delete: the rows show their worst case, and no check refuses.
    expect(shown).not.toMatch(/^ +(REFUSED: |May be REFUSED at run time: |HELD |May be HELD )/m);
    expect(shown).toMatch(/keep +R\b/);
    // D's old record depends on R, which stays: the run keeps D too (`heldBehind`).
    expect(shown).toMatch(/keep +D\b/);
    expect(shown).toMatch(/- delete +D\b/);
    expect(shown).toMatch(/- delete +T\b/);
    expect(shown).not.toMatch(/- delete +R\b/);
    // The run holds R's reversal too, marks its copy, and then lets the older segment run.
    const provider = { create: vi.fn(async () => ({ physicalId: 'r', attributes: {} })), update: vi.fn(async () => ({ physicalId: 'd', wasReplaced: false, attributes: {} })), delete: vi.fn() };
    const ctx = {
      region: 'us-east-1',
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) },
      supersededResources: listed,
    } as unknown as RollbackExecutorContext;
    const state = { R: record('r'), D: record('d', ['R']), T: record('t') };
    const moves: RevisionMoves = new Map();
    await replayRollback(
      [
        op('R', 'UPDATE', 'r', { previousState: record('r', [], 'old'), wasReplaced: true, oldDeletedBeforeCreate: true }),
        op('D', 'UPDATE', 'd', { previousState: record('d', ['R'], 'old') }),
      ],
      state,
      'S',
      ctx,
      { revisionMoves: moves }
    );
    expect(provider.delete).not.toHaveBeenCalled();
    expect(provider.update).not.toHaveBeenCalled();
    loadSegmentMoves(moves, { ...seg([]), heldCopies: takeLeftCopies(moves, {}, state) } as never);
    const older = [op('R', 'CREATE', 'r'), op('D', 'CREATE', 'd'), op('T', 'CREATE', 't')];
    expect(classifyRollbackOp(older[0]!, state, new Set(), replayMovesOf(moves))).toBe('skip-mismatch');
    expect(
      newerReaderHit({ operations: older, failedOperations: [], stateResources: state, newerIds: new Set(['R', 'D']), orphanLogicalIds: new Set(), moves })
    ).toBeUndefined();
    // A nested child's plan predicts the same hold from its own record.
    const child = (
      await previewNestedChildRevert(
        {
          getState: vi.fn(async () => ({
            state: { version: 10, stackName: 'P~C', region: 'us-east-1', resources: { R: record('r') }, outputs: {}, lastModified: 0, supersededResources: listed },
          })),
          loadRollbackJournal: vi.fn().mockResolvedValue({
            segments: [
              { ...seg([op('R', 'CREATE', 'r')]), runId: 'r1', reason: 'nested-pending-parent', initialDeploy: false },
              {
                ...seg([op('R', 'UPDATE', 'r', { previousState: record('r', [], 'old'), wasReplaced: true, oldDeletedBeforeCreate: true })]),
                timestamp: 2,
                runId: 'r1',
                reason: 'nested-pending-parent',
                initialDeploy: false,
              },
            ],
          }),
        } as never,
        'P~C',
        'us-east-1',
        'r1',
        false
      )
    ).join('\n');
    expect(child).toMatch(/keep +R\b/);
    expect(child).not.toMatch(/- delete +R\b/);
    // A create-first reversal keeps the new copy listed and runs: the plan predicts no hold.
    const createFirst = await preview(listed, false);
    expect(createFirst).not.toMatch(/keep +R\b/);
    expect(createFirst).toMatch(/reverse-replace R\b/);
    // A created resource a listed copy reads is kept by the run, and so in the plan.
    const keptInfo: string[] = [];
    await printRollbackPlanSegments({
      journal: { journalVersion: 1, stackName: 'S', region: 'us-east-1', segments: [{ ...seg([op('R', 'CREATE', 'r')]), reason: 'no-rollback-failure', initialDeploy: false }] },
      logger: { info: (m: unknown) => keptInfo.push(String(m)), warn: vi.fn(), debug: vi.fn() },
      options: {},
      inSegmentScope: (_s: unknown, fn: () => Promise<unknown>) => fn(),
      planStateView: { R: record('r') },
      listedCopies: listed,
      providerRegistry: {},
      region: 'us-east-1',
      setup: { stateBackend: {} },
      stackName: 'S',
      orphanLogicalIds: new Set(),
    } as never);
    expect(keptInfo.join('\n')).toMatch(/keep +R\b/);
    provider.delete.mockClear();
    await replayRollback([op('R', 'CREATE', 'r')], { R: record('r') }, 'S', ctx, { revisionMoves: new Map() });
    expect(provider.delete).not.toHaveBeenCalled();
    // With no listed reader both ops of the newer segment are undone, so nothing holds the older;
    // R's re-create may re-point D off its proof, so the check is the run's (#9562).
    const undone = await preview([]);
    expect(undone).not.toMatch(/^ {4}(?:REFUSED:|HELD )/m);
    expect(undone).toMatch(/^ {4}May be HELD at run time/m);
    expect(undone).toMatch(/- delete +D\b/);
  });
});

describe('what a planned segment leaves binds the older ones, as the run\'s pop does (#9446)', () => {
  const op = (logicalId: string, changeType: 'CREATE' | 'UPDATE', id: string, extra: Record<string, unknown> = {}) =>
    ({ logicalId, changeType, resourceType: TYPE, provisionedBy: 'sdk', physicalId: id, properties: { Dest: 'new' }, ...extra }) as unknown as CompletedOperation;
  const record = (id: string, deps: string[] = [], dest = 'new'): ResourceState => ({ ...rec(id), properties: { Dest: dest }, dependencies: deps });
  const older = (ops: CompletedOperation[]) => ({ ...seg(ops), reason: 'no-rollback-failure', initialDeploy: false });
  const newer = (ops: CompletedOperation[], extra: Record<string, unknown> = {}) => ({ ...seg(ops), timestamp: 2, reason: 'no-rollback-failure', initialDeploy: false, ...extra });
  const topLevel = async (segments: unknown[], view: Record<string, ResourceState>, listed: unknown[] = []) => {
    const info: string[] = [];
    await printRollbackPlanSegments({
      journal: { journalVersion: 1, stackName: 'S', region: 'us-east-1', segments },
      logger: { info: (m: unknown) => info.push(String(m)), warn: vi.fn(), debug: vi.fn() },
      options: {},
      inSegmentScope: (_s: unknown, fn: () => Promise<unknown>) => fn(),
      planStateView: view,
      listedCopies: listed,
      providerRegistry: {},
      region: 'us-east-1',
      setup: { stateBackend: {} },
      stackName: 'S',
      orphanLogicalIds: new Set(),
    } as never);
    return info.join('\n');
  };
  const nested = async (segments: unknown[], view: Record<string, ResourceState>) =>
    (
      await previewNestedChildRevert(
        {
          getState: vi.fn(async () => ({ state: { version: 10, stackName: 'P~C', region: 'us-east-1', resources: view, outputs: {}, lastModified: 0 } })),
          loadRollbackJournal: vi.fn().mockResolvedValue({ segments: (segments as { childReason?: string }[]).map((x) => ({ ...x, runId: 'r1', reason: x.childReason ?? 'nested-pending-parent' })) }),
        } as never,
        'P~C',
        'us-east-1',
        'r1',
        false
      )
    ).join('\n');
  // The newer CREATE meets another copy (skip-mismatch), which marks the record's copy.
  const skipping = op('R', 'CREATE', 'rx');
  const refused = op('A', 'UPDATE', 'a1', { previousState: record('a1', [], 'old') });
  const view = () => ({ R: record('r'), A: record('a2') });

  it('a skip marks the copy it leaves; a segment the run fails marks nothing', async () => {
    expect(await topLevel([older([op('R', 'CREATE', 'r')]), newer([skipping])], view())).not.toMatch(/- delete +R\b/);
    expect(await topLevel([older([op('R', 'CREATE', 'r')]), newer([skipping, refused])], view())).toMatch(/- delete +R\b/);
    expect(await nested([older([op('R', 'CREATE', 'r')]), newer([skipping])], view())).not.toMatch(/- delete +R\b/);
    expect(await nested([older([op('R', 'CREATE', 'r')]), newer([skipping, refused])], view())).toMatch(/- delete +R\b/);
  });

  it("a nested segment whose failed-op pass the run refuses marks nothing", async () => {
    const bucket = { logicalId: 'B', changeType: 'CREATE', resourceType: 'AWS::S3::Bucket', provisionedBy: 'sdk', physicalId: 'b', attemptedProperties: {} } as unknown as FailedOperation;
    const childView = () => ({ ...view(), B: { ...rec('b'), resourceType: 'AWS::S3::Bucket', deletionPolicy: 'Snapshot' as const } });
    const refusing = await nested([older([op('R', 'CREATE', 'r')]), newer([skipping], { failedOperations: [bucket], childReason: 'no-rollback-failure' })], childView());
    expect(refusing).toMatch(/will REFUSE it/);
    expect(refusing).toMatch(/- delete +R\b/);
  });

  it('a failed op the run does not replay marks a changed new id it left', async () => {
    const failed = { ...op('R', 'UPDATE', 'r', { previousState: record('r0', [], 'old'), wasReplaced: true }), attemptedProperties: {} } as unknown as FailedOperation;
    const shown = await topLevel([older([op('R', 'CREATE', 'r')]), newer([], { failedOperations: [failed] })], { R: record('r') });
    expect(shown).not.toMatch(/- delete +R\b/);
  });

  it('a held reversal leaves the record on its new copy; one whose listed reader the plan restores runs', async () => {
    const reversal = op('R', 'UPDATE', 'r', { previousState: record('r0', [], 'old'), wasReplaced: true, oldDeletedBeforeCreate: true });
    const listed = [{ logicalId: 'Q', state: record('q-old', ['R']) }];
    const held = await topLevel([older([op('R', 'CREATE', 'r0')]), newer([reversal])], { R: record('r') }, listed);
    expect(held).toMatch(/keep +R\b/);
    expect(held).not.toMatch(/- delete +R\b/);
    // The record stays on the held copy: an older in-place update of that copy skips it.
    const inPlace = op('R', 'UPDATE', 'r', { previousState: record('r', [], 'older') });
    const kept = await topLevel([older([inPlace]), newer([reversal])], { R: record('r') }, listed);
    expect(kept).toMatch(/- skip +R\b/);
    expect(kept).not.toMatch(/REFUSED/);
    // The run decides these, so the plan predicts no hold: an old copy read from AWS first, and a
    // rotated key whose reader marks are absent.
    const survives = { ...reversal, oldResourceMaySurvive: 'unconfirmed' } as CompletedOperation;
    const key = { ...reversal, resourceType: 'AWS::IAM::AccessKey' } as CompletedOperation;
    const keyRecord = { ...record('r'), resourceType: 'AWS::IAM::AccessKey' };
    // The newer reversal is planned as such, not kept (the older CREATE, which Q reads, is kept).
    expect(await topLevel([older([op('R', 'CREATE', 'r0')]), newer([survives])], { R: record('r') }, listed)).toMatch(/reverse-replace R\b/);
    expect(await topLevel([older([op('R', 'CREATE', 'r0')]), newer([key])], { R: keyRecord }, listed)).toMatch(/reverse-replace R\b/);
    // A kept created resource holds no restore that depends on it: only a held reversal does.
    const createC = op('C', 'CREATE', 'c');
    const dOnC = op('D', 'UPDATE', 'd', { previousState: record('d', ['C'], 'old') });
    const keptC = await topLevel([newer([createC, dOnC])], { C: record('c'), D: record('d', ['C']) }, [{ logicalId: 'Q', state: record('q-old', ['C']) }]);
    // D's revert writes first, so C's listed reader is the run's to decide; D itself is not held.
    expect(keptC).toMatch(/decided at run time/);
    expect(keptC).not.toMatch(/keep +D\b/);
    // Q's own revert in the same segment takes its old record back: no listed copy reads R.
    const qRevert = op('Q', 'UPDATE', 'q', { previousState: record('q-old', ['R'], 'old'), wasReplaced: true });
    const restored = await topLevel([older([op('R', 'CREATE', 'r0')]), newer([reversal, qRevert])], { R: record('r'), Q: record('q', ['R']) }, listed);
    expect(restored).not.toMatch(/keep +R\b/);
  });
});

describe("the plan's delete-first read leaves the run's marks alone (#9446)", () => {
  it('a blocker the plan finds is not marked on the journal\'s op', async () => {
    const R = { logicalId: 'R', changeType: 'UPDATE', resourceType: TYPE, provisionedBy: 'sdk', physicalId: 'r', properties: {}, wasReplaced: true, oldDeletedBeforeCreate: true, previousState: { ...rec('r0'), properties: { Target: 'x-old' } } } as unknown as CompletedOperation;
    const X = { logicalId: 'X', changeType: 'UPDATE', resourceType: TYPE, provisionedBy: 'sdk', physicalId: 'x-new', properties: {}, wasReplaced: true, previousState: rec('x-old') } as unknown as CompletedOperation;
    await printRollbackPlanSegments({
      journal: { journalVersion: 1, stackName: 'S', region: 'us-east-1', segments: [{ ...seg([X, R]), reason: 'no-rollback-failure', initialDeploy: false }] },
      logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
      options: {},
      inSegmentScope: (_s: unknown, fn: () => Promise<unknown>) => fn(),
      planStateView: { R: rec('r'), X: rec('x-new') },
      listedCopies: [{ logicalId: 'Q', state: { ...rec('q-old'), dependencies: ['R'] } }],
      providerRegistry: {},
      region: 'us-east-1',
      setup: { stateBackend: {} },
      stackName: 'S',
      orphanLogicalIds: new Set(),
    } as never);
    expect(deleteFirstBlocker(R)).toBeUndefined();
  });
});

describe('saveRecreatedCopies (#9446)', () => {
  it('saves only real, parseable links, once per change, and retries after a failure', async () => {
    // An id the journal cannot hold is never dropped silently: the save reports it unsaved (#9741).
    const unsafe: RevisionMoves = new Map();
    replayMovesOf(unsafe).noteOwned!('R', '__proto__', '__proto__');
    const refused = vi.fn();
    const unsafeSave = vi.fn(async () => undefined);
    expect(await saveRecreatedCopies(unsafe, unsafeSave, refused)).toBe(false);
    expect(unsafeSave).not.toHaveBeenCalled();
    expect(refused).toHaveBeenCalledTimes(1);

    const moves: RevisionMoves = new Map();
    const view = replayMovesOf(moves);
    view.noteOwned!('R', 'same', 'same');
    const save = vi.fn(
      async (_evidence: { recreatedCopies: Record<string, Record<string, string>> }) => undefined
    );
    const onError = vi.fn();
    await saveRecreatedCopies(moves, save, onError);
    // A same-id re-create saves its link: a re-run must still skip that copy (#9741).
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenLastCalledWith({
      recreatedCopies: {},
      recreatedLinks: { R: [{ from: 'same', to: 'same' }] },
    });
    view.noteOwned!('R', 'a', 'b');
    save.mockRejectedValueOnce(new Error('denied'));
    await saveRecreatedCopies(moves, save, onError);
    expect(onError).toHaveBeenCalledTimes(1);
    await saveRecreatedCopies(moves, save, onError);
    await saveRecreatedCopies(moves, save, onError);
    expect(save).toHaveBeenCalledTimes(3);
    expect(save).toHaveBeenLastCalledWith({
      recreatedCopies: { R: { a: 'b' } },
      recreatedLinks: {
        R: [
          { from: 'same', to: 'same' },
          { from: 'a', to: 'b' },
        ],
      },
    });
    const journal = {
      journalVersion: 1,
      stackName: 'S',
      region: 'us-east-1',
      segments: [{ ...seg([]), reason: 'interrupted', initialDeploy: false, ...save.mock.lastCall![0] }],
    };
    expect(() => parseRollbackJournal(JSON.stringify(journal), 'S')).not.toThrow();
  });

  it('runs saves one at a time', async () => {
    const moves: RevisionMoves = new Map();
    const view = replayMovesOf(moves);
    const order: string[] = [];
    const save = vi.fn(async (evidence: { recreatedCopies: Record<string, Record<string, string>> }) => {
      order.push(`start ${Object.keys(evidence.recreatedCopies['R']!).length}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
      order.push('end');
    });
    view.noteOwned!('R', 'a', 'b');
    const first = saveRecreatedCopies(moves, save, vi.fn());
    view.noteOwned!('R', 'c', 'd');
    const second = saveRecreatedCopies(moves, save, vi.fn());
    await Promise.all([first, second]);
    expect(order).toEqual(['start 2', 'end']);
  });

  it('warns with what the journal write answered and how a re-run treats the copies', async () => {
    const moves: RevisionMoves = new Map();
    replayMovesOf(moves).noteOwned!('R', 'a', 'b');
    const logger = { warn: vi.fn() };
    const saver = recreatedCopiesSaver(
      { addRollbackJournalEvidence: vi.fn().mockRejectedValue(new Error('AccessDenied')) },
      'S',
      'us-east-1',
      logger
    );
    saver.replaying(moves, { timestamp: 1 });
    await saver.save();
    expect(String(logger.warn.mock.calls[0]![0])).toMatch(
      /Could not save to the rollback journal which copies this rollback re-created: .*AccessDenied.*a re-run cannot tell that it re-created them, and skips them with a warning/
    );
  });
});

describe("the automatic rollback's step saves (#9446)", () => {
  const engine = (calls: string[]) => ({
    stackRegion: 'us-east-1',
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    recordedImports: [],
    recordedOutputReads: [],
    crossStackReadKeyNormalizer: () => (name: string) => name,
    withParentInfo: (state: StackState) => state,
    options: { eventRecorder: { runId: 'run-1' } },
    stateBackend: {
      saveState: vi.fn(async () => {
        calls.push('state');
        return 'e';
      }),
      addRollbackJournalEvidence: vi.fn(
        async (_s: string, _r: string, _e: unknown, at?: { timestamp: number; runId?: string }) => {
          calls.push(`evidence@${at?.timestamp}${at?.runId === undefined ? '' : `/${at.runId}`}`);
        }
      ),
      readOwnStateWrite: vi.fn().mockResolvedValue({ kind: 'foreign' }),
      stackRef: (stack: string, region: string) => `${stack} (${region})`,
    },
  });
  const current: StackState = {
    version: 19,
    stackName: 'S',
    region: 'us-east-1',
    resources: {},
    outputs: {},
    lastModified: 0,
  };
  const run = async (segmentTimestamp: number | undefined): Promise<string[]> => {
    const calls: string[] = [];
    const steps = rollbackStepSaves(
      engine(calls) as never,
      'S',
      current,
      {},
      [],
      [],
      { current: undefined },
      segmentTimestamp
    );
    const revisionMoves: RevisionMoves = new Map();
    replayMovesOf(revisionMoves).noteOwned!('R', 'a', 'b');
    const hooks = rollbackStepHooks(steps, {
      orphaned: [],
      rolledBackCreates: [],
      superseded: [],
      revisionMoves,
    });
    await hooks.afterOp('R');
    return calls;
  };

  it('saves the evidence before the state, on its own journaled segment by timestamp', async () => {
    expect(await run(7)).toEqual(['evidence@7/run-1', 'state']);
    // No segment to hold the re-create's link: no state save records its copy (#9741).
    expect(await run(undefined)).toEqual([]);
  });

  it('saves no evidence once another process took the record', async () => {
    const calls: string[] = [];
    const e = engine(calls);
    // A failed conditional save over a body another process wrote: the save is declined.
    e.stateBackend.saveState.mockRejectedValue(new Error('precondition'));
    const steps = rollbackStepSaves(e as never, 'S', current, {}, [], [], { current: 'e0' }, 7);
    const revisionMoves: RevisionMoves = new Map();
    const view = replayMovesOf(revisionMoves);
    view.noteOwned!('R', 'a', 'b');
    const progress = { orphaned: [], rolledBackCreates: [], superseded: [], revisionMoves };
    await steps.saveRecreatedCopies!(progress);
    expect(await steps.save(progress)).toBe(false);
    view.noteOwned!('R', 'c', 'd');
    await steps.saveRecreatedCopies!(progress);
    expect(calls.filter((c) => c.startsWith('evidence'))).toHaveLength(1);
  });
});
