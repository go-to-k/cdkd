import { AsyncLocalStorage } from 'node:async_hooks';
import type { GlobalSecondaryIndexDescription } from '@aws-sdk/client-dynamodb';
import type { ApplicationAutoScalingClient } from '@aws-sdk/client-application-auto-scaling';
import type { DynamoDBGlobalTableProvider } from '../dynamodb-globaltable-provider.js';
import { asRecord } from './capacity.js';

/**
 * readUnsettled must report only declared replica indexes, else the user is told to delete a real
 * index by hand.
 */
export const declaredReplicaIndexScope = new AsyncLocalStorage<
  ReadonlyMap<string, ReadonlySet<string>>
>();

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

export function replicaIndexReportable(region: string, indexName: string): boolean {
  const declared = declaredReplicaIndexScope.getStore();
  return declared === undefined || declared.get(region)?.has(indexName) === true;
}

export async function readReplicaIndexReadCapacity(
  this: DynamoDBGlobalTableProvider,
  tableName: string,
  region: string,
  regionalIndexes: readonly GlobalSecondaryIndexDescription[] | undefined,
  autoScalingClient: ApplicationAutoScalingClient | undefined,
  served: boolean,
  notRead?: () => void
): Promise<Array<Record<string, unknown>> | undefined> {
  const entries: Array<Record<string, unknown>> = [];
  for (const gsi of regionalIndexes ?? []) {
    if (!gsi.IndexName || !replicaIndexReportable(region, gsi.IndexName)) continue;
    const autoScaling = await this.readAutoScalingSettings(
      tableName,
      'dynamodb:index:ReadCapacityUnits',
      autoScalingClient,
      gsi.IndexName,
      served,
      notRead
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
