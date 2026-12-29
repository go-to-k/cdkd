import {
  DescribeCacheClustersCommand,
  DescribeCacheSubnetGroupsCommand,
  ElastiCacheClient,
  type AZMode,
  type LogDeliveryConfigurationRequest,
} from '@aws-sdk/client-elasticache';
import { getLogger, type ConsoleLogger } from '../../utils/logger.js';
import type { MaskerFn } from '../masked-retry-logger.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import type { DeleteContext } from '../region-check.js';
import { errorNamed, readAbsenceInRegion } from '../resource-absence.js';
import type {
  ResourceProvider,
  ResourceCreateResult,
  ResourceUpdateResult,
  ResourceImportInput,
  ResourceImportResult,
  CreateContext,
  UpdateContext,
  ResourceNotFound,
} from '../../types/resource.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { ambientRegion } from '../../utils/stack-aws-scope.js';
import { withoutServerErrorRetries } from './ambiguous-create.js';
import {
  wrapCaughtError,
  wrapDeleteError,
  create,
  refuseCreate,
  update,
  deleteImpl,
  isNotFoundError,
} from './elasticache/core.js';
import {
  createSubnetGroup,
  updateSubnetGroup,
  deleteSubnetGroup,
  applySubnetGroupTagDiff,
} from './elasticache/subnet-group.js';
import {
  createCacheCluster,
  deleteCacheCluster,
  describeCacheCluster,
  waitForClusterAvailable,
  waitForClusterDeleted,
} from './elasticache/cache-cluster.js';
import {
  updateCacheCluster,
  warnTransitEncryptionNotApplied,
  planNodeChanges,
  warnNotAppliedInPlace,
  warnRemovalsLeftInPlace,
  buildLogDeliveryConfigurationsForUpdate,
  applyTagDiff,
} from './elasticache/cache-cluster-update.js';
import {
  readCurrentState,
  readCacheCluster,
  readSubnetGroup,
  attachTags,
} from './elasticache/read-state.js';
import { importImpl, importCacheCluster, importSubnetGroup } from './elasticache/import.js';
import { KEPT_ON_REMOVAL, PLACEMENT_ON_REMOVAL } from './elasticache/shared.js';
import { deadlineSleep } from '../../deployment/resource-deadline.js';

export { nodesToRemove } from './elasticache/shared.js';

// `Port` is left out: it is assigned with the endpoint, which can come after a `--no-wait`
// capture.
const CACHE_CLUSTER_KEYS: readonly string[] = [
  'AutoMinorVersionUpgrade',
  'CacheNodeType',
  'CacheParameterGroupName',
  'CacheSubnetGroupName',
  'ClusterName',
  'Engine',
  'EngineVersion',
  'IpDiscovery',
  'LogDeliveryConfigurations',
  'NetworkType',
  'NotificationTopicArn',
  'NumCacheNodes',
  'PreferredMaintenanceWindow',
  'SnapshotRetentionLimit',
  'SnapshotWindow',
  'Tags',
  'TransitEncryptionEnabled',
  'VpcSecurityGroupIds',
];

const SUBNET_GROUP_KEYS: readonly string[] = [
  'CacheSubnetGroupName',
  'Description',
  'SubnetIds',
  'Tags',
];

export class ElastiCacheProvider implements ResourceProvider {
  private client?: ElastiCacheClient;
  private createClient?: ElastiCacheClient;
  private readonly providerRegion: string | undefined;
  logger: ConsoleLogger = getLogger().child('ElastiCacheProvider');

  constructor(options?: { region?: string }) {
    this.providerRegion = options?.region ?? ambientRegion();
  }

  wrapCaughtError(
    mask: MaskerFn | undefined,
    error: unknown,
    build: (text: string) => ProvisioningError
  ): ProvisioningError {
    return wrapCaughtError.call(this, mask, error, build);
  }

  wrapDeleteError(
    mask: ((text: string) => string) | undefined,
    error: unknown,
    build: (text: string) => ProvisioningError
  ): ProvisioningError {
    return wrapDeleteError.call(this, mask, error, build);
  }

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::ElastiCache::SubnetGroup',
      new Set([
        'CacheSubnetGroupName',
        'CacheSubnetGroupDescription',
        'Description',
        'SubnetIds',
        'Tags',
      ]),
    ],
    [
      'AWS::ElastiCache::CacheCluster',
      new Set([
        'ClusterName',
        'Engine',
        'CacheNodeType',
        'NumCacheNodes',
        'CacheSubnetGroupName',
        'VpcSecurityGroupIds',
        'Port',
        'EngineVersion',
        'CacheParameterGroupName',
        'PreferredMaintenanceWindow',
        'AZMode',
        'PreferredAvailabilityZone',
        'PreferredAvailabilityZones',
        'SnapshotRetentionLimit',
        'SnapshotWindow',
        'AutoMinorVersionUpgrade',
        'Tags',
        'NotificationTopicArn',
        'SnapshotName',
        'SnapshotArns',
        'LogDeliveryConfigurations',
        'NetworkType',
        'IpDiscovery',
        'TransitEncryptionEnabled',
      ]),
    ],
  ]);

  unhandledByDesign = new Map<string, ReadonlyMap<string, string>>([
    [
      'AWS::ElastiCache::CacheCluster',
      new Map<string, string>([
        [
          'CacheSecurityGroupNames',
          'EC2-Classic-only — use VpcSecurityGroupIds for VPC-deployed clusters (EC2-Classic retired 2022-08-15)',
        ],
      ]),
    ],
  ]);

  removalHandledInUpdate = new Map<string, ReadonlySet<string>>([
    [
      'AWS::ElastiCache::CacheCluster',
      new Set<string>([
        'CacheSubnetGroupName',
        'ClusterName',
        'Engine',
        'NetworkType',
        'Port',
        'SnapshotName',
        'SnapshotArns',
        'CacheSecurityGroupNames',
        'CacheNodeType',
        'NumCacheNodes',
        'Tags',
        'LogDeliveryConfigurations',
        ...KEPT_ON_REMOVAL,
        ...PLACEMENT_ON_REMOVAL,
      ]),
    ],
  ]);

  getClient(): ElastiCacheClient {
    if (!this.client) {
      // Build both clients in this one call so they capture the same active identity.
      this.client = new ElastiCacheClient({
        ...ambientClientDefaults(),
        ...(this.providerRegion ? { region: this.providerRegion } : {}),
      });
      this.createClient = withoutServerErrorRetries(
        new ElastiCacheClient({
          ...ambientClientDefaults(),
          ...(this.providerRegion ? { region: this.providerRegion } : {}),
        })
      );
    }
    return this.client;
  }

  /**
   * No SDK 5xx retry on creates: there is no idempotency token, so a replayed success fails
   * "already exists".
   */
  getCreateClient(): ElastiCacheClient {
    this.getClient();
    return this.createClient as ElastiCacheClient;
  }

  create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    return create.call(this, logicalId, resourceType, properties, context);
  }

  refuseCreate(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): void {
    return refuseCreate.call(this, logicalId, resourceType, properties, context);
  }

  update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    return update.call(
      this,
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties,
      context
    );
  }

  delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    _properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void> {
    return deleteImpl.call(this, logicalId, physicalId, resourceType, _properties, context);
  }

  createSubnetGroup(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    mask?: MaskerFn
  ): Promise<ResourceCreateResult> {
    return createSubnetGroup.call(this, logicalId, resourceType, properties, mask);
  }

  updateSubnetGroup(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    mask?: MaskerFn
  ): Promise<ResourceUpdateResult> {
    return updateSubnetGroup.call(
      this,
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties,
      mask
    );
  }

  deleteSubnetGroup(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    context?: DeleteContext
  ): Promise<void> {
    return deleteSubnetGroup.call(this, logicalId, physicalId, resourceType, context);
  }

  createCacheCluster(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    mask?: MaskerFn
  ): Promise<ResourceCreateResult> {
    return createCacheCluster.call(this, logicalId, resourceType, properties, mask);
  }

  updateCacheCluster(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    mask?: MaskerFn,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    return updateCacheCluster.call(
      this,
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties,
      mask,
      context
    );
  }

  deleteCacheCluster(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    context?: DeleteContext
  ): Promise<void> {
    return deleteCacheCluster.call(this, logicalId, physicalId, resourceType, context);
  }

  warnTransitEncryptionNotApplied(
    logicalId: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    live: boolean | undefined
  ): void {
    return warnTransitEncryptionNotApplied.call(
      this,
      logicalId,
      properties,
      previousProperties,
      live
    );
  }

  planNodeChanges(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>
  ): Promise<{
    placement: { newAvailabilityZones: string[]; azMode: AZMode | undefined } | undefined;
    removeIds: string[];
  }> {
    return planNodeChanges.call(
      this,
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties
    );
  }

  warnNotAppliedInPlace(
    logicalId: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    placement: { azMode: AZMode | undefined } | undefined
  ): void {
    return warnNotAppliedInPlace.call(this, logicalId, properties, previousProperties, placement);
  }

  warnRemovalsLeftInPlace(
    logicalId: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context: UpdateContext | undefined
  ): void {
    return warnRemovalsLeftInPlace.call(this, logicalId, properties, previousProperties, context);
  }

  buildLogDeliveryConfigurationsForUpdate(
    newConfigs: LogDeliveryConfigurationRequest[] | undefined,
    previousConfigs: LogDeliveryConfigurationRequest[] | undefined
  ): LogDeliveryConfigurationRequest[] | undefined {
    return buildLogDeliveryConfigurationsForUpdate.call(this, newConfigs, previousConfigs);
  }

  applySubnetGroupTagDiff(
    arn: string,
    resourceType: string,
    logicalId: string,
    oldTagsRaw: unknown,
    newTagsRaw: unknown,
    liveTags: Array<{ Key: string; Value: string }>
  ): Promise<void> {
    return applySubnetGroupTagDiff.call(
      this,
      arn,
      resourceType,
      logicalId,
      oldTagsRaw,
      newTagsRaw,
      liveTags
    );
  }

  applyTagDiff(
    arn: string,
    resourceType: string,
    logicalId: string,
    oldTagsRaw: unknown,
    newTagsRaw: unknown
  ): Promise<void> {
    return applyTagDiff.call(this, arn, resourceType, logicalId, oldTagsRaw, newTagsRaw);
  }

  isNotFoundError(error: unknown, faultName: string): boolean {
    return isNotFoundError.call(this, error, faultName);
  }

  async createPendingStatus(physicalId: string, resourceType: string): Promise<string | undefined> {
    if (resourceType !== 'AWS::ElastiCache::CacheCluster') return undefined;
    const status = (await this.describeCacheCluster(physicalId))?.CacheClusterStatus;
    return status === 'available' ? undefined : (status ?? 'unknown');
  }

  describeCacheCluster(cacheClusterId: string) {
    return describeCacheCluster.call(this, cacheClusterId);
  }

  waitForClusterAvailable(
    cacheClusterId: string,
    maxWaitMs?: number,
    expectedNodeType?: string,
    removedNodeIds?: readonly string[],
    signal?: AbortSignal
  ): Promise<void> {
    return waitForClusterAvailable.call(
      this,
      cacheClusterId,
      maxWaitMs,
      expectedNodeType,
      removedNodeIds,
      signal
    );
  }

  waitForClusterDeleted(
    logicalId: string,
    cacheClusterId: string,
    maxWaitMs?: number
  ): Promise<void> {
    return waitForClusterDeleted.call(this, logicalId, cacheClusterId, maxWaitMs);
  }

  sleep(ms: number): Promise<void> {
    return deadlineSleep(ms);
  }

  /**
   * DescribeCacheClusters returns no SnapshotArns, SnapshotName or AZMode; node zones cannot
   * reveal AZMode.
   */
  getDriftUnknownPaths(resourceType: string): string[] {
    return resourceType === 'AWS::ElastiCache::CacheCluster'
      ? ['SnapshotArns', 'SnapshotName', 'AZMode']
      : [];
  }

  readCurrentState(
    physicalId: string,
    _logicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return readCurrentState.call(this, physicalId, _logicalId, resourceType, properties);
  }

  getDriftReadbackKeys(resourceType: string): readonly string[] {
    switch (resourceType) {
      case 'AWS::ElastiCache::CacheCluster':
        return CACHE_CLUSTER_KEYS;
      case 'AWS::ElastiCache::SubnetGroup':
        return SUBNET_GROUP_KEYS;
      default:
        return [];
    }
  }

  /** ElastiCache stores both ids lower-cased; a `deleting` cluster still exists. */
  async readResourceAbsence(
    physicalId: string,
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<boolean | undefined> {
    if (physicalId === '' || physicalId.startsWith('arn:')) return undefined;
    const client = this.getClient();
    const same = (id: string | undefined): boolean =>
      id !== undefined && id.toLowerCase() === physicalId.toLowerCase();
    const answer = <T>(items: T[] | undefined, idOf: (item: T) => string | undefined) =>
      items === undefined
        ? undefined
        : items.length === 0
          ? true
          : items.length === 1 && same(idOf(items[0]!))
            ? false
            : undefined;
    if (resourceType === 'AWS::ElastiCache::CacheCluster') {
      return readAbsenceInRegion(
        client,
        context.expectedRegion,
        async () => {
          const r = await client.send(
            new DescribeCacheClustersCommand({ CacheClusterId: physicalId })
          );
          return answer(r.CacheClusters, (c) => c.CacheClusterId);
        },
        (e) => errorNamed(e, 'CacheClusterNotFoundFault')
      );
    }
    if (resourceType === 'AWS::ElastiCache::SubnetGroup') {
      return readAbsenceInRegion(
        client,
        context.expectedRegion,
        async () => {
          const r = await client.send(
            new DescribeCacheSubnetGroupsCommand({ CacheSubnetGroupName: physicalId })
          );
          return answer(r.CacheSubnetGroups, (g) => g.CacheSubnetGroupName);
        },
        (e) => errorNamed(e, 'CacheSubnetGroupNotFoundFault')
      );
    }
    return undefined;
  }

  readCacheCluster(
    physicalId: string,
    properties?: Record<string, unknown>
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return readCacheCluster.call(this, physicalId, properties);
  }

  readSubnetGroup(
    physicalId: string
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return readSubnetGroup.call(this, physicalId);
  }

  attachTags(result: Record<string, unknown>, arn: string): Promise<void> {
    return attachTags.call(this, result, arn);
  }

  import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return importImpl.call(this, input);
  }

  importCacheCluster(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return importCacheCluster.call(this, input);
  }

  importSubnetGroup(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return importSubnetGroup.call(this, input);
  }
}
