/**
 * Class closure for go-to-k/cdkd#9435: every `classifyRollbackOp` arm that
 * sends AWS a call for the record, or drops the record, needs id evidence that
 * the record names the copy the op touched: the op's own id, a copy this
 * replay moved that id to, or (in place only) a copy holding exactly what the
 * op wrote. Walks CREATE, in-place UPDATE (same and changed id)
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

function opOf(shape: Shape, physicalId: string | undefined): CompletedOperation {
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
    oldResourceRetained: false,
    ...(shape === 'delete-first' && { oldDeletedBeforeCreate: true }),
  };
}

function movesOf(on: boolean): ReplayMoves {
  return {
    withMoves: (record) => record.properties,
    movedTo: (id) => (on && id === OP_ID ? MOVED_ID : undefined),
    isMoveTarget: (id) => on && id === MOVED_ID,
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
        for (const moved of [false, true]) {
          for (const props of [PREVIOUS, FORWARD, LATER]) {
            for (const policy of [undefined, 'Retain', 'Snapshot', 'Delete'] as const) {
              yield {
                label: `${shape} op=${opId ?? '-'} record=${recordId} moved=${moved} props=${String(props['DisplayName'])} policy=${policy ?? '-'}`,
                op: opOf(shape, opId),
                current: rec(recordId, props, policy),
                moves: movesOf(moved),
              };
            }
          }
        }
      }
    }
  }
}

/** An in-place op also owns a copy holding exactly what it wrote: a reversal re-created it. */
const hasEvidence = (c: Case): boolean =>
  c.op.physicalId === undefined ||
  c.current.physicalId === c.op.physicalId ||
  c.moves.movedTo(c.op.physicalId) === c.current.physicalId ||
  (c.op.changeType === 'UPDATE' &&
    c.op.wasReplaced === false &&
    c.current.properties?.['DisplayName'] === FORWARD.DisplayName);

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
          (c.label.startsWith('in-place ') || c.label.startsWith('in-place-id-change ')) &&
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
    for (const kind of ['revert', 'delete', 'orphan-retain', 'reverse-replacement'] as const) {
      expect(count((c) => c.action === kind), kind).toBeGreaterThanOrEqual(4);
    }
    expect(count((c) => c.action === 'skip-mismatch' && c.label.startsWith('in-place '))).toBeGreaterThanOrEqual(8);
    expect(
      count((c) => c.action === 'revert' && c.current.physicalId === MOVED_ID && c.op.physicalId !== undefined)
    ).toBeGreaterThanOrEqual(4);
  });
});
