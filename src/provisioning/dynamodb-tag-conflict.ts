import { markNonRetryable } from '../deployment/retryable-errors.js';
import {
  deadlineRetrySleep,
  enclosingDeadlineRemainingMs,
  throwIfDeadlineExpired,
} from '../deployment/resource-deadline.js';
import { startInterruptWatch } from './interrupt-watch.js';

// ACTIVE does not cover tag propagation, and quotas share these error names: retry only the
// specific refusal, never an ambiguous outcome.
function tableTagsBusy(error: unknown): error is Error {
  return (
    error instanceof Error &&
    (error.name === 'LimitExceededException' || error.name === 'ResourceInUseException') &&
    /\btable tags are being updated\b/i.test(error.message)
  );
}

/** Re-send only the refused request, never an earlier successful tag write or an accepted delete. */
export async function sendAfterTableTags(
  send: () => Promise<unknown>,
  warn: (message: string) => void,
  remainingMs?: () => number,
  beforeResend?: () => Promise<void>,
  onConflict?: (error: Error) => void
): Promise<void> {
  let watch: ReturnType<typeof startInterruptWatch> | undefined;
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
