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
function fakeS3(current: unknown) {
  const send = vi.fn(async (command: object) => {
    if (command instanceof GetBucketEncryptionCommand) {
      if (current instanceof Error) throw current;
      return current;
    }
    return {};
  });
  return { s3: { send } as never, send };
}

function rule(SSEAlgorithm: string, KMSMasterKeyID?: string) {
  return {
    ServerSideEncryptionConfiguration: {
      Rules: [
        {
          ApplyServerSideEncryptionByDefault: {
            SSEAlgorithm,
            ...(KMSMasterKeyID !== undefined && { KMSMasterKeyID }),
          },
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
  it('writes a requested KMS key without reading, with a Bucket Key and the owner pin', async () => {
    const { s3, send } = fakeS3(rule('AES256'));
    const outcome = await applyBucketDefaultEncryption({
      s3,
      bucket: 'b',
      expectedBucketOwner: '123456789012',
      created: false,
      kms: { algorithm: 'aws:kms', keyId: KEY },
    });
    expect(outcome).toEqual({ kind: 'kms-applied', kms: { algorithm: 'aws:kms', keyId: KEY } });
    expect(send.mock.calls.some((c) => c[0] instanceof GetBucketEncryptionCommand)).toBe(false);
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

  it('writes SSE-S3 to a bucket it just created, without reading', async () => {
    const { s3, send } = fakeS3(rule('aws:kms', KEY));
    const outcome = await applyBucketDefaultEncryption({ s3, bucket: 'b', created: true });
    expect(outcome).toEqual({ kind: 'aes256-applied' });
    expect(send).toHaveBeenCalledTimes(1);
    expect(puts(send)[0]?.ApplyServerSideEncryptionByDefault?.SSEAlgorithm).toBe('AES256');
  });

  it.each([
    ['SSE-KMS with a key', rule('aws:kms', KEY), { algorithm: 'aws:kms', keyId: KEY }],
    ['SSE-KMS with the AWS managed key', rule('aws:kms'), { algorithm: 'aws:kms' }],
    ['DSSE-KMS', rule('aws:kms:dsse', KEY), { algorithm: 'aws:kms:dsse', keyId: KEY }],
  ])('keeps an existing %s default and writes nothing', async (_label, current, kms) => {
    const { s3, send } = fakeS3(current);
    const outcome = await applyBucketDefaultEncryption({ s3, bucket: 'b', created: false });
    expect(outcome).toEqual({ kind: 'kms-kept', kms });
    expect(puts(send)).toEqual([]);
  });

  it.each([
    ['an SSE-S3 default', rule('AES256')],
    ['no configuration', awsError('ServerSideEncryptionConfigurationNotFoundError')],
    ['an empty rule list', {}],
  ])('writes SSE-S3 over %s', async (_label, current) => {
    const { s3, send } = fakeS3(current);
    const outcome = await applyBucketDefaultEncryption({ s3, bucket: 'b', created: false });
    expect(outcome).toEqual({ kind: 'aes256-applied' });
    expect(puts(send)[0]?.ApplyServerSideEncryptionByDefault?.SSEAlgorithm).toBe('AES256');
  });

  it.each(['AccessDenied', 'SlowDown'])(
    'writes nothing when the read fails with %s',
    async (name) => {
      const { s3, send } = fakeS3(awsError(name));
      const outcome = await applyBucketDefaultEncryption({ s3, bucket: 'b', created: false });
      expect(outcome).toEqual({ kind: 'unread', errorName: name });
      expect(puts(send)).toEqual([]);
    }
  );
});

describe('readBucketKmsDefaultEncryption', () => {
  it('passes the owner pin on the read', async () => {
    const { s3, send } = fakeS3(rule('AES256'));
    await readBucketKmsDefaultEncryption(s3, 'b', '123456789012');
    expect((send.mock.calls[0]![0] as GetBucketEncryptionCommand).input).toEqual({
      Bucket: 'b',
      ExpectedBucketOwner: '123456789012',
    });
  });
});
