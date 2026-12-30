import type { HeldCopies, RecreatedLinks, RestoredRecords } from '../../types/rollback-journal.js';

export interface RollbackEvidenceWriter {
  addRollbackJournalEvidence(
    stackName: string,
    region: string,
    evidence: {
      recreatedCopies?: Record<string, Record<string, string>>;
      recreatedLinks?: RecreatedLinks;
      heldCopies?: HeldCopies;
      leftCopies?: HeldCopies;
      restored?: RestoredRecords;
    },
    segment?: JournalSegmentKey
  ): Promise<void>;
}

/** A journal segment by its timestamp, and its run where it has one. */
export interface JournalSegmentKey {
  timestamp: number;
  runId?: string;
}

export interface JournalPopper {
  popRollbackJournalSegment(
    stack: string,
    region: string,
    moves?: Record<string, Record<string, string>>,
    regeneratedSecrets?: Iterable<string>,
    heldCopies?: HeldCopies,
    restored?: RestoredRecords
  ): Promise<number>;
}
