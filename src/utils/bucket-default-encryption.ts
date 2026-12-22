import {
  GetBucketEncryptionCommand,
  PutBucketEncryptionCommand,
  type S3Client,
} from '@aws-sdk/client-s3';

export interface KmsDefaultEncryption {
  algorithm: 'aws:kms' | 'aws:kms:dsse';
  keyId?: string;
  /** Written only for `aws:kms` (DSSE-KMS does not support it). Absent on a write means on. */
  bucketKeyEnabled?: boolean;
}

export type BucketEncryptionOutcome =
  | { kind: 'kms-applied'; kms: KmsDefaultEncryption }
  | { kind: 's3-default' }
  | { kind: 'unchanged' };

export interface ApplyBucketDefaultEncryptionArgs {
  s3: Pick<S3Client, 'send'>;
  bucket: string;
  expectedBucketOwner?: string;
  kms?: KmsDefaultEncryption;
  created: boolean;
}

// Write default encryption only through here and only for a requested KMS key, so a KMS default is
// never downgraded to SSE-S3.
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

  // Without a requested KMS key, never write on create: it could overwrite a concurrent run's KMS
  // default (us-east-1 CreateBucket returns 200 if already owned).
  return created ? { kind: 's3-default' } : { kind: 'unchanged' };
}

export type BucketKmsDefaultRead =
  | { kind: 'kms'; kms: KmsDefaultEncryption }
  | { kind: 'sse-s3' }
  | { kind: 'unread'; reason: string };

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

export function describeKmsDefault(kms: KmsDefaultEncryption): string {
  const label = kms.algorithm === 'aws:kms:dsse' ? 'DSSE-KMS' : 'SSE-KMS';
  return `${label}, ${kms.keyId !== undefined ? `key ${kms.keyId}` : 'AWS managed key aws/s3'}`;
}
