import type { RollbackJournalSegment } from '../../../types/rollback-journal.js';

/** The checkpoint segments this deploy may have written; its final segment replaces them. */
export class JournalCheckpoint {
  readonly timestamps = new Set<number>();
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
  return (segment) =>
    segment.reason === 'interrupted' &&
    segment.runId === runId &&
    timestamps.has(segment.timestamp);
}

/** With the checkpoint: its drop after a success can fail once the session has expired. */
export function segmentsToSupersede(engine: {
  journalSegmentsAtStart: readonly RollbackJournalSegment[] | undefined;
  journalCheckpoint: JournalCheckpoint;
  options: { eventRecorder?: { runId?: string | undefined } | undefined };
}): readonly RollbackJournalSegment[] | undefined {
  const { journalSegmentsAtStart: atStart, journalCheckpoint } = engine;
  const runId = engine.options.eventRecorder?.runId;
  if (atStart === undefined || journalCheckpoint.timestamps.size === 0) return atStart;
  const own = [...journalCheckpoint.timestamps].map((timestamp): RollbackJournalSegment => ({
    ...(runId !== undefined && { runId }),
    timestamp,
    reason: 'interrupted',
    initialDeploy: false,
    operations: [],
  }));
  return [...atStart, ...own];
}
