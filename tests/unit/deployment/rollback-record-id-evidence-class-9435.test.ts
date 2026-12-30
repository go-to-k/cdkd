/**
 * Class closure for go-to-k/cdkd#9435: the in-place UPDATE arm acts on a record
 * (a revert, or a policy restore, or reading it as done) whose physical id is
 * neither id the op journaled only on evidence that a re-create by a reversal
 * that ran, in this run or saved in the journal (#9445), made that copy from the
 * op's id, for the op's logical id (`recreatedFrom`). A
 * re-point move (a held reversal notes one), equal properties, or a re-create
 * for another logical id, from another id, or of another copy is none. Walks
 * in-place UPDATE ops (same and changed id) against records on the op's id, its
 * previous id, another attempt's copy and a moved copy, over every move mode,
 * property bag and deletion policy. The replacement and CREATE arms keep their
 * own recognition (go-to-k/cdkd#9446) and are left out.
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
import {
  loadSegmentMoves,
  replayMovesOf,
  type RevisionMoves,
} from '../../../src/deployment/rollback-executor/revision-readers.js';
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
 * `repoint`: a move only (a held reversal notes one); `owned`: a re-create of this run made the
 * record's copy from OP_ID for T; `owned-from-prev`: the same from PREV_ID; `owned-elsewhere`:
 * from OP_ID, but of another copy or for another logical id. Every mode but `none` also carries
 * the move OP_ID -> MOVED_ID.
 */
type MoveMode =
  | 'none'
  | 'repoint'
  | 'owned'
  | 'owned-from-prev'
  | 'owned-other-copy'
  | 'owned-other-logical'
  | CarriedMode;
/**
 * The real view of a re-run (#9445): `recreatedCopies` an earlier run saved and the pops carried
 * (OP_ID -> the record's copy, directly or through another re-created copy), or with the copy
 * marked as one a newer segment left (`heldCopies`).
 */
type CarriedMode = 'carried' | 'carried-chain' | 'carried-held';
const MODES: readonly MoveMode[] = [
  'none',
  'repoint',
  'owned',
  'owned-from-prev',
  'owned-other-copy',
  'owned-other-logical',
  'carried',
  'carried-chain',
  'carried-held',
];

function carriedMovesOf(mode: CarriedMode, recordId: string): ReplayMoves {
  const moves: RevisionMoves = new Map();
  loadSegmentMoves(moves, {
    timestamp: 1,
    operations: [],
    recreatedCopies: {
      T:
        mode === 'carried-chain' && recordId !== OTHER_ID
          ? { [OP_ID]: OTHER_ID, [OTHER_ID]: recordId }
          : { [OP_ID]: recordId },
    },
    ...(mode === 'carried-held' && { heldCopies: { T: [recordId] } }),
  });
  return replayMovesOf(moves);
}

function movesOf(mode: MoveMode, recordId: string): ReplayMoves {
  if (mode.startsWith('carried')) return carriedMovesOf(mode as CarriedMode, recordId);
  const on = mode !== 'none';
  const owner = mode === 'owned-other-logical' ? 'X' : 'T';
  const from = mode === 'owned-from-prev' ? PREV_ID : OP_ID;
  const to = mode === 'owned-other-copy' ? (recordId === OTHER_ID ? MOVED_ID : OTHER_ID) : recordId;
  const owns = mode.startsWith('owned');
  return {
    // Substitutes the moved id inside the bag, as a moved dependency value would be.
    withMoves: (record) =>
      on
        ? (JSON.parse(
            JSON.stringify(record.properties ?? {}).replaceAll(OP_ID, MOVED_ID)
          ) as Record<string, unknown>)
        : record.properties,
    recreatedFrom: (logicalId, fromId, copyId) =>
      owns && logicalId === owner && fromId === from && copyId === to,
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
                  current: rec(recordId, props, policy),
                  moves: movesOf(mode, recordId),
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

/**
 * The op's own copy: its journaled id, its previous id in place, or one a reversal that ran
 * re-created; never a copy a newer segment left marked (ids recur, #9446).
 */
const owns = (c: Case): boolean =>
  c.moves.heldCopy?.(c.op.logicalId, c.current.physicalId) !== true &&
  (c.op.physicalId === undefined ||
    c.current.physicalId === c.op.physicalId ||
    (inPlace(c) && c.current.physicalId === c.op.previousState?.physicalId) ||
    c.moves.recreatedFrom?.(c.op.logicalId, c.op.physicalId, c.current.physicalId) === true);

describe('an arm acts on a record with another id only on re-create evidence (#9435 class)', () => {
  const all = [...cases()].map((c) => {
    const state = { T: c.current };
    const op = withRecreatedId(c.op, state, c.moves);
    return { ...c, action: classifyRollbackOp(op, state, new Set(), c.moves) };
  });
  const count = (pred: (c: (typeof all)[number]) => boolean) => all.filter(pred).length;

  it('no acting arm meets a record the op does not own', () => {
    const violations = all
      .filter((c) => inPlace(c) && ACTS_ON_RECORD.has(c.action) && !owns(c))
      .map((c) => `${c.label} -> ${c.action}`);
    expect(violations).toEqual([]);
  });

  it('an in-place op reads a record it does not own as done only by refusing it', () => {
    const done = all
      .filter((c) => inPlace(c) && c.action === 'skip-already-done' && !owns(c))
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
    for (const kind of ['revert', 'restore-policies'] as const) {
      expect(count((c) => inPlace(c) && c.action === kind), kind).toBeGreaterThanOrEqual(4);
    }
    for (const mode of ['repoint', 'owned-other-copy', 'owned-other-logical'] as const) {
      for (const shape of ['in-place', 'in-place-id-change'] as const) {
        expect(
          count(
            (c) =>
              c.shape === shape &&
              c.mode === mode &&
              c.current.physicalId === MOVED_ID &&
              c.op.physicalId !== undefined &&
              c.action === 'refuse-stale-update'
          ),
          `${shape} ${mode}`
        ).toBeGreaterThanOrEqual(4);
      }
    }
    for (const shape of ['in-place', 'in-place-id-change'] as const) {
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
      for (const mode of ['carried', 'carried-chain'] as const) {
        expect(
          count(
            (c) =>
              c.shape === shape &&
              c.mode === mode &&
              c.current.physicalId === MOVED_ID &&
              c.op.physicalId !== undefined &&
              c.action === 'revert'
          ),
          `${shape} ${mode}`
        ).toBeGreaterThanOrEqual(4);
      }
      expect(
        count(
          (c) =>
            c.shape === shape &&
            c.mode === 'carried-held' &&
            c.current.physicalId === MOVED_ID &&
            c.op.physicalId !== undefined &&
            c.action === 'skip-mismatch'
        ),
        `${shape} carried-held`
      ).toBeGreaterThanOrEqual(4);
    }
  });
});
