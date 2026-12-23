import {
  DescribeTableCommand,
  type DescribeTableCommandOutput,
  type DynamoDBClient,
} from '@aws-sdk/client-dynamodb';
import { confirmRecordedIdentity } from '../recorded-identity-read.js';
import type { DeleteContext } from '../region-check.js';

/** With a recorded TableId, a failed identity read must never fall through to a by-name delete. */
export function readRecordedTable(
  client: DynamoDBClient,
  table: {
    label: string;
    logicalId: string;
    physicalId: string;
    resourceType: string;
    context: DeleteContext | undefined;
  }
): Promise<DescribeTableCommandOutput | undefined> {
  return confirmRecordedIdentity({
    ...table,
    permission: 'dynamodb:DescribeTable',
    replacedBy: 'a restore from a backup or to a point in time under the same table name',
    read: () => client.send(new DescribeTableCommand({ TableName: table.physicalId })),
    identityOf: (live) => live.Table?.TableId,
  });
}
