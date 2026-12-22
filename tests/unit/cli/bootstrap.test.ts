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
    // What the AWS SDK's own region chain resolves to (the profile's
    // `region =` line / AWS_DEFAULT_REGION) when `--region` is NOT passed.
    // Mutable so a test can model a non-commercial profile.
    sdkChain: { region: 'us-east-1' },
    /** Marker key -> body, for the issue-#2029 reconciliation probe. */
    existingMarkers: new Map<string, string>(),
    /** The command's own logger, shared so issue #2353's lines are assertable. */
    loggerWarn: vi.fn(),
    loggerInfo: vi.fn(),
    /** go-to-k/cdkd#7270: bootstrap's KMS calls (DescribeKey only). */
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

// The command resolves the state bucket's ACTUAL region before any
// state-bucket S3 call (the bucket may live in a different region than
// --region — see the cross-region test below). Default: `null` = "already in
// the right region, keep the original client".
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

// `region` is threaded through the client the way the real `AwsClients` does:
// present only when `--region` was passed, otherwise resolved by the SDK chain
// (modelled here by `sdkChainRegion`, which stands in for the profile's region).
// The bucket-policy partition is derived from `s3.config.region()`, so this
// distinction is load-bearing — see the issue #1794 regression test below.
// Issue #2029: `resolveEffectiveRegion` builds its OWN `STSClient` to ask the
// SDK chain what the profile resolves — it does not go through `AwsClients`. So
// `sdkChain` has to drive BOTH mocks, or a test that names no region reads the
// developer's real `~/.aws/config`: green on a us-east-1 machine, red on any
// other. That is the third suite in this change to need this, which is why it
// is spelled out rather than left as a one-line mock.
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

// The asset-storage creation leg is unit-tested in
// tests/unit/assets/asset-storage.test.ts — here we only assert the command
// wires it correctly (called / skipped / force flag / identity args). The
// name validators stay real so the pre-AWS rejection paths are exercised.
vi.mock('../../../src/assets/asset-storage.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/assets/asset-storage.js')>();
  return {
    ...actual,
    ensureAssetStorage: mockEnsureAssetStorage,
  };
});

// Let action errors propagate to parseAsync instead of process.exit-ing, so
// the flag-combination / validation refusal paths are assertable. Every
// other export stays real (CdkdError, normalizeAwsError are consumed by the
// code under test).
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
    // Load-bearing since issue #2029: the region reconciliation probes for an
    // existing bootstrap marker through this. Without it the call is
    // `undefined(...)`, which the reconciliation's catch arm reads as "no
    // marker" — so every test would pass through the ERROR path rather than
    // the real one, and the hold could never be exercised.
    getRawObject: vi.fn(async (key: string) => existingMarkers.get(key) ?? null),
    // The probe backend releases its client through the backend, not through
    // its own reference: the backend OWNS the client and may replace it.
    destroyClient: vi.fn(),
    listStacks: mockListStacks,
    getState: vi.fn(async () => null),
  })),
}));

// Keep the command classes real — the (partially real) asset-storage module
// imports them at load time.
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

/** Script the state-bucket HeadBucket probe: exists (200) or missing (404). */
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
    // S3's own SSE-S3 default covers a new bucket: no encryption write.
    expect(names).not.toContain(PutBucketEncryptionCommand.name);
    expect(names).toContain(PutBucketPolicyCommand.name);
    // Squatting hardening (PR 1015): every state-bucket call carries the
    // caller account as ExpectedBucketOwner (CreateBucket takes no such
    // parameter — creating is owner-safe by nature).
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
    // State bucket setup still ran.
    expect(s3CommandNames()).toContain(CreateBucketCommand.name);
  });

  it('opts an existing account into asset storage WITHOUT --force (upgrade path)', async () => {
    scriptStateBucket(true);

    await runBootstrap(['--region', 'us-east-1']);

    // State bucket reconfiguration skipped (no versioning/encryption/policy PUTs)...
    const names = s3CommandNames();
    expect(names).not.toContain(CreateBucketCommand.name);
    expect(names).not.toContain(PutBucketVersioningCommand.name);
    expect(names).not.toContain(PutBucketEncryptionCommand.name);
    expect(names).not.toContain(PutBucketPolicyCommand.name);
    // ...but the asset storage leg still runs — this is the documented way
    // for an existing user to opt a region in.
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
    // go-to-k/cdkd#8828: an existing bucket's default encryption is neither
    // read nor written over without --state-kms-key-id.
    expect(names).not.toContain(PutBucketEncryptionCommand.name);
    expect(names).not.toContain(GetBucketEncryptionCommand.name);
    expect(mockEnsureAssetStorage).toHaveBeenCalledWith(
      expect.objectContaining({ force: true })
    );
  });

  it('routes state-bucket calls through the bucket-region client when --region differs from the bucket region (upgrade path)', async () => {
    // Existing state bucket in us-east-1; user opts ap-northeast-1 into
    // asset storage. Without the bucket-region rebuild, HeadBucket against
    // the ap-northeast-1 client 301s and bootstrap dies before the asset
    // storage leg (seen live, 2026-07-16).
    const mockRebuiltSend = vi.fn().mockResolvedValue({});
    const mockRebuiltDestroy = vi.fn();
    mockRebuildClient.mockResolvedValue({
      send: mockRebuiltSend,
      destroy: mockRebuiltDestroy,
      // The rebuilt client reports the BUCKET's region, not `--region` — that
      // is the whole point of the rebuild, and it is what the bucket policy's
      // partition is derived from.
      config: { region: async () => 'us-east-1' },
    });

    await runBootstrap(['--region', 'ap-northeast-1', '--profile', 'dev']);

    expect(mockRebuildClient).toHaveBeenCalledWith(
      expect.anything(),
      `cdkd-state-${ACCOUNT}`,
      expect.objectContaining({ profile: 'dev' })
    );
    // Every STATE-bucket call went through the rebuilt (bucket-region)
    // client — the --region client made no state-bucket S3 call.
    expect(mockRebuiltSend.mock.calls.map((c) => (c[0] as object).constructor.name)).toContain(
      HeadBucketCommand.name
    );
    expect(mockS3Send).not.toHaveBeenCalled();
    // The asset-storage leg still runs against --region.
    expect(mockEnsureAssetStorage).toHaveBeenCalledWith(
      expect.objectContaining({ region: 'ap-northeast-1' })
    );
    // The command owns the rebuilt client and must destroy it on the way out.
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
  });

  it('bootstraps the PROFILE region when the user names none (issue #2029)', async () => {
    // The WRITE side of the marker pair. `cdkd gc` and `cdkd bootstrap
    // --destroy` READ the key this command writes, so all three resolve through
    // one function — a previous attempt moved only the readers and had to be
    // reverted. Pre-change this wrote `cdkd-bootstrap/us-east-1.json` no matter
    // what the profile said.
    scriptStateBucket(false);
    sdkChain.region = 'ap-northeast-1';

    await runBootstrap([]);

    expect(mockEnsureAssetStorage).toHaveBeenCalledWith(
      expect.objectContaining({ region: 'ap-northeast-1' })
    );
  });

  it('HOLDS an existing us-east-1 opt-in rather than creating a second one', async () => {
    // Without the hold, a user with a non-us-east-1 profile who bootstrapped
    // under the old default would get a SECOND marker and a second set of
    // storage on their next `cdkd bootstrap`, while the first set kept billing.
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
    // `--region X` means bootstrap X, never "guess what I meant".
    scriptStateBucket(true);
    sdkChain.region = 'ap-northeast-1';
    existingMarkers.set('cdkd-bootstrap/us-east-1.json', '{"assetSupportVersion":1}');

    await runBootstrap(['--region', 'eu-west-1']);

    expect(mockEnsureAssetStorage).toHaveBeenCalledWith(
      expect.objectContaining({ region: 'eu-west-1' })
    );
  });

  it('sends the RAW spelling to ensureAssetStorage and the FOLDED one everywhere else', async () => {
    // Issue #2065's one deliberate exception, and the place a first cut of it
    // over-applied. `ensureAssetStorage`'s existing-marker READ is paired with
    // its marker WRITE (`src/assets/asset-storage.ts`), so that ONE argument
    // keeps the user's exact spelling until issue #1820 aligns the write side.
    //
    // Every OTHER reader wants it canonical, and two fail loudly otherwise: the
    // `CreateBucket` guard compares `region !== 'us-east-1'`, so a raw
    // `US-EAST-1` would send a `LocationConstraint` for the one region S3
    // forbids it in (issue #1888's defect), and the ECR / S3 / state-backend
    // clients would sign for a region SigV4 rejects.
    scriptStateBucket(false);

    await runBootstrap(['--region', 'US-EAST-1']);

    expect(mockEnsureAssetStorage).toHaveBeenCalledWith(
      expect.objectContaining({ region: 'US-EAST-1' })
    );
    const createBucket = mockS3Send.mock.calls
      .map((c) => c[0] as { constructor: { name: string }; input: Record<string, unknown> })
      .find((c) => c.constructor.name === 'CreateBucketCommand');
    expect(createBucket, 'no CreateBucket issued - anchor drifted?').toBeDefined();
    // us-east-1 is the API default and passing it explicitly is an error, so
    // the CANONICAL comparison must win: no constraint at all.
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

  // Issue [#2322](https://github.com/go-to-k/cdkd/issues/2322).
  //
  // Both rows above assert the field is ABSENT, so between them they cannot
  // fail on a change that stops sending it -- and `src/cli/commands/
  // bootstrap.ts:274` casts with `as BucketLocationConstraint` just like the S3
  // provider. This is the POSITIVE polarity, and it deliberately uses a region
  // the enum omits: a future "soundness fix" filtering the region to enum
  // members would omit `CreateBucketConfiguration` here, and on a REGIONAL
  // endpoint that answers `IllegalLocationConstraintException` -- a failed
  // bootstrap, not a bucket quietly placed in us-east-1 (that default belongs
  // to the GLOBAL endpoint, which this path does not use). A MEMBER region
  // would stay green through exactly that change, which is why the region is
  // not spelled here: this row pinned `ca-west-1` until the SDK enum grew and
  // took it, leaving the row silently inert (issue #2862). `ENUM_ABSENT_REGION`
  // carries the choice, and the guard that fails when it stops being absent
  // lives in `tests/unit/provisioning/`
  // `s3-bucket-provider-location-constraint-case.test.ts` -- see that module's
  // doc comment for why it cannot live here.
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
    // The marker-carrying state backend must target the SAME custom bucket.
    expect(vi.mocked(S3StateBackend)).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ bucket: 'my-custom-state' }),
      expect.anything()
    );
  });

  // Issue #1794: the state-bucket policy hardcoded `arn:aws:s3:::` regardless
  // of partition. In `aws-cn` the bucket is `arn:aws-cn:s3:::…`, so the Deny
  // statement matched NO resource — PutBucketPolicy still succeeded and
  // bootstrap still printed its checkmark, over a bucket with no effective
  // deny at all.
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

  // The counter-case BOTH PR reviewers independently found: the first cut of
  // the #1794 fix derived the partition from the command's `region` variable,
  // which is `options.region || AWS_REGION || 'us-east-1'` — a HARDCODED
  // commercial fallback. `AwsClients` meanwhile omits `region` entirely when
  // `--region` is absent, letting the SDK chain read the profile's region. So a
  // GovCloud user with `region = us-gov-west-1` in ~/.aws/config, no
  // AWS_REGION and no --region reproduced #1794 exactly: an `arn:aws:` deny on
  // an `aws-us-gov` bucket, on the fix's own path. Deriving from the client
  // that writes the policy is what closes it.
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
      // The step AFTER the state-bucket configuration still ran.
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

  /** DescribeKey: the NoEcho MAC alias is absent; any other key answers `meta`. */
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

  /** S3: HeadBucket per `exists`, GetBucketEncryption answers `current`. */
  // A new bucket answers S3's own SSE-S3 default.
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
    // Even a bucket this run created is read first (a concurrent creator may
    // have set DSSE-KMS), and the read comes before the write.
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

    expect(s3CommandNames()).toEqual([
      HeadBucketCommand.name,
      GetBucketEncryptionCommand.name,
      PutBucketEncryptionCommand.name,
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
    // Under --force too: refused before versioning or the policy are touched.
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

    // The NoEcho report's client is on the bootstrap region; the state key's
    // must be on the bucket's, or a valid key there reads as NotFound.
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
