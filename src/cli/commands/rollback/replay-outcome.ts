import { PartialFailureError } from '../../../utils/error-handler.js';

/** The error a finished `cdkd rollback` replay ends with, if any. */
export function throwRollbackOutcome(outcome: {
  declinedRewrite: { reason: string; remedy: string } | undefined;
  interrupted: (() => Error) | undefined;
  totalFailures: number;
  totalWarnings: number;
  failedTail: () => string;
}): void {
  const { declinedRewrite, interrupted, totalFailures, totalWarnings } = outcome;
  if (declinedRewrite !== undefined) {
    throw new PartialFailureError(
      `Rollback stopped: ${declinedRewrite.reason}.` +
        (totalFailures > 0 ? ` ${totalFailures} operation(s) also failed.` : '') +
        ` Journal preserved (this segment, any older ones, and their failed operations) — ` +
        `${declinedRewrite.remedy}.`
    );
  }
  if (interrupted !== undefined) throw interrupted();
  if (totalFailures > 0) {
    // A re-run refuses the same segment again: name the way out, not a retry.
    throw new PartialFailureError(
      `Rollback completed with ${totalFailures} failed operation(s). Journal preserved` +
        outcome.failedTail()
    );
  }
  if (totalWarnings > 0) {
    throw new PartialFailureError(
      `Rollback completed with ${totalWarnings} skipped/unrecoverable operation(s) (see warnings above).`
    );
  }
}
