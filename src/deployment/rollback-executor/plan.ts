import type { ResourceState } from '../../types/state.js';
import type { Logger } from '../../types/config.js';
import { type CompletedOperation, type RollbackPlanItem } from './types.js';
import { effectiveProvisionedBy, rollbackRetainsNewResource } from './messages.js';
import { samePhysicalId } from '../replacement-name-holder/name-keys.js';
import {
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
  markProvenDistinctFromRecord,
  isProvenDistinctRecord,
  recordUnderIdIsNotOwn,
  replacementNeverSwapped,
  recreatesDeletedOld,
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
  seedsDeleteFirstGuard,
  deleteFirstBlocker,
} from './plan/delete-first.js';

/**
 * Build the full ordered plan for a list of ops (one segment), in the order
 * the replay runs them ({@link replaySteps}, go-to-k/cdkd#7556). A reversal
 * the replay splits into a re-create and a later delete of its new copy is
 * listed once, at its re-create.
 */
export function planRollback(
  journaled: CompletedOperation[],
  stateResources: Record<string, ResourceState>,
  orphanLogicalIds: Set<string> = new Set(),
  /** The ids an earlier run moved (`restoredMoves`), read as the replay reads them. */
  moves?: ReplayMoves
): RollbackPlanItem[] {
  const operations =
    moves === undefined
      ? journaled
      : journaled.map((op) => withRecreatedId(op, stateResources, moves));
  const listed = new Set<CompletedOperation>();
  const ordered: CompletedOperation[] = [];
  for (const step of replaySteps(operations, stateResources, orphanLogicalIds)) {
    if (listed.has(step.op)) continue;
    listed.add(step.op);
    ordered.push(step.op);
  }
  return ordered.map((op) => {
    const action = classifyRollbackOp(op, stateResources, orphanLogicalIds, moves);
    return {
      op,
      action,
      replacement: isReplacementOp(op),
      effectiveProvisionedBy: effectiveProvisionedBy(
        stateResources[op.logicalId],
        op.provisionedBy
      ),
      // Scoped to the two arms that would otherwise DELETE the new copy
      // (issue #2598) — the same record carries `updateReplacePolicy` for
      // ops this question does not apply to, and an unscoped read would
      // annotate a `revert` or a `skip-*` row with a retention that decides
      // nothing there.
      retainsNewResource:
        (action === 'reverse-replacement' || action === 'reverse-replacement-readopt') &&
        rollbackRetainsNewResource(stateResources[op.logicalId]),
    };
  });
}

/**
 * go-to-k/cdkd#7556: the steps the completed-op replay runs, in order
 * ({@link orderReplaySteps}). The base order they keep wherever no
 * dependency moves them: UPDATE / DELETE ops in reverse completion order
 * with a standalone inline policy reversed after an IAM writer sharing its
 * name (#4821), then the CREATE deletes dependents-first.
 */
export function replaySteps(
  operations: readonly CompletedOperation[],
  stateResources: Record<string, ResourceState>,
  orphanLogicalIds: Set<string> = new Set(),
  logger?: Pick<Logger, 'warn'>
): ReplayStep[] {
  const { createOps, otherOps } = partitionOps([...operations]);
  const base = [
    ...orderInlinePolicyReversals([...otherOps].reverse(), stateResources),
    ...sortRollbackCreates(createOps, stateResources),
  ];
  // The reversals that delete the copy their record holds (a chain of renames
  // hands a name down: the next one re-creates it once that delete ran).
  const releasing = new Set<string>();
  for (const op of otherOps) {
    const action = classifyRollbackOp(op, stateResources, orphanLogicalIds);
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
    (op) => renamedReverseReplacement(op, stateResources, orphanLogicalIds, new Set(), releasing),
    logger
  );
}

/**
 * go-to-k/cdkd#5064: a reverse-replacement whose old resource comes back under
 * a DIFFERENT physical id than the new one holds (a generated name at the next
 * generation, or any other renamed replacement), re-created first and its new
 * copy deleted afterwards. The replay may run the two apart
 * ({@link orderReplaySteps}): the re-create ahead of the ops that revert to the
 * old id, the delete after the ops naming the new copy have moved off it. A
 * same-id re-create (go-to-k/cdkd#5096) and a delete-first reversal run as one
 * step. One whose old resource may survive (go-to-k/cdkd#8632) is split too:
 * its first step re-creates the old copy only when AWS reports it gone, and
 * otherwise leaves the whole reversal, a re-adopt, to its delete step.
 */
export function renamedReverseReplacement(
  op: CompletedOperation,
  stateResources: Record<string, ResourceState>,
  orphanLogicalIds: Set<string>,
  /** The new copies of reversals run ahead whose deferred delete is pending: holders too. */
  pendingNewIds: ReadonlySet<string> = new Set(),
  /**
   * go-to-k/cdkd#7556: records whose reversal deletes the copy they hold: no
   * holder for the plan, which deletes that copy before this re-create
   * (`orderReplaySteps`); the replay re-asks without them before running it.
   */
  releasing: ReadonlySet<string> = new Set()
): boolean {
  if (op.changeType !== 'UPDATE') return false;
  if (op.oldDeletedBeforeCreate === true) return false;
  const current = Object.hasOwn(stateResources, op.logicalId)
    ? stateResources[op.logicalId]
    : undefined;
  const oldId = op.previousState?.physicalId;
  if (typeof oldId !== 'string' || typeof current?.physicalId !== 'string') return false;
  // go-to-k/cdkd#8674: an equal id under another type, or naming another
  // resource (#3892), returns the old resource as another one, as a rename does.
  if (recordNamesOldCopy(op, current)) return false;
  if (pendingNewIds.has(oldId)) return false;
  // Another record holds the old id (a name handed down a chain of renames,
  // whose holder reverts later): re-created early, it would collide with, or
  // a name-idempotent create would return, that live resource.
  const oldType = op.previousState?.resourceType ?? op.resourceType;
  for (const [logicalId, other] of Object.entries(stateResources)) {
    if (logicalId === op.logicalId || typeof other?.physicalId !== 'string') continue;
    if (releasing.has(logicalId)) continue;
    // go-to-k/cdkd#8632: an old copy that may survive held its id until after
    // the deploy, so only a record of its own type can name that resource; a
    // same-named resource of another type (an instance profile named after its
    // role) holds nothing it collides with.
    if (op.oldResourceMaySurvive !== undefined && other.resourceType !== oldType) continue;
    if (
      other.physicalId === oldId ||
      (other.resourceType === oldType && samePhysicalId(oldType, other.physicalId, oldId))
    ) {
      return false;
    }
  }
  return classifyRollbackOp(op, stateResources, orphanLogicalIds) === 'reverse-replacement';
}

/**
 * go-to-k/cdkd#5064: the logical ids a step-1 op's revert may name: what its
 * old record and its current one list as dependencies. A record listing none
 * names none: the op keeps its slot, as before, rather than pull every
 * renamed reversal ahead of an order another rule chose (#4821).
 */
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

/**
 * Sort CREATE rollback operations so that resources depending on others are
 * deleted first (reverse dependency order), using state dependencies and the
 * per-resource implicit delete edges (go-to-k/cdkd#8608).
 */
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

  // id depends on dep → dep must be deleted AFTER id. A record that is not
  // being deleted is walked through to the created ones behind it (#6244).
  const nearest = nearestMemberDependencies(deleteIds, recordedDependencies(stateResources), (d) =>
    deleteIds.has(d)
  );
  for (const [id, deps] of nearest) {
    for (const dep of deps) {
      if (!dependedBy.has(dep)) dependedBy.set(dep, new Set());
      dependedBy.get(dep)!.add(id);
    }
  }

  // The per-resource delete edges every other delete graph reads (a composite
  // alarm before the alarms its rule names, a band alarm before its anomaly
  // detector, #8608, ...): AWS's constraints hold for a rollback's deletes
  // too. Cycle-safe against the recorded dependencies.
  const scoped: Record<string, ResourceState> = {};
  for (const id of deleteIds) {
    if (Object.hasOwn(stateResources, id)) scoped[id] = stateResources[id]!;
  }
  for (const { before, after } of computeImplicitDeleteEdges(scoped, stateResources)) {
    // `before` is deleted first: it is one of `after`'s dependents.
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

/**
 * go-to-k/cdkd#8469: each op `--orphan` leaves in place (`classifyRollbackOp`
 * answers `orphan-flag` for every op its set names), with the logical ids its
 * CURRENT record lists as dependencies: what the resource left in AWS uses.
 * Its old record is not read: the orphan never writes it back.
 */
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

/** {@link orphanedReaderRefs} over every segment's completed ops (go-to-k/cdkd#8469). */
export function orphanReaders(
  segments: ReadonlyArray<{ readonly operations: readonly CompletedOperation[] }>,
  stateResources: Record<string, ResourceState>,
  orphanLogicalIds: ReadonlySet<string>
): Map<string, ReadonlySet<string>> {
  return orphanedReaderRefs(
    segments.flatMap((s) => s.operations),
    stateResources,
    orphanLogicalIds
  );
}
