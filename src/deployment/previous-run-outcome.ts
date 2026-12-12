import type { RollbackJournalSegment, RollbackSegmentReason } from '../types/rollback-journal.js';

/**
 * go-to-k/cdkd#8143: what a journal segment's recorded `reason` says the run
 * that wrote it ended as, phrased to follow "A previous deploy of <stack>".
 * Every message describing an earlier run's outcome takes its words from
 * here, never from the journal's shape: a `--no-rollback` failure whose every
 * operation failed has the same shape (`operations: []`) as the failed-only
 * segment a clean automatic rollback keeps, and was not rolled back.
 *
 * A `Record` over the union, so a new reason does not compile until it says
 * what happened; a reason this binary does not know (a newer cdkd wrote it)
 * falls back to {@link UNKNOWN_OUTCOME}, which claims no rollback.
 */
export const PREVIOUS_RUN_OUTCOME: Readonly<Record<RollbackSegmentReason, string>> = {
  'auto-rollback-clean': 'failed and was automatically rolled back',
  'no-rollback-failure': 'failed and was not rolled back',
  interrupted: 'was interrupted',
  'auto-rollback-started': 'failed, and its automatic rollback may not have completed',
  'nested-pending-parent': "succeeded while its parent stack's deploy was still running",
};

/** The outcome of segments whose reasons differ, or one this binary does not know. */
export const UNKNOWN_OUTCOME = 'failed or was interrupted';

/**
 * The outcome clause for a journal's segments: the recorded reason's when
 * every segment records the same known one, {@link UNKNOWN_OUTCOME} otherwise.
 */
export function previousRunOutcome(
  segments: readonly Pick<RollbackJournalSegment, 'reason'>[]
): string {
  const reasons = new Set<unknown>(segments.map((s) => s.reason));
  if (reasons.size !== 1) return UNKNOWN_OUTCOME;
  const [reason] = reasons;
  return typeof reason === 'string' && Object.hasOwn(PREVIOUS_RUN_OUTCOME, reason)
    ? PREVIOUS_RUN_OUTCOME[reason as RollbackSegmentReason]
    : UNKNOWN_OUTCOME;
}
