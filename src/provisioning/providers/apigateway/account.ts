import { ApiGatewayProvider } from '../apigateway-provider.js';
import { UpdateAccountCommand } from '@aws-sdk/client-api-gateway';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import type { DeleteContext } from '../../region-check.js';
import type { ResourceCreateResult, ResourceUpdateResult } from '../../../types/resource.js';
import type { MaskedLogSinks } from '../../masked-retry-logger.js';
import {
  throwIfDeadlineExpired,
  deadlineRetrySleep,
} from '../../../deployment/resource-deadline.js';

export async function createAccount(
  this: ApiGatewayProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  log: MaskedLogSinks
): Promise<ResourceCreateResult> {
  log.debug(`Creating API Gateway Account ${logicalId}`);

  const cloudWatchRoleArn = properties['CloudWatchRoleArn'] as string | undefined;

  try {
    await this.updateAccountWithRetry(cloudWatchRoleArn, logicalId, resourceType, log);

    log.debug(`Successfully created API Gateway Account ${logicalId}`);

    return {
      physicalId: 'ApiGatewayAccount',
      attributes: {},
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapMaskedError(
      log.mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create API Gateway Account ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          undefined,
          cause
        )
    );
  }
}

export async function updateAccount(
  this: ApiGatewayProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  log: MaskedLogSinks
): Promise<ResourceUpdateResult> {
  log.debug(`Updating API Gateway Account ${logicalId}`);

  const cloudWatchRoleArn = properties['CloudWatchRoleArn'] as string | undefined;

  try {
    await this.updateAccountWithRetry(cloudWatchRoleArn, logicalId, resourceType, log);

    log.debug(`Successfully updated API Gateway Account ${logicalId}`);

    return {
      physicalId,
      wasReplaced: false,
      attributes: {},
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapMaskedError(
      log.mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update API Gateway Account ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

// held-key guard: sends nothing. CloudFormation's delete does the same: the CloudWatch role is one
// account/region setting other REST APIs log through.
export function deleteAccount(
  this: ApiGatewayProvider,
  logicalId: string,
  _physicalId: string,
  _resourceType: string,
  _context?: DeleteContext
): Promise<void> {
  this.logger.debug(
    `API Gateway Account ${logicalId}: leaving the account's CloudWatch role as it is, as CloudFormation's delete does`
  );
  return Promise.resolve();
}

export async function updateAccountWithRetry(
  this: ApiGatewayProvider,
  cloudWatchRoleArn: string | undefined,
  logicalId: string,
  _resourceType: string,
  log: MaskedLogSinks
): Promise<void> {
  // Not a truthy gate: `''` must reach AWS to clear the role (drift revert, removed property).
  const patchOperations =
    cloudWatchRoleArn !== undefined
      ? [
          {
            op: 'replace' as const,
            path: '/cloudwatchRoleArn',
            value: cloudWatchRoleArn,
          },
        ]
      : [];

  for (let attempt = 1; attempt <= ApiGatewayProvider.MAX_IAM_RETRIES; attempt++) {
    throwIfDeadlineExpired();
    try {
      await this.apiGatewayClient.send(new UpdateAccountCommand({ patchOperations }));
      return;
    } catch (error) {
      // Use `.detail`, not `.summary`: the substring test below matches AWS's own wording.
      const message = describeAwsFailure(error).detail;
      const isIamPropagationError =
        message.toLowerCase().includes('not authorized') ||
        message.toLowerCase().includes('does not have required permissions') ||
        message.toLowerCase().includes('the role arn does not have required trust') ||
        message.toLowerCase().includes('too many requests');

      if (isIamPropagationError && attempt < ApiGatewayProvider.MAX_IAM_RETRIES) {
        log.warn(
          `IAM propagation delay for ${logicalId} (attempt ${attempt}/${ApiGatewayProvider.MAX_IAM_RETRIES}), ` +
            `retrying in ${ApiGatewayProvider.IAM_RETRY_DELAY_MS / 1000}s...`
        );
        await deadlineRetrySleep(ApiGatewayProvider.IAM_RETRY_DELAY_MS, error, (ms) =>
          this.sleep(ms)
        );
        continue;
      }

      throw error;
    }
  }
}
