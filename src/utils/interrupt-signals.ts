import { CdkdError } from './error-handler.js';
import { pasteableCommand } from './pasteable-command.js';
import {
  beginCommandInterruptScope,
  endCommandInterruptScope,
  isInterruptWatchSigintListener,
} from '../provisioning/interrupt-watch.js';

/** These listeners must never exit, and do not count as a graceful owner. */
const postCleanupListeners = new WeakSet<(...args: unknown[]) => void>();

export function prependPostCleanupSigintListener(listener: () => void): () => void {
  postCleanupListeners.add(listener);
  process.prependListener('SIGINT', listener);
  return () => {
    process.removeListener('SIGINT', listener);
  };
}

// Graceful interrupt handling listens on SIGINT only; an unhandled SIGTERM skips every `finally`
// and strands the stack lock.
export function forwardSigtermToSigint(): () => void {
  // Resets the sticky interrupt latch, so call only at command start. Commands without a shutdown
  // path (drift) must not call this.
  beginCommandInterruptScope();
  try {
    return installSigtermForwarder();
  } catch (error) {
    endCommandInterruptScope();
    throw error;
  }
}

function installSigtermForwarder(): () => void {
  const handler = (): void => {
    if (process.listeners('SIGINT').every((l) => isInterruptWatchSigintListener(l))) {
      // Lock-taking commands must register SIGINT before acquiring the lock, so this exit never
      // strands one.
      process.exit(143);
    }
    process.emit('SIGINT', 'SIGINT');
  };
  process.on('SIGTERM', handler);
  return (): void => {
    process.removeListener('SIGTERM', handler);
    // Also removes the watch's shared SIGINT listener: safe only at command end, never between two
    // waits.
    endCommandInterruptScope();
  };
}

export const QUESTION_INTERRUPTED = 'QUESTION_INTERRUPTED';

/** Ctrl-C at a question: neither a yes nor a no. */
export function isInterruptedQuestion(error: unknown): boolean {
  return error instanceof CdkdError && error.code === QUESTION_INTERRUPTED;
}

/** A question's own listeners: they end the question, and own no run. */
export const questionListeners = new WeakSet<(...args: unknown[]) => void>();

export interface CommandInterruptWatch {
  interrupted(): boolean;
  runStack<T>(fn: () => Promise<T>): Promise<T>;
  dispose(): void;
}

/**
 * Dispose only in the command's outermost `finally`: no runner handler covers the gaps between
 * stacks.
 */
export function watchCommandInterrupt(opts: { command: string }): CommandInterruptWatch {
  let interrupted = false;
  function markInterrupted(): void {
    interrupted = true;
  }
  let stacksInFlight = 0;

  /**
   * interrupt-watch's shared handler is a latch, not a graceful owner: deferring to it swallows
   * the signal.
   */
  function gracefulOwnerArmed(): boolean {
    return process
      .listeners('SIGINT')
      .some(
        (l) =>
          l !== handler &&
          !postCleanupListeners.has(l as (...args: unknown[]) => void) &&
          !questionListeners.has(l as (...args: unknown[]) => void) &&
          !isInterruptWatchSigintListener(l)
      );
  }

  const handler = (): void => {
    if (stacksInFlight > 0 && gracefulOwnerArmed()) {
      markInterrupted();
      return;
    }
    if (interrupted) {
      // Keep the unlock hint: a failed lock release in destroy-runner only warns, so the lock can
      // still be live. No stack context exists here, hence the placeholder.
      process.stderr.write(
        '\nForce-quit.\n' +
          `If the next run reports a stack lock, release it with: ${pasteableCommand('cdkd force-unlock', [{ hole: 'stack-name' }]).command}\n`
      );
      process.exit(130);
    }
    markInterrupted();
    if (stacksInFlight > 0) {
      // The runner has not armed its handler and would never see this signal, deleting the stack
      // anyway: exit.
      process.stderr.write(
        `\nInterrupted before ${opts.command} armed its per-stack teardown — ` +
          `quitting now. No delete was issued for this stack; on a multi-stack run, ` +
          `stacks processed earlier are already destroyed.\n` +
          `If the next run reports a stack lock, release it with: ${pasteableCommand('cdkd force-unlock', [{ hole: 'stack-name' }]).command}\n`
      );
      process.exit(130);
    }
    process.stderr.write(
      `\nInterrupted — ${opts.command} will stop before starting another stack ` +
        `(press Ctrl-C again to force-quit)...\n`
    );
  };

  process.on('SIGINT', handler);

  return {
    interrupted: (): boolean => interrupted,
    async runStack<T>(fn: () => Promise<T>): Promise<T> {
      stacksInFlight += 1;
      try {
        return await fn();
      } finally {
        stacksInFlight -= 1;
      }
    },
    dispose: (): void => {
      process.removeListener('SIGINT', handler);
    },
  };
}
