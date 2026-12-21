import { describe, it, expect, vi } from 'vite-plus/test';
import {
  GetBucketEncryptionCommand,
  PutBucketEncryptionCommand,
} from '@aws-sdk/client-s3';
import {
  applyBucketDefaultEncryption,
  readBucketKmsDefaultEncryption,
} from '../../../src/utils/bucket-default-encryption.js';

/** A fake S3 whose GetBucketEncryption answers `current` (an error rejects). */
function fakeS3(current: unknown = {}) {
  const send = vi.fn(async (command: object) => {
    if (command instanceof GetBucketEncryptionCommand) {
      if (current instanceof Error) throw current;
      return current;
    }
    return {};
  });
  return { s3: { send } as never, send };
}

function rule(SSEAlgorithm: string, KMSMasterKeyID?: string, BucketKeyEnabled?: boolean) {
  return {
    ServerSideEncryptionConfiguration: {
      Rules: [
        {
          ApplyServerSideEncryptionByDefault: {
            SSEAlgorithm,
            ...(KMSMasterKeyID !== undefined && { KMSMasterKeyID }),
          },
          ...(BucketKeyEnabled !== undefined && { BucketKeyEnabled }),
        },
      ],
    },
  };
}

function awsError(name: string): Error {
  return Object.assign(new Error(name), { name });
}

function puts(send: ReturnType<typeof vi.fn>) {
  return send.mock.calls
    .map((c) => c[0])
    .filter((c): c is PutBucketEncryptionCommand => c instanceof PutBucketEncryptionCommand)
    .map((c) => c.input.ServerSideEncryptionConfiguration?.Rules?.[0]);
}

const KEY = 'arn:aws:kms:us-east-1:123456789012:key/1111';

describe('applyBucketDefaultEncryption (go-to-k/cdkd#8828)', () => {
  it('writes a requested SSE-KMS key with a Bucket Key and the owner pin, without reading', async () => {
    const { s3, send } = fakeS3();
    const outcome = await applyBucketDefaultEncryption({
      s3,
      bucket: 'b',
      expectedBucketOwner: '123456789012',
      created: false,
      kms: { algorithm: 'aws:kms', keyId: KEY },
    });
    expect(outcome).toEqual({ kind: 'kms-applied', kms: { algorithm: 'aws:kms', keyId: KEY } });
    expect(send).toHaveBeenCalledTimes(1);
    expect(puts(send)).toEqual([
      {
        ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'aws:kms', KMSMasterKeyID: KEY },
        BucketKeyEnabled: true,
      },
    ]);
    expect((send.mock.calls[0]![0] as PutBucketEncryptionCommand).input.ExpectedBucketOwner).toBe(
      '123456789012'
    );
  });

  it('carries a Bucket Key that was off', async () => {
    const { s3, send } = fakeS3();
    await applyBucketDefaultEncryption({
      s3,
      bucket: 'b',
      created: true,
      kms: { algorithm: 'aws:kms', keyId: KEY, bucketKeyEnabled: false },
    });
    expect(puts(send)[0]?.BucketKeyEnabled).toBe(false);
  });

  it('writes DSSE-KMS without a Bucket Key, which DSSE does not support', async () => {
    const { s3, send } = fakeS3();
    await applyBucketDefaultEncryption({
      s3,
      bucket: 'b',
      created: true,
      kms: { algorithm: 'aws:kms:dsse', keyId: KEY, bucketKeyEnabled: true },
    });
    expect(puts(send)).toEqual([
      { ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'aws:kms:dsse', KMSMasterKeyID: KEY } },
    ]);
  });

  it("leaves a bucket this run created on S3's SSE-S3 default, sending nothing", async () => {
    const { s3, send } = fakeS3();
    const outcome = await applyBucketDefaultEncryption({ s3, bucket: 'b', created: true });
    expect(outcome).toEqual({ kind: 's3-default' });
    expect(send).not.toHaveBeenCalled();
  });

  it('sends nothing at all for an existing bucket without a requested key', async () => {
    const { s3, send } = fakeS3(rule('aws:kms', KEY));
    const outcome = await applyBucketDefaultEncryption({ s3, bucket: 'b', created: false });
    expect(outcome).toEqual({ kind: 'unchanged' });
    expect(send).not.toHaveBeenCalled();
  });
});

describe('readBucketKmsDefaultEncryption', () => {
  it.each([
    ['SSE-KMS, Bucket Key on', rule('aws:kms', KEY, true), { algorithm: 'aws:kms', keyId: KEY, bucketKeyEnabled: true }],
    ['SSE-KMS, Bucket Key off', rule('aws:kms', KEY, false), { algorithm: 'aws:kms', keyId: KEY, bucketKeyEnabled: false }],
    // S3 leaves the member out when the Bucket Key is off.
    ['SSE-KMS, Bucket Key absent', rule('aws:kms', KEY), { algorithm: 'aws:kms', keyId: KEY, bucketKeyEnabled: false }],
    ['SSE-KMS with the AWS managed key', rule('aws:kms'), { algorithm: 'aws:kms', bucketKeyEnabled: false }],
    ['DSSE-KMS', rule('aws:kms:dsse', KEY, true), { algorithm: 'aws:kms:dsse', keyId: KEY }],
  ])('reads %s', async (_label, current, kms) => {
    const { s3 } = fakeS3(current);
    expect(await readBucketKmsDefaultEncryption(s3, 'b')).toEqual({ kind: 'kms', kms });
  });

  it.each([
    ['an SSE-S3 default', rule('AES256')],
    ['no configuration', awsError('ServerSideEncryptionConfigurationNotFoundError')],
  ])('reads %s as SSE-S3', async (_label, current) => {
    const { s3 } = fakeS3(current);
    expect(await readBucketKmsDefaultEncryption(s3, 'b')).toEqual({ kind: 'sse-s3' });
  });

  it.each([
    ['AccessDenied', awsError('AccessDenied'), 'AccessDenied'],
    ['a throttle', awsError('SlowDown'), 'SlowDown'],
    ['an empty answer', {}, 'empty encryption configuration'],
    ['an unknown algorithm', rule('aws:future'), 'unknown algorithm aws:future'],
    [
      'more than one rule',
      {
        ServerSideEncryptionConfiguration: {
          Rules: [...rule('aws:kms', KEY).ServerSideEncryptionConfiguration.Rules, ...rule('aws:future').ServerSideEncryptionConfiguration.Rules],
        },
      },
      '2 encryption rules',
    ],
    [
      'a rule with no default',
      { ServerSideEncryptionConfiguration: { Rules: [{ BucketKeyEnabled: true }] } },
      'unknown algorithm undefined',
    ],
  ])('reports %s as unread, never as SSE-S3', async (_label, current, reason) => {
    const { s3 } = fakeS3(current);
    expect(await readBucketKmsDefaultEncryption(s3, 'b')).toEqual({ kind: 'unread', reason });
  });

  it('passes the owner pin on the read', async () => {
    const { s3, send } = fakeS3(rule('AES256'));
    await readBucketKmsDefaultEncryption(s3, 'b', '123456789012');
    expect((send.mock.calls[0]![0] as GetBucketEncryptionCommand).input).toEqual({
      Bucket: 'b',
      ExpectedBucketOwner: '123456789012',
    });
  });
});
