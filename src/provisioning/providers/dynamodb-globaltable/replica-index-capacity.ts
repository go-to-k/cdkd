import { AsyncLocalStorage } from 'node:async_hooks';
import type { GlobalSecondaryIndexDescription } from '@aws-sdk/client-dynamodb';
import type { ApplicationAutoScalingClient } from '@aws-sdk/client-application-auto-scaling';
import type { DynamoDBGlobalTableProvider } from '../dynamodb-globaltable-provider.js';
import { asRecord } from './capacity.js';

/**
 * go-to-k/cdkd#7460: the replica index names `readUnsettled` may report, per
 * region — those the desired or the recorded `Replicas[].GlobalSecondaryIndexes`
 * declare. Set only inside `readUnsettled`, so the plain read is unchanged.
 * An index neither side declares under a replica is never reported there:
 * the projection would read it as live-only and tell the user to delete a
 * real index by hand.
 */
export const declaredReplicaIndexScope = new AsyncLocalStorage<
  ReadonlyMap<string, ReadonlySet<string>>
>();

/** The declared replica index names per region of each `Replicas` side. */
export function declaredReplicaIndexNames(
  sides: readonly unknown[]
): ReadonlyMap<string, ReadonlySet<string>> {
  const out = new Map<string, Set<string>>();
  for (const side of sides) {
    if (!Array.isArray(side)) continue;
    for (const replica of side) {
      const region = asRecord(replica)?.['Region'];
      const indexes = asRecord(replica)?.['GlobalSecondaryIndexes'];
      if (typeof region !== 'string' || !Array.isArray(indexes)) continue;
      const names = out.get(region) ?? new Set<string>();
      for (const index of indexes) {
        const name = asRecord(index)?.['IndexName'];
        if (typeof name === 'string') names.add(name);
      }
      out.set(region, names);
    }
  }
  return out;
}

/**
 * Whether `readUnsettled` may report replica index `indexName` in `region`:
 * always outside `readUnsettled`, else only a declared one.
 */
export function replicaIndexReportable(region: string, indexName: string): boolean {
  const declared = declaredReplicaIndexScope.getStore();
  return declared === undefined || declared.get(region)?.has(indexName) === true;
}

/**
 * go-to-k/cdkd#7460: a cross-region replica's per-index read capacity
 * (`Replicas[<region>].GlobalSecondaryIndexes[].ReadProvisionedThroughputSettings`),
 * read from the replica region's own `DescribeTable` indexes and its own
 * Application Auto Scaling, in the two shapes `update()` writes
 * (`ProvisionedThroughputOverride` on `UpdateReplicationGroupMemberAction`):
 * the auto-scaling settings when a target-tracking policy owns the dimension,
 * else the flat `ReadCapacityUnits` the region serves.
 *
 * Without it the convergence previous side and the proof after the update
 * lacked a member the template declares, so `Replicas` never settled and every
 * deploy re-planned the index capacity; and `cdkd drift` never compared it
 * (go-to-k/cdkd#7462, which made every provisioned read call it). Inside
 * `readUnsettled` only declared indexes are read ({@link replicaIndexReportable});
 * an index with neither shape is left out.
 */
export async function readReplicaIndexReadCapacity(
  this: DynamoDBGlobalTableProvider,
  tableName: string,
  region: string,
  regionalIndexes: readonly GlobalSecondaryIndexDescription[] | undefined,
  autoScalingClient: ApplicationAutoScalingClient | undefined,
  served: boolean
): Promise<Array<Record<string, unknown>> | undefined> {
  const entries: Array<Record<string, unknown>> = [];
  for (const gsi of regionalIndexes ?? []) {
    if (!gsi.IndexName || !replicaIndexReportable(region, gsi.IndexName)) continue;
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
