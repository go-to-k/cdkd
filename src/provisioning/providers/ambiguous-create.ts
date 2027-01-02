import { getCurrentStackName } from '../resource-name.js';
import { injectiveKey } from '../../state/record-keys.js';
import { ambientRegion } from '../../utils/stack-aws-scope.js';
import {
  hasReplayMayCollide,
  isAmbiguousOutcomeError,
  isTransientServerError,
  markReplayMayCollide,
} from '../../deployment/retryable-errors.js';

export const CREATION_DATE_SKEW_MARGIN_MS = 5_000;

export const AMBIGUOUS_LATCH_TTL_MS = 30 * 60_000;

const MAX_TRACKED = 10_000;

export const createAttemptKey = (scope: string, logicalId: string): string =>
  injectiveKey(scope, ambientRegion() ?? '', getCurrentStackName() ?? '', logicalId);

export const setBounded = <V>(map: Map<string, V>, key: string, value: V): void => {
  if (!map.has(key) && map.size >= MAX_TRACKED) {
    const oldest = map.keys().next();
    if (!oldest.done) map.delete(oldest.value);
  }
  map.set(key, value);
};

export interface AmbiguousCreateWindow {
  readonly floorMs: number;
  /**
   * A client timeout or reset may complete after this bound (missed, never misattributed); revisit
   * if the engine starts retrying those.
   */
  readonly ceilingMs: number;
  readonly replayedInSend?: true;
}

/**
 * Also true after a throttle or refused connection; before deleting anything use
 * `replayFollowedAmbiguousAttempt` instead.
 */
export const replayedInSend = (output: unknown): boolean => {
  const attempts = (output as { $metadata?: { attempts?: unknown } } | undefined)?.$metadata
    ?.attempts;
  return typeof attempts === 'number' && attempts > 1;
};

const isObject = (value: unknown): value is object => typeof value === 'object' && value !== null;

/**
 * Keyed on finalize-step `args`: the SDK retry middleware reuses one object across a `send`'s
 * attempts and builds a new one per `send`.
 */
const sendsAfterAmbiguous = new WeakSet<object>();

const outputsAfterAmbiguous = new WeakSet<object>();

export const markReplayFollowedAmbiguous = (output: unknown): void => {
  if (isObject(output)) outputsAfterAmbiguous.add(output);
};

export const replayFollowedAmbiguousAttempt = (output: unknown): boolean =>
  isObject(output) && outputsAfterAmbiguous.has(output);

interface MiddlewareStackLike {
  addRelativeTo(
    middleware: (
      next: (args: object) => Promise<{ output?: unknown }>
    ) => (args: object) => Promise<{ output?: unknown }>,
    options: { name: string; relation: 'after'; toMiddleware: string; override: boolean }
  ): void;
}

const AMBIGUOUS_REPLAY_MIDDLEWARE = 'cdkdAmbiguousReplayMiddleware';

const trackAmbiguousReplays = (clientOrCommand: object): void => {
  const stack = (clientOrCommand as { middlewareStack?: Partial<MiddlewareStackLike> })
    .middlewareStack;
  if (typeof stack?.addRelativeTo !== 'function') return;
  (stack as MiddlewareStackLike).addRelativeTo(
    (next) => async (args) => {
      try {
        const result = await next(args);
        if (sendsAfterAmbiguous.has(args)) markReplayFollowedAmbiguous(result.output);
        return result;
      } catch (error) {
        if (isAmbiguousOutcomeError(error)) sendsAfterAmbiguous.add(args);
        else if (sendsAfterAmbiguous.has(args)) markReplayMayCollide(error);
        throw error;
      }
    },
    {
      name: AMBIGUOUS_REPLAY_MIDDLEWARE,
      relation: 'after',
      toMiddleware: 'retryMiddleware',
      override: true,
    }
  );
};

/**
 * For a command whose client keeps retrying a 5xx: a refusal that follows an ambiguous attempt of
 * the same `send` then answers true to `hasReplayMayCollide`.
 */
export function withReplayEvidence<T extends object>(command: T): T {
  trackAmbiguousReplays(command);
  return command;
}

/**
 * Sends a command AWS refuses to repeat through a client that retries a 5xx. `alreadyDone` tells
 * that refusal from others; where it follows an attempt whose answer was lost, that attempt did the
 * work, and the answer is `undefined`.
 */
export async function acceptingOwnReplay<C extends object, R>(
  command: C,
  send: (command: C) => Promise<R>,
  alreadyDone: (error: Error) => boolean | Promise<boolean>
): Promise<R | undefined> {
  try {
    return await send(withReplayEvidence(command));
  } catch (error) {
    if (!(error instanceof Error) || !hasReplayMayCollide(error)) throw error;
    if (!(await alreadyDone(error))) throw error;
    return undefined;
  }
}

/**
 * The lookup must exclude the returned id, explicitly if it joins `RecentIdSet` only after
 * follow-up calls that can fail.
 */
export const replayedSendWindow = (
  output: unknown,
  attemptStartMs: number
): AmbiguousCreateWindow | undefined =>
  replayedInSend(output) ? { ...windowSince(attemptStartMs), replayedInSend: true } : undefined;

export const ambiguousAttemptLead = (
  action: string,
  logicalId: string,
  window: AmbiguousCreateWindow
): string =>
  window.replayedInSend === true
    ? `The ${action} call for ${logicalId} succeeded only after the AWS SDK sent it again, following an attempt that failed without a definite answer`
    : `An earlier ${action} attempt for ${logicalId} failed without a definite answer`;

/** What an attempt begun at `startMs` may have made by now, allowing for clock skew. */
export const windowSince = (startMs: number): AmbiguousCreateWindow => ({
  floorMs: startMs - CREATION_DATE_SKEW_MARGIN_MS,
  ceilingMs: Date.now() + CREATION_DATE_SKEW_MARGIN_MS,
});

interface LatchEntry extends AmbiguousCreateWindow {
  readonly armedAtMs: number;
}

const mergeWindow = (
  existing: LatchEntry | undefined,
  next: AmbiguousCreateWindow,
  armedAtMs: number
): LatchEntry =>
  existing === undefined
    ? { floorMs: next.floorMs, ceilingMs: next.ceilingMs, armedAtMs }
    : {
        floorMs: Math.min(existing.floorMs, next.floorMs),
        ceilingMs: Math.max(existing.ceilingMs, next.ceilingMs),
        armedAtMs: Math.max(existing.armedAtMs, armedAtMs),
      };

export class AmbiguousCreateLatch {
  private readonly entries = new Map<string, LatchEntry>();

  private readonly scope: string;

  constructor(scope: string) {
    this.scope = scope;
  }

  /**
   * Call only from the create call's catch. `carried` (the taken window) is kept whatever this
   * attempt failed with: a throttle or a refusal says nothing about the earlier one.
   */
  noteFailure(
    logicalId: string,
    error: unknown,
    attemptStartMs: number,
    carried?: AmbiguousCreateWindow
  ): void {
    // The replay stamp covers an ambiguous attempt replayed in one `send` that then ends in a
    // definite error.
    const ambiguous = isAmbiguousOutcomeError(error) || hasReplayMayCollide(error);
    if (!ambiguous && carried === undefined) return;
    const key = createAttemptKey(this.scope, logicalId);
    const now = Date.now();
    let entry = this.entries.get(key);
    if (ambiguous) {
      entry = mergeWindow(entry, windowSince(attemptStartMs), now);
    }
    if (carried !== undefined) entry = mergeWindow(entry, carried, now);
    setBounded(this.entries, key, entry!);
  }

  take(logicalId: string): AmbiguousCreateWindow | undefined {
    const key = createAttemptKey(this.scope, logicalId);
    const entry = this.entries.get(key);
    this.entries.delete(key);
    if (entry === undefined || Date.now() - entry.armedAtMs > AMBIGUOUS_LATCH_TTL_MS) {
      return undefined;
    }
    return { floorMs: entry.floorMs, ceilingMs: entry.ceilingMs };
  }

  resetForTests(): void {
    this.entries.clear();
  }
}

export const isInsideWindow = (date: Date | undefined, window: AmbiguousCreateWindow): boolean =>
  date !== undefined && date.getTime() >= window.floorMs && date.getTime() <= window.ceilingMs;

export class RecentIdSet {
  private readonly ids = new Map<string, true>();

  add(id: string): void {
    setBounded(this.ids, id, true);
  }

  has(id: string): boolean {
    return this.ids.has(id);
  }

  resetForTests(): void {
    this.ids.clear();
  }
}

interface RetryStrategyV2Like {
  acquireInitialRetryToken(scope: string): Promise<unknown>;
  refreshRetryTokenForRetry(token: unknown, errorInfo: { error?: unknown }): Promise<unknown>;
  recordSuccess(token: unknown): void;
}

const isRetryStrategyV2 = (value: unknown): value is RetryStrategyV2Like =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as RetryStrategyV2Like).acquireInitialRetryToken === 'function' &&
  typeof (value as RetryStrategyV2Like).refreshRetryTokenForRetry === 'function' &&
  typeof (value as RetryStrategyV2Like).recordSuccess === 'function';

/**
 * Mutates `client`: use a dedicated client for the tokenless create only; other calls need the
 * full SDK retry.
 */
export function withoutServerErrorRetries<T extends object>(client: T): T {
  const config = (client as { config?: { retryStrategy?: unknown } }).config;
  const base = config?.retryStrategy;
  if (config === undefined || typeof base !== 'function') return client;
  trackAmbiguousReplays(client);
  const resolveBase = base as () => Promise<unknown>;
  // `refreshRetryTokenForRetry` runs on every failed attempt, the last included, so stamping its
  // error stamps what `send` throws.
  const afterAmbiguous = new WeakSet<object>();
  config.retryStrategy = async (): Promise<unknown> => {
    const strategy = await resolveBase();
    if (!isRetryStrategyV2(strategy)) return strategy;
    const wrapped: RetryStrategyV2Like = {
      acquireInitialRetryToken: (scope) => strategy.acquireInitialRetryToken(scope),
      refreshRetryTokenForRetry: async (token, errorInfo) => {
        const ambiguous = isAmbiguousOutcomeError(errorInfo.error);
        const replayed = isObject(token) && afterAmbiguous.has(token);
        if (replayed) markReplayMayCollide(errorInfo.error);
        // Throwing refuses the retry. Not `!isThrottlingError`: that counts every 429/503 as a
        // throttle, letting the SDK replay a plain 503.
        if (ambiguous && isTransientServerError(errorInfo.error)) {
          throw new Error('cdkd: no SDK retry of a 5xx on a tokenless create');
        }
        const next = await strategy.refreshRetryTokenForRetry(token, errorInfo);
        if ((ambiguous || replayed) && isObject(next)) afterAmbiguous.add(next);
        return next;
      },
      recordSuccess: (token) => strategy.recordSuccess(token),
    };
    return wrapped;
  };
  return client;
}
