import type { ResourceState } from '../../types/state.js';
import type { Logger } from '../../types/config.js';
import { type CompletedOperation, type FailedOperation, type RollbackPlanItem } from './types.js';
import { startedCredentialReaders } from './started-credential-readers.js';
import { deleteKeptKeyCommand } from '../stack-access-keys.js';
import {
  discardedNoEchoProducers,
  unrestorableCredentialProducers,
} from './unrestorable-credential.js';
import {
  effectiveProvisionedBy,
  reversedNewCopyRecord,
  rollbackRetainsNewResource,
} from './messages.js';
import { samePhysicalId } from '../replacement-name-holder/name-keys.js';
import {
  awaitsLiveCheck,
  classifyRollbackOp,
  isReplacementOp,
  recordNamesOldCopy,
  withRecreatedId,
  type ReplayMoves,
} from './plan/classify.js';
import { orderInlinePolicyReversals } from '../inline-policy-claims.js';
import { nearestMemberDependencies, recordedDependencies } from '../deploy-engine/dependencies.js';
import { orderReplaySteps, type ReplayStep } from './plan/replay-order.js';
import { computeImplicitDeleteEdges } from '../../analyzer/implicit-delete-deps.js';

export { orderReplaySteps, type ReplayStep } from './plan/replay-order.js';

export {
  resolveReplacementOldType,
  unroutableReplacementError,
  staleUpdateError,
  isTypeChangeOp,
  isReplacementOp,
  movedIdLeftForCleanup,
  sameIdRecreated,
  sameIdReversalUndecidable,
  deepEqual,
  classifyRollbackOp,
  withPreviousPolicies,
} from './plan/classify.js';
export {
  classifyFailedOp,
  isReplacementOrphan,
  isReplacedRecord,
  failedOpOwnRecord,
  keptAccessKeyRecord,
  markProvenDistinctFromRecord,
  isProvenDistinctRecord,
  recordUnderIdIsNotOwn,
  replacementNeverSwapped,
  recreatesDeletedOld,
  recreatedOwnRemoval,
  recreateAwaitsCompletedReversal,
  failedOpsAfterCompleted,
  heldFromSweep,
  demoteSupersededOrphans,
  isJournaledOrphan,
  planFailedOps,
  recheckMismatchedFailedCreate,
  recheckFailedPlan,
} from './plan/failed-ops.js';
export {
  markDeleteFirstBlocked,
  deleteFirstBlockers,
  keptAfterHandled,
  seedsDeleteFirstGuard,
  deleteFirstBlocker,
} from './plan/delete-first.js';

export function planRollback(
  journaled: CompletedOperation[],
  stateResources: Record<string, ResourceState>,
  orphanLogicalIds: Set<string> = new Set(),
  moves?: ReplayMoves,
  readers: { outputsPublished?: boolean } = {}
): RollbackPlanItem[] {
  const operations =
    moves === undefined
      ? journaled
      : journaled.map((op) => withRecreatedId(op, stateResources, moves));
  const atRunTime = new Set(
    operations.filter((_, i) => awaitsLiveCheck(journaled[i]!, stateResources, moves))
  );
  const listed = new Set<CompletedOperation>();
  const ordered: CompletedOperation[] = [];
  for (const step of replaySteps(operations, stateResources, orphanLogicalIds, undefined, moves)) {
    if (listed.has(step.op)) continue;
    listed.add(step.op);
    ordered.push(step.op);
  }
  const producers = discardedNoEchoProducers(operations, stateResources);
  // Read before any op rewrites a record, as the replay does.
  const refusedReaders = new Map<string, string[]>();
  for (const reader of operations) {
    if (orphanLogicalIds.has(reader.logicalId)) continue;
    for (const id of unrestorableCredentialProducers(reader, stateResources, producers)) {
      refusedReaders.set(id, [...(refusedReaders.get(id) ?? []), reader.logicalId]);
    }
  }
  return ordered.map((op) => {
    const action = classifyRollbackOp(op, stateResources, orphanLogicalIds, moves);
    const reverses = action === 'reverse-replacement' || action === 'reverse-replacement-readopt';
    const keepsNewKey =
      reverses && startedCredentialReaders(op, readers.outputsPublished === true).length > 0;
    return {
      ...(keepsNewKey && {
        keptNewKeyCommand: deleteKeptKeyCommand({
          physicalId: op.physicalId,
          properties: stateResources[op.logicalId]?.properties,
        }),
        ...(refusedReaders.has(op.logicalId) && {
          keyStaysForReaders: [...new Set(refusedReaders.get(op.logicalId))].sort(),
        }),
      }),
      op,
      action,
      // Only an act the read can still stop; a skip or refusal says nothing about it.
      ...(atRunTime.has(op) &&
        !action.startsWith('skip-') &&
        !action.startsWith('refuse-') && { checkedAtRunTime: true as const }),
      replacement: isReplacementOp(op),
      effectiveProvisionedBy: effectiveProvisionedBy(
        stateResources[op.logicalId],
        op.provisionedBy
      ),
      retainsNewResource:
        reverses &&
        stateResources[op.logicalId] !== undefined &&
        rollbackRetainsNewResource(reversedNewCopyRecord(op, stateResources[op.logicalId]!)),
    };
  });
}

export function replaySteps(
  operations: readonly CompletedOperation[],
  stateResources: Record<string, ResourceState>,
  orphanLogicalIds: Set<string> = new Set(),
  logger?: Pick<Logger, 'warn'>,
  /** The run's view, so an op with in-run evidence is ordered as the arm it takes (#9435). */
  moves?: ReplayMoves
): ReplayStep[] {
  const { createOps, otherOps } = partitionOps([...operations]);
  const base = [
    ...orderInlinePolicyReversals([...otherOps].reverse(), stateResources),
    ...sortRollbackCreates(createOps, stateResources),
  ];
  const releasing = new Set<string>();
  for (const op of otherOps) {
    const action = classifyRollbackOp(op, stateResources, orphanLogicalIds, moves);
    const current = Object.hasOwn(stateResources, op.logicalId)
      ? stateResources[op.logicalId]
      : undefined;
    if (
      (action === 'reverse-replacement' || action === 'reverse-replacement-readopt') &&
      op.oldDeletedBeforeCreate !== true &&
      typeof current?.physicalId === 'string' &&
      current.physicalId !== op.previousState?.physicalId
    ) {
      releasing.add(op.logicalId);
    }
  }
  return orderReplaySteps(
    base,
    stateResources,
    orphanLogicalIds,
    (op) =>
      renamedReverseReplacement(op, stateResources, orphanLogicalIds, new Set(), releasing, moves),
    logger,
    moves
  );
}

export function renamedReverseReplacement(
  op: CompletedOperation,
  stateResources: Record<string, ResourceState>,
  orphanLogicalIds: Set<string>,
  pendingNewIds: ReadonlySet<string> = new Set(),
  releasing: ReadonlySet<string> = new Set(),
  /** The run's view, as the ordering classifies with it (#9435). */
  moves?: ReplayMoves
): boolean {
  if (op.changeType !== 'UPDATE') return false;
  if (op.oldDeletedBeforeCreate === true) return false;
  const current = Object.hasOwn(stateResources, op.logicalId)
    ? stateResources[op.logicalId]
    : undefined;
  const oldId = op.previousState?.physicalId;
  if (typeof oldId !== 'string' || typeof current?.physicalId !== 'string') return false;
  if (recordNamesOldCopy(op, current)) return false;
  if (pendingNewIds.has(oldId)) return false;
  const oldType = op.previousState?.resourceType ?? op.resourceType;
  for (const [logicalId, other] of Object.entries(stateResources)) {
    if (logicalId === op.logicalId || typeof other?.physicalId !== 'string') continue;
    if (releasing.has(logicalId)) continue;
    if (op.oldResourceMaySurvive !== undefined && other.resourceType !== oldType) continue;
    if (
      other.physicalId === oldId ||
      (other.resourceType === oldType && samePhysicalId(oldType, other.physicalId, oldId))
    ) {
      return false;
    }
  }
  return classifyRollbackOp(op, stateResources, orphanLogicalIds, moves) === 'reverse-replacement';
}

export function revertReferences(
  op: CompletedOperation,
  stateResources: Record<string, ResourceState>
): ReadonlySet<string> {
  const current = Object.hasOwn(stateResources, op.logicalId)
    ? stateResources[op.logicalId]
    : undefined;
  const refs = new Set<string>();
  for (const record of [op.previousState, current]) {
    if (!Array.isArray(record?.dependencies)) continue;
    for (const id of record.dependencies) if (typeof id === 'string') refs.add(id);
  }
  return refs;
}

export function partitionOps(operations: CompletedOperation[]): {
  createOps: CompletedOperation[];
  otherOps: CompletedOperation[];
} {
  const createOps: CompletedOperation[] = [];
  const otherOps: CompletedOperation[] = [];
  for (const op of operations) {
    if (op.changeType === 'CREATE') createOps.push(op);
    else otherOps.push(op);
  }
  return { createOps, otherOps };
}

export function sortRollbackCreates(
  createOps: CompletedOperation[],
  stateResources: Record<string, ResourceState>,
  logger?: Logger
): CompletedOperation[] {
  const opMap = new Map<string, CompletedOperation>();
  const deleteIds = new Set<string>();
  for (const op of createOps) {
    opMap.set(op.logicalId, op);
    deleteIds.add(op.logicalId);
  }

  const dependedBy = new Map<string, Set<string>>();
  for (const id of deleteIds) {
    if (!dependedBy.has(id)) dependedBy.set(id, new Set());
  }

  const nearest = nearestMemberDependencies(deleteIds, recordedDependencies(stateResources), (d) =>
    deleteIds.has(d)
  );
  for (const [id, deps] of nearest) {
    for (const dep of deps) {
      if (!dependedBy.has(dep)) dependedBy.set(dep, new Set());
      dependedBy.get(dep)!.add(id);
    }
  }

  const scoped: Record<string, ResourceState> = {};
  for (const id of deleteIds) {
    if (Object.hasOwn(stateResources, id)) scoped[id] = stateResources[id]!;
  }
  for (const { before, after } of computeImplicitDeleteEdges(scoped, stateResources)) {
    dependedBy.get(after)?.add(before);
  }

  const sorted: CompletedOperation[] = [];
  let remaining = new Set(deleteIds);

  while (remaining.size > 0) {
    const level: string[] = [];
    for (const id of remaining) {
      const dependents = dependedBy.get(id);
      const hasPendingDependents = dependents
        ? [...dependents].some((d) => remaining.has(d))
        : false;
      if (!hasPendingDependents) level.push(id);
    }

    if (level.length === 0) {
      logger?.warn(
        `Circular dependency detected in rollback order, processing remaining ${remaining.size} resources`
      );
      for (const id of remaining) {
        const op = opMap.get(id);
        if (op) sorted.push(op);
      }
      break;
    }

    for (const id of level) {
      const op = opMap.get(id);
      if (op) sorted.push(op);
    }
    remaining = new Set([...remaining].filter((id) => !level.includes(id)));
  }

  logger?.debug(`Rollback CREATE deletion order: ${sorted.map((op) => op.logicalId).join(' → ')}`);
  return sorted;
}

export function orphanedReaderRefs(
  operations: readonly CompletedOperation[],
  stateResources: Record<string, ResourceState>,
  orphanLogicalIds: ReadonlySet<string>
): Map<string, ReadonlySet<string>> {
  const out = new Map<string, ReadonlySet<string>>();
  for (const op of operations) {
    if (!orphanLogicalIds.has(op.logicalId)) continue;
    const record = Object.hasOwn(stateResources, op.logicalId)
      ? stateResources[op.logicalId]
      : undefined;
    const deps = Array.isArray(record?.dependencies) ? record.dependencies : [];
    out.set(op.logicalId, new Set(deps.filter((id): id is string => typeof id === 'string')));
  }
  return out;
}

/** Whether `leaves` name what `op` made: by physical id, ARN, URL or host, or by its bare name. */
function namesResource(
  leaves: readonly string[],
  heldBefore: ReadonlySet<string>,
  op: CompletedOperation,
  stateResources: Record<string, ResourceState>
): boolean {
  const { physicalId } = op;
  if (typeof physicalId !== 'string' || physicalId === '') return false;
  if (leaves.some((leaf) => leaf.includes(physicalId))) return true;
  const record = Object.hasOwn(stateResources, op.logicalId)
    ? stateResources[op.logicalId]
    : undefined;
  if (record?.physicalId !== physicalId) return false;
  // A `VpcId` names another resource.
  const others = new Set(
    Object.entries(stateResources).flatMap(([id, r]) => (id === op.logicalId ? [] : [r.physicalId]))
  );
  return Object.entries(record.attributes ?? {}).some(([key, value]) => {
    if (typeof value !== 'string' || value === '') return false;
    if (/^arn:|:\/\/|\.amazonaws\./.test(value)) return leaves.some((l) => l.includes(value));
    // One the reader held before the deploy, its own name for example, names nothing created since.
    if (!leaves.includes(value) || heldBefore.has(value)) return false;
    return /Name$/.test(key) || (/Id$/.test(key) && !others.has(value));
  });
}

function stringLeaves(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (typeof value !== 'object' || value === null) return [];
  return Object.values(value).flatMap(stringLeaves);
}

export function orphanReaders(
  segments: ReadonlyArray<{
    readonly operations: readonly CompletedOperation[];
    readonly failedOperations?: readonly FailedOperation[];
  }>,
  stateResources: Record<string, ResourceState>,
  orphanLogicalIds: ReadonlySet<string>
): Map<string, ReadonlySet<string>> {
  const operations = segments.flatMap((s) => s.operations);
  const out = orphanedReaderRefs(operations, stateResources, orphanLogicalIds);
  // A failed update's record is the pre-deploy one: only its attempt names what the deploy created.
  for (const op of segments.flatMap((s) => s.failedOperations ?? [])) {
    if (op.changeType !== 'UPDATE' || !orphanLogicalIds.has(op.logicalId)) continue;
    const leaves = stringLeaves(op.attemptedProperties);
    const heldBefore = new Set(stringLeaves(op.previousState?.properties));
    const used = operations.filter(
      (done) =>
        (done.changeType === 'CREATE' || isReplacementOp(done)) &&
        namesResource(leaves, heldBefore, done, stateResources)
    );
    out.set(
      op.logicalId,
      new Set([...(out.get(op.logicalId) ?? []), ...used.map((done) => done.logicalId)])
    );
  }
  return out;
}
