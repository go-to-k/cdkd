import { markNonRetryable } from '../deployment/retryable-errors.js';
import {
  deadlineRetrySleep,
  enclosingDeadlineRemainingMs,
  throwIfDeadlineExpired,
} from '../deployment/resource-deadline.js';
import { startInterruptWatch } from './interrupt-watch.js';

// #8354: ACTIVE covers neither the last tag write nor its propagation. AWS
// rejects another tag change with LimitExceeded and deletion with ResourceInUse.
// Quotas and unrelated table changes share those names. Retry only the specific
// refusal, never a request whose outcome is ambiguous.
function tableTagsBusy(error: unknown): error is Error {
  return (
    error instanceof Error &&
    (error.name === 'LimitExceededException' || error.name === 'ResourceInUseException') &&
    /\btable tags are being updated\b/i.test(error.message)
  );
}

/** A refused request has not landed. Re-send just that request, never a
 * preceding successful tag write or a delete that AWS already accepted. */
export async function sendAfterTableTags(
  send: () => Promise<unknown>,
  warn: (message: string) => void,
  remainingMs?: () => number,
  beforeResend?: () => Promise<void>,
  onConflict?: (error: Error) => void
): Promise<void> {
  // Keep the ordinary path free of timers, watches and extra AWS calls.
  let watch: ReturnType<typeof startInterruptWatch> | undefined;
  // go-to-k/cdkd#8837: a re-send past --resource-timeout reports the refusal it waited out.
  let lastRefusal: unknown;
  try {
    for (let retry = 0; ; retry++) {
      throwIfDeadlineExpired(lastRefusal);
      try {
        await send();
        return;
      } catch (error) {
        if (!tableTagsBusy(error)) throw error;
        lastRefusal = error;
        onConflict?.(error);
        // Stop the outer deploy/rollback retry from replaying accepted writes.
        if (retry >= 32) throw markNonRetryable(error);
        // At most 841 seconds of backoff even without a resource deadline.
        const delay = Math.min(2 ** retry, 30) * 1000;
        const available = () =>
          Math.min(remainingMs?.() ?? Infinity, enclosingDeadlineRemainingMs());
        if (available() <= delay) throw markNonRetryable(error);
        if (!watch) {
          warn(
            'DynamoDB is still applying table tags. Waiting before retrying the refused request.'
          );
          watch = startInterruptWatch('DynamoDB table tag propagation');
        }
        for (let slept = 0; slept < delay; slept += 1000) {
          if (watch.isInterrupted()) throw watch.onInterrupted();
          if (available() <= 0) throw markNonRetryable(error);
          await deadlineRetrySleep(1000, error);
        }
        if (watch.isInterrupted()) throw watch.onInterrupted();
        if (available() <= 0) throw markNonRetryable(error);
        if (beforeResend) {
          await beforeResend();
          if (watch.isInterrupted()) throw watch.onInterrupted();
          if (available() <= 0) throw markNonRetryable(error);
        }
      }
    }
  } finally {
    watch?.dispose();
  }
}
