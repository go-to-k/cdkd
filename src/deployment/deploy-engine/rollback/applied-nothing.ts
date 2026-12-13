import type { FailedOperation } from '../../rollback-executor.js';
import {
  appliedNothing,
  failedCreateRecordedNoPhysicalId,
} from '../../rollback-executor/plan/failed-ops.js';
import {
  createRefusedForTakenName,
  nameTakenCreateNote,
} from '../../rollback-executor/plan/name-taken-create.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';

export { appliedNothing };

/**
 * go-to-k/cdkd#6204: a failed CREATE that `cdkd rollback --revert-failed` can
 * only skip — it recorded no physical id (the revert's `skip-failed-unknown`,
 * the same predicate) and no abandoned Cloud Control request, which the
 * revert re-polls first and may turn into a deletable orphan. It may have
 * left something behind, so its manual check is named instead of the command.
 */
export function revertSkipsFailedCreate(op: FailedOperation): boolean {
  return failedCreateRecordedNoPhysicalId(op) && op.pendingCloudControlRequest === undefined;
}

/**
 * Whether `cdkd rollback --revert-failed` has nothing to act on for `op`: a
 * failed DELETE (its resource is still in place; the revert plans
 * `skip-failed-noop`), a refused UPDATE ({@link appliedNothing}, #6118), or a
 * failed CREATE the revert can only skip ({@link revertSkipsFailedCreate}).
 */
export function revertFailedHasNothingToDo(op: FailedOperation): boolean {
  return op.changeType === 'DELETE' || appliedNothing(op) || revertSkipsFailedCreate(op);
}

/**
 * What the revert itself warns for a {@link revertSkipsFailedCreate} op. A
 * create AWS refused for a taken name made nothing (go-to-k/cdkd#7367), so it
 * gets {@link nameTakenCreateNote} instead of the manual-delete advice.
 */
export function unaddressableFailedCreateMessage(op: FailedOperation): string {
  if (createRefusedForTakenName(op)) {
    return safeMsg`${op.logicalId} (${op.resourceType}): ` + nameTakenCreateNote(op) + '.';
  }
  return (
    safeMsg`${op.logicalId} (${op.resourceType}): the failed CREATE recorded no physical id, ` +
    `so ${proseQuoted(cdkdRemedy('cdkd rollback', '--revert-failed'))} cannot address it — if it was partially created in AWS, delete it manually.`
  );
}
