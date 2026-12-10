/**
 * go-to-k/cdkd#7977: `S3BucketPolicyProvider.readResourceAbsence`. A sibling
 * of `s3-bucket-policy-provider.ts`, which sits at the source file size cap.
 */
import { GetBucketPolicyCommand, type S3Client } from '@aws-sdk/client-s3';
import { isS3BucketName } from '../s3-bucket-policy-helpers.js';
import { errorNamed, readGlobalAbsence } from '../resource-absence.js';

/**
 * Whether no policy is attached under the bucket name `physicalId`:
 * `GetBucketPolicy` answering `NoSuchBucketPolicy` (the bucket has none) or
 * `NoSuchBucket` (no bucket of that name anywhere). A bucket name is global,
 * so either answer holds from any region; a bucket in another region answers
 * a redirect and one of another account `AccessDenied`, both thrown (unknown).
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
