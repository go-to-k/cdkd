import { ambientClientDefaults } from '../../../utils/ambient-client-defaults.js';
import { isRedactedRecordedValue } from '../../redacted-delete-address.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import type { DirectDelete } from '../write-only-delete-parameters.js';
import { deleteThenWaitGone, statusOrGone } from './direct-delete-wait.js';

const CONSEQUENCE =
  'AWS finishes the delete, and the final snapshot it takes, on its side; until it does, ' +
  'a create of the same name is refused.';

function declaresSnapshotName(properties: Record<string, unknown> | undefined): boolean {
  const value = properties?.['FinalSnapshotName'];
  return typeof value === 'string' && value.trim() !== '';
}

/** A redacted name is refused: deleting without the snapshot would lose data. */
function snapshotNameToSend(properties: Record<string, unknown> | undefined, what: string): string {
  const value = properties?.['FinalSnapshotName'] as string;
  if (isRedactedRecordedValue(value)) {
    throw markNonRetryable(
      new Error(
        `${what} records its FinalSnapshotName redacted (a NoEcho mask or a secret ` +
          `reference), so cdkd cannot name the final snapshot, and it does not delete the ` +
          `resource without it. Declare a plain FinalSnapshotName and deploy, then re-run.`
      )
    );
  }
  return value;
}

export const elastiCacheServerlessCacheFinalSnapshot: DirectDelete = {
  applies: declaresSnapshotName,
  run: async ({ region, physicalId, properties, logger }) => {
    const snapshotName = snapshotNameToSend(
      properties,
      `ElastiCache serverless cache ${physicalId}`
    );
    const {
      ElastiCacheClient,
      DeleteServerlessCacheCommand,
      DescribeServerlessCachesCommand,
      DescribeServerlessCacheSnapshotsCommand,
    } = await import('@aws-sdk/client-elasticache');
    const client = new ElastiCacheClient({ ...ambientClientDefaults(), region });
    try {
      await deleteThenWaitGone({
        what: `ElastiCache serverless cache ${physicalId}`,
        resourceType: 'AWS::ElastiCache::ServerlessCache',
        logger,
        consequence: CONSEQUENCE,
        remove: () =>
          client.send(
            new DeleteServerlessCacheCommand({
              ServerlessCacheName: physicalId,
              FinalSnapshotName: snapshotName,
            })
          ),
        status: () =>
          statusOrGone(async () => {
            const response = await client.send(
              new DescribeServerlessCachesCommand({ ServerlessCacheName: physicalId })
            );
            const cache = response.ServerlessCaches?.[0];
            return cache === undefined ? undefined : { status: cache.Status };
          }, ['ServerlessCacheNotFoundFault']),
        inFlight: {
          finalSnapshotName: snapshotName,
          site: {
            sourceId: physicalId,
            resourceType: 'AWS::ElastiCache::ServerlessCache',
            faults: ['InvalidServerlessCacheStateFault'],
            deletingStatuses: ['deleting'],
            listSnapshots: async (marker) => {
              const response = await client.send(
                new DescribeServerlessCacheSnapshotsCommand({
                  ServerlessCacheName: physicalId,
                  ...(marker !== undefined && { NextToken: marker }),
                })
              );
              return {
                snapshots: (response.ServerlessCacheSnapshots ?? []).map((s) => ({
                  id: s.ServerlessCacheSnapshotName,
                  status: s.Status,
                })),
                marker: response.NextToken,
              };
            },
          },
        },
      });
    } finally {
      client.destroy();
    }
  },
};

export const memoryDbClusterFinalSnapshot: DirectDelete = {
  applies: declaresSnapshotName,
  run: async ({ region, physicalId, properties, logger }) => {
    const snapshotName = snapshotNameToSend(properties, `MemoryDB cluster ${physicalId}`);
    const multiRegion = properties?.['MultiRegionClusterName'];
    const {
      MemoryDBClient,
      DeleteClusterCommand,
      DescribeClustersCommand,
      DescribeSnapshotsCommand,
    } = await import('@aws-sdk/client-memorydb');
    const client = new MemoryDBClient({ ...ambientClientDefaults(), region });
    try {
      await deleteThenWaitGone({
        what: `MemoryDB cluster ${physicalId}`,
        resourceType: 'AWS::MemoryDB::Cluster',
        logger,
        consequence: CONSEQUENCE,
        remove: () =>
          client.send(
            new DeleteClusterCommand({
              ClusterName: physicalId,
              FinalSnapshotName: snapshotName,
              ...(typeof multiRegion === 'string' &&
                multiRegion.trim() !== '' && { MultiRegionClusterName: multiRegion }),
            })
          ),
        status: () =>
          statusOrGone(async () => {
            const response = await client.send(
              new DescribeClustersCommand({ ClusterName: physicalId })
            );
            const cluster = response.Clusters?.[0];
            return cluster === undefined ? undefined : { status: cluster.Status };
          }, ['ClusterNotFoundFault']),
        inFlight: {
          finalSnapshotName: snapshotName,
          site: {
            sourceId: physicalId,
            resourceType: 'AWS::MemoryDB::Cluster',
            faults: ['InvalidClusterStateFault'],
            deletingStatuses: ['deleting'],
            listSnapshots: async (marker) => {
              const response = await client.send(
                new DescribeSnapshotsCommand({
                  ClusterName: physicalId,
                  ...(marker !== undefined && { NextToken: marker }),
                })
              );
              return {
                snapshots: (response.Snapshots ?? []).map((s) => ({
                  id: s.Name,
                  status: s.Status,
                })),
                marker: response.NextToken,
              };
            },
          },
        },
      });
    } finally {
      client.destroy();
    }
  },
};

function declaredRetentionPeriod(value: unknown): number | undefined {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof n === 'number' && Number.isInteger(n) ? n : undefined;
}

export const redshiftServerlessNamespaceFinalSnapshot: DirectDelete = {
  applies: declaresSnapshotName,
  run: async ({ region, physicalId, properties, logger }) => {
    const snapshotName = snapshotNameToSend(
      properties,
      `Redshift Serverless namespace ${physicalId}`
    );
    const retention = declaredRetentionPeriod(properties?.['FinalSnapshotRetentionPeriod']);
    const {
      RedshiftServerlessClient,
      DeleteNamespaceCommand,
      GetNamespaceCommand,
      ListSnapshotsCommand,
    } = await import('@aws-sdk/client-redshift-serverless');
    const client = new RedshiftServerlessClient({ ...ambientClientDefaults(), region });
    try {
      await deleteThenWaitGone({
        what: `Redshift Serverless namespace ${physicalId}`,
        resourceType: 'AWS::RedshiftServerless::Namespace',
        logger,
        consequence: CONSEQUENCE,
        remove: () =>
          client.send(
            new DeleteNamespaceCommand({
              namespaceName: physicalId,
              finalSnapshotName: snapshotName,
              ...(retention !== undefined && { finalSnapshotRetentionPeriod: retention }),
            })
          ),
        status: () =>
          statusOrGone(async () => {
            const response = await client.send(
              new GetNamespaceCommand({ namespaceName: physicalId })
            );
            return { status: response.namespace?.status };
          }, ['ResourceNotFoundException']),
        inFlight: {
          finalSnapshotName: snapshotName,
          site: {
            sourceId: physicalId,
            resourceType: 'AWS::RedshiftServerless::Namespace',
            faults: ['ConflictException'],
            deletingStatuses: ['deleting'],
            listSnapshots: async (marker) => {
              const response = await client.send(
                new ListSnapshotsCommand({
                  namespaceName: physicalId,
                  ...(marker !== undefined && { nextToken: marker }),
                })
              );
              return {
                snapshots: (response.snapshots ?? []).map((s) => ({
                  id: s.snapshotName,
                  status: s.status,
                })),
                marker: response.nextToken,
              };
            },
          },
        },
      });
    } finally {
      client.destroy();
    }
  },
};
