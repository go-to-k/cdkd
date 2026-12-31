import {
  mentionsDynamicReference,
  mentionsMask,
} from '../deployment/secret-redaction/recorded-secrecy.js';
import { createHash } from 'node:crypto';
import type { RestoredRecords, RollbackJournalSegment } from '../types/rollback-journal.js';
import type { ResourceState } from '../types/state.js';

type Records = Readonly<Record<string, ResourceState>>;

const own = <T>(bag: Readonly<Record<string, T>> | undefined, id: string): T | undefined =>
  bag !== undefined && Object.hasOwn(bag, id) ? bag[id] : undefined;

function sortedKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedKeys);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, member]) => [key, sortedKeys(member)])
  );
}

/**
 * What a record names, as a digest. None where the record cannot prove it: a mask or a dynamic
 * reference equal to another says nothing of the value behind it, which a rollback may have
 * generated again, and AWS may hold another value of an unsettled property.
 */
export function restoredFingerprint(record: ResourceState): string | undefined {
  if ((record.unsettledProperties ?? []).length > 0) return undefined;
  const { physicalId, resourceType, properties, dependencies = [] } = record;
  const text = JSON.stringify(sortedKeys({ physicalId, resourceType, properties, dependencies }));
  if (mentionsMask(text) || mentionsDynamicReference(text)) return undefined;
  return createHash('sha256').update(text).digest('hex');
}

/**
 * Drops the proofs a new segment's deploy made void: of an id it wrote, unless it found the record
 * as proven, and of any other whose record state no longer holds as proven. A digest of a value
 * state now masks would let a guess of that value be checked. `saved` is called only where an older
 * segment has a proof; without it none of the other ids stays proven.
 */
export function dropVoidProofs(
  older: readonly RollbackJournalSegment[],
  added: Pick<RollbackJournalSegment, 'operations' | 'failedOperations'>,
  saved?: () => Records
): void {
  const ops = [...added.operations, ...(added.failedOperations ?? [])];
  const wrote = new Set(ops.map((op) => op.logicalId));
  for (const op of older.flatMap((segment) => segment.operations)) {
    // The newer write can leave a mark of the same name that a revert still has to settle.
    if (wrote.has(op.logicalId)) delete op.maskedValuesLeft;
  }
  const fields = ['restoredRecords', 'ownRestoredRecords'] as const;
  if (!older.some((segment) => fields.some((field) => segment[field] !== undefined))) return;
  const records = saved?.() ?? {};
  for (const segment of older) {
    for (const field of fields) {
      const proofs = segment[field];
      if (proofs === undefined) continue;
      const untouched = stillRestored(proofs, records);
      const kept = Object.fromEntries(
        Object.entries(proofs).filter(([id, digest]) =>
          wrote.has(id)
            ? ops.every(
                (op) =>
                  op.logicalId !== id ||
                  (op.previousState !== undefined &&
                    restoredFingerprint(op.previousState) === digest)
              )
            : Object.hasOwn(untouched, id)
        )
      );
      if (Object.keys(kept).length > 0) segment[field] = kept;
      else delete segment[field];
    }
  }
}

/** What the segments newer than one leave for it, folded from the newest. */
export interface NewerLeft {
  /** The ids their deploys wrote that no rollback proved put back. */
  readonly ids: ReadonlySet<string>;
  /** The ids an update of theirs failed on: AWS may hold part of it, whatever the record says. */
  readonly failed: ReadonlySet<string>;
  /** The proofs of the others: an older segment's rollback may write such a record again. */
  readonly restored: RestoredRecords;
}

export const NOTHING_NEWER: NewerLeft = { ids: new Set(), failed: new Set(), restored: {} };

/** The saved proofs whose record is still the one that was put back. */
export function stillRestored(
  saved: RestoredRecords | undefined,
  records: Records
): RestoredRecords {
  return Object.fromEntries(
    Object.entries(saved ?? {}).filter(([id, digest]) => {
      const record = own(records, id);
      return record !== undefined && digest === restoredFingerprint(record);
    })
  );
}

/**
 * Every id a deploy newer than `segment` wrote and no rollback proved put back: what removed
 * segments left on it, beside what those still journaled leave. A saved proof counts only while the
 * record is still the one that was put back: any later writer may have changed it.
 */
export function newerIdsOf(
  segment: Pick<RollbackJournalSegment, 'supersededLogicalIds' | 'restoredRecords'>,
  newer: NewerLeft,
  records: Records
): Set<string> {
  const restored = stillRestored(segment.restoredRecords, records);
  const proven = (id: string): boolean => !newer.failed.has(id) && Object.hasOwn(restored, id);
  const now = stillRestored(newer.restored, records);
  return new Set([
    ...newer.ids,
    ...Object.keys(newer.restored).filter((id) => !Object.hasOwn(now, id)),
    ...(segment.supersededLogicalIds ?? []).filter((id) => !proven(id)),
  ]);
}

/** What `segment`, whose own newer ids are `newerIds`, leaves for the next older one. */
export function newerIdsLeftBy(
  segment: Pick<RollbackJournalSegment, 'operations' | 'failedOperations' | 'restoredRecords'>,
  newerIds: ReadonlySet<string>,
  newer: NewerLeft,
  restored: RestoredRecords
): NewerLeft {
  const failed = new Set([
    ...newer.failed,
    ...(segment.failedOperations ?? []).map((op) => op.logicalId),
  ]);
  const ids = new Set([...newerIds, ...segment.operations.map((op) => op.logicalId)]);
  for (const id of Object.keys(restored)) if (!failed.has(id)) ids.delete(id);
  const proofs = { ...segment.restoredRecords, ...newer.restored, ...restored };
  return {
    ids,
    failed,
    restored: Object.fromEntries(
      Object.entries(proofs).filter(([id]) => !ids.has(id) && !failed.has(id))
    ),
  };
}

/** The proofs an older segment holds once `removed` is folded onto it. */
export function carriedRestoredRecords(
  removed: RollbackJournalSegment,
  older: RollbackJournalSegment,
  /** What the removed segment's rollback put back of its own ops. */
  restored: RestoredRecords
): RestoredRecords {
  const unproven = (segment: RollbackJournalSegment): string[] =>
    (segment.supersededLogicalIds ?? []).filter(
      (id) => own(segment.restoredRecords, id) === undefined
    );
  const left = newerIdsLeftBy(removed, new Set(unproven(removed)), NOTHING_NEWER, restored);
  const refused = new Set([...left.ids, ...left.failed, ...unproven(older)]);
  // What the removed segment's deploy found is what its rollback put back: a proof that was void
  // by then stays void.
  for (const [id, digest] of Object.entries(older.restoredRecords ?? {})) {
    const op = removed.operations.find(({ logicalId }) => logicalId === id);
    const found =
      op === undefined
        ? own(removed.restoredRecords, id)
        : op.previousState && restoredFingerprint(op.previousState);
    if ((op !== undefined || found !== undefined) && found !== digest) refused.add(id);
  }
  const merged = { ...older.restoredRecords, ...removed.restoredRecords, ...restored };
  return Object.fromEntries(Object.entries(merged).filter(([id]) => !refused.has(id)));
}

/**
 * Every id a deploy newer than `segment` wrote, whether or not its segment is still journaled, bar
 * those a rollback proved put back. `restoredBy`: the ones this run's replay of a newer segment did.
 */
export function newerJournalIds(
  all: readonly RollbackJournalSegment[],
  segment: RollbackJournalSegment,
  records: Readonly<Record<string, ResourceState>>,
  restoredBy: (newer: RollbackJournalSegment) => RestoredRecords | undefined = () => undefined
): Set<string> {
  const at = all.indexOf(segment);
  let left = NOTHING_NEWER;
  for (const newer of at < 0 ? [] : all.slice(at + 1).reverse()) {
    left = newerIdsLeftBy(
      newer,
      newerIdsOf(newer, left, records),
      left,
      restoredBy(newer) ?? stillRestored(newer.ownRestoredRecords, records)
    );
  }
  return newerIdsOf(segment, left, records);
}
