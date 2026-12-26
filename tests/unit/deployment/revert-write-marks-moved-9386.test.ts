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
