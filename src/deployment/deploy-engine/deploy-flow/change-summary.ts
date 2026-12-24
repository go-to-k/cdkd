import {
  shouldRetainResource,
  type ResourceChange,
  type StackState,
} from '../../../types/state.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import {
  keptOldCopies,
  pendingOldCopyDeletes,
  type OldCopiesKeptForConsumers,
} from '../../../analyzer/destructive-changes.js';
import { runsForOutputsOnly } from '../../nested-output-reads.js';
import { green, red, yellow } from '../../../utils/colors.js';

export interface PlannedChangeCounts {
  create: number;
  update: number;
  delete: number;
  orphan: number;
  /** Nested stacks that run only so that a reader gets their outputs. */
  outputRuns?: number;
  oldCopies?: number;
  oldCopiesKept?: number;
}

export function plannedChangeCounts(
  changes: Iterable<ResourceChange>,
  state: Pick<StackState, 'resources'> & Partial<Pick<StackState, 'supersededResources'>>,
  template: CloudFormationTemplate | undefined,
  keptForConsumers?: OldCopiesKeptForConsumers
): PlannedChangeCounts {
  const records = state.resources;
  const oldCopies = pendingOldCopyDeletes('', state, keptForConsumers).length;
  const oldCopiesKept = keptOldCopies('', state, keptForConsumers).length;
  const counts: PlannedChangeCounts = {
    create: 0,
    update: 0,
    delete: 0,
    orphan: 0,
    ...(oldCopies > 0 && { oldCopies }),
    ...(oldCopiesKept > 0 && { oldCopiesKept }),
  };
  for (const change of changes) {
    if (runsForOutputsOnly(change)) counts.outputRuns = (counts.outputRuns ?? 0) + 1;
    else if (change.changeType === 'CREATE') counts.create++;
    else if (change.changeType === 'UPDATE') counts.update++;
    else if (change.changeType === 'DELETE') {
      const record = Object.hasOwn(records, change.logicalId)
        ? records[change.logicalId]
        : undefined;
      const policy =
        record?.deletionPolicy ?? template?.Resources?.[change.logicalId]?.DeletionPolicy;
      if (shouldRetainResource(policy)) counts.orphan++;
      else counts.delete++;
    }
  }
  return counts;
}

export function plannedChangesLine(counts: PlannedChangeCounts): string {
  const oldCopies = counts.oldCopies ?? 0;
  return (
    `Changes: ${green(counts.create)} to create, ${yellow(counts.update)} to update, ` +
    `${red(counts.delete)} to delete` +
    (counts.orphan > 0 ? `, ${yellow(counts.orphan)} to orphan` : '') +
    ((counts.outputRuns ?? 0) > 0
      ? `, ${yellow(counts.outputRuns ?? 0)} nested stack(s) to run again for their outputs`
      : '') +
    (oldCopies > 0
      ? `, ${red(oldCopies)} old resource(s) an earlier deploy replaced to delete`
      : '') +
    ((counts.oldCopiesKept ?? 0) > 0
      ? `, ${yellow(counts.oldCopiesKept ?? 0)} old resource(s) kept for a stack still using them`
      : '')
  );
}
