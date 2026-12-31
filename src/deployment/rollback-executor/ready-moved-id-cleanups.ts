import type { ResourceState } from '../../types/state.js';
import { namesSameResource } from '../superseded-resources.js';
import { holdsAny, registryHolders, type GatedDeleteTarget } from './delete-gate.js';
import { depsOf, movedIdNeedles, movedIdReaders, readsMovedId } from './moved-id-readers.js';
import {
  aliasesOf,
  holdingEntries,
  runCleanupEntries,
  type CleanupScope,
  type MovedIdCleanup,
  type MovedIdCleanupQueue,
} from './replay-moved-id-cleanup.js';

/** A record the replay has yet to write, or to replay from: its current or its old version. */
export type UnreplayedRecord = {
  readonly logicalId: string;
  readonly record: unknown;
  /** The resource's record now, which a later step may leave live as it is. */
  readonly current?: boolean;
};

// Must match the target the send in replay-moved-id-cleanup.ts passes, or this check reads another.
function movedOffTarget(
  entry: MovedIdCleanup,
  stateResources: Record<string, ResourceState>
): GatedDeleteTarget {
  const { logicalId, sent } = entry;
  return {
    kind: 'moved-off',
    logicalId,
    physicalId: sent.physicalId,
    resourceType: sent.resourceType,
    properties: sent.properties,
    provisionedBy: sent.provisionedBy,
    dependencies: sent.dependencies,
    record: sent,
    ...(Object.hasOwn(stateResources, logicalId) && { restored: stateResources[logicalId] }),
  };
}

// Ahead of the end only what the end would send now, past the gate too, and what no record still
// to be replayed holds or reads.
function sendableNow(
  entry: MovedIdCleanup,
  queue: MovedIdCleanupQueue,
  scope: CleanupScope,
  unreplayed: readonly UnreplayedRecord[]
): boolean {
  const { logicalId, sent } = entry;
  const { stateResources, ctx } = scope;
  const holds = (record: unknown): boolean =>
    typeof record === 'object' &&
    record !== null &&
    (record as Partial<ResourceState>).physicalId === sent.physicalId;
  if (
    queue.pending.some(
      (other) =>
        other !== entry &&
        ((Array.isArray(other.sent.dependencies) && other.sent.dependencies.includes(logicalId)) ||
          namesSameResource(other.sent, sent))
    )
  ) {
    return false;
  }
  if (Object.values(stateResources).some(holds)) return false;
  const listed = queue.listedCopies?.() ?? ctx.supersededResources ?? [];
  const readers = movedIdReaders(
    logicalId,
    sent,
    stateResources,
    listed,
    holdingEntries(queue),
    aliasesOf(queue, { ...sent, logicalId }),
    queue.listedSince
  );
  if (readers.length > 0) return false;
  if (holdsAny(registryHolders(movedOffTarget(entry, stateResources), queue))) return false;
  const needles = movedIdNeedles(logicalId, sent, stateResources);
  // A current record still to replay may be left live reading the id however it spells it (a
  // Retain-kept create deriving from it): its dependency alone holds it, as the registry's note would.
  return !unreplayed.some(
    ({ logicalId: id, record, current }) =>
      holds(record) ||
      (id !== logicalId &&
        ((current === true && depsOf(record as ResourceState | undefined).includes(logicalId)) ||
          readsMovedId(record, logicalId, needles, false)))
  );
}

/**
 * Sends each queued delete that is sendable now, one at a time, so a later step's reader check
 * no longer counts a moved-off copy this replay deleted.
 */
export async function runReadyMovedIdCleanups(
  queue: MovedIdCleanupQueue,
  scope: CleanupScope & {
    isInterrupted: () => boolean;
    unreplayed: readonly UnreplayedRecord[];
  }
): Promise<void> {
  for (;;) {
    if (queue.pending.length === 0 || scope.isInterrupted()) return;
    const entry = queue.pending.find((e) => sendableNow(e, queue, scope, scope.unreplayed));
    if (entry === undefined) return;
    await runCleanupEntries([entry], queue, { ...scope, interrupted: false });
  }
}

/** An op whose record the replay has yet to write or replay from. */
export interface UnreplayedOp {
  readonly logicalId: string;
  readonly previousState?: unknown;
}

/**
 * The early cleanup run before each step: a moved-off copy goes once nothing left to replay reads
 * it, ahead of the copies it reads. None while the queue is empty or the last step save failed.
 */
export function readyMovedIdCleanups(
  queue: MovedIdCleanupQueue,
  scope: CleanupScope & {
    stepSaved: (() => boolean) | undefined;
    isInterrupted: () => boolean;
    steps: readonly UnreplayedOp[];
    alsoUnreplayed: () => readonly UnreplayedOp[];
  }
): { beforeStep: () => Promise<void>; stepDone: (op: UnreplayedOp) => void } {
  const left = new Map<UnreplayedOp, number>();
  for (const op of scope.steps) left.set(op, (left.get(op) ?? 0) + 1);
  const { stateResources } = scope;
  return {
    beforeStep: async () => {
      if (queue.pending.length === 0 || scope.stepSaved?.() === false) return;
      const ops = [
        ...[...left].filter(([, n]) => n > 0).map(([op]) => op),
        ...scope.alsoUnreplayed(),
      ];
      const unreplayed = ops.flatMap((op) => [
        {
          logicalId: op.logicalId,
          record: Object.hasOwn(stateResources, op.logicalId)
            ? stateResources[op.logicalId]
            : undefined,
          current: true,
        },
        { logicalId: op.logicalId, record: op.previousState },
      ]);
      await runReadyMovedIdCleanups(queue, { ...scope, unreplayed });
    },
    stepDone: (op) => left.set(op, (left.get(op) ?? 1) - 1),
  };
}
