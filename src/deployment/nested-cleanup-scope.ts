import { AsyncLocalStorage } from 'node:async_hooks';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { asIsMessage, displayStackName, safeMsg } from '../utils/display-safe.js';

/**
 * The cleanup phase of a nested stack tree (go-to-k/cdkd#6398).
 *
 * CloudFormation deletes the resources a stack update replaced only once the
 * WHOLE stack tree's update succeeded: a nested stack's cleanup waits for its
 * root. A nested child's engine finishes inside its parent's DAG, while a
 * sibling child or the parent may still reference the child's old resource
 * (a renamed schedule group another child's schedules live in), so it must
 * not run its own cleanup pass then. It hands the pass to the ROOT engine
 * instead, through the queue bound here.
 *
 * Bound by the ROOT engine (no `parentStackInfo`) around its
 * `executeDeployment`, and read by every descendant engine: a child never
 * rebinds, so a grandchild reaches the root as a child does. The root drains
 * the queue before its own cleanup pass, once its outputs resolved, on
 * success only, and closes it when
 * the deploy fails or is interrupted. A child that finds no queue (no root
 * engine above it) or a closed one (the root's rollback re-creating it) runs
 * its pass itself, as before.
 */
export interface QueuedNestedCleanup {
  /** The child stack, named on the root's cleanup line. */
  readonly stackName: string;
  /**
   * go-to-k/cdkd#7012: a top-level producer's own pass, held for the stacks
   * of the run that import its outputs, rather than a nested child's.
   */
  readonly producer?: true;
  /**
   * Runs the child's cleanup pass and persists what it deleted. Never meant
   * to throw; a throw is reported and the next entry still runs.
   */
  readonly run: (context: NestedCleanupContext) => Promise<NestedCleanupOutcome>;
  /**
   * The root failed or was interrupted first, or (go-to-k/cdkd#7012) a stack
   * importing the producer's outputs did not deploy: the pass never runs.
   * Answers how many removed resources it keeps (go-to-k/cdkd#7209), each a
   * `deleteSkipped` of the run.
   */
  readonly abandon: (why: CleanupAbandonCause) => number | void;
  /**
   * The root succeeded but the pass could not run (or threw): warn per entry
   * left, and count each as a partial update, the exit-2 contract for a
   * survivor the deploy did not address.
   */
  readonly fail: () => NestedCleanupOutcome;
}

export type CleanupAbandonCause = 'failed' | 'interrupted' | 'consumer-failed';

export interface NestedCleanupContext {
  /** The ROOT engine's interrupt flag, read live. */
  readonly interrupted: () => boolean;
  /**
   * go-to-k/cdkd#7209: the `--concurrency` slots every pass `runAll` runs side
   * by side shares for its deletes, so passes in flight together never send
   * more than `--concurrency` deletes at once. Absent outside `runAll`.
   */
  readonly deleteSlots?: CleanupDeleteSlots;
  /**
   * go-to-k/cdkd#7209: told how many removals of a queued pass settled for
   * good (deleted and unrecorded, or no longer owed), so each ancestor's row
   * of that stack takes them off its pending count: the root's in memory,
   * through this; a queued ancestor's in its own pass, through `rowsSettled`.
   */
  readonly removalsSettled?: (stackName: string, settled: number) => void;
  /**
   * go-to-k/cdkd#7209: set by `runAll` for each pass: per nested row of the
   * pass's stack, how many removals of that row's descendants settled. Every
   * descendant's pass finished before this one starts.
   */
  readonly rowsSettled?: ReadonlyMap<string, number>;
}

/**
 * go-to-k/cdkd#7209: a counting semaphore over the deletes of concurrent
 * cleanup passes. A freed slot goes straight to the oldest waiter.
 */
export class CleanupDeleteSlots {
  private active = 0;
  private readonly waiters: Array<() => void> = [];
  private readonly limit: number;

  constructor(limit: number) {
    this.limit = limit;
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active < this.limit) this.active++;
    else await new Promise<void>((resolve) => this.waiters.push(resolve));
    try {
      return await fn();
    } finally {
      const next = this.waiters.shift();
      if (next !== undefined) next();
      else this.active--;
    }
  }
}

export interface NestedCleanupOutcome {
  /** Rows the pass turned into a partial update (an old resource left in AWS). */
  readonly updatePartial: number;
  /**
   * Of those, the rows the pass moved out of the stack's `Updated` count, as
   * the inline cleanup pass does on the same skipped delete
   * (`counts.updated - 1`, `counts.updatePartial + 1`). Only a producer's own
   * pass (go-to-k/cdkd#7012) folds it back into its stack's summary: a nested
   * child's rows are not its root's `Updated` rows. Absent means 0.
   */
  readonly updatedToPartial?: number;
  /**
   * go-to-k/cdkd#7209: the removed resources the pass deleted, and the ones
   * it kept (exit 2). A nested child's deletes are not its root's rows, as
   * they never were; its kept ones count toward the root's exit code, as a
   * child's skipped DELETE always did. Absent means 0.
   */
  readonly deleted?: number;
  readonly deleteSkipped?: number;
}

/** What `runAll` answers: the queue's partial updates, split by whose rows they are. */
export interface QueuedCleanupsOutcome {
  readonly updatePartial: number;
  /** The nested children's share of `updatePartial`. */
  readonly nestedUpdatePartial: number;
  /** The producer's own rows moved out of its `Updated` count (`NestedCleanupOutcome.updatedToPartial`). */
  readonly updatedToPartial: number;
  /** go-to-k/cdkd#7209: the producer's own removals deleted. */
  readonly deleted: number;
  /** go-to-k/cdkd#7209: every pass's removals kept (exit 2). */
  readonly deleteSkipped: number;
}

/**
 * Whether `stackName` is a nested descendant of `ancestor`: a child deploys as
 * `<parent>~<logicalId>` (`deriveChildStackName`), and neither a stack name
 * nor a logical id can hold a `~`.
 */
function isDescendantStack(stackName: string, ancestor: string): boolean {
  return stackName.startsWith(`${ancestor}~`);
}

interface CleanupLogger {
  info(message: string): void;
  warn(message: string): void;
}

export class NestedCleanupQueue {
  private readonly entries: QueuedNestedCleanup[] = [];
  private open = true;
  private abandonCause: CleanupAbandonCause | undefined;

  /**
   * go-to-k/cdkd#7209: why the queue was abandoned, or `undefined` while open
   * or once drained. A pass that finds it abandoned is abandoned with it.
   */
  get abandonedWith(): CleanupAbandonCause | undefined {
    return this.abandonCause;
  }

  /** Queue a child's pass; `false` once the root drained or abandoned the queue. */
  enqueue(entry: QueuedNestedCleanup): boolean {
    if (!this.open) return false;
    this.entries.push(entry);
    return true;
  }

  /** How many passes wait in the queue. */
  get size(): number {
    return this.entries.length;
  }

  /**
   * go-to-k/cdkd#7012: hand every queued pass, in order, to `other` (a
   * producer's held queue) and close this one, as `runAll` would. Each runs
   * later in the async context of this call, where `runAll` would have run it.
   */
  drainInto(other: NestedCleanupQueue): void {
    this.open = false;
    const inThisScope = AsyncLocalStorage.snapshot();
    for (const entry of this.entries.splice(0)) {
      const moved: QueuedNestedCleanup = {
        ...entry,
        run: (context) => inThisScope(() => entry.run(context)),
      };
      if (!other.enqueue(moved)) entry.abandon('failed');
    }
  }

  /**
   * The root's success: run every queued pass BEFORE the root's own pass, so a
   * child's old resource goes before the parent's old resource it used
   * (dependents first, as within a stack). go-to-k/cdkd#7209: up to
   * `concurrency` passes at once (the deploy's `--concurrency`), each under
   * its own stack's lock: a pass starts only once every queued pass of its
   * descendants finished (a grandchild before its parent child, siblings
   * side by side), and after any earlier pass of the same stack. With
   * `concurrency` 1 it runs them one at a time in the order the children
   * finished, as before. An interrupt stops starting passes; the ones running
   * stop on their own, and what is left stays recorded in each child's state
   * for the next deploy. A pass that fails is reported and counted, and every
   * other pass still runs.
   */
  async runAll(
    context: NestedCleanupContext,
    logger: CleanupLogger,
    concurrency = 1
  ): Promise<QueuedCleanupsOutcome> {
    this.open = false;
    const limit = Number.isFinite(concurrency) && concurrency >= 1 ? Math.floor(concurrency) : 1;
    const waiting = this.entries.splice(0);
    // go-to-k/cdkd#7209: one `--concurrency` bound over every pass's deletes.
    const passContext: NestedCleanupContext = {
      ...context,
      deleteSlots: context.deleteSlots ?? new CleanupDeleteSlots(limit),
    };
    let updatePartial = 0;
    let nestedUpdatePartial = 0;
    let updatedToPartial = 0;
    let deleted = 0;
    let deleteSkipped = 0;
    // go-to-k/cdkd#7209: removals settled per stack, for its ancestors' rows.
    const settled = new Map<string, number>();
    const recordSettled = (stackName: string, count: number): void => {
      if (count > 0) settled.set(stackName, (settled.get(stackName) ?? 0) + count);
      context.removalsSettled?.(stackName, count);
    };
    const rowsSettledFor = (stackName: string): Map<string, number> => {
      const rows = new Map<string, number>();
      for (const [stack, count] of settled) {
        if (!isDescendantStack(stack, stackName)) continue;
        const row = stack.slice(stackName.length + 1).split('~')[0]!;
        rows.set(row, (rows.get(row) ?? 0) + count);
      }
      return rows;
    };
    const runOne = async (entry: QueuedNestedCleanup): Promise<void> => {
      const kind = entry.producer === true ? 'stack' : 'nested stack';
      logger.info(
        safeMsg`Deleting the replaced resources of ${kind} ${displayStackName(entry.stackName)}`
      );
      let outcome: NestedCleanupOutcome;
      try {
        outcome = await entry.run({
          ...passContext,
          removalsSettled: recordSettled,
          rowsSettled: rowsSettledFor(entry.stackName),
        });
      } catch (error) {
        logger.warn(
          safeMsg`  ⚠ The cleanup of ${kind} ${displayStackName(entry.stackName)} failed: ${asIsMessage(describeAwsFailure(error).summary)}. Its old resources were not deleted`
        );
        outcome = entry.fail();
      }
      updatePartial += outcome.updatePartial;
      deleteSkipped += outcome.deleteSkipped ?? 0;
      if (entry.producer !== true) nestedUpdatePartial += outcome.updatePartial;
      else {
        updatedToPartial += outcome.updatedToPartial ?? 0;
        deleted += outcome.deleted ?? 0;
      }
    };
    // The stacks of the passes in flight, by their promise.
    const inFlight = new Map<Promise<void>, string>();
    // A descendant still waiting (whatever its place in the queue) or running
    // holds the pass back, and so does a running pass of the same stack. The
    // scan below starts passes in queue order, so of two passes of one stack
    // the earlier always goes first.
    const mustWait = (entry: QueuedNestedCleanup): boolean =>
      waiting.some((other) => isDescendantStack(other.stackName, entry.stackName)) ||
      [...inFlight.values()].some(
        (running) => running === entry.stackName || isDescendantStack(running, entry.stackName)
      );
    // A throw outside a pass's own guarded run (its `fail` or `abandon`, or
    // the logger) ends the queue as the serial loop did: no further pass
    // starts. Unlike a rejection mid-race, it surfaces only once every pass
    // in flight settled, so none still holds its lock or writes its state
    // after the caller took its error path.
    let failure: { readonly error: unknown } | undefined;
    const record = (error: unknown): void => {
      failure ??= { error };
    };
    const start = (index: number): void => {
      const [entry] = waiting.splice(index, 1);
      const task: Promise<void> = runOne(entry!)
        .catch(record)
        .finally(() => inFlight.delete(task));
      inFlight.set(task, entry!.stackName);
    };
    while (inFlight.size > 0 || (failure === undefined && waiting.length > 0)) {
      if (failure === undefined) {
        try {
          for (let index = 0; index < waiting.length && inFlight.size < limit;) {
            if (context.interrupted()) {
              for (const rest of waiting.splice(0))
                deleteSkipped += rest.abandon('interrupted') ?? 0;
              break;
            }
            if (mustWait(waiting[index]!)) index++;
            else start(index);
          }
          // Never reached: names order the passes without a cycle. Run the
          // oldest rather than stall.
          if (inFlight.size === 0 && waiting.length > 0) start(0);
        } catch (error) {
          record(error);
        }
      }
      if (inFlight.size > 0) await Promise.race(inFlight.keys());
    }
    if (failure !== undefined) {
      // The passes never started go back on the queue, in order, so the
      // caller's `abandon` on its error path still names each one's old copies.
      this.entries.unshift(...waiting);
      throw failure.error;
    }
    return { updatePartial, nestedUpdatePartial, updatedToPartial, deleted, deleteSkipped };
  }

  /** The root failed or was interrupted: no queued pass runs. Answers the removals kept. */
  abandon(why: CleanupAbandonCause): number {
    this.open = false;
    this.abandonCause ??= why;
    let kept = 0;
    for (const entry of this.entries.splice(0)) kept += entry.abandon(why) ?? 0;
    return kept;
  }
}

const nestedCleanupStore = new AsyncLocalStorage<NestedCleanupQueue>();

export function withNestedCleanupQueue<T>(queue: NestedCleanupQueue, fn: () => T): T {
  return nestedCleanupStore.run(queue, fn);
}

/** The root engine's queue, or `undefined` when no root engine is on the stack. */
export function getNestedCleanupQueue(): NestedCleanupQueue | undefined {
  return nestedCleanupStore.getStore();
}

/**
 * go-to-k/cdkd#7209: the delete slots a queued pass shares with the passes
 * `runAll` runs beside it, bound around the pass by `runQueuedNestedCleanup`
 * (inside the pass's own async context, which `drainInto` and a held
 * producer's snapshot restore) and read by its cleanup phase.
 */
const cleanupDeleteSlotsStore = new AsyncLocalStorage<CleanupDeleteSlots | undefined>();

export function withCleanupDeleteSlots<T>(slots: CleanupDeleteSlots | undefined, fn: () => T): T {
  return cleanupDeleteSlotsStore.run(slots, fn);
}

/** The slots bound by {@link withCleanupDeleteSlots}, or `undefined` outside a queued pass. */
export function currentCleanupDeleteSlots(): CleanupDeleteSlots | undefined {
  return cleanupDeleteSlotsStore.getStore();
}
