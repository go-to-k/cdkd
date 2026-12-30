import {
  addTombstones,
  applyTombstones,
  evidenceBefore,
  tombstonesOf,
  voidReusedEvidence,
} from '../../../state/reused-copy-ids.js';
import {
  isSegmentSupersededBySuccess,
  journalSegmentIdentity,
  supersededJournalSegmentsOf,
} from '../../../types/state/superseded-journal-segments.js';
import { displayStackName, safeMsg } from '../../../utils/display-safe.js';
import { getLogger } from '../../../utils/logger.js';
import { CdkdError } from '../../../utils/error-handler.js';
import type { ResourceState, StackState, SupersededJournalSegment } from '../../../types/state.js';
import { retainedCopiesKeeper } from '../../../deployment/rollback-executor/retained-copies.js';
import { stackSecretNamesMasker } from '../../../deployment/secret-name-needles.js';
import type { RollbackJournal, RollbackJournalSegment } from '../../../types/rollback-journal.js';
import type { StateSetup } from '../state.js';
import { carrySupersededIds } from '../../../state/s3-state-backend/shared.js';
import { carryEvidence } from '../../../state/s3-state-backend/rollback-journal.js';
import { NESTED_PENDING_PARENT_REASON } from '../../../deployment/nested-child-journal.js';

/** Run after demoteSupersededOrphans and the record refusals, before the plan and prompt. */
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

export interface SupersededSegmentsSetAside {
  segments: RollbackJournalSegment[];
  emptied: SupersededJournalSegment[];
  superseded: number;
  skippedOps: number;
}

/**
 * initialDeploy must become false on a reduced segment, so emptying state cannot delete the
 * record.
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
    delete reduced.restoredRecords;
    delete reduced.ownRestoredRecords;
    delete reduced.previousOutputs;
    delete reduced.previousCrossStackReads;
    delete reduced.previousNestedStackTags;
    delete reduced.previousConditionVerdicts;
    delete reduced.previousDependencies;
    delete reduced.templateDependencies;
    kept.push(reduced);
  }
  return { segments: kept, emptied, superseded, skippedOps };
}

/** The on-disk drop of these records in memory: each one's op ids and evidence move to the next older segment. */
export function withoutPendingParentSegments(
  segments: readonly RollbackJournalSegment[]
): RollbackJournalSegment[] {
  const before = evidenceBefore(segments);
  const kept: RollbackJournalSegment[] = [];
  for (const segment of segments) {
    if (segment.reason !== NESTED_PENDING_PARENT_REASON) {
      kept.push({ ...segment });
      continue;
    }
    const older = kept.at(-1);
    if (older === undefined) continue;
    const copy = { ...older };
    carrySupersededIds(segment, copy);
    carryEvidence(segment, copy);
    kept[kept.length - 1] = copy;
  }
  const tombstones = { ...tombstonesOf(segments[0] ?? {}) };
  addTombstones(tombstones, voidReusedEvidence(before, kept));
  applyTombstones(kept, tombstones);
  return kept;
}

/**
 * Drops the nested records no parent run replays, after `keep` listed each retained old copy one
 * of them alone records; a failed listing drops nothing and stops the rollback.
 */
export async function discardOrphanedPending(
  setup: Pick<StateSetup, 'stateBackend'>,
  stackName: string,
  region: string,
  segments: readonly RollbackJournalSegment[],
  resources: Record<string, ResourceState>,
  base: Pick<StackState, 'orphans' | 'supersededResources'>
): Promise<void> {
  const keep = retainedCopiesKeeper(
    { backend: setup.stateBackend, stackName, region, logger: getLogger() },
    { maskStackSecretNames: stackSecretNamesMasker(resources, undefined) },
    () => ({ resources, base, superseded: {}, minted: [] })
  );
  for (const segment of segments) {
    if (segment.reason !== NESTED_PENDING_PARENT_REASON || (await keep(segment))) continue;
    throw new CdkdError(
      safeMsg`Not rolling back ${displayStackName(stackName)}: a record of a nested deploy whose ` +
        `parent run no longer has a journal is the only record of an old copy UpdateReplacePolicy: ` +
        `Retain kept, and cdkd could not list that copy (see above). Nothing was reverted or ` +
        `discarded. Re-run the rollback once the state bucket accepts writes.`,
      'ROLLBACK_RETAINED_COPY_UNRECORDED'
    );
  }
  const discarded = await setup.stateBackend.dropRollbackJournalSegments(
    stackName,
    region,
    (s) => s.reason === NESTED_PENDING_PARENT_REASON
  );
  getLogger().info(
    safeMsg`Discarded ${discarded} record(s) of nested deploys whose parent run no longer has a ` +
      `journal to replay them.`
  );
}
