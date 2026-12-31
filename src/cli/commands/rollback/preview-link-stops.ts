import type { RollbackPlanItem } from '../../../deployment/rollback-executor.js';
import type { ReplayMoves } from '../../../deployment/rollback-executor/plan/classify.js';
import { skipKeepsLinkedCopy } from '../../../deployment/rollback-executor/replay-single.js';
import type { ResourceState } from '../../../types/state.js';
import { safe } from './render.js';

/** The rows the run skips on a copy a re-create link names, keeping the step: it goes no further. */
export function linkStopItems(
  plan: readonly RollbackPlanItem[],
  view: Record<string, ResourceState>,
  moves: ReplayMoves
): RollbackPlanItem[] {
  return plan.filter((item) => skipKeepsLinkedCopy(item.action, item.op, view, moves));
}

export function linkStopLine(items: readonly RollbackPlanItem[], sure: boolean): string {
  const ids = items.map((item) => safe(item.op.logicalId)).join(', ');
  if (ids === '') {
    return sure
      ? "    STOPS here: a nested stack's revert above stops, so this segment fails and no older one is rolled back"
      : "    May stop here at run time: if a nested stack's revert above stops, this segment fails and no older one is rolled back";
  }
  return sure
    ? `    STOPS here: the run skips ${ids} on a copy only an earlier run re-created, keeps this segment journaled and rolls back no older one`
    : `    May stop here at run time: if the run skips ${ids} on a copy only an earlier run re-created, it keeps this segment journaled and rolls back no older one`;
}

/**
 * Where the run stops on such a skip, or on a child's (whose parent's segment then fails): shown by
 * the overlay alone, so main's walk is unchanged.
 */
export function linkStop(
  items: readonly RollbackPlanItem[],
  undecided: boolean,
  recording: boolean,
  emit: (line: string) => void,
  child = false
): 'sure' | 'may' | undefined {
  const stop = items.length > 0 ? (undecided ? 'may' : 'sure') : takeChildStop();
  if (stop === undefined || recording) return undefined;
  emit(linkStopLine(items, stop === 'sure'));
  if (child) noteChildStop(stop === 'sure');
  return stop;
}

/** A child that stopped: its parent's segment fails, so the parent goes no further either. */
let childStop: 'sure' | 'may' | undefined;

export function noteChildStop(sure: boolean): void {
  if (childStop !== 'sure') childStop = sure ? 'sure' : 'may';
}

export function takeChildStop(): 'sure' | 'may' | undefined {
  const stop = childStop;
  childStop = undefined;
  return stop;
}
