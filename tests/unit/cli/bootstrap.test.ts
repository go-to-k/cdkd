import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { ENUM_ABSENT_REGION } from '../_enum-absent-region.js';

const {
  mockS3Send,
  mockStsSend,
  mockEnsureAssetStorage,
  mockRebuildClient,
  sdkChain,
  existingMarkers,
  loggerWarn,
  loggerInfo,
  mockKmsSend,
  mockListStacks,
} = vi.hoisted(
  () => ({
    mockS3Send: vi.fn(),
    mockStsSend: vi.fn(),
    mockEnsureAssetStorage: vi.fn(),
    mockRebuildClient: vi.fn(),
    sdkChain: { region: 'us-east-1' },
    existingMarkers: new Map<string, string>(),
    loggerWarn: vi.fn(),
    loggerInfo: vi.fn(),
    mockKmsSend: vi.fn(),
    mockListStacks: vi.fn(),
  })
);

vi.mock('@aws-sdk/client-kms', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-kms')>();
  return {
    ...actual,
    KMSClient: vi.fn(() => ({ send: mockKmsSend, destroy: vi.fn() })),
  };
});

vi.mock('../../../src/utils/bucket-region-client.js', () => ({
  rebuildClientForBucketRegion: mockRebuildClient,
}));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: loggerInfo,
    warn: loggerWarn,
    error: vi.fn(),
    child: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  }),
}));

vi.mock('../../../src/utils/role-arn.js', () => ({
  applyRoleArnIfSet: vi.fn(async () => undefined),
}));

// `resolveEffectiveRegion` builds its own STSClient: without this mock, tests read the developer's
// real `~/.aws/config`.
vi.mock('@aws-sdk/client-sts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-sts')>();
  return {
    ...actual,
    STSClient: vi.fn((opts?: { region?: string }) => ({
      send: mockStsSend,
      config: { region: async () => opts?.region ?? sdkChain.region },
      destroy: vi.fn(),
    })),
  };
});

vi.mock('../../../src/utils/aws-clients.ts', () => ({
  AwsClients: vi.fn((opts?: { region?: string }) => ({
    get s3() {
      return {
        send: mockS3Send,
        destroy: vi.fn(),
        config: { region: async () => opts?.region ?? sdkChain.region },
      };
    },
    get sts() {
      return { send: mockStsSend, destroy: vi.fn() };
    },
    destroy: vi.fn(),
  })),
  setAwsClients: vi.fn(),
  getAwsClients: vi.fn(),
}));

vi.mock('../../../src/assets/asset-storage.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/assets/asset-storage.js')>();
  return {
    ...actual,
    ensureAssetStorage: mockEnsureAssetStorage,
  };
});

vi.mock('../../../src/utils/error-handler.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/utils/error-handler.js')>();
  return {
    ...actual,
    withErrorHandling: <Args extends unknown[]>(fn: (...args: Args) => Promise<void> | void) => fn,
  };
});

vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    putRawObject: vi.fn(),
    // Needed: if undefined, the marker probe's catch reads "no marker" and every test silently
    // takes the error path.
    getRawObject: vi.fn(async (key: string) => existingMarkers.get(key) ?? null),
    destroyClient: vi.fn(),
    listStacks: mockListStacks,
    getState: vi.fn(async () => null),
  })),
}));

vi.mock('@aws-sdk/client-ecr', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-ecr')>();
  return {
    ...actual,
    ECRClient: vi.fn(() => ({ send: vi.fn(), destroy: vi.fn() })),
  };
});

import {
  HeadBucketCommand,
  CreateBucketCommand,
  GetBucketEncryptionCommand,
  PutBucketVersioningCommand,
  PutBucketEncryptionCommand,
  PutBucketPolicyCommand,
  GetBucketLifecycleConfigurationCommand,
  PutBucketLifecycleConfigurationCommand,
} from '@aws-sdk/client-s3';
import { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import { CUSTOM_RESOURCE_RESPONSE_LIFECYCLE_RULE_ID } from '../../../src/state/state-bucket-lifecycle.js';
import { createBootstrapCommand } from '../../../src/cli/commands/bootstrap.js';
import { ASSET_SUPPORT_VERSION } from '../../../src/assets/asset-storage.js';
import { KMSClient, DescribeKeyCommand } from '@aws-sdk/client-kms';

const ACCOUNT = '123456789012';

async function runBootstrap(args: string[]): Promise<void> {
  const cmd = createBootstrapCommand();
  cmd.exitOverride();
  await cmd.parseAsync(args, { from: 'user' });
}

function s3CommandNames(): string[] {
  return mockS3Send.mock.calls.map((c) => (c[0] as object).constructor.name);
}

function scriptStateBucket(exists: boolean): void {
  mockS3Send.mockImplementation(async (command: object) => {
    if (command instanceof HeadBucketCommand && !exists) {
      throw Object.assign(new Error('NotFound'), { name: 'NotFound' });
    }
    return {};
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockStsSend.mockResolvedValue({ Account: ACCOUNT });
  mockKmsSend.mockRejectedValue(Object.assign(new Error('x'), { name: 'NotFoundException' }));
  mockListStacks.mockResolvedValue([]);
  mockRebuildClient.mockResolvedValue(null);
  sdkChain.region = 'us-east-1';
  existingMarkers.clear();
  mockEnsureAssetStorage.mockResolvedValue({
    assetBucket: `cdkd-assets-${ACCOUNT}-us-east-1`,
    containerRepo: `cdkd-container-assets-${ACCOUNT}-us-east-1`,
  });
});

describe('cdkd bootstrap', () => {
  it('creates + configures the state bucket and sets up asset storage on a fresh account', async () => {
    scriptStateBucket(false);

    await runBootstrap(['--region', 'us-east-1']);

    const names = s3CommandNames();
    expect(names).toContain(CreateBucketCommand.name);
    expect(names).toContain(PutBucketVersioningCommand.name);
    expect(names).not.toContain(PutBucketEncryptionCommand.name);
    expect(names).toContain(PutBucketPolicyCommand.name);
    for (const c of mockS3Send.mock.calls) {
      const cmd = c[0] as { constructor: { name: string }; input: Record<string, unknown> };
      if (cmd.constructor.name === CreateBucketCommand.name) {
        expect(cmd.input).not.toHaveProperty('ExpectedBucketOwner');
      } else {
        expect(cmd.input.ExpectedBucketOwner).toBe(ACCOUNT);
      }
    }

    expect(mockEnsureAssetStorage).toHaveBeenCalledTimes(1);
    expect(mockEnsureAssetStorage).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: ACCOUNT,
        region: 'us-east-1',
        force: false,
      })
    );
  });

  it('skips asset storage under --no-assets', async () => {
    scriptStateBucket(false);

    await runBootstrap(['--region', 'us-east-1', '--no-assets']);

    expect(mockEnsureAssetStorage).not.toHaveBeenCalled();
    expect(s3CommandNames()).toContain(CreateBucketCommand.name);
  });

  it('opts an existing account into asset storage WITHOUT --force (upgrade path)', async () => {
    scriptStateBucket(true);

    await runBootstrap(['--region', 'us-east-1']);

    const names = s3CommandNames();
    expect(names).not.toContain(CreateBucketCommand.name);
    expect(names).not.toContain(PutBucketVersioningCommand.name);
    expect(names).not.toContain(PutBucketEncryptionCommand.name);
    expect(names).not.toContain(PutBucketPolicyCommand.name);
    expect(mockEnsureAssetStorage).toHaveBeenCalledTimes(1);
  });

  it('keeps the pre-#1002 early return for an existing bucket under --no-assets', async () => {
    scriptStateBucket(true);

    await runBootstrap(['--region', 'us-east-1', '--no-assets']);

    expect(s3CommandNames()).toEqual([HeadBucketCommand.name]);
    expect(mockEnsureAssetStorage).not.toHaveBeenCalled();
  });

  it('reconfigures the existing state bucket and forces asset reconfig under --force', async () => {
    scriptStateBucket(true);

    await runBootstrap(['--region', 'us-east-1', '--force']);

    const names = s3CommandNames();
    expect(names).toContain(PutBucketVersioningCommand.name);
    expect(names).toContain(PutBucketPolicyCommand.name);
    expect(names).not.toContain(PutBucketEncryptionCommand.name);
    expect(names).not.toContain(GetBucketEncryptionCommand.name);
    expect(mockEnsureAssetStorage).toHaveBeenCalledWith(
      expect.objectContaining({ force: true })
    );
  });

  it('routes state-bucket calls through the bucket-region client when --region differs from the bucket region (upgrade path)', async () => {
    const mockRebuiltSend = vi.fn().mockResolvedValue({});
    const mockRebuiltDestroy = vi.fn();
    mockRebuildClient.mockResolvedValue({
      send: mockRebuiltSend,
      destroy: mockRebuiltDestroy,
      config: { region: async () => 'us-east-1' },
    });

    await runBootstrap(['--region', 'ap-northeast-1', '--profile', 'dev']);

    expect(mockRebuildClient).toHaveBeenCalledWith(
      expect.anything(),
      `cdkd-state-${ACCOUNT}`,
      expect.objectContaining({ profile: 'dev' })
    );
    expect(mockRebuiltSend.mock.calls.map((c) => (c[0] as object).constructor.name)).toContain(
      HeadBucketCommand.name
    );
    expect(mockS3Send).not.toHaveBeenCalled();
    expect(mockEnsureAssetStorage).toHaveBeenCalledWith(
      expect.objectContaining({ region: 'ap-northeast-1' })
    );
    expect(mockRebuiltDestroy).toHaveBeenCalled();
  });

  it('threads --asset-bucket / --container-repo into ensureAssetStorage (issue #1011)', async () => {
    scriptStateBucket(false);

    await runBootstrap([
      '--region',
      'us-east-1',
      '--asset-bucket',
      'my-org-cdkd-assets',
      '--container-repo',
      'my-org/cdkd-assets',
    ]);

    expect(mockEnsureAssetStorage).toHaveBeenCalledWith(
      expect.objectContaining({
        assetBucketName: 'my-org-cdkd-assets',
        containerRepoName: 'my-org/cdkd-assets',
      })
    );
  });

  it('passes NO custom-name fields to ensureAssetStorage when the flags are absent', async () => {
    scriptStateBucket(false);

    await runBootstrap(['--region', 'us-east-1']);

    const call = mockEnsureAssetStorage.mock.calls[0]![0] as Record<string, unknown>;
    expect(call).not.toHaveProperty('assetBucketName');
    expect(call).not.toHaveProperty('containerRepoName');
    expect(call).not.toHaveProperty('adoptExisting');
    expect(call['stateBucketName']).toBe('cdkd-state-123456789012');
  });

  it('threads --adopt-existing-asset-storage into ensureAssetStorage', async () => {
    scriptStateBucket(false);

    await runBootstrap(['--region', 'us-east-1', '--adopt-existing-asset-storage']);

    expect(mockEnsureAssetStorage).toHaveBeenCalledWith(
      expect.objectContaining({ adoptExisting: true })
    );
  });

  it('rejects --adopt-existing-asset-storage with --destroy or --no-assets before any AWS call', async () => {
    await expect(
      runBootstrap(['--region', 'us-east-1', '--destroy', '--adopt-existing-asset-storage'])
    ).rejects.toMatchObject({ code: 'INVALID_OPTIONS' });
    await expect(
      runBootstrap(['--region', 'us-east-1', '--no-assets', '--adopt-existing-asset-storage'])
    ).rejects.toMatchObject({ code: 'INVALID_OPTIONS' });
    expect(mockS3Send).not.toHaveBeenCalled();
    expect(mockStsSend).not.toHaveBeenCalled();
  });

  it('leaves a CDK-shaped --asset-bucket to ensureAssetStorage, which knows the marker', async () => {
    scriptStateBucket(false);

    await runBootstrap([
      '--region',
      'us-east-1',
      '--asset-bucket',
      'cdk-hnb659fds-assets-123456789012-us-east-1',
    ]);

    const call = mockEnsureAssetStorage.mock.calls[0]![0] as Record<string, unknown>;
    expect(call['assetBucketName']).toBe('cdk-hnb659fds-assets-123456789012-us-east-1');
    expect(typeof call['cloudFormation']).toBe('function');
  });

  it('bootstraps the PROFILE region when the user names none (issue #2029)', async () => {
    scriptStateBucket(false);
    sdkChain.region = 'ap-northeast-1';

    await runBootstrap([]);

    expect(mockEnsureAssetStorage).toHaveBeenCalledWith(
      expect.objectContaining({ region: 'ap-northeast-1' })
    );
  });

  it('HOLDS an existing us-east-1 opt-in rather than creating a second one', async () => {
    scriptStateBucket(true);
    sdkChain.region = 'ap-northeast-1';
    existingMarkers.set(
      'cdkd-bootstrap/us-east-1.json',
      JSON.stringify({
        assetBucket: 'cdkd-assets-123456789012-us-east-1',
        containerRepo: 'cdkd-container-assets-123456789012-us-east-1',
        assetSupportVersion: 1,
        createdAt: '2026-01-01T00:00:00.000Z',
      })
    );

    await runBootstrap([]);

    expect(mockEnsureAssetStorage).toHaveBeenCalledWith(
      expect.objectContaining({ region: 'us-east-1' })
    );
  });

  it('counter-case: a NAMED region is obeyed even when a legacy marker exists', async () => {
    scriptStateBucket(true);
    sdkChain.region = 'ap-northeast-1';
    existingMarkers.set('cdkd-bootstrap/us-east-1.json', '{"assetSupportVersion":1}');

    await runBootstrap(['--region', 'eu-west-1']);

    expect(mockEnsureAssetStorage).toHaveBeenCalledWith(
      expect.objectContaining({ region: 'eu-west-1' })
    );
  });

  it('sends the RAW spelling to ensureAssetStorage and the FOLDED one everywhere else', async () => {
    scriptStateBucket(false);

    await runBootstrap(['--region', 'US-EAST-1']);

    expect(mockEnsureAssetStorage).toHaveBeenCalledWith(
      expect.objectContaining({ region: 'US-EAST-1' })
    );
    const createBucket = mockS3Send.mock.calls
      .map((c) => c[0] as { constructor: { name: string }; input: Record<string, unknown> })
      .find((c) => c.constructor.name === 'CreateBucketCommand');
    expect(createBucket, 'no CreateBucket issued - anchor drifted?').toBeDefined();
    expect(createBucket!.input).not.toHaveProperty('CreateBucketConfiguration');
  });

  it('counter-case: an already-canonical region sends no constraint either', async () => {
    scriptStateBucket(false);
    await runBootstrap(['--region', 'us-east-1']);
    expect(mockEnsureAssetStorage).toHaveBeenCalledWith(
      expect.objectContaining({ region: 'us-east-1' })
    );
    const createBucket = mockS3Send.mock.calls
      .map((c) => c[0] as { constructor: { name: string }; input: Record<string, unknown> })
      .find((c) => c.constructor.name === 'CreateBucketCommand');
    expect(createBucket!.input).not.toHaveProperty('CreateBucketConfiguration');
  });

  it('sends the LocationConstraint for a region ABSENT from the SDK enum (issue #2322)', async () => {
    scriptStateBucket(false);

    await runBootstrap(['--region', ENUM_ABSENT_REGION]);

    const createBucket = mockS3Send.mock.calls
      .map((c) => c[0] as { constructor: { name: string }; input: Record<string, unknown> })
      .find((c) => c.constructor.name === 'CreateBucketCommand');
    expect(createBucket, 'no CreateBucket issued - anchor drifted?').toBeDefined();
    expect(createBucket!.input['CreateBucketConfiguration']).toEqual({
      LocationConstraint: ENUM_ABSENT_REGION,
    });
  });

  it('rejects --asset-bucket / --container-repo with --no-assets before any AWS call', async () => {
    await expect(
      runBootstrap(['--region', 'us-east-1', '--no-assets', '--asset-bucket', 'my-bucket'])
    ).rejects.toMatchObject({ code: 'INVALID_OPTIONS' });
    await expect(
      runBootstrap(['--region', 'us-east-1', '--no-assets', '--container-repo', 'my-repo'])
    ).rejects.toMatchObject({ code: 'INVALID_OPTIONS' });

    expect(mockS3Send).not.toHaveBeenCalled();
    expect(mockStsSend).not.toHaveBeenCalled();
    expect(mockEnsureAssetStorage).not.toHaveBeenCalled();
  });

  it('rejects --asset-bucket / --container-repo with --destroy (teardown reads names from the marker)', async () => {
    await expect(
      runBootstrap(['--region', 'us-east-1', '--destroy', '--asset-bucket', 'my-bucket'])
    ).rejects.toMatchObject({ code: 'INVALID_OPTIONS' });
    await expect(
      runBootstrap(['--region', 'us-east-1', '--destroy', '--container-repo', 'my-repo'])
    ).rejects.toMatchObject({ code: 'INVALID_OPTIONS' });

    expect(mockS3Send).not.toHaveBeenCalled();
    expect(mockStsSend).not.toHaveBeenCalled();
  });

  it('rejects an invalid --asset-bucket name before any AWS call', async () => {
    await expect(
      runBootstrap(['--region', 'us-east-1', '--asset-bucket', 'Bad_Bucket_Name'])
    ).rejects.toMatchObject({ code: 'INVALID_ASSET_STORAGE_NAME' });

    expect(mockS3Send).not.toHaveBeenCalled();
    expect(mockStsSend).not.toHaveBeenCalled();
    expect(mockEnsureAssetStorage).not.toHaveBeenCalled();
  });

  it('rejects an invalid --container-repo name before any AWS call', async () => {
    await expect(
      runBootstrap(['--region', 'us-east-1', '--container-repo', 'Bad//Repo'])
    ).rejects.toMatchObject({ code: 'INVALID_ASSET_STORAGE_NAME' });

    expect(mockS3Send).not.toHaveBeenCalled();
    expect(mockStsSend).not.toHaveBeenCalled();
    expect(mockEnsureAssetStorage).not.toHaveBeenCalled();
  });

  it('rejects an explicit empty value (--asset-bucket "") instead of treating it as flag-absent', async () => {
    await expect(
      runBootstrap(['--region', 'us-east-1', '--asset-bucket', ''])
    ).rejects.toMatchObject({ code: 'INVALID_ASSET_STORAGE_NAME' });

    expect(mockEnsureAssetStorage).not.toHaveBeenCalled();
  });

  it('honors --state-bucket for the marker-carrying bucket name', async () => {
    scriptStateBucket(false);

    await runBootstrap(['--region', 'us-east-1', '--state-bucket', 'my-custom-state']);

    const createCall = mockS3Send.mock.calls.find(
      (c) => (c[0] as object).constructor.name === CreateBucketCommand.name
    )![0] as { input: { Bucket: string } };
    expect(createCall.input.Bucket).toBe('my-custom-state');
    expect(mockEnsureAssetStorage).toHaveBeenCalledTimes(1);
    expect(vi.mocked(S3StateBackend)).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ bucket: 'my-custom-state' }),
      expect.anything()
    );
  });

  it('derives the state-bucket policy ARN partition from --region', async () => {
    scriptStateBucket(false);

    await runBootstrap(['--region', 'cn-north-1']);

    const policyCall = mockS3Send.mock.calls.find(
      (c) => (c[0] as object).constructor.name === PutBucketPolicyCommand.name
    )![0] as { input: { Policy: string } };
    const bucket = `cdkd-state-${ACCOUNT}`;

    expect(JSON.parse(policyCall.input.Policy).Statement[0].Resource).toEqual([
      `arn:aws-cn:s3:::${bucket}`,
      `arn:aws-cn:s3:::${bucket}/*`,
    ]);
    expect(policyCall.input.Policy).not.toContain('arn:aws:s3:::');
  });

  it('derives the partition from the profile region when --region is absent', async () => {
    sdkChain.region = 'us-gov-west-1';
    scriptStateBucket(false);

    await runBootstrap([]);

    const policyCall = mockS3Send.mock.calls.find(
      (c) => (c[0] as object).constructor.name === PutBucketPolicyCommand.name
    )![0] as { input: { Policy: string } };
    const bucket = `cdkd-state-${ACCOUNT}`;

    expect(JSON.parse(policyCall.input.Policy).Statement[0].Resource).toEqual([
      `arn:aws-us-gov:s3:::${bucket}`,
      `arn:aws-us-gov:s3:::${bucket}/*`,
    ]);
    expect(policyCall.input.Policy).not.toContain('arn:aws:s3:::');
  });

  it('keeps the commercial state-bucket policy ARNs unchanged', async () => {
    scriptStateBucket(false);

    await runBootstrap(['--region', 'us-east-1']);

    const policyCall = mockS3Send.mock.calls.find(
      (c) => (c[0] as object).constructor.name === PutBucketPolicyCommand.name
    )![0] as { input: { Policy: string } };
    const bucket = `cdkd-state-${ACCOUNT}`;

    expect(JSON.parse(policyCall.input.Policy).Statement[0].Resource).toEqual([
      `arn:aws:s3:::${bucket}`,
      `arn:aws:s3:::${bucket}/*`,
    ]);
  });

  describe('custom-resource response lifecycle rule (issue #2353)', () => {
    it('reads, then writes the merged lifecycle configuration on a fresh state bucket', async () => {
      scriptStateBucket(false);

      await runBootstrap(['--region', 'us-east-1']);

      const names = s3CommandNames();
      const get = names.indexOf(GetBucketLifecycleConfigurationCommand.name);
      const put = names.indexOf(PutBucketLifecycleConfigurationCommand.name);
      expect(get).toBeGreaterThan(-1);
      expect(put).toBeGreaterThan(get);
      const putCall = mockS3Send.mock.calls[put]![0] as PutBucketLifecycleConfigurationCommand;
      expect(putCall.input.Bucket).toBe(`cdkd-state-${ACCOUNT}`);
      expect(putCall.input.ExpectedBucketOwner).toBe(ACCOUNT);
      expect(putCall.input.LifecycleConfiguration?.Rules).toEqual([
        expect.objectContaining({
          ID: CUSTOM_RESOURCE_RESPONSE_LIFECYCLE_RULE_ID,
          Filter: { Prefix: 'custom-resource-responses/cdkd-1' },
          Expiration: { Days: 1 },
          NoncurrentVersionExpiration: { NoncurrentDays: 1 },
        }),
      ]);
    });

    it('leaves an existing bucket alone without --force (the first custom-resource deploy adds it)', async () => {
      scriptStateBucket(true);

      await runBootstrap(['--region', 'us-east-1']);

      expect(s3CommandNames()).not.toContain(GetBucketLifecycleConfigurationCommand.name);
      expect(s3CommandNames()).not.toContain(PutBucketLifecycleConfigurationCommand.name);
    });

    it('still completes, writing nothing, when the lifecycle permission is missing', async () => {
      mockS3Send.mockImplementation(async (command: object) => {
        if (command instanceof HeadBucketCommand) {
          throw Object.assign(new Error('NotFound'), { name: 'NotFound' });
        }
        if (command instanceof GetBucketLifecycleConfigurationCommand) {
          throw Object.assign(new Error('Access Denied'), { name: 'AccessDenied' });
        }
        return {};
      });

      await runBootstrap(['--region', 'us-east-1']);

      expect(s3CommandNames()).not.toContain(PutBucketLifecycleConfigurationCommand.name);
      expect(mockEnsureAssetStorage).toHaveBeenCalledTimes(1);
      const warnings = loggerWarn.mock.calls.map((c) => String(c[0]));
      const lifecycleWarning = warnings.find((w) => w.includes('expiration lifecycle rule'));
      expect(lifecycleWarning).toContain('left unchanged');
      expect(lifecycleWarning).toContain('s3:PutLifecycleConfiguration');
    });

    it('says "added" only when it wrote, and "already present" when the rule was there', async () => {
      scriptStateBucket(false);
      await runBootstrap(['--region', 'us-east-1']);
      expect(loggerInfo.mock.calls.map((c) => String(c[0]))).toContain(
        '✓ Set lifecycle rule (expire custom-resource-responses/ responses after 1 day)'
      );

      vi.clearAllMocks();
      mockStsSend.mockResolvedValue({ Account: ACCOUNT });
      mockRebuildClient.mockResolvedValue(null);
      mockEnsureAssetStorage.mockResolvedValue({ assetBucket: 'a', containerRepo: 'r' });
      mockS3Send.mockImplementation(async (command: object) => {
        if (command instanceof GetBucketLifecycleConfigurationCommand) {
          return { Rules: [{ ID: CUSTOM_RESOURCE_RESPONSE_LIFECYCLE_RULE_ID, Status: 'Enabled' }] };
        }
        return {};
      });
      await runBootstrap(['--region', 'us-east-1', '--force']);
      const infos = loggerInfo.mock.calls.map((c) => String(c[0]));
      expect(s3CommandNames()).not.toContain(PutBucketLifecycleConfigurationCommand.name);
      expect(infos.some((i) => i.includes('already present'))).toBe(true);
      expect(infos.some((i) => i.startsWith('✓ Set lifecycle rule'))).toBe(false);
    });

    it('sends the lifecycle calls through the bucket-region client under --force', async () => {
      const rebuiltSend = vi.fn().mockResolvedValue({});
      mockRebuildClient.mockResolvedValue({
        send: rebuiltSend,
        destroy: vi.fn(),
        config: { region: async () => 'us-east-1' },
      });

      await runBootstrap(['--region', 'ap-northeast-1', '--force']);

      const names = rebuiltSend.mock.calls.map((c) => (c[0] as object).constructor.name);
      expect(names).toContain(GetBucketLifecycleConfigurationCommand.name);
      expect(names).toContain(PutBucketLifecycleConfigurationCommand.name);
      expect(s3CommandNames()).not.toContain(GetBucketLifecycleConfigurationCommand.name);
    });
  });
});

describe('cdkd bootstrap: an existing state bucket it cannot prove it owns', () => {
  /** An existing custom-named bucket whose versions hold `keys`, untagged. */
  function existingBucket(keys: string[]): void {
    mockS3Send.mockImplementation(async (command: object) => {
      const name = command.constructor.name;
      if (name === 'GetBucketTaggingCommand') {
        throw Object.assign(new Error('x'), { name: 'NoSuchTagSet' });
      }
      if (name === 'ListObjectVersionsCommand') {
        return { Versions: keys.map((Key) => ({ Key, VersionId: 'v' })), IsTruncated: false };
      }
      return {};
    });
  }
  const writes = () =>
    s3CommandNames().filter((n) => /^(Put|Create|Delete)/.test(n));

  it('refuses --force on a bucket holding objects cdkd did not write, changing nothing', async () => {
    existingBucket(['cdkd/App/us-east-1/state.json', 'reports/q3.csv']);
    await expect(
      runBootstrap(['--region', 'us-east-1', '--no-assets', '--force', '--state-bucket', 'team-state'])
    ).rejects.toMatchObject({
      code: 'STATE_BUCKET_NOT_OWNED',
      message: expect.stringMatching(/reports\/q3\.csv[\s\S]*--adopt-existing-state-bucket/),
    });
    expect(writes()).toEqual([]);
  });

  it('--state-prefix proves a legacy-only prefix: --force refused (naming the flag) without it, applied with it', async () => {
    existingBucket(['team/App/state.json']);
    await expect(
      runBootstrap(['--region', 'us-east-1', '--no-assets', '--force', '--state-bucket', 'team-state'])
    ).rejects.toMatchObject({
      code: 'STATE_BUCKET_NOT_OWNED',
      message: expect.stringContaining('re-run with --state-prefix team'),
    });
    expect(writes()).toEqual([]);
    await runBootstrap([
      '--region',
      'us-east-1',
      '--no-assets',
      '--force',
      '--state-bucket',
      'team-state',
      '--state-prefix',
      'team',
    ]);
    expect(s3CommandNames()).toContain('PutBucketTaggingCommand');
  });

  it('adopts it with the flag, reconfigures it, then tags it', async () => {
    existingBucket(['reports/q3.csv']);
    await runBootstrap([
      '--region',
      'us-east-1',
      '--no-assets',
      '--force',
      '--state-bucket',
      'team-state',
      '--adopt-existing-state-bucket',
    ]);
    const names = writes();
    expect(names).toContain(PutBucketPolicyCommand.name);
    expect(names.at(-1)).toBe('PutBucketTaggingCommand');
    const tag = mockS3Send.mock.calls
      .map((c) => c[0] as { constructor: { name: string }; input: Record<string, unknown> })
      .find((c) => c.constructor.name === 'PutBucketTaggingCommand');
    expect(tag?.input['Tagging']).toEqual({ TagSet: [{ Key: 'cdkd:state-bucket', Value: 'true' }] });
  });

  it('a bucket an earlier cdkd set up (only its objects) is reconfigured with no flag', async () => {
    existingBucket(['cdkd/App/us-east-1/state.json', 'cdkd-bootstrap/us-east-1.json']);
    await runBootstrap(['--region', 'us-east-1', '--no-assets', '--force', '--state-bucket', 'team-state']);
    expect(writes()).toContain(PutBucketPolicyCommand.name);
  });

  it('a plain re-run changes nothing and reads nothing to decide, whatever the bucket holds', async () => {
    existingBucket(['reports/q3.csv']);
    await runBootstrap(['--region', 'us-east-1', '--no-assets', '--state-bucket', 'team-state']);
    expect(s3CommandNames()).not.toContain('ListObjectVersionsCommand');
    expect(writes()).toEqual([]);
  });

  it('tags the state bucket it creates', async () => {
    scriptStateBucket(false);
    await runBootstrap(['--region', 'us-east-1', '--no-assets', '--state-bucket', 'team-state']);
    const names = s3CommandNames();
    expect(names.indexOf('PutBucketTaggingCommand')).toBeGreaterThan(names.indexOf('CreateBucketCommand'));
  });

  it('rejects the flag with --destroy before any AWS call', async () => {
    await expect(
      runBootstrap(['--region', 'us-east-1', '--destroy', '--adopt-existing-state-bucket'])
    ).rejects.toMatchObject({ code: 'INVALID_OPTIONS' });
    expect(mockStsSend).not.toHaveBeenCalled();
  });

  it('accepts --include-foreign-objects only with --destroy --include-state-bucket', async () => {
    await expect(
      runBootstrap(['--region', 'us-east-1', '--destroy', '--include-foreign-objects'])
    ).rejects.toMatchObject({ code: 'INVALID_OPTIONS' });
    await expect(
      runBootstrap(['--region', 'us-east-1', '--include-foreign-objects'])
    ).rejects.toMatchObject({ code: 'INVALID_OPTIONS' });
    expect(mockStsSend).not.toHaveBeenCalled();
  });

  it('warns, pointing at --force, when the new bucket cannot be tagged, and still bootstraps', async () => {
    mockS3Send.mockImplementation(async (command: object) => {
      const name = command.constructor.name;
      if (name === 'HeadBucketCommand') throw Object.assign(new Error('NotFound'), { name: 'NotFound' });
      if (name === 'GetBucketTaggingCommand') {
        throw Object.assign(new Error('denied'), { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } });
      }
      return {};
    });
    await runBootstrap(['--region', 'us-east-1', '--no-assets', '--state-bucket', 'team-state']);
    expect(loggerWarn.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(
      /Could not tag the state bucket[\s\S]*cdkd bootstrap --force/
    );
    expect(s3CommandNames()).toContain(PutBucketPolicyCommand.name);
  });
});

describe('cdkd bootstrap: the NoEcho value MAC key (go-to-k/cdkd#7270)', () => {
  const kmsOps = () => mockKmsSend.mock.calls.map((c) => (c[0] as object).constructor.name);
  const KEY_ARN = `arn:aws:kms:us-east-1:${ACCOUNT}:key/11111111-2222-3333-4444-555555555555`;

  it('creates no key on a fresh account: DescribeKey only, and no state count', async () => {
    scriptStateBucket(false);
    await runBootstrap(['--region', 'us-east-1']);
    expect(kmsOps()).toEqual(['DescribeKeyCommand']);
    expect(mockListStacks).not.toHaveBeenCalled();
  });

  it('an existing key on an existing bucket: counts the bucket\'s stacks and offers the retire command', async () => {
    scriptStateBucket(true);
    mockKmsSend.mockResolvedValue({
      KeyMetadata: { KeySpec: 'HMAC_256', KeyUsage: 'GENERATE_VERIFY_MAC', KeyState: 'Enabled', Arn: KEY_ARN },
    });
    await runBootstrap(['--region', 'us-east-1', '--no-assets']);
    expect(kmsOps()).toEqual(['DescribeKeyCommand']);
    expect(mockListStacks).toHaveBeenCalledTimes(1);
    const lines = loggerInfo.mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.includes(`schedule-key-deletion --key-id ${KEY_ARN}`))).toBe(true);
  });
});

describe('cdkd bootstrap --state-kms-key-id (go-to-k/cdkd#8829) and kept KMS defaults (go-to-k/cdkd#8828)', () => {
  const STATE_KEY = `arn:aws:kms:us-east-1:${ACCOUNT}:key/aaaaaaaa-0000-0000-0000-000000000000`;

  function scriptKey(meta: Record<string, unknown> | Error): void {
    mockKmsSend.mockImplementation(async (command: DescribeKeyCommand) => {
      if (command.input.KeyId === 'alias/cdkd-noecho-mac') {
        throw Object.assign(new Error('x'), { name: 'NotFoundException' });
      }
      if (meta instanceof Error) throw meta;
      return { KeyMetadata: meta };
    });
  }

  const usableKey = {
    Arn: STATE_KEY,
    KeyManager: 'CUSTOMER',
    KeyState: 'Enabled',
    KeyUsage: 'ENCRYPT_DECRYPT',
    KeySpec: 'SYMMETRIC_DEFAULT',
  };

  function encryptionPuts() {
    return mockS3Send.mock.calls
      .map((c) => c[0])
      .filter((c): c is PutBucketEncryptionCommand => c instanceof PutBucketEncryptionCommand)
      .map((c) => c.input.ServerSideEncryptionConfiguration?.Rules?.[0]);
  }

  function scriptBucket(
    exists: boolean,
    current: unknown = {
      ServerSideEncryptionConfiguration: {
        Rules: [{ ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } }],
      },
    }
  ): void {
    mockS3Send.mockImplementation(async (command: object) => {
      if (command instanceof HeadBucketCommand && !exists) {
        throw Object.assign(new Error('NotFound'), { name: 'NotFound' });
      }
      if (command instanceof GetBucketEncryptionCommand) return current;
      return {};
    });
  }

  it('encrypts a new state bucket with the resolved key ARN, asking KMS in the bucket region', async () => {
    scriptBucket(false);
    scriptKey(usableKey);

    await runBootstrap(['--region', 'us-east-1', '--state-kms-key-id', 'alias/state']);

    const asked = mockKmsSend.mock.calls.map((c) => (c[0] as DescribeKeyCommand).input.KeyId);
    expect(asked).toContain('alias/state');
    expect(vi.mocked(KMSClient).mock.calls.every((c) => c[0]?.region === 'us-east-1')).toBe(true);
    expect(encryptionPuts()).toEqual([
      {
        ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'aws:kms', KMSMasterKeyID: STATE_KEY },
        BucketKeyEnabled: true,
      },
    ]);
    const names = s3CommandNames();
    expect(names.indexOf(GetBucketEncryptionCommand.name)).toBeGreaterThan(-1);
    expect(names.indexOf(GetBucketEncryptionCommand.name)).toBeLessThan(
      names.indexOf(PutBucketEncryptionCommand.name)
    );
  });

  const SSE_S3 = {
    ServerSideEncryptionConfiguration: {
      Rules: [{ ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' }, BucketKeyEnabled: false }],
    },
  };

  it('sends no encryption call on a plain first bootstrap', async () => {
    scriptBucket(false);
    await runBootstrap(['--region', 'us-east-1']);
    expect(s3CommandNames()).not.toContain(GetBucketEncryptionCommand.name);
    expect(encryptionPuts()).toEqual([]);
    const lines = loggerInfo.mock.calls.map((c) => String(c[0]));
    expect(lines).toContain('✓ Bucket encryption: SSE-S3 (the S3 default)');
  });

  it('applies only the encryption to an existing bucket without --force', async () => {
    scriptBucket(true, SSE_S3);
    scriptKey(usableKey);

    await runBootstrap(['--region', 'us-east-1', '--state-kms-key-id', STATE_KEY]);

    const names = s3CommandNames();
    expect(names).not.toContain(PutBucketVersioningCommand.name);
    expect(names).not.toContain(PutBucketPolicyCommand.name);
    expect(encryptionPuts()).toEqual([
      {
        ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'aws:kms', KMSMasterKeyID: STATE_KEY },
        BucketKeyEnabled: true,
      },
    ]);
    expect(mockEnsureAssetStorage).toHaveBeenCalledTimes(1);
  });

  it('applies it under --no-assets too, without the "use --force" warning', async () => {
    scriptBucket(true, SSE_S3);
    scriptKey(usableKey);

    await runBootstrap(['--region', 'us-east-1', '--no-assets', '--state-kms-key-id', STATE_KEY]);

    // The default name is cdkd's own: no ownership listing, then the tag once the key is applied.
    expect(s3CommandNames()).toEqual([
      HeadBucketCommand.name,
      GetBucketEncryptionCommand.name,
      PutBucketEncryptionCommand.name,
      'GetBucketTaggingCommand',
      'PutBucketTaggingCommand',
    ]);
    expect(loggerWarn).not.toHaveBeenCalled();
  });

  it('keeps DSSE-KMS on a DSSE bucket, changing only the key', async () => {
    scriptBucket(true, {
      ServerSideEncryptionConfiguration: {
        Rules: [{ ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'aws:kms:dsse', KMSMasterKeyID: 'old' } }],
      },
    });
    scriptKey(usableKey);

    await runBootstrap(['--region', 'us-east-1', '--no-assets', '--state-kms-key-id', STATE_KEY]);

    expect(encryptionPuts()).toEqual([
      { ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'aws:kms:dsse', KMSMasterKeyID: STATE_KEY } },
    ]);
  });

  it.each([
    ['off', false, false],
    ['absent (S3 omits it when off)', undefined, false],
    ['on', true, true],
  ])(
    'keeps the Bucket Key setting of an existing SSE-KMS bucket when it is %s',
    async (_label, current, written) => {
      scriptBucket(true, {
        ServerSideEncryptionConfiguration: {
          Rules: [
            {
              ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'aws:kms', KMSMasterKeyID: 'old' },
              ...(current !== undefined && { BucketKeyEnabled: current }),
            },
          ],
        },
      });
      scriptKey(usableKey);

      await runBootstrap(['--region', 'us-east-1', '--no-assets', '--state-kms-key-id', STATE_KEY]);

      expect(encryptionPuts()).toEqual([
        {
          ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'aws:kms', KMSMasterKeyID: STATE_KEY },
          BucketKeyEnabled: written,
        },
      ]);
    }
  );

  it('reads a bucket it just created before writing the key, keeping a concurrent DSSE-KMS', async () => {
    scriptBucket(false, {
      ServerSideEncryptionConfiguration: {
        Rules: [{ ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'aws:kms:dsse' } }],
      },
    });
    scriptKey(usableKey);

    await runBootstrap(['--region', 'us-east-1', '--no-assets', '--state-kms-key-id', STATE_KEY]);

    expect(encryptionPuts()).toEqual([
      { ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'aws:kms:dsse', KMSMasterKeyID: STATE_KEY } },
    ]);
  });

  it('on a bucket it just created, hardens it before refusing an unreadable default', async () => {
    mockS3Send.mockImplementation(async (command: object) => {
      if (command instanceof HeadBucketCommand) {
        throw Object.assign(new Error('NotFound'), { name: 'NotFound' });
      }
      if (command instanceof GetBucketEncryptionCommand) {
        throw Object.assign(new Error('denied'), { name: 'AccessDenied' });
      }
      return {};
    });
    scriptKey(usableKey);

    await expect(
      runBootstrap(['--region', 'us-east-1', '--no-assets', '--state-kms-key-id', STATE_KEY])
    ).rejects.toThrow(/s3:GetEncryptionConfiguration/);
    const names = s3CommandNames();
    expect(names).toContain(PutBucketVersioningCommand.name);
    expect(names).toContain(PutBucketPolicyCommand.name);
    expect(names).not.toContain(PutBucketEncryptionCommand.name);
  });

  it('refuses the key on a custom-named bucket holding objects cdkd did not write, changing nothing', async () => {
    mockS3Send.mockImplementation(async (command: object) => {
      const name = command.constructor.name;
      if (name === 'GetBucketTaggingCommand') throw Object.assign(new Error('x'), { name: 'NoSuchTagSet' });
      if (name === 'ListObjectVersionsCommand') {
        return { Versions: [{ Key: 'reports/q3.csv', VersionId: 'v' }], IsTruncated: false };
      }
      return {};
    });
    scriptKey(usableKey);

    await expect(
      runBootstrap([
        '--region',
        'us-east-1',
        '--no-assets',
        '--state-bucket',
        'team-state',
        '--state-kms-key-id',
        STATE_KEY,
      ])
    ).rejects.toMatchObject({
      code: 'STATE_BUCKET_NOT_OWNED',
      message: expect.stringMatching(/Refusing --state-kms-key-id/),
    });
    expect(encryptionPuts()).toEqual([]);
  });

  it('refuses the key on an existing bucket whose current default it cannot read', async () => {
    mockS3Send.mockImplementation(async (command: object) => {
      if (command instanceof GetBucketEncryptionCommand) {
        throw Object.assign(new Error('denied'), { name: 'AccessDenied' });
      }
      return {};
    });
    scriptKey(usableKey);

    await expect(
      runBootstrap(['--region', 'us-east-1', '--no-assets', '--state-kms-key-id', STATE_KEY])
    ).rejects.toThrow(/AccessDenied.*s3:GetEncryptionConfiguration/s);
    expect(encryptionPuts()).toEqual([]);
    mockS3Send.mockClear();
    await expect(
      runBootstrap(['--region', 'us-east-1', '--no-assets', '--force', '--state-kms-key-id', STATE_KEY])
    ).rejects.toThrow(/s3:GetEncryptionConfiguration/);
    expect(s3CommandNames()).toEqual([HeadBucketCommand.name, GetBucketEncryptionCommand.name]);
  });

  it('resolves the key in the state bucket\'s region when it differs from --region', async () => {
    const rebuiltSend = vi.fn(async (command: object) =>
      command instanceof GetBucketEncryptionCommand ? SSE_S3 : {}
    );
    mockRebuildClient.mockResolvedValue({
      send: rebuiltSend,
      destroy: vi.fn(),
      config: { region: async () => 'us-west-2' },
    });
    const westKey = STATE_KEY.replace('us-east-1', 'us-west-2');
    scriptKey({ ...usableKey, Arn: westKey });

    await runBootstrap(['--region', 'ap-northeast-1', '--state-kms-key-id', 'alias/state']);

    const regions = vi.mocked(KMSClient).mock.calls.map((c) => c[0]?.region);
    expect(regions).toEqual(['ap-northeast-1', 'us-west-2']);
    const put = rebuiltSend.mock.calls
      .map((c) => c[0])
      .find((c): c is PutBucketEncryptionCommand => c instanceof PutBucketEncryptionCommand);
    expect(put?.input.ServerSideEncryptionConfiguration?.Rules?.[0]?.ApplyServerSideEncryptionByDefault?.KMSMasterKeyID).toBe(westKey);
  });

  it.each([
    ['a key in another region', { ...usableKey, Arn: STATE_KEY.replace('us-east-1', 'us-west-2') }, /us-west-2/],
    ['a disabled key', { ...usableKey, KeyState: 'Disabled' }, /state is Disabled/],
    ['a key pending deletion', { ...usableKey, KeyState: 'PendingDeletion' }, /PendingDeletion/],
    ['an asymmetric key', { ...usableKey, KeySpec: 'RSA_2048' }, /RSA_2048/],
    ['a MAC key', { ...usableKey, KeyUsage: 'GENERATE_VERIFY_MAC', KeySpec: 'HMAC_256' }, /GENERATE_VERIFY_MAC/],
    ['an AWS managed key', { ...usableKey, KeyManager: 'AWS' }, /AWS-managed, not customer managed/],
    ['a missing key', Object.assign(new Error('x'), { name: 'NotFoundException' }), /was not found in us-east-1/],
    ['a denied DescribeKey', Object.assign(new Error('x'), { name: 'AccessDeniedException' }), /kms:DescribeKey was denied/],
  ])('refuses %s before any bucket write', async (_label, meta, message) => {
    scriptBucket(false);
    scriptKey(meta as Record<string, unknown> | Error);

    await expect(
      runBootstrap(['--region', 'us-east-1', '--state-kms-key-id', 'k'])
    ).rejects.toThrow(message);

    expect(s3CommandNames()).toEqual([HeadBucketCommand.name]);
    expect(mockEnsureAssetStorage).not.toHaveBeenCalled();
  });

  it('refuses a key ARN of another region by name, before asking KMS', async () => {
    scriptBucket(false);
    scriptKey(usableKey);

    await expect(
      runBootstrap(['--region', 'us-east-1', '--state-kms-key-id', STATE_KEY.replace('us-east-1', 'eu-west-1')])
    ).rejects.toThrow(/is in eu-west-1, not the state bucket's region us-east-1/);

    const asked = mockKmsSend.mock.calls.map((c) => (c[0] as DescribeKeyCommand).input.KeyId);
    expect(asked).not.toContain(STATE_KEY.replace('us-east-1', 'eu-west-1'));
    expect(s3CommandNames()).toEqual([HeadBucketCommand.name]);
  });

  it('refuses --state-kms-key-id with --destroy, and an empty value, before any AWS call', async () => {
    await expect(
      runBootstrap(['--region', 'us-east-1', '--destroy', '--state-kms-key-id', STATE_KEY])
    ).rejects.toThrow(/cannot be combined with --destroy/);
    await expect(runBootstrap(['--region', 'us-east-1', '--state-kms-key-id', ''])).rejects.toThrow(
      /needs a KMS key/
    );
    expect(mockS3Send).not.toHaveBeenCalled();
    expect(mockStsSend).not.toHaveBeenCalled();
  });

  it('--force without the flag leaves an existing KMS default alone, and says so', async () => {
    scriptBucket(true, {
      ServerSideEncryptionConfiguration: {
        Rules: [{ ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'aws:kms', KMSMasterKeyID: STATE_KEY } }],
      },
    });

    await runBootstrap(['--region', 'us-east-1', '--force']);

    expect(encryptionPuts()).toEqual([]);
    const lines = loggerInfo.mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.includes("Left the bucket's default encryption unchanged"))).toBe(true);
  });
});

describe('cdkd bootstrap --bootstrap-kms-key-id (go-to-k/cdkd#8831)', () => {
  const ASSET_KEY = `arn:aws:kms:ap-northeast-1:${ACCOUNT}:key/bbbbbbbb-0000-0000-0000-000000000000`;
  const usableKey = {
    Arn: ASSET_KEY,
    KeyManager: 'CUSTOMER',
    KeyState: 'Enabled',
    KeyUsage: 'ENCRYPT_DECRYPT',
    KeySpec: 'SYMMETRIC_DEFAULT',
  };

  function scriptKey(meta: Record<string, unknown> | Error): void {
    mockKmsSend.mockImplementation(async (command: DescribeKeyCommand) => {
      if (command.input.KeyId === 'alias/cdkd-noecho-mac') {
        throw Object.assign(new Error('x'), { name: 'NotFoundException' });
      }
      if (meta instanceof Error) throw meta;
      return { KeyMetadata: meta };
    });
  }

  it('resolves an alias in the bootstrap region and hands the key ARN to the asset storage', async () => {
    scriptStateBucket(true);
    scriptKey(usableKey);
    // The state bucket lives elsewhere: the asset key must still be asked in --region.
    mockRebuildClient.mockResolvedValue({
      send: mockS3Send,
      destroy: vi.fn(),
      config: { region: async () => 'us-east-1' },
    });

    await runBootstrap(['--region', 'ap-northeast-1', '--bootstrap-kms-key-id', 'alias/assets']);

    const asked = mockKmsSend.mock.calls.map((c) => (c[0] as DescribeKeyCommand).input.KeyId);
    expect(asked).toEqual(['alias/cdkd-noecho-mac', 'alias/assets']);
    expect(vi.mocked(KMSClient).mock.calls.map((c) => c[0]?.region)).toEqual([
      'ap-northeast-1',
      'ap-northeast-1',
    ]);
    expect(mockEnsureAssetStorage).toHaveBeenCalledWith(
      expect.objectContaining({
        kms: { keyArn: ASSET_KEY, stateBucketName: `cdkd-state-${ACCOUNT}` },
        force: false,
      })
    );
    // The state bucket's encryption is not part of this flag.
    expect(s3CommandNames()).not.toContain(PutBucketEncryptionCommand.name);
    const lines = loggerInfo.mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.includes('needs kms:Decrypt on the asset bucket key'))).toBe(true);
  });

  it('without the flag: no extra KMS call and no key handed on', async () => {
    scriptStateBucket(true);
    await runBootstrap(['--region', 'us-east-1']);
    expect(mockKmsSend).toHaveBeenCalledTimes(1);
    expect(mockEnsureAssetStorage.mock.calls[0]![0]).not.toHaveProperty('kms');
    const lines = loggerInfo.mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.includes('kms:Decrypt'))).toBe(false);
  });

  it.each([
    ['a key in another region', { ...usableKey, Arn: ASSET_KEY.replace('ap-northeast-1', 'us-west-2') }, /not the asset bucket's region ap-northeast-1/],
    ['a disabled key', { ...usableKey, KeyState: 'Disabled' }, /state is Disabled/],
    ['an asymmetric key', { ...usableKey, KeySpec: 'RSA_2048' }, /RSA_2048/],
    ['an AWS managed key', { ...usableKey, KeyManager: 'AWS' }, /AWS-managed, not customer managed/],
    ['a missing key', Object.assign(new Error('x'), { name: 'NotFoundException' }), /was not found in ap-northeast-1, the asset bucket's region/],
  ])('refuses %s before any bucket write', async (_label, meta, message) => {
    scriptStateBucket(false);
    scriptKey(meta as Record<string, unknown> | Error);

    await expect(
      runBootstrap(['--region', 'ap-northeast-1', '--bootstrap-kms-key-id', 'k'])
    ).rejects.toThrow(message);

    expect(s3CommandNames()).toEqual([HeadBucketCommand.name]);
    expect(mockEnsureAssetStorage).not.toHaveBeenCalled();
  });

  it('refuses a key ARN of another region by name, before asking KMS', async () => {
    scriptStateBucket(false);
    scriptKey(usableKey);
    const other = ASSET_KEY.replace('ap-northeast-1', 'eu-west-1');
    await expect(
      runBootstrap(['--region', 'ap-northeast-1', '--bootstrap-kms-key-id', other])
    ).rejects.toThrow(/is in eu-west-1, not the asset bucket's region ap-northeast-1/);
    const asked = mockKmsSend.mock.calls.map((c) => (c[0] as DescribeKeyCommand).input.KeyId);
    expect(asked).not.toContain(other);
  });

  describe('when the asset bucket is the state bucket', () => {
    const SAME = 'shared-cdkd-bucket';
    function encryptionPuts(): number {
      return mockS3Send.mock.calls.filter((c) => c[0] instanceof PutBucketEncryptionCommand).length;
    }
    function expectNothingWritten(): void {
      expect(encryptionPuts()).toBe(0);
      expect(s3CommandNames()).toEqual([HeadBucketCommand.name]);
      expect(mockEnsureAssetStorage).not.toHaveBeenCalled();
    }

    it('refuses --asset-bucket naming the state bucket', async () => {
      scriptStateBucket(true);
      scriptKey(usableKey);
      await expect(
        runBootstrap(['--region', 'us-east-1', '--state-bucket', SAME, '--asset-bucket', SAME, '--bootstrap-kms-key-id', 'alias/a'])
      ).rejects.toThrow(/asset bucket shared-cdkd-bucket is also the state bucket.*--state-kms-key-id/s);
      expectNothingWritten();
    });

    it('refuses with both flags before the state key is written', async () => {
      scriptStateBucket(true);
      scriptKey({ ...usableKey, Arn: ASSET_KEY.replace('ap-northeast-1', 'us-east-1') });
      await expect(
        runBootstrap([
          '--region', 'us-east-1', '--state-bucket', SAME, '--asset-bucket', SAME,
          '--state-kms-key-id', 'alias/s', '--bootstrap-kms-key-id', 'alias/a',
        ])
      ).rejects.toThrow(/is also the state bucket/);
      expectNothingWritten();
    });

    it("refuses when the region's marker names the state bucket", async () => {
      scriptStateBucket(true);
      scriptKey(usableKey);
      existingMarkers.set(
        'cdkd-bootstrap/us-east-1.json',
        JSON.stringify({
          assetBucket: SAME,
          containerRepo: 'some-repo',
          assetSupportVersion: ASSET_SUPPORT_VERSION,
          createdAt: '2026-12-01T00:00:00.000Z',
        })
      );
      await expect(
        runBootstrap(['--region', 'us-east-1', '--state-bucket', SAME, '--bootstrap-kms-key-id', 'alias/a'])
      ).rejects.toThrow(/is also the state bucket/);
      expect(encryptionPuts()).toBe(0);
      expect(mockEnsureAssetStorage).not.toHaveBeenCalled();
    });

    it('refuses a --state-bucket named like the default asset bucket', async () => {
      scriptStateBucket(false);
      scriptKey(usableKey);
      const defaultAsset = `cdkd-assets-${ACCOUNT}-us-east-1`;
      await expect(
        runBootstrap(['--region', 'us-east-1', '--state-bucket', defaultAsset, '--bootstrap-kms-key-id', 'alias/a'])
      ).rejects.toThrow(/is also the state bucket/);
      expectNothingWritten();
    });

    it('keeps the upgrade message for a marker of a newer cdkd', async () => {
      scriptStateBucket(true);
      scriptKey(usableKey);
      existingMarkers.set(
        'cdkd-bootstrap/us-east-1.json',
        JSON.stringify({
          assetBucket: 'other-asset-bucket',
          containerRepo: 'some-repo',
          assetSupportVersion: ASSET_SUPPORT_VERSION + 1,
          createdAt: '2026-12-01T00:00:00.000Z',
        })
      );
      await expect(
        runBootstrap(['--region', 'us-east-1', '--state-bucket', SAME, '--bootstrap-kms-key-id', 'alias/a'])
      ).rejects.toMatchObject({ code: 'UNSUPPORTED_BOOTSTRAP_MARKER_VERSION' });
      expect(encryptionPuts()).toBe(0);
    });

    it('accepts a marker naming another bucket', async () => {
      scriptStateBucket(true);
      scriptKey({ ...usableKey, Arn: ASSET_KEY.replace('ap-northeast-1', 'us-east-1') });
      existingMarkers.set(
        'cdkd-bootstrap/us-east-1.json',
        JSON.stringify({
          assetBucket: 'other-asset-bucket',
          containerRepo: 'some-repo',
          assetSupportVersion: ASSET_SUPPORT_VERSION,
          createdAt: '2026-12-01T00:00:00.000Z',
        })
      );
      await runBootstrap(['--region', 'us-east-1', '--state-bucket', SAME, '--bootstrap-kms-key-id', 'alias/a']);
      expect(mockEnsureAssetStorage).toHaveBeenCalledTimes(1);
    });
  });

  it("refuses the AWS CDK CLI's AWS_MANAGED_KEY sentinel by name", async () => {
    scriptStateBucket(false);
    await expect(
      runBootstrap(['--region', 'us-east-1', '--bootstrap-kms-key-id', 'AWS_MANAGED_KEY'])
    ).rejects.toThrow(/AWS_MANAGED_KEY .*customer managed key/s);
    expect(mockEnsureAssetStorage).not.toHaveBeenCalled();
  });

  it('refuses the flag with --destroy or --no-assets before any AWS call', async () => {
    await expect(
      runBootstrap(['--region', 'us-east-1', '--destroy', '--bootstrap-kms-key-id', ASSET_KEY])
    ).rejects.toThrow(/cannot be combined with --destroy/);
    await expect(
      runBootstrap(['--region', 'us-east-1', '--no-assets', '--bootstrap-kms-key-id', ASSET_KEY])
    ).rejects.toThrow(/cannot be combined with --no-assets/);
    expect(mockS3Send).not.toHaveBeenCalled();
    expect(mockStsSend).not.toHaveBeenCalled();
  });

  it('refuses an empty value before any AWS call', async () => {
    await expect(runBootstrap(['--region', 'us-east-1', '--bootstrap-kms-key-id', ''])).rejects.toThrow(
      /--bootstrap-kms-key-id needs a KMS key/
    );
    expect(mockStsSend).not.toHaveBeenCalled();
  });
});
