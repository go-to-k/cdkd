import type { ResourceState } from '../../types/state.js';
import { effectiveDeletionPolicy } from '../../provisioning/final-snapshot.js';
import {
  mayNameCopy,
  namesCopy,
  noteLeftLive,
  type CopyRef,
  type LeftLiveReader,
  type MovedIdCleanupQueue,
} from './replay-moved-id-cleanup.js';
import { isReplacementOp, movedIdLeftForCleanup } from './plan/classify.js';
import { onCopyRemoved, type DeleteRegistry } from './delete-gate.js';
import type { RecordCopyDeleted } from './reversal-stamp.js';
import type { CompletedOperation, FailedOperation } from './types.js';

const depsOf = (record: ResourceState): string[] =>
  Array.isArray(record.dependencies) ? record.dependencies : [];

// A delete-first replacement under the old id: the logical id's record may be the dead copy's.
const deadUnder = (
  op: Pick<CompletedOperation, 'oldDeletedBeforeCreate' | 'previousState'>,
  copy: Copy
): boolean => op.oldDeletedBeforeCreate === true && mayNameCopy(op.previousState, copy);

const isReadList = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every((id) => typeof id === 'string' && id !== '');

export const makesCopy = (op: CompletedOperation): boolean =>
  typeof op.physicalId === 'string' &&
  (op.changeType === 'CREATE' || isReplacementOp(op) || movedIdLeftForCleanup(op));

/**
 * Whether a removed copy is the one a created resource or a moved-off id names, its scope proven.
 * A replacement's new copy has its reversal's stamp, and may share the old copy's id.
 */
export const madeThisCopy = (op: CompletedOperation, copy: CopyRef): boolean =>
  (op.changeType === 'CREATE' || movedIdLeftForCleanup(op)) &&
  typeof op.physicalId === 'string' &&
  namesCopy(madeCopyOf(op), copy);

/**
 * Stamps each op whose copy a gated delete of the run removes: queued, then written one at a time
 * by `write` after the step's own journal writes, as a rewrite racing another could drop it.
 */
export function copyDeletedStamps(
  registry: DeleteRegistry,
  journaled: readonly CompletedOperation[],
  record: RecordCopyDeleted | undefined
): { write: () => Promise<void>; close: () => Promise<void> } {
  const queued: CompletedOperation[] = [];
  const unsubscribe =
    record === undefined
      ? undefined
      : onCopyRemoved(registry, (logicalId, copy) => {
          for (const op of journaled) {
            if (op.logicalId === logicalId && madeThisCopy(op, copy)) queued.push(op);
          }
        });
  const write = async (): Promise<void> => {
    const ops = queued.splice(0);
    if (ops.length > 0) await record?.(...ops);
  };
  return {
    write,
    close: async () => {
      unsubscribe?.();
      await write();
    },
  };
}

type Copy = Pick<ResourceState, 'physicalId' | 'resourceType' | 'properties' | 'provisionedBy'>;

export const madeCopyOf = (op: CompletedOperation): Copy => ({
  physicalId: op.physicalId ?? '',
  resourceType: op.resourceType,
  properties: op.properties ?? {},
  ...(op.provisionedBy !== undefined && { provisionedBy: op.provisionedBy }),
});

export const failedCopyOf = (op: FailedOperation): Copy => ({
  physicalId: op.physicalId ?? '',
  resourceType: op.resourceType,
  properties: op.attemptedProperties ?? {},
  ...(op.provisionedBy !== undefined && { provisionedBy: op.provisionedBy }),
});

/**
 * Every copy the journal says may be live goes in the registry before the replay acts: a
 * replacement's two copies, a created resource, a custom resource's forward id, a failed create.
 * A copy a record names reads that record's dependencies; one none names (its save never landed)
 * reads anything. While a record names one it holds nothing; only a confirmed delete removes it.
 */
export function seedMayBeLive(
  queue: Pick<MovedIdCleanupQueue, 'leftLiveReaders'>,
  stateResources: Record<string, ResourceState>,
  ops: {
    completed?: readonly CompletedOperation[];
    failed?: readonly FailedOperation[];
    /** The segment's failed ops when only its completed ones are seeded here. */
    alongside?: readonly FailedOperation[] | undefined;
  }
): void {
  const seeds: LeftLiveReader[] = [];
  const completed = ops.completed ?? [];
  // What this segment's deploy made: a copy no record from before it, nor a record it left
  // untouched, names. Its old records were written before, so they name none of these.
  const changed = new Set(completed.map((op) => op.logicalId));
  const before = [
    ...completed.flatMap((op) => (op.previousState === undefined ? [] : [op.previousState])),
    ...Object.entries(stateResources)
      .filter(([id]) => !changed.has(id))
      .map(([, record]) => record),
  ];
  // A failed op's copy: no op of its segment waited on it, so no copy of the segment names it.
  const failedOps = [...(ops.failed ?? []), ...(ops.alongside ?? [])];
  // Only what a failed op made: its in-place copy is the resource a record from before names.
  const failedCopies = failedOps
    .flatMap((op) =>
      typeof op.physicalId === 'string' && op.changeType !== 'DELETE' ? [failedCopyOf(op)] : []
    )
    .filter(
      (copy) =>
        ![...before, ...failedOps.flatMap((op) => op.previousState ?? [])].some((record) =>
          mayNameCopy(record, copy)
        )
    );
  // A delete-first replacement made its copy even under the old one's name: the old one was gone.
  const made = completed
    .filter(makesCopy)
    .filter(
      (op) =>
        op.oldDeletedBeforeCreate === true ||
        !before.some((record) => mayNameCopy(record, madeCopyOf(op)))
    )
    .map(madeCopyOf);
  const seed = (
    logicalId: string,
    record: ResourceState,
    extra: Pick<LeftLiveReader, 'readsUnknown' | 'namesNone'> = {}
  ): void => {
    if (typeof record.physicalId !== 'string' || record.physicalId === '') return;
    const namesNone = [...(extra.namesNone ?? []), ...failedCopies].filter(
      (c) => !mayNameCopy(record, c)
    );
    seeds.push({
      logicalId,
      record,
      seeded: true,
      ...(extra.readsUnknown === true && { readsUnknown: true as const }),
      ...(namesNone.length > 0 && { namesNone }),
    });
  };
  // A copy is its logical id's id and type: that logical id's record of it is its record.
  // `oldRecord`: the record may be the copy a delete-first replacement deleted under the same id,
  // so what the op journaled adds to it, and with nothing journaled its reads are unknown.
  // `failed`: a failed UPDATE that is not a delete-first one made no copy: its copy is its record's
  // resource, and what it sent is `attemptReader`'s. A failed CREATE made its copy.
  const seedCopy = (
    logicalId: string,
    copy: Copy,
    journaled: unknown,
    mayBeDead: boolean,
    failed: boolean
  ): void => {
    const record = Object.hasOwn(stateResources, logicalId) ? stateResources[logicalId] : undefined;
    const known = isReadList(journaled);
    // A record holding exactly the bag the op sent is the new copy's, not the dead one's.
    const oldRecord =
      mayBeDead &&
      JSON.stringify(record?.properties ?? {}) !== JSON.stringify(copy.properties ?? {});
    if (record !== undefined && mayNameCopy(record, copy)) {
      // Only a record that may be the dead copy, or is not proven this copy's, says less than the
      // op: otherwise it is the copy's own record, and a failed attempt's sends are `attemptReader`'s.
      const extra =
        (oldRecord || (!failed && !namesCopy(record, copy))) && known
          ? journaled.filter((id) => !depsOf(record).includes(id))
          : [];
      seed(
        logicalId,
        extra.length === 0 ? record : { ...record, dependencies: [...depsOf(record), ...extra] },
        // Not proven its record's copy (or maybe the dead one), with nothing journaled: unknown.
        (oldRecord || !namesCopy(record, copy)) && !known ? { readsUnknown: true } : {}
      );
    } else if (known) seed(logicalId, { ...copy, dependencies: [...journaled] });
    else seed(logicalId, { ...copy, dependencies: [] }, { readsUnknown: true });
  };
  for (const op of completed) {
    if (typeof op.physicalId !== 'string') continue;
    const prev = op.previousState;
    const copy = madeCopyOf(op);
    const record = Object.hasOwn(stateResources, op.logicalId)
      ? stateResources[op.logicalId]
      : undefined;
    // An earlier pass's landed delete of the new copy: its fate is closed.
    const gone = op.reversal?.newCopyDeleted !== undefined || op.copyDeleted === true;
    // Open while this rollback reversed it, the record still names it or its old copy, or a
    // created one's save never landed. A record of a third copy, or none for a replaced one, is a
    // later segment's step: that copy went with it.
    // An id a custom resource moved off stays open whatever its record now names: its cleanup may
    // not have run, and only a confirmed delete (`copyDeleted`) closes it.
    const open =
      op.reversal !== undefined ||
      movedIdLeftForCleanup(op) ||
      (record === undefined
        ? op.changeType === 'CREATE'
        : mayNameCopy(record, copy) || (prev !== undefined && mayNameCopy(record, prev)));
    if (!gone && open && makesCopy(op)) {
      seedCopy(op.logicalId, copy, op.reads, deadUnder(op, copy), false);
    }
    if (
      prev !== undefined &&
      isReplacementOp(op) &&
      (op.oldResourceRetained === true || op.oldResourceMaySurvive !== undefined)
    ) {
      seed(op.logicalId, prev, { namesNone: made });
    }
  }
  for (const op of ops.failed ?? []) {
    if (typeof op.physicalId !== 'string' || op.changeType === 'DELETE') continue;
    const copy = failedCopyOf(op);
    // A delete-first replacement the journal proves left no copy under the id made nothing.
    if (op.oldDeletedBeforeCreate === true && op.forwardCopyLeft === false) continue;
    const at = seeds.length;
    seedCopy(op.logicalId, copy, op.reads, deadUnder(op, copy), op.changeType === 'UPDATE');
    // `DeletionPolicy: Retain` keeps a failed create whether the rollback orphans or skips it.
    if (
      op.changeType === 'CREATE' &&
      effectiveDeletionPolicy(op.resourceType, op.deletionPolicy, op.attemptedProperties) ===
        'Retain'
    ) {
      for (const made of seeds.slice(at)) made.retained = true;
    }
  }
  noteLeftLive(queue.leftLiveReaders, seeds);
}

/** A create this rollback issued: its copy is in the registry until a confirmed delete. */
export function seedCreated(
  queue: Pick<MovedIdCleanupQueue, 'leftLiveReaders'>,
  logicalId: string,
  record: ResourceState
): void {
  if (typeof record.physicalId !== 'string' || record.physicalId === '') return;
  noteLeftLive(queue.leftLiveReaders, [{ logicalId, record, seeded: true }]);
}
