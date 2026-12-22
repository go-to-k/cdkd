import type { RollbackJournalSegment, RollbackSegmentReason } from '../types/rollback-journal.js';

/**
 * Take a previous run's outcome from the recorded reason, never the journal's shape; an unknown
 * reason must not claim a rollback.
 */
export const PREVIOUS_RUN_OUTCOME: Readonly<Record<RollbackSegmentReason, string>> = {
  'auto-rollback-clean': 'failed and was automatically rolled back',
  'no-rollback-failure': 'failed and was not rolled back',
  interrupted: 'was interrupted',
  'auto-rollback-started': 'failed, and its automatic rollback may not have completed',
  'nested-pending-parent': "succeeded while its parent stack's deploy was still running",
};

export const UNKNOWN_OUTCOME = 'failed or was interrupted';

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
