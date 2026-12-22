import type { KinesisStreamProvider } from '../kinesis-provider.js';
import {
  DescribeStreamCommand,
  DescribeStreamSummaryCommand,
  ListTagsForStreamCommand,
  ResourceNotFoundException,
  type Shard,
} from '@aws-sdk/client-kinesis';
import { isUsableAttemptedName } from '../../../state/unsettled-properties.js';
import { normalizeAwsTagsToCfn } from '../../import-helpers.js';
import type { ResourceNotFound } from '../../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../../types/resource.js';
import { isUsableMetricsList, expandShardLevelMetrics } from './shared.js';
import { rethrowIfThrottled } from '../../../deployment/guard-read-retry.js';
import { readUnlessReported } from '../../reported-mode.js';

/**
 * Must pair with `effectiveProperties`: state holds expanded metric names while the template may
 * say `ALL`.
 */
export function canonicalizeDesiredProperties(
  this: KinesisStreamProvider,
  resourceType: string,
  properties: Record<string, unknown>
): Record<string, unknown> {
  if (resourceType !== 'AWS::Kinesis::Stream') return properties;
  if (!('DesiredShardLevelMetrics' in properties)) return properties;
  const expanded = expandShardLevelMetrics(properties['DesiredShardLevelMetrics']);
  if (expanded === properties['DesiredShardLevelMetrics']) return properties;
  return { ...properties, DesiredShardLevelMetrics: expanded };
}

export function getDriftUnorderedPaths(
  this: KinesisStreamProvider,
  resourceType: string
): string[] {
  if (resourceType !== 'AWS::Kinesis::Stream') return [];
  return ['DesiredShardLevelMetrics'];
}

export async function readUnsettled(
  this: KinesisStreamProvider,
  physicalId: string,
  logicalId: string,
  resourceType: string,
  names: ReadonlySet<string>,
  recordedProperties?: Record<string, unknown>,
  desiredProperties?: Record<string, unknown>,
  attemptedItems?: ReadonlyMap<string, ReadonlySet<string>>
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  const live = await this.readCurrentState(physicalId, logicalId, resourceType);
  if (typeof live !== 'object' || live === null) return live;
  const out: Record<string, unknown> = { ...live };
  // `update()` disables previous metrics the template lacks, so include only named ones;
  // CloudFormation keeps out-of-band metrics.
  if (names.has('DesiredShardLevelMetrics') && Array.isArray(out['DesiredShardLevelMetrics'])) {
    const named = new Set(
      [recordedProperties, desiredProperties].flatMap((bag) => {
        const expanded = expandShardLevelMetrics(bag?.['DesiredShardLevelMetrics']);
        return isUsableMetricsList(expanded) ? expanded : [];
      })
    );
    for (const metric of attemptedItems?.get('DesiredShardLevelMetrics') ?? []) {
      if (metric !== 'ALL' && isUsableAttemptedName(metric)) named.add(metric);
    }
    // AWS can report the literal `ALL` for live metrics, so expand before projecting.
    const liveMetrics = expandShardLevelMetrics(out['DesiredShardLevelMetrics']);
    out['DesiredShardLevelMetrics'] = (
      Array.isArray(liveMetrics) ? (liveMetrics as unknown[]) : []
    ).filter((metric) => typeof metric === 'string' && named.has(metric));
  }
  if (!names.has('ShardCount')) return out;
  return { ...out, ShardCount: await this.getOpenShardCount(physicalId) };
}

export async function unsettledInTransition(
  this: KinesisStreamProvider,
  physicalId: string,
  _logicalId: string,
  _resourceType: string,
  names: ReadonlySet<string>
): Promise<ReadonlySet<string>> {
  try {
    const resp = await this.getClient().send(
      new DescribeStreamSummaryCommand({ StreamName: physicalId })
    );
    const status = resp.StreamDescriptionSummary?.StreamStatus;
    if (status !== 'UPDATING' && status !== 'CREATING') return new Set();
    return new Set([...names].filter((name) => name !== 'Tags'));
  } catch (error) {
    rethrowIfThrottled(error);
    return names;
  }
}

function openShardCount(
  summaryCount: number | undefined,
  shards: readonly Shard[] | undefined,
  hasMoreShards: boolean | undefined
): number | undefined {
  if (typeof summaryCount === 'number') return summaryCount;
  if (!shards || hasMoreShards === true) return undefined;
  return shards.filter((shard) => shard.SequenceNumberRange?.EndingSequenceNumber === undefined)
    .length;
}

export async function readCurrentState(
  this: KinesisStreamProvider,
  physicalId: string,
  _logicalId: string,
  resourceType: string,
  _properties?: Record<string, unknown>
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  if (resourceType !== 'AWS::Kinesis::Stream') return undefined;

  let stream;
  try {
    const resp = await this.getClient().send(new DescribeStreamCommand({ StreamName: physicalId }));
    stream = resp.StreamDescription;
  } catch (err) {
    if (err instanceof ResourceNotFoundException) return RESOURCE_NOT_FOUND;
    throw err;
  }
  if (!stream) return undefined;

  const result: Record<string, unknown> = {};
  if (stream.StreamName !== undefined) result['Name'] = stream.StreamName;
  const streamMode = stream.StreamModeDetails?.StreamMode;
  if (streamMode !== undefined) {
    result['StreamModeDetails'] = { StreamMode: streamMode };
  }
  if (stream.RetentionPeriodHours !== undefined) {
    result['RetentionPeriodHours'] = stream.RetentionPeriodHours;
  }
  {
    const encryption: Record<string, unknown> = {
      EncryptionType: stream.EncryptionType ?? 'NONE',
    };
    if (stream.KeyId !== undefined) encryption['KeyId'] = stream.KeyId;
    result['StreamEncryption'] = encryption;
  }

  result['DesiredShardLevelMetrics'] = (stream.EnhancedMonitoring ?? []).flatMap(
    (entry) => entry.ShardLevelMetrics ?? []
  );

  // Rethrow any failure except not-found: a snapshot missing this key shows as drift, and
  // `--accept` would then erase it from the baseline.
  try {
    const summaryResp = await this.getClient().send(
      new DescribeStreamSummaryCommand({ StreamName: physicalId })
    );
    // Count OPEN shards only (`Shards` lists closed ones too); omit only when AWS reports
    // ON_DEMAND, not when the mode is absent.
    const openShards = openShardCount(
      summaryResp.StreamDescriptionSummary?.OpenShardCount,
      stream.Shards,
      stream.HasMoreShards
    );
    if (readUnlessReported(streamMode, 'ON_DEMAND') && openShards !== undefined && openShards > 0) {
      result['ShardCount'] = openShards;
    }
    const maxRecordSize = summaryResp.StreamDescriptionSummary?.MaxRecordSizeInKiB;
    if (maxRecordSize !== undefined) result['MaxRecordSizeInKiB'] = maxRecordSize;
    const strategy = summaryResp.StreamDescriptionSummary?.RecordDistributionStrategy;
    if (strategy !== undefined) result['RecordDistributionStrategy'] = strategy;
  } catch (err) {
    if (err instanceof ResourceNotFoundException) return RESOURCE_NOT_FOUND;
    throw err;
  }

  try {
    const tagsResp = await this.getClient().send(
      new ListTagsForStreamCommand({ StreamName: physicalId })
    );
    const tags = normalizeAwsTagsToCfn(tagsResp.Tags);
    result['Tags'] = tags;
  } catch (err) {
    if (err instanceof ResourceNotFoundException) return RESOURCE_NOT_FOUND;
    throw err;
  }
  return result;
}
