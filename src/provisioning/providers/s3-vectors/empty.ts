import {
  DeleteIndexCommand,
  ListIndexesCommand,
  type S3VectorsClient,
} from '@aws-sdk/client-s3vectors';
import { safeMsg } from '../../../utils/display-safe.js';
import { throwIfDeadlineExpired } from '../../../deployment/resource-deadline.js';

/**
 * Empty a vector bucket by listing and deleting all indexes, paginating
 * through `nextToken`. Called only under `DeleteContext.forceDataDelete`
 * (go-to-k/cdkd#6749), by the SDK delete and, for a Cloud Control-recorded
 * bucket, before its Cloud Control delete (go-to-k/cdkd#8667).
 */
export async function emptyVectorBucket(
  client: S3VectorsClient,
  logger: { debug(message: string): void },
  logicalId: string,
  vectorBucketName: string
): Promise<void> {
  let nextToken: string | undefined;
  do {
    throwIfDeadlineExpired();
    const listResult = await client.send(new ListIndexesCommand({ vectorBucketName, nextToken }));
    for (const index of listResult.indexes ?? []) {
      throwIfDeadlineExpired();
      if (!index.indexName) continue;
      logger.debug(safeMsg`Deleting index ${index.indexName} from VectorBucket ${logicalId}`);
      await client.send(new DeleteIndexCommand({ vectorBucketName, indexName: index.indexName }));
    }
    nextToken = listResult.nextToken;
  } while (nextToken);
}
