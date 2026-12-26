import { AsyncLocalStorage } from 'node:async_hooks';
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
  /** The resources above that may still hold a secret the stack returned before. */
  readonly owedReaders?: readonly string[];
  readonly interrupted: () => boolean;
  readonly removalsSettled?: (stackName: string, settled: number) => void;
  readonly rowsSettled?: ReadonlyMap<string, number>;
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

interface CleanupLogger {
  info(message: string): void;
  warn(message: string): void;
}

export class NestedCleanupQueue {
  private readonly entries: QueuedNestedCleanup[] = [];
  /** By nested stack. */
  readonly owedReaders = new Map<string, readonly string[]>();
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

  private owedReadersAbove(stackName: string): string[] {
    return [...this.owedReaders].flatMap(([stack, readers]) =>
      stack === stackName || isDescendantStack(stackName, stack) ? readers : []
    );
  }

  drainInto(other: NestedCleanupQueue): void {
    this.open = false;
    const inThisScope = AsyncLocalStorage.snapshot();
    for (const entry of this.entries.splice(0)) {
      const moved: QueuedNestedCleanup = {
        ...entry,
        run: (context) =>
          inThisScope(() =>
            entry.run({ ...context, owedReaders: this.owedReadersAbove(entry.stackName) })
          ),
      };
      if (!other.enqueue(moved)) entry.abandon('failed');
    }
  }

  async runAll(
    context: NestedCleanupContext,
    logger: CleanupLogger,
    concurrency = 1
  ): Promise<QueuedCleanupsOutcome> {
    this.open = false;
    const limit = Number.isFinite(concurrency) && concurrency >= 1 ? Math.floor(concurrency) : 1;
    const waiting = this.entries.splice(0);
    const passContext: NestedCleanupContext = context;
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
    const runOne = async (entry: QueuedNestedCleanup): Promise<void> => {
      const kind = entry.producer === true ? 'stack' : 'nested stack';
      logger.info(
        safeMsg`Deleting the replaced resources of ${kind} ${displayStackName(entry.stackName)}`
      );
      let outcome: NestedCleanupOutcome;
      try {
        outcome = await entry.run({
          owedReaders: this.owedReadersAbove(entry.stackName),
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
    const inFlight = new Map<Promise<void>, string>();
    const mustWait = (entry: QueuedNestedCleanup): boolean =>
      waiting.some((other) => isDescendantStack(other.stackName, entry.stackName)) ||
      [...inFlight.values()].some(
        (running) => running === entry.stackName || isDescendantStack(running, entry.stackName)
      );
    // Surface a failure only after every in-flight pass settles, so none still holds its lock or
    // writes state.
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
          if (inFlight.size === 0 && waiting.length > 0) start(0);
        } catch (error) {
          record(error);
        }
      }
      if (inFlight.size > 0) await Promise.race(inFlight.keys());
    }
    if (failure !== undefined) {
      this.entries.unshift(...waiting);
      throw failure.error;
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
