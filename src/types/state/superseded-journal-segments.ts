import type { StackState, SupersededJournalSegment } from './stack-state.js';
import type { RollbackJournalSegment } from '../rollback-journal.js';

/**
 * go-to-k/cdkd#7524: which rollback-journal segments a later SUCCESSFUL deploy
 * superseded.
 *
 * A successful deploy deletes the journal after its final save, but a kill
 * between the two, or a delete that keeps failing, leaves it behind; replayed,
 * its segments would delete a resource the success kept and reset the
 * success's updates. So the success save itself names every segment of the
 * journal the deploy read at its start ({@link supersededJournalSegmentsField}),
 * in the same write as the new baseline, and `cdkd rollback` replays nothing
 * of a named segment but its proven failed-CREATE orphans
 * ({@link isSegmentSupersededBySuccess}).
 *
 * A segment is named by `timestamp` and `runId`, the two fields it keeps from
 * its write on (a rewrite of its ops keeps both). Ordering-free on purpose: a
 * comparison of times would trust two machines' clocks.
 */

/** The segment reason a nested child's success appends for its parent's run (`nested-pending-parent`). */
const NESTED_PENDING_PARENT = 'nested-pending-parent';

/** The stamp entry naming `segment`. */
export function journalSegmentIdentity(
  segment: Pick<RollbackJournalSegment, 'timestamp' | 'runId'>
): SupersededJournalSegment {
  return {
    timestamp: segment.timestamp,
    ...(typeof segment.runId === 'string' && { runId: segment.runId }),
  };
}

/**
 * The record's stamp, validated: an entry that is not `{ timestamp: finite
 * number, runId?: string }` is dropped, and a non-array field reads as none.
 * A dropped entry only replays its segment as before #7524.
 */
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

/**
 * Whether the record names `segment` as superseded by a later successful
 * deploy. A `nested-pending-parent` segment never is: its parent's revert
 * replays it by `runId`, and the root's success deletes it.
 */
export function isSegmentSupersededBySuccess(
  stamp: readonly SupersededJournalSegment[],
  segment: Pick<RollbackJournalSegment, 'timestamp' | 'runId' | 'reason'>
): boolean {
  if (segment.reason === NESTED_PENDING_PARENT) return false;
  const runId = typeof segment.runId === 'string' ? segment.runId : undefined;
  return stamp.some((s) => s.timestamp === segment.timestamp && s.runId === runId);
}

/**
 * The `supersededJournalSegments` field a SUCCESS save writes, from the
 * journal segments the deploy read at its start: `undefined` when the read
 * failed (keep what the record carried), `{}` when there were none (the change
 * path's {@link stampSupersededJournalSegments} then drops the field; a
 * spread over a carried stamp keeps it), else every segment's identity.
 */
export function supersededJournalSegmentsField(
  segmentsAtStart: readonly RollbackJournalSegment[] | undefined
): Pick<StackState, 'supersededJournalSegments'> | undefined {
  if (segmentsAtStart === undefined) return undefined;
  const stamped = segmentsAtStart
    .filter((s) => s.reason !== NESTED_PENDING_PARENT)
    .map(journalSegmentIdentity);
  return stamped.length > 0 ? { supersededJournalSegments: stamped } : {};
}

/**
 * Write {@link supersededJournalSegmentsField} onto a success record in place.
 * Returns whether the record's stamp changed (the no-change path saves only
 * then).
 */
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

/**
 * Whether a success save must write the stamp: the journal read at start holds
 * a segment the record does not name yet. A record naming segments that are
 * gone is left alone (dropping them buys nothing and costs a write).
 */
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
