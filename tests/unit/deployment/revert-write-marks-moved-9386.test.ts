/**
 * go-to-k/cdkd#9386: a revert whose `update()` replaced the resource points the record at a copy
 * created with the restored values. The rollback's saves name the revert's keys unsettled only on
 * the record they were read from, so a re-run after a kill finds the copy settled, skips it, and
 * never writes the deleted old id back.
 */
import { describe, it, expect } from 'vite-plus/test';
import { RevertWriteMarks } from '../../../src/deployment/rollback-executor/revert-write-marks.js';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor.js';
import type { ResourceState } from '../../../src/types/state.js';

const rec = (physicalId: string, value: string): ResourceState => ({
  physicalId,
  resourceType: 'AWS::IAM::Role',
  properties: { MaxSessionDuration: value },
  attributes: {},
  provisionedBy: 'sdk',
});

const op: CompletedOperation = {
  logicalId: 'Role',
  changeType: 'UPDATE',
  resourceType: 'AWS::IAM::Role',
  physicalId: 'role-a',
  previousState: rec('role-a', '3600'),
};

describe('the revert overlay follows the record it was read from (#9386)', () => {
  it('names the keys unsettled on the record the revert addresses', () => {
    const marks = new RevertWriteMarks([op], { Role: rec('role-a', '7200') });
    const saved = marks.overlay({ Role: rec('role-a', '7200') });
    expect(saved['Role']!.unsettledProperties).toEqual(['MaxSessionDuration']);
  });

  it('leaves a record re-pointed at the replacing copy as it is', () => {
    const marks = new RevertWriteMarks([op], { Role: rec('role-a', '7200') });
    const copy = rec('role-b', '3600');
    const saved = marks.overlay({ Role: copy });
    expect(saved['Role']).toBe(copy);
  });
});

describe('a revert skipped before any send withdraws its marks (#9445)', () => {
  it('later saves no longer name its keys, and settle leaves the record as it was', () => {
    const before = { Role: rec('role-a', '7200') };
    const marks = new RevertWriteMarks([op], before);
    expect(marks.overlay(before)['Role']?.unsettledProperties).toContain('MaxSessionDuration');
    marks.noteSent('Role');
    marks.withdraw('Role');
    expect(marks.overlay(before)['Role']?.unsettledProperties ?? []).toEqual([]);
    const resources = { ...before };
    marks.settle(resources);
    expect(resources['Role']?.unsettledProperties ?? []).toEqual([]);
  });
});

describe('an in-place update whose record names another copy (#9445)', () => {
  const moved = { Role: rec('role-b', '7200') };

  it('marks nothing on a copy it does not own: the stale update is refused, never sent', () => {
    const marks = new RevertWriteMarks([op], moved);
    expect(marks.overlay(moved)['Role']).toBe(moved.Role);
  });

  it("marks a copy an earlier run's re-create moved it to once its identity read passes", () => {
    const marks = new RevertWriteMarks([op], moved, (_l, id) => id === 'role-b');
    expect(marks.overlay(moved)['Role']).toBe(moved.Role);
    marks.admit('Role');
    expect(marks.overlay(moved)['Role']?.unsettledProperties).toEqual(['MaxSessionDuration']);
  });

  it("marks a copy this run's re-create moved it to from the start (#9435)", () => {
    const marks = new RevertWriteMarks([op], moved, () => false, (_l, id) => id === 'role-b');
    expect(marks.overlay(moved)['Role']?.unsettledProperties).toEqual(['MaxSessionDuration']);
  });
});
