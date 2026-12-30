/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return */
import { ABAC_DISABLED, ABAC_ENABLED, abacStatusOf, metadataBag } from './metadata.js';
import {
  DEFAULT_STORAGE_CLASS_UNSET,
  applyDefaultStorageClassDiff,
  defaultStorageClassOf,
} from './apply-default-storage-class.js';
import {
  BUCKET_LIST_IDENTITY_ATTEMPTS,
  BUCKET_LIST_IDENTITY_BUDGET_MS,
  BUCKET_LIST_IDENTITY_DELAY_MS,
  BucketNotEmptyRefusal,
  FAILED_CREATE_ORPHAN_NOT_EMPTY_SKIP_REASON,
  isCreateTagResourceDenial,
  isPlainBucketName,
  noRecordedRegionCause,
  untaggedExplicitDeny,
} from './create-identity.js';
import {
  DeleteBucketCommand,
  DeleteObjectsCommand,
  HeadBucketCommand,
  ListObjectVersionsCommand,
  NoSuchBucket,
} from '@aws-sdk/client-s3';
import { type DeleteContext, assertRegionMatch } from '../../region-check.js';
import { LISTING_ENCODING_TYPE, decodeListingKey } from '../../../utils/s3-listing-keys.js';
import {
  type MaskerFn,
  createMaskedLogSinks,
  maskerOrIdentity,
  withDerivedNameMasks,
} from '../../masked-retry-logger.js';
import {
  ProvisioningError,
  ResourceUpdateNotSupportedError,
} from '../../../utils/error-handler.js';
import { deployReplaceCommand } from '../../../utils/pasteable-command.js';
import {
  RESOURCE_NOT_FOUND,
  type ResourceDeleteResult,
  type ResourceIdentityVerdict,
  type ResourceImportInput,
  type ResourceImportResult,
  type ResourceNotFound,
  type ResourceUpdateResult,
  type UpdateContext,
} from '../../../types/resource.js';
import type { S3BucketProvider } from '../s3-bucket-provider.js';
import { applyEffectiveOverrides, versioningOrLoggingRefusal } from './sub-config.js';
import { S3_AUTO_DELETE_OBJECTS_TAG, hasCdkAutoDeleteTag } from '../../data-delete-intent.js';
import {
  canonicalizeBlock,
  canonicalizeItemList,
  effectiveLifecycleConfiguration,
} from './lifecycle-fold.js';
import { canonicalizeRegion } from '../../../utils/aws-partition.js';
import {
  caughtErrorName,
  declaresBucketObjectLock,
  declaresNestedObjectLock,
  isPlainObject,
} from './shared.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import {
  parseNotificationConfiguration,
  sendNotificationConfiguration,
} from './apply-notification-analytics.js';
import { displaySafe, safeMsg } from '../../../utils/display-safe.js';
import {
  effectiveAnalyticsItem,
  effectiveIntelligentTieringItem,
  effectiveInventoryItem,
  effectiveNotificationConfiguration,
  eventBridgeEnabledOf,
} from './effective-items.js';
import {
  explicitDenyPolicyKind,
  isExplicitDenyError,
  markRedactedCause,
  relayedNameCollision,
} from '../../../deployment/retryable-errors.js';
import { generatedNameFor } from '../../resource-name.js';
import { isAuxiliaryFailure } from '../../auxiliary-failure.js';
import { markNotGone } from '../../not-gone.js';
import { refuseMalformedDesiredTags } from '../../tag-list.js';
import {
  immutablePropertyChange,
  warnImmutablesKeptOnRevert,
  type ImmutableProperty,
} from '../../immutable-property-guard.js';
import { resolveExplicitPhysicalId } from '../../import-helpers.js';
import { clearLifecycleWritesOf } from './lifecycle-baseline.js';
import { deadlineSleep, throwIfDeadlineExpired } from '../../../deployment/resource-deadline.js';

export const S3_BUCKET_IMMUTABLE_PROPERTIES: readonly ImmutableProperty[] = [{ key: 'BucketName' }];

export async function update(
  this: S3BucketProvider,
  ...args: Parameters<typeof updateBucket>
): Promise<ResourceUpdateResult> {
  const [logicalId, , resourceType, properties, previousProperties, context] = args;
  const run = (): Promise<ResourceUpdateResult> => updateBucket.call(this, ...args);
  if (this.opMask === undefined) return run();
  return warnImmutablesKeptOnRevert(
    S3_BUCKET_IMMUTABLE_PROPERTIES,
    properties,
    previousProperties,
    context,
    { resourceType, logicalId, logger: this.logger, maskSecrets: context?.maskSecrets },
    run
  );
}

async function updateBucket(
  this: S3BucketProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  // The previous `BucketName` may be secret-derived and, after rotation, in no masker bag, so mask
  // the recorded name too.
  if (this.opMask === undefined) {
    const sinks = withDerivedNameMasks(
      this.logger,
      createMaskedLogSinks(this.logger, context?.maskSecrets),
      [
        [previousProperties['BucketName'], physicalId],
        [previousProperties['BucketNamePrefix'], physicalId],
      ]
    );
    const view = this.maskedView(sinks);
    try {
      return await view.update(
        logicalId,
        physicalId,
        resourceType,
        properties,
        previousProperties,
        context
      );
    } catch (err) {
      clearLifecycleWritesOf(view);
      throw err;
    }
  }
  this.logger.debug(`Updating S3 bucket ${displaySafe(logicalId)}: ${this.shown(physicalId)}`);
  refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);

  const newBucketName = properties['BucketName'] as string | undefined;

  // A removed BucketName also means replacement, but only on the template path: a state-borne bag
  // can omit it without meaning that.
  const removedBucketName =
    newBucketName === undefined &&
    immutablePropertyChange(
      S3_BUCKET_IMMUTABLE_PROPERTIES[0]!,
      properties,
      previousProperties,
      context
    ) === 'removal';
  if (removedBucketName) {
    throw new ResourceUpdateNotSupportedError(
      resourceType,
      logicalId,
      `the BucketName (${this.shown(physicalId)}) was removed from the template, which names a new ` +
        `bucket; it cannot be changed after creation; replacement required (deploy with ` +
        `${deployReplaceCommand(true)}, or destroy + redeploy)`
    );
  }
  if (newBucketName && newBucketName !== physicalId) {
    this.logger.debug(
      `Bucket name changed (from ${this.shown(physicalId)} to ${this.shown(newBucketName)}), replacement required`
    );
    throw new ResourceUpdateNotSupportedError(
      resourceType,
      logicalId,
      `the BucketName (from ${this.shown(physicalId)} to ${this.shown(newBucketName)}) cannot be ` +
        `changed after creation; replacement required (deploy with ${deployReplaceCommand(true)}, ` +
        `or destroy + redeploy)`
    );
  }

  // Refuse template-borne bad values before ANY write, since appliers run mid-update; state-borne
  // callers keep the warn-and-skip.
  if (context?.replayingState !== true && context?.desiredFromAwsReadback !== true) {
    const refusal = versioningOrLoggingRefusal(properties, previousProperties);
    if (refusal !== undefined) {
      throw new ProvisioningError(
        `${refusal}. Nothing was applied to bucket ${this.shown(physicalId)}; fix the template value`,
        resourceType,
        logicalId,
        physicalId
      );
    }
    try {
      await this.noWriteProbe().applySubConfigDiffs(
        physicalId,
        properties,
        previousProperties,
        context,
        true
      );
    } catch (error) {
      // Re-word only refusals (plain `Error`); anything else is not a template fault.
      if (!(error instanceof Error) || Object.getPrototypeOf(error) !== Error.prototype) {
        throw error;
      }
      throw new ProvisioningError(
        `${this.maskRaw(error.message)}. Nothing was applied to bucket ${this.shown(physicalId)}; fix the ` +
          `template value`,
        resourceType,
        logicalId,
        physicalId,
        error
      );
    }
  }

  // Keep outside the try: the catch would re-label this deliberate refusal as an AWS failure.
  await this.assertStateBucketRegion(
    'update',
    logicalId,
    resourceType,
    physicalId,
    await this.getRegion()
  );

  try {
    const effectiveOverrides = await this.applyConfiguration(physicalId, properties, {
      skipTags: true,
      skipDiffManaged: true,
    });

    for (const [key, value] of await this.applySubConfigDiffs(
      physicalId,
      properties,
      await withHeldSubConfigs.call(this, physicalId, properties, previousProperties, context),
      context
    )) {
      effectiveOverrides.set(key, value);
    }
    await applyDefaultStorageClassDiff.call(this, physicalId, properties, previousProperties);

    // With ABAC on, S3 refuses the bucket tag calls: turn ABAC off before tagging and on after.
    const previousAbac = abacStatusOf(previousProperties);
    const desiredAbac = abacStatusOf(properties);
    if (previousAbac !== desiredAbac && desiredAbac === ABAC_DISABLED) {
      await this.applyAbacStatus(physicalId, desiredAbac);
    }

    await this.applyTagDiff(
      physicalId,
      resourceType,
      logicalId,
      previousProperties['Tags'],
      properties['Tags'],
      previousAbac === ABAC_ENABLED && desiredAbac === ABAC_ENABLED
    );

    if (previousAbac !== desiredAbac && desiredAbac !== ABAC_DISABLED) {
      await this.applyAbacStatus(physicalId, desiredAbac);
    }

    await this.warnUnappliedBucketObjectLock(
      logicalId,
      physicalId,
      properties,
      previousProperties,
      context
    );

    const attributes = await this.buildAttributes(physicalId);
    if (metadataBag(properties['MetadataConfiguration'])) {
      Object.assign(attributes, await this.readMetadataAttributesAfterWrites(physicalId, context));
    }

    this.logger.debug(`Successfully updated S3 bucket ${displaySafe(logicalId)}`);

    const effectiveProperties = applyEffectiveOverrides(properties, effectiveOverrides);

    return {
      physicalId,
      wasReplaced: false,
      attributes,
      ...(effectiveProperties ? { effectiveProperties } : {}),
    };
  } catch (error) {
    throw this.wrapOperationError('update', logicalId, resourceType, physicalId, error);
  }
}

/**
 * The previous side of a failed update's revert, without what that update only attempted. Clearing a
 * lock rule turns Object Lock on for good on a bucket without it.
 */
async function withHeldSubConfigs(
  this: S3BucketProvider,
  bucketName: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context: UpdateContext | undefined
): Promise<Record<string, unknown>> {
  if (context?.replayingState !== true || context.previousIsAttempted === undefined) {
    return previousProperties;
  }
  const clears = (key: string): boolean =>
    properties[key] == null && previousProperties[key] != null;
  const held = { ...previousProperties };
  const leftAsItIs = (what: string, why: string): void =>
    this.logger.warn(
      safeMsg`Bucket ${this.shown(bucketName)}: the ${what} ${why}, so it is left as it is. If the failed update did add one, remove it in S3.`
    );

  if (clears('ObjectLockConfiguration')) {
    const live = await readForRevert.call(this, 'Object Lock configuration', () =>
      this.readObjectLock(bucketName)
    );
    const locked = live === undefined || live['ObjectLockEnabled'] === 'Enabled';
    const attempted = previousProperties['ObjectLockConfiguration'];
    if (!locked || live === undefined || retentionOf(live) !== retentionOf(attempted)) {
      delete held['ObjectLockConfiguration'];
      held['ObjectLockEnabled'] = locked;
      if (live === undefined) leftAsItIs('Object Lock configuration', 'could not be read');
      else if (retentionOf(live) !== NO_RETENTION) {
        leftAsItIs('default retention rule', 'is not the one the failed update declared');
      }
    }
  }

  if (clears('NotificationConfiguration')) {
    const live = await readForRevert.call(this, 'notification configuration', () =>
      this.readNotification(bucketName)
    );
    if (live === undefined) {
      delete held['NotificationConfiguration'];
      leftAsItIs('notification configuration', 'could not be read');
    } else {
      const others = notificationsNotIn(live, previousProperties['NotificationConfiguration']);
      if (others.kept > 0) {
        delete held['NotificationConfiguration'];
        // The put replaces the whole configuration, so send back what the update did not declare.
        if (others.dropped > 0) {
          const config = parseNotificationConfiguration(others.config);
          // S3 checks every target in a put, and one made by hand may be gone since.
          await sendNotificationConfiguration.call(this, bucketName, {
            ...config!,
            SkipDestinationValidation: true,
          });
        } else {
          leftAsItIs('notification configuration', 'has no entry the failed update declared');
        }
      }
    }
  }
  return held;
}

async function readForRevert(
  this: S3BucketProvider,
  what: string,
  read: () => Promise<Record<string, unknown>>
): Promise<Record<string, unknown> | undefined> {
  try {
    return await read();
  } catch (error) {
    this.logger.debug(safeMsg`Could not read the ${what} back (${caughtErrorName(error)})`);
    return undefined;
  }
}

function retentionOf(lock: unknown): string {
  const rule = isPlainObject(lock) ? lock['Rule'] : undefined;
  const retention = isPlainObject(rule) ? rule['DefaultRetention'] : undefined;
  const members = isPlainObject(retention) ? retention : {};
  const hold = isPlainObject(members['DefaultEventHold']) ? members['DefaultEventHold'] : {};
  return JSON.stringify(
    [members['Mode'], members['Days'], members['Years'], hold['Days'], hold['Years']].map((value) =>
      String(value ?? '')
    )
  );
}

const NO_RETENTION = retentionOf(undefined);

const NOTIFICATION_TARGETS = {
  TopicConfigurations: 'Topic',
  QueueConfigurations: 'Queue',
  LambdaConfigurations: 'Function',
} as const;

/** The live entries `declared` does not name. An `Id` is no part of it: S3 makes one up. */
function notificationsNotIn(
  live: Record<string, unknown>,
  declared: unknown
): { config: Record<string, unknown>; kept: number; dropped: number } {
  const declaredBag = isPlainObject(declared) ? declared : {};
  const config: Record<string, unknown> = {};
  let kept = 0;
  let dropped = 0;
  for (const [family, target] of Object.entries(NOTIFICATION_TARGETS)) {
    const itemsOf = (bag: Record<string, unknown>): Record<string, unknown>[] => {
      const items = bag[family];
      return Array.isArray(items) ? items.filter(isPlainObject) : [];
    };
    const names = new Set(itemsOf(declaredBag).map((item) => notificationKey(item, target)));
    const items = itemsOf(live);
    const others = items.filter((item) => !names.has(notificationKey(item, target)));
    if (others.length > 0) config[family] = others;
    kept += others.length;
    dropped += items.length - others.length;
  }
  const eventBridgeOf = (bag: Record<string, unknown>): boolean =>
    bag['EventBridgeConfiguration'] != null &&
    eventBridgeEnabledOf(bag['EventBridgeConfiguration']);
  if (eventBridgeOf(live)) {
    if (eventBridgeOf(declaredBag)) dropped++;
    else {
      config['EventBridgeConfiguration'] = live['EventBridgeConfiguration'];
      kept++;
    }
  }
  return { config, kept, dropped };
}

function notificationKey(item: Record<string, unknown>, target: string): string {
  const events = item['Event'] !== undefined ? [item['Event']] : item['Events'];
  const filter = isPlainObject(item['Filter']) ? item['Filter']['S3Key'] : undefined;
  const rules = isPlainObject(filter) && Array.isArray(filter['Rules']) ? filter['Rules'] : [];
  return JSON.stringify([
    String(item[target]),
    (Array.isArray(events) ? events.map(String) : []).sort(),
    rules
      .filter(isPlainObject)
      .map((rule) => `${String(rule['Name']).toLowerCase()}=${String(rule['Value'])}`)
      .sort(),
  ]);
}

/**
 * The top-level flag reaches S3 only via CreateBucket (CloudFormation sends nothing on change
 * either), so warn and write nothing.
 */
export async function warnUnappliedBucketObjectLock(
  this: S3BucketProvider,
  logicalId: string,
  bucketName: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context: UpdateContext | undefined
): Promise<void> {
  const enabling =
    declaresBucketObjectLock(properties) &&
    !declaresBucketObjectLock(previousProperties) &&
    !declaresNestedObjectLock(properties);
  const disabling =
    !declaresBucketObjectLock(properties) &&
    !declaresNestedObjectLock(properties) &&
    declaresBucketObjectLock(previousProperties);
  if (!enabling && !disabling) return;

  const liveEnabled = await this.isLiveObjectLocked(bucketName, '');
  if (
    liveEnabled === undefined &&
    (context?.replayingState === true || context?.desiredFromAwsReadback === true)
  ) {
    return;
  }

  const bucket = this.shown(bucketName);
  if (enabling && liveEnabled !== true) {
    this.logger.warn(
      safeMsg`${logicalId} (AWS::S3::Bucket): ObjectLockEnabled is now true, but the top-level ObjectLockEnabled is applied only when a bucket is created, so ` +
        (liveEnabled === false
          ? safeMsg`Object Lock was NOT enabled on the existing bucket ${bucket}, as in CloudFormation. `
          : safeMsg`nothing was sent to enable Object Lock on the existing bucket ${bucket}, as in CloudFormation. ` +
            'Its Object Lock configuration could not be read back, so this is not confirmed. ') +
        'To enable it on this bucket, declare ObjectLockConfiguration.ObjectLockEnabled: ' +
        'Enabled (the bucket must have versioning enabled). Object Lock cannot be disabled ' +
        'once it is enabled.'
    );
  } else if (disabling && liveEnabled !== false) {
    this.logger.warn(
      liveEnabled === true
        ? safeMsg`${logicalId} (AWS::S3::Bucket): ObjectLockEnabled is no longer true, but S3 cannot disable Object Lock on a bucket, so it stays enabled on bucket ${bucket}, as in CloudFormation. ` +
            'Versioning cannot be suspended on it, and object versions stay protected by any ' +
            'retention or legal hold already set.'
        : safeMsg`${logicalId} (AWS::S3::Bucket): ObjectLockEnabled is no longer true. S3 cannot disable Object Lock on a bucket, so if bucket ${bucket} has it, it stays enabled, as in CloudFormation. ` +
            'Its Object Lock configuration could not be read back, so this is not confirmed.'
    );
  }
}

export async function deleteImpl(
  this: S3BucketProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void | ResourceDeleteResult> {
  this.logger.debug(`Deleting S3 bucket ${displaySafe(logicalId)}: ${displaySafe(physicalId)}`);

  // Never empty a failed-CREATE orphan: another deployment of the stack may have adopted and
  // written to it.
  const failedCreateOrphan = context?.failedCreateOrphan === true;

  const allowAutoEmpty =
    !failedCreateOrphan &&
    (context?.forceDataDelete === true ||
      hasCdkAutoDeleteTag(properties, S3_AUTO_DELETE_OBJECTS_TAG));

  // Check the bucket's region before anything destructive, above all the auto-empty.
  if (context?.expectedRegion) {
    await this.assertStateBucketRegion(
      'delete',
      logicalId,
      resourceType,
      physicalId,
      context.expectedRegion,
      context
    );
  } else {
    this.announceUnverifiedBucketIdentity('delete', logicalId, physicalId, noRecordedRegionCause());
  }

  try {
    await this.deleteBucketWithEmptyRetry(logicalId, physicalId, allowAutoEmpty);
  } catch (error) {
    if (failedCreateOrphan && error instanceof BucketNotEmptyRefusal) {
      return { outcome: 'skipped', reason: FAILED_CREATE_ORPHAN_NOT_EMPTY_SKIP_REASON };
    }
    if (error instanceof NoSuchBucket) {
      const clientRegion = await this.s3Client.config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      this.logger.debug(`Bucket ${displaySafe(physicalId)} does not exist, skipping deletion`);
      return;
    }
    const thrown = this.wrapOperationError(
      'delete',
      logicalId,
      resourceType,
      physicalId,
      error,
      context?.maskSecrets
    );
    // Delete classifiers read `NotFound` in a message as already deleted; only a typed
    // `NoSuchBucket` means that.
    throw error instanceof Error && error.name.includes('NotFound') ? markNotGone(thrown) : thrown;
  }
}

/**
 * Thrown messages are persisted to deployment events, so AWS text carrying caller identity stays
 * out of them (debug log only).
 */
export function wrapOperationError(
  this: S3BucketProvider,
  operation: 'create' | 'update' | 'delete',
  logicalId: string,
  resourceType: string,
  physicalId: string | undefined,
  error: unknown,
  deleteMask?: MaskerFn
): ProvisioningError {
  const mask = (text: string): string => maskerOrIdentity(deleteMask)(this.maskRaw(text));
  const failure = describeAwsFailure(error);
  if (failure.redacted) {
    this.logger.debug(
      mask(
        `Failed to ${operation} S3 bucket ${displaySafe(logicalId)} (${this.shown(physicalId)}): ${mask(failure.detail)}`
      )
    );
  }
  // Name a denial by a fixed policy-type constant, never AWS's text, which carries caller identity
  // and possibly a policy ARN.
  const denyKind = failure.redacted ? explicitDenyPolicyKind(failure.detail) : undefined;
  const denyNote =
    failure.redacted && isExplicitDenyError(failure.detail)
      ? ` Refused by an explicit deny${denyKind !== undefined ? ` (${denyKind})` : ''}, which retrying cannot clear.`
      : '';
  const tagResourceNote =
    failure.redacted && isCreateTagResourceDenial(error)
      ? ' Creating a bucket with tags needs s3:TagResource.'
      : '';
  const untaggedDenyKind = error instanceof Error ? untaggedExplicitDeny.get(error) : undefined;
  const untaggedDenyNote =
    untaggedDenyKind !== undefined
      ? ` The untagged retry was refused by an explicit deny${untaggedDenyKind !== null ? ` (${untaggedDenyKind})` : ''}, which retrying cannot clear.`
      : '';
  const relay =
    failure.redacted && !isAuxiliaryFailure(error) ? relayedNameCollision(failure.detail) : '';
  const wrapped = new ProvisioningError(
    `Failed to ${operation} S3 bucket ${displaySafe(logicalId)}: ${mask(failure.summary)}${relay}${denyNote}${tagResourceNote}${untaggedDenyNote}`,
    resourceType,
    logicalId,
    physicalId,
    error instanceof Error ? error : undefined
  );
  return failure.redacted ? markRedactedCause(wrapped) : wrapped;
}

/**
 * Must fold exactly as the appliers record effectiveProperties, on both diff sides, or an
 * unchanged template redeploys forever.
 */
export function canonicalizeDesiredProperties(
  this: S3BucketProvider,
  resourceType: string,
  properties: Record<string, unknown>
): Record<string, unknown> {
  if (resourceType !== 'AWS::S3::Bucket') return properties;
  let out = canonicalizeItemList(properties, 'InventoryConfigurations', (item) =>
    effectiveInventoryItem(item)
  );
  out = canonicalizeItemList(out, 'AnalyticsConfigurations', (item) =>
    effectiveAnalyticsItem(item)
  );
  out = canonicalizeItemList(
    out,
    'IntelligentTieringConfigurations',
    effectiveIntelligentTieringItem
  );
  out = canonicalizeBlock(out, 'NotificationConfiguration', effectiveNotificationConfiguration);
  out = canonicalizeBlock(out, 'LifecycleConfiguration', effectiveLifecycleConfiguration);
  return out;
}

export function getDriftAbsentMeansDefaultKeys(
  this: S3BucketProvider,
  _resourceType: string,
  properties: Record<string, unknown>
): readonly string[] {
  return [
    ...(abacStatusOf(properties) === ABAC_DISABLED ? ['AbacStatus'] : []),
    ...(properties['MetadataConfiguration'] === undefined ? ['MetadataConfiguration'] : []),
    ...(defaultStorageClassOf(properties) === DEFAULT_STORAGE_CLASS_UNSET
      ? ['DefaultStorageClass']
      : []),
  ];
}

export function getDriftUnknownPaths(this: S3BucketProvider): string[] {
  return [
    'BucketNamePrefix',
    'BucketNamespace',
    'ObjectLockEnabled',
    'MetadataConfiguration.JournalTableConfiguration.EncryptionConfiguration',
    'MetadataConfiguration.InventoryTableConfiguration.EncryptionConfiguration',
    'MetadataConfiguration.AnnotationTableConfiguration.EncryptionConfiguration',
  ];
}

/**
 * Answer `different` only after the record's bucket reads back in region; anything unsure keeps
 * the journaled one.
 */
export async function isSameResource(
  this: S3BucketProvider,
  journaledPhysicalId: string,
  record: { physicalId: string },
  resourceType: string,
  context: { expectedRegion: string }
): Promise<ResourceIdentityVerdict> {
  if (resourceType !== 'AWS::S3::Bucket') return 'unknown';
  if (!isPlainBucketName(journaledPhysicalId) || !isPlainBucketName(record.physicalId)) {
    return 'unknown';
  }
  if (journaledPhysicalId === record.physicalId) return 'same';
  const want = canonicalizeRegion(context.expectedRegion);
  if (canonicalizeRegion(await this.getRegion()) !== want) return 'unknown';
  const probe = await this.probeBucketRegion(record.physicalId);
  return probe.kind === 'region' && probe.region === want ? 'different' : 'unknown';
}

/** Read after the failed CREATE's last write: outside us-east-1, bucket writes move CreationDate. */
export async function resourceIdentity(
  this: S3BucketProvider,
  physicalId: string,
  resourceType: string,
  context: { expectedRegion: string }
): Promise<string | ResourceNotFound | undefined> {
  if (resourceType !== 'AWS::S3::Bucket' || !isPlainBucketName(physicalId)) return undefined;
  const want = canonicalizeRegion(context.expectedRegion);
  if (canonicalizeRegion(await this.getRegion()) !== want) return undefined;
  const probe = await this.probeBucketRegion(physicalId);
  if (probe.kind === 'absent') return RESOURCE_NOT_FOUND;
  if (probe.kind !== 'region' || probe.region !== want) return undefined;
  const started = Date.now();
  for (let attempt = 0; attempt < BUCKET_LIST_IDENTITY_ATTEMPTS; attempt++) {
    if (attempt > 0) {
      if (Date.now() - started > BUCKET_LIST_IDENTITY_BUDGET_MS) return undefined;
      await deadlineSleep(BUCKET_LIST_IDENTITY_DELAY_MS);
    }
    const listed = await this.listOwnedBucket(physicalId);
    if ('unknown' in listed) return undefined;
    const created = listed.bucket?.CreationDate;
    if (created instanceof Date && !Number.isNaN(created.getTime())) {
      return `${physicalId}|${want}|${created.toISOString()}`;
    }
  }
  return undefined;
}

export function generatedCreateName(
  this: S3BucketProvider,
  _resourceType: string,
  logicalId: string,
  properties: Record<string, unknown>
): string | undefined {
  if (properties['BucketNamePrefix'] || properties['BucketName']) return undefined;
  return generatedNameFor('AWS::S3::Bucket', logicalId);
}
export async function importImpl(
  this: S3BucketProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  const explicit = resolveExplicitPhysicalId(input, 'BucketName');
  if (explicit) {
    try {
      await this.s3Client.send(new HeadBucketCommand({ Bucket: explicit }));
      return { physicalId: explicit, attributes: {} };
    } catch (err) {
      const e = err as { name?: string };
      if (e.name === 'NotFound' || e.name === 'NoSuchBucket') {
        return null;
      }
      throw err;
    }
  }

  // No `aws:cdk:path` tag walk: AWS rejects `aws:`-prefixed tag writes, so it can never match.
  return null;
}

export async function deleteBucketWithEmptyRetry(
  this: S3BucketProvider,
  logicalId: string,
  bucketName: string,
  allowAutoEmpty: boolean
): Promise<void> {
  const maxAttempts = 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    throwIfDeadlineExpired();
    try {
      await this.s3Client.send(new DeleteBucketCommand({ Bucket: bucketName }));
      this.logger.debug(`Successfully deleted S3 bucket ${displaySafe(logicalId)}`);
      return;
    } catch (error) {
      // Use `.detail`, not `.summary`: the substring test matches AWS's own wording.
      const msg = describeAwsFailure(error).detail;
      if (msg.includes('not empty') || msg.includes('BucketNotEmpty')) {
        if (!allowAutoEmpty) {
          throw new BucketNotEmptyRefusal(
            `bucket ${displaySafe(bucketName)} is not empty. Matching CloudFormation, cdkd does not ` +
              `delete a non-empty bucket unless it opted into automatic emptying ` +
              `(CDK's autoDeleteObjects: true, i.e. the '${S3_AUTO_DELETE_OBJECTS_TAG}' tag). ` +
              `Either empty the bucket first (delete all objects — and for versioned ` +
              `buckets all object versions and delete markers), or redeploy with ` +
              `autoDeleteObjects: true and destroy again.`
          );
        }
        this.logger.info(
          `Bucket ${displaySafe(bucketName)} not empty (attempt ${attempt}/${maxAttempts}), emptying (auto-delete opt-in present)...`
        );
        throwIfDeadlineExpired();
        await this.emptyBucket(bucketName);
        continue;
      }
      throw error;
    }
  }
  throwIfDeadlineExpired();
  await this.s3Client.send(new DeleteBucketCommand({ Bucket: bucketName }));
  this.logger.debug(`Successfully deleted S3 bucket ${displaySafe(logicalId)}`);
}

export async function emptyBucket(this: S3BucketProvider, bucketName: string): Promise<void> {
  let keyMarker: string | undefined;
  let versionIdMarker: string | undefined;

  // eslint-disable-next-line no-constant-condition
  while (true) {
    const listResp = await this.s3Client.send(
      new ListObjectVersionsCommand({
        // Without URL encoding, a CR in a key comes back as LF.
        EncodingType: LISTING_ENCODING_TYPE,
        Bucket: bucketName,
        MaxKeys: 1000,
        ...(keyMarker && { KeyMarker: keyMarker }),
        ...(versionIdMarker && { VersionIdMarker: versionIdMarker }),
      })
    );

    const objects: Array<{ Key: string; VersionId: string }> = [];
    for (const v of listResp.Versions || []) {
      const vKey = decodeListingKey(v.Key);
      if (vKey && v.VersionId) objects.push({ Key: vKey, VersionId: v.VersionId });
    }
    for (const d of listResp.DeleteMarkers || []) {
      const dKey = decodeListingKey(d.Key);
      if (dKey && d.VersionId) objects.push({ Key: dKey, VersionId: d.VersionId });
    }

    if (objects.length > 0) {
      throwIfDeadlineExpired();
      await this.s3Client.send(
        new DeleteObjectsCommand({
          Bucket: bucketName,
          Delete: { Objects: objects, Quiet: true },
        })
      );
      this.logger.debug(`Emptied ${objects.length} objects from ${displaySafe(bucketName)}`);
    }

    if (!listResp.IsTruncated) break;
    // Decode the marker: the next request sends it raw.
    keyMarker = decodeListingKey(listResp.NextKeyMarker);
    versionIdMarker = listResp.NextVersionIdMarker;
  }
}
