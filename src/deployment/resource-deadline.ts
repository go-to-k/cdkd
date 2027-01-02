import { AsyncLocalStorage } from 'node:async_hooks';
import { deferInterrupts, startInterruptWatch } from '../provisioning/interrupt-watch.js';
import { markNotGone } from '../provisioning/not-gone.js';
import { markNonRetryable } from './retryable-errors/marks.js';
import { isExpiredCredentialsError } from '../utils/expired-credentials.js';

/**
 * Not a true abort: the provider call keeps running after timeout, so loops must check the
 * deadline before sending again.
 */
export interface ResourceDeadlineOptions {
  warnAfterMs: number;
  timeoutMs: number;
  onWarn?: (elapsedMs: number) => void;
  /** Return the error: a throw here escapes the timer and the wrapper never settles. */
  onTimeout: (elapsedMs: number) => Error;
}

export class InvalidResourceDeadlineError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidResourceDeadlineError';
  }
}

export function formatWarnElapsed(elapsedMs: number): string {
  const seconds = Math.max(1, Math.round(elapsedMs / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest === 0 ? `${minutes}m` : `${minutes}m${rest}s`;
}

function validateOptions(opts: ResourceDeadlineOptions): void {
  const { warnAfterMs, timeoutMs } = opts;
  if (
    !Number.isFinite(warnAfterMs) ||
    !Number.isFinite(timeoutMs) ||
    warnAfterMs <= 0 ||
    timeoutMs <= 0
  ) {
    throw new InvalidResourceDeadlineError(
      `withResourceDeadline: warnAfterMs and timeoutMs must be positive finite numbers ` +
        `(got warnAfterMs=${warnAfterMs}, timeoutMs=${timeoutMs})`
    );
  }
  if (warnAfterMs >= timeoutMs) {
    throw new InvalidResourceDeadlineError(
      `withResourceDeadline: warnAfterMs (${warnAfterMs}ms) must be less than timeoutMs (${timeoutMs}ms)`
    );
  }
}

export async function withResourceDeadline<T>(
  operation: () => Promise<T>,
  opts: ResourceDeadlineOptions
): Promise<T> {
  validateOptions(opts);

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    const expiry = new AbortController();
    let warned = false;
    let warnTimer: NodeJS.Timeout | undefined;
    let timeoutTimer: NodeJS.Timeout | undefined;
    let elapsedBeforePause = 0;
    let runningSince = Date.now();
    let pauses = 0;
    const elapsed = (): number => elapsedBeforePause + (pauses > 0 ? 0 : Date.now() - runningSince);

    const cleanup = (): void => {
      if (warnTimer !== undefined) clearTimeout(warnTimer);
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
      warnTimer = undefined;
      timeoutTimer = undefined;
    };

    const arm = (): void => {
      if (opts.onWarn && !warned) {
        warnTimer = setTimeout(
          () => {
            if (settled) return;
            warned = true;
            try {
              opts.onWarn!(elapsed());
            } catch {
              // onWarn is best-effort UX — never let it sink the operation.
            }
          },
          Math.max(0, opts.warnAfterMs - elapsed())
        );
      }
      timeoutTimer = setTimeout(
        () => {
          if (settled) return;
          settled = true;
          timedOut = true;
          cleanup();
          reject(opts.onTimeout(elapsed()));
          expiry.abort();
        },
        Math.max(0, opts.timeoutMs - elapsed())
      );
    };
    arm();
    // Timers must stay ref'd: otherwise a stuck operation lets the process exit 0 with the stack
    // lock held.

    const outer = activeDeadline();
    const signal =
      outer === undefined ? expiry.signal : AbortSignal.any([expiry.signal, outer.signal]);
    const control: DeadlineControl = {
      signal,
      pause: () => {
        pauses += 1;
        if (pauses === 1) {
          elapsedBeforePause += Date.now() - runningSince;
          cleanup();
        }
        outer?.pause();
      },
      resume: () => {
        if (pauses === 0) return;
        pauses -= 1;
        if (pauses === 0) {
          runningSince = Date.now();
          if (!settled) arm();
        }
        outer?.resume();
      },
      expired: () => timedOut || (outer?.expired() ?? false),
      remainingMs: () =>
        Math.min(
          timedOut
            ? 0
            : settled
              ? Number.POSITIVE_INFINITY
              : Math.max(0, opts.timeoutMs - elapsed()),
          outer?.remainingMs() ?? Number.POSITIVE_INFINITY
        ),
    };

    Promise.resolve()
      .then(() => deadlineScope.run(control, operation))
      .then(
        (value) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(value);
        },
        (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        }
      );
  });
}

interface DeadlineControl {
  pause(): void;
  resume(): void;
  expired(): boolean;
  remainingMs(): number;
  readonly signal: AbortSignal;
}

const deadlineScope = new AsyncLocalStorage<DeadlineControl>();

interface SwapExemption {
  base: DeadlineControl | undefined;
  exempt: boolean;
}
const swapExemption = new AsyncLocalStorage<SwapExemption>();

function activeDeadline(): DeadlineControl | undefined {
  const control = deadlineScope.getStore();
  const cell = swapExemption.getStore();
  if (cell?.exempt === true && control === cell.base) return undefined;
  return control;
}

/**
 * Deferred `--no-wait` waits run in the deferring operation's async context, whose deadline must
 * not bound them.
 */
export function outsideEnclosingDeadlines<T>(fn: () => T): T {
  return deadlineScope.exit(fn);
}

export async function whileEnclosingDeadlinesPaused<T>(fn: () => Promise<T>): Promise<T> {
  const control = activeDeadline();
  if (control === undefined) return fn();
  control.pause();
  try {
    return await fn();
  } finally {
    control.resume();
  }
}

export function enclosingDeadlineExpired(): boolean {
  if (keepGoingScope.getStore() === true) return false;
  return activeDeadline()?.expired() ?? false;
}

/**
 * The deadline does not cancel the operation, so waits made while a guard is lowered must be
 * bounded by this.
 */
export function enclosingDeadlineRemainingMs(): number {
  const control = activeDeadline();
  if (control === undefined) return Number.POSITIVE_INFINITY;
  if (keepGoingScope.getStore() === true && control.expired()) return Number.POSITIVE_INFINITY;
  return control.remainingMs();
}

const keepGoingScope = new AsyncLocalStorage<true>();

export function continueAfterDeadline<T>(fn: () => T): T {
  return keepGoingScope.run(true, fn);
}

export interface DeadlineSwap<T> {
  what: string;
  /**
   * Call `accepted()` right after AWS takes the write that must not be left half done; returning
   * without it means nothing changed.
   */
  first: (accepted: () => void) => Promise<T>;
  /** A wait confirming the final write belongs after the swap, under the deadline and Ctrl-C. */
  second: (first: T, accepted: () => void) => Promise<unknown>;
  recover?: (error: unknown) => Promise<void>;
  callerFinishes?: boolean;
}

export async function runSwap<T>(swap: DeadlineSwap<T>): Promise<T> {
  throwIfDeadlineExpired();
  const watch = startInterruptWatch(swap.what);
  try {
    if (watch.isInterrupted()) throw watch.onInterrupted();
    const outer = swapExemption.getStore();
    const cell: SwapExemption = {
      base: deadlineScope.getStore(),
      exempt: outer?.exempt === true && outer.base === deadlineScope.getStore(),
    };
    const value = await swapExemption.run(cell, async () => {
      let accepted = false;
      const recover = async (error: unknown): Promise<never> => {
        const put = swap.recover;
        if (put !== undefined) await deferInterrupts(() => put(error));
        throw error;
      };
      let first: T;
      try {
        first = await swap.first(() => {
          accepted = true;
          cell.exempt = true;
        });
      } catch (error) {
        if (!accepted) throw error;
        return recover(error);
      }
      if (!accepted) {
        if (watch.isInterrupted()) throw watch.onInterrupted();
        throwIfDeadlineExpired();
        let secondAccepted = false;
        try {
          await swap.second(first, () => {
            secondAccepted = true;
            cell.exempt = true;
          });
        } catch (error) {
          if (!secondAccepted) throw error;
          return recover(error);
        }
        return first;
      }
      if (watch.isInterrupted() && swap.recover !== undefined) {
        return recover(watch.onInterrupted());
      }
      try {
        await deferInterrupts(() => swap.second(first, () => undefined));
      } catch (error) {
        return recover(error);
      }
      return first;
    });
    if (swap.callerFinishes !== true) finishSwap(swap.what);
    return value;
  } finally {
    watch.dispose();
  }
}

export function swapDeadlinePassed(): boolean {
  return swapExemption.getStore()?.base?.expired() ?? false;
}

export async function finishCallerSwap(what: string, step: () => Promise<void>): Promise<void> {
  const cell: SwapExemption = { base: deadlineScope.getStore(), exempt: true };
  await swapExemption.run(cell, () => deferInterrupts(step));
  finishSwap(what);
}

export function finishSwap(what: string): void {
  const watch = startInterruptWatch(what);
  try {
    if (watch.isInterrupted()) throw watch.onInterrupted();
  } finally {
    watch.dispose();
  }
  throwIfDeadlineExpired();
}

/**
 * A loop retrying an AWS refusal rethrows that refusal (not-gone, non-retryable) instead of this
 * error.
 */
export class ResourceDeadlineStoppedError extends Error {
  constructor() {
    super('stopped waiting: the --resource-timeout of this operation has already passed');
    this.name = 'ResourceDeadlineStoppedError';
    markNotGone(this);
    markNonRetryable(this);
  }
}

export function isResourceDeadlineStop(error: unknown): boolean {
  const seen = new Set<unknown>();
  for (let e = error; e instanceof Error && !seen.has(e); e = e.cause) {
    seen.add(e);
    if (e instanceof ResourceDeadlineStoppedError) return true;
  }
  return false;
}

const plainSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function deadlineSleep(
  ms: number,
  sleep: (ms: number) => Promise<void> = plainSleep
): Promise<void> {
  if (enclosingDeadlineExpired()) throw new ResourceDeadlineStoppedError();
  let left = ms;
  do {
    // At least 1 ms, so a deadline whose timer has not yet run cannot cause a busy loop.
    const step = left > 0 ? Math.min(left, Math.max(1, enclosingDeadlineRemainingMs())) : left;
    await sleep(step);
    if (enclosingDeadlineExpired()) throw new ResourceDeadlineStoppedError();
    left -= step;
  } while (left > 0);
}

export async function deadlineRetrySleep(
  ms: number,
  lastError: unknown,
  sleep?: (ms: number) => Promise<void>
): Promise<void> {
  try {
    await deadlineSleep(ms, sleep);
  } catch (error) {
    if (error instanceof ResourceDeadlineStoppedError && lastError instanceof Error) {
      throw markNonRetryable(markNotGone(lastError));
    }
    throw error;
  }
}

export function throwIfDeadlineExpired(lastError?: unknown): void {
  if (!enclosingDeadlineExpired()) return;
  if (lastError instanceof Error) throw markNonRetryable(markNotGone(lastError));
  throw new ResourceDeadlineStoppedError();
}

/**
 * The SDK checks abort only before each sleep, so wrap `send` to block a poll after the deadline;
 * use for every SDK waiter.
 */
export function deadlineWaiterConfig<
  C extends { send: (...args: never[]) => unknown },
  T extends { client: C },
>(config: T, signal?: AbortSignal): T & { abortSignal?: AbortSignal } {
  const client = config.client;
  // Child object, not a Proxy: a read-only own `send` (observingLambdaClient) would make a Proxy
  // `get` throw.
  const send = client.send.bind(client) as (...args: never[]) => unknown;
  const guarded = Object.create(client) as C;
  // A waiter reads any unknown error as "poll again", so only an abort ends it early.
  const expired = new AbortController();
  Object.defineProperty(guarded, 'send', {
    value: async (...args: never[]): Promise<unknown> => {
      if (enclosingDeadlineExpired()) throw new ResourceDeadlineStoppedError();
      try {
        return await send(...args);
      } catch (error) {
        if (isExpiredCredentialsError(error)) expired.abort();
        throw error;
      }
    },
  });
  const outer = withEnclosingDeadlineSignal(signal);
  return {
    ...config,
    client: guarded,
    abortSignal: outer === undefined ? expired.signal : AbortSignal.any([outer, expired.signal]),
  };
}

export function enclosingDeadlineSignal(): AbortSignal | undefined {
  if (keepGoingScope.getStore() === true) return undefined;
  return activeDeadline()?.signal;
}

export function withEnclosingDeadlineSignal(signal?: AbortSignal): AbortSignal | undefined {
  const deadline = enclosingDeadlineSignal();
  if (deadline === undefined) return signal;
  return signal === undefined ? deadline : AbortSignal.any([signal, deadline]);
}

export function deadlineAbortOption(signal?: AbortSignal): { abortSignal?: AbortSignal } {
  const joined = withEnclosingDeadlineSignal(signal);
  return joined === undefined ? {} : { abortSignal: joined };
}

export function rethrowIfDeadlineStopped(error: unknown): void {
  if (!enclosingDeadlineExpired()) return;
  if (error instanceof Error) throw markNotGone(error);
  throw new ResourceDeadlineStoppedError();
}

export const DEADLINE_RETRY_MARGIN_MS = 1_000;

export function deadlineAllowsRetryAfter(ms: number): boolean {
  return (
    !enclosingDeadlineExpired() && enclosingDeadlineRemainingMs() > ms + DEADLINE_RETRY_MARGIN_MS
  );
}

export async function sleepUntil(endMs: number): Promise<void> {
  const ms = endMs - Date.now();
  if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms));
}

export async function sleepWithinDeadline(
  ms: number,
  sleep: (ms: number) => Promise<void> = (t) => new Promise((resolve) => setTimeout(resolve, t))
): Promise<boolean> {
  try {
    await deadlineSleep(ms, sleep);
    return true;
  } catch (error) {
    if (error instanceof ResourceDeadlineStoppedError) return false;
    throw error;
  }
}
