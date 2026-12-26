/**
 * Class closure for go-to-k/cdkd#9435: an arm that acts on a record (an AWS
 * call for it, dropping it, or a write to it) whose physical id is not the
 * id the op journaled needs evidence that a rollback re-create made that copy
 * from the op's id: the record's own `recreatedFrom`, naming the op's id and
 * the record's. A re-point move (a held reversal notes one), equal properties,
 * or a stamp for another copy or from another id is none. An in-place op's own copy before the update (its
 * previous id) is its own. Walks CREATE (through `withRecreatedId`, as the
 * replay does), in-place UPDATE (same and changed id) and replacement UPDATE
 * (create-first, delete-first, retained or not) ops against records on the
 * op's id, its previous id, another attempt's copy and a moved copy, over
 * every move mode, property bag and deletion policy. `orphan-flag` (the
 * user's `--orphan`) is out of the class.
 */
import { describe, it, expect } from 'vite-plus/test';
import { classifyRollbackOp } from '../../../src/deployment/rollback-executor/plan.js';
import {
  withRecreatedId,
  type ReplayMoves,
} from '../../../src/deployment/rollback-executor/plan/classify.js';
import type {
  CompletedOperation,
  RollbackActionKind,
} from '../../../src/deployment/rollback-executor/types.js';
import type { ResourceState } from '../../../src/types/state.js';

const TYPE = 'AWS::SNS::Topic';
const arn = (name: string) => `arn:aws:sns:us-east-1:123456789012:${name}`;
const OP_ID = arn('op');
const PREV_ID = arn('prev');
const OTHER_ID = arn('later');
const MOVED_ID = arn('moved');

const ACTS_ON_RECORD: ReadonlySet<RollbackActionKind> = new Set([
  'revert',
  'delete',
  'delete-with-final-snapshot',
  'orphan-retain',
  'reverse-replacement',
  'reverse-replacement-readopt',
  'restore-policies',
]);

type Shape = 'create' | 'in-place' | 'in-place-id-change' | 'create-first' | 'delete-first';
const SHAPES: readonly Shape[] = [
  'create',
  'in-place',
  'in-place-id-change',
  'create-first',
  'delete-first',
];
const PREVIOUS = { DisplayName: 'v1' };
const FORWARD = { DisplayName: 'v2' };
const LATER = { DisplayName: 'v3' };

function rec(
  physicalId: string,
  properties: Record<string, unknown>,
  deletionPolicy?: 'Retain' | 'Delete' | 'Snapshot'
): ResourceState {
  return {
    physicalId,
    resourceType: TYPE,
    properties,
    attributes: {},
    dependencies: [],
    provisionedBy: 'sdk',
    ...(deletionPolicy !== undefined && { deletionPolicy }),
  };
}

function withStamp(record: ResourceState, stamp: ResourceState['recreatedFrom']): ResourceState {
  return stamp === undefined ? record : { ...record, recreatedFrom: stamp };
}

function opOf(shape: Shape, physicalId: string | undefined, retained: boolean): CompletedOperation {
  if (shape === 'create') {
    return {
      logicalId: 'T',
      changeType: 'CREATE',
      resourceType: TYPE,
      provisionedBy: 'sdk',
      physicalId,
      properties: FORWARD,
    };
  }
  const inPlace = shape === 'in-place' || shape === 'in-place-id-change';
  const previousId = shape === 'in-place' ? (physicalId ?? OP_ID) : PREV_ID;
  return {
    logicalId: 'T',
    changeType: 'UPDATE',
    resourceType: TYPE,
    provisionedBy: 'sdk',
    physicalId,
    properties: FORWARD,
    previousState: rec(previousId, PREVIOUS, 'Delete'),
    wasReplaced: !inPlace,
    oldResourceRetained: retained,
    ...(shape === 'delete-first' && { oldDeletedBeforeCreate: true }),
  };
}

/**
 * `repoint`: a move only (a held reversal notes one); `owned`: the record says a rollback
 * re-created it from OP_ID; `stamp-other-copy` / `stamp-other-from`: a stamp naming another copy,
 * or another source id. Every mode but `none` also carries the move OP_ID -> MOVED_ID.
 */
type MoveMode = 'none' | 'repoint' | 'owned' | 'stamp-other-copy' | 'stamp-other-from';
const MODES: readonly MoveMode[] = ['none', 'repoint', 'owned', 'stamp-other-copy', 'stamp-other-from'];

function stampOf(mode: MoveMode, recordId: string): ResourceState['recreatedFrom'] {
  if (mode === 'owned') return { from: OP_ID, to: recordId };
  if (mode === 'stamp-other-copy') return { from: OP_ID, to: OTHER_ID === recordId ? MOVED_ID : OTHER_ID };
  if (mode === 'stamp-other-from') return { from: PREV_ID === recordId ? OTHER_ID : PREV_ID, to: recordId };
  return undefined;
}

function movesOf(mode: MoveMode): ReplayMoves {
  const on = mode !== 'none';
  return {
    // Substitutes the moved id inside the bag, as a moved dependency value would be.
    withMoves: (record) =>
      on
        ? (JSON.parse(
            JSON.stringify(record.properties ?? {}).replaceAll(OP_ID, MOVED_ID)
          ) as Record<string, unknown>)
        : record.properties,
    movedTo: (id) => (on && id === OP_ID ? MOVED_ID : undefined),
    isMoveTarget: (id) => on && id === MOVED_ID,
  };
}

interface Case {
  label: string;
  shape: Shape;
  mode: MoveMode;
  op: CompletedOperation;
  current: ResourceState;
  moves: ReplayMoves;
}

function* cases(): Generator<Case> {
  for (const shape of SHAPES) {
    for (const opId of [OP_ID, undefined]) {
      for (const recordId of [OP_ID, PREV_ID, OTHER_ID, MOVED_ID]) {
        for (const mode of MODES) {
          for (const props of [PREVIOUS, FORWARD, LATER]) {
            for (const policy of [undefined, 'Retain', 'Snapshot', 'Delete'] as const) {
              for (const retained of [false, true]) {
                yield {
                  label: `${shape} op=${opId ?? '-'} record=${recordId} moves=${mode} props=${String(props['DisplayName'])} policy=${policy ?? '-'} retained=${retained}`,
                  shape,
                  mode,
                  op: opOf(shape, opId, retained),
                  current: withStamp(rec(recordId, props, policy), stampOf(mode, recordId)),
                  moves: movesOf(mode),
                };
              }
            }
          }
        }
      }
    }
  }
}

const inPlace = (c: Case): boolean => c.shape === 'in-place' || c.shape === 'in-place-id-change';

/** The op's own copy: its journaled id, its previous id in place, or one this replay re-created. */
const owns = (c: Case): boolean =>
  c.op.physicalId === undefined ||
  c.current.physicalId === c.op.physicalId ||
  (inPlace(c) && c.current.physicalId === c.op.previousState?.physicalId) ||
  (c.current.recreatedFrom?.from === c.op.physicalId &&
    c.current.recreatedFrom?.to === c.current.physicalId);

/** A replacement whose record is back on its old copy is done, whatever its id. */
const oldCopyBack = (c: Case): boolean =>
  !inPlace(c) && c.shape !== 'create' && c.current.physicalId === c.op.previousState?.physicalId;

describe('an arm acts on a record with another id only on re-create evidence (#9435 class)', () => {
  const all = [...cases()].map((c) => {
    const state = { T: c.current };
    const op = withRecreatedId(c.op, state, c.moves);
    return { ...c, action: classifyRollbackOp(op, state, new Set(), c.moves) };
  });
  const count = (pred: (c: (typeof all)[number]) => boolean) => all.filter(pred).length;

  it('no acting arm meets a record the op does not own', () => {
    const violations = all
      .filter((c) => ACTS_ON_RECORD.has(c.action) && !owns(c) && !oldCopyBack(c))
      .map((c) => `${c.label} -> ${c.action}`);
    expect(violations).toEqual([]);
  });

  it('an in-place op reads a record it does not own as done only by skipping it', () => {
    const done = all
      .filter((c) => inPlace(c) && c.action === 'skip-already-done' && !owns(c))
      .map((c) => c.label);
    expect(done).toEqual([]);
  });

  it('a replacement reads a third copy as its old one put back only on a stamp from its old id', () => {
    const done = all
      .filter(
        (c) =>
          (c.shape === 'create-first' || c.shape === 'delete-first') &&
          c.action === 'skip-already-done' &&
          c.current.physicalId !== c.op.previousState?.physicalId &&
          !(c.current.recreatedFrom?.from === c.op.previousState?.physicalId &&
            c.current.recreatedFrom?.to === c.current.physicalId)
      )
      .map((c) => c.label);
    expect(done).toEqual([]);
  });

  it('an in-place UPDATE that owns its record and has work left still reverts', () => {
    const overSkipped = all
      .filter(
        (c) =>
          inPlace(c) &&
          c.op.physicalId !== undefined &&
          owns(c) &&
          c.current.properties?.['DisplayName'] !== PREVIOUS.DisplayName
      )
      .filter((c) => c.action !== 'revert')
      .map((c) => `${c.label} -> ${c.action}`);
    expect(overSkipped).toEqual([]);
  });

  it('reaches every acting arm and each kind of non-evidence', () => {
    for (const kind of ACTS_ON_RECORD) {
      expect(count((c) => c.action === kind), kind).toBeGreaterThanOrEqual(4);
    }
    for (const mode of ['repoint', 'stamp-other-copy', 'stamp-other-from'] as const) {
      for (const shape of ['create', 'in-place', 'create-first'] as const) {
        expect(
          count(
            (c) =>
              c.shape === shape &&
              c.mode === mode &&
              c.current.physicalId === MOVED_ID &&
              c.op.physicalId !== undefined &&
              c.action === 'skip-mismatch'
          ),
          `${shape} ${mode}`
        ).toBeGreaterThanOrEqual(4);
      }
    }
    for (const shape of ['create', 'in-place', 'create-first'] as const) {
      expect(
        count(
          (c) =>
            c.shape === shape &&
            c.mode === 'owned' &&
            c.current.physicalId === MOVED_ID &&
            ACTS_ON_RECORD.has(c.action)
        ),
        `${shape} owned`
      ).toBeGreaterThanOrEqual(4);
    }
  });
});
