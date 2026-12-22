import type { CacheCluster } from '@aws-sdk/client-elasticache';
import { definedAttributes, stringifyIfAssigned } from '../../attribute-map.js';

/**
 * `attributes` REPLACES the record on update: create, update and import must all build it here. An
 * unassigned endpoint stays absent, never ''.
 */
export function cacheClusterAttributes(cluster: CacheCluster | undefined): Record<string, unknown> {
  // CloudFormation does not answer a Memcached `RedisEndpoint` with the first node's endpoint, so
  // do not record it.
  const node =
    cluster?.Engine?.toLowerCase() === 'memcached' ? undefined : cluster?.CacheNodes?.[0]?.Endpoint;
  const configuration = cluster?.ConfigurationEndpoint;
  return definedAttributes({
    'RedisEndpoint.Address': node?.Address,
    'RedisEndpoint.Port': stringifyIfAssigned(node?.Port),
    'ConfigurationEndpoint.Address': configuration?.Address,
    'ConfigurationEndpoint.Port': stringifyIfAssigned(configuration?.Port),
  });
}
