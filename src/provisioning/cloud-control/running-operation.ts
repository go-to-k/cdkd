import { GetResourceRequestStatusCommand } from '@aws-sdk/client-cloudcontrol';
import { throwIfDeadlineExpired } from '../../deployment/resource-deadline.js';
import { safeMsg } from '../../utils/display-safe.js';
import type { CloudControlProvider } from '../cloud-control-provider.js';
import { startInterruptWatch } from '../interrupt-watch.js';
import { runningOperationToken } from '../running-operation-token.js';
import { CloudControlOperationFailedError } from './shared.js';

/** Each wait ends one operation; another caller can start the next. */
export const MAX_RUNNING_OPERATION_WAITS = 3;

export interface RunningOperationTarget {
  readonly logicalId: string;
  readonly resourceType: string;
  readonly operation: 'UPDATE' | 'DELETE';
}

/** After a create, the identifier names an object cdkd never recorded. */
async function endsWithSameObject(provider: CloudControlProvider, token: string): Promise<boolean> {
  try {
    const { ProgressEvent } = await provider.cloudControlClient.send(
      new GetResourceRequestStatusCommand({ RequestToken: token })
    );
    return ProgressEvent?.Operation === 'UPDATE' || ProgressEvent?.Operation === 'DELETE';
  } catch {
    return false;
  }
}

/**
 * Waits out the operation `error` names, such as the update of a deploy that was force-quit.
 * `true` once it ended, whatever its result: the refused request can be sent again.
 */
export async function awaitRunningOperation(
  provider: CloudControlProvider,
  error: unknown,
  { logicalId, resourceType, operation }: RunningOperationTarget
): Promise<boolean> {
  const token = runningOperationToken(error);
  if (token === undefined) return false;
  const verb = operation === 'UPDATE' ? 'update' : 'delete';
  const watch = startInterruptWatch(
    `waiting for the running operation on ${logicalId} before its ${verb}`
  );
  try {
    if (watch.isInterrupted() || !(await endsWithSameObject(provider, token))) return false;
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
    return !watch.isInterrupted();
  } catch (ended) {
    return (
      !watch.isInterrupted() &&
      (ended instanceof CloudControlOperationFailedError ||
        (ended as { ccOperationCancelled?: unknown } | null)?.ccOperationCancelled === true)
    );
  } finally {
    watch.dispose();
  }
}

export interface RunningOperationWaits {
  count: number;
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
      if (!(await awaitRunningOperation(provider, error, target))) throw error;
      waits.count++;
      await waits.onEnded?.();
      refusal = error;
    }
  }
}
