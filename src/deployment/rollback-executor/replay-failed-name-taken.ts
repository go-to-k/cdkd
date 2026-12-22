import type { FailedOperation, RollbackExecutorContext } from './types.js';
import { recordRollbackSkip, refusalResourceType, shownLogicalId } from './messages.js';
import {
  createRefusedForOwnHeldName,
  createRefusedForTakenName,
  nameTakenCreateNote,
} from './plan/name-taken-create.js';
import { safeMsg } from '../../utils/display-safe.js';

export function skipNameTakenCreate(
  scope: Parameters<typeof recordRollbackSkip>[0],
  logger: Pick<RollbackExecutorContext['logger'], 'warn' | 'info'>,
  op: FailedOperation
): boolean {
  if (!createRefusedForTakenName(op)) return false;
  const note = nameTakenCreateNote(op);
  const message =
    safeMsg`  Rollback: failed CREATE of ${shownLogicalId(op.logicalId)} (${refusalResourceType(op.resourceType)}) — ` +
    note;
  if (createRefusedForOwnHeldName(op)) {
    logger.info(message);
    return true;
  }
  logger.warn(message);
  recordRollbackSkip(scope, op, note + '.');
  return true;
}
