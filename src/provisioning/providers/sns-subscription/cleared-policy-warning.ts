import { safeMsg } from '../../../utils/display-safe.js';
import {
  isRetryableTransientError,
  retryClassificationText,
} from '../../../deployment/retryable-errors.js';

/**
 * Warn that a failed `update()` left a subscription's `FilterPolicy` cleared
 * (go-to-k/cdkd#7715): a pending subscription's policy-and-scope change clears
 * the held policy first, and a later call of the plan failed before the new
 * one was set.
 *
 * Not for a failure the engine retries: `withRetry` classifies the error the
 * provider throws with this same classifier, and a retry that succeeds sets
 * the policy. Worded for both outcomes: an automatic rollback restores the
 * previous policy, a re-run sets the new one. Fixed text plus the logical id:
 * no AWS text, no policy value.
 */
export function warnIfPolicyLeftCleared(
  warn: (message: string) => void,
  failure: Error,
  logicalId: string,
  policyCleared: boolean
): void {
  if (!policyCleared || isRetryableTransientError(failure, retryClassificationText(failure)))
    return;
  warn(
    safeMsg`SNS subscription ${logicalId}: its FilterPolicy was cleared and the new one was not set, so it filters nothing until the subscription is updated again (a rollback restores the previous policy, a re-run sets the new one)`
  );
}
