import { AsyncLocalStorage } from 'node:async_hooks';
import type { ResourceState } from '../types/state.js';
import type { StackRecordsView } from './stack-records-scope.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { asIsMessage, displayStackName, safeMsg } from '../utils/display-safe.js';

/**
 * As CloudFormation does, delete replaced resources only after the whole nested tree succeeds:
 * others may still reference them.
 */
export interface QueuedNestedCleanup {
  readonly stackName: string;
  readonly producer?: true;
  readonly run: (context: NestedCleanupContext) => Promise<NestedCleanupOutcome>;
  readonly abandon: (why: CleanupAbandonCause) => number | void;
  readonly fail: () => NestedCleanupOutcome;
}

export type CleanupAbandonCause = 'failed' | 'interrupted' | 'consumer-failed';

export interface NestedCleanupContext {
  readonly interrupted: () => boolean;
  readonly removalsSettled?: (stackName: string, settled: number) => void;
  readonly rowsSettled?: ReadonlyMap<string, number>;
  readonly below?: CleanupsBelow;
}

/** The queued cleanups of a stack's nested stacks, which its own pass runs in its delete order. */
export interface CleanupsBelow {
  /** Logical ids of the nested stack rows with a queued cleanup at or below them. */
  readonly rows: readonly string[];
  /** Never rejects: `runAll` reports the failure. */
  readonly run: (row: string) => Promise<void>;
  /** Runs what no `run` started. */
  readonly runRest: () => Promise<void>;
}

export interface NestedCleanupOutcome {
  readonly updatePartial: number;
  readonly updatedToPartial?: number;
  readonly deleted?: number;
  readonly deleteSkipped?: number;
}

export interface QueuedCleanupsOutcome {
  readonly updatePartial: number;
  readonly nestedUpdatePartial: number;
  readonly updatedToPartial: number;
  readonly deleted: number;
  readonly deleteSkipped: number;
}

/** Neither a stack name nor a logical id can hold `~`. */
function isDescendantStack(stackName: string, ancestor: string): boolean {
  return stackName.startsWith(`${ancestor}~`);
}

function rowsBelow(entries: readonly QueuedNestedCleanup[], stackName: string): string[] {
  const rows = entries
    .filter((entry) => isDescendantStack(entry.stackName, stackName))
    .map((entry) => entry.stackName.slice(stackName.length + 1).split('~')[0]!);
  return [...new Set(rows)];
}

interface CleanupLogger {
  info(message: string): void;
  warn(message: string): void;
}

export type Records = ReadonlyArray<readonly [string, ResourceState]>;

/** The records of the stacks one deploy runs, and the saved ones of those it left alone. */
export interface StackTreeRecords {
  readonly views: Map<string, StackRecordsView>;
  readonly saved: Map<string, Promise<Records>>;
  /** The bag a rollback or destroy of a nested stack works on, in place of what its deploy left. */
  readonly rewound: Map<string, () => Records>;
  /** What the deletes of a rollback left to a record of the tree, for the revert of that record. */
  readonly leftByRollback: Set<string>;
}

export class NestedCleanupQueue {
  readonly tree: StackTreeRecords = {
    views: new Map(),
    saved: new Map(),
    rewound: new Map(),
    leftByRollback: new Set(),
  };
  private readonly entries: QueuedNestedCleanup[] = [];
  private open = true;
  private abandonCause: CleanupAbandonCause | undefined;

  get abandonedWith(): CleanupAbandonCause | undefined {
    return this.abandonCause;
  }

  enqueue(entry: QueuedNestedCleanup): boolean {
    if (!this.open) return false;
    this.entries.push(entry);
    return true;
  }

  get size(): number {
    return this.entries.length;
  }

  rowsBelow(stackName: string): string[] {
    return rowsBelow(this.entries, stackName);
  }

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
   * A stack's pass runs the passes of its nested stacks (`context.below`), so a queued ancestor
   * starts first. `root` is the pass of a stack that is not queued itself.
   */
  async runAll(
    context: NestedCleanupContext,
    logger: CleanupLogger,
    concurrency = 1,
    root?: { stackName: string; run: (below: CleanupsBelow) => Promise<void> }
  ): Promise<QueuedCleanupsOutcome> {
    this.open = false;
    const limit = Number.isFinite(concurrency) && concurrency >= 1 ? Math.floor(concurrency) : 1;
    const waiting = this.entries.splice(0);
    // A pass started inside another stack's must not see that stack's async scopes.
    const inThisScope = AsyncLocalStorage.snapshot();
    let updatePartial = 0;
    let nestedUpdatePartial = 0;
    let updatedToPartial = 0;
    let deleted = 0;
    let deleteSkipped = 0;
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
    // `limit` counts over every drain. A pass gives its slot up while its nested stacks' passes run,
    // and takes one again before it goes on.
    let active = 0;
    let wake: () => void = () => {};
    let woken = new Promise<void>((resolve) => (wake = resolve));
    const adjustActive = (by: number): void => {
      active += by;
      if (by > 0) return;
      wake();
      woken = new Promise<void>((resolve) => (wake = resolve));
    };
    const belowOf = (stackName: string, counted: boolean): CleanupsBelow => {
      let draining = 0;
      let holdsSlot = counted;
      const drainBelow = async (inScope: (name: string) => boolean): Promise<void> => {
        // Keep the slot: waiting for one here would hold back the pass's state save.
        if (!waiting.some((entry) => inScope(entry.stackName))) return;
        draining++;
        if (holdsSlot) {
          holdsSlot = false;
          adjustActive(-1);
        }
        try {
          await inThisScope(() => drain(inScope));
        } finally {
          draining--;
          while (counted && !holdsSlot && draining === 0) {
            if (active < limit) {
              holdsSlot = true;
              adjustActive(1);
            } else await woken;
          }
        }
      };
      return {
        rows: rowsBelow(waiting, stackName),
        run: (row) =>
          drainBelow(
            (name) =>
              name === `${stackName}~${row}` || isDescendantStack(name, `${stackName}~${row}`)
          ),
        runRest: () => drainBelow((name) => isDescendantStack(name, stackName)),
      };
    };
    const runOne = async (entry: QueuedNestedCleanup): Promise<void> => {
      const kind = entry.producer === true ? 'stack' : 'nested stack';
      logger.info(
        safeMsg`Deleting the replaced resources of ${kind} ${displayStackName(entry.stackName)}`
      );
      let outcome: NestedCleanupOutcome;
      try {
        outcome = await entry.run({
          interrupted: context.interrupted,
          removalsSettled: recordSettled,
          // Read after the pass ran its nested stacks' passes.
          get rowsSettled() {
            return rowsSettledFor(entry.stackName);
          },
          below: belowOf(entry.stackName, true),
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
    // Surface a failure only after every in-flight pass settles, so none still holds its lock or
    // writes state.
    let failure: { readonly error: unknown } | undefined;
    const record = (error: unknown): void => {
      failure ??= { error };
    };
    const drain = async (inScope: (stackName: string) => boolean): Promise<void> => {
      const inFlight = new Map<Promise<void>, string>();
      const mustWait = (entry: QueuedNestedCleanup): boolean =>
        waiting.some(
          (other) => inScope(other.stackName) && isDescendantStack(entry.stackName, other.stackName)
        ) ||
        [...inFlight.values()].some(
          (running) => running === entry.stackName || isDescendantStack(entry.stackName, running)
        );
      const start = (index: number): void => {
        const [entry] = waiting.splice(index, 1);
        adjustActive(1);
        const task: Promise<void> = runOne(entry!)
          .catch(record)
          .finally(() => {
            inFlight.delete(task);
            adjustActive(-1);
          });
        inFlight.set(task, entry!.stackName);
      };
      const anyWaiting = (): boolean => waiting.some((entry) => inScope(entry.stackName));
      while (inFlight.size > 0 || (failure === undefined && anyWaiting())) {
        if (failure === undefined) {
          try {
            for (let index = 0; index < waiting.length && active < limit;) {
              if (!inScope(waiting[index]!.stackName)) {
                index++;
                continue;
              }
              if (context.interrupted()) {
                const [rest] = waiting.splice(index, 1);
                deleteSkipped += rest!.abandon('interrupted') ?? 0;
                continue;
              }
              if (mustWait(waiting[index]!)) index++;
              else start(index);
            }
          } catch (error) {
            record(error);
          }
        }
        if (inFlight.size > 0 || (failure === undefined && anyWaiting())) {
          await Promise.race([woken, ...inFlight.keys()]);
        }
      }
    };
    try {
      if (root !== undefined) await root.run(belowOf(root.stackName, false));
    } finally {
      await drain(() => true);
    }
    if (failure !== undefined) {
      this.entries.unshift(...waiting);
      throw (failure as { readonly error: unknown }).error;
    }
    return { updatePartial, nestedUpdatePartial, updatedToPartial, deleted, deleteSkipped };
  }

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

export function getNestedCleanupQueue(): NestedCleanupQueue | undefined {
  return nestedCleanupStore.getStore();
}
