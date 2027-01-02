import type { ElastiCacheProvider } from '../elasticache-provider.js';
import {
  ModifyCacheClusterCommand,
  type ModifyCacheClusterCommandInput,
  AddTagsToResourceCommand,
  RemoveTagsFromResourceCommand,
  type AZMode,
  type LogDeliveryConfigurationRequest,
  type IpDiscovery,
} from '@aws-sdk/client-elasticache';
import { isDeepStrictEqual } from 'node:util';
import type { MaskerFn } from '../../masked-retry-logger.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { planTagDiff, tagPlanWarning, refuseMalformedDesiredTags } from '../../tag-list.js';
import type { ResourceUpdateResult, UpdateContext } from '../../../types/resource.js';
import {
  nodeTypeModifyWaitMs,
  availabilityZonesNotCovered,
  nodesToRemove,
  KEPT_ON_REMOVAL,
  PLACEMENT_ON_REMOVAL,
  removalWarnings,
} from './shared.js';
import { cacheClusterAttributes } from './cache-cluster-attributes.js';
import { sendWhenCacheClusterAvailable } from './cache-cluster.js';
import { keptFields } from '../../kept-list-members.js';

export async function updateCacheCluster(
  this: ElastiCacheProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  mask?: MaskerFn,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  this.logger.debug(`Updating CacheCluster ${logicalId}: ${physicalId}`);
  refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);

  try {
    // Absent or `[]` sends no SecurityGroupIds: CloudFormation keeps the live groups in both
    // cases.
    const rawSgIds = properties['VpcSecurityGroupIds'] as string[] | undefined;
    const sgIds = rawSgIds && rawSgIds.length > 0 ? rawSgIds : undefined;

    // Removing SnapshotRetentionLimit, AutoMinorVersionUpgrade or NotificationTopicArn sends
    // nothing: CloudFormation keeps the live value.
    const notificationTopicArn = properties['NotificationTopicArn'] as string | undefined;

    // Sent on every update, as CloudFormation does, so a drifted live node type is scaled back.
    const desiredNodeType = properties['CacheNodeType'] as string | undefined;
    const planNodes = (): ReturnType<typeof this.planNodeChanges> =>
      this.planNodeChanges(logicalId, physicalId, resourceType, properties, previousProperties);
    let nodeChanges = await planNodes();

    const modify = ({
      placement,
      removeIds,
    }: typeof nodeChanges): ModifyCacheClusterCommandInput => ({
      CacheClusterId: physicalId,
      NumCacheNodes:
        properties['NumCacheNodes'] != null ? Number(properties['NumCacheNodes']) : undefined,
      ...(desiredNodeType !== undefined && { CacheNodeType: desiredNodeType }),
      ...(placement && {
        NewAvailabilityZones: placement.newAvailabilityZones,
        ...(placement.azMode !== undefined && { AZMode: placement.azMode }),
      }),
      ...(removeIds.length > 0 && {
        CacheNodeIdsToRemove: removeIds,
      }),
      SecurityGroupIds: sgIds,
      CacheParameterGroupName: properties['CacheParameterGroupName'] as string | undefined,
      EngineVersion: properties['EngineVersion'] as string | undefined,
      PreferredMaintenanceWindow: properties['PreferredMaintenanceWindow'] as string | undefined,
      SnapshotRetentionLimit:
        properties['SnapshotRetentionLimit'] != null
          ? Number(properties['SnapshotRetentionLimit'])
          : undefined,
      SnapshotWindow: properties['SnapshotWindow'] as string | undefined,
      AutoMinorVersionUpgrade: properties['AutoMinorVersionUpgrade'] as boolean | undefined,
      NotificationTopicArn: notificationTopicArn,
      ...(notificationTopicArn !== undefined && { NotificationTopicStatus: 'active' }),
      LogDeliveryConfigurations: this.buildLogDeliveryConfigurationsForUpdate(
        properties['LogDeliveryConfigurations'] as LogDeliveryConfigurationRequest[] | undefined,
        previousProperties['LogDeliveryConfigurations'] as
          | LogDeliveryConfigurationRequest[]
          | undefined
      ),
      IpDiscovery: properties['IpDiscovery'] as IpDiscovery | undefined,
      ApplyImmediately: true,
    });
    let refused = false;
    await sendWhenCacheClusterAvailable.call(this, logicalId, physicalId, 'deploy', async () => {
      // A cluster that is not available can list no nodes, so plan again from what it has now.
      if (refused) nodeChanges = await planNodes();
      refused = true;
      await this.getClient().send(new ModifyCacheClusterCommand(modify(nodeChanges)));
    });
    this.warnNotAppliedInPlace(logicalId, properties, previousProperties, nodeChanges.placement);

    this.logger.debug(`Successfully updated CacheCluster ${logicalId}`);

    // Also wait for the new node type: the status can still read `available` right after the
    // Modify returns.
    if (desiredNodeType !== undefined || nodeChanges.removeIds.length > 0) {
      await this.waitForClusterAvailable(
        physicalId,
        nodeTypeModifyWaitMs(),
        desiredNodeType,
        nodeChanges.removeIds
      );
    } else {
      await this.waitForClusterAvailable(physicalId);
    }

    const described = await this.describeCacheCluster(physicalId);
    this.warnTransitEncryptionNotApplied(
      logicalId,
      properties,
      previousProperties,
      described?.TransitEncryptionEnabled
    );

    if (described?.ARN) {
      await this.applyTagDiff(
        described.ARN,
        resourceType,
        logicalId,
        previousProperties['Tags'],
        properties['Tags']
      );
    }

    this.warnRemovalsLeftInPlace(logicalId, properties, previousProperties, context);

    const attributes = cacheClusterAttributes(described);

    return {
      physicalId,
      wasReplaced: false,
      attributes,
      ...keptFields(resourceType, properties, context?.desiredFromAwsReadback),
    };
  } catch (error) {
    if (error instanceof ProvisioningError) throw error;
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update CacheCluster ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

export function warnTransitEncryptionNotApplied(
  this: ElastiCacheProvider,
  logicalId: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  live: boolean | undefined
): void {
  const next = properties['TransitEncryptionEnabled'];
  if (next === undefined) return;
  const prev = previousProperties['TransitEncryptionEnabled'] ?? false;
  if (isDeepStrictEqual(next, prev)) return;
  const current = live ?? prev;
  if (isDeepStrictEqual(next, current)) return;
  const state = current === true ? 'ENABLED' : 'DISABLED';
  this.logger.warn(
    safeMsg`CacheCluster ${logicalId}: the cluster still has encryption in transit ${state} ` +
      safeMsg`(the template now says TransitEncryptionEnabled: ${String(next)}). ` +
      `ModifyCacheCluster cannot change it, and CloudFormation leaves it unchanged too; ` +
      `to change it, replace the cluster, for example by changing its logical ID.`
  );
}

export async function planNodeChanges(
  this: ElastiCacheProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>
): Promise<{
  placement: { newAvailabilityZones: string[]; azMode: AZMode | undefined } | undefined;
  removeIds: string[];
}> {
  const none = { placement: undefined, removeIds: [] };
  const desiredZones = properties['PreferredAvailabilityZones'];
  const zones =
    Array.isArray(desiredZones) && desiredZones.length > 0 ? (desiredZones as string[]) : undefined;
  const countChanged =
    String(properties['NumCacheNodes']) !== String(previousProperties['NumCacheNodes']);
  if (
    !countChanged &&
    (zones === undefined ||
      isDeepStrictEqual(zones, previousProperties['PreferredAvailabilityZones']))
  ) {
    return none;
  }
  if (
    zones === undefined &&
    !(Number(properties['NumCacheNodes']) < Number(previousProperties['NumCacheNodes']))
  ) {
    return none;
  }
  const live = await this.describeCacheCluster(physicalId);
  const liveNodes = (live?.CacheNodes ?? []).map((n) => ({
    id: n.CacheNodeId,
    zone: n.CustomerAvailabilityZone,
  }));
  const desiredCount =
    properties['NumCacheNodes'] != null ? Number(properties['NumCacheNodes']) : undefined;

  // Remove nodes only if the template lowered the count and the live count matches the previous
  // one; else a scaled cluster loses too many.
  const previousCount = Number(previousProperties['NumCacheNodes']);
  const templateLowered = Number(properties['NumCacheNodes']) < previousCount;
  let removeIds: string[] = [];
  if (templateLowered && desiredCount !== undefined && desiredCount < liveNodes.length) {
    if (liveNodes.length !== previousCount) {
      throw new ProvisioningError(
        safeMsg`Cannot update CacheCluster ${logicalId}: the template lowers NumCacheNodes from ${String(previousCount)} ` +
          safeMsg`to ${String(desiredCount)}, but the cluster has ${String(liveNodes.length)} nodes, so ` +
          `the removal would delete nodes the template change does not account for. Deploy ` +
          `NumCacheNodes set to the live count first, then lower it.`,
        resourceType,
        logicalId,
        physicalId
      );
    }
    const plan = nodesToRemove(liveNodes, desiredCount, zones);
    if (plan === undefined) {
      throw new ProvisioningError(
        safeMsg`Cannot update CacheCluster ${logicalId}: lowering NumCacheNodes to ${String(desiredCount)} ` +
          `with this PreferredAvailabilityZones list needs a node removed and a node added in a ` +
          `zone no live node occupies, in one update, which ModifyCacheCluster cannot do. ` +
          `Replace the cluster (for example by changing its logical ID), or list only zones the kept nodes occupy.`,
        resourceType,
        logicalId,
        physicalId
      );
    }
    removeIds = plan;
    this.logger.info(
      safeMsg`CacheCluster ${logicalId}: NumCacheNodes ${String(previousProperties['NumCacheNodes'])} -> ${String(desiredCount)}, removing cache nodes ${removeIds.join(', ')}`
    );
  }

  // AWS refuses a node removal and addition in one Modify, so a decrease sends no new zones.
  const newAvailabilityZones =
    zones === undefined || removeIds.length > 0
      ? []
      : availabilityZonesNotCovered(
          zones,
          liveNodes
            .filter((n) => n.id === undefined || !removeIds.includes(n.id))
            .map((n) => n.zone)
            .filter((z): z is string => typeof z === 'string')
        );
  const placement =
    newAvailabilityZones.length > 0
      ? { newAvailabilityZones, azMode: properties['AZMode'] as AZMode | undefined }
      : undefined;
  return { placement, removeIds };
}

export function warnNotAppliedInPlace(
  this: ElastiCacheProvider,
  logicalId: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  placement: { azMode: AZMode | undefined } | undefined
): void {
  const changed = (next: unknown, prev: unknown): boolean =>
    next !== undefined && !isDeepStrictEqual(next, prev);
  const notApplied: string[] = [];
  const reasons: string[] = [];
  if (
    changed(
      properties['PreferredAvailabilityZone'],
      previousProperties['PreferredAvailabilityZone']
    )
  ) {
    notApplied.push('PreferredAvailabilityZone');
    reasons.push(
      'ModifyCacheCluster cannot change PreferredAvailabilityZone, and CloudFormation leaves it unchanged too'
    );
  }
  if (
    placement?.azMode === undefined &&
    changed(properties['AZMode'], previousProperties['AZMode'])
  ) {
    notApplied.push('AZMode');
    reasons.push(
      'ModifyCacheCluster carries AZMode only beside NewAvailabilityZones, and this change adds no node in a zone the live nodes do not cover'
    );
  }
  if (notApplied.length === 0) return;
  this.logger.warn(
    safeMsg`CacheCluster ${logicalId}: the ${notApplied.join(', ')} change is not applied to the ` +
      safeMsg`existing cluster (${reasons.join('; ')}). To apply it, replace the cluster, for ` +
      `example by changing its logical ID.`
  );
}

export function warnRemovalsLeftInPlace(
  this: ElastiCacheProvider,
  logicalId: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context: UpdateContext | undefined
): void {
  if (context?.desiredFromAwsReadback) return;
  const removed = context?.removedProperties;
  const wasRemoved = (key: string): boolean =>
    removed !== undefined
      ? removed.has(key)
      : properties[key] === undefined && previousProperties[key] !== undefined;
  const lines = removalWarnings(
    logicalId,
    KEPT_ON_REMOVAL.filter(wasRemoved),
    PLACEMENT_ON_REMOVAL.filter(wasRemoved),
    context?.replayingState ? 'rollback' : 'deploy'
  );
  for (const line of lines) this.logger.warn(line);
}

/**
 * ModifyCacheCluster merges per LogType: a removed log type must be sent as `{ LogType, Enabled:
 * false }`.
 */
export function buildLogDeliveryConfigurationsForUpdate(
  this: ElastiCacheProvider,
  newConfigs: LogDeliveryConfigurationRequest[] | undefined,
  previousConfigs: LogDeliveryConfigurationRequest[] | undefined
): LogDeliveryConfigurationRequest[] | undefined {
  const kept = newConfigs ?? [];
  const keptLogTypes = new Set(
    kept.map((c) => c.LogType).filter((t): t is NonNullable<typeof t> => t !== undefined)
  );
  const disables: LogDeliveryConfigurationRequest[] = (previousConfigs ?? [])
    .filter((c) => c.LogType !== undefined && !keptLogTypes.has(c.LogType))
    .map((c) => ({ LogType: c.LogType, Enabled: false }));
  const merged = [...kept, ...disables];
  return merged.length > 0 ? merged : undefined;
}

export async function applyTagDiff(
  this: ElastiCacheProvider,
  arn: string,
  resourceType: string,
  logicalId: string,
  oldTagsRaw: unknown,
  newTagsRaw: unknown
): Promise<void> {
  const plan = planTagDiff(oldTagsRaw, newTagsRaw);
  const tagWarning = tagPlanWarning(plan, resourceType, logicalId);
  if (tagWarning !== undefined) {
    this.logger.warn(tagWarning);
  }
  const tagsToAdd = [...plan.set].map(([Key, Value]) => ({ Key, Value }));
  const tagsToRemove = plan.remove;

  if (tagsToRemove.length > 0) {
    await this.getClient().send(
      new RemoveTagsFromResourceCommand({ ResourceName: arn, TagKeys: tagsToRemove })
    );
    this.logger.debug(`Removed ${tagsToRemove.length} tag(s) from ElastiCache resource ${arn}`);
  }
  if (tagsToAdd.length > 0) {
    await this.getClient().send(
      new AddTagsToResourceCommand({ ResourceName: arn, Tags: tagsToAdd })
    );
    this.logger.debug(`Added/updated ${tagsToAdd.length} tag(s) on ElastiCache resource ${arn}`);
  }
}
