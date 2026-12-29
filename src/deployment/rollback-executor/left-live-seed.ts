import type { ResourceState } from '../../types/state.js';
import {
  noteLeftLive,
  sameCopyIdentity,
  type LeftLiveReader,
  type MovedIdCleanupQueue,
} from './replay-moved-id-cleanup.js';
import { isReplacementOp, movedIdLeftForCleanup } from './plan/classify.js';
import { isIdentifierLike } from './delete-gate.js';
import type { CompletedOperation, FailedOperation } from './types.js';

function stringLeaves(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (typeof value !== 'object' || value === null) return [];
  return Object.values(value).flatMap(stringLeaves);
}

/**
 * The logical ids a bag may read: any record whose physical id, or a recorded attribute value (an
 * ARN, a URL), appears in one of its strings. A journaled bag carries no edges of its own.
 */
function namedDependencies(
  properties: unknown,
  stateResources: Record<string, ResourceState>,
  self: string
): string[] {
  const leaves = stringLeaves(properties);
  if (leaves.length === 0) return [];
  return Object.entries(stateResources)
    .filter(([id, record]) => {
      if (id === self || typeof record !== 'object' || record === null) return false;
      const names = [
        ...(typeof record.physicalId === 'string' && record.physicalId !== ''
          ? [record.physicalId]
          : []),
        ...Object.values(record.attributes ?? {}).filter(isIdentifierLike),
      ];
      return leaves.some((leaf) => names.some((name) => leaf === name || leaf.includes(name)));
    })
    .map(([id]) => id);
}

const union = (...lists: ReadonlyArray<readonly unknown[] | undefined>): string[] => [
  ...new Set(lists.flatMap((l) => (l ?? []).filter((v): v is string => typeof v === 'string'))),
];

/**
 * Every copy the journal says may be live goes in the registry before the replay acts: a
 * replacement's two copies, a created resource, a custom resource's forward id, a failed create.
 * Its reads are the widest any record of it shows. While a record names one it holds nothing; only
 * a confirmed delete removes it.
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
  const named = (
    logicalId: string,
    physicalId: string,
    resourceType: string
  ): ResourceState | undefined => {
    const record = Object.hasOwn(stateResources, logicalId) ? stateResources[logicalId] : undefined;
    return record !== undefined &&
      sameCopyIdentity({ logicalId, record }, { logicalId, physicalId, resourceType })
      ? record
      : undefined;
  };
  for (const op of ops.completed ?? []) {
    if (typeof op.physicalId !== 'string') continue;
    const prev = op.previousState;
    const current = named(op.logicalId, op.physicalId, op.resourceType);
    // An earlier pass's landed delete of the new copy: its fate is closed.
    const gone = op.reversal?.newCopyDeleted !== undefined;
    // A created resource another copy's record replaced went with a later segment's step; one with
    // no record at all (its save never landed) may still be live.
    const createdOpen =
      op.changeType !== 'CREATE' ||
      current !== undefined ||
      !Object.hasOwn(stateResources, op.logicalId);
    if (
      !gone &&
      createdOpen &&
      (op.changeType === 'CREATE' || isReplacementOp(op) || movedIdLeftForCleanup(op))
    ) {
      const properties = current?.properties ?? op.properties ?? {};
      seed(op.logicalId, {
        ...(current ?? {}),
        physicalId: op.physicalId,
        resourceType: current?.resourceType ?? op.resourceType,
        properties,
        dependencies: union(
          current?.dependencies,
          prev?.dependencies,
          namedDependencies(op.properties, stateResources, op.logicalId),
          namedDependencies(properties, stateResources, op.logicalId)
        ),
      });
    }
    if (
      prev !== undefined &&
      isReplacementOp(op) &&
      (op.oldResourceRetained === true || op.oldResourceMaySurvive !== undefined)
    ) {
      seed(op.logicalId, {
        ...prev,
        dependencies: union(
          prev.dependencies,
          namedDependencies(prev.properties, stateResources, op.logicalId)
        ),
      });
    }
  }
  for (const op of ops.failed ?? []) {
    if (typeof op.physicalId !== 'string' || op.changeType === 'DELETE') continue;
    const prev = op.previousState;
    if (op.changeType === 'UPDATE' && prev?.physicalId === op.physicalId) continue;
    const current = named(op.logicalId, op.physicalId, op.resourceType);
    seed(op.logicalId, {
      physicalId: op.physicalId,
      resourceType: op.resourceType,
      properties: op.attemptedProperties ?? {},
      dependencies: union(
        current?.dependencies,
        prev?.dependencies,
        namedDependencies(op.attemptedProperties, stateResources, op.logicalId)
      ),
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
