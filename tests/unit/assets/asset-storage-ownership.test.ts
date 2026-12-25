/**
 * `cdkd bootstrap` (and deploy's auto-create) takes an existing asset bucket / repository only when
 * cdkd can tell it owns it: its own default name, a marker that already names it, the ownership
 * tag, or `--adopt-existing-asset-storage`. CDK bootstrap names are refused outright.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const { mockS3Send, mockEcrSend, mockCfnSend, mockLoggerWarn } = vi.hoisted(() => ({
  mockS3Send: vi.fn(),
  mockEcrSend: vi.fn(),
  mockCfnSend: vi.fn(),
  mockLoggerWarn: vi.fn(),
}));

vi.mock('@aws-sdk/client-s3', () => {
  const cmd = (type: string) => vi.fn((input) => ({ ...input, _type: type }));
  return {
    S3Client: vi.fn(() => ({
      send: mockS3Send,
      destroy: vi.fn(),
      config: { region: async () => 'us-east-1' },
    })),
    HeadBucketCommand: cmd('HeadBucket'),
    CreateBucketCommand: cmd('CreateBucket'),
    GetBucketLocationCommand: cmd('GetBucketLocation'),
    GetBucketEncryptionCommand: cmd('GetBucketEncryption'),
    PutBucketEncryptionCommand: cmd('PutBucketEncryption'),
    PutPublicAccessBlockCommand: cmd('PutPublicAccessBlock'),
    PutBucketPolicyCommand: cmd('PutBucketPolicy'),
    GetBucketLifecycleConfigurationCommand: cmd('GetBucketLifecycleConfiguration'),
    PutBucketLifecycleConfigurationCommand: cmd('PutBucketLifecycleConfiguration'),
    GetBucketTaggingCommand: cmd('GetBucketTagging'),
    PutBucketTaggingCommand: cmd('PutBucketTagging'),
  };
});

vi.mock('@aws-sdk/client-ecr', () => {
  const cmd = (type: string) => vi.fn((input) => ({ ...input, _type: type }));
  return {
    ECRClient: vi.fn(() => ({ send: mockEcrSend, destroy: vi.fn() })),
    DescribeRepositoriesCommand: cmd('DescribeRepositories'),
    CreateRepositoryCommand: cmd('CreateRepository'),
    PutImageTagMutabilityCommand: cmd('PutImageTagMutability'),
    ListTagsForResourceCommand: cmd('ListTagsForResource'),
    TagResourceCommand: cmd('TagResource'),
  };
});

vi.mock('../../../src/utils/logger.js', () => {
  const log = { debug: vi.fn(), info: vi.fn(), warn: mockLoggerWarn, error: vi.fn() };
  return { getLogger: () => ({ ...log, child: () => log }) };
});

import { S3Client } from '@aws-sdk/client-s3';
import { ECRClient } from '@aws-sdk/client-ecr';
import {
  ensureAssetStorage,
  parseBootstrapMarker,
  refuseCdkBootstrapName,
} from '../../../src/assets/asset-storage.js';
import {
  isCdkBootstrapBucketName,
  isCdkBootstrapRepoName,
} from '../../../src/assets/asset-storage/ownership.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';

const ACCOUNT = '123456789012';
const REGION = 'us-east-1';
const CUSTOM_BUCKET = 'team-shared-bucket';
const CUSTOM_REPO = 'team/shared-repo';
const REPO_ARN = `arn:aws:ecr:${REGION}:${ACCOUNT}:repository/${CUSTOM_REPO}`;
const OWNED_TAG = { Key: 'cdkd:asset-storage', Value: 'true' };

function awsError(name: string, httpStatusCode?: number): Error {
  return Object.assign(new Error(name), {
    name,
    ...(httpStatusCode && { $metadata: { httpStatusCode } }),
  });
}

interface World {
  bucketExists: boolean;
  repoExists: boolean;
  bucketTags: { Key: string; Value: string }[] | Error;
  repoTags: { Key: string; Value: string }[] | Error;
  createRepoWithTags?: Error;
  putBucketTagging?: Error;
}

function script(world: World): void {
  mockS3Send.mockImplementation(async (c: { _type: string }) => {
    if (c._type === 'HeadBucket' && !world.bucketExists) throw awsError('NotFound', 404);
    if (c._type === 'GetBucketTagging') {
      if (world.bucketTags instanceof Error) throw world.bucketTags;
      if (world.bucketTags.length === 0) throw awsError('NoSuchTagSet', 404);
      return { TagSet: world.bucketTags };
    }
    if (c._type === 'PutBucketTagging' && world.putBucketTagging) throw world.putBucketTagging;
    return {};
  });
  mockEcrSend.mockImplementation(async (c: { _type: string; tags?: unknown }) => {
    if (c._type === 'DescribeRepositories') {
      if (!world.repoExists) throw awsError('RepositoryNotFoundException');
      return { repositories: [{ repositoryArn: REPO_ARN }] };
    }
    if (c._type === 'ListTagsForResource') {
      if (world.repoTags instanceof Error) throw world.repoTags;
      return { tags: world.repoTags };
    }
    if (c._type === 'CreateRepository') {
      if (c.tags !== undefined && world.createRepoWithTags) throw world.createRepoWithTags;
      return { repository: { repositoryArn: REPO_ARN } };
    }
    // The same missing ecr:TagResource denies the separate tag call too.
    if (c._type === 'TagResource' && world.createRepoWithTags) throw world.createRepoWithTags;
    return {};
  });
}

function run(
  opts: {
    assetBucketName?: string;
    containerRepoName?: string;
    adoptExisting?: boolean;
    markerBody?: string;
    stateBucketName?: string;
    noCloudFormation?: boolean;
  } = {}
) {
  const putRawObject = vi.fn().mockResolvedValue(undefined);
  const cloudFormation = () => ({ send: mockCfnSend, destroy: vi.fn() });
  const promise = ensureAssetStorage({
    s3Client: new S3Client({}) as S3Client,
    ecrClient: new ECRClient({}) as ECRClient,
    stateBackend: {
      putRawObject,
      getRawObject: vi.fn().mockResolvedValue(opts.markerBody ?? null),
    } as unknown as S3StateBackend,
    accountId: ACCOUNT,
    region: REGION,
    force: false,
    ...(opts.assetBucketName !== undefined && { assetBucketName: opts.assetBucketName }),
    ...(opts.containerRepoName !== undefined && { containerRepoName: opts.containerRepoName }),
    ...(opts.adoptExisting === true && { adoptExisting: true }),
    ...(opts.stateBucketName !== undefined && { stateBucketName: opts.stateBucketName }),
    ...(opts.noCloudFormation !== true && { cloudFormation: cloudFormation as never }),
  });
  const marker = () => {
    const [key, body] = putRawObject.mock.calls[0]! as [string, string];
    return parseBootstrapMarker(body, key);
  };
  return { promise, putRawObject, marker };
}

const writes = () => [
  ...mockS3Send.mock.calls.map((c) => c[0]._type as string).filter((t) => !/^(Head|Get)/.test(t)),
  ...mockEcrSend.mock.calls
    .map((c) => c[0]._type as string)
    .filter((t) => !/^(Describe|List)/.test(t)),
];

beforeEach(() => {
  vi.clearAllMocks();
  mockS3Send.mockReset();
  mockEcrSend.mockReset();
  mockCfnSend.mockReset();
});

describe('CDK bootstrap names are always refused', () => {
  it.each([
    'cdk-hnb659fds-assets-123456789012-us-east-1',
    'cdk-my-q-assets-123456789012-eu-west-1',
    'cdk-a-assets-x',
    'cdktoolkit-stagingbucket-1abcdef',
  ])('bucket %s', (name) => {
    expect(isCdkBootstrapBucketName(name)).toBe(true);
    expect(() => refuseCdkBootstrapName('bucket', name, '--asset-bucket')).toThrow(
      expect.objectContaining({ code: 'ASSET_STORAGE_CDK_BOOTSTRAP_NAME' })
    );
  });

  it.each([
    'cdk-hnb659fds-container-assets-123456789012-us-east-1',
    'cdk-my_q-container-assets-123456789012-us-east-1',
  ])('repository %s', (name) => {
    expect(isCdkBootstrapRepoName(name)).toBe(true);
  });

  it.each(['cdkd-assets-123456789012-us-east-1', 'my-cdk-assets', 'cdk-team-x', 'team-shared-bucket'])(
    'not %s',
    (name) => {
      expect(isCdkBootstrapBucketName(name)).toBe(false);
      expect(isCdkBootstrapRepoName(name)).toBe(false);
    }
  );

  it('refuses a CDK name from the flag before any AWS call, even with the adopt flag', async () => {
    const { promise, putRawObject } = run({
      assetBucketName: 'cdk-hnb659fds-assets-123456789012-us-east-1',
      adoptExisting: true,
    });
    await expect(promise).rejects.toMatchObject({ code: 'ASSET_STORAGE_CDK_BOOTSTRAP_NAME' });
    expect(mockS3Send).not.toHaveBeenCalled();
    expect(mockEcrSend).not.toHaveBeenCalled();
    expect(putRawObject).not.toHaveBeenCalled();
  });

  it('refuses an asset bucket that is the state bucket', async () => {
    const { promise } = run({ assetBucketName: 'my-state', stateBucketName: 'my-state' });
    await expect(promise).rejects.toMatchObject({ code: 'INVALID_OPTIONS' });
    expect(mockS3Send).not.toHaveBeenCalled();
  });
});

describe('a legacy marker naming CDK-shaped storage is decided by CloudFormation ownership', () => {
  const CDK_BUCKET = 'cdk-hnb659fds-assets-123456789012-us-east-1';
  const CDK_REPO = 'cdk-hnb659fds-container-assets-123456789012-us-east-1';
  const cdkMarker = JSON.stringify({
    assetBucket: CDK_BUCKET,
    containerRepo: CDK_REPO,
    assetSupportVersion: 1,
    createdAt: '',
  });
  const notManaged = (id: string) =>
    Object.assign(new Error(`Stack for ${id} does not exist`), { name: 'ValidationError' });

  it('refuses when CloudFormation owns the bucket, before touching the storage', async () => {
    mockCfnSend.mockImplementation(async (c: { input: { PhysicalResourceId: string } }) =>
      c.input.PhysicalResourceId === CDK_BUCKET
        ? { StackResources: [{ StackName: 'CDKToolkit' }] }
        : Promise.reject(notManaged(c.input.PhysicalResourceId))
    );
    script({ bucketExists: true, repoExists: true, bucketTags: [], repoTags: [] });
    const { promise, putRawObject } = run({ markerBody: cdkMarker, stateBucketName: 'cdkd-state-123456789012' });
    await expect(promise).rejects.toMatchObject({
      code: 'ASSET_STORAGE_NOT_OWNED',
      message: expect.stringMatching(/stack 'CDKToolkit'[\s\S]*Delete the marker with: aws s3api delete-object/),
    });
    expect(mockS3Send.mock.calls.map((c) => c[0]._type)).not.toContain('HeadBucket');
    expect(writes()).toEqual([]);
    expect(putRawObject).not.toHaveBeenCalled();
  });

  it('refuses a bucket carrying aws:cloudformation tags even when no stack lists it', async () => {
    mockCfnSend.mockImplementation(async (c: { input: { PhysicalResourceId: string } }) => {
      throw notManaged(c.input.PhysicalResourceId);
    });
    script({
      bucketExists: true,
      repoExists: true,
      bucketTags: [{ Key: 'aws:cloudformation:stack-name', Value: 'CDKToolkit' }],
      repoTags: [],
    });
    const { promise } = run({ markerBody: cdkMarker });
    await expect(promise).rejects.toMatchObject({ code: 'ASSET_STORAGE_NOT_OWNED' });
    expect(writes()).toEqual([]);
  });

  it('works exactly as before when CloudFormation owns neither (an earlier cdkd created them)', async () => {
    mockCfnSend.mockImplementation(async (c: { input: { PhysicalResourceId: string } }) => {
      throw notManaged(c.input.PhysicalResourceId);
    });
    script({ bucketExists: true, repoExists: true, bucketTags: [], repoTags: [] });
    const { promise, putRawObject, marker } = run({ markerBody: cdkMarker });
    await promise;
    expect(mockCfnSend.mock.calls.map((c) => c[0].input.PhysicalResourceId)).toEqual([CDK_BUCKET, CDK_REPO]);
    expect(putRawObject).toHaveBeenCalledTimes(1);
    expect(marker()).toMatchObject({ assetBucket: CDK_BUCKET, containerRepo: CDK_REPO });
    expect(marker().assetBucketTagged).toBeUndefined();
  });

  it('fails closed, naming the permission, when CloudFormation cannot be asked', async () => {
    mockCfnSend.mockRejectedValue(
      Object.assign(new Error('denied'), { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } })
    );
    script({ bucketExists: true, repoExists: true, bucketTags: [], repoTags: [] });
    const { promise } = run({ markerBody: cdkMarker });
    await expect(promise).rejects.toMatchObject({
      code: 'ASSET_STORAGE_OWNERSHIP_UNREAD',
      message: expect.stringMatching(/cloudformation:DescribeStackResources/),
    });
    expect(writes()).toEqual([]);
  });

  it('a listed resource without a stack name still counts as CloudFormation-owned', async () => {
    mockCfnSend.mockResolvedValue({ StackResources: [{}] });
    script({ bucketExists: true, repoExists: true, bucketTags: [], repoTags: [] });
    const { promise } = run({ markerBody: cdkMarker });
    await expect(promise).rejects.toMatchObject({ code: 'ASSET_STORAGE_NOT_OWNED' });
    expect(writes()).toEqual([]);
  });

  it('does not trust a ValidationError that is not "does not exist"', async () => {
    mockCfnSend.mockRejectedValue(
      Object.assign(new Error('1 validation error detected'), { name: 'ValidationError' })
    );
    script({ bucketExists: true, repoExists: true, bucketTags: [], repoTags: [] });
    const { promise, putRawObject } = run({ markerBody: cdkMarker });
    await expect(promise).rejects.toThrow(/validation error/);
    expect(writes()).toEqual([]);
    expect(putRawObject).not.toHaveBeenCalled();
  });

  it('fails closed when CloudFormation does not manage the bucket but its tags cannot be read', async () => {
    mockCfnSend.mockImplementation(async (c: { input: { PhysicalResourceId: string } }) => {
      throw notManaged(c.input.PhysicalResourceId);
    });
    script({
      bucketExists: true,
      repoExists: true,
      bucketTags: Object.assign(new Error('denied'), { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } }),
      repoTags: [],
    });
    const { promise, putRawObject } = run({ markerBody: cdkMarker });
    await expect(promise).rejects.toMatchObject({
      code: 'ASSET_STORAGE_OWNERSHIP_UNREAD',
      message: expect.stringMatching(/s3:GetBucketTagging/),
    });
    expect(writes()).toEqual([]);
    expect(putRawObject).not.toHaveBeenCalled();
  });

  it('fails closed when the caller gave no CloudFormation client', async () => {
    script({ bucketExists: true, repoExists: true, bucketTags: [], repoTags: [] });
    const { promise } = run({ markerBody: cdkMarker, noCloudFormation: true });
    await expect(promise).rejects.toMatchObject({ code: 'ASSET_STORAGE_OWNERSHIP_UNREAD' });
    expect(writes()).toEqual([]);
  });

  it('a new CDK-shaped name with no marker never asks CloudFormation', async () => {
    const { promise } = run({ containerRepoName: CDK_REPO });
    await expect(promise).rejects.toMatchObject({ code: 'ASSET_STORAGE_CDK_BOOTSTRAP_NAME' });
    expect(mockCfnSend).not.toHaveBeenCalled();
    expect(mockEcrSend).not.toHaveBeenCalled();
  });

  it('a marker naming no CDK-shaped storage never asks CloudFormation', async () => {
    script({ bucketExists: true, repoExists: true, bucketTags: [], repoTags: [] });
    const body = JSON.stringify({ assetBucket: CUSTOM_BUCKET, containerRepo: CUSTOM_REPO, assetSupportVersion: 1, createdAt: '' });
    await run({ markerBody: body }).promise;
    expect(mockCfnSend).not.toHaveBeenCalled();
  });

});

describe('creating storage tags it', () => {
  it('tags a created bucket and repository and records both in the marker', async () => {
    script({ bucketExists: false, repoExists: false, bucketTags: [], repoTags: [] });
    const { promise, marker } = run({ assetBucketName: CUSTOM_BUCKET, containerRepoName: CUSTOM_REPO });
    await promise;
    const put = mockS3Send.mock.calls.map((c) => c[0]).find((c) => c._type === 'PutBucketTagging');
    expect(put.Tagging.TagSet).toEqual([OWNED_TAG]);
    expect(put.ExpectedBucketOwner).toBe(ACCOUNT);
    const create = mockEcrSend.mock.calls.map((c) => c[0]).find((c) => c._type === 'CreateRepository');
    expect(create.tags).toEqual([OWNED_TAG]);
    expect(marker()).toMatchObject({ assetBucketTagged: true, containerRepoTagged: true });
  });

  it('a role without ecr:TagResource still creates the repository, and the marker claims no tag', async () => {
    script({
      bucketExists: false,
      repoExists: false,
      bucketTags: [],
      repoTags: [],
      createRepoWithTags: awsError('AccessDeniedException', 400),
    });
    const { promise, marker } = run();
    await promise;
    const creates = mockEcrSend.mock.calls.map((c) => c[0]).filter((c) => c._type === 'CreateRepository');
    expect(creates.map((c) => c.tags)).toEqual([[OWNED_TAG], undefined]);
    expect(marker().containerRepoTagged).toBeUndefined();
  });

  it('a failed bucket tag write warns, still bootstraps, and the marker claims no tag', async () => {
    script({
      bucketExists: false,
      repoExists: false,
      bucketTags: [],
      repoTags: [],
      putBucketTagging: awsError('AccessDenied', 403),
    });
    const { promise, marker } = run();
    await promise;
    expect(marker().assetBucketTagged).toBeUndefined();
    expect(mockLoggerWarn.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(
      /Could not tag the asset bucket/
    );
  });
});

describe('an existing bucket / repository nobody vouches for is refused', () => {
  it('refuses an untagged custom-named bucket before any write and writes no marker', async () => {
    script({ bucketExists: true, repoExists: false, bucketTags: [{ Key: 'team', Value: 'a' }], repoTags: [] });
    const { promise, putRawObject } = run({ assetBucketName: CUSTOM_BUCKET });
    await expect(promise).rejects.toMatchObject({
      code: 'ASSET_STORAGE_NOT_OWNED',
      message: expect.stringMatching(/--adopt-existing-asset-storage/),
    });
    expect(writes()).toEqual([]);
    expect(putRawObject).not.toHaveBeenCalled();
  });

  it('refuses an untagged custom-named repository before the bucket is created', async () => {
    script({ bucketExists: false, repoExists: true, bucketTags: [], repoTags: [] });
    const { promise } = run({ containerRepoName: CUSTOM_REPO });
    await expect(promise).rejects.toMatchObject({ code: 'ASSET_STORAGE_NOT_OWNED' });
    expect(writes()).toEqual([]);
  });

  it('fails closed when the tags cannot be read (AccessDenied)', async () => {
    script({ bucketExists: true, repoExists: false, bucketTags: awsError('AccessDenied', 403), repoTags: [] });
    const { promise } = run({ assetBucketName: CUSTOM_BUCKET });
    await expect(promise).rejects.toMatchObject({
      code: 'ASSET_STORAGE_NOT_OWNED',
      message: expect.stringMatching(/s3:GetBucketTagging/),
    });
    expect(writes()).toEqual([]);
  });

  it('a marker that claims the tag does not vouch for a bucket that lost it', async () => {
    const body = JSON.stringify({
      assetBucket: CUSTOM_BUCKET,
      containerRepo: CUSTOM_REPO,
      assetSupportVersion: 1,
      createdAt: '',
      assetBucketTagged: true,
    });
    script({ bucketExists: true, repoExists: true, bucketTags: [], repoTags: [OWNED_TAG] });
    const { promise, putRawObject } = run({ markerBody: body });
    await expect(promise).rejects.toMatchObject({
      code: 'ASSET_STORAGE_NOT_OWNED',
      message: expect.stringMatching(/no longer carries the cdkd:asset-storage=true tag/),
    });
    expect(writes()).toEqual([]);
    expect(putRawObject).not.toHaveBeenCalled();
  });

  it('rethrows a tag-read failure that is not AccessDenied, before any write', async () => {
    script({ bucketExists: true, repoExists: false, bucketTags: awsError('InternalError', 500), repoTags: [] });
    const { promise } = run({ assetBucketName: CUSTOM_BUCKET, adoptExisting: true });
    const error = await promise.catch((e: unknown) => e as Error);
    expect(error).toBeInstanceOf(Error);
    expect(String((error as Error).message)).toMatch(/InternalError/);
    expect((error as { code?: string }).code).not.toBe('ASSET_STORAGE_NOT_OWNED');
    expect(writes()).toEqual([]);
  });

  it('even with the flag, refuses a bucket CloudFormation tags as its own, with no extra call', async () => {
    script({
      bucketExists: true,
      repoExists: false,
      bucketTags: [
        { Key: 'aws:cloudformation:stack-name', Value: 'CDKToolkit' },
        { Key: 'aws:cloudformation:logical-id', Value: 'StagingBucket' },
      ],
      repoTags: [],
    });
    const { promise, putRawObject } = run({ assetBucketName: CUSTOM_BUCKET, adoptExisting: true });
    await expect(promise).rejects.toMatchObject({
      code: 'ASSET_STORAGE_NOT_OWNED',
      message: expect.stringMatching(/stack 'CDKToolkit'[\s\S]*even with --adopt-existing-asset-storage/),
    });
    expect(mockS3Send.mock.calls.filter((c) => c[0]._type === 'GetBucketTagging')).toHaveLength(1);
    expect(mockCfnSend).not.toHaveBeenCalled();
    expect(writes()).toEqual([]);
    expect(putRawObject).not.toHaveBeenCalled();
  });

  it('even with the flag, refuses a repository CloudFormation tags as its own', async () => {
    script({
      bucketExists: false,
      repoExists: true,
      bucketTags: [],
      repoTags: [{ Key: 'aws:cloudformation:stack-name', Value: 'SomeStack' }],
    });
    const { promise } = run({ containerRepoName: CUSTOM_REPO, adoptExisting: true });
    await expect(promise).rejects.toMatchObject({ code: 'ASSET_STORAGE_NOT_OWNED' });
    expect(writes()).toEqual([]);
  });

  it('with the flag, still adopts a bucket whose only tags are the user’s own', async () => {
    script({ bucketExists: true, repoExists: false, bucketTags: [{ Key: 'aws-team', Value: 'x' }], repoTags: [] });
    const { promise, marker } = run({ assetBucketName: CUSTOM_BUCKET, adoptExisting: true });
    await promise;
    expect(marker().assetBucketTagged).toBe(true);
  });

  it('even with the flag, refuses a bucket whose tags cannot be read (they may name a stack)', async () => {
    script({ bucketExists: true, repoExists: false, bucketTags: awsError('AccessDenied', 403), repoTags: [] });
    const { promise, putRawObject } = run({ assetBucketName: CUSTOM_BUCKET, adoptExisting: true });
    await expect(promise).rejects.toMatchObject({
      code: 'ASSET_STORAGE_NOT_OWNED',
      message: expect.stringMatching(/grant s3:GetBucketTagging and re-run/),
    });
    expect(writes()).toEqual([]);
    expect(putRawObject).not.toHaveBeenCalled();
  });

  it('even with the flag, refuses a repository whose tags cannot be read', async () => {
    script({
      bucketExists: false,
      repoExists: true,
      bucketTags: [],
      repoTags: awsError('AccessDeniedException', 400),
    });
    const { promise } = run({ containerRepoName: CUSTOM_REPO, adoptExisting: true });
    await expect(promise).rejects.toMatchObject({ code: 'ASSET_STORAGE_NOT_OWNED' });
    expect(writes()).toEqual([]);
  });

  it('refuses on the BucketAlreadyOwnedByYou race too', async () => {
    script({ bucketExists: false, repoExists: false, bucketTags: [], repoTags: [] });
    const base = mockS3Send.getMockImplementation()!;
    mockS3Send.mockImplementation(async (c: { _type: string }) => {
      if (c._type === 'CreateBucket') throw awsError('BucketAlreadyOwnedByYou', 409);
      return base(c);
    });
    const { promise, putRawObject } = run({ assetBucketName: CUSTOM_BUCKET });
    await expect(promise).rejects.toMatchObject({ code: 'ASSET_STORAGE_NOT_OWNED' });
    expect(writes()).toEqual(['CreateBucket']);
    expect(putRawObject).not.toHaveBeenCalled();
  });

  it('refuses on the RepositoryAlreadyExists race too', async () => {
    script({ bucketExists: false, repoExists: false, bucketTags: [], repoTags: [] });
    let describes = 0;
    mockEcrSend.mockImplementation(async (c: { _type: string }) => {
      if (c._type === 'DescribeRepositories') {
        if (describes++ === 0) throw awsError('RepositoryNotFoundException');
        return { repositories: [{ repositoryArn: REPO_ARN }] };
      }
      if (c._type === 'CreateRepository') throw awsError('RepositoryAlreadyExistsException');
      if (c._type === 'ListTagsForResource') return { tags: [] };
      return {};
    });
    const { promise, putRawObject } = run({ containerRepoName: CUSTOM_REPO });
    await expect(promise).rejects.toMatchObject({ code: 'ASSET_STORAGE_NOT_OWNED' });
    expect(mockEcrSend.mock.calls.map((c) => c[0]._type)).not.toContain('TagResource');
    expect(putRawObject).not.toHaveBeenCalled();
  });

  it('a bucket already at the 50-tag cap is adopted untagged, with a warning', async () => {
    const full = Array.from({ length: 50 }, (_, i) => ({ Key: `k${i}`, Value: 'v' }));
    script({ bucketExists: true, repoExists: true, bucketTags: full, repoTags: [] });
    const { promise, marker } = run({
      assetBucketName: CUSTOM_BUCKET,
      containerRepoName: CUSTOM_REPO,
      adoptExisting: true,
    });
    await promise;
    expect(writes()).not.toContain('PutBucketTagging');
    expect(marker().assetBucketTagged).toBeUndefined();
    expect(mockLoggerWarn.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(/already has 50 tags/);
  });

  it('takes an existing bucket that already carries the tag, without the flag', async () => {
    script({ bucketExists: true, repoExists: true, bucketTags: [OWNED_TAG], repoTags: [OWNED_TAG] });
    const { promise, marker } = run({ assetBucketName: CUSTOM_BUCKET, containerRepoName: CUSTOM_REPO });
    await promise;
    expect(writes().filter((t) => t.includes('Tag'))).toEqual([]);
    expect(marker()).toMatchObject({ assetBucketTagged: true, containerRepoTagged: true });
  });

  it('adopts with the flag, merging the ownership tag into the existing tags', async () => {
    const team = { Key: 'team', Value: 'a' };
    script({ bucketExists: true, repoExists: true, bucketTags: [team], repoTags: [] });
    const { promise, marker } = run({
      assetBucketName: CUSTOM_BUCKET,
      containerRepoName: CUSTOM_REPO,
      adoptExisting: true,
    });
    await promise;
    const put = mockS3Send.mock.calls.map((c) => c[0]).find((c) => c._type === 'PutBucketTagging');
    expect(put.Tagging.TagSet).toEqual([team, OWNED_TAG]);
    const tag = mockEcrSend.mock.calls.map((c) => c[0]).find((c) => c._type === 'TagResource');
    expect(tag).toMatchObject({ resourceArn: REPO_ARN, tags: [OWNED_TAG] });
    expect(marker()).toMatchObject({ assetBucketTagged: true, containerRepoTagged: true });
  });
});

describe('storage an earlier cdkd bootstrapped keeps working (grandfathered)', () => {
  const legacyMarker = JSON.stringify({
    assetBucket: CUSTOM_BUCKET,
    containerRepo: CUSTOM_REPO,
    assetSupportVersion: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
  });

  it('re-bootstrap tags it without reading tags to decide, and the marker still claims no tag', async () => {
    script({ bucketExists: true, repoExists: true, bucketTags: [], repoTags: [] });
    const { promise, marker } = run({ markerBody: legacyMarker });
    await promise;
    expect(mockEcrSend.mock.calls.map((c) => c[0]._type)).not.toContain('ListTagsForResource');
    expect(writes()).toEqual(expect.arrayContaining(['PutBucketTagging', 'TagResource']));
    const m = marker();
    expect(m.assetBucketTagged).toBeUndefined();
    expect(m.containerRepoTagged).toBeUndefined();
  });

  it('a role that cannot tag still re-bootstraps', async () => {
    script({
      bucketExists: true,
      repoExists: true,
      bucketTags: awsError('AccessDenied', 403),
      repoTags: awsError('AccessDeniedException', 400),
    });
    mockEcrSend.mockImplementation(async (c: { _type: string }) => {
      if (c._type === 'DescribeRepositories') return { repositories: [{ repositoryArn: REPO_ARN }] };
      if (c._type === 'TagResource') throw awsError('AccessDeniedException', 400);
      return {};
    });
    const { promise, putRawObject, marker } = run({ markerBody: legacyMarker });
    await promise;
    expect(putRawObject).toHaveBeenCalledTimes(1);
    expect(marker().assetBucketTagged).toBeUndefined();
    expect(marker().containerRepoTagged).toBeUndefined();
    const warned = mockLoggerWarn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toMatch(/Could not tag the asset bucket/);
    expect(warned).toMatch(/Could not tag the container-asset repository/);
  });

  it("the default names are cdkd's own: an existing default-named bucket is taken without the flag", async () => {
    script({ bucketExists: true, repoExists: true, bucketTags: [], repoTags: [] });
    const { promise, marker } = run();
    await promise;
    expect(mockEcrSend.mock.calls.map((c) => c[0]._type)).not.toContain('ListTagsForResource');
    expect(writes()).toEqual(expect.arrayContaining(['PutBucketTagging', 'TagResource']));
    expect(marker().assetBucketTagged).toBeUndefined();
    expect(marker().containerRepoTagged).toBeUndefined();
  });
});
