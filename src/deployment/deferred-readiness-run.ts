import { escapeRegExp } from '../utils/regexp.js';
import {
  InterruptedWaitError,
  isInterruptedWaitError,
  startInterruptWatch,
} from '../provisioning/interrupt-watch.js';
import type { DeferredReadinessEntry } from '../provisioning/deferred-readiness.js';
import type { Logger } from '../types/config.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { safeMsg } from '../utils/display-safe.js';
import { ProvisioningError, ResourceTimeoutError } from '../utils/error-handler.js';
import {
  formatWarnElapsed,
  outsideEnclosingDeadlines,
  withResourceDeadline,
} from './resource-deadline.js';

export interface DeferredReadinessRunDeps {
  logger: Pick<Logger, 'info' | 'debug'>;
  region: string;
  budget: (
    resourceType: string,
    operation: 'CREATE' | 'UPDATE'
  ) => { warnAfterMs: number; timeoutMs: number };
  interrupted: () => boolean;
  interruptCause?: () => 'user' | 'sibling-failure' | null;
  /** Every line and error naming a waited resource must go through `mask` (secret-derived names). */
  mask?: (logicalId: string, text: string) => string;
}

interface DeferredEntry {
  readonly resourceType: string;
  readonly operation: 'CREATE' | 'UPDATE';
  readonly physicalIds: readonly string[];
  readonly waits: readonly DeferredReadinessEntry[];
  promise?: Promise<void>;
  ready?: boolean;
}

function isIamPropagation(entry: DeferredEntry): boolean {
  return entry.waits.length > 0 && entry.waits.every((w) => w.kind === 'iam-propagation');
}

function hasTimeLeft(entry: DeferredEntry): boolean {
  return entry.waits.some((w) => (w.remainingMs?.() ?? 1) > 0);
}

export const deferredReadinessPoll = { intervalMs: 500 };

export class DeferredReadinessRun {
  private readonly entries = new Map<string, DeferredEntry>();
  private readonly deps: DeferredReadinessRunDeps;

  constructor(deps: DeferredReadinessRunDeps) {
    this.deps = deps;
  }

  record(
    logicalId: string,
    resourceType: string,
    operation: 'CREATE' | 'UPDATE',
    deferred: ReadonlyMap<string, DeferredReadinessEntry>
  ): void {
    if (deferred.size === 0) {
      this.entries.delete(logicalId);
      return;
    }
    this.entries.set(logicalId, {
      resourceType,
      operation,
      physicalIds: [...deferred.keys()],
      waits: [...deferred.values()],
    });
  }

  get isEmpty(): boolean {
    return this.entries.size === 0;
  }

  isDeferred(logicalId: string): boolean {
    return this.entries.has(logicalId);
  }

  logicalIdOf(physicalId: string): string | undefined {
    for (const [logicalId, entry] of this.entries) {
      if (entry.physicalIds.includes(physicalId)) return logicalId;
    }
    return undefined;
  }

  awaitReady(logicalId: string, reason: string): Promise<void> | undefined {
    const entry = this.entries.get(logicalId);
    if (entry === undefined) return undefined;
    if (entry.promise === undefined) {
      // Run in the deferring operation's async context (its masking bags), not this consumer's.
      const started = entry.waits[0]!.inContext(() => this.run(logicalId, entry, reason));
      started.then(
        () => {
          entry.ready = true;
        },
        () => undefined
      );
      entry.promise = started;
    }
    return entry.promise.catch((error: unknown) => {
      throw this.consumerError(logicalId, entry, reason, error);
    });
  }

  /** The resources whose skipped wait a refused dependent should run before it is sent again. */
  unreadyAmong(logicalIds: Iterable<string>): string[] {
    return [...logicalIds].filter((id) => {
      const entry = this.entries.get(id);
      return (
        entry !== undefined &&
        entry.ready !== true &&
        entry.waits.some((w) => w.kind !== 'iam-propagation' && w.notAfterRefusal !== true)
      );
    });
  }

  /** A whole name: `db-1` is not in `db-10`. */
  namedIn(text: string, logicalIds: Iterable<string>): boolean {
    return [...logicalIds].some((id) =>
      this.entries
        .get(id)
        ?.physicalIds.some((physicalId) =>
          new RegExp(`(?<![\\w-])${escapeRegExp(physicalId)}(?![\\w-])`).test(text)
        )
    );
  }

  async awaitAll(logicalIds: Iterable<string>, reason: string): Promise<void> {
    const ids = [...logicalIds];
    const startingSettles = ids.filter((id) => {
      const entry = this.entries.get(id);
      return (
        entry !== undefined &&
        entry.promise === undefined &&
        isIamPropagation(entry) &&
        hasTimeLeft(entry)
      );
    });
    if (startingSettles.length > 0) {
      this.deps.logger.info(
        startingSettles.reduce(
          (text, id) => this.mask(id, text),
          safeMsg`Waiting for IAM to propagate ${String(startingSettles.length)} permission write(s) of this deploy (${startingSettles.join(', ')}): ${reason}`
        )
      );
    }
    const waits: Promise<void>[] = [];
    for (const id of ids) {
      const wait = this.awaitReady(id, reason);
      if (wait !== undefined) waits.push(wait);
    }
    if (waits.length === 0) return;
    // allSettled first, so a second failure is not left unhandled.
    const settled = await Promise.allSettled(waits);
    const failed = settled.find((s): s is PromiseRejectedResult => s.status === 'rejected');
    if (failed !== undefined) throw failed.reason;
  }

  private mask(logicalId: string, text: string): string {
    return this.deps.mask ? this.deps.mask(logicalId, text) : text;
  }

  private consumerError(
    logicalId: string,
    entry: DeferredEntry,
    reason: string,
    error: unknown
  ): unknown {
    if (isInterruptedWaitError(error) || error instanceof ResourceTimeoutError) return error;
    return new ProvisioningError(
      this.mask(
        logicalId,
        `${logicalId} (${entry.resourceType}) did not become ready (${reason}): ${describeAwsFailure(error).summary}`
      ),
      entry.resourceType,
      logicalId,
      undefined,
      error instanceof Error ? error : undefined
    );
  }

  private async run(logicalId: string, entry: DeferredEntry, reason: string): Promise<void> {
    const { resourceType, operation } = entry;
    if (isIamPropagation(entry)) {
      this.deps.logger.debug(
        this.mask(
          logicalId,
          safeMsg`Waiting for IAM to propagate ${logicalId} (${resourceType}), written moments ago: ${reason}`
        )
      );
    } else {
      this.deps.logger.info(
        this.mask(
          logicalId,
          safeMsg`Waiting for ${logicalId} (${resourceType}), whose readiness wait --no-wait skipped: ${reason}`
        )
      );
    }
    const controller = new AbortController();
    const what = `Readiness wait for ${logicalId}`;
    const watch = startInterruptWatch(what);
    let poll: NodeJS.Timeout | undefined;
    const { warnAfterMs, timeoutMs } = this.deps.budget(resourceType, operation);
    // Exit every captured outer deadline: the deferring operation's remaining budget must not
    // bound this wait.
    const deadlineOptions = {
      warnAfterMs,
      timeoutMs,
      onWarn: (elapsedMs: number) =>
        this.deps.logger.info(
          this.mask(
            logicalId,
            safeMsg`Still waiting for ${logicalId} (${resourceType}) to be ready after ${formatWarnElapsed(elapsedMs)}`
          )
        ),
      onTimeout: (elapsedMs: number) =>
        new ResourceTimeoutError(
          logicalId,
          resourceType,
          this.deps.region,
          elapsedMs,
          operation,
          timeoutMs
        ),
    };
    try {
      await new Promise<void>((resolve, reject) => {
        poll = setInterval(() => {
          if (watch.isInterrupted() || this.deps.interrupted()) {
            clearInterval(poll);
            controller.abort();
            reject(
              !watch.isInterrupted() && this.deps.interruptCause?.() === 'sibling-failure'
                ? new InterruptedWaitError(what, 'sibling-failure')
                : watch.onInterrupted()
            );
          }
        }, deferredReadinessPoll.intervalMs);
        Promise.all(
          entry.waits.map(({ wait, inContext }) =>
            inContext(() =>
              outsideEnclosingDeadlines(() =>
                withResourceDeadline(() => wait(controller.signal), deadlineOptions)
              )
            )
          )
        ).then(
          () => resolve(),
          (error: unknown) => reject(error)
        );
      });
      this.deps.logger.debug(safeMsg`${logicalId} (${resourceType}) is ready`);
    } finally {
      clearInterval(poll);
      controller.abort();
      watch.dispose();
    }
  }
}
