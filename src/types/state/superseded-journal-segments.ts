import type { StackState, SupersededJournalSegment } from './stack-state.js';
import type { RollbackJournalSegment } from '../rollback-journal.js';

/** Segments are matched by identity, not by comparing times: clocks differ across machines. */

const NESTED_PENDING_PARENT = 'nested-pending-parent';

export function journalSegmentIdentity(
  segment: Pick<RollbackJournalSegment, 'timestamp' | 'runId'>
): SupersededJournalSegment {
  return {
    timestamp: segment.timestamp,
    ...(typeof segment.runId === 'string' && { runId: segment.runId }),
  };
}

export function supersededJournalSegmentsOf(
  state: Pick<StackState, 'supersededJournalSegments'> | null | undefined
): SupersededJournalSegment[] {
  const raw: unknown = state?.supersededJournalSegments;
  if (!Array.isArray(raw)) return [];
  const out: SupersededJournalSegment[] = [];
  for (const entry of raw as unknown[]) {
    if (entry === null || typeof entry !== 'object') continue;
    const { timestamp, runId } = entry as { timestamp?: unknown; runId?: unknown };
    if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) continue;
    if (runId !== undefined && typeof runId !== 'string') continue;
    out.push({ timestamp, ...(runId !== undefined && { runId }) });
  }
  return out;
}

export function isSegmentSupersededBySuccess(
  stamp: readonly SupersededJournalSegment[],
  segment: Pick<RollbackJournalSegment, 'timestamp' | 'runId' | 'reason'>
): boolean {
  if (segment.reason === NESTED_PENDING_PARENT) return false;
  const runId = typeof segment.runId === 'string' ? segment.runId : undefined;
  return stamp.some((s) => s.timestamp === segment.timestamp && s.runId === runId);
}

/** `undefined` (journal read failed) keeps the carried stamp; `{}` means there were no segments. */
export function supersededJournalSegmentsField(
  segmentsAtStart: readonly RollbackJournalSegment[] | undefined
): Pick<StackState, 'supersededJournalSegments'> | undefined {
  if (segmentsAtStart === undefined) return undefined;
  const stamped = segmentsAtStart
    .filter((s) => s.reason !== NESTED_PENDING_PARENT)
    .map(journalSegmentIdentity);
  return stamped.length > 0 ? { supersededJournalSegments: stamped } : {};
}

export function stampSupersededJournalSegments(
  state: StackState,
  segmentsAtStart: readonly RollbackJournalSegment[] | undefined
): boolean {
  const field = supersededJournalSegmentsField(segmentsAtStart);
  if (field === undefined) return false;
  const before = JSON.stringify(state.supersededJournalSegments ?? []);
  if (field.supersededJournalSegments === undefined) delete state.supersededJournalSegments;
  else state.supersededJournalSegments = field.supersededJournalSegments;
  return JSON.stringify(state.supersededJournalSegments ?? []) !== before;
}

export function supersededJournalStampPending(
  state: Pick<StackState, 'supersededJournalSegments'>,
  segmentsAtStart: readonly RollbackJournalSegment[] | undefined
): boolean {
  if (segmentsAtStart === undefined) return false;
  const stamp = supersededJournalSegmentsOf(state);
  return segmentsAtStart.some(
    (s) => s.reason !== NESTED_PENDING_PARENT && !isSegmentSupersededBySuccess(stamp, s)
  );
}
