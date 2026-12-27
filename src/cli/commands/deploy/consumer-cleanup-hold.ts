import {
  NestedCleanupQueue,
  type QueuedCleanupsOutcome,
} from '../../../deployment/nested-cleanup-scope.js';
import { displayStackName, safeMsg } from '../../../utils/display-safe.js';

/**
 * Hold producer cleanup until importing consumers deploy: a consumer rollback still needs the old
 * copies.
 */
export class ConsumerCleanupHold<K> {
  private readonly consumers: ReadonlyMap<K, ReadonlySet<K>>;
  private readonly settled = new Map<K, boolean>();
  private readonly waiters = new Set<() => void>();
  private readonly releases = new Map<K, { promise: Promise<void>; resolve: () => void }>();

  private constructor(consumers: ReadonlyMap<K, ReadonlySet<K>>) {
    this.consumers = consumers;
  }

  static build<K>(
    stacks: readonly K[],
    producersOf: (stack: K) => Iterable<K>
  ): ConsumerCleanupHold<K> | undefined {
    const inRun = new Set(stacks);
    const consumers = new Map<K, Set<K>>();
    for (const consumer of stacks) {
      for (const producer of producersOf(consumer)) {
        if (producer === consumer || !inRun.has(producer)) continue;
        let set = consumers.get(producer);
        if (set === undefined) consumers.set(producer, (set = new Set()));
        set.add(consumer);
      }
    }
    return consumers.size === 0 ? undefined : new ConsumerCleanupHold(consumers);
  }

  hasConsumers(producer: K): boolean {
    return this.consumers.has(producer);
  }

  queueFor(producer: K): NestedCleanupQueue | undefined {
    return this.hasConsumers(producer) ? new NestedCleanupQueue() : undefined;
  }

  settle(stack: K, deployed: boolean): void {
    if (this.settled.has(stack)) return;
    this.settled.set(stack, deployed);
    for (const wake of [...this.waiters]) wake();
  }

  settleRest(): void {
    for (const set of this.consumers.values()) {
      for (const consumer of set) this.settle(consumer, false);
    }
  }

  released(producer: K): Promise<void> {
    return this.releaseOf(producer).promise;
  }

  async waitForConsumers(producer: K): Promise<K[]> {
    this.releaseOf(producer).resolve();
    const consumers = [...(this.consumers.get(producer) ?? [])];
    while (consumers.some((consumer) => !this.settled.has(consumer))) {
      await new Promise<void>((resolve) => {
        const wake = (): void => {
          this.waiters.delete(wake);
          resolve();
        };
        this.waiters.add(wake);
      });
    }
    return consumers.filter((consumer) => this.settled.get(consumer) !== true);
  }

  private releaseOf(producer: K): { promise: Promise<void>; resolve: () => void } {
    let release = this.releases.get(producer);
    if (release === undefined) {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => (resolve = r));
      release = { promise, resolve };
      this.releases.set(producer, release);
    }
    return release;
  }
}

interface HoldLogger {
  info(message: string): void;
  warn(message: string): void;
}

export async function runHeldProducerCleanup<K extends { stackName: string }>(
  hold: ConsumerCleanupHold<K>,
  queue: NestedCleanupQueue,
  producer: K,
  logger: HoldLogger,
  concurrency?: number
): Promise<QueuedCleanupsOutcome> {
  const notDeployed = await hold.waitForConsumers(producer);
  if (notDeployed.length > 0) {
    logger.info(
      safeMsg`Keeping the replaced resources of stack ${displayStackName(producer.stackName)}: ${notDeployed.map((c) => displayStackName(c.stackName)).join(', ')} (which may import its outputs) did not deploy, or left a nested stack as it was, and may still use them. cdkd keeps them in state, and the next deploy deletes them`
    );
    const kept = queue.abandon('consumer-failed');
    return {
      updatePartial: 0,
      nestedUpdatePartial: 0,
      updatedToPartial: 0,
      deleted: 0,
      deleteSkipped: kept,
    };
  }
  let interrupted = false;
  const onSigint = (): void => {
    interrupted = true;
  };
  process.on('SIGINT', onSigint);
  try {
    return await queue.runAll({ interrupted: () => interrupted }, logger, concurrency);
  } finally {
    process.removeListener('SIGINT', onSigint);
  }
}
