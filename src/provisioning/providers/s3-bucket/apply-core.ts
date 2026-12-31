/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return */
import {
  type CORSRule,
  CreateBucketMetadataConfigurationCommand,
  DeleteBucketMetadataConfigurationCommand,
  DeleteBucketTaggingCommand,
  GetBucketMetadataConfigurationCommand,
  type MetadataConfiguration,
  type MetadataConfigurationResult,
  PutBucketAbacCommand,
  PutBucketCorsCommand,
  PutBucketTaggingCommand,
  PutBucketVersioningCommand,
  UpdateBucketMetadataAnnotationTableConfigurationCommand,
  UpdateBucketMetadataInventoryTableConfigurationCommand,
  UpdateBucketMetadataJournalTableConfigurationCommand,
} from '@aws-sdk/client-s3';
import { type CfnTagEntry, compareTagLists, readTagList, tagPlanWarning } from '../../tag-list.js';
import {
  type ConfigStringOptions,
  configStringRefusal,
  readConfigString,
} from '../../config-shape.js';
import type { CreateContext, UpdateContext } from '../../../types/resource.js';
import {
  METADATA_TABLE_BUDGET_MS,
  METADATA_TABLE_DISABLED,
  METADATA_TABLE_ENABLED,
  METADATA_TABLE_POLL_MS,
  metadataAttributesFromSdk,
  metadataBag,
  metadataConfigurationFromSdk,
  metadataConfigurationToSdk,
} from './metadata.js';
import { S3BucketProvider } from '../s3-bucket-provider.js';
import {
  S3ControlClient,
  TagResourceCommand,
  UntagResourceCommand,
} from '@aws-sdk/client-s3-control';
import { canonicalizeRegion } from '../../../utils/aws-partition.js';
import { caughtErrorName } from './shared.js';
import { isBucketGone } from './read-state-lists.js';
import { clientDefaultsFor } from '../../../utils/ambient-client-defaults.js';
import { describeAwsStatusReason } from '../../../utils/aws-failure-text.js';
import { getAccountInfo } from '../../../deployment/intrinsic-function-resolver.js';
import { s3BucketArn } from '../../../utils/s3-endpoints.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { deadlineSleep } from '../../../deployment/resource-deadline.js';
import { waitReads } from '../../status-read-again.js';

export async function applyVersioning(
  this: S3BucketProvider,
  bucketName: string,
  versioningConfig: unknown,
  onUnusable?: (message: string) => void
): Promise<boolean> {
  const status = parseVersioning(versioningConfig, onUnusable);
  if (status === undefined) return false;
  await sendVersioning.call(this, bucketName, status);
  return true;
}

export function parseVersioning(
  versioningConfig: unknown,
  onUnusable?: (message: string) => void
): string | undefined {
  // On replay SKIP rather than default: the Suspended fallback turns versioning OFF on a live
  // bucket.
  if (onUnusable) {
    const refusal = configStringRefusal(
      versioningConfig,
      'Status',
      'Suspended',
      'AWS::S3::Bucket VersioningConfiguration'
    );
    if (refusal !== undefined) {
      onUnusable(
        `${refusal}. No PutBucketVersioning is issued rather than applying the Suspended ` +
          `default, which would turn object versioning OFF on an existing bucket (on a ` +
          `replayed create it means the bucket is left unversioned); the same value is ` +
          `REFUSED on a template-path create`
      );
      return undefined;
    }
  }
  return readConfigString(
    versioningConfig,
    'Status',
    'Suspended',
    'AWS::S3::Bucket VersioningConfiguration'
  );
}

export async function sendVersioning(
  this: S3BucketProvider,
  bucketName: string,
  status: string
): Promise<void> {
  await this.s3Client.send(
    new PutBucketVersioningCommand({
      Bucket: bucketName,
      VersioningConfiguration: {
        Status: status as 'Enabled' | 'Suspended',
      },
    })
  );
  this.logger.debug(
    `Applied versioning (${this.shown(status)}) to bucket ${this.shown(bucketName)}`
  );
}

export async function applyTags(
  this: S3BucketProvider,
  bucketName: string,
  tags: Array<{ Key: string; Value: string }>
): Promise<void> {
  await this.s3Client.send(
    new PutBucketTaggingCommand({
      Bucket: bucketName,
      Tagging: {
        TagSet: tags,
      },
    })
  );
  this.logger.debug(`Applied ${tags.length} tags to bucket ${this.shown(bucketName)}`);
}

export async function applyTagDiff(
  this: S3BucketProvider,
  bucketName: string,
  resourceType: string,
  logicalId: string,
  oldTagsRaw: unknown,
  newTagsRaw: unknown,
  abacEnabled = false
): Promise<void> {
  const plan = compareTagLists(oldTagsRaw, newTagsRaw);
  const desiredRead = readTagList(newTagsRaw, 'desired');
  const desired = desiredRead.kind === 'tags' ? desiredRead.tags : [];
  const recordedRead = readTagList(oldTagsRaw, 'recorded');
  const recordHidesKeys =
    plan.recordedUnreadable ||
    (Array.isArray(oldTagsRaw) &&
      recordedRead.kind === 'tags' &&
      recordedRead.tags.length !== oldTagsRaw.length);

  let tagSet: CfnTagEntry[];
  if (recordHidesKeys) {
    const tagWarning = tagPlanWarning(plan, resourceType, logicalId);
    if (tagWarning !== undefined) {
      this.logger.warn(tagWarning);
    }
    const live = await this.readTags(bucketName);
    const named = new Set([...desired.map((t) => t.Key), ...plan.remove]);
    tagSet = [...desired, ...live.filter((t) => !named.has(t.Key))];
    const toMap = (tags: CfnTagEntry[]): Map<string, string> =>
      new Map(tags.map((t) => [t.Key, t.Value] as const));
    const liveMap = toMap(live);
    const nextMap = toMap(tagSet);
    if (
      liveMap.size === nextMap.size &&
      [...nextMap].every(([k, v]) => liveMap.has(k) && liveMap.get(k) === v)
    ) {
      return;
    }
  } else {
    if (plan.set.size === 0 && plan.remove.length === 0) return;
    tagSet = desired;
  }

  if (abacEnabled) {
    await this.replaceAbacBucketTags(bucketName, tagSet);
    return;
  }

  if (tagSet.length === 0) {
    try {
      await this.s3Client.send(
        new DeleteBucketTaggingCommand({
          Bucket: bucketName,
        })
      );
      this.logger.debug(`Cleared tags from bucket ${this.shown(bucketName)}`);
    } catch (err) {
      const e = err as { name?: string };
      if (e.name === 'NoSuchTagSet') return;
      throw err;
    }
    return;
  }
  await this.s3Client.send(
    new PutBucketTaggingCommand({
      Bucket: bucketName,
      Tagging: { TagSet: tagSet },
    })
  );
  this.logger.debug(`Replaced tag set on bucket ${this.shown(bucketName)} (${tagSet.length} tags)`);
}

/**
 * With ABAC on, S3 rejects Put/DeleteBucketTagging, so use S3 Control. TagResource and
 * UntagResource do not accept `aws:` keys.
 */
export async function replaceAbacBucketTags(
  this: S3BucketProvider,
  bucketName: string,
  tagSet: CfnTagEntry[]
): Promise<void> {
  const keep = new Set(tagSet.map((t) => t.Key));
  const stale = (await this.readTags(bucketName)).map((t) => t.Key).filter((key) => !keep.has(key));
  // Do not cache this client on the provider: it would escape `noWriteProbe`.
  const client = new S3ControlClient({
    ...clientDefaultsFor(this.credentialConfig),
    region: await this.getRegion(),
  });
  try {
    const AccountId = (await getAccountInfo()).accountId;
    const ResourceArn = s3BucketArn(bucketName, await this.getRegion());
    // Untag first: a key swap near S3's tag limit must not overflow it.
    if (stale.length > 0) {
      await client.send(new UntagResourceCommand({ AccountId, ResourceArn, TagKeys: stale }));
    }
    if (tagSet.length > 0) {
      await client.send(new TagResourceCommand({ AccountId, ResourceArn, Tags: tagSet }));
    }
  } finally {
    client.destroy();
  }
  this.logger.debug(safeMsg`Replaced tag set on ABAC bucket ${this.shown(bucketName)}`);
}
export async function applyAbacStatus(
  this: S3BucketProvider,
  bucketName: string,
  status: unknown
): Promise<void> {
  await this.s3Client.send(
    new PutBucketAbacCommand({
      Bucket: bucketName,
      AbacStatus: { Status: status as 'Enabled' | 'Disabled' },
    })
  );
  this.logger.debug(safeMsg`Applied AbacStatus to bucket ${this.shown(bucketName)}`);
}
export async function accountRegionalBucketName(
  this: S3BucketProvider,
  prefix: string
): Promise<string> {
  const account = (await getAccountInfo()).accountId;
  return `${prefix}-${account}-${canonicalizeRegion(await this.getRegion())}-an`;
}

export async function createMetadataConfiguration(
  this: S3BucketProvider,
  bucketName: string,
  desired: Record<string, unknown>,
  stateBorne: boolean
): Promise<boolean> {
  const MetadataConfiguration = metadataConfigurationToSdk(desired);
  try {
    await this.s3Client.send(
      new CreateBucketMetadataConfigurationCommand({
        Bucket: bucketName,
        MetadataConfiguration,
      })
    );
  } catch (err) {
    if ((err as { name?: string }).name !== 'MetadataConfigurationAlreadyExists') throw err;
    const live = await this.readMetadataConfigurationResult(bucketName).catch(() => undefined);
    if (live === undefined) throw err;
    return this.convergeMetadataConfiguration(bucketName, desired, live, stateBorne);
  }
  await this.waitForMetadataTables(bucketName, MetadataConfiguration, stateBorne);
  return true;
}

export async function convergeMetadataConfiguration(
  this: S3BucketProvider,
  bucketName: string,
  desired: Record<string, unknown>,
  live: MetadataConfigurationResult,
  stateBorne: boolean
): Promise<boolean> {
  const sent = metadataConfigurationToSdk(desired);
  if (
    sent.JournalTableConfiguration?.EncryptionConfiguration ||
    sent.InventoryTableConfiguration?.EncryptionConfiguration ||
    sent.AnnotationTableConfiguration?.EncryptionConfiguration
  ) {
    this.logger.warn(
      safeMsg`Bucket ${this.shown(bucketName)} already holds an S3 Metadata configuration, and S3 never returns a table's encryption, so the declared EncryptionConfiguration is unverified and may not be the one in effect`
    );
  }
  const enabledATable = await this.applyMetadataConfigurationDiff(
    bucketName,
    desired,
    metadataConfigurationFromSdk(live),
    true,
    true
  );
  await this.waitForMetadataTables(bucketName, sent, stateBorne);
  return enabledATable;
}

/**
 * A table's encryption cannot change after creation. For state-borne callers a difference is not a
 * request: the readback cannot supply it.
 */
export async function applyMetadataConfigurationDiff(
  this: S3BucketProvider,
  bucketName: string,
  desiredRaw: unknown,
  previousRaw: unknown,
  stateBorne: boolean,
  refuseOnly: boolean
): Promise<boolean> {
  const desired = metadataBag(desiredRaw);
  const previous = metadataBag(previousRaw);
  if (desired === undefined) {
    if (previous === undefined) return false;
    try {
      await this.s3Client.send(
        new DeleteBucketMetadataConfigurationCommand({ Bucket: bucketName })
      );
    } catch (err) {
      if ((err as { name?: string }).name !== 'MetadataConfigurationNotFound') throw err;
    }
    return false;
  }
  if (previous === undefined) {
    if (refuseOnly) return false;
    return this.createMetadataConfiguration(bucketName, desired, stateBorne);
  }

  const next = metadataConfigurationToSdk(desired);
  const prev = metadataConfigurationToSdk(previous);
  const differs = (a: unknown, b: unknown): boolean => JSON.stringify(a) !== JSON.stringify(b);
  const refuseEncryptionChange = (member: string, a: unknown, b: unknown): void => {
    if (!stateBorne && differs(a, b)) {
      throw new Error(
        `Bucket ${this.shown(bucketName)}: changing MetadataConfiguration.${member}.EncryptionConfiguration ` +
          `is not supported once the table exists. Revert it, or re-create the table: remove ` +
          `MetadataConfiguration, deploy, delete the table with aws s3tables delete-table, then add ` +
          `it back with the new encryption`
      );
    }
  };

  const nextJournal = next.JournalTableConfiguration;
  const prevJournal = prev.JournalTableConfiguration;
  refuseEncryptionChange(
    'JournalTableConfiguration',
    prevJournal?.EncryptionConfiguration,
    nextJournal?.EncryptionConfiguration
  );

  const nextInventory = next.InventoryTableConfiguration;
  const prevInventory = prev.InventoryTableConfiguration;
  const nextInventoryState = nextInventory?.ConfigurationState ?? METADATA_TABLE_DISABLED;
  const prevInventoryState = prevInventory?.ConfigurationState ?? METADATA_TABLE_DISABLED;
  if (
    nextInventoryState === METADATA_TABLE_ENABLED &&
    prevInventoryState === METADATA_TABLE_ENABLED
  ) {
    refuseEncryptionChange(
      'InventoryTableConfiguration',
      prevInventory?.EncryptionConfiguration,
      nextInventory?.EncryptionConfiguration
    );
  }

  const nextAnnotation = next.AnnotationTableConfiguration;
  const prevAnnotation = prev.AnnotationTableConfiguration;
  const nextAnnotationState = nextAnnotation?.ConfigurationState ?? METADATA_TABLE_DISABLED;
  const prevAnnotationState = prevAnnotation?.ConfigurationState ?? METADATA_TABLE_DISABLED;
  const annotationStaysOn =
    nextAnnotationState === METADATA_TABLE_ENABLED &&
    prevAnnotationState === METADATA_TABLE_ENABLED;
  if (annotationStaysOn) {
    refuseEncryptionChange(
      'AnnotationTableConfiguration',
      prevAnnotation?.EncryptionConfiguration,
      nextAnnotation?.EncryptionConfiguration
    );
  }

  let enabledATable = false;
  if (differs(prevJournal?.RecordExpiration, nextJournal?.RecordExpiration)) {
    await this.s3Client.send(
      new UpdateBucketMetadataJournalTableConfigurationCommand({
        Bucket: bucketName,
        JournalTableConfiguration: { RecordExpiration: nextJournal?.RecordExpiration },
      })
    );
  }
  if (nextInventoryState !== prevInventoryState) {
    const on = nextInventoryState === METADATA_TABLE_ENABLED;
    await this.s3Client.send(
      new UpdateBucketMetadataInventoryTableConfigurationCommand({
        Bucket: bucketName,
        InventoryTableConfiguration: {
          ConfigurationState: nextInventoryState,
          ...(on && nextInventory?.EncryptionConfiguration
            ? { EncryptionConfiguration: nextInventory.EncryptionConfiguration }
            : {}),
        },
      })
    );
    enabledATable ||= on;
  }
  if (
    nextAnnotationState !== prevAnnotationState ||
    (annotationStaysOn && nextAnnotation?.Role !== prevAnnotation?.Role)
  ) {
    const on = nextAnnotationState === METADATA_TABLE_ENABLED;
    await this.s3Client.send(
      new UpdateBucketMetadataAnnotationTableConfigurationCommand({
        Bucket: bucketName,
        AnnotationTableConfiguration: {
          ConfigurationState: nextAnnotationState,
          ...(on && nextAnnotation?.EncryptionConfiguration
            ? { EncryptionConfiguration: nextAnnotation.EncryptionConfiguration }
            : {}),
          ...(on && nextAnnotation?.Role !== undefined ? { Role: nextAnnotation.Role } : {}),
        },
      })
    );
    enabledATable ||= on;
  }
  if (enabledATable && !refuseOnly) {
    await this.waitForMetadataTables(bucketName, next, stateBorne);
  }
  return enabledATable;
}

/**
 * Failed tables only warn: throwing would delete the bucket in partial-create cleanup.
 * CloudFormation completes over them.
 */
export async function waitForMetadataTables(
  this: S3BucketProvider,
  bucketName: string,
  sent: MetadataConfiguration,
  stateBorne: boolean
): Promise<void> {
  const deadline = Date.now() + METADATA_TABLE_BUDGET_MS;
  const reads = waitReads(
    this.logger,
    `S3 Metadata of ${this.shown(bucketName)}`,
    'ends-on-interrupt'
  );
  const warned = new Set<string>();
  for (;;) {
    let result: MetadataConfigurationResult | undefined;
    try {
      result = (await reads.answer(() => this.readMetadataConfigurationResult(bucketName)))?.value;
    } catch (err) {
      if (!stateBorne) throw err;
      this.logger.warn(
        safeMsg`Could not read the S3 Metadata tables of ${this.shown(bucketName)} (${caughtErrorName(err)}); not waiting for them`
      );
      return;
    }
    const tables = [
      ['journal', true, result?.JournalTableConfigurationResult],
      [
        'inventory',
        sent.InventoryTableConfiguration?.ConfigurationState === METADATA_TABLE_ENABLED,
        result?.InventoryTableConfigurationResult,
      ],
      [
        'annotation',
        sent.AnnotationTableConfiguration?.ConfigurationState === METADATA_TABLE_ENABLED,
        result?.AnnotationTableConfigurationResult,
      ],
    ] as const;
    let pending: string | undefined;
    for (const [name, wanted, table] of tables) {
      if (!wanted) continue;
      if (table?.TableStatus === 'FAILED') {
        if (!warned.has(name)) {
          warned.add(name);
          this.warnMetadataTableFailed(bucketName, name, table);
        }
        continue;
      }
      if (table?.TableArn === undefined) pending = `the ${name} table`;
    }
    if (pending === undefined) return;
    if (Date.now() >= deadline) {
      this.logger.warn(
        safeMsg`Gave up waiting for ${pending} of bucket ${this.shown(bucketName)}'s S3 Metadata configuration${reads.note()}; it may still finish, and an Fn::GetAtt on its ARN fails until then. Read it with aws s3api get-bucket-metadata-configuration`
      );
      return;
    }
    await deadlineSleep(METADATA_TABLE_POLL_MS);
  }
}

export function warnMetadataTableFailed(
  this: S3BucketProvider,
  bucketName: string,
  name: string,
  table: {
    TableArn?: string | undefined;
    Error?: { ErrorCode?: string | undefined; ErrorMessage?: string | undefined } | undefined;
  }
): void {
  const reason = describeAwsStatusReason(
    { code: table.Error?.ErrorCode, message: table.Error?.ErrorMessage },
    'S3 gave no reason.'
  );
  const noArn =
    table.TableArn === undefined ? ' It has no ARN, so an Fn::GetAtt on its TableArn fails.' : '';
  this.logger.debug(safeMsg`S3 Metadata ${name} table: ${this.maskRaw(reason.detail)}`);
  this.logger.warn(
    safeMsg`The S3 Metadata ${name} table of bucket ${this.shown(bucketName)} FAILED: ${reason.summary} The deploy continues, but this table records nothing.${noArn} When a table left by an earlier bucket of this name is the cause, delete it with aws s3tables delete-table --table-bucket-arn <the account's aws-s3 table bucket> --namespace b_${this.shown(bucketName)} --name ${name}, then deploy without MetadataConfiguration and add it back`
  );
}

export async function readMetadataConfigurationResult(
  this: S3BucketProvider,
  bucket: string
): Promise<MetadataConfigurationResult | undefined> {
  try {
    const resp = await this.s3Client.send(
      new GetBucketMetadataConfigurationCommand({ Bucket: bucket })
    );
    return resp.GetBucketMetadataConfigurationResult?.MetadataConfigurationResult;
  } catch (err) {
    if ((err as { name?: string }).name === 'MetadataConfigurationNotFound') return undefined;
    throw err;
  }
}

export async function readMetadataForDrift(
  this: S3BucketProvider,
  bucket: string,
  strict = false
): Promise<MetadataConfigurationResult | undefined | 'unread'> {
  try {
    return await this.readMetadataConfigurationResult(bucket);
  } catch (err) {
    if (strict && !isBucketGone(err)) throw err;
    this.logger.debug(
      safeMsg`Could not read S3 Metadata of ${this.shown(bucket)} (${caughtErrorName(err)})`
    );
    return 'unread';
  }
}

export async function readMetadataAttributesAfterWrites(
  this: S3BucketProvider,
  bucket: string,
  context: CreateContext | UpdateContext | undefined
): Promise<Record<string, unknown>> {
  try {
    return await this.readMetadataAttributes(bucket);
  } catch (err) {
    const readback =
      context !== undefined && 'desiredFromAwsReadback' in context
        ? context.desiredFromAwsReadback
        : undefined;
    if (context?.replayingState !== true && readback !== true) throw err;
    this.logger.warn(
      safeMsg`Could not read the S3 Metadata attributes of ${this.shown(bucket)} (${caughtErrorName(err)}); an Fn::GetAtt on them fails until the next deploy records them`
    );
    return {};
  }
}
export async function readMetadataAttributes(
  this: S3BucketProvider,
  bucket: string
): Promise<Record<string, unknown>> {
  const result = await this.readMetadataConfigurationResult(bucket);
  return result ? metadataAttributesFromSdk(result) : {};
}

export async function applyCorsConfiguration(
  this: S3BucketProvider,
  bucketName: string,
  corsConfig: { CorsRules: Array<Record<string, unknown>> }
): Promise<void> {
  const corsRules: CORSRule[] = corsConfig.CorsRules.map((rule) => ({
    ID: rule['Id'] as string | undefined,
    AllowedHeaders: rule['AllowedHeaders'] as string[] | undefined,
    AllowedMethods: rule['AllowedMethods'] as string[],
    AllowedOrigins: rule['AllowedOrigins'] as string[],
    ExposeHeaders: rule['ExposedHeaders'] as string[] | undefined,
    MaxAgeSeconds: rule['MaxAge'] as number | undefined,
  }));
  await this.s3Client.send(
    new PutBucketCorsCommand({
      Bucket: bucketName,
      CORSConfiguration: {
        CORSRules: corsRules,
      },
    })
  );
  this.logger.debug(`Applied CORS configuration to bucket ${this.shown(bucketName)}`);
}

/** On replay skip, never default: each fallback would ENABLE a rule on a live resource. */
export function skipOnUnusableConfigString(
  container: unknown,
  key: string,
  fallback: string,
  containerPath: string,
  skipClause: string,
  onUnusable?: (message: string) => void
): boolean {
  if (!onUnusable) return false;
  const refusal = configStringRefusal(container, key, fallback, containerPath);
  if (refusal === undefined) return false;
  onUnusable(`${refusal}. ${skipClause}; the same value is REFUSED on a template-path create`);
  return true;
}

export function readSubstitutedConfigString(
  container: unknown,
  key: string,
  fallback: string,
  containerPath: string,
  options: ConfigStringOptions
): string {
  return readConfigString(container, key, fallback, containerPath, options);
}
