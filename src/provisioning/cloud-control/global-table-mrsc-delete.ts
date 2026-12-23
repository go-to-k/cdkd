import { DescribeTableCommand, ResourceNotFoundException } from '@aws-sdk/client-dynamodb';
import type { CloudControlProvider } from '../cloud-control-provider.js';
import type { DynamoDBGlobalTableProvider } from '../providers/dynamodb-globaltable-provider.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { safeMsg } from '../../utils/display-safe.js';

export const GLOBAL_TABLE_TYPE = 'AWS::DynamoDB::GlobalTable';

/**
 * Types whose delete handler needs the model and whose Cloud Control delete goes to the SDK
 * provider instead of a MODEL_DEPENDENT_DELETES row.
 */
export const MODEL_DEPENDENT_SDK_DELETES: ReadonlyMap<string, string> = new Map([
  [
    GLOBAL_TABLE_TYPE,
    'go-to-k/cdkd#8541, measured with CloudTrail (us-east-1, 2026-12-17): a bare DeleteResource of a ' +
      'MultiRegionConsistency STRONG table failed ("Deletion of only one table replica is not ' +
      'supported ..."); the stack delete sent ONE UpdateTable with every other replica in ' +
      'ReplicaUpdates and every witness in GlobalTableWitnessUpdates, then the table went and no ' +
      'scaling target was left. An eventually consistent table deletes from the identifier alone ' +
      '(a bare DeleteResource removed it, its replica and every scaling target)',
  ],
  [
    'AWS::FraudDetector::Detector',
    'go-to-k/cdkd#9003, measured us-east-1 2026-12-22: a bare DeleteResource fails ("NoneType object is not ' +
      'iterable"), while a CloudFormation stack delete removes the detector and its inline entities',
  ],
]);

export async function isStrongGlobalTable(
  this: CloudControlProvider,
  delegate: DynamoDBGlobalTableProvider,
  logicalId: string,
  physicalId: string,
  properties?: Record<string, unknown>
): Promise<boolean> {
  let table;
  try {
    table = (
      await delegate.dynamoDBClient.send(new DescribeTableCommand({ TableName: physicalId }))
    ).Table;
  } catch (error) {
    if (!(error instanceof ResourceNotFoundException)) {
      this.logger.debug(
        safeMsg`Could not read ${logicalId}'s consistency mode before its delete, so it goes to ` +
          safeMsg`Cloud Control: ${describeAwsFailure(error).summary}`
      );
    }
    return false;
  }
  const strong =
    table?.MultiRegionConsistency === 'STRONG' ||
    (table?.GlobalTableWitnesses ?? []).length > 0 ||
    properties?.['MultiRegionConsistency'] === 'STRONG' ||
    (Array.isArray(properties?.['GlobalTableWitnesses']) &&
      (properties['GlobalTableWitnesses'] as unknown[]).length > 0);
  return strong && table !== undefined;
}
