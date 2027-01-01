import type { FailedOperation } from './types.js';
import {
  newerReaderHits,
  type NewerReaderArgs,
  type NewerReaderHit,
} from './newer-readers-preflight.js';
import { replaySteps } from './plan.js';
import { stringDependencies } from './replay-completed-settle.js';
import { replayRunOperations, replayRunView } from './replay-view.js';

export interface SegmentHolds {
  /** What a record that stays reads, in the order the refusal names them. */
  readonly hits: readonly NewerReaderHit[];
  /** The logical ids of this segment's ops its run leaves as they are. */
  readonly held: ReadonlySet<string>;
}

/**
 * The ops of a segment a record that stays still reads, and every op that must not run without
 * them: what a held op's own record reads, every op a replay-order edge puts after a held one
 * (taken before a cycle drops it), and, once a completed op is held, every failed op replayed
 * after the completed ops. `laterFailed` names those failed ops.
 */
export function segmentHolds(
  args: NewerReaderArgs & { readonly laterFailed: readonly string[] }
): SegmentHolds {
  const { hits, acting } = newerReaderHits(args);
  const held = new Set<string>();
  if (hits.length === 0) return { hits, held };
  const { stateResources } = args;
  const completedIds = new Set(args.operations.map((op) => op.logicalId));
  const opIds = new Set([...completedIds, ...args.failedOperations.map((op) => op.logicalId)]);
  const after = new Map<string, Set<string>>();
  const view = replayRunView(args.moves, () => []);
  // The failed pass restores a failed update's old record first: the run orders by what it reads too.
  const ordered = { ...stateResources };
  for (const op of args.failedOperations) {
    const record = ordered[op.logicalId];
    if (op.changeType !== 'UPDATE' || op.previousState === undefined || record === undefined)
      continue;
    const deps = [...stringDependencies(record.dependencies)];
    for (const dep of stringDependencies(op.previousState.dependencies))
      if (!deps.includes(dep)) deps.push(dep);
    ordered[op.logicalId] = { ...record, dependencies: deps };
  }
  replaySteps(
    replayRunOperations(args.operations, ordered, view),
    ordered,
    new Set(args.orphanLogicalIds),
    undefined,
    view,
    (first, then) => {
      const next = after.get(first) ?? new Set<string>();
      next.add(then);
      after.set(first, next);
    }
  );
  const todo: string[] = [];
  const hold = (id: string): void => {
    if (!opIds.has(id) || held.has(id)) return;
    held.add(id);
    todo.push(id);
  };
  const depsOf = (id: string): string[] =>
    Object.hasOwn(stateResources, id) ? stringDependencies(stateResources[id]?.dependencies) : [];
  for (const hit of hits) {
    // A record outside the segment is sent a call only through the ops it reads.
    if (opIds.has(hit.target)) hold(hit.target);
    else for (const dep of depsOf(hit.target)) hold(dep);
  }
  for (;;) {
    while (todo.length > 0) {
      const id = todo.pop()!;
      // A held op stays on its new copy: what it reads stays too.
      for (const dep of depsOf(id)) if (dep !== id && acting.has(dep)) hold(dep);
      for (const then of after.get(id) ?? []) hold(then);
    }
    if (![...held].some((id) => completedIds.has(id))) break;
    const before = held.size;
    for (const id of args.laterFailed) hold(id);
    if (held.size === before) break;
  }
  return { hits, held };
}

/**
 * Records the replay order's edges the run itself takes; `held()` is the held set closed over them:
 * every op an edge puts after a held one waits too. The same set when nothing is held.
 */
export function heldOrder(held: ReadonlySet<string> | undefined): {
  onEdge: (first: string, then: string) => void;
  held: () => ReadonlySet<string> | undefined;
} {
  const edges: [string, string][] = [];
  return {
    onEdge: (first, then) => {
      edges.push([first, then]);
    },
    held: () => {
      if (held === undefined || held.size === 0) return held;
      const out = new Set(held);
      for (let grew = true; grew;) {
        grew = false;
        for (const [first, then] of edges) {
          if (out.has(first) && !out.has(then)) {
            out.add(then);
            grew = true;
          }
        }
      }
      return out;
    },
  };
}

/** A held failed op's copy stays live unreplayed: it is seeded as the failed pass would seed it. */
export function heldFailedSeeds(
  failedOperations: readonly FailedOperation[] | undefined,
  held: ReadonlySet<string> | undefined
): { failed: FailedOperation[]; alongside: FailedOperation[] | undefined } {
  const failed = (failedOperations ?? []).filter((op) => held?.has(op.logicalId) === true);
  return { failed, alongside: failedOperations?.filter((op) => !failed.includes(op)) };
}
