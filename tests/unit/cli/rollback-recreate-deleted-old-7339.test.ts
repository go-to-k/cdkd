/**
 * go-to-k/cdkd#7339: a plain `cdkd rollback` replays the failed delete-first
 * replacement whose old resource it deleted, as the automatic rollback does
 * (#6958). Left out, the segment popped with the record naming the deleted
 * resource.
 */

import { describe, it, expect } from 'vite-plus/test';
import { failedOpsToReplay } from '../../../src/cli/commands/rollback/render.js';
import type { FailedOperation } from '../../../src/deployment/rollback-executor.js';
import type { ResourceState } from '../../../src/types/state.js';

const TYPE = 'AWS::EC2::EIPAssociation';

function prev(type = TYPE): ResourceState {
  return {
    physicalId: 'eipassoc-old',
    resourceType: type,
    properties: { AllocationId: 'eipalloc-1', InstanceId: 'i-1' },
    attributes: {},
    dependencies: [],
  };
}

function deleteFirstUpdate(overrides: Partial<FailedOperation> = {}): FailedOperation {
  return {
    logicalId: 'Assoc',
    changeType: 'UPDATE',
    resourceType: TYPE,
    provisionedBy: 'sdk',
    physicalId: 'eipassoc-old',
    previousState: prev(),
    attemptedProperties: { AllocationId: 'eipalloc-1', InstanceId: 'i-2' },
    oldDeletedBeforeCreate: true,
    ...overrides,
  };
}

describe('failedOpsToReplay without --revert-failed (go-to-k/cdkd#7339)', () => {
  it('selects a failed delete-first replacement that deleted the old resource', () => {
    const op = deleteFirstUpdate();
    expect(failedOpsToReplay([op], false)).toEqual([op]);
  });

  it('leaves a failed delete-first replacement that did not delete the old resource', () => {
    expect(failedOpsToReplay([deleteFirstUpdate({ oldDeletedBeforeCreate: false })], false)).toEqual([]);
  });

  // go-to-k/cdkd#7340: `--replace`'s delete-first fallback for a custom name.
  it('selects a delete-first replacement of a type CloudFormation replaces create-first', () => {
    const op = deleteFirstUpdate({ resourceType: 'AWS::SQS::Queue', previousState: prev('AWS::SQS::Queue') });
    expect(failedOpsToReplay([op], false)).toEqual([op]);
  });

  it('leaves a plain failed in-place update, as before', () => {
    const op = deleteFirstUpdate({ oldDeletedBeforeCreate: undefined });
    expect(failedOpsToReplay([op], false)).toEqual([]);
    expect(failedOpsToReplay([op], true)).toEqual([op]);
  });
});
