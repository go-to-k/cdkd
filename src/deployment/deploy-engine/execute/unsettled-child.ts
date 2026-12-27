import type { DeployEngine } from '../../deploy-engine.js';
import { nestedChildStackName } from '../../nested-child-journal.js';
import {
  recordHoldsUnsentWork,
  withChildRecordChanged,
} from '../../../state/nested-child-record.js';
import type { ResourceState } from '../../../types/state.js';

/**
 * After a failed update of a nested stack: its own clean rollback can leave a value only its record
 * marks to be sent again, and the parent's journal, which names the failure, can be dropped first.
 */
export async function markRowOfUnsettledChild(
  engine: DeployEngine,
  resources: Record<string, ResourceState>,
  stackName: string,
  logicalId: string
): Promise<void> {
  const row = resources[logicalId];
  if (row?.resourceType !== 'AWS::CloudFormation::Stack') return;
  const unsent = await engine.stateBackend
    .getState(nestedChildStackName(stackName, logicalId), engine.stackRegion, { readOnly: true })
    .then((child) => recordHoldsUnsentWork(child?.state))
    .catch(() => false);
  if (unsent) resources[logicalId] = withChildRecordChanged(row, 'unsettled');
}
