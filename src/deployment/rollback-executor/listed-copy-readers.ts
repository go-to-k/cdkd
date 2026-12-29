import type { ResourceState, SupersededResourceRecord } from '../../types/state.js';
import { namesSameResource, supersededHolderOf } from '../superseded-resources.js';
import type { ReplayStep } from './plan/replay-order.js';
import type { ReplayMoves } from './plan/classify.js';
import { classifyRollbackOp, isReplacementOp } from './plan/classify.js';
import type { CompletedOperation } from './types.js';
import { reversedNewCopyRecord, rollbackRetainsNewResource } from './messages.js';
import type { ReversedNewCopy } from './reversal-stamp.js';

const COPY_DELETING_ACTIONS: ReadonlySet<string> = new Set([
  'reverse-replacement',
  'reverse-replacement-readopt',
]);

/**
 * Each replacement's new copy that state names as the replay starts and the replay's reversal
 * deletes, by logical id.
 */
export function replacementNewCopies(
  operations: readonly CompletedOperation[],
  stateResources: Record<string, ResourceState>,
  orphanLogicalIds: Set<string>,
  moves?: ReplayMoves
): Map<string, ResourceState> {
  const out = new Map<string, ResourceState>();
  for (const op of operations) {
    if (!isReplacementOp(op) || orphanLogicalIds.has(op.logicalId)) continue;
    const current = Object.hasOwn(stateResources, op.logicalId)
      ? stateResources[op.logicalId]
      : undefined;
    if (current === undefined) continue;
    const action = classifyRollbackOp(op, stateResources, orphanLogicalIds, moves);
    if (action === 'skip-already-done') {
      // An earlier run's reversal: state names the old copy, only the op names the new one.
      const copy = stampedDeletedNewCopy(op);
      if (copy !== undefined) out.set(op.logicalId, copy);
      continue;
    }
    if (reversalNewCopyFate(op, current, action) !== 'deleted') continue;
    out.set(op.logicalId, { ...current });
  }
  return out;
}

/** What a reversal does with the new copy `current` names; undefined when `action` reverses nothing. */
export function reversalNewCopyFate(
  op: CompletedOperation,
  current: ResourceState,
  action: string
): ReversedNewCopy | undefined {
  if (!COPY_DELETING_ACTIONS.has(action)) return undefined;
  return rollbackRetainsNewResource(reversedNewCopyRecord(op, current)) ? 'retained' : 'deleted';
}

function stampedDeletedNewCopy(op: CompletedOperation): ResourceState | undefined {
  if (op.reversal?.newCopy !== 'deleted' || op.reversal.newCopyId === undefined) return undefined;
  return {
    physicalId: op.reversal.newCopyId,
    resourceType: op.resourceType,
    properties: op.properties ?? {},
    ...(op.provisionedBy !== undefined && { provisionedBy: op.provisionedBy }),
  };
}

/**
 * Each copy the failed deploy made that stays listed while it reads a replacement's new copy no
 * record or entry names any more (the replay deleted it), as `[reader, target]` logical ids.
 */
export function listedReadersOfDeletedCopies(
  operations: readonly CompletedOperation[],
  newCopies: ReadonlyMap<string, ResourceState>,
  listed: readonly SupersededResourceRecord[],
  stateResources: Record<string, ResourceState>
): Array<[string, string]> {
  const named = [...Object.values(stateResources), ...listed.map((row) => row.state)];
  const gone = new Set(
    [...newCopies]
      .filter(([, copy]) => !named.some((record) => namesSameResource(copy, record)))
      .map(([logicalId]) => logicalId)
  );
  if (gone.size === 0) return [];
  const position = (logicalId: string, physicalId?: string): number =>
    operations.findIndex(
      (op) =>
        op.logicalId === logicalId && (physicalId === undefined || op.physicalId === physicalId)
    );
  const out = new Map<string, [string, string]>();
  for (const row of listed) {
    if (row.heldForCredentialReaders !== undefined) continue;
    if (supersededHolderOf(row, stateResources) !== undefined) continue;
    const at = position(row.logicalId, row.state.physicalId);
    if (at < 0 || !Array.isArray(row.state.dependencies)) continue;
    for (const dep of row.state.dependencies) {
      if (typeof dep !== 'string' || dep === row.logicalId || !gone.has(dep)) continue;
      // A copy made before the target's replacement read its old copy.
      if (position(dep) > at) continue;
      out.set(JSON.stringify([row.logicalId, dep]), [row.logicalId, dep]);
    }
  }
  return [...out.values()].sort((a, b) => a.join().localeCompare(b.join()));
}

/**
 * Each step that deletes a copy the failed deploy made (a created resource, a reversal's new copy),
 * with that copy's dependencies as the replay starts: a failed delete keeps the copy.
 */
export function copyDeletingSteps(
  steps: readonly ReplayStep[],
  stateResources: Record<string, ResourceState>,
  orphanLogicalIds: Set<string>,
  moves?: ReplayMoves
): Map<ReplayStep, readonly string[]> {
  const out = new Map<ReplayStep, readonly string[]>();
  for (const step of steps) {
    const { op } = step;
    if (step.part === 'recreate' || orphanLogicalIds.has(op.logicalId)) continue;
    const current = Object.hasOwn(stateResources, op.logicalId)
      ? stateResources[op.logicalId]
      : undefined;
    if (current === undefined || !Array.isArray(current.dependencies)) continue;
    const deletes =
      op.changeType === 'CREATE'
        ? typeof op.physicalId === 'string' && current.physicalId === op.physicalId
        : op.changeType === 'UPDATE' &&
          COPY_DELETING_ACTIONS.has(
            classifyRollbackOp(op, stateResources, orphanLogicalIds, moves)
          );
    if (!deletes) continue;
    out.set(
      step,
      current.dependencies.filter((id): id is string => typeof id === 'string')
    );
  }
  return out;
}

/**
 * The logical ids whose copy listed in `supersededResources` records a dependency on `targetId`
 * and stays listed for the next deploy to delete, which may need the target. Skipped: a copy a
 * record holds, an old copy this replay takes back (`restored`), and a kept credential row, which
 * no deploy deletes and `heldKeysOf` covers.
 */
export function listedCopyReaders(
  targetId: string,
  listed: readonly SupersededResourceRecord[],
  stateResources: Record<string, ResourceState>,
  restored: ReadonlyMap<string, ResourceState>
): string[] {
  const readers = listed.filter((row) => {
    if (row.logicalId === targetId || row.heldForCredentialReaders !== undefined) return false;
    if (!Array.isArray(row.state.dependencies) || !row.state.dependencies.includes(targetId)) {
      return false;
    }
    const old = restored.get(row.logicalId);
    if (old !== undefined && namesSameResource(old, row.state)) return false;
    return supersededHolderOf(row, stateResources) === undefined;
  });
  return [...new Set(readers.map((row) => row.logicalId))].sort();
}
