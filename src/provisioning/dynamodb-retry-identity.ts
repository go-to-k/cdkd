import {
  DescribeTableCommand,
  ResourceNotFoundException,
  type DynamoDBClient,
} from '@aws-sdk/client-dynamodb';
import { isUsableIdentityValue } from '../deployment/recorded-identity-attributes.js';
import { markNonRetryable } from '../deployment/retryable-errors.js';
import { markNotGone } from './not-gone.js';
import { RecordedIdentityError } from './recorded-identity.js';

/**
 * The name can change hands during tag propagation. Only a refusal takes this
 * path. No read or retry is needed once DynamoDB accepted the delete.
 */
export function confirmTableForRetry(
  client: DynamoDBClient,
  physicalId: string,
  logicalId: string,
  resourceType: string,
  expectedId: string | undefined,
  missing?: 'check-region'
): () => Promise<void> {
  return async () => {
    if (isUsableIdentityValue(expectedId)) {
      try {
        const current = await client.send(new DescribeTableCommand({ TableName: physicalId }));
        if (current.Table?.TableId === expectedId) return;
      } catch (error) {
        // Ordinary deletes have a region-checked gone path. The failed-create
        // cleanup must keep its journal entry for an unconfirmed identity.
        if (missing === 'check-region' && error instanceof ResourceNotFoundException) throw error;
      }
    }
    throw markNonRetryable(
      markNotGone(
        new RecordedIdentityError(
          'Cannot confirm the DynamoDB TableId after waiting for tags. The delete was not retried. Check the current table and its protection before retrying.',
          resourceType,
          logicalId,
          physicalId
        )
      )
    );
  };
}
