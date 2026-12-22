import { CdkdError } from './error-handler.js';

/**
 * Holds SIGINT/SIGTERM so state writes finish and locks are released; a second signal is
 * deliberately not escalated.
 */
export async function withDeferredInterrupts<T>(
  fn: () => Promise<T>,
  onDeferred: (signal: NodeJS.Signals) => void
): Promise<T> {
  let held: NodeJS.Signals | undefined;
  const hold = (signal: NodeJS.Signals): void => {
    if (held === undefined) {
      held = signal;
      onDeferred(signal);
    }
  };
  process.on('SIGINT', hold);
  process.on('SIGTERM', hold);
  let result: T;
  try {
    result = await fn();
  } finally {
    process.removeListener('SIGINT', hold);
    process.removeListener('SIGTERM', hold);
  }
  if (held !== undefined) {
    throw new CdkdError(
      `Interrupted (${held}) after the state writes finished; they are complete.`,
      'INTERRUPTED'
    );
  }
  return result;
}
