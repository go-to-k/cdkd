import { DescribeTableCommand, DescribeTimeToLiveCommand } from '@aws-sdk/client-dynamodb';
import { rethrowIfThrottled } from '../../../deployment/guard-read-retry.js';
import type { DynamoDBGlobalTableProvider } from '../dynamodb-globaltable-provider.js';

/**
 * A table at rest (inaccessible key, archived/disabled region) is not in transition, so AWS's
 * error names it; a failed read keeps every name.
 */
export async function unsettledInTransition(
  this: DynamoDBGlobalTableProvider,
  physicalId: string,
  _logicalId: string,
  _resourceType: string,
  names: ReadonlySet<string>
): Promise<ReadonlySet<string>> {
  const MOVING = new Set(['CREATING', 'UPDATING', 'DELETING']);
  try {
    const table = (
      await this.dynamoDBClient.send(new DescribeTableCommand({ TableName: physicalId }))
    ).Table;
    const moving = new Set<string>();
    if (table?.TableStatus !== undefined && MOVING.has(table.TableStatus)) {
      for (const name of names) if (name !== 'TimeToLiveSpecification') moving.add(name);
    }
    if (
      names.has('Replicas') &&
      (table?.Replicas ?? []).some(
        (replica) => replica.ReplicaStatus !== undefined && MOVING.has(replica.ReplicaStatus)
      )
    ) {
      moving.add('Replicas');
    }
    if (
      names.has('GlobalSecondaryIndexes') &&
      (table?.GlobalSecondaryIndexes ?? []).some(
        (index) => index.IndexStatus !== undefined && MOVING.has(index.IndexStatus)
      )
    ) {
      moving.add('GlobalSecondaryIndexes');
    }
    if (
      names.has('VectorIndexes') &&
      (table?.VectorIndexes ?? []).some(
        (index) => index.IndexStatus !== undefined && MOVING.has(index.IndexStatus)
      )
    ) {
      moving.add('VectorIndexes');
    }
    if (names.has('WarmThroughput') && table?.WarmThroughput?.Status === 'UPDATING') {
      moving.add('WarmThroughput');
    }
    const sse = table?.SSEDescription?.Status;
    if (
      names.has('SSESpecification') &&
      (sse === 'ENABLING' || sse === 'DISABLING' || sse === 'UPDATING')
    ) {
      moving.add('SSESpecification');
    }
    if (names.has('TimeToLiveSpecification')) {
      const ttl = (
        await this.dynamoDBClient.send(new DescribeTimeToLiveCommand({ TableName: physicalId }))
      ).TimeToLiveDescription?.TimeToLiveStatus;
      if (ttl === 'ENABLING') moving.add('TimeToLiveSpecification');
    }
    return moving;
  } catch (error) {
    rethrowIfThrottled(error);
    return names;
  }
}
