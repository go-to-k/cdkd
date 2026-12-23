import { type EC2Client } from '@aws-sdk/client-ec2';
import {
  CreateClusterSnapshotCommand,
  DescribeClusterSnapshotsCommand,
  DescribeClustersCommand,
  type RedshiftClient,
} from '@aws-sdk/client-redshift';
import {
  CreateSnapshotCommand as CreateElastiCacheSnapshotCommand,
  DescribeReplicationGroupsCommand,
  DescribeSnapshotsCommand as DescribeElastiCacheSnapshotsCommand,
  type ElastiCacheClient,
} from '@aws-sdk/client-elasticache';
import { CdkdError } from '../../utils/error-handler.js';
import { createEbsFinalSnapshot } from './ebs.js';
import {
  PRE_DELETE_SNAPSHOT_POLL_INTERVAL_MS,
  PRE_DELETE_SNAPSHOT_TIMEOUT_MS,
  REDSHIFT_CLUSTER_SETTLE_TIMEOUT_MS,
  buildFinalSnapshotIdentifier,
  errMsg,
  failureSentence,
  finalSnapshotDelays,
  finalSnapshotFailure,
  finalSnapshotWaitStopped,
  startedAtOrAfter,
  type InfoLogger,
  type PreDeleteSnapshotOptions,
} from './shared.js';
import { assertRecordedIdentity, recordedIdentityId } from '../recorded-identity.js';
import type { DeleteContext } from '../region-check.js';
import { generatedFinalSnapshotName, joinInFlightPreDeleteDelete } from './in-flight-delete.js';

function isGroupNodeCluster(cacheClusterId: string, replicationGroupId: string): boolean {
  const prefix = `${replicationGroupId.toLowerCase()}-`;
  const id = cacheClusterId.toLowerCase();
  return id.startsWith(prefix) && /^\d{3}$/.test(id.slice(prefix.length));
}

export interface PreDeleteSnapshotClients {
  ec2: EC2Client;
  redshift: RedshiftClient;
  elastiCache: ElastiCacheClient;
}

export type { PreDeleteSnapshotOptions } from './shared.js';

/** One per PRE_DELETE_SNAPSHOT_TYPES entry with a DELETE_IDENTITY_ATTRIBUTES row; null: it is gone. */
export const SNAPSHOT_SOURCE_IDENTITY_READERS: Readonly<
  Record<
    string,
    (clients: PreDeleteSnapshotClients, physicalId: string) => Promise<string | undefined | null>
  >
> = {
  'AWS::Redshift::Cluster': async (clients, physicalId) => {
    try {
      const described = await clients.redshift.send(
        new DescribeClustersCommand({ ClusterIdentifier: physicalId })
      );
      return described.Clusters?.[0]?.ClusterNamespaceArn;
    } catch (error) {
      if (errorNameOrMessageIncludes(error, 'ClusterNotFoundFault')) return null;
      throw error;
    }
  },
};

/**
 * The provider's delete compares too, but only after the snapshot is made and billed. After 'gone'
 * no snapshot may be started: whatever takes the name next was never compared.
 */
async function confirmSnapshotSource(
  resourceType: string,
  physicalId: string,
  logicalId: string,
  clients: PreDeleteSnapshotClients,
  logger: InfoLogger,
  context: DeleteContext | undefined
): Promise<'gone' | undefined> {
  const readIdentity = SNAPSHOT_SOURCE_IDENTITY_READERS[resourceType];
  if (readIdentity === undefined || recordedIdentityId(resourceType, context) === undefined) {
    return undefined;
  }
  const read = async (): Promise<string | undefined | null> => {
    try {
      return await readIdentity(clients, physicalId);
    } catch (error) {
      const head = `Could not confirm that ${logicalId} (${physicalId}) is the ${resourceType} cdkd created, before its final snapshot`;
      throw finalSnapshotFailure(
        `${head}: ${failureSentence(logger, head, error)} No snapshot was taken and the resource was NOT deleted.`,
        error
      );
    }
  };
  const liveId = await read();
  if (liveId === null) return 'gone';
  await assertRecordedIdentity({
    label: resourceType,
    resourceType,
    logicalId,
    physicalId,
    liveId,
    reread: async () => (await read()) ?? undefined,
    context,
  });
  return undefined;
}

export async function createPreDeleteFinalSnapshot(
  resourceType: string,
  physicalId: string,
  logicalId: string,
  clients: PreDeleteSnapshotClients,
  logger: InfoLogger,
  options: PreDeleteSnapshotOptions & {
    /** What the delete after it compares with; required so no caller snapshots another's data. */
    recorded: DeleteContext | undefined;
  }
): Promise<string | null> {
  const source = await confirmSnapshotSource(
    resourceType,
    physicalId,
    logicalId,
    clients,
    logger,
    options.recorded
  );
  switch (resourceType) {
    case 'AWS::EC2::Volume':
      return createEbsFinalSnapshot(clients.ec2, physicalId, logicalId, logger, options);
    case 'AWS::Redshift::Cluster':
      return createRedshiftFinalSnapshot(clients.redshift, physicalId, logicalId, logger, {
        ...options,
        sourceGone: source === 'gone',
      });
    case 'AWS::ElastiCache::ReplicationGroup':
      return createReplicationGroupFinalSnapshot(
        clients.elastiCache,
        physicalId,
        logicalId,
        logger,
        options
      );
    default:
      // A type without an implementation must fail closed, never skip the snapshot.
      throw new CdkdError(
        `No pre-delete final-snapshot implementation for ${logicalId} (${resourceType}). ` +
          `The resource was NOT deleted.`,
        'FINAL_SNAPSHOT_FAILED'
      );
  }
}

async function waitForNamedSnapshot(opts: {
  snapshotId: string;
  logicalId: string;
  sourceId: string;
  noun: string;
  reused: boolean;
  readyStatus: string;
  /**
   * List every terminal failure status (Redshift `cancelled`/`deleted`), or the wait runs to its
   * timeout.
   */
  failedStatuses: readonly string[];
  pollStatus: () => Promise<string | undefined>;
  isTransientNotFound: (error: unknown) => boolean;
  logger: InfoLogger;
  stop?: (() => boolean) | undefined;
}): Promise<string> {
  const { snapshotId, logicalId, sourceId, noun, logger } = opts;
  logger.info(
    `${opts.reused ? 'Resuming' : 'Creating'} final snapshot ${snapshotId} for ${logicalId} ` +
      `(${sourceId}) — DeletionPolicy: Snapshot`
  );
  const deadline = Date.now() + PRE_DELETE_SNAPSHOT_TIMEOUT_MS;
  let notFoundPolls = 0;
  for (;;) {
    let status: string | undefined;
    try {
      status = await opts.pollStatus();
      notFoundPolls = 0;
    } catch (pollError) {
      if (opts.isTransientNotFound(pollError) && ++notFoundPolls <= 24) {
        status = undefined;
      } else {
        const head = `Failed while waiting for final snapshot ${snapshotId} of ${logicalId} (${sourceId})`;
        throw finalSnapshotFailure(
          `${head}: ${failureSentence(logger, head, pollError)} The ${noun} was NOT deleted; ` +
            `re-run the delete (a snapshot still in progress is resumed, not duplicated).`,
          pollError
        );
      }
    }
    if (status === opts.readyStatus) {
      logger.info(`Final snapshot ${snapshotId} ready for ${logicalId} (${sourceId})`);
      return snapshotId;
    }
    if (status !== undefined && opts.failedStatuses.includes(status)) {
      throw new CdkdError(
        `Final snapshot ${snapshotId} for ${logicalId} (${sourceId}) entered '${status}' ` +
          `state. The ${noun} was NOT deleted.`,
        'FINAL_SNAPSHOT_FAILED'
      );
    }
    if (Date.now() >= deadline) {
      throw new CdkdError(
        `Timed out waiting for final snapshot ${snapshotId} of ${logicalId} (${sourceId}) to ` +
          `become ready. The ${noun} was NOT deleted; the snapshot continues in AWS — re-run ` +
          `the delete (a snapshot still in progress is resumed; once ready, the re-run takes ` +
          `a fresh one).`,
        'FINAL_SNAPSHOT_TIMEOUT'
      );
    }
    if (opts.stop?.() === true)
      throw finalSnapshotWaitStopped(snapshotId, logicalId, sourceId, noun);
    await finalSnapshotDelays.sleep(PRE_DELETE_SNAPSHOT_POLL_INTERVAL_MS);
  }
}

function errorNameOrMessageIncludes(error: unknown, token: string): boolean {
  const name = error instanceof Error ? error.name : '';
  return name === token || errMsg(error).includes(token);
}

const REUSE_PROBE_MAX_PAGES = 10;

/**
 * Reuse only `creating` snapshots: ids are user-chosen and reused, so an `available` one may hold
 * an earlier generation's data.
 */
const RESUMABLE_SNAPSHOT_STATUS = 'creating';

export async function createRedshiftFinalSnapshot(
  client: RedshiftClient,
  clusterId: string,
  logicalId: string,
  logger: InfoLogger,
  options: PreDeleteSnapshotOptions & {
    /** Start none; still wait for one an earlier attempt started. */
    sourceGone?: boolean;
  } = {}
): Promise<string | null> {
  const matches = generatedFinalSnapshotName(clusterId, 'AWS::Redshift::Cluster');
  let snapshotId: string | undefined;
  try {
    let marker: string | undefined;
    for (let page = 0; page < REUSE_PROBE_MAX_PAGES && !snapshotId; page++) {
      const existing = await client.send(
        new DescribeClusterSnapshotsCommand({
          ClusterIdentifier: clusterId,
          SnapshotType: 'manual',
          ...(marker !== undefined && { Marker: marker }),
        })
      );
      snapshotId = existing.Snapshots?.find(
        (s) =>
          s.SnapshotIdentifier !== undefined &&
          matches.test(s.SnapshotIdentifier) &&
          s.Status === RESUMABLE_SNAPSHOT_STATUS &&
          startedAtOrAfter(s.SnapshotCreateTime, options.reuseStartedAtOrAfter)
      )?.SnapshotIdentifier;
      marker = existing.Marker;
      if (marker === undefined) break;
    }
    if (snapshotId) {
      logger.debug(
        `Resuming in-flight final snapshot ${snapshotId} for ${logicalId} (${clusterId}) from a previous delete attempt`
      );
    }
  } catch (probeError) {
    logger.debug(`Final-snapshot reuse probe failed for ${clusterId}: ${errMsg(probeError)}`);
  }

  const reused = snapshotId !== undefined;
  if (!snapshotId && options.sourceGone === true) {
    logger.debug(
      `Redshift cluster ${clusterId} no longer exists — skipping final snapshot for ${logicalId}`
    );
    return null;
  }
  if (!snapshotId) {
    const newId = buildFinalSnapshotIdentifier(clusterId, 'AWS::Redshift::Cluster');
    try {
      await client.send(
        new CreateClusterSnapshotCommand({
          SnapshotIdentifier: newId,
          ClusterIdentifier: clusterId,
        })
      );
      snapshotId = newId;
    } catch (createError) {
      if (errorNameOrMessageIncludes(createError, 'ClusterNotFoundFault')) {
        logger.debug(
          `Redshift cluster ${clusterId} no longer exists — skipping final snapshot for ${logicalId}`
        );
        return null;
      }
      if (
        options.refuseUnsnapshottableState !== true &&
        errorNameOrMessageIncludes(createError, 'InvalidClusterStateFault')
      ) {
        const joined = await joinInFlightPreDeleteDelete({
          sourceId: clusterId,
          resourceType: 'AWS::Redshift::Cluster',
          logicalId,
          noun: 'cluster',
          deletingStatuses: ['deleting', 'final-snapshot'],
          readState: async () => {
            try {
              const described = await client.send(
                new DescribeClustersCommand({ ClusterIdentifier: clusterId })
              );
              const cluster = described.Clusters?.[0];
              return cluster === undefined
                ? undefined
                : { status: cluster.ClusterStatus, createdAt: cluster.ClusterCreateTime };
            } catch (readError) {
              if (errorNameOrMessageIncludes(readError, 'ClusterNotFoundFault')) return undefined;
              throw readError;
            }
          },
          listSnapshots: async (marker) => {
            const page = await client.send(
              new DescribeClusterSnapshotsCommand({
                ClusterIdentifier: clusterId,
                SnapshotType: 'manual',
                ...(marker !== undefined && { Marker: marker }),
              })
            );
            return {
              snapshots: (page.Snapshots ?? []).map((snap) => ({
                id: snap.SnapshotIdentifier,
                status: snap.Status,
                createdAt: snap.SnapshotCreateTime,
              })),
              marker: page.Marker,
            };
          },
          logger,
          stop: options.stop,
        });
        if (joined !== undefined) return joined;
      }
      const head = `Failed to create the final snapshot for ${logicalId} (${clusterId}) required by DeletionPolicy: Snapshot`;
      throw finalSnapshotFailure(
        `${head}: ${failureSentence(logger, head, createError)} The cluster was NOT deleted; ` +
          `if it is busy, re-run once it reads available.`,
        createError
      );
    }
  }

  const readySnapshotId = await waitForNamedSnapshot({
    snapshotId,
    logicalId,
    sourceId: clusterId,
    noun: 'cluster',
    reused,
    readyStatus: 'available',
    failedStatuses: ['failed', 'cancelled', 'deleted'],
    pollStatus: async () => {
      const described = await client.send(
        new DescribeClusterSnapshotsCommand({ SnapshotIdentifier: snapshotId })
      );
      return described.Snapshots?.[0]?.Status;
    },
    isTransientNotFound: (e) => errorNameOrMessageIncludes(e, 'ClusterSnapshotNotFoundFault'),
    logger,
    stop: options.stop,
  });

  // Redshift can still refuse a delete right after its snapshot is `available`.
  await waitForRedshiftClusterSettled(client, clusterId, logicalId, logger, options.stop);
  return readySnapshotId;
}

async function waitForRedshiftClusterSettled(
  client: RedshiftClient,
  clusterId: string,
  logicalId: string,
  logger: InfoLogger,
  stop?: () => boolean
): Promise<void> {
  const deadline = Date.now() + REDSHIFT_CLUSTER_SETTLE_TIMEOUT_MS;
  for (;;) {
    let status: string | undefined;
    try {
      const described = await client.send(
        new DescribeClustersCommand({ ClusterIdentifier: clusterId })
      );
      status = described.Clusters?.[0]?.ClusterStatus;
    } catch (pollError) {
      if (errorNameOrMessageIncludes(pollError, 'ClusterNotFoundFault')) return;
      logger.debug(
        `Could not read Redshift cluster ${clusterId} while waiting for it to settle: ${errMsg(pollError)}`
      );
      return;
    }
    if (status === undefined || status === 'available') {
      // `available` is not sufficient: snapshot work may still be draining with no status for it,
      // so sleep once more.
      await finalSnapshotDelays.sleep(PRE_DELETE_SNAPSHOT_POLL_INTERVAL_MS);
      return;
    }
    if (Date.now() >= deadline) {
      logger.info(
        `Redshift cluster ${clusterId} (${logicalId}) is still '${status}' after the ` +
          `post-snapshot settle wait — proceeding with the delete anyway.`
      );
      return;
    }
    logger.debug(`Waiting for Redshift cluster ${clusterId} to settle (status: ${status})`);
    if (stop?.() === true) {
      throw new CdkdError(
        `Stopped waiting for Redshift cluster ${clusterId} (${logicalId}) to settle after its ` +
          `final snapshot: the run was interrupted. The cluster was NOT deleted.`,
        'FINAL_SNAPSHOT_FAILED'
      );
    }
    await finalSnapshotDelays.sleep(PRE_DELETE_SNAPSHOT_POLL_INTERVAL_MS);
  }
}

/**
 * CreateSnapshot takes ReplicationGroupId only with cluster mode enabled; otherwise it must name
 * the primary member cache cluster.
 */
export async function createReplicationGroupFinalSnapshot(
  client: ElastiCacheClient,
  replicationGroupId: string,
  logicalId: string,
  logger: InfoLogger,
  options: PreDeleteSnapshotOptions = {}
): Promise<string | null> {
  let snapshotSource: { ReplicationGroupId: string } | { CacheClusterId: string };
  let deletingAtDescribe = false;
  const groupMembers = new Set<string>();
  try {
    const described = await client.send(
      new DescribeReplicationGroupsCommand({ ReplicationGroupId: replicationGroupId })
    );
    const group = described.ReplicationGroups?.[0];
    if (group === undefined) {
      logger.debug(
        `Replication group ${replicationGroupId} no longer exists — skipping final snapshot for ${logicalId}`
      );
      return null;
    }
    for (const member of group.MemberClusters ?? []) groupMembers.add(member);
    if (group.Status === 'deleting') {
      deletingAtDescribe = true;
      snapshotSource = { ReplicationGroupId: replicationGroupId };
    } else if (group.ClusterEnabled === true) {
      snapshotSource = { ReplicationGroupId: replicationGroupId };
    } else {
      const primary = group.NodeGroups?.flatMap((n) => n.NodeGroupMembers ?? []).find(
        (m) => m.CurrentRole === 'primary'
      )?.CacheClusterId;
      const member = primary ?? group.MemberClusters?.[0];
      if (member === undefined) {
        throw new CdkdError(
          `Replication group ${replicationGroupId} (${logicalId}) has cluster-mode disabled but ` +
            `reports no member cache cluster to snapshot. The replication group was NOT deleted.`,
          'FINAL_SNAPSHOT_FAILED'
        );
      }
      snapshotSource = { CacheClusterId: member };
    }
  } catch (describeError) {
    if (describeError instanceof CdkdError) throw describeError;
    if (errorNameOrMessageIncludes(describeError, 'ReplicationGroupNotFoundFault')) {
      logger.debug(
        `Replication group ${replicationGroupId} no longer exists — skipping final snapshot for ${logicalId}`
      );
      return null;
    }
    const head = `Failed to read replication group ${replicationGroupId} (${logicalId}) to pick the final snapshot source required by DeletionPolicy: Snapshot`;
    throw finalSnapshotFailure(
      `${head}: ${failureSentence(logger, head, describeError)} The replication group was NOT deleted.`,
      describeError
    );
  }

  const joinRg = () =>
    joinInFlightPreDeleteDelete({
      sourceId: replicationGroupId,
      resourceType: 'AWS::ElastiCache::ReplicationGroup',
      logicalId,
      noun: 'replication group',
      deletingStatuses: ['deleting'],
      readState: async () => {
        try {
          const described = await client.send(
            new DescribeReplicationGroupsCommand({ ReplicationGroupId: replicationGroupId })
          );
          const group = described.ReplicationGroups?.[0];
          for (const member of group?.MemberClusters ?? []) groupMembers.add(member);
          return group === undefined
            ? undefined
            : { status: group.Status, createdAt: group.ReplicationGroupCreateTime };
        } catch (readError) {
          if (errorNameOrMessageIncludes(readError, 'ReplicationGroupNotFoundFault')) {
            return undefined;
          }
          throw readError;
        }
      },
      listSnapshots: async (marker) => {
        const page = await client.send(
          // Unfiltered: a deleting group's final snapshot is not listed under the group.
          new DescribeElastiCacheSnapshotsCommand({
            ...(marker !== undefined && { Marker: marker }),
          })
        );
        return {
          snapshots: (page.Snapshots ?? []).map((snap) => ({
            id: snap.SnapshotName,
            status: snap.SnapshotStatus,
            createdAt: snap.NodeSnapshots?.[0]?.SnapshotCreateTime,
            // A cluster-mode-disabled group's final snapshot can list no ReplicationGroupId, only
            // node cluster `<group>-001`; name prefixes are cut and can collide.
            sourceOk:
              snap.ReplicationGroupId === replicationGroupId ||
              (snap.CacheClusterId !== undefined &&
                (groupMembers.has(snap.CacheClusterId) ||
                  (snap.ReplicationGroupId === undefined &&
                    isGroupNodeCluster(snap.CacheClusterId, replicationGroupId)))),
          })),
          marker: page.Marker,
        };
      },
      logger,
      stop: options.stop,
    });
  if (deletingAtDescribe) {
    if (options.refuseUnsnapshottableState === true) {
      throw new CdkdError(
        `Replication group ${replicationGroupId} (${logicalId}) is already being deleted and cannot ` +
          `be snapshotted, and this delete of a replaced copy does not join a delete under way. ` +
          `The replication group was NOT deleted by cdkd and its record is kept.`,
        'FINAL_SNAPSHOT_FAILED'
      );
    }
    const joined = await joinRg();
    if (joined !== undefined) return joined;
    throw new CdkdError(
      `Replication group ${replicationGroupId} (${logicalId}) is already being deleted, and not ` +
        `after a final snapshot cdkd took of it, so DeletionPolicy: Snapshot cannot be honored. ` +
        `The replication group was NOT deleted by cdkd and its record is kept; check what started that delete.`,
      'FINAL_SNAPSHOT_FAILED'
    );
  }

  const matches = generatedFinalSnapshotName(
    replicationGroupId,
    'AWS::ElastiCache::ReplicationGroup'
  );
  let snapshotId: string | undefined;
  try {
    let marker: string | undefined;
    for (let page = 0; page < REUSE_PROBE_MAX_PAGES && !snapshotId; page++) {
      const existing = await client.send(
        new DescribeElastiCacheSnapshotsCommand({
          ...snapshotSource,
          ...(marker !== undefined && { Marker: marker }),
        })
      );
      snapshotId = existing.Snapshots?.find(
        (s) =>
          s.SnapshotName !== undefined &&
          matches.test(s.SnapshotName) &&
          s.SnapshotStatus === RESUMABLE_SNAPSHOT_STATUS &&
          startedAtOrAfter(s.NodeSnapshots?.[0]?.SnapshotCreateTime, options.reuseStartedAtOrAfter)
      )?.SnapshotName;
      marker = existing.Marker;
      if (marker === undefined) break;
    }
    if (snapshotId) {
      logger.debug(
        `Resuming in-flight final snapshot ${snapshotId} for ${logicalId} (${replicationGroupId}) from a previous delete attempt`
      );
    }
  } catch (probeError) {
    logger.debug(
      `Final-snapshot reuse probe failed for ${replicationGroupId}: ${errMsg(probeError)}`
    );
  }

  const reused = snapshotId !== undefined;
  if (!snapshotId) {
    const newId = buildFinalSnapshotIdentifier(
      replicationGroupId,
      'AWS::ElastiCache::ReplicationGroup'
    );
    try {
      await client.send(
        new CreateElastiCacheSnapshotCommand({ ...snapshotSource, SnapshotName: newId })
      );
      snapshotId = newId;
    } catch (createError) {
      if (errorNameOrMessageIncludes(createError, 'ReplicationGroupNotFoundFault')) {
        logger.debug(
          `Replication group ${replicationGroupId} no longer exists — skipping final snapshot for ${logicalId}`
        );
        return null;
      }
      if (
        options.refuseUnsnapshottableState !== true &&
        (errorNameOrMessageIncludes(createError, 'InvalidReplicationGroupStateFault') ||
          errorNameOrMessageIncludes(createError, 'InvalidCacheClusterStateFault'))
      ) {
        const joined = await joinRg();
        if (joined !== undefined) return joined;
      }
      const head = `Failed to create the final snapshot for ${logicalId} (${replicationGroupId}) required by DeletionPolicy: Snapshot`;
      throw finalSnapshotFailure(
        `${head}: ${failureSentence(logger, head, createError)} The replication group was NOT deleted; ` +
          `if it is busy, re-run once it reads available.`,
        createError
      );
    }
  }

  return waitForNamedSnapshot({
    snapshotId,
    logicalId,
    sourceId: replicationGroupId,
    noun: 'replication group',
    reused,
    readyStatus: 'available',
    failedStatuses: ['failed'],
    pollStatus: async () => {
      const described = await client.send(
        new DescribeElastiCacheSnapshotsCommand({ SnapshotName: snapshotId })
      );
      return described.Snapshots?.[0]?.SnapshotStatus;
    },
    isTransientNotFound: (e) => errorNameOrMessageIncludes(e, 'SnapshotNotFoundFault'),
    logger,
    stop: options.stop,
  });
}
