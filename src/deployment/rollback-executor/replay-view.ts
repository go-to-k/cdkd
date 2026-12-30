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
  listedCopies: () => readonly SupersededResourceRecord[],
  preview = false
): ReplayMoves {
  return replayMovesOf(
    revisionMoves,
    () =>
      listedCopies()
        .map((entry) => entry?.state?.physicalId)
        .filter((id): id is string => typeof id === 'string'),
    preview
  );
}

export function replayRunOperations(
  journaled: readonly CompletedOperation[],
  stateResources: Record<string, ResourceState>,
  view: ReplayMoves
): CompletedOperation[] {
  return journaled.map((op) => withRecreatedId(op, stateResources, view));
}
