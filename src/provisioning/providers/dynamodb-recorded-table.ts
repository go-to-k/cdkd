import {
  DescribeTableCommand,
  type DescribeTableCommandOutput,
  type DynamoDBClient,
} from '@aws-sdk/client-dynamodb';
import { deniedIdentityReadRefusal } from '../identity-read-denied.js';
import { assertRecordedIdentity, recordedIdentityId } from '../recorded-identity.js';
import type { DeleteContext } from '../region-check.js';

/** With a recorded TableId, a failed identity read must never fall through to a by-name delete. */
export async function readRecordedTable(
  client: DynamoDBClient,
  table: {
    label: string;
    logicalId: string;
    physicalId: string;
    resourceType: string;
    context: DeleteContext | undefined;
  }
): Promise<DescribeTableCommandOutput | undefined> {
  if (recordedIdentityId(table.resourceType, table.context) === undefined) return undefined;
  const describe = async (): Promise<DescribeTableCommandOutput> => {
    try {
      return await client.send(new DescribeTableCommand({ TableName: table.physicalId }));
    } catch (error) {
      throw (
        deniedIdentityReadRefusal(error, { ...table, permission: 'dynamodb:DescribeTable' }) ??
        error
      );
    }
  };
  let latest = await describe();
  await assertRecordedIdentity({
    ...table,
    replacedBy: 'a restore from a backup or to a point in time under the same table name',
    liveId: latest.Table?.TableId,
    reread: async () => {
      latest = await describe();
      return latest.Table?.TableId;
    },
  });
  return latest;
}
