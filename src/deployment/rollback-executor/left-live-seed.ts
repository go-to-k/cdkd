import type { ResourceState } from '../../types/state.js';
import {
  noteLeftLive,
  type LeftLiveReader,
  type MovedIdCleanupQueue,
} from './replay-moved-id-cleanup.js';
import { isReplacementOp, movedIdLeftForCleanup } from './plan/classify.js';
import type { CompletedOperation, FailedOperation } from './types.js';

function stringLeaves(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (typeof value !== 'object' || value === null) return [];
  return Object.values(value).flatMap(stringLeaves);
}

/** What the record of `logicalId` says while it still names `physicalId`, else what the op sent. */
function copyRecord(
  stateResources: Record<string, ResourceState>,
  logicalId: string,
  physicalId: string,
  fallback: Omit<ResourceState, 'physicalId'>
): ResourceState {
  const record = Object.hasOwn(stateResources, logicalId) ? stateResources[logicalId] : undefined;
  return record?.physicalId === physicalId ? record : { ...fallback, physicalId };
}

/** The logical ids whose recorded physical id the bag names: a failed create's journal has no edges. */
function namedDependencies(
  properties: unknown,
  stateResources: Record<string, ResourceState>,
  self: string
): string[] {
  const leaves = new Set(stringLeaves(properties));
  return Object.entries(stateResources)
    .filter(
      ([id, record]) =>
        id !== self &&
        typeof record?.physicalId === 'string' &&
        record.physicalId !== '' &&
        [...leaves].some(
          (leaf) =>
            leaf === record.physicalId ||
            leaf.endsWith(`/${record.physicalId}`) ||
            leaf.endsWith(`:${record.physicalId}`)
        )
    )
    .map(([id]) => id);
}

/**
 * Every copy the journal says may be live goes in the registry before the replay acts: a
 * replacement's two copies, a created resource, a custom resource's forward id, a failed create.
 * While a record names one it holds nothing; only a confirmed delete removes it.
 */
export function seedMayBeLive(
  queue: Pick<MovedIdCleanupQueue, 'leftLiveReaders'>,
  stateResources: Record<string, ResourceState>,
  ops: { completed?: readonly CompletedOperation[]; failed?: readonly FailedOperation[] }
): void {
  const seeds: LeftLiveReader[] = [];
  const seed = (logicalId: string, record: ResourceState): void => {
    if (typeof record.physicalId !== 'string' || record.physicalId === '') return;
    seeds.push({ logicalId, record, seeded: true });
  };
  for (const op of ops.completed ?? []) {
    if (typeof op.physicalId !== 'string') continue;
    const sent = {
      resourceType: op.resourceType,
      properties: op.properties ?? {},
      dependencies: stateResources[op.logicalId]?.dependencies ?? [],
    };
    // An earlier pass's landed delete of the new copy: its fate is closed.
    const gone = op.reversal?.newCopyDeleted !== undefined;
    if (!gone && (op.changeType === 'CREATE' || isReplacementOp(op) || movedIdLeftForCleanup(op))) {
      seed(op.logicalId, copyRecord(stateResources, op.logicalId, op.physicalId, sent));
    }
    const prev = op.previousState;
    if (
      prev !== undefined &&
      isReplacementOp(op) &&
      (op.oldResourceRetained === true || op.oldResourceMaySurvive !== undefined)
    ) {
      seed(op.logicalId, prev);
    }
  }
  for (const op of ops.failed ?? []) {
    if (typeof op.physicalId !== 'string' || op.changeType === 'DELETE') continue;
    const prev = op.previousState;
    if (op.changeType === 'UPDATE' && prev?.physicalId === op.physicalId) continue;
    seed(op.logicalId, {
      physicalId: op.physicalId,
      resourceType: op.resourceType,
      properties: op.attemptedProperties ?? {},
      dependencies: namedDependencies(op.attemptedProperties, stateResources, op.logicalId),
    });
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
