import type { PatchOperation } from '@aws-sdk/client-api-gateway';
import {
  deadlineRetrySleep,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { waitUnlessInterrupted } from '../../cloud-control/handler-settle.js';
import { InterruptedWaitError } from '../../interrupt-watch.js';
import { halfTimeoutWaitCapMs } from '../../resource-timeout-registry.js';

export const ENDPOINT_CHANGE_WAIT_MS = 300_000;
export const ENDPOINT_CHANGE_POLL_MS = 10_000;

const IN_PROGRESS = /while the previous endpoint type update is still in progress/i;
const WAITING = 'the REST API endpoint type change';

function endpointChangeInProgress(error: unknown): boolean {
  return IN_PROGRESS.test(describeAwsFailure(error).detail);
}

export interface RestApiPatchInput {
  readonly logicalId: string;
  readonly resourceType: string;
  readonly physicalId: string;
  readonly operations: readonly PatchOperation[];
  /** Puts earlier settings back: they must not stay behind with an endpoint change AWS refuses. */
  readonly restoring: boolean;
  readonly send: (operations: PatchOperation[]) => Promise<unknown>;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now?: () => number;
  readonly warn: (message: string) => void;
}

/**
 * API Gateway refuses a second endpoint change for minutes while `apiStatus` reads AVAILABLE, and
 * applies nothing of the refused call, so only a re-send can tell when it is over.
 */
export async function sendRestApiPatch(input: RestApiPatchInput): Promise<void> {
  const { logicalId, resourceType, physicalId } = input;
  const now = input.now ?? Date.now;
  let left = [...input.operations];
  let refusal: unknown;
  try {
    await input.send(left);
    return;
  } catch (error) {
    if (!endpointChangeInProgress(error)) throw error;
    refusal = error;
  }
  const isEndpoint = (op: PatchOperation): boolean =>
    op.path?.startsWith('/endpointConfiguration/') === true;
  const others = left.filter((op) => !isEndpoint(op));
  let restoredOthers = false;
  const capMs = halfTimeoutWaitCapMs(resourceType, ENDPOINT_CHANGE_WAIT_MS);
  const minutes = Number((capMs / 60_000).toFixed(1));
  if (input.restoring && others.length > 0) {
    throwIfDeadlineExpired(refusal);
    try {
      await input.send(others);
      left = left.filter(isEndpoint);
      restoredOthers = true;
    } catch {
      // A setting can depend on the endpoint type (a security policy): it travels with it below.
    }
  }
  input.warn(
    safeMsg`${logicalId} (${resourceType}): API Gateway is still applying the previous endpoint type change and refuses this one; waiting up to ${minutes} minutes for it`
  );
  const start = now();
  while (now() - start < capMs) {
    const last = refusal;
    const waited = await waitUnlessInterrupted(
      (ms) => deadlineRetrySleep(ms, last, input.sleep),
      ENDPOINT_CHANGE_POLL_MS,
      WAITING
    );
    if (!waited) throw new InterruptedWaitError(WAITING);
    throwIfDeadlineExpired(refusal);
    try {
      await input.send(left);
      return;
    } catch (error) {
      if (!endpointChangeInProgress(error)) throw error;
      refusal = error;
    }
  }
  throw markNonRetryable(
    new ProvisioningError(
      safeMsg`Failed to update API Gateway RestApi ${logicalId}: API Gateway is still applying the previous endpoint type change, and refused this one for ${minutes} minutes. ${restoredOthers ? 'Every other setting was restored; the endpoint configuration was not. ' : ''}AWS can take more than 25 minutes; run the same command again later, or with a longer --resource-timeout ${resourceType}=<duration> (cdkd waits half of it).`,
      resourceType,
      logicalId,
      physicalId,
      refusal instanceof Error ? refusal : undefined
    )
  );
}
