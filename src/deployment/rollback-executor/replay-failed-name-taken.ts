import type { FailedOperation, RollbackExecutorContext } from './types.js';
import { recordRollbackSkip, refusalResourceType, shownLogicalId } from './messages.js';
import {
  createRefusedForOwnHeldName,
  createRefusedForTakenName,
  nameTakenCreateNote,
} from './plan/name-taken-create.js';
import { safeMsg } from '../../utils/display-safe.js';

/**
 * go-to-k/cdkd#7367: the `skip-failed-unknown` replay of a create AWS refused
 * for a taken name. Nothing was created, and the resource holding the name
 * may be this stack's own, so the skip says so ({@link nameTakenCreateNote})
 * instead of advising a manual delete. Returns whether it handled `op`.
 * Only an op whose holder is unknown is a warned skip (it keeps a manual
 * check).
 */
export function skipNameTakenCreate(
  scope: Parameters<typeof recordRollbackSkip>[0],
  logger: Pick<RollbackExecutorContext['logger'], 'warn' | 'info'>,
  op: FailedOperation
): boolean {
  if (!createRefusedForTakenName(op)) return false;
  const note = nameTakenCreateNote(op);
  // The note interpolates only cdkd's text and the holder's shown logical id
  // (described when not plain), so the whole line is built here.
  const message =
    safeMsg`  Rollback: failed CREATE of ${shownLogicalId(op.logicalId)} (${refusalResourceType(op.resourceType)}) — ` +
    note;
  // A name this stack's own record holds: nothing was made, so nothing is
  // skipped, as `skip-failed-noop` (no warning, the rollback is not partial).
  if (createRefusedForOwnHeldName(op)) {
    logger.info(message);
    return true;
  }
  logger.warn(message);
  recordRollbackSkip(scope, op, note + '.');
  return true;
}
