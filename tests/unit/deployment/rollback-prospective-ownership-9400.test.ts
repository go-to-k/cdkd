/**
 * An older segment's op owns a record a newer replay put back under a moved id once the
 * reversals still pending in this replay would note their moves; a record whose properties
 * differ beyond those values (a newer deploy's in-place update the newer replay kept) stays a
 * reader.
 */
import { describe, it, expect } from 'vite-plus/test';
import { classifyRollbackOp } from '../../../src/deployment/rollback-executor/plan.js';
import {
  replayMovesOf,
  withProspectiveReversals,
  type RevisionMoves,
} from '../../../src/deployment/rollback-executor/revision-readers.js';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor.js';
import type { ResourceState } from '../../../src/types/state.js';

const TYPE = 'AWS::EC2::SubnetRouteTableAssociation';
const rec = (physicalId: string, properties: Record<string, unknown>, deps: string[] = []) =>
  ({
    physicalId,
    resourceType: TYPE,
    properties,
    attributes: {},
    dependencies: deps,
    provisionedBy: 'sdk',
  }) as ResourceState;

/** R0 and R1 replaced delete-first by the older deploy; R1 reads R0. */
const r0: CompletedOperation = {
  logicalId: 'R0',
  changeType: 'UPDATE',
  resourceType: TYPE,
  provisionedBy: 'sdk',
  physicalId: 'R0-5',
  previousState: rec('R0-1', { Key: 'k0' }),
  properties: { Key: 'k1' },
  oldResourceRetained: false,
  oldDeletedBeforeCreate: true,
};
const r1: CompletedOperation = {
  logicalId: 'R1',
  changeType: 'UPDATE',
  resourceType: TYPE,
  provisionedBy: 'sdk',
  physicalId: 'R1-6',
  previousState: rec('R1-2', { Key: 'k0', Refs: ['R0-1'] }, ['R0']),
  properties: { Key: 'k1', Refs: ['R0-5'] },
  oldResourceRetained: false,
  oldDeletedBeforeCreate: true,
};
/** The newer replay put R1's old copy back as R1-9 and noted its moves. */
const moves: RevisionMoves = new Map([
  [
    'R1',
    new Map([
      ['R1-7', 'R1-9'],
      ['R1-8', 'R1-9'],
    ]),
  ],
]);
const verdict = (r1Props: Record<string, unknown>, prospective: boolean): string => {
  const state = { R0: rec('R0-5', { Key: 'k1' }), R1: rec('R1-9', r1Props, ['R0']) };
  const view = replayMovesOf(prospective ? withProspectiveReversals(moves, [r0], state) : moves);
  return classifyRollbackOp(r1, state, new Set(), view);
};

describe("an older segment's ownership of a copy a newer replay put back (#9400)", () => {
  it('reads it as done once the pending reversal of R0 is counted', () => {
    const putBack = { Key: 'k0', Refs: ['R0-5'] };
    expect(verdict(putBack, false)).toBe('skip-mismatch');
    expect(verdict(putBack, true)).toBe('skip-already-done');
  });

  it('keeps reading as a mismatch a copy a newer deploy updated in place', () => {
    expect(verdict({ Key: 'k2', Refs: ['R0-5'] }, true)).toBe('skip-mismatch');
  });

  it('maps both of a pending reversal ids and its ARNs, onto one placeholder each', () => {
    const state = {
      R0: { ...rec('R0-5', {}), attributes: { Arn: 'arn:aws:x:::R0-5' } },
    };
    const op = {
      ...r0,
      previousState: { ...r0.previousState!, attributes: { Arn: 'arn:aws:x:::R0-1' } },
    };
    const pairs = withProspectiveReversals(new Map(), [op], state).get('R0')!;
    expect(pairs.get('R0-1')).toBe(pairs.get('R0-5'));
    expect(pairs.get('arn:aws:x:::R0-1')).toBe(pairs.get('arn:aws:x:::R0-5'));
    expect(pairs.get('R0-1')).not.toBe(pairs.get('arn:aws:x:::R0-1'));
  });
});
