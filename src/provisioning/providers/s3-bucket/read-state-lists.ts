/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return */
import { ABAC_DISABLED } from './metadata.js';
import {
  GetBucketAbacCommand,
  GetBucketAccelerateConfigurationCommand,
  GetBucketNotificationConfigurationCommand,
  GetBucketReplicationCommand,
  GetObjectLockConfigurationCommand,
  ListBucketAnalyticsConfigurationsCommand,
  ListBucketIntelligentTieringConfigurationsCommand,
  ListBucketInventoryConfigurationsCommand,
  ListBucketMetricsConfigurationsCommand,
  NoSuchBucket,
} from '@aws-sdk/client-s3';
import type { S3BucketProvider } from '../s3-bucket-provider.js';
import { caughtErrorName } from './shared.js';
import { safeMsg } from '../../../utils/display-safe.js';

/**
 * SDK `Events` is a list, CFn `Event` a scalar: emit `Event` for one, keep longer lists as
 * `Events`, matching foldNotificationEvents.
 */
export function emitNotificationEvents(
  this: S3BucketProvider,
  target: Record<string, unknown>,
  events?: string[]
): void {
  if (events === undefined) return;
  if (events.length === 1) target['Event'] = events[0];
  else target['Events'] = events;
}
export async function readNotification(
  this: S3BucketProvider,
  bucket: string
): Promise<Record<string, unknown>> {
  const resp = await this.s3Client.send(
    new GetBucketNotificationConfigurationCommand({ Bucket: bucket })
  );
  const out: Record<string, unknown> = {};
  if (resp.TopicConfigurations && resp.TopicConfigurations.length > 0) {
    out['TopicConfigurations'] = resp.TopicConfigurations.map((t) => {
      const e: Record<string, unknown> = {};
      if (t.Id !== undefined) e['Id'] = t.Id;
      if (t.TopicArn !== undefined) e['Topic'] = t.TopicArn;
      this.emitNotificationEvents(e, t.Events);
      if (t.Filter) e['Filter'] = this.sdkNotifFilterToCfn(t.Filter);
      return e;
    });
  }
  if (resp.QueueConfigurations && resp.QueueConfigurations.length > 0) {
    out['QueueConfigurations'] = resp.QueueConfigurations.map((q) => {
      const e: Record<string, unknown> = {};
      if (q.Id !== undefined) e['Id'] = q.Id;
      if (q.QueueArn !== undefined) e['Queue'] = q.QueueArn;
      this.emitNotificationEvents(e, q.Events);
      if (q.Filter) e['Filter'] = this.sdkNotifFilterToCfn(q.Filter);
      return e;
    });
  }
  if (resp.LambdaFunctionConfigurations && resp.LambdaFunctionConfigurations.length > 0) {
    out['LambdaConfigurations'] = resp.LambdaFunctionConfigurations.map((l) => {
      const e: Record<string, unknown> = {};
      if (l.Id !== undefined) e['Id'] = l.Id;
      if (l.LambdaFunctionArn !== undefined) e['Function'] = l.LambdaFunctionArn;
      this.emitNotificationEvents(e, l.Events);
      if (l.Filter) e['Filter'] = this.sdkNotifFilterToCfn(l.Filter);
      return e;
    });
  }
  // Always emit, `false` included, in the CFn shape; otherwise drift is permanent.
  out['EventBridgeConfiguration'] = {
    EventBridgeEnabled: resp.EventBridgeConfiguration !== undefined,
  };
  return out;
}
export function sdkNotifFilterToCfn(
  this: S3BucketProvider,
  filter: unknown
): Record<string, unknown> {
  if (!filter || typeof filter !== 'object') return {};
  const f = filter as Record<string, unknown>;
  const key = f['Key'] as Record<string, unknown> | undefined;
  if (!key) return {};
  const filterRules = key['FilterRules'] as Array<{ Name?: string; Value?: string }> | undefined;
  if (!filterRules) return {};
  return {
    S3Key: {
      Rules: filterRules.map((r) => ({ Name: r.Name, Value: r.Value })),
    },
  };
}
export async function readReplication(
  this: S3BucketProvider,
  bucket: string
): Promise<Record<string, unknown>> {
  try {
    const resp = await this.s3Client.send(new GetBucketReplicationCommand({ Bucket: bucket }));
    const cfg = resp.ReplicationConfiguration;
    if (!cfg) return {};
    const out: Record<string, unknown> = {};
    if (cfg.Role !== undefined) out['Role'] = cfg.Role;
    if (cfg.Rules) {
      out['Rules'] = cfg.Rules.map((r) => {
        const ruleOut: Record<string, unknown> = {};
        if (r.ID !== undefined) ruleOut['Id'] = r.ID;
        if (r.Status !== undefined) ruleOut['Status'] = r.Status;
        if (r.Priority !== undefined) ruleOut['Priority'] = r.Priority;
        if (r.Prefix !== undefined) ruleOut['Prefix'] = r.Prefix;
        if (r.Destination) {
          const d: Record<string, unknown> = {};
          if (r.Destination.Bucket !== undefined) d['Bucket'] = r.Destination.Bucket;
          if (r.Destination.Account !== undefined) d['Account'] = r.Destination.Account;
          if (r.Destination.StorageClass !== undefined)
            d['StorageClass'] = r.Destination.StorageClass;
          // Emit only members AWS returned: drift compares `Rules` wholesale, and state JSON drops
          // undefined keys.
          const acl = r.Destination.AccessControlTranslation;
          if (acl?.Owner !== undefined) {
            d['AccessControlTranslation'] = { Owner: acl.Owner };
          }
          const enc = r.Destination.EncryptionConfiguration;
          if (enc?.ReplicaKmsKeyID !== undefined) {
            d['EncryptionConfiguration'] = { ReplicaKmsKeyID: enc.ReplicaKmsKeyID };
          }
          const rtIn = r.Destination.ReplicationTime;
          if (rtIn) {
            const rt: Record<string, unknown> = {};
            if (rtIn.Status !== undefined) rt['Status'] = rtIn.Status;
            if (rtIn.Time?.Minutes !== undefined) rt['Time'] = { Minutes: rtIn.Time.Minutes };
            if (Object.keys(rt).length > 0) d['ReplicationTime'] = rt;
          }
          const metricsIn = r.Destination.Metrics;
          if (metricsIn) {
            const m: Record<string, unknown> = {};
            if (metricsIn.Status !== undefined) m['Status'] = metricsIn.Status;
            if (metricsIn.EventThreshold?.Minutes !== undefined) {
              m['EventThreshold'] = { Minutes: metricsIn.EventThreshold.Minutes };
            }
            if (Object.keys(m).length > 0) d['Metrics'] = m;
          }
          ruleOut['Destination'] = d;
        }
        if (r.SourceSelectionCriteria) {
          const criteria: Record<string, unknown> = {};
          const replicaMods = r.SourceSelectionCriteria.ReplicaModifications;
          if (replicaMods?.Status !== undefined) {
            criteria['ReplicaModifications'] = { Status: replicaMods.Status };
          }
          const sseKms = r.SourceSelectionCriteria.SseKmsEncryptedObjects;
          if (sseKms?.Status !== undefined) {
            criteria['SseKmsEncryptedObjects'] = { Status: sseKms.Status };
          }
          if (Object.keys(criteria).length > 0) ruleOut['SourceSelectionCriteria'] = criteria;
        }
        if (r.Filter) {
          const f = r.Filter as Record<string, unknown>;
          const cfnFilter: Record<string, unknown> = {};
          const and = f['And'] as Record<string, unknown> | undefined;
          const tagOnly = f['Tag'] as { Key?: string; Value?: string } | undefined;
          if (and) {
            const innerAnd: Record<string, unknown> = {};
            if (and['Prefix'] !== undefined) innerAnd['Prefix'] = and['Prefix'];
            const tags = and['Tags'] as Array<{ Key?: string; Value?: string }> | undefined;
            if (tags && tags.length > 0) innerAnd['TagFilters'] = tags;
            cfnFilter['And'] = innerAnd;
          } else if (tagOnly) {
            cfnFilter['TagFilter'] = tagOnly;
          } else if (f['Prefix'] !== undefined) {
            cfnFilter['Prefix'] = f['Prefix'];
          }
          if (Object.keys(cfnFilter).length > 0) ruleOut['Filter'] = cfnFilter;
        }
        if (r.DeleteMarkerReplication?.Status !== undefined) {
          ruleOut['DeleteMarkerReplication'] = {
            Status: r.DeleteMarkerReplication.Status,
          };
        }
        return ruleOut;
      });
    }
    return out;
  } catch (err) {
    const e = err as { name?: string };
    if (e.name === 'ReplicationConfigurationNotFoundError') return {};
    throw err;
  }
}

export async function isLiveObjectLocked(
  this: S3BucketProvider,
  bucketName: string,
  unreadNote: '' | '; treating it as locked'
): Promise<boolean | undefined> {
  try {
    return (await this.readObjectLock(bucketName))['ObjectLockEnabled'] === 'Enabled';
  } catch (error) {
    this.logger.debug(
      safeMsg`Could not read the Object Lock configuration of bucket ${this.shown(bucketName)} back (${caughtErrorName(error)})${unreadNote}`
    );
    return undefined;
  }
}
export async function readObjectLock(
  this: S3BucketProvider,
  bucket: string
): Promise<Record<string, unknown>> {
  try {
    const resp = await this.s3Client.send(
      new GetObjectLockConfigurationCommand({ Bucket: bucket })
    );
    const cfg = resp.ObjectLockConfiguration;
    if (!cfg) return {};
    const out: Record<string, unknown> = {};
    if (cfg.ObjectLockEnabled !== undefined) out['ObjectLockEnabled'] = cfg.ObjectLockEnabled;
    if (cfg.Rule?.DefaultRetention) {
      const r = cfg.Rule.DefaultRetention;
      const retention: Record<string, unknown> = {};
      if (r.Mode !== undefined) retention['Mode'] = r.Mode;
      if (r.Days !== undefined) retention['Days'] = r.Days;
      if (r.Years !== undefined) retention['Years'] = r.Years;
      if (r.DefaultEventHold !== undefined) {
        const eventHold: Record<string, unknown> = {};
        if (r.DefaultEventHold.Days !== undefined) eventHold['Days'] = r.DefaultEventHold.Days;
        if (r.DefaultEventHold.Years !== undefined) eventHold['Years'] = r.DefaultEventHold.Years;
        retention['DefaultEventHold'] = eventHold;
      }
      out['Rule'] = { DefaultRetention: retention };
    }
    return out;
  } catch (err) {
    const e = err as { name?: string };
    if (
      e.name === 'ObjectLockConfigurationNotFoundError' ||
      e.name === 'NoSuchBucketConfiguration'
    ) {
      return {};
    }
    throw err;
  }
}

/**
 * `strict` (drift): only a missing bucket yields undefined, other failures throw. Non-strict
 * (create re-adoption) must never fail the deploy.
 */
export async function readAbacStatus(
  this: S3BucketProvider,
  bucket: string,
  strict = false
): Promise<string | undefined> {
  try {
    const resp = await this.s3Client.send(new GetBucketAbacCommand({ Bucket: bucket }));
    return resp.AbacStatus?.Status ?? ABAC_DISABLED;
  } catch (err) {
    if (strict && !isBucketGone(err)) throw err;
    this.logger.debug(
      safeMsg`Could not read AbacStatus of ${this.shown(bucket)} (${caughtErrorName(err)})`
    );
    return undefined;
  }
}

export function isBucketGone(err: unknown): boolean {
  return err instanceof NoSuchBucket || (err as { name?: string } | null)?.name === 'NoSuchBucket';
}
export async function readAccelerate(
  this: S3BucketProvider,
  bucket: string
): Promise<Record<string, unknown>> {
  const resp = await this.s3Client.send(
    new GetBucketAccelerateConfigurationCommand({ Bucket: bucket })
  );
  return { AccelerationStatus: resp.Status ?? 'Suspended' };
}
export async function readMetricsList(
  this: S3BucketProvider,
  bucket: string
): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = [];
  let continuationToken: string | undefined;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const resp = await this.s3Client.send(
      new ListBucketMetricsConfigurationsCommand({
        Bucket: bucket,
        ContinuationToken: continuationToken,
      })
    );
    for (const c of resp.MetricsConfigurationList ?? []) {
      out.push(this.metricsSdkToCfn(c as unknown as Record<string, unknown>));
    }
    if (!resp.IsTruncated) break;
    continuationToken = resp.NextContinuationToken;
  }
  return out;
}
export function metricsSdkToCfn(
  this: S3BucketProvider,
  c: Record<string, unknown>
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (c['Id'] !== undefined) out['Id'] = c['Id'];
  const f = c['Filter'] as Record<string, unknown> | undefined;
  if (f) {
    const and = f['And'] as Record<string, unknown> | undefined;
    const tagOnly = f['Tag'] as { Key?: string; Value?: string } | undefined;
    if (and) {
      if (and['Prefix'] !== undefined) out['Prefix'] = and['Prefix'];
      if (and['Tags']) out['TagFilters'] = and['Tags'];
      if (and['AccessPointArn'] !== undefined) out['AccessPointArn'] = and['AccessPointArn'];
    } else if (tagOnly) {
      out['TagFilters'] = [tagOnly];
    } else {
      if (f['Prefix'] !== undefined) out['Prefix'] = f['Prefix'];
      if (f['AccessPointArn'] !== undefined) out['AccessPointArn'] = f['AccessPointArn'];
    }
  }
  return out;
}
export async function readAnalyticsList(
  this: S3BucketProvider,
  bucket: string
): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = [];
  let continuationToken: string | undefined;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const resp = await this.s3Client.send(
      new ListBucketAnalyticsConfigurationsCommand({
        Bucket: bucket,
        ContinuationToken: continuationToken,
      })
    );
    for (const c of resp.AnalyticsConfigurationList ?? []) {
      out.push(this.analyticsSdkToCfn(c as unknown as Record<string, unknown>));
    }
    if (!resp.IsTruncated) break;
    continuationToken = resp.NextContinuationToken;
  }
  return out;
}
export function analyticsSdkToCfn(
  this: S3BucketProvider,
  c: Record<string, unknown>
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (c['Id'] !== undefined) out['Id'] = c['Id'];
  const f = c['Filter'] as Record<string, unknown> | undefined;
  if (f) {
    const and = f['And'] as Record<string, unknown> | undefined;
    const tagOnly = f['Tag'] as { Key?: string; Value?: string } | undefined;
    if (and) {
      if (and['Prefix'] !== undefined) out['Prefix'] = and['Prefix'];
      if (and['Tags']) out['TagFilters'] = and['Tags'];
    } else if (tagOnly) {
      out['TagFilters'] = [tagOnly];
    } else if (f['Prefix'] !== undefined) {
      out['Prefix'] = f['Prefix'];
    }
  }
  const sca = c['StorageClassAnalysis'] as Record<string, unknown> | undefined;
  if (sca?.['DataExport']) {
    const dataExport = sca['DataExport'] as Record<string, unknown>;
    const dest = dataExport['Destination'] as Record<string, unknown> | undefined;
    const s3Dest = dest?.['S3BucketDestination'] as Record<string, unknown> | undefined;
    // CFn `Destination` is flat (no `S3BucketDestination`). Analytics has `BucketAccountId`,
    // inventory `AccountId`.
    const dataExportCfn: Record<string, unknown> = {};
    if (dataExport['OutputSchemaVersion'] !== undefined) {
      dataExportCfn['OutputSchemaVersion'] = dataExport['OutputSchemaVersion'];
    }
    if (s3Dest) {
      const cfnDest: Record<string, unknown> = {};
      if (s3Dest['Bucket'] !== undefined) cfnDest['BucketArn'] = s3Dest['Bucket'];
      if (s3Dest['BucketAccountId'] !== undefined) {
        cfnDest['BucketAccountId'] = s3Dest['BucketAccountId'];
      }
      if (s3Dest['Format'] !== undefined) cfnDest['Format'] = s3Dest['Format'];
      if (s3Dest['Prefix'] !== undefined) cfnDest['Prefix'] = s3Dest['Prefix'];
      dataExportCfn['Destination'] = cfnDest;
    }
    out['StorageClassAnalysis'] = { DataExport: dataExportCfn };
  }
  return out;
}
export async function readIntelligentTieringList(
  this: S3BucketProvider,
  bucket: string
): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = [];
  let continuationToken: string | undefined;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const resp = await this.s3Client.send(
      new ListBucketIntelligentTieringConfigurationsCommand({
        Bucket: bucket,
        ContinuationToken: continuationToken,
      })
    );
    for (const c of resp.IntelligentTieringConfigurationList ?? []) {
      out.push(this.intelligentTieringSdkToCfn(c as unknown as Record<string, unknown>));
    }
    if (!resp.IsTruncated) break;
    continuationToken = resp.NextContinuationToken;
  }
  return out;
}
export function intelligentTieringSdkToCfn(
  this: S3BucketProvider,
  c: Record<string, unknown>
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (c['Id'] !== undefined) out['Id'] = c['Id'];
  if (c['Status'] !== undefined) out['Status'] = c['Status'];
  if (c['Tierings']) {
    const tierings = c['Tierings'] as Array<Record<string, unknown>>;
    out['Tierings'] = tierings.map((t) => ({
      AccessTier: t['AccessTier'],
      Days: t['Days'],
    }));
  }
  const f = c['Filter'] as Record<string, unknown> | undefined;
  if (f) {
    const and = f['And'] as Record<string, unknown> | undefined;
    const tagOnly = f['Tag'] as { Key?: string; Value?: string } | undefined;
    if (and) {
      if (and['Prefix'] !== undefined) out['Prefix'] = and['Prefix'];
      if (and['Tags']) out['TagFilters'] = and['Tags'];
    } else if (tagOnly) {
      out['TagFilters'] = [tagOnly];
    } else if (f['Prefix'] !== undefined) {
      out['Prefix'] = f['Prefix'];
    }
  }
  return out;
}
export async function readInventoryList(
  this: S3BucketProvider,
  bucket: string
): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = [];
  let continuationToken: string | undefined;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const resp = await this.s3Client.send(
      new ListBucketInventoryConfigurationsCommand({
        Bucket: bucket,
        ContinuationToken: continuationToken,
      })
    );
    for (const c of resp.InventoryConfigurationList ?? []) {
      out.push(this.inventorySdkToCfn(c as unknown as Record<string, unknown>));
    }
    if (!resp.IsTruncated) break;
    continuationToken = resp.NextContinuationToken;
  }
  return out;
}
export function inventorySdkToCfn(
  this: S3BucketProvider,
  c: Record<string, unknown>
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (c['Id'] !== undefined) out['Id'] = c['Id'];
  if (c['IsEnabled'] !== undefined) out['Enabled'] = c['IsEnabled'];
  if (c['IncludedObjectVersions'] !== undefined)
    out['IncludedObjectVersions'] = c['IncludedObjectVersions'];
  const schedule = c['Schedule'] as Record<string, unknown> | undefined;
  if (schedule?.['Frequency'] !== undefined) out['ScheduleFrequency'] = schedule['Frequency'];
  if (c['OptionalFields'] !== undefined) out['OptionalFields'] = c['OptionalFields'];
  const dest = c['Destination'] as Record<string, unknown> | undefined;
  const s3Dest = dest?.['S3BucketDestination'] as Record<string, unknown> | undefined;
  if (s3Dest) {
    const cfnDest: Record<string, unknown> = {};
    if (s3Dest['Bucket'] !== undefined) cfnDest['BucketArn'] = s3Dest['Bucket'];
    if (s3Dest['AccountId'] !== undefined) cfnDest['BucketAccountId'] = s3Dest['AccountId'];
    if (s3Dest['Format'] !== undefined) cfnDest['Format'] = s3Dest['Format'];
    if (s3Dest['Prefix'] !== undefined) cfnDest['Prefix'] = s3Dest['Prefix'];
    out['Destination'] = cfnDest;
  }
  const filter = c['Filter'] as Record<string, unknown> | undefined;
  if (filter?.['Prefix'] !== undefined) out['Prefix'] = filter['Prefix'];
  return out;
}
