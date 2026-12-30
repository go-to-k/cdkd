import { AsyncLocalStorage } from 'node:async_hooks';
import { startInterruptWatch, type InterruptWatch } from '../provisioning/interrupt-watch.js';
import { getLogger } from '../utils/logger.js';
import { safeMsg } from '../utils/display-safe.js';
import { deadlineAllowsRetryAfter, deadlineRetrySleep } from './resource-deadline.js';
import { isRetryableDeleteFailure, retryClassificationText } from './retryable-errors.js';
import { SLOW_RELEASE_ERROR_MESSAGE_PATTERNS } from './retryable-errors/dependent-release.js';
import { getStackRecords } from './stack-records-scope.js';

/** From the moment the dependent let go: twice the longest release measured. */
export const DEPENDENT_RELEASE_BUDGET_MS = 600_000;
const DELAYS_MS = [5_000, 10_000, 20_000] as const;
const STOP_POLL_MS = 500;

export interface HeldResource {
  readonly logicalId: string;
  readonly physicalId: string;
  readonly resourceType: string;
}

/** Dependents name an IAM server certificate by ARN, its record by name alone. */
function isArnOf(arn: string, physicalId: string): boolean {
  return (
    arn === physicalId || (/:server-certificate\//.test(arn) && arn.endsWith(`/${physicalId}`))
  );
}

/** The ARNs a resource this run deleted or updated named and no longer names, and since when. */
const letGoAt = new Map<string, number>();

function arnsIn(value: unknown, into = new Set<string>()): Set<string> {
  if (typeof value === 'string') {
    if (value.startsWith('arn:')) into.add(value);
  } else if (typeof value === 'object' && value !== null) {
    for (const member of Object.values(value)) arnsIn(member, into);
  }
  return into;
}

/** Call once AWS took the delete (no `kept`) or the update that replaced `previous` by `kept`. */
export function noteLetGo(previous: unknown, kept?: unknown): void {
  const still = arnsIn(kept);
  for (const arn of still) letGoAt.delete(arn);
  for (const arn of arnsIn(previous)) if (!still.has(arn)) letGoAt.set(arn, Date.now());
}

export function resetLetGoForTests(): void {
  letGoAt.clear();
}

const callerStops = new AsyncLocalStorage<() => boolean>();

/** `stopped` also ends the wait of a delete inside `fn`, e.g. once a sibling has failed. */
export function endingReleaseWaits<T>(stopped: () => boolean, fn: () => T): T {
  return callerStops.run(stopped, fn);
}

/** When this run made the last dependent it knows of let go; `undefined` while a record holds on. */
function letGoSince(held: HeldResource): number | undefined {
  const ownArns = (arns: Iterable<string>): string[] =>
    [...arns].filter((arn) => isArnOf(arn, held.physicalId));
  const since = Math.max(...ownArns(letGoAt.keys()).map((arn) => letGoAt.get(arn)!));
  if (since === -Infinity) return undefined;
  for (const [logicalId, record] of getStackRecords()?.survivors() ?? []) {
    if (logicalId === held.logicalId) continue;
    if (ownArns(arnsIn(record.properties)).length > 0) return undefined;
  }
  return since;
}

function isSlowRelease(error: unknown): boolean {
  const text = retryClassificationText(error);
  return (
    isRetryableDeleteFailure(error, text) &&
    SLOW_RELEASE_ERROR_MESSAGE_PATTERNS.some((pattern) => pattern.test(text))
  );
}

/**
 * Sends a delete again while AWS still counts a dependent this run has removed. A refusal the run
 * cannot explain that way is left to the caller's own retry loop.
 */
export async function deleteOnceReleased<T>(
  held: HeldResource,
  send: () => Promise<T>
): Promise<T> {
  let watch: InterruptWatch | undefined;
  try {
    for (let waits = 0; ; waits++) {
      try {
        return await send();
      } catch (error) {
        if (!isSlowRelease(error)) throw error;
        const since = letGoSince(held);
        const delayMs = DELAYS_MS[Math.min(waits, DELAYS_MS.length - 1)]!;
        const stopped = callerStops.getStore();
        if (
          since === undefined ||
          Date.now() + delayMs > since + DEPENDENT_RELEASE_BUDGET_MS ||
          stopped?.() === true ||
          !deadlineAllowsRetryAfter(delayMs)
        ) {
          throw error;
        }
        watch ??= startInterruptWatch(safeMsg`Delete of ${held.logicalId}`);
        if (waits === DELAYS_MS.length - 1) {
          getLogger().info(
            safeMsg`  ${held.logicalId} (${held.resourceType}): AWS still counts it as in use by a resource this run removed or changed. A Network Load Balancer takes about 5 minutes to let go; cdkd keeps trying for up to ${DEPENDENT_RELEASE_BUDGET_MS / 60_000} minutes (Ctrl-C stops the wait)`
          );
        }
        for (let left = delayMs; left > 0; left -= STOP_POLL_MS) {
          if (watch.isInterrupted()) throw watch.onInterrupted();
          if (stopped?.() === true) throw error;
          await deadlineRetrySleep(Math.min(left, STOP_POLL_MS), error);
        }
        if (watch.isInterrupted()) throw watch.onInterrupted();
        if (stopped?.() === true) throw error;
      }
    }
  } finally {
    watch?.dispose();
  }
}
