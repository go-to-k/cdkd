import { throwIfDeadlineExpired } from '../../../deployment/resource-deadline.js';
import { noteTagSend } from '../../tag-sends.js';
import { isDeepStrictEqual } from 'node:util';
import type { FirehoseProvider } from '../firehose-provider.js';
import { deployReplaceCommand } from '../../../utils/pasteable-command.js';
import {
  DescribeDeliveryStreamCommand,
  UpdateDestinationCommand,
  TagDeliveryStreamCommand,
  UntagDeliveryStreamCommand,
  type DeliveryStreamDescription,
  type DeliveryStreamEncryptionConfiguration,
} from '@aws-sdk/client-firehose';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import {
  CdkdError,
  ProvisioningError,
  ResourceUpdateNotSupportedError,
} from '../../../utils/error-handler.js';
import { s3SwitchKeepsWarning } from '../../firehose-s3-switch.js';
import { assertRegionMatch } from '../../region-check.js';
import type { ResourceUpdateResult, UpdateContext } from '../../../types/resource.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { holdsSecretDerivedEntry } from '../../iam-policy-targets.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { underReportedKeys } from '../../readback-key-aliases.js';
import { withDocumentIdReset } from './destination-updates.js';
import { withClearedMembersForRevert } from './revert-clears.js';
import { withEmptyBlocksAsNone } from './s3-destination.js';
import { withoutSnowflakeCredentials } from './snowflake.js';
import {
  ENCRYPTION_KEY,
  readEncryptionInput,
  sameEncryptionInput,
  liveEncryptionAsCfn,
  isReadableTagList,
  FIXED_BACKUP_MODE_DESTINATIONS,
  DEFAULT_OPENSEARCH_BACKUP_MODE,
  unappliedS3BackupModeDestination,
} from './shared.js';

const CREATE_ONLY_SOURCE_KEYS = [
  'DeliveryStreamType',
  'KinesisStreamSourceConfiguration',
  'MSKSourceConfiguration',
  'DirectPutSourceConfiguration',
] as const;

export async function update(
  this: FirehoseProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  // The physical id is only the stream NAME: assert the region before any call, or a same-named
  // stream elsewhere is changed.
  assertRegionMatch(
    context?.expectedRegion ? await this.getClient().config.region() : undefined,
    context?.expectedRegion,
    resourceType,
    logicalId,
    physicalId,
    'pre-update'
  );
  try {
    return await this.applyUpdate(
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties,
      context
    );
  } catch (error) {
    // Rethrow cdkd errors unwrapped: the deploy engine matches ResourceUpdateNotSupportedError by
    // class to replace.
    if (error instanceof CdkdError) throw error;
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      maskerOrIdentity(context?.maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update Firehose delivery stream ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

export async function applyUpdate(
  this: FirehoseProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  requested: Record<string, unknown>,
  previous: Record<string, unknown>,
  context: UpdateContext | undefined
): Promise<ResourceUpdateResult> {
  this.logger.debug(`Updating Firehose delivery stream ${logicalId}: ${physicalId}`);

  // UpdateDestination keeps omitted members; only a drift revert clears them (deploy/rollback
  // keep, like CloudFormation, but for withDocumentIdReset).
  const reverting = context?.desiredFromAwsReadback === true;
  const previousProperties = reverting ? underReportedKeys(resourceType, previous) : previous;
  const properties = reverting
    ? withClearedMembersForRevert(
        underReportedKeys(resourceType, requested),
        previousProperties,
        context.revertTemplateProperties ?? {}
      )
    : requested;

  const desiredEncryption = readEncryptionInput(
    properties[ENCRYPTION_KEY],
    context?.desiredFromAwsReadback === true
  );
  const encryptionChanged =
    !sameEncryptionInput(
      properties[ENCRYPTION_KEY],
      desiredEncryption,
      previousProperties[ENCRYPTION_KEY]
    ) ||
    (context?.unsettledProperties?.has(ENCRYPTION_KEY) === true &&
      desiredEncryption.kind !== 'unusable');
  let encryptionSkipped = false;
  if (encryptionChanged && desiredEncryption.kind === 'unusable') {
    const message =
      `${ENCRYPTION_KEY} of Firehose delivery stream ${logicalId} is not an object with a ` +
      `string KeyType (and a string KeyARN, if any)`;
    if (context?.replayingState !== true) {
      throw markNonRetryable(
        new ProvisioningError(
          `${message} — nothing was updated`,
          resourceType,
          logicalId,
          physicalId
        )
      );
    }
    this.logger.warn(safeMsg`${message}; its encryption is left unchanged`);
    encryptionSkipped = true;
  }

  // Validate the destination before ANY mutating call, or a rejected update leaves tags changed in
  // AWS but not in state.
  const destKey = this.findDestinationKey(properties);
  const prevDestKey = this.findDestinationKey(previousProperties);

  // CloudFormation refuses removing the only destination; Firehose silently accepts the empty
  // UpdateDestination, so refuse here.
  // cfn-verdict: firehose-only-destination-removal (dated in scripts/cfn-verdicts.ts, #8006)
  if (
    destKey === undefined &&
    prevDestKey !== undefined &&
    context?.replayingState !== true &&
    context?.desiredFromAwsReadback !== true
  ) {
    throw markNonRetryable(
      new ProvisioningError(
        `Firehose delivery stream ${logicalId}: the template removes ${prevDestKey} and declares ` +
          'no other destination, which CloudFormation refuses (at least one destination ' +
          'configuration must be provided). Nothing was changed; keep the destination block.',
        resourceType,
        logicalId,
        physicalId
      )
    );
  }

  // Refuse destination-type switches, as CloudFormation does for those measured, except between
  // the two S3 shapes, which update in place.
  // cfn-verdict: firehose-destination-type-switch (dated in scripts/cfn-verdicts.ts, #8006)
  if (destKey && prevDestKey && refusesDestinationSwitch(destKey, prevDestKey)) {
    throw new ResourceUpdateNotSupportedError(
      resourceType,
      logicalId,
      `Switching Firehose destination type from '${prevDestKey}' to '${destKey}' is not supported in-place — AWS UpdateDestination requires the same destination type as the original CreateDeliveryStream. Re-deploy with ${deployReplaceCommand()}`
    );
  }

  // Source is create-only (no UpdateDestination member); refuse so --replace applies.
  // Replayed/readback bags are exempt.
  if (context?.replayingState !== true && context?.desiredFromAwsReadback !== true) {
    const changedSource = CREATE_ONLY_SOURCE_KEYS.find(
      (key) => !isDeepStrictEqual(properties[key], previousProperties[key])
    );
    if (changedSource !== undefined) {
      throw new ResourceUpdateNotSupportedError(
        resourceType,
        logicalId,
        `${changedSource} of a Firehose delivery stream cannot be changed in place. Re-deploy with ${deployReplaceCommand()} to replace the stream`
      );
    }
  }

  const activeDest = destKey ?? prevDestKey;

  const nextTagsOk = isReadableTagList(properties['Tags']);
  const prevTagsOk = isReadableTagList(previousProperties['Tags']);
  if (!nextTagsOk || !prevTagsOk) {
    const recordedSecret = !prevTagsOk && holdsSecretDerivedEntry(previousProperties['Tags']);
    throw markNonRetryable(
      new ProvisioningError(
        `${[!nextTagsOk && 'desired Tags', !prevTagsOk && 'recorded Tags'].filter(Boolean).join(' / ')} ` +
          `of Firehose delivery stream ${logicalId} is not a list of tags with a Key — no tag ` +
          `was added or removed` +
          (prevTagsOk
            ? ''
            : recordedSecret
              ? ': the recorded Tags is secret-derived (cdkd keeps the dynamic reference or its ' +
                'mask in state), so do not write the value into state.json; set it to [] in ' +
                'state.json and re-run, which removes nothing'
              : ': repair the recorded Tags in state.json to a list of tags with a Key and re-run'),
        resourceType,
        logicalId,
        physicalId
      )
    );
  }
  await this.applyTagsDiff(physicalId, properties['Tags'], previousProperties['Tags']);

  await this.sendWhenSettled(
    logicalId,
    physicalId,
    resourceType,
    maskerOrIdentity(context?.maskSecrets),
    () =>
      this.applyDestinationUpdate(
        logicalId,
        physicalId,
        properties,
        previousProperties,
        activeDest,
        prevDestKey,
        context
      )
  );

  if (encryptionChanged && desiredEncryption.kind !== 'unusable') {
    await this.applyEncryptionUpdate(
      logicalId,
      physicalId,
      resourceType,
      desiredEncryption,
      maskerOrIdentity(context?.maskSecrets),
      context?.markUnsettled
    );
  }

  const description = await this.getClient().send(
    new DescribeDeliveryStreamCommand({ DeliveryStreamName: physicalId })
  );
  this.warnUnappliedS3BackupMode(
    logicalId,
    properties,
    unappliedS3BackupModeDestination(
      properties,
      previousProperties,
      destKey,
      context?.changedProperties
    ),
    description.DeliveryStreamDescription
  );
  const desc = description.DeliveryStreamDescription;
  return {
    physicalId,
    wasReplaced: false,
    // Omit `attributes` without an ARN: the map REPLACES the record, so {} would erase the
    // recorded Arn.
    ...(desc?.DeliveryStreamARN !== undefined && { attributes: { Arn: desc.DeliveryStreamARN } }),
    ...(encryptionSkipped && {
      effectiveProperties: this.withRecordedEncryption(
        properties,
        previousProperties[ENCRYPTION_KEY],
        desc?.DeliveryStreamEncryptionConfiguration
      ),
    }),
  };
}

/** Runs again whole after a refused send, so it must stay free of any other mutation. */
export async function applyDestinationUpdate(
  this: FirehoseProvider,
  logicalId: string,
  physicalId: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  activeDest: string | undefined,
  prevDestKey: string | undefined,
  context: UpdateContext | undefined
): Promise<void> {
  const heldBefore =
    context?.replayingState === true ? context.restoredObservedProperties : undefined;

  if (activeDest === 'ExtendedS3DestinationConfiguration') {
    const nextDest = (properties[activeDest] ?? {}) as Record<string, unknown>;
    const prevDest = (previousProperties[prevDestKey ?? activeDest] ?? {}) as Record<
      string,
      unknown
    >;
    if (JSON.stringify(nextDest) !== JSON.stringify(prevDest)) {
      await this.applyExtendedS3DestinationUpdate(logicalId, physicalId, nextDest);
    }
  }

  if (activeDest === 'S3DestinationConfiguration') {
    const nextDest = (properties[activeDest] ?? {}) as Record<string, unknown>;
    const prevDest = (previousProperties[prevDestKey ?? activeDest] ?? {}) as Record<
      string,
      unknown
    >;
    if (JSON.stringify(nextDest) !== JSON.stringify(prevDest)) {
      await this.applyS3DestinationUpdate(logicalId, physicalId, nextDest);
    }
    if (prevDestKey === 'ExtendedS3DestinationConfiguration') {
      const warning = s3SwitchKeepsWarning(logicalId, prevDest);
      if (warning !== undefined) this.logger.warn(warning);
    }
  }

  if (activeDest === 'RedshiftDestinationConfiguration') {
    const nextDest = (properties[activeDest] ?? {}) as Record<string, unknown>;
    const prevDest = (previousProperties[activeDest] ?? {}) as Record<string, unknown>;
    if (JSON.stringify(nextDest) !== JSON.stringify(prevDest)) {
      await this.applyRedshiftDestinationUpdate(logicalId, physicalId, nextDest);
    }
  }

  if (activeDest === 'SplunkDestinationConfiguration') {
    const nextDest = (properties[activeDest] ?? {}) as Record<string, unknown>;
    const prevDest = (previousProperties[activeDest] ?? {}) as Record<string, unknown>;
    if (JSON.stringify(nextDest) !== JSON.stringify(prevDest)) {
      await this.applySplunkDestinationUpdate(logicalId, physicalId, nextDest);
    }
  }

  if (activeDest === 'AmazonopensearchserviceDestinationConfiguration') {
    const nextDest = (properties[activeDest] ?? {}) as Record<string, unknown>;
    const prevDest = (previousProperties[activeDest] ?? {}) as Record<string, unknown>;
    if (JSON.stringify(nextDest) !== JSON.stringify(prevDest)) {
      await this.applyAmazonopensearchserviceDestinationUpdate(
        logicalId,
        physicalId,
        withDocumentIdReset(nextDest, prevDest, heldBefore?.[activeDest])
      );
    }
  }

  if (activeDest === 'AmazonOpenSearchServerlessDestinationConfiguration') {
    const nextDest = (properties[activeDest] ?? {}) as Record<string, unknown>;
    const prevDest = (previousProperties[activeDest] ?? {}) as Record<string, unknown>;
    if (JSON.stringify(nextDest) !== JSON.stringify(prevDest)) {
      await this.applyAmazonOpenSearchServerlessDestinationUpdate(logicalId, physicalId, nextDest);
    }
  }

  if (activeDest === 'HttpEndpointDestinationConfiguration') {
    const nextDest = (properties[activeDest] ?? {}) as Record<string, unknown>;
    const prevDest = (previousProperties[activeDest] ?? {}) as Record<string, unknown>;
    if (JSON.stringify(nextDest) !== JSON.stringify(prevDest)) {
      await this.applyHttpEndpointDestinationUpdate(logicalId, physicalId, nextDest);
    }
  }

  if (activeDest === 'ElasticsearchDestinationConfiguration') {
    const nextDest = (properties[activeDest] ?? {}) as Record<string, unknown>;
    const prevDest = (previousProperties[activeDest] ?? {}) as Record<string, unknown>;
    if (JSON.stringify(nextDest) !== JSON.stringify(prevDest)) {
      await this.applyElasticsearchDestinationUpdate(
        logicalId,
        physicalId,
        withDocumentIdReset(nextDest, prevDest, heldBefore?.[activeDest])
      );
    }
  }

  if (activeDest === 'IcebergDestinationConfiguration') {
    const nextDest = (properties[activeDest] ?? {}) as Record<string, unknown>;
    const prevDest = (previousProperties[activeDest] ?? {}) as Record<string, unknown>;
    if (JSON.stringify(nextDest) !== JSON.stringify(prevDest)) {
      await this.applyIcebergDestinationUpdate(logicalId, physicalId, nextDest);
    }
  }

  if (activeDest === 'SnowflakeDestinationConfiguration') {
    // Never send Snowflake credentials on a revert: recorded subtrees may hold them; the update
    // merges into the stored destination.
    const [next, prev] =
      context?.desiredFromAwsReadback === true
        ? [withoutSnowflakeCredentials(properties), withoutSnowflakeCredentials(previousProperties)]
        : [properties, previousProperties];
    const nextDest = (next[activeDest] ?? {}) as Record<string, unknown>;
    const prevDest = (prev[activeDest] ?? {}) as Record<string, unknown>;
    if (JSON.stringify(nextDest) !== JSON.stringify(prevDest)) {
      await this.applySnowflakeDestinationUpdate(logicalId, physicalId, nextDest);
    }
  }
}

const S3_SHAPES: ReadonlySet<string> = new Set([
  'ExtendedS3DestinationConfiguration',
  'S3DestinationConfiguration',
]);

/**
 * UpdateDestination takes the NEW S3 shape's update on either stream; extended-only members stay
 * live on a switch to legacy.
 */
export function isS3ShapeSwitch(destKey: string, prevDestKey: string): boolean {
  return destKey !== prevDestKey && S3_SHAPES.has(destKey) && S3_SHAPES.has(prevDestKey);
}

export function refusesDestinationSwitch(destKey: string, prevDestKey: string): boolean {
  return destKey !== prevDestKey && !isS3ShapeSwitch(destKey, prevDestKey);
}

/**
 * Check the live mode: state records the never-applied value, so a state diff alone also fires on
 * reverts.
 */
export function warnUnappliedS3BackupMode(
  this: FirehoseProvider,
  logicalId: string,
  properties: Record<string, unknown>,
  destKey: string | undefined,
  live: DeliveryStreamDescription | undefined
): void {
  if (destKey === undefined) return;
  const declared = (properties[destKey] as Record<string, unknown>)['S3BackupMode'];
  const desired = declared ?? DEFAULT_OPENSEARCH_BACKUP_MODE;
  const member = FIXED_BACKUP_MODE_DESTINATIONS[destKey];
  const liveMode: unknown =
    member === undefined ? undefined : live?.Destinations?.[0]?.[member]?.S3BackupMode;
  if (liveMode !== undefined && liveMode === desired) return;
  if (liveMode === undefined) {
    this.logger.debug(
      safeMsg`Firehose delivery stream ${logicalId} reported no S3BackupMode for ${destKey}; warning unconfirmed`
    );
  }
  const kept = typeof liveMode === 'string' ? `its current mode (${liveMode})` : 'its current mode';
  this.logger.warn(
    safeMsg`${logicalId} (AWS::KinesisFirehose::DeliveryStream): ${destKey}.S3BackupMode changed, but Firehose cannot change the backup mode of an existing delivery stream, so the stream keeps ${kept}, as CloudFormation does. To apply it, replace the stream, for example by giving it a new DeliveryStreamName or a new logical id.`
  );
}

/**
 * Never trust the recorded previous block: on rollback it may be one a failed update never
 * applied.
 */
export function withRecordedEncryption(
  this: FirehoseProvider,
  properties: Record<string, unknown>,
  previous: unknown,
  live: DeliveryStreamEncryptionConfiguration | undefined
): Record<string, unknown> {
  const { [ENCRYPTION_KEY]: _skipped, ...rest } = properties;
  if (previous === undefined || previous === null) return rest;
  return { ...rest, [ENCRYPTION_KEY]: liveEncryptionAsCfn(live) };
}

export async function applyExtendedS3DestinationUpdate(
  this: FirehoseProvider,
  logicalId: string,
  physicalId: string,
  nextConfig: Record<string, unknown>
): Promise<void> {
  const description = await this.getClient().send(
    new DescribeDeliveryStreamCommand({ DeliveryStreamName: physicalId })
  );
  const desc = description.DeliveryStreamDescription;
  const currentVersionId = desc?.VersionId;
  const currentDestination = desc?.Destinations?.[0];
  const destinationId = currentDestination?.DestinationId;
  if (!currentVersionId || !destinationId) {
    throw new ProvisioningError(
      `DescribeDeliveryStream for ${physicalId} did not return VersionId or DestinationId; UpdateDestination cannot proceed.`,
      'AWS::KinesisFirehose::DeliveryStream',
      logicalId,
      physicalId
    );
  }
  throwIfDeadlineExpired();
  await this.getClient().send(
    new UpdateDestinationCommand({
      DeliveryStreamName: physicalId,
      CurrentDeliveryStreamVersionId: currentVersionId,
      DestinationId: destinationId,
      ExtendedS3DestinationUpdate: withEmptyBlocksAsNone(
        this.mapExtendedS3ConfigToUpdate(nextConfig),
        nextConfig,
        currentDestination?.ExtendedS3DestinationDescription
      ),
    })
  );
}

export async function applyS3DestinationUpdate(
  this: FirehoseProvider,
  logicalId: string,
  physicalId: string,
  nextConfig: Record<string, unknown>
): Promise<void> {
  const description = await this.getClient().send(
    new DescribeDeliveryStreamCommand({ DeliveryStreamName: physicalId })
  );
  const desc = description.DeliveryStreamDescription;
  const currentVersionId = desc?.VersionId;
  const destinationId = desc?.Destinations?.[0]?.DestinationId;
  if (!currentVersionId || !destinationId) {
    throw new ProvisioningError(
      `DescribeDeliveryStream for ${physicalId} did not return VersionId or DestinationId; UpdateDestination cannot proceed.`,
      'AWS::KinesisFirehose::DeliveryStream',
      logicalId,
      physicalId
    );
  }
  throwIfDeadlineExpired();
  await this.getClient().send(
    new UpdateDestinationCommand({
      DeliveryStreamName: physicalId,
      CurrentDeliveryStreamVersionId: currentVersionId,
      DestinationId: destinationId,
      S3DestinationUpdate: this.mapS3ConfigToUpdate(nextConfig),
    })
  );
}

export async function applyTagsDiff(
  this: FirehoseProvider,
  physicalId: string,
  next: unknown,
  prev: unknown
): Promise<void> {
  if (JSON.stringify(next ?? []) === JSON.stringify(prev ?? [])) return;
  type CfnTag = { Key?: string; Value?: string };
  const nextEntries = (next ?? []) as CfnTag[];
  const prevEntries = (prev ?? []) as CfnTag[];
  const nextByKey = new Map<string, CfnTag>();
  for (const t of nextEntries) {
    if (t.Key) nextByKey.set(t.Key, t);
  }
  const prevByKey = new Map<string, CfnTag>();
  for (const t of prevEntries) {
    if (t.Key) prevByKey.set(t.Key, t);
  }
  const tagKeysToRemove: string[] = [];
  for (const key of prevByKey.keys()) {
    if (!nextByKey.has(key)) tagKeysToRemove.push(key);
  }
  if (tagKeysToRemove.length > 0) {
    await this.getClient().send(
      new UntagDeliveryStreamCommand({
        DeliveryStreamName: physicalId,
        TagKeys: tagKeysToRemove,
      })
    );
  }
  const tagsToUpsert: CfnTag[] = [];
  for (const [key, tag] of nextByKey) {
    const before = prevByKey.get(key);
    if (JSON.stringify(before) === JSON.stringify(tag)) continue;
    tagsToUpsert.push(tag);
  }
  const valuesOf = (tags: Iterable<CfnTag>): Map<string, string> =>
    new Map([...tags].map((t) => [t.Key as string, String(t.Value ?? '')]));
  noteTagSend({
    declared: valuesOf(nextByKey.values()),
    set: valuesOf(tagsToUpsert),
    removed: new Set(tagKeysToRemove),
  });
  if (tagsToUpsert.length > 0) {
    await this.getClient().send(
      new TagDeliveryStreamCommand({
        DeliveryStreamName: physicalId,
        Tags: tagsToUpsert.map((t) => ({
          Key: t.Key as string,
          ...(t.Value !== undefined && { Value: t.Value }),
        })),
      })
    );
  }
}
