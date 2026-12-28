import { deadlineAllowsRetryAfter } from '../../../deployment/resource-deadline.js';
import { isThrottleRefusal } from '../../../deployment/retryable-errors.js';

const REFUSAL_RETRIES = 3;
const FIRST_DELAY_MS = 5_000;
const THROTTLE_MAX_DELAY_MS = 20_000;
/**
 * AWS accepts only a few writes a second for some types, so a wide stack waits its turn. Counts
 * the waits, not the attempts: a delete that ran long before its throttle keeps its retries.
 */
export const THROTTLED_DELETE_BUDGET_MS = 600_000;
const INTERRUPT_POLL_MS = 500;

export interface DeleteAttemptVerdict {
  readonly final: boolean;
  /** The deadline alone ended the retries. */
  readonly outOfTime: boolean;
  readonly throttled: boolean;
  /** AWS refused the delete, so its text must never read as "already deleted". */
  readonly stillThere: boolean;
  readonly delayMs: number;
  readonly endMs: number;
}

export interface DeleteAttempt {
  /** Memoized: a `--remove-protection` compensation and the loop must act on one answer. */
  judge(error: unknown): DeleteAttemptVerdict;
  asked(): boolean;
}

export function deleteRetryBudget(options: {
  retries: boolean;
  interrupted: () => boolean;
  random?: () => number;
}): { nextAttempt: () => DeleteAttempt } {
  const { retries, interrupted, random = Math.random } = options;
  let refusals = 0;
  let throttles = 0;
  let throttleWaitMs = 0;
  let waitedOnThrottle = false;

  const verdictFor = (error: unknown, afterInterrupt: boolean): DeleteAttemptVerdict => {
    const throttled = isThrottleRefusal(error);
    waitedOnThrottle = throttled;
    const now = Date.now();
    let delayMs: number;
    let spent: boolean;
    if (throttled) {
      const ceiling = Math.min(FIRST_DELAY_MS * 2 ** throttles++, THROTTLE_MAX_DELAY_MS);
      delayMs = Math.round(ceiling / 2 + (random() * ceiling) / 2);
      throttleWaitMs += delayMs;
      spent = throttleWaitMs > THROTTLED_DELETE_BUDGET_MS || interrupted();
    } else {
      delayMs = FIRST_DELAY_MS * 2 ** refusals;
      spent = refusals++ >= REFUSAL_RETRIES || afterInterrupt;
    }
    const outOfTime = retries && !spent && !deadlineAllowsRetryAfter(delayMs);
    return {
      final: !retries || spent || outOfTime,
      outOfTime,
      throttled,
      stillThere: throttled || afterInterrupt,
      delayMs,
      endMs: now + delayMs,
    };
  };

  return {
    nextAttempt: () => {
      let verdict: DeleteAttemptVerdict | undefined;
      // Ctrl-C during a throttled wait leaves only the attempt owed to a compensation.
      const afterInterrupt = waitedOnThrottle && interrupted();
      return {
        judge: (error) => (verdict ??= verdictFor(error, afterInterrupt)),
        asked: () => verdict !== undefined,
      };
    },
  };
}

export async function sleepUntilOrInterrupted(
  endMs: number,
  interrupted: () => boolean
): Promise<void> {
  for (let left = endMs - Date.now(); left > 0 && !interrupted(); left = endMs - Date.now()) {
    await new Promise((resolve) => setTimeout(resolve, Math.min(left, INTERRUPT_POLL_MS)));
  }
}
