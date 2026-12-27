/**
 * The pre-flight before an older journal segment runs: what a newer segment's records reach
 * through their dependencies, which of this segment's ops own them, and which delete a copy.
 */
import { describe, it, expect } from 'vite-plus/test';
import {
  newerReaderHit,
  newerReaderRefusal,
  ROLLBACK_SEGMENT_READ_BY_NEWER,
} from '../../../src/deployment/rollback-executor/newer-readers-preflight.js';
import type {
  CompletedOperation,
  FailedOperation,
} from '../../../src/deployment/rollback-executor.js';
import type { ResourceState } from '../../../src/types/state.js';

const TYPE = 'AWS::SNS::Topic';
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

const hit = (
  operations: CompletedOperation[],
  state: Record<string, ResourceState>,
  newer: string[],
  failedOperations: FailedOperation[] = []
) =>
  newerReaderHit({
    operations,
    failedOperations,
    stateResources: state,
    newerIds: new Set(newer),
    orphanLogicalIds: new Set(),
    moves: new Map(),
  });

describe('newerReaderHit (#9400)', () => {
  it('a newer record reading a copy this segment replaces', () => {
    const state = { A: rec('a-new'), T: rec('t-new', ['A']) };
    expect(hit([reverseA], state, ['T'])).toEqual({ reader: 'T', target: 'A' });
  });

  it('through a record that reads it (two hops), and through a cycle', () => {
    const twoHop = { A: rec('a-new'), M: rec('m-1', ['A']), T: rec('t-new', ['M']) };
    expect(hit([reverseA], twoHop, ['T'])).toEqual({ reader: 'T', target: 'A' });
    const cycle = { A: rec('a-new'), M: rec('m-1', ['T', 'A']), T: rec('t-new', ['M']) };
    expect(hit([reverseA], cycle, ['T'])).toEqual({ reader: 'T', target: 'A' });
  });

  it('not a newer record no longer in state, or one reading nothing this segment deletes', () => {
    expect(hit([reverseA], { A: rec('a-new') }, ['T'])).toBeUndefined();
    expect(hit([reverseA], { A: rec('a-new'), T: rec('t-new') }, ['T'])).toBeUndefined();
    expect(hit([reverseA], { A: rec('a-new'), T: rec('t-new', ['A']) }, [])).toBeUndefined();
  });

  it('every verdict that deletes or replaces a copy', () => {
    const t = { T: rec('t-new', ['A']) };
    // delete: a CREATE of A.
    expect(
      hit([op('A', { changeType: 'CREATE', physicalId: 'a-1' })], { A: rec('a-1'), ...t }, ['T'])
    ).toEqual({ reader: 'T', target: 'A' });
    // delete-with-final-snapshot: the same CREATE under DeletionPolicy Snapshot.
    expect(
      hit(
        [op('A', { changeType: 'CREATE', physicalId: 'a-1' })],
        { A: rec('a-1', [], { deletionPolicy: 'Snapshot' }), ...t },
        ['T']
      )
    ).toEqual({ reader: 'T', target: 'A' });
    // reverse-replacement-readopt: the replacement kept its old copy.
    expect(
      hit(
        [{ ...reverseA, oldDeletedBeforeCreate: false, oldResourceRetained: true }],
        { A: rec('a-new'), ...t },
        ['T']
      )
    ).toEqual({ reader: 'T', target: 'A' });
    // A revert that leaves the id it moved off for deletion.
    expect(
      hit(
        [
          op('A', {
            physicalId: 'a-new',
            previousState: rec('a-new', [], { properties: { DisplayName: 'a-before' } }),
            oldPhysicalIdLeftForCleanup: true,
          }),
        ],
        { A: rec('a-new'), ...t },
        ['T']
      )
    ).toEqual({ reader: 'T', target: 'A' });
    // A failed op this segment replays.
    expect(
      hit([], { A: rec('a-new'), ...t }, ['T'], [{ logicalId: 'A', changeType: 'UPDATE', resourceType: TYPE } as FailedOperation])
    ).toEqual({ reader: 'T', target: 'A' });
  });

  it('a plain in-place revert deletes no copy', () => {
    const revertA = op('A', {
      physicalId: 'a-1',
      previousState: rec('a-1', [], { properties: { DisplayName: 'a-before' } }),
    });
    expect(hit([revertA], { A: rec('a-1'), T: rec('t-new', ['A']) }, ['T'])).toBeUndefined();
  });

  it('a newer record this segment owns: revert, restore-policies, skip-already-done', () => {
    const state = { A: rec('a-new'), T: rec('t-new', ['A']) };
    const revertT = op('T', {
      physicalId: 't-new',
      previousState: rec('t-new', ['A'], { properties: { DisplayName: 't-before' } }),
    });
    const sameT = op('T', { physicalId: 't-new', previousState: rec('t-new', ['A']) });
    const policiesT = op('T', {
      physicalId: 't-new',
      previousState: rec('t-new', ['A'], { deletionPolicy: 'Retain' }),
    });
    for (const owner of [revertT, sameT, policiesT]) {
      expect(hit([reverseA, owner], state, ['T'])).toBeUndefined();
    }
    // A reversal of T is not one: its copy can be held by readers no check here predicts.
    const reverseT = op('T', {
      physicalId: 't-new',
      previousState: rec('t-old', ['A']),
      oldResourceRetained: false,
    });
    expect(hit([reverseA, reverseT], state, ['T'])).toEqual({ reader: 'T', target: 'A' });
  });

  it('owns a record through the moves the run already noted', () => {
    const state = {
      A: rec('a-new'),
      X: rec('x-moved'),
      T: rec('t-new', ['A', 'X'], { properties: { Ref: 'x-moved' } }),
    };
    const sameModuloMove = op('T', {
      physicalId: 't-new',
      previousState: rec('t-new', ['A', 'X'], { properties: { Ref: 'x-old' } }),
    });
    const noted = newerReaderHit({
      operations: [reverseA, sameModuloMove],
      failedOperations: [],
      stateResources: state,
      newerIds: new Set(['T']),
      orphanLogicalIds: new Set(),
      moves: new Map([['X', new Map([['x-old', 'x-moved']])]]),
    });
    expect(noted).toBeUndefined();
  });
});

describe('newerReaderRefusal (#9400)', () => {
  it('names the reader, the target and the way out, top-level or nested', () => {
    const top = newerReaderRefusal({ reader: 'T', target: 'A' }, 'S', false);
    expect((top as { code?: string }).code).toBe(ROLLBACK_SEGMENT_READ_BY_NEWER);
    expect(top.message).toContain('Not rolling back this journal segment: T,');
    expect(top.message).toContain('depends on A,');
    expect(top.message).toContain('Run `cdkd deploy S`');
    const nested = newerReaderRefusal({ reader: 'T', target: 'A' }, 'P~C', true);
    expect(nested.message).toContain('Re-deploy the top-level stack');
    expect(nested.message).not.toContain('cdkd deploy');
    expect(nested.message).not.toContain('--orphan');
  });
});
