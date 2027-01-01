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
  /** The ops that send AWS a call: what a held op reads among them is held too. */
  readonly acting?: ReadonlySet<string>;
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
  const seeds: string[] = [];
  for (const hit of hits) {
    // A record outside the segment is sent a call only through the ops it reads.
    if (opIds.has(hit.target)) seeds.push(hit.target);
    else seeds.push(...depsOfIn(stateResources)(hit.target));
  }
  const closed = closeHeld(seeds, {
    opIds,
    completedIds,
    laterFailed: args.laterFailed,
    depsOf: depsOfIn(stateResources),
    acting,
    after,
  });
  for (const id of closed) held.add(id);
  return { hits, held, acting };
}

const depsOfIn =
  (stateResources: NewerReaderArgs['stateResources']) =>
  (id: string): string[] =>
    Object.hasOwn(stateResources, id) ? stringDependencies(stateResources[id]?.dependencies) : [];

/**
 * The one fixpoint the preflight and the run share: a held op's acting reads, every op an order
 * edge puts after a held one, and, once a completed op is held, every later failed op.
 */
function closeHeld(
  seeds: Iterable<string>,
  c: {
    opIds: ReadonlySet<string>;
    completedIds: ReadonlySet<string>;
    laterFailed: readonly string[];
    depsOf: (id: string) => string[];
    acting: ReadonlySet<string>;
    after: ReadonlyMap<string, ReadonlySet<string>>;
  }
): Set<string> {
  const held = new Set<string>();
  const todo: string[] = [];
  const hold = (id: string): void => {
    if (!c.opIds.has(id) || held.has(id)) return;
    held.add(id);
    todo.push(id);
  };
  for (const id of seeds) hold(id);
  for (;;) {
    while (todo.length > 0) {
      const id = todo.pop()!;
      // A held op stays on its new copy: what it reads stays too.
      for (const dep of c.depsOf(id)) if (dep !== id && c.acting.has(dep)) hold(dep);
      for (const then of c.after.get(id) ?? []) hold(then);
    }
    if (![...held].some((id) => c.completedIds.has(id))) break;
    const before = held.size;
    for (const id of c.laterFailed) hold(id);
    if (held.size === before) break;
  }
  return held;
}

/**
 * Records the replay order's edges the run itself takes; `held()` closes the preflight's held set
 * over them and over the current records, as the preflight closes it. The same set when none.
 */
export function heldOrder(
  held: ReadonlySet<string> | undefined,
  acting: ReadonlySet<string> = new Set(),
  operations: readonly { logicalId: string }[] = [],
  stateResources: NewerReaderArgs['stateResources'] = {}
): {
  onEdge: (first: string, then: string) => void;
  held: () => ReadonlySet<string> | undefined;
} {
  const after = new Map<string, Set<string>>();
  return {
    onEdge: (first, then) => {
      const next = after.get(first) ?? new Set<string>();
      next.add(then);
      after.set(first, next);
    },
    held: () => {
      if (held === undefined || held.size === 0) return held;
      const completedIds = new Set(operations.map((op) => op.logicalId));
      const closed = closeHeld(held, {
        opIds: new Set([...completedIds, ...held]),
        completedIds,
        laterFailed: [],
        depsOf: depsOfIn(stateResources),
        acting,
        after,
      });
      return new Set([...held, ...closed]);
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
