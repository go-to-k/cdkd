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
 */

/** An SSE-KMS or DSSE-KMS default; `keyId` absent means the AWS managed `aws/s3` key. */
export interface KmsDefaultEncryption {
  algorithm: 'aws:kms' | 'aws:kms:dsse';
  keyId?: string;
}

export type BucketEncryptionOutcome =
  /** The requested KMS default was written. */
  | { kind: 'kms-applied'; kms: KmsDefaultEncryption }
  /** SSE-S3 was written: a bucket cdkd just created, or one with no KMS default. */
  | { kind: 'aes256-applied' }
  /** An existing KMS default was found and left as it is. */
  | { kind: 'kms-kept'; kms: KmsDefaultEncryption }
  /** The current default could not be read, so nothing was written. */
  | { kind: 'unread'; errorName: string };

export interface ApplyBucketDefaultEncryptionArgs {
  s3: Pick<S3Client, 'send'>;
  bucket: string;
  expectedBucketOwner?: string;
  /** Write this KMS default whatever the bucket holds now. */
  kms?: KmsDefaultEncryption;
  /**
   * cdkd created the bucket in this run, so it holds no default of the user's
   * to keep and the read is skipped.
   */
  created: boolean;
}

/**
 * Write the bucket's default encryption.
 *
 * - An explicit `kms` is written as asked.
 * - A bucket cdkd just created gets SSE-S3 (AES-256) with a Bucket Key.
 * - Otherwise the current default is read first. A KMS default is kept; any
 *   other (or none) is written as SSE-S3. When the read fails for any reason
 *   but "no configuration", nothing is written: S3 encrypts every object at
 *   least with SSE-S3, so leaving the default alone can never weaken it, while
 *   writing SSE-S3 over a default we could not see can.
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
              BucketKeyEnabled: true,
            },
          ],
        },
      })
    );
    return { kind: 'kms-applied', kms };
  }

  if (!created) {
    const current = await readBucketKmsDefaultEncryption(s3, bucket, expectedBucketOwner);
    if (current.kind === 'kms') return { kind: 'kms-kept', kms: current.kms };
    if (current.kind === 'unread') return { kind: 'unread', errorName: current.errorName };
  }

  await s3.send(
    new PutBucketEncryptionCommand({
      Bucket: bucket,
      ...owner,
      ServerSideEncryptionConfiguration: {
        Rules: [
          {
            ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' },
            BucketKeyEnabled: true,
          },
        ],
      },
    })
  );
  return { kind: 'aes256-applied' };
}

export type BucketKmsDefaultRead =
  | { kind: 'kms'; kms: KmsDefaultEncryption }
  | { kind: 'not-kms' }
  | { kind: 'unread'; errorName: string };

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
    rules = resp.ServerSideEncryptionConfiguration?.Rules ?? [];
  } catch (error) {
    const name = (error as { name?: string }).name ?? 'Error';
    if (name === 'ServerSideEncryptionConfigurationNotFoundError') return { kind: 'not-kms' };
    return { kind: 'unread', errorName: name };
  }
  for (const rule of rules) {
    const sse = rule.ApplyServerSideEncryptionByDefault;
    if (sse?.SSEAlgorithm === 'aws:kms' || sse?.SSEAlgorithm === 'aws:kms:dsse') {
      return {
        kind: 'kms',
        kms: {
          algorithm: sse.SSEAlgorithm,
          ...(sse.KMSMasterKeyID !== undefined && { keyId: sse.KMSMasterKeyID }),
        },
      };
    }
  }
  return { kind: 'not-kms' };
}

/** `SSE-KMS (key <id>)` / `DSSE-KMS (AWS managed key aws/s3)`, for progress lines. */
export function describeKmsDefault(kms: KmsDefaultEncryption): string {
  const label = kms.algorithm === 'aws:kms:dsse' ? 'DSSE-KMS' : 'SSE-KMS';
  return `${label}, ${kms.keyId !== undefined ? `key ${kms.keyId}` : 'AWS managed key aws/s3'}`;
}
