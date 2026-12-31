import type { RollbackPlanItem } from '../../../deployment/rollback-executor.js';
import { readsCrossRunIdentity } from '../../../deployment/rollback-executor/cross-run-identity-skip.js';
import {
  classifyRollbackOp,
  CROSS_RUN_READ_ACTS,
  type ReplayMoves,
} from '../../../deployment/rollback-executor/plan/classify.js';
import { readerRepointOp } from '../../../deployment/rollback-executor/reader-repoint-op.js';
import { skipKeepsLinkedCopy } from '../../../deployment/rollback-executor/replay-single.js';
import type { ResourceState } from '../../../types/state.js';
import type { PlannedHold, PlannedReader } from './preview-holds.js';
import { keeps } from './preview-repoints.js';
import { safe } from './render.js';
import { clearCrossRunVouches } from '../../../deployment/rollback-executor/recreated-copy-vouch.js';

type Stop = 'sure' | 'may';

export interface LinkStops {
  /** Rows the run skips on a copy a re-create link names, keeping the step: it goes no further. */
  sure: RollbackPlanItem[];
  /** Steps whose AWS identity read of the record's copy decides whether the run stops there. */
  may: RollbackPlanItem[];
}

/** A row the run keeps sends nothing, so it reads no identity either. */
export function linkStopItems(
  plan: readonly RollbackPlanItem[],
  view: Record<string, ResourceState>,
  moves: ReplayMoves,
  held: ReadonlyMap<RollbackPlanItem, PlannedHold>
): LinkStops {
  return {
    sure: plan.filter((item) => skipKeepsLinkedCopy(item.action, item.op, view, moves)),
    may: plan.filter(
      (item) =>
        !keeps(held.get(item)) &&
        CROSS_RUN_READ_ACTS.has(item.action) &&
        Object.hasOwn(view, item.op.logicalId) &&
        readsCrossRunIdentity(item.op.logicalId, view[item.op.logicalId]!.physicalId)
    ),
  };
}

/** The update a re-point sends a reader is classified, and may stop, as any op (replay-completed.ts). */
export function addReaderStops(
  stops: LinkStops,
  readers: readonly PlannedReader[],
  view: Record<string, ResourceState>,
  moves: ReplayMoves,
  orphanLogicalIds: Set<string>
): void {
  for (const { logicalId: id } of readers) {
    if (!Object.hasOwn(view, id) || stops.may.some((item) => item.op.logicalId === id)) continue;
    const op = readerRepointOp(id, { ...view[id]!, properties: moves.withMoves(view[id]!) });
    const action = classifyRollbackOp(op, view, orphanLogicalIds, moves);
    if (
      skipKeepsLinkedCopy(action, op, view, moves) ||
      (CROSS_RUN_READ_ACTS.has(action) && readsCrossRunIdentity(id, view[id]!.physicalId))
    ) {
      stops.may.push({ action, op } as RollbackPlanItem);
    }
  }
}

function linkStopLine(ids: string, sure: boolean): string {
  if (ids === '') {
    return sure
      ? "    STOPS here: a nested stack's revert above stops, so this segment fails and no older one is rolled back"
      : "    May stop here at run time: if a nested stack's revert above stops, this segment fails and no older one is rolled back";
  }
  return sure
    ? `    STOPS here: the run skips ${ids} on a copy only an earlier run re-created, keeps this segment journaled and rolls back no older one`
    : `    May stop here at run time: if the run skips ${ids} on a copy only an earlier run re-created, it keeps this segment journaled and rolls back no older one`;
}

const stronger = (a: Stop | undefined, b: Stop | undefined): Stop | undefined =>
  a === 'sure' || b === 'sure' ? 'sure' : (a ?? b);

/**
 * Where the run stops after this segment: on such a skip, or on a child's (whose parent's segment
 * then fails). Shown by the overlay alone, so main's walk is unchanged.
 */
export function linkStop(
  stackName: string,
  stops: LinkStops,
  undecided: boolean,
  recording: boolean,
  emit: (line: string) => void
): Stop | undefined {
  const child = takeChildStop(stackName);
  if (recording) return undefined;
  const ids = (items: readonly RollbackPlanItem[]) =>
    items.map((item) => safe(item.op.logicalId)).join(', ');
  const own: Stop | undefined =
    stops.sure.length > 0 ? (undecided ? 'may' : 'sure') : stops.may.length > 0 ? 'may' : undefined;
  if (stops.sure.length > 0) emit(linkStopLine(ids(stops.sure), own === 'sure'));
  if (stops.may.length > 0 && own !== 'sure') emit(linkStopLine(ids(stops.may), false));
  if (child !== undefined && stronger(own, child) !== own) emit(linkStopLine('', child === 'sure'));
  return stronger(own, child);
}

/** By nested stack, the stop its revert reaches: its parent's segment then fails. */
const CHILD_STOPS = new Map<string, Stop>();

export function noteChildStop(childStackName: string, stop: Stop | undefined): void {
  if (stop === undefined) return;
  CHILD_STOPS.set(childStackName, stronger(CHILD_STOPS.get(childStackName), stop)!);
}

/** The stops of `stackName`'s own nested stacks, taken; every stop when `stackName` is undefined. */
export function takeChildStop(stackName?: string): Stop | undefined {
  let stop: Stop | undefined;
  for (const [name, s] of [...CHILD_STOPS]) {
    const parent = name.slice(0, name.lastIndexOf('~'));
    if (stackName !== undefined && parent !== stackName) continue;
    CHILD_STOPS.delete(name);
    stop = stronger(stop, s);
  }
  return stop;
}

/** At each plan pass: no child's stop carries over, and the vouches start empty, as the run's do. */
export function resetStops(): void {
  takeChildStop();
  clearCrossRunVouches();
}
