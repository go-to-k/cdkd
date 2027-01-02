import type { ElastiCacheProvider } from '../elasticache-provider.js';
import { joinUnlessDatabaseGone } from '../../confirm-delete-miss.js';
import { rethrowDeleteStarted } from '../../delete-started.js';
import { sdkWaitCapMs } from '../../resource-timeout-registry.js';
import {
  CreateCacheClusterCommand,
  DeleteCacheClusterCommand,
  DescribeCacheClustersCommand,
  type AZMode,
  type LogDeliveryConfigurationRequest,
  type NetworkType,
  type IpDiscovery,
  DescribeSnapshotsCommand,
} from '@aws-sdk/client-elasticache';
import {
  joinsInFlightDelete,
  type InFlightDeleteSite,
} from '../../final-snapshot/in-flight-delete.js';
import type { MaskerFn } from '../../masked-retry-logger.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { markCreatedBeforeFailure } from '../../auxiliary-failure.js';
import { reportCreatedResource } from '../../created-resource-sink.js';
import { withoutRefusedEmptyLists } from '../../refused-empty-lists.js';
import { generatedNameFor } from '../../resource-name.js';
import { storedName } from '../../stored-name.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { refuseMalformedDesiredTags } from '../../tag-list.js';
import type { CreateContext, ResourceCreateResult } from '../../../types/resource.js';
import { cacheDeleteWaitMs, MODIFY_DROPPED_AFTER_MS, TERMINAL_CLUSTER_STATUSES } from './shared.js';
import { cacheClusterAttributes } from './cache-cluster-attributes.js';
import { isTerminalDbWaitStatus } from '../deletion-protection-compensation.js';
import {
  modifyDbInstanceWhenAvailable,
  type InstanceModifyRetryOptions,
} from '../db-instance-modify-retry.js';
import { enclosingDeadlineRemainingMs } from '../../../deployment/resource-deadline.js';
import {
  abortableSleep,
  deferReadiness,
  throwIfReadinessAborted,
} from '../../deferred-readiness.js';
import { isCacheClusterGone } from '../../final-snapshot/in-flight-delete.js';
import { readsStatusAgain, waitReads } from '../../status-read-again.js';

export function cacheClusterCreatePreflight(
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  _context?: CreateContext
): { tags: ReturnType<typeof refuseMalformedDesiredTags> } {
  return { tags: refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId) };
}

export async function createCacheCluster(
  this: ElastiCacheProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  mask?: MaskerFn
): Promise<ResourceCreateResult> {
  this.logger.debug(`Creating CacheCluster ${logicalId}`);
  const { tags } = cacheClusterCreatePreflight(logicalId, resourceType, properties);
  properties = withoutRefusedEmptyLists(resourceType, properties, 'create');

  const cacheClusterId = storedName(
    'AWS::ElastiCache::CacheCluster',
    (properties['ClusterName'] as string | undefined) ||
      generatedNameFor('AWS::ElastiCache::CacheCluster', logicalId)
  );

  let clusterCreated = false;
  try {
    await this.getCreateClient().send(
      new CreateCacheClusterCommand({
        CacheClusterId: cacheClusterId,
        Engine: properties['Engine'] as string,
        CacheNodeType: properties['CacheNodeType'] as string,
        NumCacheNodes:
          properties['NumCacheNodes'] != null ? Number(properties['NumCacheNodes']) : undefined,
        CacheSubnetGroupName: properties['CacheSubnetGroupName'] as string | undefined,
        SecurityGroupIds: properties['VpcSecurityGroupIds'] as string[] | undefined,
        Port: properties['Port'] != null ? Number(properties['Port']) : undefined,
        EngineVersion: properties['EngineVersion'] as string | undefined,
        CacheParameterGroupName: properties['CacheParameterGroupName'] as string | undefined,
        PreferredMaintenanceWindow: properties['PreferredMaintenanceWindow'] as string | undefined,
        AZMode: properties['AZMode'] as AZMode | undefined,
        PreferredAvailabilityZone: properties['PreferredAvailabilityZone'] as string | undefined,
        PreferredAvailabilityZones: properties['PreferredAvailabilityZones'] as
          | string[]
          | undefined,
        SnapshotRetentionLimit:
          properties['SnapshotRetentionLimit'] != null
            ? Number(properties['SnapshotRetentionLimit'])
            : undefined,
        SnapshotWindow: properties['SnapshotWindow'] as string | undefined,
        AutoMinorVersionUpgrade: properties['AutoMinorVersionUpgrade'] as boolean | undefined,
        NotificationTopicArn: properties['NotificationTopicArn'] as string | undefined,
        SnapshotName: properties['SnapshotName'] as string | undefined,
        SnapshotArns: properties['SnapshotArns'] as string[] | undefined,
        LogDeliveryConfigurations: properties['LogDeliveryConfigurations'] as
          | LogDeliveryConfigurationRequest[]
          | undefined,
        NetworkType: properties['NetworkType'] as NetworkType | undefined,
        IpDiscovery: properties['IpDiscovery'] as IpDiscovery | undefined,
        TransitEncryptionEnabled: properties['TransitEncryptionEnabled'] as boolean | undefined,
        ...(tags.length > 0 && { Tags: tags }),
      })
    );
    clusterCreated = true;
    reportCreatedResource(logicalId, resourceType, cacheClusterId);

    this.logger.debug(`Successfully created CacheCluster ${logicalId}: ${cacheClusterId}`);

    if (process.env['CDKD_NO_WAIT'] !== 'true') {
      await this.waitForClusterAvailable(cacheClusterId);
    } else {
      deferReadiness(logicalId, resourceType, cacheClusterId, (signal) =>
        this.waitForClusterAvailable(cacheClusterId, undefined, undefined, undefined, signal)
      );
    }

    const described = await this.describeCacheCluster(cacheClusterId);

    const attributes = cacheClusterAttributes(described);

    return {
      physicalId: cacheClusterId,
      attributes,
    };
  } catch (error) {
    const thrown =
      error instanceof ProvisioningError
        ? error
        : this.wrapCaughtError(
            mask,
            error,
            (text) =>
              new ProvisioningError(
                `Failed to create CacheCluster ${logicalId}: ${text}`,
                resourceType,
                logicalId,
                cacheClusterId,
                error instanceof Error ? error : undefined
              )
          );
    if (clusterCreated) {
      markCreatedBeforeFailure(thrown, logicalId, resourceType, cacheClusterId);
    }
    throw thrown;
  }
}

export async function deleteCacheCluster(
  this: ElastiCacheProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context?: DeleteContext
): Promise<void> {
  this.logger.debug(`Deleting CacheCluster ${logicalId}`);

  try {
    // Memcached rejects a final snapshot; surface that error, matching CloudFormation's
    // DELETE_FAILED.
    const finalSnapshotId = context?.finalSnapshotIdentifier;
    const sendDelete = (): Promise<unknown> =>
      this.getClient().send(
        new DeleteCacheClusterCommand({
          CacheClusterId: physicalId,
          ...(finalSnapshotId ? { FinalSnapshotIdentifier: finalSnapshotId } : {}),
        })
      );
    const site = cacheClusterInFlightSite.call(this, physicalId, resourceType);
    const sendSettled = async (): Promise<void> => {
      try {
        await sendDelete();
      } catch (error) {
        if (!isCacheClusterBusy(error) || (await joinsInFlightDelete(error, finalSnapshotId, site)))
          throw error;
        let refusal: unknown = error;
        let deleting = false;
        const verdict = deleteVerdict();
        await sendWhenCacheClusterAvailable
          .call(
            this,
            logicalId,
            physicalId,
            'destroy',
            () => {
              // The refusal already in hand stands for the first send.
              const answer = refusal === undefined ? sendDelete() : Promise.reject(refusal);
              refusal = undefined;
              return answer;
            },
            (status) => {
              deleting = status === 'deleting';
              return verdict(status);
            }
          )
          .catch((waitError: unknown) => {
            // The caller joins that delete, or finds that it does not take the snapshot. Sending
            // again could delete a new cluster of the same name.
            throw deleting ? error : waitError;
          });
      }
    };
    try {
      await sendSettled();
    } catch (deleteError) {
      // Wait on a delete already under way. Confirm it by cluster STATUS or, under a final
      // snapshot, by the snapshot it is taking, never by the error message.
      if (isCacheClusterGone(deleteError)) {
        await joinUnlessDatabaseGone(
          this,
          deleteError,
          {
            logicalId,
            physicalId,
            resourceType,
            noun: 'CacheCluster',
            deleteCall: 'DeleteCacheCluster',
            readCall: 'DescribeCacheClusters',
            readStatus: async () =>
              (await this.describeCacheCluster(physicalId))?.CacheClusterStatus,
            isNotFound: isCacheClusterGone,
            takesFinalSnapshot:
              finalSnapshotId === undefined
                ? undefined
                : () =>
                    joinsInFlightDelete(deleteError, finalSnapshotId, { ...site, faults: 'any' }),
          },
          context
        );
      } else if (!(await joinsInFlightDelete(deleteError, finalSnapshotId, site))) {
        throw deleteError;
      }
      this.logger.debug(safeMsg`CacheCluster ${logicalId} is already deleting; waiting for it`);
    }
    // Do not log the snapshot id: it embeds the physical id, which may be secret-derived.
    if (finalSnapshotId) {
      this.logger.info(
        `Deleting CacheCluster ${logicalId} with a final snapshot (DeletionPolicy: Snapshot)`
      );
    }

    this.logger.debug(`Successfully initiated deletion of CacheCluster ${logicalId}`);

    await this.waitForClusterDeleted(logicalId, physicalId, cacheDeleteWaitMs()).catch(
      rethrowDeleteStarted
    );
  } catch (error) {
    if (isCacheClusterGone(error)) {
      const clientRegion = await this.getClient().config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      this.logger.debug(`CacheCluster ${logicalId} does not exist, skipping deletion`);
      return;
    }
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapDeleteError(
      context?.maskSecrets,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete CacheCluster ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

/** Match the wording: the same fault class can carry a refusal that no wait ends. */
function isCacheClusterBusy(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.name === 'InvalidCacheClusterStateFault' &&
    /not in available state|can only delete cache clusters with state in/i.test(error.message)
  );
}

/** AWS deletes a cluster that ended `failed`. */
function deleteVerdict(): (status: string) => 'send' | undefined {
  const sentIn = new Set<string>();
  return (status) => {
    if (status === 'deleting' || !isTerminalDbWaitStatus(status) || sentIn.has(status)) {
      return undefined;
    }
    sentIn.add(status);
    return 'send';
  };
}

/** A `--no-wait` deploy, a console change or a snapshot can leave the cluster not `available`. */
export async function sendWhenCacheClusterAvailable(
  this: ElastiCacheProvider,
  logicalId: string,
  physicalId: string,
  command: 'deploy' | 'destroy',
  send: () => Promise<unknown>,
  onStatus?: InstanceModifyRetryOptions['onStatus']
): Promise<void> {
  await modifyDbInstanceWhenAvailable({
    send,
    isRefusal: isCacheClusterBusy,
    readStatus: async () => (await this.describeCacheCluster(physicalId))?.CacheClusterStatus,
    sleep: (ms) => this.sleep(ms),
    logger: this.logger,
    label: 'CacheCluster',
    nounText: 'cache cluster',
    action: command === 'destroy' ? 'delete' : 'update',
    command,
    logicalId,
    ...(onStatus && { onStatus }),
    onInterrupt: 'ends-on-interrupt',
    remainingMs: enclosingDeadlineRemainingMs(),
  });
}

function cacheClusterInFlightSite(
  this: ElastiCacheProvider,
  cacheClusterId: string,
  resourceType: string
): InFlightDeleteSite {
  return {
    sourceId: cacheClusterId,
    resourceType,
    faults: ['InvalidCacheClusterStateFault'],
    deletingStatuses: ['deleting'],
    readStatus: async () => {
      try {
        return (await this.describeCacheCluster(cacheClusterId))?.CacheClusterStatus ?? 'unknown';
      } catch (error) {
        if (isCacheClusterGone(error)) return undefined;
        throw error;
      }
    },
    readSourceCreatedAt: async () => {
      try {
        return (await this.describeCacheCluster(cacheClusterId))?.CacheClusterCreateTime;
      } catch (error) {
        if (isCacheClusterGone(error)) return undefined;
        throw error;
      }
    },
    listSnapshots: async (marker) => {
      const response = await this.getClient().send(
        new DescribeSnapshotsCommand({
          CacheClusterId: cacheClusterId,
          ...(marker !== undefined ? { Marker: marker } : {}),
        })
      );
      return {
        snapshots: (response.Snapshots ?? []).map((s) => ({
          id: s.SnapshotName,
          status: s.SnapshotStatus,
          sourceCreatedAt: s.CacheClusterCreateTime,
        })),
        marker: response.Marker,
      };
    },
  };
}

export async function describeCacheCluster(this: ElastiCacheProvider, cacheClusterId: string) {
  const response = await this.getClient().send(
    new DescribeCacheClustersCommand({
      CacheClusterId: cacheClusterId,
      ShowCacheNodeInfo: true,
    })
  );
  return response.CacheClusters?.[0];
}

export async function waitForClusterAvailable(
  this: ElastiCacheProvider,
  cacheClusterId: string,
  maxWaitMs = sdkWaitCapMs('AWS::ElastiCache::CacheCluster', 600_000),
  expectedNodeType?: string,
  removedNodeIds: readonly string[] = [],
  signal?: AbortSignal
): Promise<void> {
  const startTime = Date.now();
  let delay = 10_000;
  const reads = waitReads(this.logger, `CacheCluster ${cacheClusterId}`, 'ends-on-interrupt');

  while (Date.now() - startTime < maxWaitMs) {
    throwIfReadinessAborted(signal);
    const cluster = (await reads.answer(() => this.describeCacheCluster(cacheClusterId)))?.value;
    const status = cluster?.CacheClusterStatus;

    this.logger.debug(`CacheCluster ${cacheClusterId} status: ${status}`);

    if (status !== undefined && TERMINAL_CLUSTER_STATUSES.has(status)) {
      throw new Error(
        safeMsg`CacheCluster ${cacheClusterId} is ${status} and will not become available. Check the cluster's events (aws elasticache describe-events --source-type cache-cluster --source-identifier ${cacheClusterId}) for the reason.`
      );
    }

    const liveNodeType = cluster?.CacheNodeType;
    const removalDone =
      removedNodeIds.length === 0 ||
      (cluster?.CacheNodes !== undefined &&
        !cluster.CacheNodes.some(
          (n) => n.CacheNodeId !== undefined && removedNodeIds.includes(n.CacheNodeId)
        ));
    if (
      status === 'available' &&
      removalDone &&
      (expectedNodeType === undefined || liveNodeType === expectedNodeType)
    ) {
      return;
    }
    if (
      !removalDone &&
      status === 'available' &&
      (cluster?.PendingModifiedValues?.CacheNodeIdsToRemove ?? []).length === 0 &&
      Date.now() - startTime > MODIFY_DROPPED_AFTER_MS
    ) {
      throw new Error(
        safeMsg`CacheCluster ${cacheClusterId} is available and still lists cache nodes ${removedNodeIds.join(', ')} with no removal pending; the removal was not applied. Check the cluster's events (aws elasticache describe-events) for the reason, then deploy again.`
      );
    }
    if (
      expectedNodeType !== undefined &&
      liveNodeType !== expectedNodeType &&
      status === 'available' &&
      cluster?.PendingModifiedValues?.CacheNodeType === undefined &&
      Date.now() - startTime > MODIFY_DROPPED_AFTER_MS
    ) {
      throw new Error(
        safeMsg`CacheCluster ${cacheClusterId} is available with node type ${liveNodeType} and no node-type change pending; the change to ${expectedNodeType} was not applied. Check the cluster's events (aws elasticache describe-events) for the reason, then deploy again.`
      );
    }

    await abortableSleep((ms) => this.sleep(ms), delay, signal);
    delay = Math.min(delay * 2, 10_000);
  }

  throw new Error(
    (expectedNodeType === undefined && removedNodeIds.length === 0
      ? `Timed out waiting for CacheCluster ${cacheClusterId} to become available`
      : safeMsg`Timed out waiting for CacheCluster ${cacheClusterId} to become available` +
        (expectedNodeType === undefined ? '' : safeMsg` with node type ${expectedNodeType}`) +
        (removedNodeIds.length === 0
          ? ''
          : safeMsg` without cache nodes ${removedNodeIds.join(', ')}`)) + reads.note()
  );
}

export async function waitForClusterDeleted(
  this: ElastiCacheProvider,
  logicalId: string,
  cacheClusterId: string,
  maxWaitMs = sdkWaitCapMs('AWS::ElastiCache::CacheCluster', 600_000)
): Promise<void> {
  const startTime = Date.now();
  let delay = 10_000;

  while (Date.now() - startTime < maxWaitMs) {
    try {
      const cluster = await this.describeCacheCluster(cacheClusterId);
      const status = cluster?.CacheClusterStatus;

      this.logger.debug(`CacheCluster ${logicalId} status: ${status}`);

      if (!cluster) return;
    } catch (error) {
      if (isCacheClusterGone(error)) {
        return;
      }
      if (!readsStatusAgain(error, this.logger, `CacheCluster ${logicalId}`)) throw error;
    }

    await this.sleep(delay);
    delay = Math.min(delay * 2, 10_000);
  }

  throw new Error(`Timed out waiting for CacheCluster ${logicalId} to be deleted`);
}
