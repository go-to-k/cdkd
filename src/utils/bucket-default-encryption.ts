import {
  GetBucketEncryptionCommand,
  PutBucketEncryptionCommand,
  type S3Client,
} from '@aws-sdk/client-s3';

/**
 * The default encryption of a bucket cdkd owns (the state bucket and the asset
 * bucket). Every cdkd write of a bucket's default encryption goes through
 * {@link applyBucketDefaultEncryption}, so a reconfiguration can never turn a
 * KMS default back into SSE-S3 (go-to-k/cdkd#8828):
 * `tests/unit/utils/bucket-default-encryption-write-sites.test.ts` fences the
 * population.
 *
 * The rule is "write a default encryption only when a KMS key is asked for".
 * S3 encrypts every object with SSE-S3 at least (the default of every new
 * bucket), so leaving a bucket's default alone can never weaken it, needs no
 * read (and so no `s3:GetEncryptionConfiguration`), and has no
 * read-then-write window in which a concurrent change could be overwritten.
 */

/** An SSE-KMS or DSSE-KMS default; `keyId` absent means the AWS managed `aws/s3` key. */
export interface KmsDefaultEncryption {
  algorithm: 'aws:kms' | 'aws:kms:dsse';
  keyId?: string;
  /**
   * S3 Bucket Key. Written only for `aws:kms` (DSSE-KMS does not support it).
   * A read always sets it (S3's own default is off); absent on a write means
   * on, cdkd's choice for a key it is asked to set.
   */
  bucketKeyEnabled?: boolean;
}

export type BucketEncryptionOutcome =
  /** The requested KMS default was written. */
  | { kind: 'kms-applied'; kms: KmsDefaultEncryption }
  /** A bucket this run created, left on S3's own SSE-S3 default. */
  | { kind: 's3-default' }
  /** An existing bucket's default was left as it is. */
  | { kind: 'unchanged' };

export interface ApplyBucketDefaultEncryptionArgs {
  s3: Pick<S3Client, 'send'>;
  bucket: string;
  expectedBucketOwner?: string;
  /** Write this KMS default whatever the bucket holds now. */
  kms?: KmsDefaultEncryption;
  /** This run's CreateBucket made the bucket; only changes the outcome reported. */
  created: boolean;
}

/**
 * Write the bucket's default encryption when an explicit `kms` asks for it;
 * otherwise write nothing.
 */
export async function applyBucketDefaultEncryption(
  args: ApplyBucketDefaultEncryptionArgs
): Promise<BucketEncryptionOutcome> {
  const { s3, bucket, expectedBucketOwner, kms, created } = args;
  const owner = expectedBucketOwner ? { ExpectedBucketOwner: expectedBucketOwner } : {};

  if (kms) {
    await s3.send(
      new PutBucketEncryptionCommand({
        Bucket: bucket,
        ...owner,
        ServerSideEncryptionConfiguration: {
          Rules: [
            {
              ApplyServerSideEncryptionByDefault: {
                SSEAlgorithm: kms.algorithm,
                ...(kms.keyId !== undefined && { KMSMasterKeyID: kms.keyId }),
              },
              ...(kms.algorithm === 'aws:kms' && {
                BucketKeyEnabled: kms.bucketKeyEnabled ?? true,
              }),
            },
          ],
        },
      })
    );
    return { kind: 'kms-applied', kms };
  }

  // S3 encrypts every new bucket with SSE-S3 by default, so a bucket this run
  // created needs no write: one fewer call, and no window in which a
  // concurrent run's KMS default could be overwritten (us-east-1 answers a
  // CreateBucket of an already-owned bucket with 200).
  return created ? { kind: 's3-default' } : { kind: 'unchanged' };
}

export type BucketKmsDefaultRead =
  | { kind: 'kms'; kms: KmsDefaultEncryption }
  /** SSE-S3, or no configuration (S3 then applies SSE-S3). */
  | { kind: 'sse-s3' }
  /** The read failed, or the configuration is one this code does not know. */
  | { kind: 'unread'; reason: string };

/** Read a bucket's default encryption and say whether it is a KMS default. */
export async function readBucketKmsDefaultEncryption(
  s3: Pick<S3Client, 'send'>,
  bucket: string,
  expectedBucketOwner?: string
): Promise<BucketKmsDefaultRead> {
  let rules;
  try {
    const resp = await s3.send(
      new GetBucketEncryptionCommand({
        Bucket: bucket,
        ...(expectedBucketOwner && { ExpectedBucketOwner: expectedBucketOwner }),
      })
    );
    rules = resp.ServerSideEncryptionConfiguration?.Rules;
  } catch (error) {
    const name = (error as { name?: string }).name ?? 'Error';
    if (name === 'ServerSideEncryptionConfigurationNotFoundError') return { kind: 'sse-s3' };
    return { kind: 'unread', reason: name };
  }
  if (rules === undefined || rules.length === 0) {
    return { kind: 'unread', reason: 'empty encryption configuration' };
  }
  if (rules.length > 1) return { kind: 'unread', reason: `${rules.length} encryption rules` };
  for (const rule of rules) {
    const sse = rule.ApplyServerSideEncryptionByDefault;
    const algorithm = sse?.SSEAlgorithm;
    if (algorithm === 'aws:kms' || algorithm === 'aws:kms:dsse') {
      return {
        kind: 'kms',
        kms: {
          algorithm,
          ...(sse?.KMSMasterKeyID !== undefined && { keyId: sse.KMSMasterKeyID }),
          ...(algorithm === 'aws:kms' && { bucketKeyEnabled: rule.BucketKeyEnabled ?? false }),
        },
      };
    }
    if (algorithm !== 'AES256') {
      return { kind: 'unread', reason: `unknown algorithm ${String(algorithm)}` };
    }
  }
  return { kind: 'sse-s3' };
}

/** `SSE-KMS, key <id>` / `DSSE-KMS, AWS managed key aws/s3`, for progress lines. */
export function describeKmsDefault(kms: KmsDefaultEncryption): string {
  const label = kms.algorithm === 'aws:kms:dsse' ? 'DSSE-KMS' : 'SSE-KMS';
  return `${label}, ${kms.keyId !== undefined ? `key ${kms.keyId}` : 'AWS managed key aws/s3'}`;
}
