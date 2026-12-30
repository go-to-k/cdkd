import type { KMSProvider } from '../kms-provider.js';
import { templateBool } from './shared.js';
import { isDeepStrictEqual } from 'node:util';
import {
  DescribeKeyCommand,
  EnableKeyRotationCommand,
  DisableKeyRotationCommand,
  UpdateKeyDescriptionCommand,
  PutKeyPolicyCommand,
  EnableKeyCommand,
  DisableKeyCommand,
  TagResourceCommand,
  UntagResourceCommand,
  DisabledException,
  type KeyMetadata,
} from '@aws-sdk/client-kms';
import {
  CdkdError,
  ProvisioningError,
  ResourceUpdateNotSupportedError,
} from '../../../utils/error-handler.js';
import { planTagDiff, tagPlanWarning, refuseMalformedDesiredTags } from '../../tag-list.js';
import type { ResourceUpdateResult, UpdateContext } from '../../../types/resource.js';
import { withRemovalDefaults } from '../../update-removal.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';

export async function updateKey(
  this: KMSProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context: UpdateContext | undefined
): Promise<ResourceUpdateResult> {
  this.logger.debug(`Updating KMS Key ${logicalId}: ${physicalId}`);
  const mask = context?.maskSecrets;
  properties = withRemovalDefaults(
    this.removalDefaults,
    resourceType,
    properties,
    previousProperties,
    context
  );
  refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);
  const immutableChanged = changedImmutableKeyProperties(properties, previousProperties);
  if (
    immutableChanged.length > 0 &&
    !(await this.liveKeyMatches(physicalId, properties, immutableChanged, logicalId))
  ) {
    throw new ResourceUpdateNotSupportedError(
      resourceType,
      logicalId,
      immutableKeySuggestion(immutableChanged)
    );
  }

  const newEnabled = templateBool(properties['Enabled']);
  const oldEnabled = templateBool(previousProperties['Enabled']);
  const enabledChange =
    newEnabled === oldEnabled ? undefined : newEnabled === false ? 'disable' : 'enable';

  try {
    const newDescription = properties['Description'] as string | undefined;
    const oldDescription = previousProperties['Description'] as string | undefined;
    if (newDescription !== oldDescription) {
      this.logger.debug(`Updating description for KMS Key ${logicalId}`);
      await this.getClient().send(
        new UpdateKeyDescriptionCommand({
          KeyId: physicalId,
          Description: newDescription ?? '',
        })
      );
    }

    // Order matters: EnableKey, rotation, DisableKey, tags, policy. Rotation fails on a disabled
    // key, and a policy may deny DisableKey.
    if (enabledChange === 'enable') {
      this.logger.debug(`Enabling KMS Key ${logicalId}`);
      await this.getClient().send(new EnableKeyCommand({ KeyId: physicalId }));
    }

    // EnableKeyRotation on an already-rotating key sets the new period.
    const newEnableKeyRotation = templateBool(properties['EnableKeyRotation']);
    const oldEnableKeyRotation = templateBool(previousProperties['EnableKeyRotation']);
    const rotationPeriodInDays = properties['RotationPeriodInDays'] as number | undefined;
    if (newEnableKeyRotation === true) {
      if (
        newEnableKeyRotation !== oldEnableKeyRotation ||
        // An absent desired period is never a change: removal arrives as 365, and drift --revert
        // has nothing to send.
        (rotationPeriodInDays !== undefined &&
          rotationPeriodInDays !== previousProperties['RotationPeriodInDays'])
      ) {
        this.logger.debug(`Enabling key rotation for KMS Key ${logicalId}`);
        await this.sendRotation(
          () =>
            this.getClient().send(
              new EnableKeyRotationCommand({
                KeyId: physicalId,
                ...(rotationPeriodInDays !== undefined && {
                  RotationPeriodInDays: rotationPeriodInDays,
                }),
              })
            ),
          enabledChange === 'enable',
          resourceType,
          logicalId,
          physicalId
        );
      }
    } else if (newEnableKeyRotation !== oldEnableKeyRotation) {
      this.logger.debug(`Disabling key rotation for KMS Key ${logicalId}`);
      await this.sendRotation(
        () => this.getClient().send(new DisableKeyRotationCommand({ KeyId: physicalId })),
        enabledChange === 'enable',
        resourceType,
        logicalId,
        physicalId
      );
    }

    if (enabledChange === 'disable') {
      this.logger.debug(`Disabling KMS Key ${logicalId}`);
      await this.getClient().send(new DisableKeyCommand({ KeyId: physicalId }));
    }

    await this.applyTagDiff(
      physicalId,
      resourceType,
      logicalId,
      previousProperties['Tags'],
      properties['Tags']
    );

    // Never send an empty policy: KMS rejects it, and a failed read on drift --revert must not
    // clobber the live one.
    const newKeyPolicy = properties['KeyPolicy'];
    const oldKeyPolicy = previousProperties['KeyPolicy'];
    const newPolicyStr = newKeyPolicy
      ? typeof newKeyPolicy === 'string'
        ? newKeyPolicy
        : JSON.stringify(newKeyPolicy)
      : undefined;
    const oldPolicyStr = oldKeyPolicy
      ? typeof oldKeyPolicy === 'string'
        ? oldKeyPolicy
        : JSON.stringify(oldKeyPolicy)
      : undefined;
    // CloudFormation restores the default policy on removal. Prefer removedProperties over
    // comparing bags: on drift --revert it names only a removal the revert sends again.
    const policyRemoved =
      context?.removedProperties !== undefined
        ? context.removedProperties.has('KeyPolicy')
        : oldKeyPolicy !== undefined && newKeyPolicy === undefined;
    if (newPolicyStr !== oldPolicyStr && newPolicyStr) {
      this.logger.debug(`Updating key policy for KMS Key ${logicalId}`);
      await this.getClient().send(
        new PutKeyPolicyCommand({
          KeyId: physicalId,
          PolicyName: 'default',
          Policy: newPolicyStr,
          ...(templateBool(properties['BypassPolicyLockoutSafetyCheck']) === true && {
            BypassPolicyLockoutSafetyCheck: true,
          }),
        })
      );
    } else if (policyRemoved && newKeyPolicy === undefined) {
      this.logger.debug(safeMsg`Resetting key policy for KMS Key ${logicalId} to the default`);
      await this.getClient().send(
        new PutKeyPolicyCommand({
          KeyId: physicalId,
          PolicyName: 'default',
          Policy: await this.defaultKeyPolicy(physicalId),
        })
      );
    }

    this.logger.debug(`Successfully updated KMS Key ${logicalId}`);

    return { physicalId, wasReplaced: false };
  } catch (error) {
    if (error instanceof CdkdError) throw error;
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update KMS Key ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

export async function liveKeyMatches(
  this: KMSProvider,
  physicalId: string,
  properties: Record<string, unknown>,
  changed: readonly string[],
  logicalId: string
): Promise<boolean> {
  let md: KeyMetadata | undefined;
  try {
    md = (await this.getClient().send(new DescribeKeyCommand({ KeyId: physicalId }))).KeyMetadata;
  } catch {
    return false;
  }
  if (!md) return false;
  const live = immutableKeyShape(md as unknown as Record<string, unknown>);
  const desired = immutableKeyShape(properties);
  const matches = changed.every((name) => isDeepStrictEqual(desired[name], live[name]));
  if (matches) {
    this.logger.debug(
      safeMsg`KMS Key ${logicalId}: the live key already holds the desired ${changed.join(', ')}; the record differed`
    );
  }
  return matches;
}

/** DisabledException right after EnableKey is KMS lag: keep it retryable. */
export async function sendRotation(
  this: KMSProvider,
  send: () => Promise<unknown>,
  justEnabled: boolean,
  resourceType: string,
  logicalId: string,
  physicalId: string
): Promise<void> {
  try {
    await send();
  } catch (error) {
    if (!(error instanceof DisabledException) || justEnabled) throw error;
    throw markNonRetryable(
      new ProvisioningError(
        safeMsg`Failed to update KMS Key ${logicalId}: the key is currently disabled in AWS, and KMS refuses a key rotation change on a disabled key (CloudFormation fails this update too). Enable the key first (declare Enabled: true, or enable it in AWS), or drop the rotation change from this update.`,
        resourceType,
        logicalId,
        physicalId,
        error
      )
    );
  }
}

export async function defaultKeyPolicy(this: KMSProvider, keyId: string): Promise<string> {
  const resp = await this.getClient().send(new DescribeKeyCommand({ KeyId: keyId }));
  const match = /^arn:([^:]+):kms:[^:]*:(\d{12}):key\//.exec(resp.KeyMetadata?.Arn ?? '');
  if (match === null) {
    throw new Error(
      'DescribeKey returned no key ARN, so the default key policy cannot name the account'
    );
  }
  return JSON.stringify({
    Version: '2012-10-17',
    Id: 'key-default-1',
    Statement: [
      {
        Sid: 'Enable IAM User Permissions',
        Effect: 'Allow',
        Principal: { AWS: `arn:${match[1]}:iam::${match[2]}:root` },
        Action: 'kms:*',
        Resource: '*',
      },
    ],
  });
}

export async function applyTagDiff(
  this: KMSProvider,
  keyId: string,
  resourceType: string,
  logicalId: string,
  oldTagsRaw: unknown,
  newTagsRaw: unknown
): Promise<void> {
  const plan = planTagDiff(oldTagsRaw, newTagsRaw);
  const tagWarning = tagPlanWarning(plan, resourceType, logicalId);
  if (tagWarning !== undefined) {
    this.logger.warn(tagWarning);
  }
  const tagsToAdd = [...plan.set].map(([k, v]) => ({ TagKey: k, TagValue: v }));
  const tagsToRemove = plan.remove;

  if (tagsToRemove.length > 0) {
    await this.getClient().send(new UntagResourceCommand({ KeyId: keyId, TagKeys: tagsToRemove }));
    this.logger.debug(`Removed ${tagsToRemove.length} tag(s) from KMS Key ${keyId}`);
  }
  if (tagsToAdd.length > 0) {
    await this.getClient().send(new TagResourceCommand({ KeyId: keyId, Tags: tagsToAdd }));
    this.logger.debug(`Added/updated ${tagsToAdd.length} tag(s) on KMS Key ${keyId}`);
  }
}

function immutableKeyShape(properties: Record<string, unknown>): Record<string, unknown> {
  return {
    KeySpec: properties['KeySpec'] ?? 'SYMMETRIC_DEFAULT',
    KeyUsage: properties['KeyUsage'] ?? 'ENCRYPT_DECRYPT',
    MultiRegion: templateBool(properties['MultiRegion']) === true,
    Origin: properties['Origin'] ?? 'AWS_KMS',
  };
}

function changedImmutableKeyProperties(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>
): string[] {
  const desired = immutableKeyShape(properties);
  const previous = immutableKeyShape(previousProperties);
  return Object.keys(desired).filter((name) => !isDeepStrictEqual(desired[name], previous[name]));
}

/** Print changed property names only, never values. */
function immutableKeySuggestion(changed: readonly string[]): string {
  const one = changed.length === 1;
  return `${changed.join(', ')} changed, and KMS fixes ${one ? 'it' : 'them'} when the key is created (CloudFormation fails this update too). To keep the key, restore the previous ${one ? 'value' : 'values'}. To replace it, re-deploy with --replace, plus --force-stateful-recreation unless the key's UpdateReplacePolicy is Retain; without Retain the old key is scheduled for deletion, and data encrypted under it cannot be decrypted once that deletion completes`;
}
