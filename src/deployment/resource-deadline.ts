import { AsyncLocalStorage } from 'node:async_hooks';
import { deferInterrupts, startInterruptWatch } from '../provisioning/interrupt-watch.js';
import { markNotGone } from '../provisioning/not-gone.js';
import { markNonRetryable } from './retryable-errors/marks.js';

/**
 * Per-resource wall-clock deadline + warn timer for provider operations.
 *
 * Wraps a single provider call (CREATE / UPDATE / DELETE) so the deploy
 * engine can enforce `--resource-timeout` and `--resource-warn-after`
 * without each provider needing to plumb timeouts through itself.
 *
 * Mechanism:
 *   - A `setTimeout` fires `onWarn(elapsedMs)` once at `warnAfterMs`.
 *   - A `setTimeout` fires `onTimeout(elapsedMs)` once at `timeoutMs` and
 *     causes the wrapper's outer promise to reject with the error returned
 *     by `onTimeout`.
 *   - When the wrapped operation settles first, both timers are cleared
 *     and neither callback fires.
 *
 * The timers are REF'd: while the operation is pending, the timeout is what
 * guarantees the wrapper settles, so it must keep the process alive.
 *
 * Caveat: this is a `Promise.race`-style abort, not a true cancellation.
 * The underlying provider call keeps running for some additional time
 * after the timer fires — that is documented and accepted; threading
 * `AbortController` through every provider is out of scope for v1.
 * The retry loops it wraps (`withRetry`, the destroy runner's delete loop,
 * `retryWhileInUse`) ask `enclosingDeadlineExpired()` and start no NEW
 * attempt once it fired (go-to-k/cdkd#8836). Every other provider loop waits
 * through {@link deadlineSleep}, or an SDK waiter given
 * {@link enclosingDeadlineSignal}, which throws once it fired, so the loop
 * sends nothing new; a cleanup that must finish runs under
 * {@link continueAfterDeadline} (go-to-k/cdkd#8837).
 */
export interface ResourceDeadlineOptions {
  /** Milliseconds after which to fire `onWarn` once. */
  warnAfterMs: number;
  /** Milliseconds after which to abort with `onTimeout`. */
  timeoutMs: number;
  /**
   * Called once when the operation has been running longer than
   * `warnAfterMs`. Receives the elapsed milliseconds (≈ `warnAfterMs`).
   * No-op default; callers typically mutate the live renderer's task
   * label and emit a `logger.warn` line.
   */
  onWarn?: (elapsedMs: number) => void;
  /**
   * Called when the operation exceeds `timeoutMs`. Must return the
   * `Error` to reject the outer promise with. Receives elapsed
   * milliseconds (≈ `timeoutMs`).
   */
  onTimeout: (elapsedMs: number) => Error;
}

/**
 * Validation error thrown synchronously when option values are nonsensical
 * (`timeoutMs <= warnAfterMs`, non-positive, NaN). Keeps the helper safe
 * to use even in tests that pass raw numbers.
 */
export class InvalidResourceDeadlineError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidResourceDeadlineError';
  }
}

/**
 * Label the elapsed time a `--resource-warn-after` warning reports: seconds
 * below a minute (`10s`), minutes from there, with any remaining seconds
 * (`1m`, `1m30s`, `12m`), never rounded up past the time actually spent. Rounding a
 * sub-minute warn-after up to `1m` printed "updating for 1m" ahead of a
 * "timed out after 20s" line (go-to-k/cdkd#7197).
 */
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

/**
 * Run `operation` under a wall-clock deadline.
 *
 * Resolves with the operation's result if it settles within `timeoutMs`.
 * Rejects with the result of `opts.onTimeout(elapsedMs)` otherwise. If
 * the operation throws after the timeout has already fired, the timeout
 * error wins (we never overwrite the rejection with a late provider
 * error).
 */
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
    // The clock: time run before the current pause, plus the current run.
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

    // Arms both timers for what is LEFT of each budget, so a pause (an
    // operator answering a prompt inside the operation) does not count.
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
          // go-to-k/cdkd#8837: an SDK waiter given `enclosingDeadlineSignal()`
          // ends its polling here instead of running its own budget.
          expiry.abort();
        },
        Math.max(0, opts.timeoutMs - elapsed())
      );
    };
    arm();
    // Both timers stay REF'd (issue #3939): the caller is awaiting this
    // promise, and the timeout is its one guaranteed way to settle. Unref'd,
    // an operation stuck with nothing else holding the event loop let the
    // loop drain instead of timing out, so the process exited 0 mid-command
    // with the stack lock still held. Both are cleared the moment the
    // operation settles, so they never outlive it.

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
          // Settled without timing out: a late continuation is no longer
          // bounded by this deadline (go-to-k/cdkd#8837).
          timedOut
            ? 0
            : settled
              ? Number.POSITIVE_INFINITY
              : Math.max(0, opts.timeoutMs - elapsed()),
          outer?.remainingMs() ?? Number.POSITIVE_INFINITY
        ),
    };

    // Run the operation eagerly. If the timeout has already fired by the
    // time the operation settles, swallow the result silently — we have
    // already rejected the outer promise with the timeout error.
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

/** The deadline an operation runs under, as seen from inside it. */
interface DeadlineControl {
  pause(): void;
  resume(): void;
  /** Whether this deadline, or one enclosing it, has already timed out. */
  expired(): boolean;
  /** What is left of the tightest enclosing budget, in ms (0 once expired). */
  remainingMs(): number;
  /** Aborted when this deadline, or one enclosing it, times out. */
  readonly signal: AbortSignal;
}

const deadlineScope = new AsyncLocalStorage<DeadlineControl>();

/**
 * A {@link runSwap}'s exemption, flipped by its `accepted()`: from then on the
 * deadline enclosing the swap (`base`, with every deadline around it) no longer
 * bounds it. Mutable, so the rest of `first` after the write is exempt too; a
 * deadline the swap's own work opens still bounds that work.
 */
interface SwapExemption {
  base: DeadlineControl | undefined;
  exempt: boolean;
}
const swapExemption = new AsyncLocalStorage<SwapExemption>();

/** The deadline enclosing the caller, unless an accepted swap exempts it. */
function activeDeadline(): DeadlineControl | undefined {
  const control = deadlineScope.getStore();
  const cell = swapExemption.getStore();
  if (cell?.exempt === true && control === cell.base) return undefined;
  return control;
}

/**
 * Run `fn` outside every deadline enclosing the caller, so a deadline `fn`
 * opens is its own: a readiness wait `--no-wait` deferred (go-to-k/cdkd#6940)
 * runs in the async context of the operation that deferred it, whose deadline
 * settled long ago and must not bound the wait.
 */
export function outsideEnclosingDeadlines<T>(fn: () => T): T {
  return deadlineScope.exit(fn);
}

/**
 * Stop the clock of every deadline enclosing the caller while `fn` runs — an
 * operator answering a prompt inside a provider operation (a nested stack's
 * `--require-approval` question, asked inside the parent's row). Each enclosing
 * deadline resumes with the budget it had left. Outside any deadline it just
 * runs `fn`.
 */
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

/**
 * Whether a deadline enclosing the caller has already timed out. The operation
 * keeps running after its deadline fires (see the module doc), so code about to
 * start an irreversible step on its behalf asks this first.
 */
export function enclosingDeadlineExpired(): boolean {
  if (keepGoingScope.getStore() === true) return false;
  return activeDeadline()?.expired() ?? false;
}

/**
 * What is left of the tightest deadline enclosing the caller, in milliseconds:
 * `Infinity` outside any deadline, `0` once one has expired. A provider that
 * WAITS while a guard it lowered is down bounds its wait by this (issue
 * #5155): the deadline does not cancel the operation it wraps, so a wait that
 * outlives it would leave the guard down with nothing left to restore it.
 */
export function enclosingDeadlineRemainingMs(): number {
  const control = activeDeadline();
  if (control === undefined) return Number.POSITIVE_INFINITY;
  // A cleanup that must finish (`continueAfterDeadline`) is no longer bounded
  // by a deadline that already fired; before it fires, it is.
  if (keepGoingScope.getStore() === true && control.expired()) return Number.POSITIVE_INFINITY;
  return control.remainingMs();
}

const keepGoingScope = new AsyncLocalStorage<true>();

/**
 * Run `fn` as a cleanup that must FINISH even once the per-resource deadline
 * enclosing the caller has fired (go-to-k/cdkd#8837): a failed create's
 * remnant delete, the `--remove-protection` compensation's restore. Inside it,
 * after the deadline fired, `enclosingDeadlineExpired()` answers `false`,
 * `enclosingDeadlineRemainingMs()` `Infinity`, {@link deadlineSleep} sleeps
 * plainly and {@link enclosingDeadlineSignal} gives no signal, so its loops run
 * their own budgets. Before the deadline fires nothing changes.
 */
export function continueAfterDeadline<T>(fn: () => T): T {
  return keepGoingScope.run(true, fn);
}

/**
 * A change in two halves whose midpoint is worse than either end (a detach
 * then an attach, a stop then a start), run as {@link runSwap} runs it.
 */
export interface DeadlineSwap<T> {
  /** Names the swap in the interrupt error. */
  what: string;
  /**
   * The first half: its reads and retries, then its write. It calls
   * `accepted()` right after AWS took the write that must not be left half
   * done; until then it is ordinary deadline-bound work, and a throw leaves
   * nothing to put back. Returning without `accepted()` says it changed
   * nothing: `second` is then ordinary forward work.
   */
  first: (accepted: () => void) => Promise<T>;
  /**
   * What makes the change whole: the settle waits between the halves, then
   * the final write. A wait CONFIRMING that final write belongs after the
   * swap, under the deadline and Ctrl-C. After a `first` that changed
   * nothing, it runs as ordinary work; calling `accepted()` there, after a
   * write AWS took, still has a later failure run `recover`.
   */
  second: (first: T, accepted: () => void) => Promise<unknown>;
  /**
   * Puts the first half back: after an accepted `first` failed, after `second`
   * failed (once either half's write was accepted), or on Ctrl-C before
   * `second`. It warns about what it could not
   * restore; a throw of its own replaces the error it was given.
   */
  recover?: (error: unknown) => Promise<void>;
  /**
   * The caller still has a step of this change to make (one only it can
   * decide): it runs that step through {@link finishCallerSwap}, or, with
   * none left, calls {@link finishSwap}, or reports the whole change done.
   */
  callerFinishes?: boolean;
}

/**
 * Run a two-half change (go-to-k/cdkd#8837) so neither the per-resource
 * deadline nor Ctrl-C strands it at its midpoint:
 *
 * - until `first` calls `accepted()`, the swap is ordinary work: its reads,
 *   refusals and retries stop at the deadline and on Ctrl-C;
 * - from `accepted()` on, the deadline enclosing the swap no longer bounds it
 *   (each wait runs its own cap) and Ctrl-C is deferred
 *   ({@link deferInterrupts}): `second` runs whole, or `recover` once a half
 *   failed;
 * - Ctrl-C seen by then runs `recover` instead of `second` (or `second`, with
 *   no `recover`: finishing is then the only way back);
 * - the first half's refusal, or the second's, is what propagates;
 * - once the swap is whole, Ctrl-C and then the deadline are checked before
 *   the caller's next step (by the caller with `callerFinishes`). A swap run
 *   inside another swap's `second` or `recover` defers them to that swap.
 */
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
        // Nothing changed: the second half is ordinary forward work, until
        // a write of its own was accepted (then a failure is recovered).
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

/**
 * Inside a {@link runSwap}, whether the deadline enclosing the swap has
 * passed, which the exemption otherwise hides (go-to-k/cdkd#8837): a `second`
 * that can put the first half back as well as finish it picks the way back
 * once the operation is out of time. `false` outside a swap.
 */
export function swapDeadlinePassed(): boolean {
  return swapExemption.getStore()?.base?.expired() ?? false;
}

/**
 * The last step of a `callerFinishes` swap (go-to-k/cdkd#8837), run as the
 * swap's second half runs (the deadline enclosing it no longer bounds it,
 * Ctrl-C deferred), then {@link finishSwap}.
 */
export async function finishCallerSwap(what: string, step: () => Promise<void>): Promise<void> {
  const cell: SwapExemption = { base: deadlineScope.getStore(), exempt: true };
  await swapExemption.run(cell, () => deferInterrupts(step));
  finishSwap(what);
}

/**
 * The checks after a whole swap (go-to-k/cdkd#8837), before the caller's next
 * step: Ctrl-C, then the deadline.
 */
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
 * What {@link deadlineSleep} throws once the per-resource deadline enclosing
 * the caller has fired (go-to-k/cdkd#8837): the loop that slept sends nothing
 * new. The run has already reported the operation's `ResourceTimeoutError`, so
 * this error only ends the work the deadline does not cancel. Marked
 * non-retryable (no retry wrapper re-sends on it) and not-gone (no delete
 * reads it as "already deleted").
 *
 * The one rule for what a stopped loop throws: a loop retrying an AWS
 * refusal rethrows THAT refusal, marked not-gone and non-retryable ({@link deadlineRetrySleep},
 * {@link throwIfDeadlineExpired} with the error); a poll with no refusal to
 * report throws this error.
 */
export class ResourceDeadlineStoppedError extends Error {
  constructor() {
    super('stopped waiting: the --resource-timeout of this operation has already passed');
    this.name = 'ResourceDeadlineStoppedError';
    markNotGone(this);
    markNonRetryable(this);
  }
}

/**
 * Whether `error` (or an error in its `cause` chain) is the deadline stopping
 * a wait or loop with no verdict of its own, as opposed to an AWS answer that
 * arrived after the deadline fired (go-to-k/cdkd#8837).
 */
export function isResourceDeadlineStop(error: unknown): boolean {
  const seen = new Set<unknown>();
  for (let e = error; e instanceof Error && !seen.has(e); e = e.cause) {
    seen.add(e);
    if (e instanceof ResourceDeadlineStoppedError) return true;
  }
  return false;
}

const plainSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The sleep of a provider wait or retry loop under the per-resource deadline
 * (go-to-k/cdkd#8837). Outside a deadline, or with more than `ms` left of it,
 * one plain sleep of `ms`. Otherwise it sleeps no further than the deadline,
 * then throws {@link ResourceDeadlineStoppedError} once the deadline has fired
 * (or at once if it already had), so the loop stops instead of re-sending; it
 * never returns early. Inside {@link continueAfterDeadline} it never throws.
 * `sleep` is injectable for a provider's test-swappable sleep.
 */
export async function deadlineSleep(
  ms: number,
  sleep: (ms: number) => Promise<void> = plainSleep
): Promise<void> {
  if (enclosingDeadlineExpired()) throw new ResourceDeadlineStoppedError();
  let left = ms;
  do {
    // At least 1 ms: a deadline at its last millisecond whose timer has not
    // run yet must not turn this into a busy loop.
    const step = left > 0 ? Math.min(left, Math.max(1, enclosingDeadlineRemainingMs())) : left;
    await sleep(step);
    if (enclosingDeadlineExpired()) throw new ResourceDeadlineStoppedError();
    left -= step;
  } while (left > 0);
}

/**
 * {@link deadlineSleep} for a loop backing off after an AWS refusal
 * (`lastError`): once the deadline has fired it rethrows `lastError` itself,
 * marked `markNotGone` and `markNonRetryable`, so the stopped loop reports the refusal it was
 * retrying (go-to-k/cdkd#8837). A `lastError` that is not an `Error` gives
 * {@link ResourceDeadlineStoppedError}.
 */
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

/**
 * The check right before a loop's next AWS write (go-to-k/cdkd#8837): a read
 * or wait between the loop's sleep and this send may have crossed the
 * deadline. Once the deadline enclosing the caller has fired it throws
 * `lastError` marked `markNotGone` and `markNonRetryable` when given (the refusal the loop was
 * retrying), else {@link ResourceDeadlineStoppedError}. No-op otherwise, and
 * inside {@link continueAfterDeadline}.
 */
export function throwIfDeadlineExpired(lastError?: unknown): void {
  if (!enclosingDeadlineExpired()) return;
  if (lastError instanceof Error) throw markNonRetryable(markNotGone(lastError));
  throw new ResourceDeadlineStoppedError();
}

/**
 * An SDK waiter's configuration under the per-resource deadline
 * (go-to-k/cdkd#8837): `client` wrapped so the waiter's next poll is never
 * SENT once the deadline has fired (the SDK checks its abort signal only
 * before each sleep, so a poll after a sleep the deadline ended would still
 * go out), plus the deadline's `abortSignal` joined with `signal`. Use it for
 * every SDK waiter call, as its config argument.
 */
export function deadlineWaiterConfig<
  C extends { send: (...args: never[]) => unknown },
  T extends { client: C },
>(config: T, signal?: AbortSignal): T & { abortSignal?: AbortSignal } {
  const client = config.client;
  // A child object, not a Proxy: a client whose `send` is a read-only own
  // property (`observingLambdaClient`) would make a Proxy's `get` throw.
  const send = client.send.bind(client) as (...args: never[]) => unknown;
  const guarded = Object.create(client) as C;
  Object.defineProperty(guarded, 'send', {
    value: (...args: never[]): unknown => {
      if (enclosingDeadlineExpired()) return Promise.reject(new ResourceDeadlineStoppedError());
      return send(...args);
    },
  });
  return { ...config, client: guarded, ...deadlineAbortOption(signal) };
}

/**
 * An `AbortSignal` for an SDK waiter's `abortSignal` under the per-resource
 * deadline (go-to-k/cdkd#8837): aborted when the deadline enclosing the caller
 * fires, so the waiter stops polling and throws its `AbortError` (a caller
 * rethrows it `markNotGone`, never as success). `undefined` outside a deadline
 * and inside {@link continueAfterDeadline}.
 */
export function enclosingDeadlineSignal(): AbortSignal | undefined {
  if (keepGoingScope.getStore() === true) return undefined;
  return activeDeadline()?.signal;
}

/**
 * `signal` (a caller's own abort, e.g. Ctrl-C) joined with
 * {@link enclosingDeadlineSignal}: whichever fires first aborts. `undefined`
 * when neither exists.
 */
export function withEnclosingDeadlineSignal(signal?: AbortSignal): AbortSignal | undefined {
  const deadline = enclosingDeadlineSignal();
  if (deadline === undefined) return signal;
  return signal === undefined ? deadline : AbortSignal.any([signal, deadline]);
}

/**
 * An SDK waiter's `abortSignal` option under the per-resource deadline: spread
 * it into the waiter configuration (`{ client, maxWaitTime, ...deadlineAbortOption() }`).
 * Empty when there is no signal to give.
 */
export function deadlineAbortOption(signal?: AbortSignal): { abortSignal?: AbortSignal } {
  const joined = withEnclosingDeadlineSignal(signal);
  return joined === undefined ? {} : { abortSignal: joined };
}

/**
 * For the `catch` of a wait the deadline may have stopped (an SDK waiter's
 * `AbortError`, a {@link deadlineSleep} throw): once the deadline enclosing the
 * caller has fired, rethrow `error` marked `markNotGone`, so no arm below reads
 * it as success, as "already deleted", or as a soft warning to swallow.
 * No-op otherwise.
 */
export function rethrowIfDeadlineStopped(error: unknown): void {
  if (!enclosingDeadlineExpired()) return;
  if (error instanceof Error) throw markNotGone(error);
  throw new ResourceDeadlineStoppedError();
}

/**
 * Margin {@link deadlineAllowsRetryAfter} keeps between a backoff's end and the
 * deadline, so the attempt after the backoff STARTS before the deadline fires
 * even when the event loop runs late.
 */
export const DEADLINE_RETRY_MARGIN_MS = 1_000;

/**
 * Whether a retry loop under the per-resource deadline (go-to-k/cdkd#8836)
 * can back off `ms` and still start its next attempt before the deadline fires
 * ({@link DEADLINE_RETRY_MARGIN_MS} of margin). `true` outside any deadline.
 * For a loop that must tell a caller, when an attempt fails, whether a
 * re-entry follows (the `--remove-protection` compensation's final-attempt
 * question) and keep to that answer: it then sleeps to an absolute end
 * ({@link sleepUntil}) and sends the attempt it promised.
 */
export function deadlineAllowsRetryAfter(ms: number): boolean {
  return (
    !enclosingDeadlineExpired() && enclosingDeadlineRemainingMs() > ms + DEADLINE_RETRY_MARGIN_MS
  );
}

/** Sleep until the absolute time `endMs` (`Date.now()` clock); at once if past. */
export async function sleepUntil(endMs: number): Promise<void> {
  const ms = endMs - Date.now();
  if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * A retry loop's backoff under the per-resource deadline (go-to-k/cdkd#8836):
 * answers whether the loop may send another attempt. Sleeps `ms`, cut short
 * when the deadline fires first, and answers `false` once it has fired (or at
 * once if it already had); the caller then rethrows its last error, marked
 * `markNotGone`, instead of re-sending. Outside any deadline it is a plain
 * sleep answering `true`. `sleep` is injectable for a provider's
 * test-swappable sleep.
 */
export async function sleepWithinDeadline(
  ms: number,
  sleep: (ms: number) => Promise<void> = (t) => new Promise((resolve) => setTimeout(resolve, t))
): Promise<boolean> {
  try {
    // Never wakes early to re-send at once (go-to-k/cdkd#8837).
    await deadlineSleep(ms, sleep);
    return true;
  } catch (error) {
    if (error instanceof ResourceDeadlineStoppedError) return false;
    throw error;
  }
}
