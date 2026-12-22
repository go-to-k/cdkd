import {
  DeleteIndexCommand,
  ListIndexesCommand,
  type S3VectorsClient,
} from '@aws-sdk/client-s3vectors';
import { safeMsg } from '../../../utils/display-safe.js';

export async function emptyVectorBucket(
  client: S3VectorsClient,
  logger: { debug(message: string): void },
  logicalId: string,
  vectorBucketName: string
): Promise<void> {
  let nextToken: string | undefined;
  do {
    const listResult = await client.send(new ListIndexesCommand({ vectorBucketName, nextToken }));
    for (const index of listResult.indexes ?? []) {
      if (!index.indexName) continue;
      logger.debug(safeMsg`Deleting index ${index.indexName} from VectorBucket ${logicalId}`);
      await client.send(new DeleteIndexCommand({ vectorBucketName, indexName: index.indexName }));
    }
    nextToken = listResult.nextToken;
  } while (nextToken);
}
