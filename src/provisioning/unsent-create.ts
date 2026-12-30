import { hasUnansweredCreate } from '../deployment/create-token-scope.js';
import { getPriorAttempts, markRefusedBeforeApplying } from '../deployment/prior-attempt-scope.js';
import { markNonRetryable } from '../deployment/retryable-errors/marks.js';
import { createRestoresDeleted, deployStopCause } from './deferred-readiness.js';
import { InterruptedWaitError, type InterruptWatch } from './interrupt-watch.js';

export function mayHaveLanded(logicalId: string): boolean {
  return getPriorAttempts(logicalId)?.possiblyLanded() === true || hasUnansweredCreate(logicalId);
}

/** After an earlier attempt that may have landed, the failure must still be journaled. */
export function unsent(logicalId: string, error: Error): Error {
  return markNonRetryable(mayHaveLanded(logicalId) ? error : markRefusedBeforeApplying(error));
}

/** Throws once the deploy stopped. Call it only while this attempt has nothing at AWS. */
export function createStopCheck(
  logicalId: string,
  resourceType: string,
  what: string,
  watch: InterruptWatch
): () => void {
  return () => {
    const cause = watch.isInterrupted() ? 'user' : deployStopCause(logicalId, resourceType);
    if (cause === undefined) return;
    throw stoppedError(logicalId, what, cause);
  };
}

/** For a create about to be sent. A rollback's re-create runs outside the deploy, and goes. */
export function throwIfDeployStopped(logicalId: string, resourceType: string, what: string): void {
  const cause = deployStopCause(logicalId, resourceType);
  if (cause === undefined || createRestoresDeleted(logicalId, resourceType)) return;
  throw stoppedError(logicalId, what, cause);
}

function stoppedError(logicalId: string, what: string, cause: 'user' | 'sibling-failure'): Error {
  // This rejection can surface before the failure that caused it. As an InterruptedWaitError it
  // would then make the stack skip its rollback.
  const stop = new InterruptedWaitError(what, cause);
  return unsent(logicalId, cause === 'user' ? stop : new Error(stop.message));
}
