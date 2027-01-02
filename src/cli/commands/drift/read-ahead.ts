import { AsyncLocalStorage } from 'node:async_hooks';
import { isThrottlingError } from '../../../deployment/retryable-errors/marks.js';
import { DriftReadRefusedError, IncompleteReadError } from '../../../types/resource.js';
import type { ResourceState } from '../../../types/state.js';
import { withCallNotes } from '../../../utils/accepted-writes.js';
import { withWarningSink } from '../../../utils/log-warning-sink.js';
import { getLogger } from '../../../utils/logger.js';
import { isTransientReadFailure } from '../../../provisioning/status-read-again.js';
import { isNoReadHandlerError } from './read-failure.js';

export const DRIFT_READS_AT_ONCE = 10;

interface EarlyRead<R> {
  outcome: { value: R } | { error: unknown };
  /** A provider can swallow a throttle and answer without the keys it could not read. */
  throttled: boolean;
  /** The SDK sent a call again, as it does first when a service throttles. */
  slowed: boolean;
  /** Reading again can answer better. */
  unsettled: boolean;
  warnings: string[];
}

interface StartedRead<R> {
  service: string;
  limit: number;
  read: Promise<EarlyRead<R>>;
}

export interface ReadAhead<R> {
  /** The walk's read of `logicalId`, started earlier or now; its warnings print here, in order. */
  read(logicalId: string, resourceType: string, readNow: () => Promise<R>): Promise<R>;
  /** Ends when the early reads the walk skipped have ended. */
  idle(): Promise<void>;
}

const serviceOf = (resourceType: string): string => resourceType.split('::', 2).join('::');

const isAnswer = (error: unknown): boolean =>
  error instanceof DriftReadRefusedError ||
  error instanceof IncompleteReadError ||
  isNoReadHandlerError(error);

async function readEarly<R>(read: () => Promise<R>): Promise<EarlyRead<R>> {
  const warnings: string[] = [];
  let throttled = false;
  let slowed = false;
  let unsettled = false;
  const failed = (error: unknown): void => {
    throttled ||= isThrottlingError(error);
    unsettled ||= throttled || isTransientReadFailure(error);
  };
  const resent = (): void => {
    slowed = true;
  };
  let outcome: EarlyRead<R>['outcome'];
  try {
    const value = await withWarningSink(
      ({ message }) => warnings.push(message),
      () => withCallNotes({ failed, resent }, async () => read())
    );
    outcome = { value };
  } catch (error) {
    failed(error);
    unsettled ||= !isAnswer(error);
    outcome = { error };
  }
  return { outcome, throttled, slowed: slowed || throttled, unsettled, warnings };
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

  const start = (service: string, read: () => Promise<R>): StartedRead<R> => ({
    service,
    limit: limitOf(service),
    read: readEarly(read),
  });

  const startNext = (current: number, currentService: string): void => {
    for (const [logicalId, { read }] of early) {
      // The walk skipped it: it counts until it ends.
      if ((rank.get(logicalId) ?? 0) < current) void read.then(() => early.delete(logicalId));
    }
    next = Math.max(next, current + 1);
    for (; early.size < atOnce - 1 && next < order.length; next++) {
      const [logicalId, resource] = order[next]!;
      const service = serviceOf(resource.resourceType);
      const running =
        [...early.values()].filter((other) => other.service === service).length +
        (service === currentService ? 1 : 0);
      if (running >= limitOf(service)) return;
      const read = readOf(logicalId, resource);
      if (read !== undefined) early.set(logicalId, start(service, read));
    }
  };

  const idle = async (): Promise<void> => {
    await Promise.all([...early.values()].map((other) => other.read));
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
    async read(logicalId, resourceType, readNow) {
      const service = serviceOf(resourceType);
      const startedEarly = early.get(logicalId);
      early.delete(logicalId);
      const started = startedEarly ?? start(service, readNow);
      outsideAnyResource(startNext, rank.get(logicalId) ?? 0, service);
      const alone = startedEarly === undefined && early.size === 0;
      let answer = await started.read;
      if (answer.throttled) atOnce = 1;
      // Reads started under the same limit met the same throttle: they lower it once.
      if (answer.slowed && !alone && started.limit === limitOf(service)) {
        serviceLimits.set(service, Math.max(1, Math.floor(started.limit / 2)));
      }
      if (answer.unsettled && !alone) {
        // The read sent again must not meet the throttle the early ones cause.
        await idle();
        const again = await readEarly(readNow);
        // A provider that warns once per cause said it in the first read.
        if (again.unsettled && again.warnings.length === 0) again.warnings.push(...answer.warnings);
        if ('value' in again.outcome || 'error' in answer.outcome) answer = again;
      }
      for (const warning of answer.warnings) getLogger().warn(warning);
      return settled(answer);
    },
  };
}
