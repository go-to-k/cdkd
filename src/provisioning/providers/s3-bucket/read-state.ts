/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return */
import { ABAC_ENABLED, metadataConfigurationFromSdk } from './metadata.js';
import {
  GetBucketCorsCommand,
  GetBucketEncryptionCommand,
  GetBucketLocationCommand,
  GetBucketLifecycleConfigurationCommand,
  GetBucketLoggingCommand,
  GetBucketOwnershipControlsCommand,
  GetBucketTaggingCommand,
  GetBucketVersioningCommand,
  GetBucketWebsiteCommand,
  GetPublicAccessBlockCommand,
  HeadBucketCommand,
  NoSuchBucket,
} from '@aws-sdk/client-s3';
import {
  isNoSuchBucketError,
  OWN_WRITE_HEAD_ATTEMPTS,
  OWN_WRITE_HEAD_DELAY_MS,
} from './create-identity.js';
import {
  RESOURCE_NOT_FOUND,
  type ReadCurrentStateContext,
  type ResourceNotFound,
} from '../../../types/resource.js';
import type { S3BucketProvider } from '../s3-bucket-provider.js';
import { displaySafe, safeMsg } from '../../../utils/display-safe.js';
import { normalizeAwsTagsToCfn } from '../../import-helpers.js';
import { lifecycleSettleTarget, takeLifecycleWrite } from './lifecycle-baseline.js';
import { warnUnsettledMember } from '../../settle-after-own-write.js';
import {
  DEFAULT_STORAGE_CLASS_UNSET,
  readDefaultStorageClass,
} from './apply-default-storage-class.js';
import { deadlineRetrySleep } from '../../../deployment/resource-deadline.js';

export async function readCurrentState(
  this: S3BucketProvider,
  physicalId: string,
  logicalId: string,
  _resourceType: string,
  _properties?: Record<string, unknown>,
  context?: ReadCurrentStateContext
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  const headAttempts = context?.afterOwnWrite === true ? OWN_WRITE_HEAD_ATTEMPTS : 1;
  for (let attempt = 1; ; attempt++) {
    try {
      await this.s3Client.send(new HeadBucketCommand({ Bucket: physicalId }));
      break;
    } catch (err) {
      const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
      if (
        err instanceof NoSuchBucket ||
        e.name === 'NotFound' ||
        e.name === 'NoSuchBucket' ||
        e.$metadata?.httpStatusCode === 404
      ) {
        // After an own write, confirm a HEAD 404 with a GET: a kept-alive us-east-1 connection can
        // keep answering HEAD 404 for the new bucket.
        if (headAttempts > 1 && (await bucketAnswersGet.call(this, physicalId))) break;
        if (attempt < headAttempts) {
          await deadlineRetrySleep(OWN_WRITE_HEAD_DELAY_MS, err);
          continue;
        }
        if (headAttempts > 1) {
          this.logger.debug(
            safeMsg`HeadBucket still answered 404 after ${String(headAttempts)} attempts right after cdkd's own write; ` +
              safeMsg`no observed baseline is captured for ${displaySafe(logicalId)}`
          );
        }
        return RESOURCE_NOT_FOUND;
      }
      throw err;
    }
  }

  const lifecycleWrite =
    context?.afterOwnWrite === true ? takeLifecycleWrite(this.s3Client, physicalId) : undefined;
  const lifecycleDeclared = lifecycleSettleTarget(lifecycleWrite, _properties, () =>
    warnUnsettledMember(this.logger, logicalId, 'AWS::S3::Bucket', 'LifecycleConfiguration')
  );

  const [
    versioning,
    encryption,
    ownership,
    pab,
    tags,
    lifecycle,
    cors,
    website,
    logging,
    notification,
    replication,
    objectLock,
    accelerate,
    metrics,
    analytics,
    intelligentTier,
    inventory,
    abac,
    metadata,
    defaultStorageClass,
  ] = await Promise.all([
    this.readVersioning(physicalId),
    this.readEncryption(physicalId),
    this.readOwnershipControls(physicalId),
    this.readPublicAccessBlock(physicalId),
    this.readTags(physicalId),
    lifecycleDeclared === undefined
      ? this.readLifecycle(physicalId)
      : this.readLifecycleBaseline(physicalId, lifecycleDeclared),
    this.readCors(physicalId),
    this.readWebsite(physicalId),
    this.readLogging(physicalId),
    this.readNotification(physicalId),
    this.readReplication(physicalId),
    this.readObjectLock(physicalId),
    this.readAccelerate(physicalId),
    this.readMetricsList(physicalId),
    this.readAnalyticsList(physicalId),
    this.readIntelligentTieringList(physicalId),
    this.readInventoryList(physicalId),
    this.readAbacStatus(physicalId, true),
    this.readMetadataForDrift(physicalId, true),
    readDefaultStorageClass.call(this, physicalId),
  ]);

  return {
    BucketName: physicalId,
    VersioningConfiguration: versioning,
    BucketEncryption: encryption,
    OwnershipControls: ownership,
    PublicAccessBlockConfiguration: pab,
    Tags: tags,
    ...(lifecycle !== undefined ? { LifecycleConfiguration: lifecycle } : {}),
    CorsConfiguration: cors,
    WebsiteConfiguration: website,
    LoggingConfiguration: logging,
    NotificationConfiguration: notification,
    ReplicationConfiguration: replication,
    ObjectLockConfiguration: objectLock,
    AccelerateConfiguration: accelerate,
    MetricsConfigurations: metrics,
    AnalyticsConfigurations: analytics,
    IntelligentTieringConfigurations: intelligentTier,
    InventoryConfigurations: inventory,
    // Emit only while non-default or declared, so baselines captured by older cdkd stay clean.
    ...(abac === ABAC_ENABLED || _properties?.['AbacStatus'] !== undefined
      ? { AbacStatus: abac ?? _properties?.['AbacStatus'] }
      : {}),
    ...(defaultStorageClass !== DEFAULT_STORAGE_CLASS_UNSET ||
    _properties?.['DefaultStorageClass'] !== undefined
      ? { DefaultStorageClass: defaultStorageClass }
      : {}),
    ...(metadata === 'unread'
      ? _properties?.['MetadataConfiguration'] !== undefined
        ? { MetadataConfiguration: _properties['MetadataConfiguration'] }
        : {}
      : metadata
        ? { MetadataConfiguration: metadataConfigurationFromSdk(metadata) }
        : {}),
  };
}

export async function readVersioning(
  this: S3BucketProvider,
  bucket: string
): Promise<Record<string, unknown>> {
  const resp = await this.s3Client.send(new GetBucketVersioningCommand({ Bucket: bucket }));
  return { Status: resp.Status ?? 'Suspended' };
}

export async function readOwnershipControls(
  this: S3BucketProvider,
  bucket: string
): Promise<Record<string, unknown>> {
  try {
    const resp = await this.s3Client.send(
      new GetBucketOwnershipControlsCommand({ Bucket: bucket })
    );
    return {
      Rules: (resp.OwnershipControls?.Rules ?? []).map((r) => ({
        ObjectOwnership: r.ObjectOwnership,
      })),
    };
  } catch (err) {
    const e = err as { name?: string };
    if (e.name === 'OwnershipControlsNotFoundError') {
      return { Rules: [] };
    }
    throw err;
  }
}
export async function readEncryption(
  this: S3BucketProvider,
  bucket: string
): Promise<Record<string, unknown>> {
  try {
    const resp = await this.s3Client.send(new GetBucketEncryptionCommand({ Bucket: bucket }));
    const rules = resp.ServerSideEncryptionConfiguration?.Rules ?? [];
    return {
      ServerSideEncryptionConfiguration: rules.map((rule) => {
        const out: Record<string, unknown> = {};
        const sse = rule.ApplyServerSideEncryptionByDefault;
        if (sse) {
          const sseOut: Record<string, unknown> = {};
          if (sse.SSEAlgorithm !== undefined) sseOut['SSEAlgorithm'] = sse.SSEAlgorithm;
          if (sse.KMSMasterKeyID !== undefined) sseOut['KMSMasterKeyID'] = sse.KMSMasterKeyID;
          out['ServerSideEncryptionByDefault'] = sseOut;
        }
        if (rule.BucketKeyEnabled !== undefined) out['BucketKeyEnabled'] = rule.BucketKeyEnabled;
        if (rule.BlockedEncryptionTypes?.EncryptionType !== undefined) {
          out['BlockedEncryptionTypes'] = {
            EncryptionType: rule.BlockedEncryptionTypes.EncryptionType,
          };
        }
        return out;
      }),
    };
  } catch (err) {
    const e = err as { name?: string };
    if (e.name === 'ServerSideEncryptionConfigurationNotFoundError') {
      return { ServerSideEncryptionConfiguration: [] };
    }
    throw err;
  }
}
export async function readPublicAccessBlock(
  this: S3BucketProvider,
  bucket: string
): Promise<Record<string, unknown>> {
  try {
    const resp = await this.s3Client.send(new GetPublicAccessBlockCommand({ Bucket: bucket }));
    const cfg = resp.PublicAccessBlockConfiguration;
    return {
      BlockPublicAcls: cfg?.BlockPublicAcls ?? false,
      BlockPublicPolicy: cfg?.BlockPublicPolicy ?? false,
      IgnorePublicAcls: cfg?.IgnorePublicAcls ?? false,
      RestrictPublicBuckets: cfg?.RestrictPublicBuckets ?? false,
    };
  } catch (err) {
    const e = err as { name?: string };
    if (e.name === 'NoSuchPublicAccessBlockConfiguration') {
      return {
        BlockPublicAcls: false,
        BlockPublicPolicy: false,
        IgnorePublicAcls: false,
        RestrictPublicBuckets: false,
      };
    }
    throw err;
  }
}
export async function readTags(
  this: S3BucketProvider,
  bucket: string
): Promise<Array<{ Key: string; Value: string }>> {
  try {
    const resp = await this.s3Client.send(new GetBucketTaggingCommand({ Bucket: bucket }));
    return normalizeAwsTagsToCfn(resp.TagSet);
  } catch (err) {
    const e = err as { name?: string };
    if (e.name === 'NoSuchTagSet') return [];
    throw err;
  }
}
export async function readLifecycle(
  this: S3BucketProvider,
  bucket: string
): Promise<Record<string, unknown>> {
  try {
    const resp = await this.s3Client.send(
      new GetBucketLifecycleConfigurationCommand({ Bucket: bucket })
    );
    const rules = resp.Rules ?? [];
    const lifecycleOut: Record<string, unknown> = {};
    // Emit whatever AWS returns: newer buckets default to `all_storage_classes_128K`, so
    // `varies_by_storage_class` is not "the default".
    if (resp.TransitionDefaultMinimumObjectSize !== undefined) {
      lifecycleOut['TransitionDefaultMinimumObjectSize'] = resp.TransitionDefaultMinimumObjectSize;
    }
    return {
      ...lifecycleOut,
      Rules: rules.map((r) => {
        const out: Record<string, unknown> = {};
        if (r.ID !== undefined) out['Id'] = r.ID;
        if (r.Status !== undefined) out['Status'] = r.Status;
        if (r.Prefix !== undefined) out['Prefix'] = r.Prefix;

        if (r.Expiration) {
          if (r.Expiration.Days !== undefined) out['ExpirationInDays'] = r.Expiration.Days;
          if (r.Expiration.Date !== undefined)
            out['ExpirationDate'] = r.Expiration.Date.toISOString();
          if (r.Expiration.ExpiredObjectDeleteMarker !== undefined)
            out['ExpiredObjectDeleteMarker'] = r.Expiration.ExpiredObjectDeleteMarker;
        }

        if (r.Transitions && r.Transitions.length > 0) {
          out['Transitions'] = r.Transitions.map((t) => {
            const item: Record<string, unknown> = {};
            if (t.Days !== undefined) item['TransitionInDays'] = t.Days;
            if (t.Date !== undefined) item['TransitionDate'] = t.Date.toISOString();
            if (t.StorageClass !== undefined) item['StorageClass'] = t.StorageClass;
            return item;
          });
        }

        if (r.NoncurrentVersionExpiration) {
          const nve: Record<string, unknown> = {};
          if (r.NoncurrentVersionExpiration.NoncurrentDays !== undefined)
            nve['NoncurrentDays'] = r.NoncurrentVersionExpiration.NoncurrentDays;
          if (r.NoncurrentVersionExpiration.NewerNoncurrentVersions !== undefined)
            nve['NewerNoncurrentVersions'] = r.NoncurrentVersionExpiration.NewerNoncurrentVersions;
          out['NoncurrentVersionExpiration'] = nve;
        }

        if (r.NoncurrentVersionTransitions && r.NoncurrentVersionTransitions.length > 0) {
          out['NoncurrentVersionTransitions'] = r.NoncurrentVersionTransitions.map((nvt) => {
            const item: Record<string, unknown> = {};
            if (nvt.NoncurrentDays !== undefined) item['TransitionInDays'] = nvt.NoncurrentDays;
            if (nvt.StorageClass !== undefined) item['StorageClass'] = nvt.StorageClass;
            if (nvt.NewerNoncurrentVersions !== undefined)
              item['NewerNoncurrentVersions'] = nvt.NewerNoncurrentVersions;
            return item;
          });
        }

        if (r.AbortIncompleteMultipartUpload) {
          out['AbortIncompleteMultipartUpload'] = {
            DaysAfterInitiation: r.AbortIncompleteMultipartUpload.DaysAfterInitiation,
          };
        }

        if (r.Filter) {
          const f = r.Filter as Record<string, unknown>;
          const cfnFilter: Record<string, unknown> = {};
          const and = f['And'] as Record<string, unknown> | undefined;
          const tagOnly = f['Tag'] as { Key?: string; Value?: string } | undefined;
          if (and) {
            if (and['Prefix'] !== undefined) cfnFilter['Prefix'] = and['Prefix'];
            if (and['Tags']) cfnFilter['TagFilters'] = and['Tags'];
            if (and['ObjectSizeGreaterThan'] !== undefined)
              cfnFilter['ObjectSizeGreaterThan'] = and['ObjectSizeGreaterThan'];
            if (and['ObjectSizeLessThan'] !== undefined)
              cfnFilter['ObjectSizeLessThan'] = and['ObjectSizeLessThan'];
          } else if (tagOnly) {
            cfnFilter['TagFilters'] = [tagOnly];
          } else {
            if (f['Prefix'] !== undefined) cfnFilter['Prefix'] = f['Prefix'];
            if (f['ObjectSizeGreaterThan'] !== undefined)
              cfnFilter['ObjectSizeGreaterThan'] = f['ObjectSizeGreaterThan'];
            if (f['ObjectSizeLessThan'] !== undefined)
              cfnFilter['ObjectSizeLessThan'] = f['ObjectSizeLessThan'];
          }
          if (Object.keys(cfnFilter).length > 0) out['Filter'] = cfnFilter;
        }

        return out;
      }),
    };
  } catch (err) {
    const e = err as { name?: string };
    if (e.name === 'NoSuchLifecycleConfiguration') return { Rules: [] };
    throw err;
  }
}
export async function readCors(
  this: S3BucketProvider,
  bucket: string
): Promise<Record<string, unknown>> {
  try {
    const resp = await this.s3Client.send(new GetBucketCorsCommand({ Bucket: bucket }));
    const rules = resp.CORSRules ?? [];
    return {
      CorsRules: rules.map((r) => {
        const out: Record<string, unknown> = {};
        if (r.ID !== undefined) out['Id'] = r.ID;
        if (r.AllowedHeaders !== undefined) out['AllowedHeaders'] = r.AllowedHeaders;
        if (r.AllowedMethods !== undefined) out['AllowedMethods'] = r.AllowedMethods;
        if (r.AllowedOrigins !== undefined) out['AllowedOrigins'] = r.AllowedOrigins;
        if (r.ExposeHeaders !== undefined) out['ExposedHeaders'] = r.ExposeHeaders;
        if (r.MaxAgeSeconds !== undefined) out['MaxAge'] = r.MaxAgeSeconds;
        return out;
      }),
    };
  } catch (err) {
    const e = err as { name?: string };
    if (e.name === 'NoSuchCORSConfiguration') return { CorsRules: [] };
    throw err;
  }
}
export async function readWebsite(
  this: S3BucketProvider,
  bucket: string
): Promise<Record<string, unknown>> {
  try {
    const resp = await this.s3Client.send(new GetBucketWebsiteCommand({ Bucket: bucket }));
    const out: Record<string, unknown> = {};
    if (resp.IndexDocument?.Suffix !== undefined) {
      out['IndexDocument'] = resp.IndexDocument.Suffix;
    }
    if (resp.ErrorDocument?.Key !== undefined) {
      out['ErrorDocument'] = resp.ErrorDocument.Key;
    }
    if (resp.RedirectAllRequestsTo) {
      const redirect: Record<string, unknown> = {};
      if (resp.RedirectAllRequestsTo.HostName !== undefined)
        redirect['HostName'] = resp.RedirectAllRequestsTo.HostName;
      if (resp.RedirectAllRequestsTo.Protocol !== undefined)
        redirect['Protocol'] = resp.RedirectAllRequestsTo.Protocol;
      out['RedirectAllRequestsTo'] = redirect;
    }
    if (resp.RoutingRules && resp.RoutingRules.length > 0) {
      out['RoutingRules'] = resp.RoutingRules.map((rr) => {
        const ruleOut: Record<string, unknown> = {};
        if (rr.Condition) {
          const c: Record<string, unknown> = {};
          if (rr.Condition.HttpErrorCodeReturnedEquals !== undefined)
            c['HttpErrorCodeReturnedEquals'] = rr.Condition.HttpErrorCodeReturnedEquals;
          if (rr.Condition.KeyPrefixEquals !== undefined)
            c['KeyPrefixEquals'] = rr.Condition.KeyPrefixEquals;
          ruleOut['RoutingRuleCondition'] = c;
        }
        if (rr.Redirect) {
          const r: Record<string, unknown> = {};
          if (rr.Redirect.HostName !== undefined) r['HostName'] = rr.Redirect.HostName;
          if (rr.Redirect.HttpRedirectCode !== undefined)
            r['HttpRedirectCode'] = rr.Redirect.HttpRedirectCode;
          if (rr.Redirect.Protocol !== undefined) r['Protocol'] = rr.Redirect.Protocol;
          if (rr.Redirect.ReplaceKeyPrefixWith !== undefined)
            r['ReplaceKeyPrefixWith'] = rr.Redirect.ReplaceKeyPrefixWith;
          if (rr.Redirect.ReplaceKeyWith !== undefined)
            r['ReplaceKeyWith'] = rr.Redirect.ReplaceKeyWith;
          ruleOut['RedirectRule'] = r;
        }
        return ruleOut;
      });
    }
    return out;
  } catch (err) {
    const e = err as { name?: string };
    if (e.name === 'NoSuchWebsiteConfiguration') return {};
    throw err;
  }
}
export async function readLogging(
  this: S3BucketProvider,
  bucket: string
): Promise<Record<string, unknown>> {
  const resp = await this.s3Client.send(new GetBucketLoggingCommand({ Bucket: bucket }));
  if (!resp.LoggingEnabled) return {};
  const out: Record<string, unknown> = {};
  if (resp.LoggingEnabled.TargetBucket !== undefined)
    out['DestinationBucketName'] = resp.LoggingEnabled.TargetBucket;
  if (resp.LoggingEnabled.TargetPrefix !== undefined)
    out['LogFilePrefix'] = resp.LoggingEnabled.TargetPrefix;
  const keyFormat = resp.LoggingEnabled.TargetObjectKeyFormat;
  if (keyFormat) {
    const cfnKeyFormat: Record<string, unknown> = {};
    if (keyFormat.SimplePrefix !== undefined) cfnKeyFormat['SimplePrefix'] = {};
    if (keyFormat.PartitionedPrefix) {
      const partitioned: Record<string, unknown> = {};
      if (keyFormat.PartitionedPrefix.PartitionDateSource !== undefined) {
        partitioned['PartitionDateSource'] = keyFormat.PartitionedPrefix.PartitionDateSource;
      }
      cfnKeyFormat['PartitionedPrefix'] = partitioned;
    }
    if (Object.keys(cfnKeyFormat).length > 0) out['TargetObjectKeyFormat'] = cfnKeyFormat;
  }
  return out;
}

async function bucketAnswersGet(this: S3BucketProvider, physicalId: string): Promise<boolean> {
  try {
    await this.s3Client.send(new GetBucketLocationCommand({ Bucket: physicalId }));
    return true;
  } catch (err) {
    if (!isNoSuchBucketError(err)) {
      // Log the error name only: an S3 message can echo the bucket name.
      this.logger.debug(
        safeMsg`GetBucketLocation could not confirm a bucket HeadBucket answered 404 for right after cdkd's own write (${err instanceof Error ? err.name : typeof err})`
      );
    }
    return false;
  }
}
