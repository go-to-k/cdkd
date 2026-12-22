import { messageReadsAsAlreadyDeleted } from '../provisioning/already-deleted-message.js';
import { isFinalSnapshotError } from '../provisioning/final-snapshot.js';
import { isInterruptedWaitError } from '../provisioning/interrupt-watch.js';
import { isMarkedNotGone } from '../provisioning/not-gone.js';
import { isWaitAbandonedError } from '../provisioning/wait-abandoned.js';
import { isMarkedNonRetryable } from './retryable-errors.js';
import { enclosingDeadlineExpired } from './resource-deadline.js';

/**
 * The message can embed user-chosen names, so cdkd's typed failures and post-timeout failures must
 * never match.
 */
export function isAlreadyDeletedFailure(error: unknown, message: string): boolean {
  return mayReadAsAlreadyDeleted(error) && messageReadsAsAlreadyDeleted(message);
}

export function mayReadAsAlreadyDeleted(error: unknown): boolean {
  return (
    !isInterruptedWaitError(error) &&
    !isFinalSnapshotError(error) &&
    !isMarkedNonRetryable(error) &&
    !isWaitAbandonedError(error) &&
    !isMarkedNotGone(error) &&
    !enclosingDeadlineExpired()
  );
}
