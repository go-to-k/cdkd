import { throwIfDeadlineExpired } from '../../deployment/resource-deadline.js';
import { safeMsg } from '../../utils/display-safe.js';
import type { CloudControlProvider } from '../cloud-control-provider.js';
import { startInterruptWatch } from '../interrupt-watch.js';
import { runningOperationToken } from '../running-operation-token.js';
import { CloudControlOperationFailedError } from './shared.js';
import { operationOnSameObject } from './wait.js';

/** Each wait ends one operation; another caller can start the next. */
export const MAX_RUNNING_OPERATION_WAITS = 3;

export interface RunningOperationTarget {
  readonly logicalId: string;
  readonly resourceType: string;
  readonly operation: 'UPDATE' | 'DELETE';
}

/**
 * Waits out the operation `error` names, such as the update of a deploy that was force-quit.
 * `ended`: the refused request can be sent again, whatever the result. `deleted`: it deleted the
 * resource, so whatever holds the identifier now is another one. Throws after Ctrl-C, so no caller
 * goes on without the wait.
 */
export async function awaitRunningOperation(
  provider: CloudControlProvider,
  error: unknown,
  { logicalId, resourceType, operation }: RunningOperationTarget
): Promise<'ended' | 'deleted' | undefined> {
  const token = runningOperationToken(error);
  if (token === undefined) return undefined;
  const verb = operation === 'UPDATE' ? 'update' : 'delete';
  const watch = startInterruptWatch(
    `waiting for the running operation on ${logicalId} before its ${verb}`
  );
  try {
    if (watch.isInterrupted()) throw watch.onInterrupted();
    const running = await operationOnSameObject(provider, token);
    if (running === undefined) return undefined;
    provider.logger.info(
      safeMsg`  ${logicalId} (${resourceType}): another Cloud Control operation still runs on it, ` +
        safeMsg`such as one an interrupted run started; waiting for it to end before the ${verb}`
    );
    await provider.waitForOperation(
      token,
      logicalId,
      operation,
      resourceType,
      undefined,
      false,
      watch
    );
    if (watch.isInterrupted()) throw watch.onInterrupted();
    return running === 'DELETE' ? 'deleted' : 'ended';
  } catch (ended) {
    if (watch.isInterrupted()) throw watch.onInterrupted();
    return ended instanceof CloudControlOperationFailedError ||
      (ended as { ccOperationCancelled?: unknown } | null)?.ccOperationCancelled === true
      ? 'ended'
      : undefined;
  } finally {
    watch.dispose();
  }
}

export interface RunningOperationWaits {
  count: number;
  /** The operation waited out deleted the resource. */
  deleted?: boolean;
  /** Why `onEnded` ended the sends. */
  stop?: unknown;
  /** A throw ends the sends. */
  readonly onEnded?: () => Promise<void>;
}

/** `waits` is shared by every send of one update, or a retry around this starts the count again. */
export async function sendPastRunningOperation<T>(
  provider: CloudControlProvider,
  attempt: () => Promise<T>,
  target: RunningOperationTarget,
  waits: RunningOperationWaits = { count: 0 }
): Promise<T> {
  let refusal: unknown;
  for (;;) {
    throwIfDeadlineExpired(refusal);
    try {
      return await attempt();
    } catch (error) {
      if (waits.count >= MAX_RUNNING_OPERATION_WAITS) throw error;
      const outcome = await awaitRunningOperation(provider, error, target);
      if (outcome === 'deleted') waits.deleted = true;
      if (outcome !== 'ended') throw error;
      waits.count++;
      try {
        await waits.onEnded?.();
      } catch (stop) {
        waits.stop = stop;
        throw stop;
      }
      refusal = error;
    }
  }
}
