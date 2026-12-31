import { GetSchemaCreationStatusCommand } from '@aws-sdk/client-appsync';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { describeAwsFailure, describeAwsStatusReason } from '../../../utils/aws-failure-text.js';
import { markNonRetryable, markRedactedCause } from '../../../deployment/retryable-errors.js';
import type { MaskerFn } from '../../masked-retry-logger.js';
import { startInterruptWatch } from '../../interrupt-watch.js';
import { halfTimeoutWaitCapMs } from '../../resource-timeout-registry.js';
import type { AppSyncProvider } from '../appsync-provider.js';
import { failedReadNote, isTransientReadFailure } from '../../status-read-again.js';

export const SCHEMA_POLL_MAX_INTERVAL_MS = 5_000;
export const SCHEMA_WAIT_MAX_MS = 15 * 60_000;

const APPLIED = new Set(['SUCCESS', 'ACTIVE']);

/** AppSync applies schemas asynchronously and may end FAILED, so wait even under --no-wait. */
export async function waitForSchemaCreation(
  this: AppSyncProvider,
  apiId: string,
  logicalId: string,
  resourceType: string,
  phase: 'create' | 'update',
  mask: MaskerFn,
  startStatus?: string
): Promise<void> {
  const maxWaitMs = halfTimeoutWaitCapMs(resourceType, SCHEMA_WAIT_MAX_MS);
  const wrapRefusedError = (status: string, details: string | undefined): ProvisioningError => {
    const reason = describeAwsStatusReason({ message: details }, '');
    const build = (text: string, cause?: Error): ProvisioningError =>
      new ProvisioningError(
        `GraphQL schema ${logicalId} ${phase} failed: AWS AppSync reports ${status}${text}`,
        resourceType,
        logicalId,
        apiId,
        cause
      );
    if (!reason.redacted) return markNonRetryable(build(''));
    this.logger.debug(mask(build(`: ${mask(reason.detail)}`).message));
    return markNonRetryable(
      markRedactedCause(build(`. ${reason.summary}`, new Error(reason.detail)))
    );
  };
  const isRefusal = (status: string | undefined): status is string =>
    status !== undefined && status !== 'PROCESSING' && !APPLIED.has(status);
  const startedAt = this.now();
  const watch = startInterruptWatch(`GraphQL schema ${logicalId} ${phase}`);
  try {
    let lastStatus: string | undefined = startStatus;
    let unanswered: unknown;
    let interval = 1_000;
    for (;;) {
      if (watch.isInterrupted()) throw watch.onInterrupted();
      try {
        const response = await this.getClient().send(new GetSchemaCreationStatusCommand({ apiId }));
        const status = response.status;
        lastStatus = status;
        unanswered = undefined;
        if (status !== undefined && APPLIED.has(status)) return;
        if (isRefusal(status)) throw wrapRefusedError(status, response.details);
        this.logger.debug(safeMsg`GraphQL schema ${logicalId}: ${status ?? 'no status'}, waiting`);
      } catch (error) {
        if (error instanceof ProvisioningError) throw error;
        if (!isTransientReadFailure(error)) {
          const cause = error instanceof Error ? error : undefined;
          throw this.wrapCaughtError(
            mask,
            error,
            (text) =>
              new ProvisioningError(
                `Failed to read the schema status of GraphQL schema ${logicalId} after its ${phase}: ${text}`,
                resourceType,
                logicalId,
                apiId,
                cause
              )
          );
        }
        unanswered = error;
        this.logger.debug(
          safeMsg`GraphQL schema ${logicalId}: status read failed transiently (${describeAwsFailure(error).summary}), re-polling`
        );
      }
      const remainingMs = maxWaitMs - (this.now() - startedAt);
      if (remainingMs <= 0) {
        throw markNonRetryable(
          new ProvisioningError(
            `GraphQL schema ${logicalId} was not applied within ${Math.round(maxWaitMs / 1000)}s ` +
              `of its ${phase} (last status: ${lastStatus ?? 'unknown'})${failedReadNote(unanswered)}. AppSync may still be ` +
              `applying it: check 'aws appsync get-schema-creation-status --api-id ${mask(apiId)}', ` +
              'then deploy again.',
            resourceType,
            logicalId,
            apiId
          )
        );
      }
      await this.sleep(Math.min(interval, remainingMs));
      interval = Math.min(interval * 2, SCHEMA_POLL_MAX_INTERVAL_MS);
    }
  } finally {
    watch.dispose();
  }
}
