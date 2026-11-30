import type { GlobalSecondaryIndexDescription } from '@aws-sdk/client-dynamodb';
import type { ApplicationAutoScalingClient } from '@aws-sdk/client-application-auto-scaling';
import type { DynamoDBGlobalTableProvider } from '../dynamodb-globaltable-provider.js';

/**
 * go-to-k/cdkd#7460: a cross-region replica's per-index read capacity
 * (`Replicas[<region>].GlobalSecondaryIndexes[].ReadProvisionedThroughputSettings`),
 * read from the replica region's own `DescribeTable` indexes and its own
 * Application Auto Scaling, in the two shapes `update()` writes
 * (`ProvisionedThroughputOverride` on `UpdateReplicationGroupMemberAction`):
 * the auto-scaling settings when a target-tracking policy owns the dimension,
 * else the flat `ReadCapacityUnits` the region serves.
 *
 * Only the strict read of an unsettled `Replicas` calls it, like the replica's
 * table-level flat read (go-to-k/cdkd#5604): without it the convergence
 * previous side and the proof after the update lacked a member the template
 * declares, so `Replicas` never settled and every deploy re-planned the index
 * capacity. An index with neither shape is left out.
 */
export async function readReplicaIndexReadCapacity(
  this: DynamoDBGlobalTableProvider,
  tableName: string,
  regionalIndexes: readonly GlobalSecondaryIndexDescription[] | undefined,
  autoScalingClient: ApplicationAutoScalingClient | undefined,
  served: boolean
): Promise<Array<Record<string, unknown>> | undefined> {
  const entries: Array<Record<string, unknown>> = [];
  for (const gsi of regionalIndexes ?? []) {
    if (!gsi.IndexName) continue;
    const autoScaling = await this.readAutoScalingSettings(
      tableName,
      'dynamodb:index:ReadCapacityUnits',
      autoScalingClient,
      gsi.IndexName,
      served
    );
    const read = gsi.ProvisionedThroughput?.ReadCapacityUnits;
    if (autoScaling) {
      entries.push({
        IndexName: gsi.IndexName,
        ReadProvisionedThroughputSettings: { ReadCapacityAutoScalingSettings: autoScaling },
      });
    } else if (read !== undefined) {
      entries.push({
        IndexName: gsi.IndexName,
        ReadProvisionedThroughputSettings: { ReadCapacityUnits: read },
      });
    }
  }
  return entries.length > 0 ? entries : undefined;
}
