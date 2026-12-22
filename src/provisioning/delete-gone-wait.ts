import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { isThrottlingError, isTransientServerError } from '../deployment/retryable-errors.js';
import { startInterruptWatch } from './interrupt-watch.js';
import { resolvedResourceTimeoutMs } from './resource-timeout-registry.js';
import { isWaitAbandonedError, markWaitAbandoned } from './wait-abandoned.js';
import { safeMsg } from '../utils/display-safe.js';
import { deadlineSleep } from '../deployment/resource-deadline.js';

type WaitLogger = { debug(message: string): void; warn(message: string): void };

/**
 * The delete is already accepted: throw only for `failedStatus` or the resource deadline, else a
 * re-run finds nothing to delete while state keeps the record.
 */
export async function waitForGoneAfterDelete(opts: {
  what: string;
  resourceType: string;
  describe: () => Promise<string | undefined>;
  stopped?: string;
  consequence?: string;
  failedStatus?: (status: string) => Error | undefined;
  logger: WaitLogger;
  pollIntervalMs: number;
  maxWaitMs: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}): Promise<void> {
  const sleep = opts.sleep ?? ((ms: number) => deadlineSleep(ms));
  const now = opts.now ?? Date.now;
  const userTimeoutMs = resolvedResourceTimeoutMs(opts.resourceType);
  const maxWaitMs =
    userTimeoutMs === undefined ? opts.maxWaitMs : Math.min(opts.maxWaitMs, userTimeoutMs / 2);
  const startedAt = now();
  const stopped =
    opts.stopped ??
    `${opts.what}: the delete was ACCEPTED by AWS, but cdkd stopped waiting for it to disappear`;
  const consequence =
    opts.consequence ??
    'AWS finishes the delete on its side; until it does, a create of the same name is refused ' +
      'with "already exists".';

  // Per wait, never on the provider: providers are singletons serving concurrent resources.
  const watch = startInterruptWatch(`${opts.what} deletion wait`);
  try {
    let lastStatus: string | undefined;
    let sawNonFailedStatus = false;
    for (;;) {
      if (watch.isInterrupted()) {
        opts.logger.warn(safeMsg`${stopped} (interrupted). ${consequence}`);
        return;
      }
      try {
        const status = await opts.describe();
        if (status === undefined) {
          opts.logger.debug(safeMsg`${opts.what} is gone`);
          return;
        }
        const failure = opts.failedStatus?.(status);
        // A re-sent delete may still read the old failed status; trust it only after a non-failed
        // read or one interval (the cap may be shorter than that).
        if (failure !== undefined) {
          if (sawNonFailedStatus || now() - startedAt >= opts.pollIntervalMs) {
            throw markWaitAbandoned(failure);
          }
        } else {
          sawNonFailedStatus = true;
        }
        lastStatus = status;
        opts.logger.debug(safeMsg`${opts.what} status: ${status}, waiting for it to disappear`);
      } catch (error) {
        if (isWaitAbandonedError(error)) throw error;
        if (!isThrottlingError(error) && !isTransientServerError(error)) {
          opts.logger.debug(
            safeMsg`${opts.what}: status read failed: ${describeAwsFailure(error).detail}`
          );
          opts.logger.warn(
            safeMsg`${stopped}: its status could not be read (${describeAwsFailure(error).summary}). ${consequence}`
          );
          return;
        }
        opts.logger.debug(
          safeMsg`${opts.what}: status read throttled or failed transiently, re-polling`
        );
      }
      const remainingMs = maxWaitMs - (now() - startedAt);
      if (remainingMs <= 0) {
        opts.logger.warn(
          safeMsg`${stopped} after ${Math.round(maxWaitMs / 1000)}s` +
            safeMsg`${lastStatus !== undefined ? ` (last status: ${lastStatus})` : ''}. ${consequence}`
        );
        return;
      }
      await sleep(Math.min(opts.pollIntervalMs, remainingMs));
    }
  } finally {
    watch.dispose();
  }
}
