import { DescribeTableCommand, ResourceNotFoundException } from '@aws-sdk/client-dynamodb';
import type { CloudControlProvider } from '../cloud-control-provider.js';
import type { DynamoDBGlobalTableProvider } from '../providers/dynamodb-globaltable-provider.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { safeMsg } from '../../utils/display-safe.js';

export const GLOBAL_TABLE_TYPE = 'AWS::DynamoDB::GlobalTable';

/**
 * go-to-k/cdkd#8172's verdict for a type whose delete handler needs the model
 * and whose Cloud Control delete goes to its SDK provider instead of a
 * `MODEL_DEPENDENT_DELETES` row, with the evidence.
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
]);

/**
 * The SDK provider a Cloud Control-routed `AWS::DynamoDB::GlobalTable` delete
 * goes to, or `undefined` to keep `DeleteResource`.
 *
 * Every such record is a table with an SDK-unwired property, and the
 * multi-Region strong consistency keys are the usual one. Its registry
 * handler removes the replicas one at a time when Cloud Control sends it the
 * identifier alone, which DynamoDB refuses for such a table ("Deletion of only
 * one table replica is not supported for global tables with
 * MultiRegionConsistency set to STRONG"), so the destroy failed with the table
 * and its replicas left. CloudFormation's stack delete of the same table
 * succeeds and leaves no scaling target (measured). The SDK provider's delete
 * removes every replica and witness in one `UpdateTable`, then the table, and
 * deregisters the scaling targets in every region.
 *
 * Decided on the live table in the Cloud Control client's region, which the
 * recorded-region pre-flight vetted: a strong consistency mode or a witness
 * delegates. So does a record declaring either, whatever the live table reads:
 * once its replicas are gone, DynamoDB reports no `MultiRegionConsistency` at
 * all (measured 2026-12-17), so a destroy re-run after an earlier one died
 * past the drop must still reach the SDK delete, which deregisters the
 * scaling targets left in the replica regions the record names. Anything else keeps `DeleteResource`, as before: an eventually
 * consistent table (its handler removes the replicas one at a time, which
 * DynamoDB accepts), one already gone (the Cloud Control delete's not-found
 * arm owns the region check), and a describe that fails (the delete reports
 * AWS's own refusal, if any).
 */
export async function globalTableDeleteDelegate(
  this: CloudControlProvider,
  resourceType: string,
  logicalId: string,
  physicalId: string,
  properties?: Record<string, unknown>
): Promise<DynamoDBGlobalTableProvider | undefined> {
  if (resourceType !== GLOBAL_TABLE_TYPE) return undefined;
  // The shared region-pinned delegate (`sdk-delete-delegate.ts`): built in the
  // region the recorded-region pre-flight vetted, and kept across calls, so a
  // re-entered delete keeps its allowance, protection flips and dropped regions.
  const delegate = (await this.sdkDeleteDelegateInCcRegion(
    resourceType,
    logicalId,
    physicalId
  )) as DynamoDBGlobalTableProvider;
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
    return undefined;
  }
  const strong =
    table?.MultiRegionConsistency === 'STRONG' ||
    (table?.GlobalTableWitnesses ?? []).length > 0 ||
    properties?.['MultiRegionConsistency'] === 'STRONG' ||
    (Array.isArray(properties?.['GlobalTableWitnesses']) &&
      (properties['GlobalTableWitnesses'] as unknown[]).length > 0);
  return strong && table !== undefined ? delegate : undefined;
}
