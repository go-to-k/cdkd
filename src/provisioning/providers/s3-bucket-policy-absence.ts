import { GetBucketPolicyCommand, type S3Client } from '@aws-sdk/client-s3';
import { isS3BucketName } from '../s3-bucket-policy-helpers.js';
import { errorNamed, readGlobalAbsence } from '../resource-absence.js';

/**
 * Bucket names are global; a redirect (other region) or AccessDenied (other account) means
 * unknown, not absent.
 */
export async function readBucketPolicyAbsence(
  client: S3Client,
  physicalId: string,
  resourceType: string
): Promise<boolean | undefined> {
  if (resourceType !== 'AWS::S3::BucketPolicy' || !isS3BucketName(physicalId)) return undefined;
  return readGlobalAbsence(
    async () => {
      const { Policy } = await client.send(new GetBucketPolicyCommand({ Bucket: physicalId }));
      return typeof Policy === 'string' ? false : undefined;
    },
    (error) => errorNamed(error, 'NoSuchBucketPolicy', 'NoSuchBucket')
  );
}
