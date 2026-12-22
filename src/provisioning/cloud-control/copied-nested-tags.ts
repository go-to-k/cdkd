import type { CloudControlProvider } from '../cloud-control-provider.js';
import type { BedrockAgentCoreControlClient } from '@aws-sdk/client-bedrock-agentcore-control';
import { ProvisioningError } from '../../utils/error-handler.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { safeMsg } from '../../utils/display-safe.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { markNonRetryable } from '../../deployment/retryable-errors.js';
import { markAuxiliaryFailure, markCreatedBeforeFailure } from '../auxiliary-failure.js';
import { pasteableAwsCommand } from '../replacement-protection-advice.js';
import type { MaskerFn } from '../masked-retry-logger.js';
import {
  nestedTagKeys,
  reconcileCreateTags,
  sendCreateTagCallWithRetry,
} from '../providers/agentcore-runtime/create-tags.js';
import { desiredRuntimeTags } from '../providers/agentcore-runtime/shared.js';
import { maskCallerIdentity } from './caller-identity.js';
import { continueAfterDeadline } from '../../deployment/resource-deadline.js';

export const CC_COPIED_NESTED_TAG_ARN_ATTRIBUTE: ReadonlyMap<string, string> = new Map([
  ['AWS::BedrockAgentCore::Gateway', 'GatewayArn'],
  ['AWS::BedrockAgentCore::Runtime', 'AgentRuntimeArn'],
]);

export type CopiedTagClientFactory = (region: string) => Promise<BedrockAgentCoreControlClient>;

export const agentCoreClientIn: CopiedTagClientFactory = async (region) => {
  const { BedrockAgentCoreControlClient } =
    await import('@aws-sdk/client-bedrock-agentcore-control');
  return new BedrockAgentCoreControlClient({ ...ambientClientDefaults(), region });
};

/**
 * Create only: CloudFormation keeps out-of-band tags. On failure, never delete the resource under
 * a declared ClientToken: it may not be ours.
 */
export async function reconcileCopiedNestedTagsAfterCcCreate(
  this: CloudControlProvider,
  logicalId: string,
  resourceType: string,
  physicalId: string,
  attributes: Record<string, unknown>,
  properties: Record<string, unknown>,
  mask: MaskerFn
): Promise<void> {
  const arnAttribute = CC_COPIED_NESTED_TAG_ARN_ATTRIBUTE.get(resourceType);
  if (arnAttribute === undefined || nestedTagKeys(properties).size === 0) return;
  const subject = resourceType === 'AWS::BedrockAgentCore::Gateway' ? 'gateway' : 'runtime';
  let region: string | undefined;
  try {
    const arn = attributes[arnAttribute];
    if (typeof arn !== 'string' || arn.split(':').length < 6) {
      throw new ProvisioningError(
        `Cloud Control returned no ${arnAttribute} for the new ${subject}, so cdkd cannot remove ` +
          `the nested ManagedVpcResource tags AWS copies onto it`,
        resourceType,
        logicalId,
        physicalId
      );
    }
    region = arn.split(':')[3];
    const desired = desiredRuntimeTags(properties['Tags'], resourceType, logicalId);
    const client = await this.copiedTagClientIn(region!);
    try {
      await reconcileCreateTags(
        {
          client,
          send: (call) =>
            sendCreateTagCallWithRetry(
              call,
              (ms) => this.sleep(ms),
              (m) => this.logger.debug(m)
            ),
          debug: (m) => this.logger.debug(m),
          subject,
        },
        physicalId,
        arn,
        desired,
        properties
      );
    } finally {
      client.destroy();
    }
  } catch (error) {
    throw await this.failCopiedTagReconcile(
      error,
      logicalId,
      resourceType,
      physicalId,
      properties,
      region,
      mask
    );
  }
}

export async function failCopiedTagReconcile(
  this: CloudControlProvider,
  error: unknown,
  logicalId: string,
  resourceType: string,
  physicalId: string,
  properties: Record<string, unknown>,
  region: string | undefined,
  mask: MaskerFn
): Promise<Error> {
  const detail = mask(maskCallerIdentity(describeAwsFailure(error).detail));
  const aws = pasteableAwsCommand(mask);
  const regionArg = region ? aws` --region ${region}` : aws``;
  const deleteCommand =
    aws`aws cloudcontrol delete-resource --type-name ${resourceType} --identifier ${physicalId}${regionArg}`.render();
  let survivor: string;
  if (properties['ClientToken'] !== undefined) {
    survivor =
      ` The template declares a ClientToken, so AWS may have returned an existing resource ` +
      `for it: cdkd left ${physicalId} in place. If this deploy created it, delete it with: ${deleteCommand}`;
  } else {
    try {
      await continueAfterDeadline(() =>
        this.delete(logicalId, physicalId, resourceType, undefined, { maskSecrets: mask })
      );
      this.logger.debug(safeMsg`Deleted ${physicalId} left by the failed create of ${logicalId}`);
      survivor = '';
    } catch (cleanupError) {
      this.logger.debug(
        mask(
          `Delete of ${physicalId} after the failed create of ${logicalId} failed: ` +
            maskCallerIdentity(describeAwsFailure(cleanupError).detail)
        )
      );
      survivor = ` The ${physicalId} it created could not be deleted; delete it with: ${deleteCommand}`;
    }
  }
  const thrown = new ProvisioningError(
    `Failed to remove the tags AWS copied onto ${logicalId} (${resourceType}) from its nested ` +
      `ManagedVpcResource.Tags after the create: ${detail}` +
      (survivor === ''
        ? ` The new resource ${physicalId} was deleted again, as a CloudFormation CREATE_FAILED rollback does.`
        : survivor),
    resourceType,
    logicalId,
    undefined,
    error instanceof Error ? error : undefined
  );
  markAuxiliaryFailure(thrown, logicalId);
  if (survivor !== '') markCreatedBeforeFailure(thrown, logicalId, resourceType, physicalId);
  return markNonRetryable(thrown);
}
