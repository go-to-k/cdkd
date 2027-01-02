import { AsyncLocalStorage } from 'node:async_hooks';
import { isThrottlingError } from '../../../deployment/retryable-errors/marks.js';
import { DriftReadRefusedError, IncompleteReadError } from '../../../types/resource.js';
import type { ResourceState } from '../../../types/state.js';
import { withCallNotes } from '../../../utils/accepted-writes.js';
import { type CollectedWarning, withWarningSink } from '../../../utils/log-warning-sink.js';
import { getLogger } from '../../../utils/logger.js';
import { isTransientReadFailure } from '../../../provisioning/status-read-again.js';
import { isNoReadHandlerError } from './read-failure.js';

export const DRIFT_READS_AT_ONCE = 10;

interface EarlyRead<R> {
  outcome: { value: R } | { error: unknown };
  /** A provider can swallow a throttle and answer without the keys it could not read. */
  throttled: boolean;
  /** Reading again can answer better. */
  unsettled: boolean;
  warnings: CollectedWarning[];
}

interface StartedRead<R> {
  service: string;
  read: Promise<EarlyRead<R>>;
}

export interface ReadAhead<R> {
  /** The walk's read of `logicalId`, started earlier or now; its warnings print here, in order. */
  read(logicalId: string, resourceType: string, readNow: () => Promise<R>): Promise<R>;
  /** Runs the comparison, and once more alone when one of its own calls failed beside early reads. */
  compare<T>(comparison: () => Promise<T>): Promise<T>;
  /** Ends when the early reads the walk skipped have ended. */
  idle(): Promise<void>;
}

const serviceOf = (resourceType: string): string => resourceType.split('::', 2).join('::');

const isAnswer = (error: unknown): boolean =>
  error instanceof DriftReadRefusedError ||
  error instanceof IncompleteReadError ||
  isNoReadHandlerError(error);

/** `onSlowed`: the SDK sent a call again, as it does first when a service throttles, or gave up. */
async function readEarly<R>(
  read: () => Promise<R>,
  onSlowed: () => void = () => {}
): Promise<EarlyRead<R>> {
  const warnings: CollectedWarning[] = [];
  let throttled = false;
  let unsettled = false;
  const failed = (error: unknown): void => {
    if (isThrottlingError(error)) {
      throttled = true;
      onSlowed();
    }
    unsettled ||= throttled || isTransientReadFailure(error);
  };
  let outcome: EarlyRead<R>['outcome'];
  try {
    const value = await withWarningSink(
      (warning) => warnings.push(warning),
      () => withCallNotes({ failed, resent: onSlowed }, async () => read())
    );
    outcome = { value };
  } catch (error) {
    failed(error);
    unsettled ||= !isAnswer(error);
    outcome = { error };
  }
  return { outcome, throttled, unsettled, warnings };
}

/**
 * Starts the reads of the next resources while the walk handles this one. Nothing starts while the
 * walk waits out a throttle, and an early read that failed, even in a call its provider swallowed,
 * is sent again in turn, so reading ahead never leaves a resource not compared.
 */
export function createReadAhead<R>(
  order: readonly (readonly [string, ResourceState])[],
  readOf: (logicalId: string, resource: ResourceState) => (() => Promise<R>) | undefined
): ReadAhead<R> {
  const outsideAnyResource = AsyncLocalStorage.snapshot();
  const rank = new Map(order.map(([logicalId], i) => [logicalId, i] as const));
  const early = new Map<string, StartedRead<R>>();
  const serviceLimits = new Map<string, number>();
  const limitOf = (service: string): number => serviceLimits.get(service) ?? DRIFT_READS_AT_ONCE;
  let atOnce = 1;
  let next = 0;
  let running = 0;

  const start = (service: string, read: () => Promise<R>): StartedRead<R> => {
    const limit = limitOf(service);
    // Reads started under the same limit met the same throttle: they lower it once.
    const onSlowed = (): void => {
      if (limit === limitOf(service)) {
        serviceLimits.set(service, Math.max(1, Math.floor(limit / 2)));
      }
    };
    running++;
    return { service, read: readEarly(read, onSlowed).finally(() => running--) };
  };

  const startNext = (current: number, currentService: string): void => {
    for (const [logicalId, { read }] of early) {
      // The walk skipped it: it counts until it ends.
      if ((rank.get(logicalId) ?? 0) < current) void read.then(() => early.delete(logicalId));
    }
    next = Math.max(next, current + 1);
    for (; early.size < atOnce - 1 && next < order.length; next++) {
      const [logicalId, resource] = order[next]!;
      const service = serviceOf(resource.resourceType);
      const ofService =
        [...early.values()].filter((other) => other.service === service).length +
        (service === currentService ? 1 : 0);
      if (ofService >= limitOf(service)) return;
      const read = readOf(logicalId, resource);
      if (read !== undefined) early.set(logicalId, start(service, read));
    }
  };

  const idle = async (): Promise<void> => {
    await Promise.all([...early.values()].map((other) => other.read));
  };

  /** A call sent again must not meet the throttle the early reads cause. */
  const aloneIfUnsettled = async <T>(
    first: EarlyRead<T>,
    send: () => Promise<T>
  ): Promise<EarlyRead<T>> => {
    if (!first.unsettled) return first;
    await idle();
    const again = await readEarly(send);
    // A provider that warns once per cause said it the first time.
    const keepAll = again.unsettled && again.warnings.length === 0;
    again.warnings.unshift(...first.warnings.filter(({ oncePerRun }) => keepAll || oncePerRun));
    return again;
  };

  const settled = ({ outcome }: EarlyRead<R>): R => {
    if ('value' in outcome) {
      atOnce = Math.min(atOnce * 2, DRIFT_READS_AT_ONCE);
      return outcome.value;
    }
    if (!isAnswer(outcome.error)) atOnce = 1;
    throw outcome.error;
  };

  return {
    idle,
    async compare(comparison) {
      if (early.size === 0) return comparison();
      const { outcome, warnings } = await aloneIfUnsettled(await readEarly(comparison), comparison);
      for (const { message } of warnings) getLogger().warn(message);
      if ('error' in outcome) throw outcome.error;
      return outcome.value;
    },
    async read(logicalId, resourceType, readNow) {
      const service = serviceOf(resourceType);
      const startedEarly = early.get(logicalId);
      early.delete(logicalId);
      const started = startedEarly ?? start(service, readNow);
      outsideAnyResource(startNext, rank.get(logicalId) ?? 0, service);
      const alone = startedEarly === undefined && early.size === 0;
      let answer = await started.read;
      if (answer.throttled) atOnce = 1;
      if (!alone) answer = await aloneIfUnsettled(answer, readNow);
      for (const { message } of answer.warnings) getLogger().warn(message);
      return settled(answer);
    },
  };
}
