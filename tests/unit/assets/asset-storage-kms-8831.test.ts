import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const { mockS3Send, mockEcrSend, mockLoggerInfo } = vi.hoisted(() => ({
  mockS3Send: vi.fn(),
  mockEcrSend: vi.fn(),
  mockLoggerInfo: vi.fn(),
}));

vi.mock('@aws-sdk/client-s3', () => ({
  S3Client: vi.fn((cfg?: { region?: string }) => ({
    send: mockS3Send,
    destroy: vi.fn(),
    config: { region: async () => cfg?.region ?? 'us-east-1' },
  })),
  HeadBucketCommand: vi.fn((input) => ({ ...input, _type: 'HeadBucket' })),
  CreateBucketCommand: vi.fn((input) => ({ ...input, _type: 'CreateBucket' })),
  GetBucketLocationCommand: vi.fn((input) => ({ ...input, _type: 'GetBucketLocation' })),
  GetBucketEncryptionCommand: vi.fn((input) => ({ ...input, _type: 'GetBucketEncryption' })),
  PutBucketEncryptionCommand: vi.fn((input) => ({ ...input, _type: 'PutBucketEncryption' })),
  PutPublicAccessBlockCommand: vi.fn((input) => ({ ...input, _type: 'PutPublicAccessBlock' })),
  PutBucketPolicyCommand: vi.fn((input) => ({ ...input, _type: 'PutBucketPolicy' })),
  GetBucketLifecycleConfigurationCommand: vi.fn((input) => ({ ...input, _type: 'GetBucketLifecycleConfiguration' })),
  PutBucketLifecycleConfigurationCommand: vi.fn((input) => ({ ...input, _type: 'PutBucketLifecycleConfiguration' })),
  GetBucketTaggingCommand: vi.fn((input) => ({ ...input, _type: 'GetBucketTagging' })),
  PutBucketTaggingCommand: vi.fn((input) => ({ ...input, _type: 'PutBucketTagging' })),
}));

vi.mock('@aws-sdk/client-ecr', () => ({
  ECRClient: vi.fn(() => ({ send: mockEcrSend, destroy: vi.fn() })),
  DescribeRepositoriesCommand: vi.fn((input) => ({ ...input, _type: 'DescribeRepositories' })),
  CreateRepositoryCommand: vi.fn((input) => ({ ...input, _type: 'CreateRepository' })),
  PutImageTagMutabilityCommand: vi.fn((input) => ({ ...input, _type: 'PutImageTagMutability' })),
  ListTagsForResourceCommand: vi.fn((input) => ({ ...input, _type: 'ListTagsForResource' })),
  TagResourceCommand: vi.fn((input) => ({ ...input, _type: 'TagResource' })),
}));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    debug: vi.fn(),
    info: mockLoggerInfo,
    warn: vi.fn(),
    error: vi.fn(),
    child: () => ({ debug: vi.fn(), info: mockLoggerInfo, warn: vi.fn(), error: vi.fn() }),
  }),
}));

import { S3Client } from '@aws-sdk/client-s3';
import { ECRClient } from '@aws-sdk/client-ecr';
import { ASSET_SUPPORT_VERSION, ensureAssetStorage } from '../../../src/assets/asset-storage.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';

const ACCOUNT = '123456789012';
const KEY = `arn:aws:kms:us-east-1:${ACCOUNT}:key/bbbbbbbb-0000-0000-0000-000000000000`;
const ASSET_BUCKET = `cdkd-assets-${ACCOUNT}-us-east-1`;

const SSE_S3 = {
  ServerSideEncryptionConfiguration: {
    Rules: [{ ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } }],
  },
};

function awsError(name: string, httpStatusCode?: number): Error {
  return Object.assign(new Error(name), {
    name,
    ...(httpStatusCode && { $metadata: { httpStatusCode } }),
  });
}

/** HeadBucket per `exists`; GetBucketEncryption answers `current` (an Error rejects). */
function scriptBucket(exists: boolean, current: unknown = SSE_S3): void {
  mockS3Send.mockImplementation(async (cmd: { _type: string }) => {
    if (cmd._type === 'HeadBucket' && !exists) throw awsError('NotFound', 404);
    if (cmd._type === 'GetBucketEncryption') {
      if (current instanceof Error) throw current;
      return current;
    }
    return {};
  });
}

const STATE_BUCKET = `cdkd-state-${ACCOUNT}`;

function run(opts: { force?: boolean; kmsKeyArn?: string; markerBody?: string } = {}) {
  const putRawObject = vi.fn().mockResolvedValue(undefined);
  const promise = ensureAssetStorage({
    s3Client: new S3Client({ region: 'us-east-1' }) as S3Client,
    ecrClient: new ECRClient({}) as ECRClient,
    stateBackend: {
      putRawObject,
      getRawObject: vi.fn().mockResolvedValue(opts.markerBody ?? null),
    } as unknown as S3StateBackend,
    accountId: ACCOUNT,
    region: 'us-east-1',
    force: opts.force ?? false,
    ...(opts.kmsKeyArn !== undefined && {
      kms: { keyArn: opts.kmsKeyArn, stateBucketName: STATE_BUCKET },
    }),
  });
  return { promise, putRawObject };
}

/** S3 call types, without the lifecycle and ownership-tag tails every run shares. */
function bucketCalls(): string[] {
  return mockS3Send.mock.calls
    .map((c) => c[0]._type as string)
    .filter((t) => !t.includes('Lifecycle') && !t.includes('Tagging'));
}

function encryptionPuts(): unknown[] {
  return mockS3Send.mock.calls
    .map((c) => c[0])
    .filter((c) => c._type === 'PutBucketEncryption')
    .map((c) => c.ServerSideEncryptionConfiguration.Rules[0]);
}

const KMS_RULE = {
  ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'aws:kms', KMSMasterKeyID: KEY },
  BucketKeyEnabled: true,
};

beforeEach(() => {
  vi.clearAllMocks();
  mockEcrSend.mockResolvedValue({});
});

describe('ensureAssetStorage with --bootstrap-kms-key-id (go-to-k/cdkd#8831)', () => {
  it('new bucket + key: hardens it, then reads and writes the KMS default', async () => {
    scriptBucket(false);
    await run({ kmsKeyArn: KEY }).promise;
    expect(bucketCalls()).toEqual([
      'HeadBucket',
      'CreateBucket',
      'PutPublicAccessBlock',
      'PutBucketPolicy',
      'GetBucketEncryption',
      'PutBucketEncryption',
    ]);
    expect(encryptionPuts()).toEqual([KMS_RULE]);
    expect(mockS3Send.mock.calls.find((c) => c[0]._type === 'PutBucketEncryption')![0]).toMatchObject({
      Bucket: ASSET_BUCKET,
      ExpectedBucketOwner: ACCOUNT,
    });
    expect(mockLoggerInfo.mock.calls.map((c) => String(c[0]))).toContain(
      `✓ Configured asset bucket (SSE-KMS, key ${KEY}, public access block, deny external access)`
    );
  });

  it('new bucket, no key: no encryption call (S3 default SSE-S3)', async () => {
    scriptBucket(false);
    await run().promise;
    expect(bucketCalls()).toEqual(['HeadBucket', 'CreateBucket', 'PutPublicAccessBlock', 'PutBucketPolicy']);
  });

  it('existing bucket, no flag, no --force: the bucket is not touched', async () => {
    scriptBucket(true);
    await run().promise;
    expect(bucketCalls()).toEqual(['HeadBucket']);
  });

  it('existing bucket + key, no --force: applies only the encryption', async () => {
    scriptBucket(true);
    const { promise, putRawObject } = run({ kmsKeyArn: KEY });
    await promise;
    expect(bucketCalls()).toEqual(['HeadBucket', 'GetBucketEncryption', 'PutBucketEncryption']);
    expect(encryptionPuts()).toEqual([KMS_RULE]);
    expect(putRawObject).toHaveBeenCalledTimes(1);
  });

  it('existing KMS bucket under --force without the flag: default left unchanged, never read', async () => {
    scriptBucket(true, {
      ServerSideEncryptionConfiguration: {
        Rules: [{ ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'aws:kms', KMSMasterKeyID: 'other' } }],
      },
    });
    await run({ force: true }).promise;
    expect(bucketCalls()).toEqual(['HeadBucket', 'PutPublicAccessBlock', 'PutBucketPolicy']);
    expect(mockLoggerInfo.mock.calls.map((c) => String(c[0]))).toContain(
      '✓ Configured asset bucket (default encryption left unchanged, public access block, deny external access)'
    );
  });

  it('existing bucket + key under --force: the encryption goes first', async () => {
    scriptBucket(true);
    await run({ force: true, kmsKeyArn: KEY }).promise;
    expect(bucketCalls()).toEqual([
      'HeadBucket',
      'GetBucketEncryption',
      'PutBucketEncryption',
      'PutPublicAccessBlock',
      'PutBucketPolicy',
    ]);
  });

  it('replaces another KMS key on an existing bucket, keeping DSSE-KMS', async () => {
    scriptBucket(true, {
      ServerSideEncryptionConfiguration: {
        Rules: [{ ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'aws:kms:dsse', KMSMasterKeyID: 'old' } }],
      },
    });
    await run({ kmsKeyArn: KEY }).promise;
    expect(encryptionPuts()).toEqual([
      { ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'aws:kms:dsse', KMSMasterKeyID: KEY } },
    ]);
  });

  it('keeps a Bucket Key that is off', async () => {
    scriptBucket(true, {
      ServerSideEncryptionConfiguration: {
        Rules: [{ ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'aws:kms', KMSMasterKeyID: 'old' } }],
      },
    });
    await run({ kmsKeyArn: KEY }).promise;
    expect(encryptionPuts()).toEqual([{ ...KMS_RULE, BucketKeyEnabled: false }]);
  });

  it('refuses an existing bucket whose default it cannot read, before any change and the marker', async () => {
    scriptBucket(true, awsError('AccessDenied', 403));
    const { promise, putRawObject } = run({ force: true, kmsKeyArn: KEY });
    await expect(promise).rejects.toMatchObject({
      code: 'ASSET_BUCKET_ENCRYPTION_UNREAD',
      message: expect.stringMatching(/--bootstrap-kms-key-id was not applied.*s3:GetEncryptionConfiguration/s),
    });
    expect(bucketCalls()).toEqual(['HeadBucket', 'GetBucketEncryption']);
    expect(putRawObject).not.toHaveBeenCalled();
    // The repository is only read (the ownership decision precedes every write), never changed.
    expect(mockEcrSend.mock.calls.map((c) => c[0]._type)).toEqual(['DescribeRepositories']);
  });

  it('on a bucket it just created, hardens it before refusing an unreadable default', async () => {
    scriptBucket(false, awsError('AccessDenied', 403));
    const { promise, putRawObject } = run({ kmsKeyArn: KEY });
    await expect(promise).rejects.toThrow(/s3:GetEncryptionConfiguration/);
    expect(bucketCalls()).toEqual([
      'HeadBucket',
      'CreateBucket',
      'PutPublicAccessBlock',
      'PutBucketPolicy',
      'GetBucketEncryption',
    ]);
    expect(putRawObject).not.toHaveBeenCalled();
  });

  it("refuses before any write when the marker it reads names the state bucket (the caller's earlier read did not)", async () => {
    scriptBucket(true);
    const markerBody = JSON.stringify({
      assetBucket: STATE_BUCKET,
      containerRepo: 'some-repo',
      assetSupportVersion: ASSET_SUPPORT_VERSION,
      createdAt: '2026-12-01T00:00:00.000Z',
    });
    const { promise, putRawObject } = run({ kmsKeyArn: KEY, markerBody });
    await expect(promise).rejects.toMatchObject({
      code: 'INVALID_OPTIONS',
      message: expect.stringMatching(/is also the state bucket/),
    });
    expect(mockS3Send).not.toHaveBeenCalled();
    expect(mockEcrSend).not.toHaveBeenCalled();
    expect(putRawObject).not.toHaveBeenCalled();
  });

  it('the same marker without a key is accepted (only the key is refused)', async () => {
    scriptBucket(true);
    const markerBody = JSON.stringify({
      assetBucket: STATE_BUCKET,
      containerRepo: 'some-repo',
      assetSupportVersion: ASSET_SUPPORT_VERSION,
      createdAt: '2026-12-01T00:00:00.000Z',
    });
    await run({ markerBody }).promise;
    expect(bucketCalls()).toEqual(['HeadBucket']);
  });
});
