import type { ResourceState, SupersededResourceRecord } from '../../types/state.js';
import { namesSameResource, supersededHolderOf } from '../superseded-resources.js';
import type { ReplayStep } from './plan/replay-order.js';
import type { ReplayMoves } from './plan/classify.js';
import { classifyRollbackOp } from './plan/classify.js';

const COPY_DELETING_ACTIONS: ReadonlySet<string> = new Set([
  'reverse-replacement',
  'reverse-replacement-readopt',
]);

/**
 * Each step that deletes a copy the failed deploy made (a created resource, a reversal's new copy),
 * with that copy's dependencies as the replay starts: a failed or held delete keeps the copy.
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

/** The ops among `left` whose copy records a dependency on `targetId`. */
export function pendingCopyReaders(
  targetId: string,
  left: ReadonlyMap<ReplayStep, readonly string[]>
): string[] {
  const ids = [...left]
    .filter(([step, deps]) => step.op.logicalId !== targetId && deps.includes(targetId))
    .map(([step]) => step.op.logicalId);
  return [...new Set(ids)].sort();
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
