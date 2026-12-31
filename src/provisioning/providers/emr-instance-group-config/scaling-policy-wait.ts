import type { EMRInstanceGroupConfigProvider } from '../emr-instance-group-config-provider.js';
import { describeAwsStatusReason } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { startInterruptWatch } from '../../interrupt-watch.js';
import { markNonRetryable, markRedactedCause } from '../../../deployment/retryable-errors.js';
import {
  enclosingDeadlineRemainingMs,
  sleepWithinDeadline,
} from '../../../deployment/resource-deadline.js';
import { maskerOrIdentity, type MaskerFn } from '../../masked-retry-logger.js';
import { failedReadNote, type FailedReads } from '../../status-read-again.js';

const ATTACHING_STATES: ReadonlySet<string> = new Set(['PENDING', 'ATTACHING']);

export const SCALING_POLICY_SETTLE_POLL_MS = 2000;
export const SCALING_POLICY_SETTLE_POLLS = 300;

export function scalingPolicyWaitBudget(maxWaitMs: number): { maxPolls: number } {
  return {
    maxPolls: Math.max(
      1,
      Math.min(SCALING_POLICY_SETTLE_POLLS, Math.ceil(maxWaitMs / SCALING_POLICY_SETTLE_POLL_MS))
    ),
  };
}
/** Reads right after the call may still show the prior state (old policy ATTACHED, or none). */
export const SCALING_POLICY_STALE_READ_GRACE_POLLS = 5;

export interface ScalingPolicySettleOptions {
  readonly answeredState?: string;
  readonly pollMs?: number;
  readonly maxPolls?: number;
}

/** Every failure this wait decides must be non-retryable: a retry would send the policy again. */
export async function waitForAutoScalingPolicySettled(
  this: EMRInstanceGroupConfigProvider,
  clusterId: string,
  groupId: string,
  logicalId: string,
  resourceType: string,
  mask: MaskerFn | undefined,
  opts: ScalingPolicySettleOptions = {}
): Promise<void> {
  const m = maskerOrIdentity(mask);
  const pollMs = opts.pollMs ?? SCALING_POLICY_SETTLE_POLL_MS;
  const maxPolls = opts.maxPolls ?? SCALING_POLICY_SETTLE_POLLS;
  const what = `the automatic scaling policy of EMR instance group ${logicalId} to read ATTACHED`;
  if (process.env['CDKD_NO_WAIT'] === 'true') {
    this.logger.debug(m(`Skipping the wait for ${what} (CDKD_NO_WAIT=true)`));
    return;
  }
  const scalingPolicyFailure = (message: string, cause?: Error): ProvisioningError =>
    markNonRetryable(new ProvisioningError(m(message), resourceType, logicalId, groupId, cause));
  // If the call answered an attaching state, an early ATTACHED can be the previous policy's: count
  // it only after an attaching read or the grace polls.
  let seenAttaching = opts.answeredState === undefined || !ATTACHING_STATES.has(opts.answeredState);
  const transientState: FailedReads = { count: 0 };
  const watch = startInterruptWatch(m(what));
  let last = 'none read';
  try {
    for (let poll = 1; poll <= maxPolls; poll++) {
      if (watch.isInterrupted()) throw watch.onInterrupted();
      // The engine's deadline does not cancel this call chain, so check it here.
      if (enclosingDeadlineRemainingMs() <= 0) {
        throw scalingPolicyFailure(
          `The resource timeout expired while waiting for ${what} (last state: ${last})${failedReadNote(transientState.error)}; ` +
            'the change is not confirmed'
        );
      }
      const group = await this.findGroupForPoll(clusterId, groupId, transientState);
      if (transientState.count === 0) {
        const status = group?.AutoScalingPolicy?.Status;
        last = group === undefined ? 'group absent' : (status?.State ?? 'no policy');
        if (status?.State !== undefined && ATTACHING_STATES.has(status.State)) {
          seenAttaching = true;
        } else if (
          status?.State === 'ATTACHED' &&
          (seenAttaching || poll > SCALING_POLICY_STALE_READ_GRACE_POLLS)
        ) {
          return;
        } else if (poll > SCALING_POLICY_STALE_READ_GRACE_POLLS) {
          const head = `The automatic scaling policy of EMR instance group ${logicalId} settled as ${last}, expected ATTACHED`;
          if (status?.State !== 'FAILED') throw scalingPolicyFailure(head);
          const reason = describeAwsStatusReason(
            { code: status.StateChangeReason?.Code, message: status.StateChangeReason?.Message },
            ''
          );
          if (!reason.redacted) {
            throw scalingPolicyFailure(reason.summary === '' ? head : `${head}. ${reason.summary}`);
          }
          this.logger.debug(m(`${head}: ${reason.detail}`));
          const cause = new Error(reason.detail);
          throw markRedactedCause(scalingPolicyFailure(`${head}. ${reason.summary}`, cause));
        }
      }
      this.logger.debug(m(`Waiting for ${what} (state: ${last})`));
      if (poll === maxPolls) break;
      await sleepWithinDeadline(Math.max(0, Math.min(pollMs, enclosingDeadlineRemainingMs())));
    }
  } finally {
    watch.dispose();
  }
  throw scalingPolicyFailure(
    `Timed out waiting for ${what}: still ${last} after ${(maxPolls * pollMs) / 1000} seconds${failedReadNote(transientState.error)}; ` +
      'the change is not confirmed'
  );
}
