import {
  isSegmentSupersededBySuccess,
  journalSegmentIdentity,
} from '../../../types/state/superseded-journal-segments.js';
import type { SupersededJournalSegment } from '../../../types/state.js';
import type { RollbackJournalSegment } from '../../../types/rollback-journal.js';

/** What {@link setAsideSupersededSegments} did to a journal's segments. */
export interface SupersededSegmentsSetAside {
  /** The segments to plan and replay, oldest first (a superseded one reduced). */
  segments: RollbackJournalSegment[];
  /** Superseded segments left with nothing to replay, to drop from the journal. */
  emptied: SupersededJournalSegment[];
  /** How many segments the record names as superseded. */
  superseded: number;
  /** The completed and failed ops of those segments that are not replayed. */
  skippedOps: number;
}

/**
 * go-to-k/cdkd#7524: set aside the journal segments a later SUCCESSFUL deploy
 * superseded (the record's `supersededJournalSegments`). That deploy's record
 * is the baseline now: replaying a segment underneath it would delete a
 * resource the success kept (a completed CREATE) and reset its updates (a
 * completed UPDATE), and `--revert-failed` would reset a failed op's resource
 * past it. So a superseded segment keeps only its PROVEN failed-CREATE orphans
 * (`physicalIdRecoveredFromError`, after `demoteSupersededOrphans`): a
 * resource no record ever named, which the success's own settle would have
 * deleted, and whose classifier still skips one a state row holds.
 *
 * The reduced segment no longer describes a first deploy (`initialDeploy:
 * false`, so emptying state cannot delete the record) and restores no
 * outputs, reads or dependencies. A segment left with nothing goes to
 * `emptied` instead. Pure: the caller warns and drops.
 */
export function setAsideSupersededSegments(
  segments: readonly RollbackJournalSegment[],
  stamp: readonly SupersededJournalSegment[]
): SupersededSegmentsSetAside {
  const kept: RollbackJournalSegment[] = [];
  const emptied: SupersededJournalSegment[] = [];
  let superseded = 0;
  let skippedOps = 0;
  for (const segment of segments) {
    if (!isSegmentSupersededBySuccess(stamp, segment)) {
      kept.push(segment);
      continue;
    }
    superseded++;
    const failed = segment.failedOperations ?? [];
    const orphans = failed.filter(
      (op) => op.changeType === 'CREATE' && op.physicalIdRecoveredFromError === true
    );
    skippedOps += segment.operations.length + failed.length - orphans.length;
    if (orphans.length === 0) {
      emptied.push(journalSegmentIdentity(segment));
      continue;
    }
    const reduced: RollbackJournalSegment = {
      ...segment,
      initialDeploy: false,
      operations: [],
      failedOperations: orphans,
    };
    delete reduced.previousOutputs;
    delete reduced.previousCrossStackReads;
    delete reduced.previousDependencies;
    delete reduced.templateDependencies;
    kept.push(reduced);
  }
  return { segments: kept, emptied, superseded, skippedOps };
}
