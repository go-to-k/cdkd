import type { ResourceState, SupersededResourceRecord } from '../../types/state.js';
import { withRecreatedId, type ReplayMoves } from './plan/classify.js';
import { replayMovesOf, type RevisionMoves } from './revision-readers.js';
import type { CompletedOperation } from './types.js';

/**
 * The view and operations a completed-op replay classifies with. The pre-flight asks through
 * these too, so it never reads a verdict the run would not reach.
 */
export function replayRunView(
  revisionMoves: RevisionMoves,
  listedCopies: () => readonly SupersededResourceRecord[]
): ReplayMoves {
  return replayMovesOf(revisionMoves, () =>
    listedCopies()
      .map((entry) => entry?.state?.physicalId)
      .filter((id): id is string => typeof id === 'string')
  );
}

const JOURNALED = new WeakMap<CompletedOperation, CompletedOperation>();

export function replayRunOperations(
  journaled: readonly CompletedOperation[],
  stateResources: Record<string, ResourceState>,
  view: ReplayMoves
): CompletedOperation[] {
  return journaled.map((op) => {
    const moved = withRecreatedId(op, stateResources, view);
    if (moved !== op) JOURNALED.set(moved, op);
    return moved;
  });
}

/**
 * The op as it acts: a CREATE the run moved onto a re-created id at its start is decided again
 * from the journaled op, over the record and links of now (#9741).
 */
export function replayRunOperationAtUse(
  op: CompletedOperation,
  stateResources: Record<string, ResourceState>,
  view: ReplayMoves
): CompletedOperation {
  return withRecreatedId(JOURNALED.get(op) ?? op, stateResources, view);
}
