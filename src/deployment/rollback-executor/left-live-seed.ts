import type { ResourceState } from '../../types/state.js';
import {
  namesCopy,
  noteLeftLive,
  type LeftLiveReader,
  type MovedIdCleanupQueue,
} from './replay-moved-id-cleanup.js';
import { isReplacementOp, movedIdLeftForCleanup } from './plan/classify.js';
import type { CompletedOperation, FailedOperation } from './types.js';

const makesCopy = (op: CompletedOperation): boolean =>
  typeof op.physicalId === 'string' &&
  (op.changeType === 'CREATE' || isReplacementOp(op) || movedIdLeftForCleanup(op));

const copyOf = (
  op: CompletedOperation
): Pick<ResourceState, 'physicalId' | 'resourceType' | 'properties'> => ({
  physicalId: op.physicalId ?? '',
  resourceType: op.resourceType,
  properties: op.properties ?? {},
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
  ops: { completed?: readonly CompletedOperation[]; failed?: readonly FailedOperation[] }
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
  const made = completed
    .flatMap((op) => (makesCopy(op) ? [copyOf(op)] : []))
    .filter((copy) => !before.some((record) => namesCopy(record, copy)));
  const seed = (
    logicalId: string,
    record: ResourceState,
    extra: Pick<LeftLiveReader, 'readsUnknown' | 'predates'> = {}
  ): void => {
    if (typeof record.physicalId !== 'string' || record.physicalId === '') return;
    seeds.push({ logicalId, record, seeded: true, ...extra });
  };
  // The copy's own record, or none: a record of another copy says nothing of what this one reads.
  const seedCopy = (
    logicalId: string,
    copy: { physicalId: string; resourceType: string; properties: Record<string, unknown> }
  ): void => {
    const record = Object.hasOwn(stateResources, logicalId) ? stateResources[logicalId] : undefined;
    if (record !== undefined && namesCopy(record, copy)) seed(logicalId, record);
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
    // A created resource another copy's record replaced went with a later segment's step; one with
    // no record at all (its save never landed) may still be live.
    const createdOpen =
      op.changeType !== 'CREATE' || record === undefined || namesCopy(record, copy);
    if (!gone && createdOpen && makesCopy(op)) seedCopy(op.logicalId, copy);
    if (
      prev !== undefined &&
      isReplacementOp(op) &&
      (op.oldResourceRetained === true || op.oldResourceMaySurvive !== undefined)
    ) {
      seed(op.logicalId, prev, { predates: made });
    }
  }
  for (const op of ops.failed ?? []) {
    if (typeof op.physicalId !== 'string' || op.changeType === 'DELETE') continue;
    const copy = {
      physicalId: op.physicalId,
      resourceType: op.resourceType,
      properties: op.attemptedProperties ?? {},
    };
    // An in-place update's copy is the previous record's resource, which the record names.
    if (op.changeType === 'UPDATE' && namesCopy(op.previousState, copy)) continue;
    seedCopy(op.logicalId, copy);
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
