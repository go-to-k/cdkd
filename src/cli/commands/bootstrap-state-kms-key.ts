import { DescribeKeyCommand, type KMSClient } from '@aws-sdk/client-kms';
import { CdkdError } from '../../utils/error-handler.js';
import { safeMsg } from '../../utils/display-safe.js';

/**
 * go-to-k/cdkd#8829: resolve `cdkd bootstrap --state-kms-key <key>` to the key
 * ARN the state bucket records, refusing before any bucket write.
 *
 * S3 accepts any string as `KMSMasterKeyID` and only fails at the first
 * `PutObject`, so a key that does not exist, is disabled, is asymmetric or
 * lives in another region would leave a bucket no deploy can write. The key
 * must be an enabled symmetric `ENCRYPT_DECRYPT` key in the bucket's region.
 * An alias resolves to its key's ARN, so a later re-point of the alias does
 * not move the state's key under it.
 */
export async function resolveStateKmsKey(args: {
  kms: Pick<KMSClient, 'send'>;
  key: string;
  /** The state bucket's region (where S3 looks for the key). */
  bucketRegion: string;
}): Promise<string> {
  const { kms, key, bucketRegion } = args;
  let meta;
  try {
    meta = (await kms.send(new DescribeKeyCommand({ KeyId: key }))).KeyMetadata;
  } catch (error) {
    const name = (error as { name?: string }).name;
    if (name === 'NotFoundException') {
      throw new CdkdError(
        safeMsg`KMS key ${key} was not found in ${bucketRegion}, the state bucket's region. ` +
          'S3 encrypts with a key in the bucket\u2019s own region: pass a key or alias of that region.',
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
    problems.push(`it is in ${keyRegion}, not the state bucket's region ${bucketRegion}`);
  }
  if (meta?.KeyState !== 'Enabled') problems.push(`its state is ${meta?.KeyState ?? 'unknown'}`);
  if (meta?.KeyUsage !== 'ENCRYPT_DECRYPT') {
    problems.push(`its usage is ${meta?.KeyUsage ?? 'unknown'}, not ENCRYPT_DECRYPT`);
  }
  if (meta?.KeySpec !== 'SYMMETRIC_DEFAULT') {
    problems.push(`its spec is ${meta?.KeySpec ?? 'unknown'}, not SYMMETRIC_DEFAULT`);
  }
  if (problems.length > 0) {
    throw new CdkdError(
      safeMsg`KMS key ${arn} cannot encrypt the state bucket: ${problems.join('; ')}. ` +
        'S3 default encryption needs an enabled symmetric encryption key in the bucket\u2019s region.',
      'INVALID_OPTIONS'
    );
  }
  return arn;
}
