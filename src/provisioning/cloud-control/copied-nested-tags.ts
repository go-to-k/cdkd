import type { CloudControlProvider } from '../cloud-control-provider.js';
import type { BedrockAgentCoreControlClient } from '@aws-sdk/client-bedrock-agentcore-control';
import { ProvisioningError } from '../../utils/error-handler.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { safeMsg } from '../../utils/display-safe.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { markNonRetryable } from '../../deployment/retryable-errors.js';
import { markAuxiliaryFailure, markCreatedBeforeFailure } from '../auxiliary-failure.js';
import { isInterruptedWaitError } from '../interrupt-watch.js';
import { pasteableAwsCommand } from '../replacement-protection-advice.js';
import type { MaskerFn } from '../masked-retry-logger.js';
import {
  nestedTagKeys,
  reconcileCreateTags,
  sendCreateTagCallWithRetry,
} from '../providers/agentcore-runtime/create-tags.js';
import { desiredRuntimeTags } from '../providers/agentcore-runtime/shared.js';
import { maskCallerIdentity } from './caller-identity.js';

/**
 * The Cloud Control-routed types whose CREATE leaves on the resource a tag
 * that only a NESTED `Tags` member declares (go-to-k/cdkd#7969), each to the
 * read-model attribute holding the ARN the tag APIs take.
 *
 * Cloud Control's `CreateGateway` carries no `tags` when the template has no
 * top-level `Tags`, so AWS copies the nested
 * `ManagedVpcResource.Tags` onto the gateway (the #7967 mechanism; measured
 * us-east-1, CloudTrail). CloudFormation's request always carries the
 * `aws:cloudformation:*` tags, so its gateway never holds a copied tag. The
 * Runtime is listed for the route the SDK provider does not take: AWS copies
 * on `CreateAgentRuntime` sent with no tags (#7967), whichever client sends
 * it. Harness and OAuth2CredentialProvider were measured not to copy (#7969).
 * `sdk-nested-tags-copy-ratchet-7967.test.ts` keeps every registry type's
 * nested tag member reviewed against this table.
 */
export const CC_COPIED_NESTED_TAG_ARN_ATTRIBUTE: ReadonlyMap<string, string> = new Map([
  ['AWS::BedrockAgentCore::Gateway', 'GatewayArn'],
  ['AWS::BedrockAgentCore::Runtime', 'AgentRuntimeArn'],
]);

/** The client the reconcile reads and writes through, pinned to `region`. */
export type CopiedTagClientFactory = (region: string) => Promise<BedrockAgentCoreControlClient>;

/** An AgentCore control client in `region`, with the ambient credentials. */
export const agentCoreClientIn: CopiedTagClientFactory = async (region) => {
  const { BedrockAgentCoreControlClient } =
    await import('@aws-sdk/client-bedrock-agentcore-control');
  return new BedrockAgentCoreControlClient({ ...ambientClientDefaults(), region });
};

/**
 * After a Cloud Control CREATE of a type in
 * {@link CC_COPIED_NESTED_TAG_ARN_ATTRIBUTE}, untag every live user key that
 * a nested `Tags` declares and the top-level `Tags` does not, through the
 * same reconcile the Runtime's SDK create runs (`reconcileCreateTags`, which
 * also sets a declared top-level tag the resource lacks). No call at all
 * when no nested `Tags` is declared. Never on update: AWS copies only at
 * create, and CloudFormation keeps out-of-band tags.
 *
 * Failure semantics, as the SDK Runtime's create (#7967): a failed read or
 * write fails the create as an AUXILIARY failure (never a name collision),
 * and the new resource is deleted again, as CloudFormation's CREATE_FAILED
 * rollback does; the error is then non-retryable, so the engine does not
 * replay a create that met the same refusal. Not deleted on an interrupt or
 * under a declared `ClientToken` (an idempotent create may have answered
 * with a resource this deploy does not own), nor when the delete fails:
 * then the error names the survivor with a pasteable delete, and marks it
 * created-before-failure for `cdkd rollback --revert-failed`.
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

/**
 * The error a failed {@link reconcileCopiedNestedTagsAfterCcCreate} throws,
 * after retiring the new resource where that is safe (see there).
 */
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
  if (isInterruptedWaitError(error)) {
    survivor = ` cdkd left ${physicalId} in place; delete it with: ${deleteCommand}`;
  } else if (properties['ClientToken'] !== undefined) {
    survivor =
      ` The template declares a ClientToken, so AWS may have returned an existing resource ` +
      `for it: cdkd left ${physicalId} in place. If this deploy created it, delete it with: ${deleteCommand}`;
  } else {
    try {
      await this.delete(logicalId, physicalId, resourceType, undefined, { maskSecrets: mask });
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
