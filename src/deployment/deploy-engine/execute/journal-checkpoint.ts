import type { StackState } from '../../../types/state.js';
import { supersededJournalSegmentsOf } from '../../../types/state/superseded-journal-segments.js';
import type { RollbackJournal, RollbackJournalSegment } from '../../../types/rollback-journal.js';

/** The checkpoint segments this deploy may have written; its final segment replaces them. */
export class JournalCheckpoint {
  readonly timestamps = new Set<number>();
  /** Replaced ones: a journal read sent before the replacement can still show them. */
  readonly replaced = new Set<number>();
  /** `resourceKeyOf` every create in it that the next deploy takes back or clears by itself. */
  recorded: ReadonlySet<string> = new Set();
  /** Set while the deploy runs; no checkpoint is written once it resolves. */
  stop: () => Promise<void> = () => Promise.resolve();
}

export function isCheckpointSegment(
  checkpoint: JournalCheckpoint | undefined,
  runId: string | undefined
): ((segment: RollbackJournalSegment) => boolean) | undefined {
  if (checkpoint === undefined || checkpoint.timestamps.size === 0) return undefined;
  const timestamps = new Set(checkpoint.timestamps);
  return (segment) => isCheckpoint(segment, runId, timestamps);
}

function isCheckpoint(
  segment: RollbackJournalSegment,
  runId: string | undefined,
  timestamps: ReadonlySet<number>
): boolean {
  return (
    segment.reason === 'interrupted' && segment.runId === runId && timestamps.has(segment.timestamp)
  );
}

/** What earlier attempts left: a deploy's own checkpoint is none of them. */
export function withoutOwnCheckpoint(
  journal: RollbackJournal | null,
  checkpoint: JournalCheckpoint | undefined,
  runId: string | undefined
): RollbackJournal | null {
  if (journal === null || checkpoint === undefined) return journal;
  const own = (segment: RollbackJournalSegment): boolean =>
    isCheckpoint(segment, runId, checkpoint.timestamps) ||
    isCheckpoint(segment, runId, checkpoint.replaced);
  return { ...journal, segments: journal.segments.filter((segment) => !own(segment)) };
}

/** With the checkpoint: its drop after a success can fail once the session has expired. */
export function segmentsToSupersede(
  engine: {
    journalSegmentsAtStart: readonly RollbackJournalSegment[] | undefined;
    journalCheckpoint: JournalCheckpoint;
    options: {
      eventRecorder?: { runId?: string | undefined } | undefined;
      parentStackInfo?: unknown;
    };
  },
  state: Pick<StackState, 'supersededJournalSegments'>
): readonly RollbackJournalSegment[] | undefined {
  const { journalSegmentsAtStart: atStart, journalCheckpoint } = engine;
  const runId = engine.options.eventRecorder?.runId;
  if (engine.options.parentStackInfo !== undefined || journalCheckpoint.timestamps.size === 0)
    return atStart;
  const own = [...journalCheckpoint.timestamps].map((timestamp): RollbackJournalSegment => ({
    ...(runId !== undefined && { runId }),
    timestamp,
    reason: 'interrupted',
    initialDeploy: false,
    operations: [],
  }));
  if (atStart !== undefined) return [...atStart, ...own];
  // The journal was not read, so the stamp already saved may still name segments in it.
  const stamped = supersededJournalSegmentsOf(state)
    .filter((s) => !(s.runId === runId && journalCheckpoint.timestamps.has(s.timestamp)))
    .map((s): RollbackJournalSegment => ({
      reason: 'interrupted',
      initialDeploy: false,
      operations: [],
      ...s,
    }));
  return [...stamped, ...own];
}
