import {
  newerIdsLeftBy,
  newerIdsOf,
  NOTHING_NEWER,
  restoredFingerprint,
} from '../../state/newer-ids.js';
import type {
  HeldCopies,
  RestoredRecords,
  RollbackJournalSegment,
} from '../../types/rollback-journal.js';
import type { ResourceState } from '../../types/state.js';
import { isCustomResourceType } from '../../provisioning/custom-resource-secure-references.js';
import { deepEqual, isReplacementOp, oldAndNewCopyDiffer } from './plan/classify.js';
import type { CompletedOperation } from './types.js';

/**
 * A replacement whose journaled reversal re-adopted the old copy and deleted the new one, under
 * two ids: nothing that deploy made of it is left. A custom resource's handler may answer any id.
 * `planned`: an op with no reversal yet whose old copy may be re-adopted is taken as reversed so,
 * which only its run can show.
 */
function reversedWhole(op: CompletedOperation, before: ResourceState, planned: boolean): boolean {
  const fact = op.reversal;
  return (
    ((planned &&
      fact === undefined &&
      ((op.oldResourceRetained ?? op.previousState?.updateReplacePolicy === 'Retain') ||
        op.oldResourceMaySurvive === 'kept' ||
        op.oldResourceMaySurvive === 'deferred')) ||
      (fact?.oldCopy === 'readopted' &&
        fact.newCopy === 'deleted' &&
        fact.newCopyDeleted === 'readopt' &&
        fact.newCopyId === op.physicalId)) &&
    typeof op.physicalId === 'string' &&
    op.physicalId !== before.physicalId &&
    op.oldDeletedBeforeCreate !== true &&
    !oldAndNewCopyDiffer(op) &&
    !isCustomResourceType(op.resourceType)
  );
}

/**
 * The records of `segment`'s ops its rollback put back: exactly what they were before that deploy,
 * on the same copy, so they read nothing that deploy left. A re-created copy, or a value moved to
 * one, looks the same as what a rollback left in place, so neither is proven; a replacement only
 * where its journaled reversal shows it whole (`reversedWhole`).
 */
export function restoredByReplay(
  segment: Pick<RollbackJournalSegment, 'operations' | 'failedOperations'>,
  records: Readonly<Record<string, ResourceState>>,
  /** The records as state saves them, where `records` may still hold a secret in the clear. */
  saved: Readonly<Record<string, ResourceState>> = records,
  opts: {
    /** For a plan: what the run proves if each replacement it reverses comes out whole. */
    planned?: boolean | undefined;
    /**
     * The ids a newer deploy wrote (`writtenByNewer`): a copy it made may still be live beside the
     * record, which a replacement reversed here says nothing of, whatever proof followed.
     */
    writtenByNewer?: ReadonlySet<string> | undefined;
  } = {}
): RestoredRecords {
  const planned = opts.planned === true;
  const unproven = new Set((segment.failedOperations ?? []).map((op) => op.logicalId));
  const out: RestoredRecords = {};
  for (const op of segment.operations) {
    const { logicalId, previousState: before } = op;
    const record = Object.hasOwn(records, logicalId) ? records[logicalId] : undefined;
    const kept = Object.hasOwn(saved, logicalId) ? saved[logicalId] : undefined;
    const restored =
      record !== undefined &&
      before !== undefined &&
      // A replacement that took the old id does not tell the two copies apart.
      ((op.wasReplaced !== true && !isReplacementOp(op)) ||
        (opts.writtenByNewer?.has(logicalId) !== true && reversedWhole(op, before, planned))) &&
      record.physicalId === before.physicalId &&
      record.resourceType === before.resourceType &&
      deepEqual(record.properties, before.properties) &&
      deepEqual(record.dependencies ?? [], before.dependencies ?? []);
    const digest = restored && kept ? restoredFingerprint(kept) : undefined;
    if (digest === undefined) unproven.add(logicalId);
    else out[logicalId] = digest;
  }
  for (const id of unproven) delete out[id];
  return out;
}

/**
 * Every id a deploy newer than `segment` wrote, proven put back or not: what the pops carried onto
 * it and onto each of `newer` (the segments above it not removed yet), and the ops of `newer`.
 */
export function writtenByNewer(
  segment: Pick<RollbackJournalSegment, 'supersededLogicalIds'>,
  newer: readonly Pick<
    RollbackJournalSegment,
    'operations' | 'failedOperations' | 'supersededLogicalIds'
  >[]
): Set<string> {
  return new Set([
    ...(segment.supersededLogicalIds ?? []),
    ...newer.flatMap((n) => [
      ...(n.supersededLogicalIds ?? []),
      ...[...n.operations, ...(n.failedOperations ?? [])].map((op) => op.logicalId),
    ]),
  ]);
}

/** The newer ids of each segment `cdkd rollback` replays, newest first, as the pops carry them on disk. */
export function newerIdsWalk(records: Readonly<Record<string, ResourceState>>): {
  of(segment: RollbackJournalSegment): Set<string>;
  /** Every id a deploy newer than `segment` wrote (`writtenByNewer`), this run's pops included. */
  written(segment: RollbackJournalSegment): Set<string>;
  /** `newerIds`: what `of` answered before `segment` was replayed. */
  popped(segment: RollbackJournalSegment, newerIds: ReadonlySet<string>): void;
} {
  let left = NOTHING_NEWER;
  const poppedSegments: RollbackJournalSegment[] = [];
  const written = (segment: RollbackJournalSegment) => writtenByNewer(segment, poppedSegments);
  return {
    of: (segment) => newerIdsOf(segment, left, records),
    written,
    popped: (segment, newerIds) => {
      left = newerIdsLeftBy(
        segment,
        newerIds,
        left,
        restoredByReplay(segment, records, records, { writtenByNewer: written(segment) })
      );
      poppedSegments.push(segment);
    },
  };
}

/** The pop's last two arguments, left out where they say nothing. */
export function leftArguments(
  left: HeldCopies,
  restored: RestoredRecords
): [HeldCopies?, RestoredRecords?] {
  if (Object.keys(restored).length > 0) return [left, restored];
  return Object.keys(left).length > 0 ? [left] : [];
}
