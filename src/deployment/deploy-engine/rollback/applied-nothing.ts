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

export function revertSkipsFailedCreate(op: FailedOperation): boolean {
  return failedCreateRecordedNoPhysicalId(op) && op.pendingCloudControlRequest === undefined;
}

export function revertFailedHasNothingToDo(op: FailedOperation): boolean {
  return op.changeType === 'DELETE' || appliedNothing(op) || revertSkipsFailedCreate(op);
}

export function unaddressableFailedCreateMessage(op: FailedOperation): string {
  if (createRefusedForTakenName(op)) {
    return safeMsg`${op.logicalId} (${op.resourceType}): ` + nameTakenCreateNote(op) + '.';
  }
  return (
    safeMsg`${op.logicalId} (${op.resourceType}): the failed CREATE recorded no physical id, ` +
    `so ${proseQuoted(cdkdRemedy('cdkd rollback', '--revert-failed'))} cannot address it — if it was partially created in AWS, delete it manually.`
  );
}
