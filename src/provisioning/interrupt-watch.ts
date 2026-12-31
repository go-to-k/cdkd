/**
 * Interrupt state is per wait, never on a provider: providers are singletons shared across
 * resources.
 */

/**
 * Keep this class distinct: the deploy engine treats a bare Error as a resource failure and rolls
 * back the stack. setPrototypeOf keeps instanceof working.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { markNonRetryable } from '../deployment/retryable-errors/marks.js';
import { pasteableCommand } from '../utils/pasteable-command.js';

export class InterruptedWaitError extends Error {
  constructor(what: string, cause: 'user' | 'sibling-failure' = 'user') {
    super(
      cause === 'user'
        ? `${what} interrupted by user (SIGINT)`
        : `${what} aborted after another resource failed`
    );
    this.name = 'InterruptedWaitError';
    Object.setPrototypeOf(this, InterruptedWaitError.prototype);
    // A wrapper's text can hold a transient pattern, in a logical id for one.
    markNonRetryable(this);
  }
}

/** For a recorded message, whose cause chain is gone. */
export function isInterruptedWaitMessage(message: string): boolean {
  return / interrupted by user \(SIGINT\)| aborted after another resource failed/.test(message);
}

/** Bounded by a visited set, not depth: nested stacks add a cause hop per level. */
export function isInterruptedWaitError(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current !== undefined && current !== null) {
    if (current instanceof InterruptedWaitError) return true;
    if (!(current instanceof Error)) return false;
    if (seen.has(current)) return false;
    seen.add(current);
    current = current.cause;
  }
  return false;
}

export interface InterruptWatch {
  isInterrupted: () => boolean;
  onInterrupted: () => InterruptedWaitError;
  dispose: () => void;
}

const liveWatches = new Set<{ interrupted: boolean }>();
let sharedSigintHandler: (() => void) | undefined;
let sigintLatched = false;

export const interruptWatchTestSeam: {
  commandOwnsInterrupts?: () => boolean;
  forceQuit?: (code: number) => void;
} = {};

/** A counter, not a boolean: a nested scope must not disarm or unlatch the outer one. */
let commandInterruptScopeDepth = 0;

function commandOwnsInterrupts(): boolean {
  const override = interruptWatchTestSeam.commandOwnsInterrupts;
  if (override !== undefined) return override();
  return commandInterruptScopeDepth > 0;
}

/**
 * Arm only when the command owns interrupts: any SIGINT listener disables Node's default
 * terminate. Re-check on every watch; never latch "unarmed".
 */
function armSharedSigintHandler(): void {
  if (sharedSigintHandler !== undefined) return;
  if (!commandOwnsInterrupts()) return;
  const handler = (): void => {
    sigintLatched = true;
    for (const live of liveWatches) live.interrupted = true;
    const others = process.listeners('SIGINT').filter((l) => l !== handler);
    if (others.length === 0) {
      // Keep the placeholder: with no command context, invented defaults would name a different
      // lock.
      process.stderr.write(
        '\nInterrupted.\n' +
          `If the next run reports a stack lock, release it with: ${pasteableCommand('cdkd force-unlock', [{ hole: 'stack-name' }]).command}\n`
      );
      (interruptWatchTestSeam.forceQuit ?? ((code: number) => process.exit(code)))(130);
    }
  };
  sharedSigintHandler = handler;
  process.on('SIGINT', handler);
}

export function startInterruptWatch(what: string): InterruptWatch {
  armSharedSigintHandler();
  // Inside `deferInterrupts` the watch never fires: the latch stays set for
  // the first watch after the scope.
  const deferred = deferredScope.getStore() === true;
  const state = { interrupted: !deferred && sigintLatched };
  if (!deferred) liveWatches.add(state);
  let disposed = false;
  return {
    isInterrupted: () => state.interrupted,
    onInterrupted: () => new InterruptedWaitError(what),
    dispose: (): void => {
      if (disposed) return;
      disposed = true;
      liveWatches.delete(state);
    },
  };
}

/** For a wait that keeps no watch: ends it when it would poll on after a Ctrl-C. */
export function endWaitIfInterrupted(what: string): void {
  const watch = startInterruptWatch(what);
  watch.dispose();
  if (watch.isInterrupted()) throw watch.onInterrupted();
}

const deferredScope = new AsyncLocalStorage<true>();

/**
 * Run `fn` with Ctrl-C deferred (go-to-k/cdkd#8837): every watch started
 * inside answers not-interrupted, so a change AWS already took runs to its end
 * (each wait still under its own cap), and the latch, which this leaves alone,
 * reaches the first watch after. Only `runSwap`'s second half and recovery
 * call it; a fence refuses any other caller. A second Ctrl-C reaches the
 * handler as before.
 */
export function deferInterrupts<T>(fn: () => T): T {
  return deferredScope.run(true, fn);
}

/** Never call from dispose(): the latch must stay set across sequential waits. */
export function resetInterruptWatchLatch(): void {
  sigintLatched = false;
  for (const live of liveWatches) live.interrupted = false;
}

export function beginCommandInterruptScope(): void {
  commandInterruptScopeDepth += 1;
  if (commandInterruptScopeDepth !== 1) return;
  resetInterruptWatchLatch();
  // Armed at scope entry, not at the first wait: a Ctrl-C before any wait must still latch.
  armSharedSigintHandler();
}

export function endCommandInterruptScope(): void {
  commandInterruptScopeDepth = Math.max(0, commandInterruptScopeDepth - 1);
  if (commandInterruptScopeDepth > 0) return;
  if (sharedSigintHandler !== undefined) {
    process.removeListener('SIGINT', sharedSigintHandler);
    sharedSigintHandler = undefined;
  }
  resetInterruptWatchLatch();
}

export function interruptWatchListenerCount(): number {
  return sharedSigintHandler === undefined ? 0 : 1;
}

export function isInterruptWatchSigintListener(listener: unknown): boolean {
  return sharedSigintHandler !== undefined && listener === sharedSigintHandler;
}

export function disarmInterruptWatchForTests(): void {
  commandInterruptScopeDepth = 0;
  endCommandInterruptScope();
  liveWatches.clear();
}
