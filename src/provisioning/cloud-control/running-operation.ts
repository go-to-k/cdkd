import { throwIfDeadlineExpired } from '../../deployment/resource-deadline.js';
import { MAX_CAUSE_CHAIN_DEPTH } from '../../deployment/retryable-errors/marks.js';
import { safeMsg } from '../../utils/display-safe.js';
import type { CloudControlProvider } from '../cloud-control-provider.js';
import { startInterruptWatch } from '../interrupt-watch.js';
import { CloudControlOperationFailedError } from './shared.js';

/** Each wait ends one operation; another caller can start the next. */
export const MAX_RUNNING_OPERATION_WAITS = 3;

const RUNNING_OPERATION = /Concurrent operation found\b[^\n]*?\bRequestToken ([0-9a-f-]{36})\b/i;

/** Cloud Control runs one operation per resource, and its refusal names the one that runs. */
export function runningOperationToken(error: unknown): string | undefined {
  let current: unknown = error;
  for (
    let depth = 0;
    depth < MAX_CAUSE_CHAIN_DEPTH && current !== null && typeof current === 'object';
    depth++
  ) {
    const { message, cause } = current as { message?: unknown; cause?: unknown };
    const token = typeof message === 'string' ? RUNNING_OPERATION.exec(message)?.[1] : undefined;
    if (token !== undefined) return token;
    current = cause;
  }
  return undefined;
}

export interface RunningOperationTarget {
  readonly logicalId: string;
  readonly resourceType: string;
  readonly operation: 'UPDATE' | 'DELETE';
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
    if (watch.isInterrupted()) return false;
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
    return true;
  } catch (ended) {
    return (
      ended instanceof CloudControlOperationFailedError ||
      (ended as { ccOperationCancelled?: unknown } | null)?.ccOperationCancelled === true
    );
  } finally {
    watch.dispose();
  }
}

export async function sendPastRunningOperation<T>(
  provider: CloudControlProvider,
  attempt: () => Promise<T>,
  target: RunningOperationTarget
): Promise<T> {
  for (let waits = 0; ; waits++) {
    try {
      return await attempt();
    } catch (error) {
      if (waits >= MAX_RUNNING_OPERATION_WAITS) throw error;
      if (!(await awaitRunningOperation(provider, error, target))) throw error;
      throwIfDeadlineExpired(error);
    }
  }
}
