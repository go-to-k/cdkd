import { DescribeTableCommand, ResourceNotFoundException } from '@aws-sdk/client-dynamodb';
import { definedAttributes } from '../../attribute-map.js';
import { resolveExplicitPhysicalId } from '../../import-helpers.js';
import type {
  ResourceImportInput,
  ResourceImportResult,
  ResourceNotFound,
  ResourceIdentityVerdict,
} from '../../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../../types/resource.js';
import type { DynamoDBTableProvider } from '../dynamodb-table-provider.js';
import { isTableName } from './table-helpers.js';

export async function getAttribute(
  this: DynamoDBTableProvider,
  physicalId: string,
  _resourceType: string,
  attributeName: string
): Promise<unknown> {
  try {
    const resp = await this.dynamoDBClient.send(
      new DescribeTableCommand({ TableName: physicalId })
    );
    switch (attributeName) {
      case 'Arn':
        return resp.Table?.TableArn;
      case 'StreamArn':
        return resp.Table?.LatestStreamArn;
      case 'LatestStreamLabel':
        return resp.Table?.LatestStreamLabel;
      default:
        return undefined;
    }
  } catch (err) {
    if (err instanceof ResourceNotFoundException) return undefined;
    throw err;
  }
}

/** Equal names are 'same' without a read: deleting by that name would delete the record's table. */
export async function isSameResource(
  this: DynamoDBTableProvider,
  journaledPhysicalId: string,
  record: { physicalId: string },
  resourceType: string,
  context: { expectedRegion: string }
): Promise<ResourceIdentityVerdict> {
  if (resourceType !== 'AWS::DynamoDB::Table') return 'unknown';
  if (!isTableName(journaledPhysicalId) || !isTableName(record.physicalId)) return 'unknown';
  if (journaledPhysicalId === record.physicalId) return 'same';
  const clientRegion = await this.dynamoDBClient.config.region();
  if (clientRegion !== context.expectedRegion) return 'unknown';
  const recordTableId = await this.readTableIdIfExists(record.physicalId);
  if (recordTableId === undefined) return 'unknown';
  const journaledTableId = await this.readTableIdIfExists(journaledPhysicalId);
  if (journaledTableId === undefined) return 'different';
  return journaledTableId === recordTableId ? 'same' : 'different';
}

export async function resourceIdentity(
  this: DynamoDBTableProvider,
  physicalId: string,
  resourceType: string,
  context: { expectedRegion: string }
): Promise<string | ResourceNotFound | undefined> {
  if (resourceType !== 'AWS::DynamoDB::Table' || !isTableName(physicalId)) return undefined;
  const clientRegion = await this.dynamoDBClient.config.region();
  if (clientRegion !== context.expectedRegion) return undefined;
  const live = await this.readTableIdIfExists(physicalId);
  return live === undefined ? RESOURCE_NOT_FOUND : live;
}

/** Only ResourceNotFoundException means gone; an unreadable or mismatched response must throw. */
export async function readTableIdIfExists(
  this: DynamoDBTableProvider,
  tableName: string
): Promise<string | undefined> {
  let response;
  try {
    response = await this.dynamoDBClient.send(new DescribeTableCommand({ TableName: tableName }));
  } catch (error) {
    if (error instanceof ResourceNotFoundException) return undefined;
    throw error;
  }
  if (response.Table?.TableName !== tableName) {
    throw new Error('DescribeTable answered for another table than the one asked for');
  }
  const tableId = response.Table.TableId;
  if (typeof tableId !== 'string' || tableId === '') {
    throw new Error('DescribeTable returned no TableId');
  }
  return tableId;
}

export async function importResource(
  this: DynamoDBTableProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  const explicit = resolveExplicitPhysicalId(input, 'TableName');
  if (explicit) {
    try {
      const resp = await this.dynamoDBClient.send(
        new DescribeTableCommand({ TableName: explicit })
      );
      // Must record the same attributes as create(): the resolver refuses a `StreamArn` reference
      // without them.
      return {
        physicalId: explicit,
        attributes: definedAttributes({
          Arn: resp.Table?.TableArn,
          TableId: resp.Table?.TableId,
          StreamArn: resp.Table?.LatestStreamArn,
          TableName: resp.Table?.TableName ?? explicit,
        }),
      };
    } catch (err) {
      if (err instanceof ResourceNotFoundException) return null;
      throw err;
    }
  }

  // No `aws:cdk:path` tag walk: AWS rejects `aws:` tag writes, so no real table carries that tag.
  return null;
}
