import { ambientClientDefaults } from '../../../utils/ambient-client-defaults.js';
import { isRedactedRecordedValue } from '../../redacted-delete-address.js';
import type { DirectDelete } from '../write-only-delete-parameters.js';
import { deleteThenWaitGone, statusOrGone } from './direct-delete-wait.js';

/**
 * go-to-k/cdkd#7515: the final-snapshot delete parameters Cloud Control
 * `DeleteResource` drops. CloudFormation hands the delete handler the
 * template's write-only `FinalSnapshotName`, so the service takes the final
 * snapshot as it deletes; through Cloud Control the handler sees the
 * identifier alone and deletes WITHOUT one, losing the data the template
 * asked to keep. When the record declares a name, these send the service's
 * own delete with it, then wait until the resource is gone, as the handler
 * does.
 *
 * None of these types takes `DeletionPolicy: Snapshot` (CloudFormation
 * refuses the attribute on them; `final-snapshot.ts` refuses it too), so the
 * snapshot here is the template's property alone and never a second one.
 */

/** What a gone-wait that stops early leaves behind. */
const CONSEQUENCE =
  'AWS finishes the delete, and the final snapshot it takes, on its side; until it does, ' +
  'a create of the same name is refused.';

/**
 * The recorded `FinalSnapshotName`, when it names a snapshot: a non-blank
 * string that is not cdkd's own redaction (`***` or a `{{resolve:` reference
 * names nothing AWS could create).
 */
export function declaredSnapshotName(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.trim() === '') return undefined;
  if (isRedactedRecordedValue(value)) return undefined;
  return value;
}

/**
 * `AWS::ElastiCache::ServerlessCache` `FinalSnapshotName`. The Cloud Control
 * identifier is the cache name. `DeleteServerlessCache` is asynchronous: the
 * cache sits in `deleting` while the snapshot is taken.
 */
export const elastiCacheServerlessCacheFinalSnapshot: DirectDelete = {
  applies: (properties) => declaredSnapshotName(properties?.['FinalSnapshotName']) !== undefined,
  run: async ({ region, physicalId, properties, logger }) => {
    const snapshotName = declaredSnapshotName(properties?.['FinalSnapshotName'])!;
    const { ElastiCacheClient, DeleteServerlessCacheCommand, DescribeServerlessCachesCommand } =
      await import('@aws-sdk/client-elasticache');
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
      });
    } finally {
      client.destroy();
    }
  },
};

/**
 * `AWS::MemoryDB::Cluster` `FinalSnapshotName`. The Cloud Control identifier
 * is the cluster name. A member of a multi-Region cluster is deleted with the
 * recorded `MultiRegionClusterName`, as the handler reads it from the model.
 */
export const memoryDbClusterFinalSnapshot: DirectDelete = {
  applies: (properties) => declaredSnapshotName(properties?.['FinalSnapshotName']) !== undefined,
  run: async ({ region, physicalId, properties, logger }) => {
    const snapshotName = declaredSnapshotName(properties?.['FinalSnapshotName'])!;
    const multiRegion = properties?.['MultiRegionClusterName'];
    const { MemoryDBClient, DeleteClusterCommand, DescribeClustersCommand } =
      await import('@aws-sdk/client-memorydb');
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
      });
    } finally {
      client.destroy();
    }
  },
};

/** A recorded `FinalSnapshotRetentionPeriod` AWS accepts: an integer, or its CFn string. */
function declaredRetentionPeriod(value: unknown): number | undefined {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof n === 'number' && Number.isInteger(n) ? n : undefined;
}

/**
 * `AWS::RedshiftServerless::Namespace` `FinalSnapshotName` and
 * `FinalSnapshotRetentionPeriod` (one delete: the period is a parameter of the
 * same call and means nothing without a name). The Cloud Control identifier
 * is the namespace name.
 */
export const redshiftServerlessNamespaceFinalSnapshot: DirectDelete = {
  applies: (properties) => declaredSnapshotName(properties?.['FinalSnapshotName']) !== undefined,
  run: async ({ region, physicalId, properties, logger }) => {
    const snapshotName = declaredSnapshotName(properties?.['FinalSnapshotName'])!;
    const retention = declaredRetentionPeriod(properties?.['FinalSnapshotRetentionPeriod']);
    const { RedshiftServerlessClient, DeleteNamespaceCommand, GetNamespaceCommand } =
      await import('@aws-sdk/client-redshift-serverless');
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
      });
    } finally {
      client.destroy();
    }
  },
};
