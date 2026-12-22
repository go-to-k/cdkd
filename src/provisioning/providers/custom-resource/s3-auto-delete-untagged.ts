import { GetBucketTaggingCommand } from '@aws-sdk/client-s3';
import { getAwsClients } from '../../../utils/aws-clients.js';

export const S3_AUTO_DELETE_OBJECTS_RESOURCE_TYPE = 'Custom::S3AutoDeleteObjects';

/**
 * Only `NoSuchTagSet` from our own read proves the handler had nothing to empty; any other error
 * answers false. Never classify the handler's `Reason`.
 */
export async function isUntaggedAutoDeleteBucket(
  resourceType: string,
  properties: Record<string, unknown>
): Promise<boolean> {
  if (resourceType !== S3_AUTO_DELETE_OBJECTS_RESOURCE_TYPE) return false;
  const bucketName = properties['BucketName'];
  if (typeof bucketName !== 'string' || bucketName === '') return false;
  try {
    await getAwsClients().s3.send(new GetBucketTaggingCommand({ Bucket: bucketName }));
    return false;
  } catch (error) {
    return (error as { name?: unknown } | null)?.name === 'NoSuchTagSet';
  }
}
