import { cdkdRemedy } from '../../../utils/pasteable-command.js';
import { PartialFailureError } from '../../../utils/error-handler.js';

/** The error a finished `cdkd rollback` run ends with, if any, the declined rewrite first. */
export function rollbackOutcomeError(run: {
  declinedRewrite: boolean;
  declinedRewriteReason: string;
  declinedRewriteRemedy: string;
  interrupted: boolean;
  interruptedError: () => Error;
  totalFailures: number;
  totalWarnings: number;
  keptForLinks: boolean;
  newerRefused: boolean;
  failedTail: () => string;
  /** The stop a segment's held ops end the run with, when it held any. */
  heldError: (() => Error) | undefined;
}): Error | undefined {
  if (run.declinedRewrite) {
    return new PartialFailureError(
      `Rollback stopped: ${run.declinedRewriteReason}.` +
        (run.totalFailures > 0 ? ` ${run.totalFailures} operation(s) also failed.` : '') +
        ` Journal preserved (this segment, any older ones, and their failed operations) — ` +
        `${run.declinedRewriteRemedy}.`
    );
  }
  if (run.interrupted) return run.interruptedError();
  if (run.totalFailures > 0) {
    // A re-run refuses the same segment again: name the way out, not a retry.
    return new PartialFailureError(
      `Rollback completed with ${run.totalFailures} failed operation(s). Journal preserved` +
        (run.newerRefused
          ? `: a newer segment's record reads what the next segment would delete (see above).`
          : run.failedTail())
    );
  }
  if (run.heldError !== undefined) return run.heldError();
  if (run.totalWarnings > 0) {
    return new PartialFailureError(
      `Rollback completed with ${run.totalWarnings} skipped/unrecoverable operation(s) (see warnings above).` +
        (run.keptForLinks
          ? ` Journal preserved: settle the resources the warnings name with ${cdkdRemedy('cdkd deploy')} or ${cdkdRemedy('cdkd destroy')}.`
          : '')
    );
  }
  return undefined;
}
