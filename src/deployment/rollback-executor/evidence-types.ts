import { type FailedNewerReads } from '../../types/rollback-journal.js';
import type {
  HeldCopies,
  LeftLiveReaderCopy,
  RestoredRecords,
} from '../../types/rollback-journal.js';

export interface RollbackEvidenceWriter {
  addRollbackJournalEvidence(
    stackName: string,
    region: string,
    evidence: {
      recreatedCopies?: Record<string, Record<string, string>>;
      heldCopies?: HeldCopies;
      leftCopies?: HeldCopies;
      restored?: RestoredRecords;
    },
    segment?: JournalSegmentKey
  ): Promise<boolean | void>;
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
    restored?: RestoredRecords,
    leftLiveCopies?: readonly LeftLiveReaderCopy[],
    leftFailed?: Readonly<FailedNewerReads>
  ): Promise<number>;
}
