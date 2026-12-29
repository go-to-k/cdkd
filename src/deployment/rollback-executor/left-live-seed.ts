import type { ResourceState } from '../../types/state.js';
import {
  mayNameCopy,
  noteLeftLive,
  type LeftLiveReader,
  type MovedIdCleanupQueue,
} from './replay-moved-id-cleanup.js';
import { isReplacementOp, movedIdLeftForCleanup } from './plan/classify.js';
import type { CompletedOperation, FailedOperation } from './types.js';

const isReadList = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every((id) => typeof id === 'string' && id !== '');

const makesCopy = (op: CompletedOperation): boolean =>
  typeof op.physicalId === 'string' &&
  (op.changeType === 'CREATE' || isReplacementOp(op) || movedIdLeftForCleanup(op));

type Copy = Pick<ResourceState, 'physicalId' | 'resourceType' | 'properties' | 'provisionedBy'>;

const copyOf = (op: CompletedOperation): Copy => ({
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
        !before.some((record) => mayNameCopy(record, copyOf(op)))
    )
    .map(copyOf);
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
  // The copy's own record, else the reads its op journaled; a record of another copy says nothing
  // of what this one reads, and a journal from before the field says nothing at all.
  const seedCopy = (logicalId: string, copy: Copy, journaled: unknown): void => {
    const record = Object.hasOwn(stateResources, logicalId) ? stateResources[logicalId] : undefined;
    // Its own logical id's record of that id and type is its record unless the scopes differ.
    if (record !== undefined && mayNameCopy(record, copy)) seed(logicalId, record);
    else if (isReadList(journaled)) seed(logicalId, { ...copy, dependencies: [...journaled] });
    else seed(logicalId, { ...copy, dependencies: [] }, { readsUnknown: true });
  };
  for (const op of completed) {
    if (typeof op.physicalId !== 'string') continue;
    const prev = op.previousState;
    const copy = copyOf(op);
    const record = Object.hasOwn(stateResources, op.logicalId)
      ? stateResources[op.logicalId]
      : undefined;
    // An earlier pass's landed delete of the new copy: its fate is closed.
    const gone = op.reversal?.newCopyDeleted !== undefined;
    // Open while this rollback reversed it, the record still names it or its old copy, or a
    // created one's save never landed. A record of a third copy, or none for a replaced one, is a
    // later segment's step: that copy went with it.
    const open =
      op.reversal !== undefined ||
      (record === undefined
        ? op.changeType === 'CREATE'
        : mayNameCopy(record, copy) || (prev !== undefined && mayNameCopy(record, prev)));
    if (!gone && open && makesCopy(op)) seedCopy(op.logicalId, copy, op.reads);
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
    // A failed UPDATE journals the record's own id: an in-place copy is the previous record's
    // resource, whatever scope its attempt sent; a copy its replacement made is journaled apart,
    // unless the replacement deleted the old one first: the id then names a copy it made.
    if (
      op.changeType === 'UPDATE' &&
      op.oldDeletedBeforeCreate !== true &&
      mayNameCopy(op.previousState, {
        physicalId: copy.physicalId,
        resourceType: copy.resourceType,
      })
    ) {
      continue;
    }
    seedCopy(op.logicalId, copy, op.reads);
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
