import type { CompletedOperation, FailedOperation, RollbackExecutorContext } from './types.js';
import type { ReplayMoves } from './plan/classify.js';
import { safeMsg } from '../../utils/display-safe.js';
import { sharedNameNeighbours, type ShareHow } from './shared-name-neighbours.js';
import {
  newerReaderHits,
  type NewerReaderArgs,
  type NewerReaderHit,
} from './newer-readers-preflight.js';
import { replaySteps } from './plan.js';
import { stringDependencies } from './replay-completed-settle.js';
import { replayRunOperations, replayRunView } from './replay-view.js';

/** Why a held op is held, beside the hits: what `from` is to it. */
export interface HeldWhy {
  readonly kind: ShareHow | 'reads' | 'after' | 'failed';
  readonly from: string;
}

export interface SegmentHolds {
  /** What a record that stays reads, in the order the refusal names them. */
  readonly hits: readonly NewerReaderHit[];
  /** The logical ids of this segment's ops its run leaves as they are. */
  readonly held: ReadonlySet<string>;
  /** The ops that send AWS a call: what a held op reads among them is held too. */
  readonly acting?: ReadonlySet<string>;
  /** The failed ops replayed after the completed ops, which a held completed op holds too. */
  readonly laterFailed?: readonly string[];
  /** Completed ops refusing their replacement's routing or taking `--orphan`: held by no read. */
  readonly inert?: ReadonlySet<string>;
  /** The ops whose records may name an AWS-side object another op's record names (`sharedNameNeighbours`). */
  readonly sharesName?: ReadonlyMap<string, ReadonlyMap<string, ShareHow>>;
  /** For each held op the closure added, the first rule that held it. */
  readonly why?: ReadonlyMap<string, HeldWhy>;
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
  const { hits, acting, inert: completedInert } = newerReaderHits(args);
  // A failed op of the same id still sends its own call.
  const failedIds = new Set(args.failedOperations.map((op) => op.logicalId));
  const inert = new Set([...completedInert].filter((id) => !failedIds.has(id)));
  const held = new Set<string>();
  if (hits.length === 0) return { hits, held };
  const { stateResources } = args;
  const completedIds = new Set(args.operations.map((op) => op.logicalId));
  const opIds = new Set([...completedIds, ...args.failedOperations.map((op) => op.logicalId)]);
  const after = new Map<string, Set<string>>();
  const view = replayRunView(args.moves, () => []);
  const sharesName = sharedNameNeighbours(
    [...args.operations, ...args.failedOperations],
    stateResources
  );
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
  const seeds: Array<[string, HeldWhy | undefined]> = [];
  for (const hit of hits) {
    // A record outside the segment is sent a call only through the ops it reads.
    if (opIds.has(hit.target)) seeds.push([hit.target, undefined]);
    else
      for (const dep of depsOfIn(stateResources)(hit.target))
        seeds.push([dep, { kind: 'reads', from: hit.target }]);
  }
  const closed = closeHeld(seeds, {
    opIds,
    completedIds,
    laterFailed: args.laterFailed,
    depsOf: depsOfIn(stateResources),
    recorded: (id) => Object.hasOwn(stateResources, id),
    inert,
    acting,
    after,
    sharesName,
  });
  for (const id of closed.held) held.add(id);
  return {
    hits,
    held,
    acting,
    inert,
    laterFailed: args.laterFailed,
    sharesName,
    why: closed.why,
  };
}

const depsOfIn =
  (stateResources: NewerReaderArgs['stateResources']) =>
  (id: string): string[] =>
    Object.hasOwn(stateResources, id) ? stringDependencies(stateResources[id]?.dependencies) : [];

/**
 * The one fixpoint the preflight and the run share: a held op's acting reads, every op an order
 * edge puts after a held one, every op naming an object it names, and, once a completed
 * op is held, every later failed op.
 */
function closeHeld(
  seeds: Iterable<readonly [string, HeldWhy | undefined]>,
  c: {
    opIds: ReadonlySet<string>;
    completedIds: ReadonlySet<string>;
    laterFailed: readonly string[];
    depsOf: (id: string) => string[];
    recorded: (id: string) => boolean;
    inert: ReadonlySet<string>;
    acting: ReadonlySet<string>;
    after: ReadonlyMap<string, ReadonlySet<string>>;
    sharesName?: ReadonlyMap<string, ReadonlyMap<string, ShareHow>> | undefined;
  }
): { held: Set<string>; why: Map<string, HeldWhy> } {
  const held = new Set<string>();
  const why = new Map<string, HeldWhy>();
  const todo: string[] = [];
  const hold = (id: string, reason?: HeldWhy): void => {
    if (!c.opIds.has(id) || held.has(id)) return;
    held.add(id);
    if (reason !== undefined) why.set(id, reason);
    todo.push(id);
  };
  for (const [id, reason] of seeds) hold(id, reason);
  for (;;) {
    while (todo.length > 0) {
      const id = todo.pop()!;
      // A held op stays on its new copy: what it reads stays too. Every completed op with a record
      // counts, as a step before its own may change the verdict it has now.
      for (const dep of c.depsOf(id)) {
        if (
          dep !== id &&
          (c.acting.has(dep) || (c.completedIds.has(dep) && c.recorded(dep) && !c.inert.has(dep)))
        )
          hold(dep, { kind: 'reads', from: id });
      }
      for (const then of c.after.get(id) ?? []) hold(then, { kind: 'after', from: id });
      // What it names stays as its record holds it: no other op that sends a call may write it.
      for (const [other, how] of c.sharesName?.get(id) ?? [])
        if (!c.inert.has(other)) hold(other, { kind: how, from: id });
    }
    if (![...held].some((id) => c.completedIds.has(id))) break;
    const before = held.size;
    for (const id of c.laterFailed) hold(id, { kind: 'failed', from: '' });
    if (held.size === before) break;
  }
  return { held, why };
}

const CLOSED_WHY = new WeakMap<ReadonlySet<string>, ReadonlyMap<string, HeldWhy>>();

/** Why the run's own closure held each op of a set `heldOrder` returned; none for any other set. */
export function closedHeldWhy(set: ReadonlySet<string>): ReadonlyMap<string, HeldWhy> {
  return CLOSED_WHY.get(set) ?? new Map();
}

/**
 * Records the replay order's edges the run itself takes; `held()` closes the preflight's held set
 * over them and over the current records, as the preflight closes it. The same set when none.
 */
export function heldOrder(
  held: ReadonlySet<string> | undefined,
  run: Pick<SegmentHolds, 'acting' | 'laterFailed' | 'inert' | 'sharesName'> = {},
  step: readonly [
    operations: readonly CompletedOperation[],
    stateResources: NewerReaderArgs['stateResources'],
    orphans?: Set<string>,
    logger?: unknown,
    view?: ReplayMoves,
  ] = [[], {}]
): {
  holding: boolean;
  onEdge: (first: string, then: string) => void;
  held: () => ReadonlySet<string> | undefined;
} {
  const after = new Map<string, Set<string>>();
  const holding = held !== undefined && held.size > 0;
  return {
    holding,
    onEdge: (first, then) => {
      const next = after.get(first) ?? new Set<string>();
      next.add(then);
      after.set(first, next);
    },
    held: () => {
      if (!holding || held === undefined) return held;
      const [operations, stateResources] = step;
      const completedIds = new Set(operations.map((op) => op.logicalId));
      const laterFailed = run.laterFailed ?? [];
      const closed = closeHeld(
        [...held].map((id) => [id, undefined] as const),
        {
          opIds: new Set([...completedIds, ...held, ...laterFailed]),
          completedIds,
          laterFailed,
          depsOf: depsOfIn(stateResources),
          recorded: (id) => Object.hasOwn(stateResources, id),
          inert: run.inert ?? new Set(),
          acting: run.acting ?? new Set(),
          after,
          sharesName: run.sharesName,
        }
      );
      const out = new Set([...held, ...closed.held]);
      CLOSED_WHY.set(out, closed.why);
      return out;
    },
  };
}

/** Logs and records the start of the completed ops' replay, counting only the ops that run. */
export function rollbackStarted(
  ctx: Pick<RollbackExecutorContext, 'logger' | 'recordEvent'>,
  stackName: string,
  operations: readonly { logicalId: string }[],
  held: ReadonlySet<string> | undefined
): void {
  const running = operations.filter((op) => held?.has(op.logicalId) !== true);
  ctx.logger.info(safeMsg`Rolling back ${running.length} completed operation(s)...`);
  ctx.recordEvent?.({ eventType: 'ROLLBACK_STARTED', stackName });
}

/** A held failed op's copy stays live unreplayed: it is seeded as the failed pass would seed it. */
export function heldFailedSeeds(
  failedOperations: readonly FailedOperation[] | undefined,
  held: ReadonlySet<string> | undefined,
  seededBefore?: ReadonlySet<string>
): { failed: FailedOperation[]; alongside: FailedOperation[] | undefined } {
  const failed = (failedOperations ?? []).filter(
    (op) => held?.has(op.logicalId) === true && seededBefore?.has(op.logicalId) !== true
  );
  if (seededBefore !== undefined) return { failed, alongside: undefined };
  return { failed, alongside: failedOperations?.filter((op) => !failed.includes(op)) };
}
