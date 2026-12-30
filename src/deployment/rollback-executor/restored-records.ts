import { type FailedNewerReads } from '../../types/rollback-journal.js';
import {
  failedNewerOf,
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
import { deepEqual, isReplacementOp } from './plan/classify.js';

/**
 * The records of `segment`'s ops its rollback put back: exactly what they were before that deploy,
 * on the same copy, so they read nothing that deploy left. A re-created copy, or a value moved to
 * one, looks the same as what a rollback left in place, so neither is proven.
 */
export function restoredByReplay(
  segment: Pick<RollbackJournalSegment, 'operations' | 'failedOperations'>,
  records: Readonly<Record<string, ResourceState>>,
  /** The records as state saves them, where `records` may still hold a secret in the clear. */
  saved: Readonly<Record<string, ResourceState>> = records
): RestoredRecords {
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
      op.wasReplaced !== true &&
      !isReplacementOp(op) &&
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

/** The newer ids of each segment `cdkd rollback` replays, newest first, as the pops carry them on disk. */
export function newerIdsWalk(records: Readonly<Record<string, ResourceState>>): {
  of(segment: RollbackJournalSegment): Set<string>;
  /** The newer failed ops left as AWS holds them, with what each read (`failedNewerOf`). */
  failedOf(segment: RollbackJournalSegment): Map<string, readonly string[]>;
  /** `newerIds`: what `of` answered before `segment` was replayed. */
  popped(
    segment: RollbackJournalSegment,
    newerIds: ReadonlySet<string>,
    leftFailed: Readonly<FailedNewerReads>
  ): void;
} {
  let left = NOTHING_NEWER;
  return {
    of: (segment) => newerIdsOf(segment, left, records),
    failedOf: (segment) => failedNewerOf(segment, left),
    popped: (segment, newerIds, leftFailed) => {
      const restored = restoredByReplay(segment, records);
      left = newerIdsLeftBy(segment, newerIds, left, restored, leftFailed);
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
