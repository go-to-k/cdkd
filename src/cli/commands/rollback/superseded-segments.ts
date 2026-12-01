import {
  isSegmentSupersededBySuccess,
  journalSegmentIdentity,
  supersededJournalSegmentsOf,
} from '../../../types/state/superseded-journal-segments.js';
import { displayStackName, safeMsg } from '../../../utils/display-safe.js';
import { getLogger } from '../../../utils/logger.js';
import type { StackState, SupersededJournalSegment } from '../../../types/state.js';
import type { RollbackJournal, RollbackJournalSegment } from '../../../types/rollback-journal.js';
import type { StateSetup } from '../state.js';

/**
 * go-to-k/cdkd#7524, `cdkd rollback`'s step: run after `demoteSupersededOrphans`
 * (so a newer superseded segment's ops still demote an older orphan) and after
 * the record refusals (a refused record drops nothing), before the plan and the
 * prompt, which then see the returned journal. The nested-row refusal above it
 * still sees a superseded segment's failed rows: it can only refuse.
 * Warns when the record names a segment, and drops a segment left with nothing
 * from the stored journal at once, by identity: journal-only, nothing in AWS,
 * and never replayable, so it needs no confirmation. The replay's positional
 * pops then act on the segments the returned journal holds.
 */
export async function setAsideSuperseded(
  setup: Pick<StateSetup, 'stateBackend'>,
  stackName: string,
  region: string,
  journal: RollbackJournal,
  state: Pick<StackState, 'supersededJournalSegments'>
): Promise<RollbackJournal> {
  const aside = setAsideSupersededSegments(journal.segments, supersededJournalSegmentsOf(state));
  if (aside.superseded === 0) return journal;
  const logger = getLogger();
  logger.warn(
    safeMsg`${aside.superseded} rollback journal segment(s) of ${displayStackName(stackName)} ` +
      `predate a later successful deploy, whose record is the baseline now: ` +
      safeMsg`their ${aside.skippedOps} operation(s) are not replayed` +
      (aside.emptied.length < aside.superseded ? ' (their proven orphans still are).' : '.')
  );
  if (aside.emptied.length > 0) {
    await setup.stateBackend.dropRollbackJournalSegments(stackName, region, (s) =>
      isSegmentSupersededBySuccess(aside.emptied, s)
    );
    logger.info(
      safeMsg`Cleared ${aside.emptied.length} rollback journal segment(s) a later successful deploy superseded.`
    );
  }
  return { ...journal, segments: aside.segments };
}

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
