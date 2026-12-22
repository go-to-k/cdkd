import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { isThrottlingError, isTransientServerError } from '../deployment/retryable-errors.js';
import { startInterruptWatch } from './interrupt-watch.js';
import { resolvedResourceTimeoutMs } from './resource-timeout-registry.js';
import { isWaitAbandonedError, markWaitAbandoned } from './wait-abandoned.js';
import { safeMsg } from '../utils/display-safe.js';
import { deadlineSleep } from '../deployment/resource-deadline.js';

/** Minimal logger surface used here (avoids coupling to the full Logger type). */
type WaitLogger = { debug(message: string): void; warn(message: string): void };

/**
 * Wait, after an ACCEPTED asynchronous delete, until the resource is gone
 * (issue [#3872](https://github.com/go-to-k/cdkd/issues/3872)).
 *
 * WHY. Some services hold a resource's NAME while it sits in `DELETING` and
 * refuse a create of that name with the same text they return for a LIVE
 * resource (Kinesis `DeleteStream`, Firehose `DeleteDeliveryStream`), so no
 * message pattern can make the create retryable. Returning from `delete()`
 * the moment the call is accepted hands every consumer that window — a
 * `destroy` followed by a `deploy`, and the delete-then-create replacement.
 * CloudFormation reports a delete complete only once the resource is gone;
 * waiting here closes the window at its source.
 *
 * CONTRACT. Every exit but one RETURNS, because the delete has already been
 * ACCEPTED and completes on AWS's side whatever cdkd does next: throwing would
 * turn an accepted delete into a reported FAILURE with the state record kept,
 * and the re-run would find nothing to delete. The non-gone exits (timeout,
 * interrupt, an unreadable status) warn instead, and leave exactly the
 * pre-#3872 behaviour: the delete is reported done while the name may still be
 * held for a little longer.
 *  - The exception is a status the caller names TERMINAL through
 *    `failedStatus` (Firehose `DELETING_FAILED`): there the delete will NOT
 *    complete on its own, so returning would drop the state record of a live
 *    resource. It is not trusted on the FIRST read of a wait that has seen
 *    nothing else (see the loop). The caller's error is thrown, marked as an abandoned wait
 *    (`wait-abandoned.ts`) so no already-deleted classifier can read its text
 *    — which interpolates user-chosen names — as success.
 *  - `describe()` resolving `undefined` means GONE (the caller maps its
 *    service's not-found error to it); any string is the still-present status.
 *  - A THROTTLED or transient-5xx describe keeps polling — a destroy deleting
 *    many streams at once must not forfeit the wait to its own concurrency.
 *  - Any other describe failure (e.g. a least-privilege caller without the
 *    describe permission) stops watching with a warning: the permission the
 *    DELETE needed is not the one the wait needs, and lacking the latter must
 *    not fail a delete that succeeded.
 *
 * BOUNDED BY THE PER-RESOURCE DEADLINE. `withResourceDeadline` wraps the whole
 * `delete()` and does not cancel what it wraps, so the wait must stop itself
 * first. `maxWaitMs` (the caller's own cap) sits well under the default 30-min
 * deadline; an EXPLICIT `--resource-timeout` for the type (or the global one)
 * lowers the cap to half of it, leaving the other half for the delete call and
 * the last poll. A caller whose cap is its own fixed constant passes
 * `halfTimeoutWaitCapMs(type, cap)` so a raised value reaches it too (#8731).
 */
export async function waitForGoneAfterDelete(opts: {
  /** Human-readable subject for log lines, e.g. `Kinesis stream my-stream`. */
  what: string;
  resourceType: string;
  /** Resolves the still-present status, or `undefined` once the resource is gone. */
  describe: () => Promise<string | undefined>;
  /**
   * The warning's opening, for a wait whose own delete was NOT the accepted
   * one. Defaults to `<what>: the delete was ACCEPTED by AWS, but cdkd
   * stopped waiting for it to disappear`.
   */
  stopped?: string;
  /**
   * What a warning says the early stop leaves behind. Defaults to the
   * name-holding services' same-name `already exists` refusal.
   */
  consequence?: string;
  /** The error for a TERMINAL failed status, or `undefined` to keep waiting. */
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

  // Per-WAIT, never on the provider: providers are singletons serving
  // concurrent resources (interrupt-watch.ts, property 1).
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
        // A failed status is TERMINAL only once the delete had a chance to
        // move it: the re-run the caller's error asks for sends a fresh delete
        // to a resource ALREADY in that status, and a read straight after it
        // can still report the old status. So it counts after a non-failed
        // status was seen, or on a read at least one poll interval in. Both
        // arms are needed: under a cap SHORTER than one interval every later
        // read lands before the interval, and only the first arm keeps a
        // fresh DELETING -> DELETING_FAILED from being dropped at the cap.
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
          // The warn carries the redacted summary; the AWS text it withholds
          // goes to debug, which is where `--verbose` points.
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
