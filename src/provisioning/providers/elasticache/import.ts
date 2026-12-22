import type { ElastiCacheProvider } from '../elasticache-provider.js';
import {
  DescribeCacheClustersCommand,
  DescribeCacheSubnetGroupsCommand,
} from '@aws-sdk/client-elasticache';
import { resolveExplicitPhysicalId } from '../../import-helpers.js';
import { cacheClusterAttributes } from './cache-cluster-attributes.js';
import type { ResourceImportInput, ResourceImportResult } from '../../../types/resource.js';

export async function importImpl(
  this: ElastiCacheProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  switch (input.resourceType) {
    case 'AWS::ElastiCache::CacheCluster':
      return this.importCacheCluster(input);
    case 'AWS::ElastiCache::SubnetGroup':
      return this.importSubnetGroup(input);
    default:
      return null;
  }
}

export async function importCacheCluster(
  this: ElastiCacheProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  const explicit = resolveExplicitPhysicalId(input, 'ClusterName');
  if (explicit) {
    try {
      const resp = await this.getClient().send(
        new DescribeCacheClustersCommand({ CacheClusterId: explicit, ShowCacheNodeInfo: true })
      );
      const c = resp.CacheClusters?.[0];
      return c?.CacheClusterId
        ? { physicalId: c.CacheClusterId, attributes: cacheClusterAttributes(c) }
        : null;
    } catch (err) {
      if (this.isNotFoundError(err, 'CacheClusterNotFoundFault')) return null;
      throw err;
    }
  }

  // No `aws:cdk:path` tag walk: AWS rejects `aws:` tag writes, so no real resource has that tag.
  return null;
}

export async function importSubnetGroup(
  this: ElastiCacheProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  const explicit = resolveExplicitPhysicalId(input, 'CacheSubnetGroupName');
  if (explicit) {
    try {
      const resp = await this.getClient().send(
        new DescribeCacheSubnetGroupsCommand({ CacheSubnetGroupName: explicit })
      );
      const g = resp.CacheSubnetGroups?.[0];
      return g?.CacheSubnetGroupName
        ? { physicalId: g.CacheSubnetGroupName, attributes: {} }
        : null;
    } catch (err) {
      if (this.isNotFoundError(err, 'CacheSubnetGroupNotFoundFault')) return null;
      throw err;
    }
  }

  return null;
}
