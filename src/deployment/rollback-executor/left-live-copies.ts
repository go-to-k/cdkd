import type { ResourceState, SupersededResourceRecord } from '../../types/state.js';
import type { LeftLiveReaderCopy } from '../../types/rollback-journal.js';
import { depsOf, isCopy } from './moved-id-readers.js';
import { namesCopy } from './registry-identity.js';
import type { LeftLiveReader, MovedIdCleanupQueue } from './replay-moved-id-cleanup.js';

/**
 * Whether a record of the replay, or a listed row, of the copy's own logical id names its resource
 * now: another logical id's record of the same resource says nothing of what this copy reads.
 */
export function recordedNow(
  queue: Partial<Pick<MovedIdCleanupQueue, 'records' | 'listedCopies'>>,
  r: LeftLiveReader
): boolean {
  const records = queue.records ?? {};
  // The record must carry the copy's reads too: a record of the copy it replaced under the same
  // name (a delete-first replacement) says nothing of what the new one reads.
  const covers = (record: ResourceState | undefined): boolean =>
    r.readsUnknown !== true &&
    record !== undefined &&
    namesCopy(record, r.record) &&
    depsOf(r.record).every((d) => depsOf(record).includes(d));
  return (
    (Object.hasOwn(records, r.logicalId) && covers(records[r.logicalId])) ||
    (queue.listedCopies?.() ?? []).some((row) => row.logicalId === r.logicalId && covers(row.state))
  );
}

/**
 * The copies a template's policy (`Retain`, `Snapshot`) left live in AWS that no record, listed row
 * or orphan (`listed`) names, with what they read: once the rollback that left one ends, only the
 * journal (`leftLiveCopies`) knows it. A failure's or `--orphan`'s copy is not one: the journal's
 * left-live reads already hold what it reads.
 */
export function leftLiveCopiesOf(
  leftLive: readonly LeftLiveReader[],
  stateResources: Record<string, ResourceState>,
  listed: readonly Pick<SupersededResourceRecord, 'logicalId' | 'state'>[] = [],
  /** As `leftLiveReadsOf`'s: the seeded copies whose journal entry is leaving. */
  seeded: boolean | ((logicalId: string) => boolean) = false
): LeftLiveReaderCopy[] {
  const out: LeftLiveReaderCopy[] = [];
  for (const reader of leftLive) {
    if (!isCopy(reader) || reader.waiting === true) continue;
    if (reader.retained !== true) continue;
    // Until its entry leaves, a re-run derives a seed or a failed create's copy from the journal
    // again; a step's policy keep is final and no journal entry re-derives it.
    if (
      !(typeof seeded === 'function' ? seeded(reader.logicalId) : seeded) &&
      reader.stepKept !== true
    ) {
      continue;
    }
    const rows = listed as readonly SupersededResourceRecord[];
    if (recordedNow({ records: stateResources, listedCopies: () => rows }, reader)) continue;
    const { physicalId, resourceType } = reader.record;
    if (typeof physicalId !== 'string' || physicalId.trim() === '') continue;
    const reads = [
      ...depsOf(reader.record),
      ...(Array.isArray(reader.keptReads) ? reader.keptReads : []),
    ];
    out.push({
      logicalId: reader.logicalId,
      physicalId,
      resourceType,
      ...(reader.readsUnknown === true || reader.keptReads === 'unknown'
        ? { readsUnknown: true as const }
        : { reads: [...new Set(reads)].sort((a, b) => (a < b ? -1 : 1)) }),
    });
  }
  return out;
}
