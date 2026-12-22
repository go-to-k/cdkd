import type { ElastiCacheProvider } from '../elasticache-provider.js';
import {
  DescribeCacheClustersCommand,
  DescribeCacheSubnetGroupsCommand,
  ListTagsForResourceCommand,
  type LogDeliveryConfiguration,
} from '@aws-sdk/client-elasticache';
import { inDeclaredOrder } from '../../declared-order.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { normalizeAwsTagsToCfn } from '../../import-helpers.js';
import type { ResourceNotFound } from '../../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../../types/resource.js';

export async function readCurrentState(
  this: ElastiCacheProvider,
  physicalId: string,
  _logicalId: string,
  resourceType: string,
  properties?: Record<string, unknown>
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  switch (resourceType) {
    case 'AWS::ElastiCache::CacheCluster':
      return this.readCacheCluster(physicalId, properties);
    case 'AWS::ElastiCache::SubnetGroup':
      return this.readSubnetGroup(physicalId);
    default:
      return undefined;
  }
}

export async function readCacheCluster(
  this: ElastiCacheProvider,
  physicalId: string,
  properties?: Record<string, unknown>
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  let cluster;
  try {
    const resp = await this.getClient().send(
      new DescribeCacheClustersCommand({
        CacheClusterId: physicalId,
        ShowCacheNodeInfo: true,
      })
    );
    cluster = resp.CacheClusters?.[0];
  } catch (err) {
    // Only the fault NAME proves the resource is gone; a mere message match means "cannot tell".
    if ((err as { name?: unknown } | null)?.name === 'CacheClusterNotFoundFault')
      return RESOURCE_NOT_FOUND;
    if (this.isNotFoundError(err, 'CacheClusterNotFoundFault')) return undefined;
    throw err;
  }
  if (!cluster) return RESOURCE_NOT_FOUND;

  const result: Record<string, unknown> = {};
  if (cluster.CacheClusterId !== undefined) result['ClusterName'] = cluster.CacheClusterId;
  if (cluster.Engine !== undefined) result['Engine'] = cluster.Engine;
  if (cluster.CacheNodeType !== undefined) result['CacheNodeType'] = cluster.CacheNodeType;
  if (cluster.NumCacheNodes !== undefined) result['NumCacheNodes'] = cluster.NumCacheNodes;
  if (cluster.CacheSubnetGroupName !== undefined) {
    result['CacheSubnetGroupName'] = cluster.CacheSubnetGroupName;
  }
  if (cluster.EngineVersion !== undefined) result['EngineVersion'] = cluster.EngineVersion;
  if (cluster.CacheParameterGroup?.CacheParameterGroupName !== undefined) {
    result['CacheParameterGroupName'] = cluster.CacheParameterGroup.CacheParameterGroupName;
  }
  if (cluster.PreferredMaintenanceWindow !== undefined) {
    result['PreferredMaintenanceWindow'] = cluster.PreferredMaintenanceWindow;
  }
  if (cluster.PreferredAvailabilityZone !== undefined) {
    result['PreferredAvailabilityZone'] = cluster.PreferredAvailabilityZone;
  }
  if (cluster.SnapshotRetentionLimit !== undefined) {
    result['SnapshotRetentionLimit'] = cluster.SnapshotRetentionLimit;
  }
  if (cluster.SnapshotWindow !== undefined) result['SnapshotWindow'] = cluster.SnapshotWindow;
  if (cluster.AutoMinorVersionUpgrade !== undefined) {
    result['AutoMinorVersionUpgrade'] = cluster.AutoMinorVersionUpgrade;
  }
  if (
    cluster.NotificationConfiguration?.TopicArn !== undefined &&
    cluster.NotificationConfiguration.TopicStatus !== 'inactive'
  ) {
    result['NotificationTopicArn'] = cluster.NotificationConfiguration.TopicArn;
  }
  if (cluster.IpDiscovery !== undefined) result['IpDiscovery'] = cluster.IpDiscovery;
  if (cluster.NetworkType !== undefined) result['NetworkType'] = cluster.NetworkType;
  // TransitEncryptionEnabled is redis-only on input, though Describe also returns it for
  // memcached.
  if (cluster.Engine === 'redis' && cluster.TransitEncryptionEnabled !== undefined) {
    result['TransitEncryptionEnabled'] = cluster.TransitEncryptionEnabled;
  }
  if (cluster.CacheNodes?.[0]?.Endpoint?.Port !== undefined) {
    result['Port'] = cluster.CacheNodes[0].Endpoint.Port;
  }
  const sgIds = (cluster.SecurityGroups ?? [])
    .map((sg) => sg.SecurityGroupId)
    .filter((id): id is string => !!id);
  result['VpcSecurityGroupIds'] = sgIds;
  result['LogDeliveryConfigurations'] = readbackLogDelivery(
    cluster.LogDeliveryConfigurations ?? [],
    properties?.['LogDeliveryConfigurations']
  );
  const declaredZones = properties?.['PreferredAvailabilityZones'];
  if (Array.isArray(declaredZones)) {
    result['PreferredAvailabilityZones'] = inDeclaredOrder(
      (cluster.CacheNodes ?? []).flatMap((node) =>
        node.CacheNodeStatus !== 'deleting' && node.CustomerAvailabilityZone !== undefined
          ? [node.CustomerAvailabilityZone]
          : []
      ),
      (zone) => zone,
      declaredZones
    );
  }

  if (cluster.ARN) await this.attachTags(result, cluster.ARN);
  return result;
}

const LEAVING_LOG_DELIVERY_STATUSES: ReadonlySet<string> = new Set(['disabling']);

function readbackLogDelivery(
  live: readonly LogDeliveryConfiguration[],
  declared: unknown
): Record<string, unknown>[] {
  const entries = live
    .filter((config) => !LEAVING_LOG_DELIVERY_STATUSES.has(config.Status ?? ''))
    .map((config) => {
      const entry: Record<string, unknown> = {};
      if (config.LogType !== undefined) entry['LogType'] = config.LogType;
      if (config.DestinationType !== undefined) entry['DestinationType'] = config.DestinationType;
      const details = config.DestinationDetails;
      if (details !== undefined) {
        const out: Record<string, unknown> = {};
        const logGroup = details.CloudWatchLogsDetails?.LogGroup;
        if (logGroup !== undefined) out['CloudWatchLogsDetails'] = { LogGroup: logGroup };
        const stream = details.KinesisFirehoseDetails?.DeliveryStream;
        if (stream !== undefined) out['KinesisFirehoseDetails'] = { DeliveryStream: stream };
        entry['DestinationDetails'] = out;
      }
      if (config.LogFormat !== undefined) entry['LogFormat'] = config.LogFormat;
      return entry;
    });
  return inDeclaredOrder(
    entries,
    (entry) => entry['LogType'] as string | undefined,
    Array.isArray(declared)
      ? declared.map((d) =>
          d !== null && typeof d === 'object' ? (d as Record<string, unknown>)['LogType'] : d
        )
      : undefined
  );
}

export async function readSubnetGroup(
  this: ElastiCacheProvider,
  physicalId: string
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  let group;
  try {
    const resp = await this.getClient().send(
      new DescribeCacheSubnetGroupsCommand({ CacheSubnetGroupName: physicalId })
    );
    group = resp.CacheSubnetGroups?.[0];
  } catch (err) {
    if ((err as { name?: unknown } | null)?.name === 'CacheSubnetGroupNotFoundFault')
      return RESOURCE_NOT_FOUND;
    if (this.isNotFoundError(err, 'CacheSubnetGroupNotFoundFault')) return undefined;
    throw err;
  }
  if (!group) return RESOURCE_NOT_FOUND;

  const result: Record<string, unknown> = {};
  if (group.CacheSubnetGroupName !== undefined) {
    result['CacheSubnetGroupName'] = group.CacheSubnetGroupName;
  }
  if (group.CacheSubnetGroupDescription !== undefined) {
    // Emit both `Description` (CFn) and `CacheSubnetGroupDescription` (AWS): state files may use
    // either.
    result['CacheSubnetGroupDescription'] = group.CacheSubnetGroupDescription;
    result['Description'] = group.CacheSubnetGroupDescription;
  }
  const subnetIds = (group.Subnets ?? [])
    .map((s) => s.SubnetIdentifier)
    .filter((id): id is string => !!id);
  result['SubnetIds'] = subnetIds;
  if (group.ARN) await this.attachTags(result, group.ARN);
  return result;
}

const TAGGED_RESOURCE_NOT_FOUND_FAULTS: ReadonlySet<string> = new Set([
  'CacheClusterNotFoundFault',
  'CacheSubnetGroupNotFoundFault',
]);

export async function attachTags(
  this: ElastiCacheProvider,
  result: Record<string, unknown>,
  arn: string
): Promise<void> {
  try {
    const tagsResp = await this.getClient().send(
      new ListTagsForResourceCommand({ ResourceName: arn })
    );
    const tags = normalizeAwsTagsToCfn(tagsResp.TagList);
    result['Tags'] = tags;
  } catch (err) {
    const name = (err as { name?: unknown } | null)?.name;
    if (typeof name !== 'string' || !TAGGED_RESOURCE_NOT_FOUND_FAULTS.has(name)) throw err;
    this.logger.debug(
      `ElastiCache ListTagsForResource(${arn}) failed: ${describeAwsFailure(err).detail}`
    );
  }
}
