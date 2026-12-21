import { messageReadsAsAlreadyDeleted } from '../provisioning/already-deleted-message.js';
import { isFinalSnapshotError } from '../provisioning/final-snapshot.js';
import { isInterruptedWaitError } from '../provisioning/interrupt-watch.js';
import { isMarkedNotGone } from '../provisioning/not-gone.js';
import { isWaitAbandonedError } from '../provisioning/wait-abandoned.js';
import { isMarkedNonRetryable } from './retryable-errors.js';
import { enclosingDeadlineExpired } from './resource-deadline.js';

/**
 * Whether a failed DELETE means its resource is already gone, so the caller
 * drops the state row and reports success (go-to-k/cdkd#8790). The ONE
 * verdict of the deploy's DELETE of a removed resource and `cdkd destroy`.
 *
 * The match is on the MESSAGE, which can embed a name the user chose, so
 * every typed failure cdkd raises itself is refused first, whatever its
 * text: a user abort (#2053), a deliberate refusal marked non-retryable
 * (#2301), an abandoned wait (#3236), a provider's "not my not-found"
 * (#5228) and a final-snapshot failure, whose poll NotFound is the
 * snapshot's, not the resource's. So is any failure surfacing after an
 * enclosing `--resource-timeout` fired (go-to-k/cdkd#8836): a retry loop it
 * stopped rethrows its last refusal, which never proves the resource gone;
 * the record stays for the next run to settle.
 *
 * @param message the failure's text as the caller renders it
 *   (`describeAwsFailure(error).detail`).
 */
export function isAlreadyDeletedFailure(error: unknown, message: string): boolean {
  return mayReadAsAlreadyDeleted(error) && messageReadsAsAlreadyDeleted(message);
}

/**
 * The typed half of {@link isAlreadyDeletedFailure}: `false` for every
 * failure cdkd raised itself, whose message must never be read. The
 * update-failure fallback's replacement reads its needles behind it, plus a
 * bare `NotFound` (`update-in-place/replace-fallback.ts`).
 */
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
