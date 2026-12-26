/**
 * Class closure for go-to-k/cdkd#9435: every `classifyRollbackOp` arm that
 * sends AWS a call for the record, or drops the record, needs id evidence that
 * the record names the copy the op touched: the op's own id, or a copy this
 * replay moved that id to (for an in-place op, only by a reversal that ran:
 * a held reversal's re-point move does not count). Walks CREATE, in-place UPDATE (same and changed id)
 * and replacement UPDATE (create-first, delete-first) ops against records on
 * the op's id, another attempt's copy and a moved copy, with and without
 * moves, properties and policies. `orphan-flag` (the user's `--orphan`) and
 * `restore-policies` (a record-only write that keeps the record's id) are out
 * of the class.
 */
import { describe, it, expect } from 'vite-plus/test';
import { classifyRollbackOp } from '../../../src/deployment/rollback-executor/plan.js';
import type { ReplayMoves } from '../../../src/deployment/rollback-executor/plan/classify.js';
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
    return { logicalId: 'T', changeType: 'CREATE', resourceType: TYPE, provisionedBy: 'sdk', physicalId, properties: FORWARD };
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
    previousState: rec(previousId, PREVIOUS),
    wasReplaced: !inPlace,
    oldResourceRetained: retained,
    ...(shape === 'delete-first' && { oldDeletedBeforeCreate: true }),
  };
}

/** `repoint`: a move only (a held reversal notes one); `owned`: a reversal that ran made it. */
type MoveMode = 'none' | 'repoint' | 'owned';

function movesOf(mode: MoveMode): ReplayMoves {
  const on = mode !== 'none';
  return {
    // Substitutes the moved id inside the bag, as a moved dependency value would be.
    withMoves: (record) =>
      on
        ? (JSON.parse(JSON.stringify(record.properties ?? {}).replaceAll(OP_ID, MOVED_ID)) as Record<string, unknown>)
        : record.properties,
    movedTo: (id) => (on && id === OP_ID ? MOVED_ID : undefined),
    isMoveTarget: (id) => on && id === MOVED_ID,
    ownedTo: (id) => (mode === 'owned' && id === OP_ID ? MOVED_ID : undefined),
  };
}

interface Case {
  label: string;
  op: CompletedOperation;
  current: ResourceState;
  moves: ReplayMoves;
}

function* cases(): Generator<Case> {
  for (const shape of SHAPES) {
    for (const opId of [OP_ID, undefined]) {
      for (const recordId of [OP_ID, OTHER_ID, MOVED_ID]) {
        for (const mode of ['none', 'repoint', 'owned'] as const) {
          for (const props of [PREVIOUS, FORWARD, LATER]) {
            for (const policy of [undefined, 'Retain', 'Snapshot', 'Delete'] as const) {
              for (const retained of [false, true]) {
                yield {
                  label: `${shape} op=${opId ?? '-'} record=${recordId} moves=${mode} props=${String(props['DisplayName'])} policy=${policy ?? '-'} retained=${retained}`,
                  op: opOf(shape, opId, retained),
                  current: rec(recordId, props, policy),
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

const inPlace = (c: Case): boolean => c.op.changeType === 'UPDATE' && c.op.wasReplaced === false;

/** An in-place op owns another copy only by a reversal that ran; a re-point move is not enough. */
const hasEvidence = (c: Case): boolean =>
  c.op.physicalId === undefined ||
  c.current.physicalId === c.op.physicalId ||
  (inPlace(c)
    ? c.moves.ownedTo(c.op.physicalId) === c.current.physicalId
    : c.moves.movedTo(c.op.physicalId) === c.current.physicalId);

describe('a rollback arm acts on a record only with id evidence (#9435 class)', () => {
  const all = [...cases()].map((c) => ({
    ...c,
    action: classifyRollbackOp(c.op, { T: c.current }, new Set(), c.moves),
  }));

  it('no acting arm meets a record the op has no id evidence for', () => {
    const violations = all
      .filter((c) => ACTS_ON_RECORD.has(c.action) && !hasEvidence(c))
      .map((c) => `${c.label} -> ${c.action}`);
    expect(violations).toEqual([]);
  });

  it('an in-place UPDATE with evidence and work left still reverts', () => {
    const overSkipped = all
      .filter(
        (c) =>
          inPlace(c) &&
          c.op.physicalId !== undefined &&
          hasEvidence(c) &&
          c.current.properties?.['DisplayName'] !== PREVIOUS.DisplayName
      )
      .filter((c) => c.action !== 'revert')
      .map((c) => `${c.label} -> ${c.action}`);
    expect(overSkipped).toEqual([]);
  });

  it('reaches every acting arm and both sides of the evidence split', () => {
    const count = (pred: (c: (typeof all)[number]) => boolean) => all.filter(pred).length;
    for (const kind of ACTS_ON_RECORD) {
      expect(count((c) => c.action === kind), kind).toBeGreaterThanOrEqual(4);
    }
    expect(count((c) => c.action === 'skip-mismatch' && inPlace(c))).toBeGreaterThanOrEqual(8);
    // A held reversal's re-point move: the in-place op still skips.
    expect(
      count(
        (c) =>
          inPlace(c) &&
          c.action === 'skip-mismatch' &&
          c.label.includes('moves=repoint') &&
          c.current.physicalId === MOVED_ID
      )
    ).toBeGreaterThanOrEqual(4);
    expect(
      count((c) => c.action === 'revert' && c.current.physicalId === MOVED_ID && c.op.physicalId !== undefined)
    ).toBeGreaterThanOrEqual(4);
  });
});
