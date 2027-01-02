import { AsyncLocalStorage } from 'node:async_hooks';
import { isThrottlingError } from '../../../deployment/retryable-errors/marks.js';
import { DriftReadRefusedError, IncompleteReadError } from '../../../types/resource.js';
import type { ResourceState } from '../../../types/state.js';
import { withFailedCallNotes } from '../../../utils/accepted-writes.js';
import { withWarningSink } from '../../../utils/log-warning-sink.js';
import { getLogger } from '../../../utils/logger.js';
import { isTransientReadFailure } from '../../../provisioning/status-read-again.js';
import { isNoReadHandlerError } from './read-failure.js';

export const DRIFT_READS_AT_ONCE = 10;

interface EarlyRead<R> {
  outcome: { value: R } | { error: unknown };
  /** A provider can swallow a throttle and answer without the keys it could not read. */
  throttled: boolean;
  /** A call failed in a way a second one may not. */
  passing: boolean;
  warnings: string[];
}

export interface ReadAhead<R> {
  /** The walk's read of `logicalId`, started earlier or now; its warnings print here, in order. */
  read(logicalId: string, resourceType: string, readNow: () => Promise<R>): Promise<R>;
}

const serviceOf = (resourceType: string): string => resourceType.split('::', 2).join('::');

const isAnswer = (error: unknown): boolean =>
  error instanceof DriftReadRefusedError ||
  error instanceof IncompleteReadError ||
  isNoReadHandlerError(error);

async function readEarly<R>(read: () => Promise<R>): Promise<EarlyRead<R>> {
  const warnings: string[] = [];
  let throttled = false;
  let passing = false;
  const noteFailure = (error: unknown): void => {
    throttled ||= isThrottlingError(error);
    passing ||= throttled || isTransientReadFailure(error);
  };
  let outcome: EarlyRead<R>['outcome'];
  try {
    const value = await withWarningSink(
      ({ message }) => warnings.push(message),
      () => withFailedCallNotes(noteFailure, async () => read())
    );
    outcome = { value };
  } catch (error) {
    noteFailure(error);
    outcome = { error };
  }
  return { outcome, throttled, passing, warnings };
}

/**
 * Starts the reads of the next resources while the walk handles this one. Nothing starts while the
 * walk waits out a throttle, and an early read with a throttled or otherwise passing failure is
 * dropped and sent again in turn, so reading ahead never leaves a resource not compared.
 */
export function createReadAhead<R>(
  order: readonly (readonly [string, ResourceState])[],
  readOf: (logicalId: string, resource: ResourceState) => (() => Promise<R>) | undefined
): ReadAhead<R> {
  const outsideAnyResource = AsyncLocalStorage.snapshot();
  const rank = new Map(order.map(([logicalId], i) => [logicalId, i] as const));
  const early = new Map<string, { service: string; read: Promise<EarlyRead<R>> }>();
  const serviceLimits = new Map<string, number>();
  const limitOf = (service: string): number => serviceLimits.get(service) ?? DRIFT_READS_AT_ONCE;
  let atOnce = 1;
  let next = 0;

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
      if (read !== undefined) early.set(logicalId, { service, read: readEarly(read) });
    }
  };

  const settled = async (read: Promise<R>): Promise<R> => {
    try {
      const value = await read;
      atOnce = Math.min(atOnce * 2, DRIFT_READS_AT_ONCE);
      return value;
    } catch (error) {
      if (!isAnswer(error)) atOnce = 1;
      throw error;
    }
  };

  return {
    async read(logicalId, resourceType, readNow) {
      const service = serviceOf(resourceType);
      const startedEarly = early.get(logicalId)?.read;
      early.delete(logicalId);
      const started = startedEarly ?? readEarly(readNow);
      outsideAnyResource(startNext, rank.get(logicalId) ?? 0, service);
      const alone = startedEarly === undefined && early.size === 0;
      let answer = await started;
      if (answer.throttled) atOnce = 1;
      if (answer.passing && !alone) {
        if (answer.throttled) {
          serviceLimits.set(service, Math.max(1, Math.floor(limitOf(service) / 2)));
        }
        // The read sent again must not meet the throttle the early ones cause.
        await Promise.all([...early.values()].map((other) => other.read));
        const { warnings } = answer;
        answer = await readEarly(readNow);
        // A provider that warns once per cause said it in the dropped read.
        if (answer.passing && answer.warnings.length === 0) answer.warnings.push(...warnings);
      }
      const { outcome } = answer;
      for (const warning of answer.warnings) getLogger().warn(warning);
      return settled(
        'value' in outcome ? Promise.resolve(outcome.value) : Promise.reject(outcome.error)
      );
    },
  };
}
