/**
 * The pre-flight before an older journal segment runs: what a newer segment's records reach
 * through other newer records, which of this segment's ops own them, and which delete a copy.
 */
import { restoredFingerprint } from '../../../src/state/newer-ids.js';
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  previewNestedChildRevert,
  printRollbackPlanSegments,
} from '../../../src/cli/commands/rollback/preview.js';
import {
  newerReaderHit,
  newerReaderRefusal,
  ROLLBACK_SEGMENT_READ_BY_NEWER,
} from '../../../src/deployment/rollback-executor/newer-readers-preflight.js';
import type {
  CompletedOperation,
  FailedOperation,
} from '../../../src/deployment/rollback-executor.js';
import {
  addRecreatedCopies,
  type RevisionMoves,
} from '../../../src/deployment/rollback-executor/revision-readers.js';
import type { ResourceState } from '../../../src/types/state.js';

const TYPE = 'AWS::SNS::Topic';
const CR = 'Custom::Thing';
const rec = (physicalId: string, deps: string[] = [], extra: Partial<ResourceState> = {}) =>
  ({
    physicalId,
    resourceType: TYPE,
    properties: { DisplayName: physicalId },
    attributes: {},
    dependencies: deps,
    provisionedBy: 'sdk',
    ...extra,
  }) as ResourceState;
const op = (logicalId: string, extra: Partial<CompletedOperation>): CompletedOperation => ({
  logicalId,
  changeType: 'UPDATE',
  resourceType: TYPE,
  provisionedBy: 'sdk',
  ...extra,
});
/** A's delete-first replacement: a-old -> a-new. */
const reverseA = op('A', {
  physicalId: 'a-new',
  previousState: rec('a-old'),
  oldResourceRetained: false,
  oldDeletedBeforeCreate: true,
});
/** An in-place update of `id`, reverted onto the properties it had before. */
const inPlace = (id: string, physicalId: string, extra: Partial<CompletedOperation> = {}) =>
  op(id, {
    physicalId,
    previousState: rec(physicalId, [], {
      resourceType: extra.resourceType ?? TYPE,
      properties: { DisplayName: `${id}-before` },
    }),
    ...extra,
  });

const hit = (
  operations: CompletedOperation[],
  state: Record<string, ResourceState>,
  newer: string[],
  failedOperations: FailedOperation[] = [],
  moves: RevisionMoves = new Map(),
  orphans: string[] = [],
  orphanedReaders?: ReadonlyMap<string, ReadonlySet<string>>
) =>
  newerReaderHit({
    operations,
    failedOperations,
    stateResources: state,
    newerIds: new Set(newer),
    orphanLogicalIds: new Set(orphans),
    moves,
    orphanedReaders,
  });

describe('newerReaderHit: the walk (#9400)', () => {
  it('a newer record reading a copy this segment replaces', () => {
    const state = { A: rec('a-new'), T: rec('t-new', ['A']) };
    expect(hit([reverseA], state, ['T'])).toEqual({ reader: 'T', target: 'A' });
  });

  it('through another newer record (two hops), and through a newer cycle', () => {
    const twoHop = { A: rec('a-new'), M: rec('m-1', ['A']), T: rec('t-new', ['M']) };
    expect(hit([reverseA], twoHop, ['T', 'M'])).toEqual({ reader: 'M', target: 'A' });
    const cycle = { A: rec('a-new'), M: rec('m-1', ['T', 'A']), T: rec('t-new', ['M']) };
    expect(hit([reverseA], cycle, ['T', 'M'])).toEqual({ reader: 'M', target: 'A' });
  });

  it('stops at a record no newer deploy wrote and this segment leaves untouched', () => {
    const untouched = { A: rec('a-new'), M: rec('m-1', ['A']), T: rec('t-new', ['M']) };
    expect(hit([reverseA], untouched, ['T'])).toBeUndefined();
    // N reads X, which this segment reverts in place: the revert changes what N reads.
    const nxc = { N: rec('n-1', ['X']), X: rec('x-1', ['C']), C: rec('c-1') };
    const ops = [inPlace('X', 'x-1'), op('C', { changeType: 'CREATE', physicalId: 'c-1' })];
    expect(hit(ops, nxc, ['N'])).toEqual({ reader: 'N', target: 'X' });
  });

  it('ends on a newer cycle that reaches nothing it deletes', () => {
    const state = { A: rec('a-new'), M: rec('m-1', ['T']), T: rec('t-new', ['M']) };
    expect(hit([reverseA], state, ['T', 'M'])).toBeUndefined();
  });

  it('not a newer record no longer in state, or one reading nothing this segment deletes', () => {
    expect(hit([reverseA], { A: rec('a-new') }, ['T'])).toBeUndefined();
    expect(hit([reverseA], { A: rec('a-new'), T: rec('t-new') }, ['T'])).toBeUndefined();
    expect(hit([reverseA], { A: rec('a-new'), T: rec('t-new', ['A']) }, [])).toBeUndefined();
  });
});

/** A newer replay's re-create of T's old copy, saved in the journal (#9446). */
const RECREATED_T = { T: { 't-0': 't-new' } };
/** The newer segment's own copy of T, since replaced: the record's t-new is no copy of its (#9446). */
const T_R0 = 't-r0';

describe('newerReaderHit: every act but a skip (#9400)', () => {
  const t = { T: rec('t-new', ['A']) };

  it('a CREATE (delete, and under DeletionPolicy Snapshot), and a re-adopt', () => {
    const createA = op('A', { changeType: 'CREATE', physicalId: 'a-1' });
    expect(hit([createA], { A: rec('a-1'), ...t }, ['T'])).toEqual({ reader: 'T', target: 'A' });
    expect(
      hit([createA], { A: rec('a-1', [], { deletionPolicy: 'Snapshot' }), ...t }, ['T'])
    ).toEqual({ reader: 'T', target: 'A' });
    const readopt = { ...reverseA, oldDeletedBeforeCreate: false, oldResourceRetained: true };
    expect(hit([readopt], { A: rec('a-new'), ...t }, ['T'])).toEqual({ reader: 'T', target: 'A' });
  });

  it("classifies as the run does: a CREATE the newest replay re-created under a moved id", () => {
    // S1 created A as a-1; S3's replay re-created it as a-3 and noted the move.
    const createA = op('A', {
      changeType: 'CREATE',
      physicalId: 'a-1',
      properties: { DisplayName: 'a-3' },
    });
    const moves: RevisionMoves = new Map([['A', new Map([['a-1', 'a-3']])]]);
    addRecreatedCopies(moves, { A: { 'a-1': 'a-3' } });
    expect(hit([createA], { A: rec('a-3'), ...t }, ['T', 'A'], [], moves)).toEqual({
      reader: 'T',
      target: 'A',
    });
  });

  it('an in-place revert of any type, and a policies restore; not a skip', () => {
    expect(hit([inPlace('A', 'a-1')], { A: rec('a-1'), ...t }, ['T'])).toEqual({
      reader: 'T',
      target: 'A',
    });
    const crA = inPlace('A', 'a-1', { resourceType: CR });
    expect(hit([crA], { A: rec('a-1', [], { resourceType: CR }), ...t }, ['T'])).toEqual({
      reader: 'T',
      target: 'A',
    });
    const policies = op('A', {
      physicalId: 'a-1',
      previousState: rec('a-1', [], { deletionPolicy: 'Retain' }),
    });
    expect(hit([policies], { A: rec('a-1'), ...t }, ['T'])).toEqual({ reader: 'T', target: 'A' });
    // Already reverted: the record equals the previous one, so the replay skips it.
    const done = op('A', { physicalId: 'a-1', previousState: rec('a-1') });
    expect(hit([done], { A: rec('a-1'), ...t }, ['T'])).toBeUndefined();
  });

  it('a revert that moves a value its old one stops naming (a group path move frees its ARN)', () => {
    const GROUP = 'AWS::IAM::Group';
    const groupA = inPlace('A', 'g-1', {
      resourceType: GROUP,
      previousState: rec('g-1', [], {
        resourceType: GROUP,
        properties: { Path: '/old/' },
        attributes: { Arn: 'arn:aws:iam::111111111111:group/old/g-1' },
      }),
    });
    const state = { A: rec('g-1', [], { resourceType: GROUP }), ...t };
    expect(hit([groupA], state, ['T'])).toEqual({ reader: 'T', target: 'A' });
  });

  it('a failed create, and a failed update it reverts; not a failed op it skips', () => {
    const failedCreate = {
      logicalId: 'A',
      changeType: 'CREATE',
      resourceType: TYPE,
      physicalIdRecoveredFromError: true,
      physicalId: 'a-1',
    } as unknown as FailedOperation;
    expect(hit([], { ...t }, ['T'], [failedCreate])).toEqual({ reader: 'T', target: 'A' });
    const failedUpdate = (resourceType: string) =>
      ({
        logicalId: 'A',
        changeType: 'UPDATE',
        resourceType,
        physicalId: 'a-1',
        previousState: rec('a-1', [], { resourceType, properties: { DisplayName: 'a-before' } }),
        attemptedProperties: { DisplayName: 'a-after' },
      }) as unknown as FailedOperation;
    const state = (resourceType: string) => ({ A: rec('a-1', [], { resourceType }), ...t });
    expect(hit([], state(TYPE), ['T'], [failedUpdate(TYPE)])).toEqual({ reader: 'T', target: 'A' });
    // No record of A: the replay skips its failed update.
    expect(hit([], { ...t }, ['T'], [failedUpdate(TYPE)])).toBeUndefined();
  });

  it('a failed create under DeletionPolicy Snapshot, and a failed delete-first re-create', () => {
    const DB = 'AWS::RDS::DBInstance';
    const snapshotCreate = {
      logicalId: 'A',
      changeType: 'CREATE',
      resourceType: DB,
      physicalIdRecoveredFromError: true,
      physicalId: 'a-1',
      deletionPolicy: 'Snapshot',
    } as unknown as FailedOperation;
    expect(hit([], { ...t }, ['T'], [snapshotCreate])).toEqual({ reader: 'T', target: 'A' });
    const deleteFirst = {
      logicalId: 'A',
      changeType: 'UPDATE',
      resourceType: TYPE,
      physicalId: 'a-1',
      oldDeletedBeforeCreate: true,
      previousState: rec('a-0'),
      attemptedProperties: { DisplayName: 'a-after' },
    } as unknown as FailedOperation;
    expect(hit([], { A: rec('a-1'), ...t }, ['T'], [deleteFirst])).toEqual({
      reader: 'T',
      target: 'A',
    });
  });
});

describe('newerReaderHit: what owns a newer record (#9400)', () => {
  const state = { A: rec('a-new'), T: rec('t-new', ['A']) };

  const revertT = (deps: string[]) =>
    op('T', {
      physicalId: 't-new',
      previousState: rec('t-new', deps, { properties: { DisplayName: 't-before' } }),
    });

  it('a revert, restore-policies and skip-already-done leave it as the older deploy left it', () => {
    const sameT = op('T', { physicalId: 't-new', previousState: rec('t-new', ['A']) });
    const policiesT = op('T', {
      physicalId: 't-new',
      previousState: rec('t-new', ['A'], { deletionPolicy: 'Retain' }),
    });
    for (const owner of [revertT(['A']), sameT, policiesT]) {
      expect(hit([reverseA, owner], state, ['T'])).toBeUndefined();
    }
  });

  it('not a revert reading an --orphan id: a reader held behind it keeps the newer copy', () => {
    const withB = { ...state, B: rec('b-1') };
    expect(hit([reverseA, revertT(['A', 'B'])], withB, ['T'], [], new Map(), ['B'])).toEqual({
      reader: 'T',
      target: 'A',
    });
    expect(hit([reverseA, revertT(['A', 'B'])], withB, ['T'])).toBeUndefined();
  });

  it('not a skip or a policies restore of a record a later deploy changed since', () => {
    // The record names T's old copy, but a newer deploy rewrote it to read A's new name.
    const reversedT = op('T', {
      physicalId: 't-1',
      previousState: rec('t-0', ['A']),
      oldResourceRetained: false,
    });
    const rewritten = { A: rec('a-new'), T: rec('t-0', ['A'], { properties: { Ref: 'a-new' } }) };
    expect(hit([reverseA, reversedT], rewritten, ['T'])).toEqual({ reader: 'T', target: 'A' });
    const asLeft = { A: rec('a-new'), T: rec('t-0', ['A']) };
    expect(hit([reverseA, reversedT], asLeft, ['T'])).toBeUndefined();
  });

  it('an --orphan reader whose dependency this segment changes in place, not drops', () => {
    const held = new Map([['T', new Set(['A'])]]);
    const GROUP = 'AWS::IAM::Group';
    const groupPath = op('A', {
      resourceType: GROUP,
      physicalId: 'g-1',
      previousState: rec('g-1', [], { resourceType: GROUP, properties: { Path: '/old/' } }),
    });
    const groupState = {
      A: rec('g-1', [], { resourceType: GROUP, properties: { Path: '/new/' } }),
      T: rec('t-new', ['A']),
    };
    expect(hit([groupPath], groupState, ['T'], [], new Map(), ['T'], held)).toEqual({
      reader: 'T',
      target: 'A',
    });
    const DB = 'AWS::RDS::DBInstance';
    const port = op('A', {
      resourceType: DB,
      physicalId: 'db-1',
      previousState: rec('db-1', [], { resourceType: DB, properties: { Port: '5432' } }),
    });
    const dbState = {
      A: rec('db-1', [], {
        resourceType: DB,
        properties: { Port: '5433' },
        attributes: { 'Endpoint.Port': '5433' },
      }),
      T: rec('t-new', ['A']),
    };
    expect(hit([port], dbState, ['T'], [], new Map(), ['T'], held)).toEqual({
      reader: 'T',
      target: 'A',
    });
  });

  it('an --orphan reader of an id this segment both changes and then drops: the change counts', () => {
    const held = new Map([['T', new Set(['A'])]]);
    const state = { A: rec('a-1'), T: rec('t-new', ['A']) };
    const createA = op('A', { changeType: 'CREATE', physicalId: 'a-1' });
    expect(hit([createA], state, ['T'], [], new Map(), ['T'], held)).toBeUndefined();
    expect(hit([inPlace('A', 'a-1'), createA], state, ['T'], [], new Map(), ['T'], held)).toEqual({
      reader: 'T',
      target: 'A',
    });
  });

  it('an --orphan id is no newer reader only while this run holds what it reads', () => {
    const state = { A: rec('a-new'), T: rec('t-new', ['A']) };
    const held = new Map([['T', new Set(['A'])]]);
    expect(hit([reverseA], state, ['T'], [], new Map(), ['T'], held)).toBeUndefined();
    // The run holds nothing, or not everything this segment acts on, for it.
    const nothing = new Map([['T', new Set<string>()]]);
    expect(hit([reverseA], state, ['T'], [], new Map(), ['T'], nothing)).toEqual({
      reader: 'T',
      target: 'A',
    });
    const withB = { ...state, B: rec('b-1'), T: rec('t-new', ['A', 'B']) };
    const createB = op('B', { changeType: 'CREATE', physicalId: 'b-1' });
    expect(hit([reverseA, createB], withB, ['T'], [], new Map(), ['T'], held)?.reader).toBe('T');
    // What it reads and this segment leaves alone needs no hold.
    expect(hit([reverseA], withB, ['T'], [], new Map(), ['T'], held)).toBeUndefined();
    // A re-run after T's own segment popped: no op of T, so nothing holds A for it.
    expect(hit([reverseA], state, ['T'], [], new Map(), ['T'], new Map())).toEqual({
      reader: 'T',
      target: 'A',
    });
  });

  it('not a reversal of it: its copy can be held', () => {
    const reverseT = op('T', {
      physicalId: 't-new',
      previousState: rec('t-old', ['A']),
      oldResourceRetained: false,
    });
    expect(hit([reverseA, reverseT], state, ['T'])).toEqual({ reader: 'T', target: 'A' });
  });

  it('owns a record through the moves the run already noted', () => {
    const moved = {
      A: rec('a-new'),
      X: rec('x-moved'),
      T: rec('t-new', ['A', 'X'], { properties: { Ref: 'x-moved' } }),
    };
    const sameModuloMove = op('T', {
      physicalId: 't-new',
      previousState: rec('t-new', ['A', 'X'], { properties: { Ref: 'x-old' } }),
    });
    const moves: RevisionMoves = new Map([['X', new Map([['x-old', 'x-moved']])]]);
    expect(hit([reverseA, sameModuloMove], moved, ['T'], [], moves)).toBeUndefined();
  });
});

describe('newerReaderHit: verdicts that leave AWS as it is, or refuse on their own (#9400)', () => {
  const t = { T: rec('t-new', ['A']) };

  it("an --orphan op: the orphaned resource stays as it is", () => {
    const state = { N: rec('n-1', ['T']), T: rec('t-1') };
    expect(hit([inPlace('T', 't-1')], state, ['N'], [], new Map(), ['T'])).toBeUndefined();
  });

  it('a CREATE under DeletionPolicy Retain, and a recorded delete', () => {
    const createA = op('A', { changeType: 'CREATE', physicalId: 'a-1' });
    const retained = { A: rec('a-1', [], { deletionPolicy: 'Retain' }), ...t };
    expect(hit([createA], retained, ['T'])).toBeUndefined();
    const deletedA = op('A', { changeType: 'DELETE', physicalId: 'a-1', previousState: rec('a-1') });
    expect(hit([deletedA], { A: rec('a-1'), ...t }, ['T'])).toBeUndefined();
  });

  it('a stale in-place update and an unroutable reversal, which refuse with their own errors', () => {
    const stale = inPlace('A', 'a-1');
    expect(hit([stale], { A: rec('a-9'), ...t }, ['T'])).toBeUndefined();
    const unroutable = { ...reverseA, previousResourceType: 'AWS::SQS::Queue' } as CompletedOperation;
    expect(hit([unroutable], { A: rec('a-new'), ...t }, ['T'])).toBeUndefined();
  });
});

describe('newerReaderRefusal (#9400)', () => {
  it('names the reader, the target and the way out, top-level or nested', () => {
    const top = newerReaderRefusal({ reader: 'T', target: 'A' }, 'S', false);
    expect((top as { code?: string }).code).toBe(ROLLBACK_SEGMENT_READ_BY_NEWER);
    expect(top.message).toContain('Not rolling back this journal segment: T,');
    expect(top.message).toContain("depends on A, which this segment's rollback would change");
    expect(top.message).toContain('Run `cdkd deploy S`');
    const nested = newerReaderRefusal({ reader: 'T', target: 'A' }, 'P~C', true);
    expect(nested.message).toContain('Re-deploy the top-level stack');
    expect(nested.message).not.toContain('cdkd deploy');
    expect(nested.message).not.toContain('--orphan');
  });
});

describe("a nested child's plan runs the pre-flight too (#9400)", () => {
  it('marks a child segment a newer child record reads as refused', async () => {
    const segment = (runId: string, operations: unknown[]) => ({
      runId,
      timestamp: 1,
      reason: 'nested-pending-parent',
      initialDeploy: false,
      operations,
    });
    const backend = {
      getState: vi.fn(async () => ({
        state: {
          version: 10,
          stackName: 'P~C',
          region: 'us-east-1',
          resources: { A: rec('a-1'), T: rec('t-new', ['A']) },
          outputs: {},
          lastModified: 0,
        },
      })),
      loadRollbackJournal: vi.fn().mockResolvedValue({
        segments: [
          segment('r1', [op('A', { changeType: 'CREATE', physicalId: 'a-1' })]),
          segment('r0', [op('T', { changeType: 'CREATE', physicalId: 't-new' })]),
        ],
      }),
    };
    const lines = (await previewNestedChildRevert(backend as never, 'P~C', 'us-east-1', 'r1', false)).join(
      '\n'
    );
    expect(lines).toContain('REFUSED: Not rolling back this journal segment: T,');
    expect(lines).toContain('Re-deploy the top-level stack');
  });
});

describe("a nested child's plan reads the copies newer rollbacks left live (#9767)", () => {
  const segment = (runId: string, timestamp: number, operations: unknown[], extra = {}) => ({
    runId,
    timestamp,
    reason: 'nested-pending-parent',
    initialDeploy: false,
    operations,
    ...extra,
  });
  const backendWith = (journal: Record<string, unknown>, resources: Record<string, unknown> = {}) => ({
    getState: vi.fn(async () => ({
      state: {
        version: 10,
        stackName: 'P~C',
        region: 'us-east-1',
        resources: { A: rec('a-1'), ...resources },
        outputs: {},
        lastModified: 0,
      },
    })),
    loadRollbackJournal: vi.fn().mockResolvedValue(journal),
  });
  const actsOnA = segment('r1', 1, [op('A', { changeType: 'CREATE', physicalId: 'a-1' })]);
  const preview = async (journal: Record<string, unknown>, resources: Record<string, unknown> = {}) =>
    (
      await previewNestedChildRevert(backendWith(journal, resources) as never, 'P~C', 'us-east-1', 'r1', false)
    ).join('\n');

  const kept = { logicalId: 'K', physicalId: 'k-2', resourceType: TYPE, reads: ['A'] };

  it('refuses a segment whose delete a copy on it reads, as the run does', async () => {
    const lines = await preview({
      journalVersion: 2,
      segments: [{ ...actsOnA, leftLiveCopies: [kept] }],
    });
    expect(lines).toContain('REFUSED: Not rolling back this journal segment: the copy of K at k-2');
  });

  it('refuses for certain a copy on it, though state shows its logical id unsettled', async () => {
    const lines = await preview(
      { journalVersion: 2, segments: [{ ...actsOnA, leftLiveCopies: [kept] }] },
      { K: { ...rec('k-1'), unsettledProperties: ['DisplayName'] } }
    );
    expect(lines).toContain('    REFUSED: Not rolling back this journal segment: the copy of K at k-2');
    expect(lines).not.toContain('May be REFUSED');
  });

  it('refuses nothing for a copy on an older segment, below this one', async () => {
    const lines = await preview({
      journalVersion: 2,
      segments: [segment('r1', 0, [], { leftLiveCopies: [kept] }), actsOnA],
    });
    expect(lines).not.toContain('REFUSED');
  });

  it("marks a segment a newer segment's Retain failed create reads as maybe refused", async () => {
    const failedCreate = {
      logicalId: 'K',
      changeType: 'CREATE',
      resourceType: TYPE,
      physicalId: 'k-2',
      attemptedProperties: { DisplayName: 'k-2' },
      deletionPolicy: 'Retain',
      reads: ['A'],
    };
    const lines = await preview({
      segments: [actsOnA, segment('r1', 2, [], { reason: 'no-rollback-failure', failedOperations: [failedCreate] })],
    });
    expect(lines).toContain('May be REFUSED at run time: Not rolling back this journal segment: the copy of K at k-2');
  });
  it("marks a segment a newer replacement's new copy UpdateReplacePolicy Retain may keep reads, from the record before its restore", async () => {
    const replaceX = op('X', { physicalId: 'x-1', previousState: rec('x-0'), reads: ['A'] });
    const lines = await preview(
      { segments: [actsOnA, segment('r1', 2, [replaceX])] },
      { X: rec('x-1', [], { updateReplacePolicy: 'Retain' }) }
    );
    expect(lines).toContain('May be REFUSED at run time: Not rolling back this journal segment: the copy of X at x-1');
  });
});

describe("a nested child's plan reads the moves its revert would (#9400)", () => {
  it("owns a newer record through a segment's carried moves, as the run does", async () => {
    const segment = (runId: string, operations: unknown[], extra: Record<string, unknown> = {}) => ({
      runId,
      timestamp: 1,
      reason: 'nested-pending-parent',
      initialDeploy: false,
      operations,
      ...extra,
    });
    // A replacement whose record a newer replay put back as T's old copy, modulo X's move.
    const sameModuloMove = op('T', {
      physicalId: 't-1',
      previousState: rec('t-0', ['A', 'X'], { properties: { Ref: 'x-old' } }),
      oldResourceRetained: false,
    });
    const backendWith = (carried: Record<string, unknown>) => ({
      getState: vi.fn(async () => ({
        state: {
          version: 10,
          stackName: 'P~C',
          region: 'us-east-1',
          resources: {
            A: rec('a-new'),
            X: rec('x-moved'),
            T: rec('t-new', ['A', 'X'], { properties: { Ref: 'x-moved' } }),
          },
          outputs: {},
          lastModified: 0,
        },
      })),
      loadRollbackJournal: vi.fn().mockResolvedValue({
        segments: [
          segment('r1', [reverseA, sameModuloMove], carried),
          segment('r0', [op('T', { changeType: 'CREATE', physicalId: T_R0 })]),
        ],
      }),
    });
    const plan = async (carried: Record<string, unknown>) =>
      (await previewNestedChildRevert(backendWith(carried) as never, 'P~C', 'us-east-1', 'r1', false)).join('\n');
    const restoredMoves = { X: { 'x-old': 'x-moved' } };
    expect(await plan({ restoredMoves, recreatedCopies: RECREATED_T })).not.toContain('REFUSED');
    // Equal properties modulo a move are no evidence that a reversal re-created T (#9446).
    expect(await plan({ restoredMoves })).toContain('REFUSED');
    expect(await plan({})).toContain('REFUSED');
  });
});

describe("a nested child's plan: its failed ops and where it stops (#9400)", () => {
  const childPlan = async (segments: unknown[], resources: Record<string, ResourceState>) => {
    const backend = {
      getState: vi.fn(async () => ({
        state: { version: 10, stackName: 'P~C', region: 'us-east-1', resources, outputs: {}, lastModified: 0 },
      })),
      loadRollbackJournal: vi.fn().mockResolvedValue({ segments }),
    };
    return (await previewNestedChildRevert(backend as never, 'P~C', 'us-east-1', 'r1', false)).join('\n');
  };
  const seg = (runId: string, reason: string, extra: Record<string, unknown>) => ({
    runId,
    timestamp: 1,
    reason,
    initialDeploy: false,
    operations: [],
    ...extra,
  });
  const newerT = seg('r0', 'nested-pending-parent', {
    operations: [op('T', { changeType: 'CREATE', physicalId: 't-new' })],
  });

  it('does not say REFUSED for a failed update a newer run of the plan reverts (#9601)', async () => {
    const now = rec('t-new', ['A']);
    const failedT = {
      ...op('T', { physicalId: 't-new', previousState: now }),
      attemptedProperties: { DisplayName: 'x' },
    };
    const segments = [
      seg('r1', 'nested-pending-parent', {
        operations: [op('A', { changeType: 'CREATE', physicalId: 'a-1' })],
        supersededLogicalIds: ['T'],
        restoredRecords: { T: restoredFingerprint(now)! },
      }),
      { ...seg('r2', 'nested-pending-parent', { failedOperations: [failedT] }), timestamp: 2 },
    ];
    const resources = { A: rec('a-1'), T: now };
    const backend = {
      getState: async () => ({
        state: { version: 10, stackName: 'P~C', region: 'us-east-1', resources, outputs: {}, lastModified: 0 },
      }),
      loadRollbackJournal: async () => ({ segments }),
    };
    const shared = [new Map(), new Map()] as const;
    const plan = async (runId: string) =>
      (await previewNestedChildRevert(backend as never, 'P~C', 'us-east-1', runId, false, ...shared)).join('\n');
    await plan('r2');
    const lines = await plan('r1');
    expect(lines).toContain('May be REFUSED at run time');
    expect(lines).not.toMatch(/^ *REFUSED/m);
  });

  it('says the oldest may be refused where a planned segment moves what a proven reader names (#9601)', async () => {
    const now = rec('t-new', ['A', 'B']);
    const at = (runId: string, timestamp: number, over: Record<string, unknown>) => ({
      ...seg(runId, 'nested-pending-parent', over),
      timestamp,
    });
    const middle = { operations: [op('B', { physicalId: 'b-new', previousState: rec('b-old') })] };
    // The proof reached the middle segment before an earlier attempt stopped.
    const proof = { supersededLogicalIds: ['T'], restoredRecords: { T: restoredFingerprint(now)! } };
    const plan = async (between: Record<string, unknown>, T: object = now) =>
      (
        await previewNestedChildRevert(
          {
            getState: async () => ({
              state: {
                version: 10,
                stackName: 'P~C',
                region: 'us-east-1',
                resources: { A: rec('a-1'), B: rec('b-new'), T },
                outputs: {},
                lastModified: 0,
              },
            }),
            loadRollbackJournal: async () => ({
              segments: [
                at('r1', 1, { operations: [op('A', { changeType: 'CREATE', physicalId: 'a-1' })] }),
                at('r1', 2, { ...between, ...proof }),
              ],
            }),
          } as never,
          'P~C',
          'us-east-1',
          'r1',
          false,
          new Map(),
          new Map()
        )
      ).join('\n');
    expect(await plan(middle)).toContain('May be REFUSED at run time');
    // The old copy was deleted before the replacement failed.
    const failed = {
      ...op('B', { physicalId: 'b-new', previousState: rec('b-old') }),
      attemptedProperties: {},
      replacementAttempt: 'old-delete-sent',
    };
    expect(await plan({ failedOperations: [failed] })).toContain('May be REFUSED at run time');
    // Its handler may answer another id when it is reverted.
    const thing = { ...now, resourceType: 'Custom::Thing' };
    const handled = {
      ...op('T', { physicalId: 't-new', previousState: thing }),
      resourceType: 'Custom::Thing',
    };
    expect(await plan({ operations: [handled] }, thing)).toContain('May be REFUSED at run time');
    expect(await plan({ operations: [] })).not.toContain('REFUSED');
  });

  it("refuses on a failed op's delete as the run does", async () => {
    const failedCreate = {
      logicalId: 'A',
      changeType: 'CREATE',
      resourceType: TYPE,
      physicalId: 'a-1',
    };
    const lines = await childPlan(
      [
        seg('r1', 'no-rollback-failure', {
          failedOperations: [failedCreate],
          supersededLogicalIds: ['T'],
        }),
      ],
      { A: rec('a-1'), T: rec('t-new', ['A']) }
    );
    expect(lines).toContain('REFUSED: Not rolling back this journal segment: T,');
  });

  it('plans no older segment of the run once one is refused', async () => {
    const olderB = seg('r1', 'nested-pending-parent', {
      operations: [op('B', { changeType: 'CREATE', physicalId: 'b-1' })],
    });
    const newerA = seg('r1', 'nested-pending-parent', {
      operations: [op('A', { changeType: 'CREATE', physicalId: 'a-1' })],
    });
    const lines = await childPlan([olderB, newerA, newerT], {
      A: rec('a-1'),
      B: rec('b-1'),
      T: rec('t-new', ['A']),
    });
    expect(lines).toContain('REFUSED');
    expect(lines).not.toMatch(/\bB\b/);
  });
});

describe("a nested child's plan shares its moves across parent segments, as its revert does (#9400)", () => {
  it('reads a move an earlier parent segment noted for the same child', async () => {
    const seg = (runId: string, operations: unknown[], extra: Record<string, unknown> = {}) => ({
      runId,
      timestamp: 1,
      reason: 'nested-pending-parent',
      initialDeploy: false,
      operations,
      ...extra,
    });
    const sameModuloMove = op('T', {
      physicalId: 't-1',
      previousState: rec('t-0', ['A', 'X'], { properties: { Ref: 'x-old' } }),
      oldResourceRetained: false,
    });
    const backend = {
      getState: vi.fn(async () => ({
        state: {
          version: 10,
          stackName: 'P~C',
          region: 'us-east-1',
          resources: {
            A: rec('a-new'),
            X: rec('x-moved'),
            T: rec('t-new', ['A', 'X'], { properties: { Ref: 'x-moved' } }),
          },
          outputs: {},
          lastModified: 0,
        },
      })),
      loadRollbackJournal: vi.fn().mockResolvedValue({
        segments: [
          seg('r1', [reverseA, sameModuloMove]),
          seg('r0', [op('T', { changeType: 'CREATE', physicalId: T_R0 })]),
          seg('r2', [], { restoredMoves: { X: { 'x-old': 'x-moved' } }, recreatedCopies: RECREATED_T }),
        ],
      }),
    };
    const plan = (moves?: Map<string, RevisionMoves>) =>
      previewNestedChildRevert(backend as never, 'P~C', 'us-east-1', 'r1', false, new Map(), moves);
    const shared = new Map<string, RevisionMoves>();
    await previewNestedChildRevert(backend as never, 'P~C', 'us-east-1', 'r2', false, new Map(), shared);
    expect((await plan(shared)).join('\n')).not.toContain('REFUSED');
    // A newer parent run's child segment loads on its own too, as the revert's does (#9446).
    expect((await plan()).join('\n')).not.toContain('REFUSED');
  });
});

describe("the parent's plan hands each child's moves from one parent segment to the next (#9400)", () => {
  for (const newerRow of ['completed', 'failed'] as const)
  it(`an older parent run's child plan reads a move a newer parent run's child segment carried (${newerRow} row)`, async () => {
    const childSeg = (runId: string, operations: unknown[], extra: Record<string, unknown> = {}) => ({
      runId,
      timestamp: 1,
      reason: 'nested-pending-parent',
      initialDeploy: false,
      operations,
      ...extra,
    });
    const sameModuloMove = op('T', {
      physicalId: 't-1',
      previousState: rec('t-0', ['A', 'X'], { properties: { Ref: 'x-old' } }),
      oldResourceRetained: false,
    });
    const STACK_TYPE = 'AWS::CloudFormation::Stack';
    const stackRec = (url: string) =>
      rec('child-arn', [], { resourceType: STACK_TYPE, properties: { TemplateURL: url } });
    const row = (from: string, to: string) =>
      op('Child', {
        resourceType: STACK_TYPE,
        physicalId: 'child-arn',
        properties: { TemplateURL: to },
        previousState: stackRec(from),
      });
    const parentSeg = (runId: string, operations: unknown[], extra: Record<string, unknown> = {}) => ({
      runId,
      timestamp: 1,
      reason: 'no-rollback-failure',
      initialDeploy: false,
      operations,
      ...extra,
    });
    const failedRow = {
      logicalId: 'Child',
      changeType: 'UPDATE',
      resourceType: STACK_TYPE,
      physicalId: 'child-arn',
      previousState: stackRec('x'),
      attemptedProperties: { TemplateURL: 'y' },
    };
    const newer =
      newerRow === 'completed'
        ? parentSeg('r2', [row('x', 'y')])
        : parentSeg('r2', [], { failedOperations: [failedRow] });
    const info: string[] = [];
    await printRollbackPlanSegments({
      journal: {
        journalVersion: 1,
        stackName: 'P',
        region: 'us-east-1',
        segments: [parentSeg('r1', [row('w', 'x')]), newer],
      },
      logger: { info: (m: unknown) => info.push(String(m)), warn: vi.fn(), debug: vi.fn() },
      options: { revertFailed: true },
      inSegmentScope: (_s: unknown, fn: () => Promise<unknown>) => fn(),
      planStateView: { Child: stackRec('y') },
      providerRegistry: {},
      region: 'us-east-1',
      setup: {
        stateBackend: {
          getState: vi.fn(async () => ({
            state: {
              version: 10,
              stackName: 'P~Child',
              region: 'us-east-1',
              resources: {
                A: rec('a-new'),
                X: rec('x-moved'),
                T: rec('t-new', ['A', 'X'], { properties: { Ref: 'x-moved' } }),
              },
              outputs: {},
              lastModified: 0,
            },
          })),
          loadRollbackJournal: vi.fn().mockResolvedValue({
            segments: [
              childSeg('r1', [reverseA, sameModuloMove]),
              childSeg('r0', [op('T', { changeType: 'CREATE', physicalId: T_R0 })]),
              childSeg('r2', [], {
                restoredMoves: { X: { 'x-old': 'x-moved' } },
                recreatedCopies: RECREATED_T,
              }),
            ],
          }),
        },
      },
      stackName: 'P',
      orphanLogicalIds: new Set(),
    } as never);
    expect(info.filter((line) => line.includes('replays its own journal'))).toHaveLength(2);
    expect(info.join('\n')).not.toContain('REFUSED');
  });
});


describe('newerReaderHit: a newer failed update the run leaves (#9838)', () => {
  const withFailed = (
    operations: CompletedOperation[],
    state: Record<string, ResourceState>,
    failedNewer: Record<string, string[]>,
    orphans: string[] = [],
    orphanedReaders?: ReadonlyMap<string, ReadonlySet<string>>
  ) =>
    newerReaderHit({
      operations,
      failedOperations: [],
      stateResources: state,
      newerIds: new Set(Object.keys(failedNewer)),
      orphanLogicalIds: new Set(orphans),
      moves: new Map(),
      orphanedReaders,
      failedNewer: new Map(Object.entries(failedNewer)),
    });

  it('refuses a call on the failed record itself, naming --revert-failed', () => {
    const state = { T: rec('t') };
    const found = withFailed([inPlace('T', 't')], state, { T: [] });
    expect(found).toEqual({ reader: 'T', target: 'T', failed: true });
    const message = newerReaderRefusal(found!, 'S', false).message;
    expect(message).toContain('`cdkd rollback S --revert-failed`');
    expect(message).toContain('Nothing was changed');
    expect(newerReaderRefusal(found!, 'S/Child', true).message).toContain(
      "top-level stack's rollback with --revert-failed"
    );
    // Without that failed update the same revert runs.
    expect(withFailed([inPlace('T', 't')], state, {})).toBeUndefined();
  });

  it('walks what the failed update read, beside what its record says', () => {
    const state = { A: rec('a'), T: rec('t') };
    expect(withFailed([inPlace('A', 'a')], state, { T: ['A'] })).toEqual({
      reader: 'T',
      target: 'A',
    });
    expect(withFailed([inPlace('A', 'a')], state, { T: [] })).toBeUndefined();
  });

  it("walks it even where this segment's op finds it already done: its record is not what AWS holds", () => {
    const state = {
      A: rec('a'),
      T: rec('t', [], { properties: { DisplayName: 'T-before' } }),
    };
    expect(withFailed([inPlace('A', 'a'), inPlace('T', 't')], state, { T: ['A'] })).toEqual({
      reader: 'T',
      target: 'A',
    });
  });

  it('not a revert held behind an --orphaned replacement: it sends nothing', () => {
    const state = { R: rec('r-new'), T: rec('t', ['R']) };
    const replaceR = op('R', { physicalId: 'r-new', previousState: rec('r-old'), wasReplaced: true });
    const heldT = inPlace('T', 't', {
      previousState: rec('t', ['R'], { properties: { DisplayName: 'T-before' } }),
    });
    expect(withFailed([replaceR, heldT], state, { T: [] }, ['R'])).toBeUndefined();
    expect(withFailed([replaceR, heldT], state, { T: [] })).toEqual({
      reader: 'T',
      target: 'T',
      failed: true,
    });
  });

  it('not a create whose delete an --orphan reader holds: the copy and its record stay', () => {
    const state = { O: rec('o', ['T']), T: rec('t') };
    const createT = op('T', { changeType: 'CREATE', physicalId: 't' });
    const holds = new Map([['O', new Set(['T'])]]);
    expect(withFailed([createT], state, { T: [] }, ['O'], holds)).toBeUndefined();
    expect(withFailed([createT], state, { T: [] })).toEqual({
      reader: 'T',
      target: 'T',
      failed: true,
    });
  });
});

describe('newerReaderHit: an --orphan reader behind a moved id (#9838)', () => {
  const replace = (id: string, deps: string[] = []) =>
    op(id, { physicalId: `${id}-new`, previousState: rec(`${id}-old`, deps), wasReplaced: true });

  it('an --orphan replacement moves nothing a held reader reads', () => {
    const state = { A: rec('A-new'), C: rec('c', ['A']), O: rec('o', ['C']) };
    const createC = op('C', { changeType: 'CREATE', physicalId: 'c' });
    const holds = new Map([['O', new Set(['C'])]]);
    // A moves: the held create C is repointed to A's old copy, a change under O.
    expect(hit([replace('A'), createC], state, ['O'], [], new Map(), ['O'], holds)).toEqual({
      reader: 'O',
      target: 'C',
    });
    // A is --orphan: its copy stays, so nothing repoints C.
    expect(
      hit([replace('A'), createC], state, ['O'], [], new Map(), ['O', 'A'], holds)
    ).toBeUndefined();
  });

  it("a held replacement's record goes back to its old copy: nothing repoints it", () => {
    const state = { A: rec('A-new'), B: rec('B-new', ['A']), O: rec('o', ['B']) };
    const holds = new Map([['O', new Set(['B'])]]);
    expect(
      hit([replace('A'), replace('B', ['A'])], state, ['O'], [], new Map(), ['O'], holds)
    ).toBeUndefined();
  });
});
