import type { SecretsManagerSecretProvider } from '../secretsmanager-secret-provider.js';
import {
  UpdateSecretCommand,
  TagResourceCommand,
  UntagResourceCommand,
  ReplicateSecretToRegionsCommand,
  RemoveRegionsFromReplicationCommand,
} from '@aws-sdk/client-secrets-manager';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { planTagDiff, tagPlanWarning, refuseMalformedDesiredTags } from '../../tag-list.js';
import { clearTagWrites, recordTagWrite } from '../../tags-own-write-baseline.js';
import type { ResourceUpdateResult, UpdateContext } from '../../../types/resource.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { attachSentValues } from '../../sent-whole-values.js';

export async function update(
  this: SecretsManagerSecretProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  clearTagWrites('AWS::SecretsManager::Secret', (id) => id === physicalId);
  // The ARN embeds the secret name, so mask it when either the desired or the recorded name is
  // secret-derived.
  const log = this.operationSinks(context?.maskSecrets, [
    [properties['Name'], properties['Name']],
    [properties['Name'], physicalId],
    [previousProperties['Name'], physicalId],
  ]);
  const { value: v } = log;
  log.debug(`Updating secret ${logicalId}: ${v(physicalId)}`);
  // Refuse malformed desired Tags before any call: read as empty, it would untag every recorded
  // key.
  refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);

  const stateBorneDesired =
    context?.replayingState === true || context?.desiredFromAwsReadback === true;
  let changedValue: { value: string | undefined; skippedGenerate: boolean };
  try {
    changedValue = this.changedSecretValue(
      properties,
      previousProperties,
      stateBorneDesired,
      log.warn
    );
  } catch (error) {
    const message = v(describeAwsFailure(error).detail);
    throw new ProvisioningError(
      stateBorneDesired
        ? `Failed to update secret ${logicalId}: ${message}`
        : `${message}. Nothing was applied to secret ${logicalId}; fix the template value`,
      resourceType,
      logicalId,
      physicalId,
      error instanceof Error ? error : undefined
    );
  }

  try {
    // Send SecretString only when its source changed: each send creates a new version and can
    // re-roll a generated password.
    const { value: secretString, skippedGenerate } = changedValue;

    const updateParams: import('@aws-sdk/client-secrets-manager').UpdateSecretCommandInput = {
      SecretId: physicalId,
    };
    if (secretString !== undefined) updateParams.SecretString = secretString;
    // `!== undefined`: '' clears the Description on drift revert. A removed Description is not
    // reset, matching CloudFormation.
    const description = properties['Description'] as string | undefined;
    if (description !== undefined) updateParams.Description = description;
    // A removed KmsKeyId is not reset (CloudFormation keeps it); an explicit '' switches back to
    // the AWS managed key.
    const newKmsKeyId = properties['KmsKeyId'] as string | undefined;
    const prevKmsKeyId = previousProperties['KmsKeyId'] as string | undefined;
    const kmsKeyId =
      newKmsKeyId === undefined
        ? undefined
        : newKmsKeyId === ''
          ? prevKmsKeyId !== undefined && prevKmsKeyId !== ''
            ? ''
            : undefined
          : newKmsKeyId;
    if (kmsKeyId !== undefined) updateParams.KmsKeyId = kmsKeyId;
    // A removed Type is not reset: CloudFormation keeps the live Type.
    if (properties['Type']) updateParams.Type = properties['Type'] as string;

    await this.smClient.send(new UpdateSecretCommand(updateParams));

    const tagPlan = planTagDiff(previousProperties['Tags'], properties['Tags']);
    const tagWarning = tagPlanWarning(tagPlan, resourceType, logicalId);
    if (tagWarning !== undefined) {
      log.warn(tagWarning);
    }
    if (tagPlan.remove.length > 0) {
      await this.smClient.send(
        new UntagResourceCommand({
          SecretId: physicalId,
          TagKeys: tagPlan.remove,
        })
      );
      recordTagWrite('AWS::SecretsManager::Secret', physicalId, [], tagPlan.remove);
    }
    if (tagPlan.set.size > 0) {
      await this.smClient.send(
        new TagResourceCommand({
          SecretId: physicalId,
          Tags: [...tagPlan.set].map(([Key, Value]) => ({ Key, Value })),
        })
      );
      recordTagWrite('AWS::SecretsManager::Secret', physicalId, [...tagPlan.set], []);
    }
    if (tagPlan.remove.length > 0 || tagPlan.set.size > 0) {
      log.debug(`Updated tags for secret ${v(physicalId)}`);
    }

    const newReplicas = properties['ReplicaRegions'] as Array<Record<string, unknown>> | undefined;
    const oldReplicas = previousProperties['ReplicaRegions'] as
      | Array<Record<string, unknown>>
      | undefined;
    if (JSON.stringify(newReplicas) !== JSON.stringify(oldReplicas)) {
      if (oldReplicas && oldReplicas.length > 0) {
        const newRegionSet = new Set((newReplicas || []).map((r) => r['Region'] as string));
        const regionsToRemove = oldReplicas
          .map((r) => r['Region'] as string)
          .filter((region) => !newRegionSet.has(region));
        if (regionsToRemove.length > 0) {
          await this.smClient.send(
            new RemoveRegionsFromReplicationCommand({
              SecretId: physicalId,
              RemoveReplicaRegions: regionsToRemove,
            })
          );
        }
      }
      // ReplicateSecretToRegions on an already replicated region re-keys that replica in place.
      if (newReplicas && newReplicas.length > 0) {
        // No key, '' and the AWS managed key alias are the same key.
        const AWS_MANAGED_SECRETS_KEY = 'alias/aws/secretsmanager';
        const replicaKey = (k: unknown): string =>
          k === undefined || k === '' || k === AWS_MANAGED_SECRETS_KEY
            ? AWS_MANAGED_SECRETS_KEY
            : JSON.stringify(k);
        const oldKeyByRegion = new Map(
          (oldReplicas || []).map((r) => [r['Region'] as string, replicaKey(r['KmsKeyId'])])
        );
        const regionsToAdd = newReplicas.filter((r) => {
          const region = r['Region'] as string;
          return (
            !oldKeyByRegion.has(region) || oldKeyByRegion.get(region) !== replicaKey(r['KmsKeyId'])
          );
        });
        if (regionsToAdd.length > 0) {
          await this.smClient.send(
            new ReplicateSecretToRegionsCommand({
              SecretId: physicalId,
              AddReplicaRegions: regionsToAdd.map((r) => ({
                Region: r['Region'] as string,
                // AWS rejects '' as a key id, so send none.
                KmsKeyId: (r['KmsKeyId'] as string | undefined) || undefined,
              })),
            })
          );
        }
      }
      log.debug(`Updated replica regions for secret ${v(physicalId)}`);
    }

    log.debug(`Successfully updated secret ${logicalId}`);

    const result: ResourceUpdateResult = {
      physicalId,
      wasReplaced: false,
      wroteWholeValuesAt: updateParams.SecretString === undefined ? undefined : [['SecretString']],
      attributes: {
        Id: physicalId,
      },
      // Do not record a skipped generate block, or the next deploy sees no change; keep this key
      // always present, not spread.
      effectiveProperties: skippedGenerate
        ? this.retainPreviousGenerateBlock(logicalId, properties, previousProperties)
        : undefined,
    };
    // The value a generate block produced is checked against a held credential, then dropped.
    return updateParams.SecretString === undefined
      ? result
      : attachSentValues(result, { SecretString: updateParams.SecretString });
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      log.mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update secret ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}
