/**
 * go-to-k/cdkd#7746: an older journal segment's replacement op meets a record
 * a newer segment's replay put back. The classifier reads it as this op's copy
 * only with id evidence from the replay's moves (`ReplayMoves`), and with the
 * moved ids applied to the properties it compares; a later attempt's copy
 * with the same properties that no move explains stays `skip-mismatch`.
 */
import { describe, it, expect } from 'vite-plus/test';
import { classifyRollbackOp } from '../../../src/deployment/rollback-executor/plan.js';
import type { ReplayMoves } from '../../../src/deployment/rollback-executor/plan/classify.js';
import { withMovedDependencyValues } from '../../../src/deployment/rollback-executor/revision-readers.js';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor/types.js';
import type { ResourceState } from '../../../src/types/state.js';

const T = 'AWS::EC2::SubnetRouteTableAssociation';
const rec = (physicalId: string, properties: Record<string, unknown>): ResourceState =>
  ({ physicalId, resourceType: T, properties, attributes: {}, dependencies: ['P'] }) as ResourceState;

function replayMoves(map: Map<string, ReadonlyMap<string, string>>): ReplayMoves {
  return {
    withMoves: (record) => withMovedDependencyValues(record, record.properties, map),
    movedTo: (id) => [...map.values()].map((m) => m.get(id)).find((to) => to !== undefined),
    isMoveTarget: (id) => [...map.values()].some((m) => [...m.values()].includes(id)),
  };
}

/** R's delete-first replacement A -> B; R reads P. */
const op = {
  logicalId: 'R',
  changeType: 'UPDATE',
  resourceType: T,
  physicalId: 'rtbassoc-r-0000000000b',
  properties: { Ref: 'rtbassoc-p-000000000b' },
  previousState: rec('rtbassoc-r-0000000000a', { Ref: 'rtbassoc-p-000000000a' }),
  oldDeletedBeforeCreate: true,
} as CompletedOperation;

describe('classifyRollbackOp reads a newer segment\'s copy only with id evidence (#7746)', () => {
  it("its new copy re-created with a moved producer id (S2): reversed", () => {
    // The newer segment's reversal re-created it, and its record says so (#9435).
    const state = {
      R: {
        ...rec('rtbassoc-r-000000b-re', { Ref: 'rtbassoc-p-00000c-re' }),
        recreatedFrom: { from: 'rtbassoc-r-0000000000b', to: 'rtbassoc-r-000000b-re' },
      },
    };
    const moves = replayMoves(
      new Map([
        ['R', new Map([['rtbassoc-r-0000000000b', 'rtbassoc-r-000000b-re']])],
        ['P', new Map([['rtbassoc-p-000000000b', 'rtbassoc-p-00000c-re']])],
      ])
    );
    expect(classifyRollbackOp(op, state, new Set(), moves)).toBe('reverse-replacement');
  });

  it("a later attempt's copy with the op's new properties that no move explains: skip-mismatch", () => {
    const state = { R: rec('rtbassoc-r-0000later', { Ref: 'rtbassoc-p-000000000b' }) };
    expect(classifyRollbackOp(op, state, new Set())).toBe('skip-mismatch');
    expect(classifyRollbackOp(op, state, new Set(), replayMoves(new Map()))).toBe('skip-mismatch');
  });

  it('its old copy put back with moved ids reads as done only when the replay moved an id to it (S3)', () => {
    const state = { R: rec('rtbassoc-r-000000a-re', { Ref: 'rtbassoc-p-00000a-re' }) };
    const producerMoved = new Map([['P', new Map([['rtbassoc-p-000000000a', 'rtbassoc-p-00000a-re']])]]);
    // Equal once P's move applies, but nothing moved to R's record id.
    expect(classifyRollbackOp(op, state, new Set(), replayMoves(producerMoved))).toBe('skip-mismatch');
    const withEvidence = new Map([
      ...producerMoved,
      ['R', new Map([['rtbassoc-r-0000000000a', 'rtbassoc-r-000000a-re']])],
    ]);
    // The rollback that re-created it stamped its record (#9435).
    const stamped = {
      R: { ...state.R, recreatedFrom: { from: 'rtbassoc-r-0000000000a', to: 'rtbassoc-r-000000a-re' } },
    };
    expect(classifyRollbackOp(op, state, new Set(), replayMoves(withEvidence))).toBe('skip-mismatch');
    expect(classifyRollbackOp(op, stamped, new Set(), replayMoves(withEvidence))).toBe('skip-already-done');
  });
});
