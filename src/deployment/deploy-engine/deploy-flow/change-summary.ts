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
import { green, red, yellow } from '../../../utils/colors.js';

/** The deploy plan's counts (moved from `deploy-flow.ts`). */
export interface PlannedChangeCounts {
  create: number;
  update: number;
  /** The removals the deploy deletes. */
  delete: number;
  /** The removals the deploy keeps in AWS by their `DeletionPolicy`. */
  orphan: number;
  /**
   * go-to-k/cdkd#7235: the old copies an earlier deploy's replacements left
   * in `supersededResources`, which this deploy deletes though no change
   * counts them.
   */
  oldCopies?: number;
  /** go-to-k/cdkd#8666: the old copies the deploy keeps for a stack still using them. */
  oldCopiesKept?: number;
}

/**
 * Count the planned changes. go-to-k/cdkd#7005: a removal whose
 * `DeletionPolicy` keeps it (`Retain` / `RetainExceptOnCreate`) is orphaned,
 * not deleted, by the same verdict `provisionDelete` (`delete.ts`) acts on:
 * the recorded policy, else the template's.
 */
export function plannedChangeCounts(
  changes: Iterable<ResourceChange>,
  state: Pick<StackState, 'resources'> & Partial<Pick<StackState, 'supersededResources'>>,
  template: CloudFormationTemplate | undefined,
  /** go-to-k/cdkd#8666: `oldCopiesKeptForConsumers`; these are kept, not deleted. */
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
    if (change.changeType === 'CREATE') counts.create++;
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

/** The `Changes:` line the deploy logs before it starts. */
export function plannedChangesLine(counts: PlannedChangeCounts): string {
  const oldCopies = counts.oldCopies ?? 0;
  return (
    `Changes: ${green(counts.create)} to create, ${yellow(counts.update)} to update, ` +
    `${red(counts.delete)} to delete` +
    (counts.orphan > 0 ? `, ${yellow(counts.orphan)} to orphan` : '') +
    (oldCopies > 0
      ? `, ${red(oldCopies)} old resource(s) an earlier deploy replaced to delete`
      : '') +
    ((counts.oldCopiesKept ?? 0) > 0
      ? `, ${yellow(counts.oldCopiesKept ?? 0)} old resource(s) kept for a stack still using them`
      : '')
  );
}
