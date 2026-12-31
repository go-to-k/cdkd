import type { PipesPipeProvider } from '../pipes-provider.js';
import { NotFoundException, type DescribePipeCommandOutput } from '@aws-sdk/client-pipes';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { describeAwsFailure, describeAwsStatusReason } from '../../../utils/aws-failure-text.js';
import { markNonRetryable, markRedactedCause } from '../../../deployment/retryable-errors.js';
import { failedReadNote, isTransientReadFailure } from '../../status-read-again.js';
import type { MaskerFn } from '../../masked-retry-logger.js';
import { startInterruptWatch } from '../../interrupt-watch.js';
import { halfTimeoutWaitCapMs } from '../../resource-timeout-registry.js';
import {
  PIPE_POLL_INTERVAL_MS,
  PIPE_SETTLE_MAX_WAIT_MS,
  SETTLED_STATES,
  isRolePermissionReason,
  markRolePermissionCreateFailure,
} from './shared.js';

/**
 * After an UpdatePipe, `modifiedAt` stops a read still showing the pre-update state from counting
 * as settled.
 */
export async function waitForSettled(
  this: PipesPipeProvider,
  name: string,
  logicalId: string,
  resourceType: string,
  phase: 'create' | 'update',
  mask: MaskerFn,
  modifiedAt?: Date
): Promise<DescribePipeCommandOutput> {
  const maxWaitMs = halfTimeoutWaitCapMs(resourceType, PIPE_SETTLE_MAX_WAIT_MS);
  const startedAt = this.now();
  const watch = startInterruptWatch(`Pipe ${logicalId} ${phase}`);
  const needsEvidence = phase === 'update' && modifiedAt === undefined;
  let sawUnsettled = false;
  try {
    let lastState: string | undefined;
    let unanswered: unknown;
    for (;;) {
      if (watch.isInterrupted()) throw watch.onInterrupted();
      try {
        const response = await this.describe(name);
        unanswered = undefined;
        const state = response.CurrentState;
        lastState = state;
        const stale =
          modifiedAt !== undefined &&
          response.LastModifiedTime !== undefined &&
          response.LastModifiedTime.getTime() < modifiedAt.getTime();
        const settled = state !== undefined && SETTLED_STATES.has(state) && !stale;
        if (
          settled &&
          (!needsEvidence || sawUnsettled || this.now() - startedAt >= PIPE_POLL_INTERVAL_MS)
        ) {
          return response;
        }
        if (!settled) sawUnsettled = true;
        if (state !== undefined && state.endsWith('_FAILED') && !stale) {
          // Persisted message: keep StateReason out (it can name the account); it goes to debug,
          // masked, and onto `cause`.
          const reason = describeAwsStatusReason({ message: response.StateReason }, '');
          const build = (text: string, cause?: Error): ProvisioningError =>
            new ProvisioningError(
              `Pipe ${logicalId} ${phase} failed: AWS reports ${state}${text}`,
              resourceType,
              logicalId,
              name,
              cause
            );
          const failure = reason.redacted
            ? markRedactedCause(build(`. ${reason.summary}`, new Error(reason.detail)))
            : build('');
          if (reason.redacted) {
            this.logger.debug(mask(build(`: ${mask(reason.detail)}`).message));
          }
          if (
            phase === 'create' &&
            state === 'CREATE_FAILED' &&
            isRolePermissionReason(response.StateReason)
          ) {
            markRolePermissionCreateFailure(failure);
          }
          throw markNonRetryable(failure);
        }
        this.logger.debug(mask(`Pipe ${name} state: ${state ?? 'unknown'}, waiting to settle`));
      } catch (error) {
        if (error instanceof ProvisioningError) throw error;
        const lag = error instanceof NotFoundException && phase === 'create';
        if (!lag && !isTransientReadFailure(error)) throw error;
        unanswered = lag ? undefined : error;
        this.logger.debug(
          safeMsg`Pipe ${logicalId}: state read failed transiently (${describeAwsFailure(error).summary}), re-polling`
        );
      }
      const remainingMs = maxWaitMs - (this.now() - startedAt);
      if (remainingMs <= 0) {
        throw markNonRetryable(
          new ProvisioningError(
            `Pipe ${logicalId} did not settle within ${Math.round(maxWaitMs / 1000)}s of its ` +
              `${phase} (last state: ${lastState ?? 'unknown'})${failedReadNote(unanswered)}`,
            resourceType,
            logicalId,
            name
          )
        );
      }
      await this.sleep(Math.min(PIPE_POLL_INTERVAL_MS, remainingMs));
    }
  } finally {
    watch.dispose();
  }
}
