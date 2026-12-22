import { DescribeKeyCommand, type KMSClient } from '@aws-sdk/client-kms';
import { CdkdError } from '../../utils/error-handler.js';
import { safeMsg } from '../../utils/display-safe.js';

/**
 * Resolve a `cdkd bootstrap` bucket KMS key (`--state-kms-key-id`,
 * `--bootstrap-kms-key-id`) to the key ARN the bucket records, refusing before
 * any bucket write.
 *
 * S3 accepts any string as `KMSMasterKeyID` and only fails at the first
 * `PutObject`, so a key that does not exist, is disabled, is asymmetric or
 * lives in another region would leave a bucket no deploy can write. The key
 * must be an enabled, customer managed, symmetric `ENCRYPT_DECRYPT` key in the
 * bucket's region. Another service's AWS managed key (`alias/aws/ebs`) cannot
 * encrypt S3 objects, and S3's own (`alias/aws/s3`) gives no `kms:Decrypt`
 * control apart from the bucket's, the point of the flags.
 * An alias resolves to its key's ARN, so a later re-point of the alias does
 * not move the bucket's key under it.
 */
export async function resolveBucketKmsKey(args: {
  kms: Pick<KMSClient, 'send'>;
  key: string;
  /** The bucket's region (where S3 looks for the key). */
  bucketRegion: string;
  bucketLabel: 'state bucket' | 'asset bucket';
}): Promise<string> {
  const { kms, key, bucketRegion, bucketLabel } = args;
  // A key or alias ARN names its region: a wrong one is refused by name here,
  // where DescribeKey would only answer NotFound.
  if (key.startsWith('arn:')) {
    const named = key.split(':')[3];
    if (named !== undefined && named !== '' && named !== bucketRegion) {
      throw new CdkdError(
        safeMsg`KMS key ${key} is in ${named}, not the ${bucketLabel}'s region ${bucketRegion}. ` +
          "S3 encrypts with a key in the bucket's own region: pass a key or alias of that region.",
        'INVALID_OPTIONS'
      );
    }
  }
  let meta;
  try {
    meta = (await kms.send(new DescribeKeyCommand({ KeyId: key }))).KeyMetadata;
  } catch (error) {
    const name = (error as { name?: string }).name;
    if (name === 'NotFoundException') {
      throw new CdkdError(
        safeMsg`KMS key ${key} was not found in ${bucketRegion}, the ${bucketLabel}'s region. ` +
          "S3 encrypts with a key in the bucket's own region: pass a key or alias of that region.",
        'INVALID_OPTIONS',
        error as Error
      );
    }
    if (name === 'AccessDeniedException') {
      throw new CdkdError(
        safeMsg`Cannot read KMS key ${key}: kms:DescribeKey was denied. ` +
          'Grant kms:DescribeKey on the key to the identity running cdkd bootstrap, then re-run.',
        'INVALID_OPTIONS',
        error as Error
      );
    }
    throw error;
  }

  const arn = meta?.Arn;
  if (typeof arn !== 'string') {
    throw new CdkdError(
      safeMsg`KMS key ${key}: DescribeKey returned no key ARN.`,
      'INVALID_OPTIONS'
    );
  }
  const keyRegion = arn.split(':')[3];
  const problems: string[] = [];
  if (keyRegion !== bucketRegion) {
    problems.push(`it is in ${keyRegion}, not the ${bucketLabel}'s region ${bucketRegion}`);
  }
  if (meta?.KeyState !== 'Enabled') problems.push(`its state is ${meta?.KeyState ?? 'unknown'}`);
  if (meta?.KeyUsage !== 'ENCRYPT_DECRYPT') {
    problems.push(`its usage is ${meta?.KeyUsage ?? 'unknown'}, not ENCRYPT_DECRYPT`);
  }
  if (meta?.KeyManager !== 'CUSTOMER') {
    problems.push(
      `it is ${meta?.KeyManager ?? 'unknown'}-managed, not customer managed ` +
        '(an AWS managed key such as aws/s3 grants decryption to every identity that can read the bucket; ' +
        'keep the default SSE-S3 instead, or pass a key you created)'
    );
  }
  if (meta?.KeySpec !== 'SYMMETRIC_DEFAULT') {
    problems.push(`its spec is ${meta?.KeySpec ?? 'unknown'}, not SYMMETRIC_DEFAULT`);
  }
  if (problems.length > 0) {
    // cdkd-arn-display: a KMS key ARN DescribeKey returned, not a role ARN; safeMsg flattens it.
    throw new CdkdError(
      safeMsg`KMS key ${arn} cannot encrypt the ${bucketLabel}: ${problems.join('; ')}. ` +
        "S3 default encryption needs an enabled, customer managed, symmetric encryption key in the bucket's region.",
      'INVALID_OPTIONS'
    );
  }
  return arn;
}
