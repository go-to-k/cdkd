import { describe, it, expect, beforeEach, vi } from 'vite-plus/test';
import {
  parseRollbackJournal,
  ROLLBACK_JOURNAL_VERSION,
  TOMBSTONED_JOURNAL_VERSION,
  UnknownRollbackJournalVersionError,
} from '../../../src/types/rollback-journal.js';
import {
  S3Client,
  HeadBucketCommand,
  HeadObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  DeleteObjectCommand,
  ListObjectsV2Command,
  NoSuchKey,
} from '@aws-sdk/client-s3';
import { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import { stateBodyText } from '../../../src/state/state-body-text.js';
import { registerVerboseRunProbe } from '../../../src/utils/aws-failure-text.js';
import type { StateBackendConfig } from '../../../src/types/config.js';
import { STATE_SCHEMA_VERSION_WITHOUT_NOECHO_MACS, type StackState } from '../../../src/types/state.js';
import { StateError, formatError } from '../../../src/utils/error-handler.js';
import { clearBucketRegionCache } from '../../../src/utils/aws-region-resolver.js';

// The backend's standard-shaped client double passes
// resolveExpectedBucketOwner's structural guard, so STS must be mocked —
// otherwise every test issues a LIVE GetCallerIdentity (PR 1015 reviewer
// catch). With the mock, every state-bucket command is asserted to carry
// ExpectedBucketOwner (the positive pin for the squatting hardening).
vi.mock('@aws-sdk/client-sts', () => ({
  STSClient: vi.fn(() => ({
    send: vi.fn().mockResolvedValue({ Account: '999999999999' }),
    destroy: vi.fn(),
  })),
  GetCallerIdentityCommand: vi.fn((input) => ({ ...input })),
}));

vi.mock('@aws-sdk/client-s3', async () => {
  const actual = await vi.importActual<typeof import('@aws-sdk/client-s3')>('@aws-sdk/client-s3');
  return {
    ...actual,
    S3Client: vi.fn(() => ({
      send: vi.fn(),
      destroy: vi.fn(),
    })),
  };
});

// Mock the region resolver so tests don't issue real GetBucketLocation calls.
// Each test case overrides the implementation as needed.
vi.mock('../../../src/utils/aws-region-resolver.js', async () => {
  const actual = await vi.importActual<
    typeof import('../../../src/utils/aws-region-resolver.js')
  >('../../../src/utils/aws-region-resolver.js');
  return {
    ...actual,
    resolveBucketRegion: vi.fn(),
  };
});

// The child double is HOISTED and stable rather than a fresh `vi.fn()` per
// `child()` call, so a debug-only side effect is assertable at all. It has to
// be: `listRawObjects` DROPS a malformed `Contents` entry, and the returned
// list is a shorter array with no other signal — the debug line is the only
// place a caller can ever observe the drop.
const { childLoggerMock } = vi.hoisted(() => ({
  childLoggerMock: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    child: () => childLoggerMock,
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

/**
 * Build a fake S3Client whose `.config.region()` returns the given region.
 * Mirrors the shape S3StateBackend reads in `ensureClientForBucket`.
 */
function makeFakeClient(region: string): {
  send: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
  config: {
    region: () => Promise<string>;
    credentials: () => Promise<{ accessKeyId: string; secretAccessKey: string }>;
  };
} {
  return {
    send: vi.fn(),
    destroy: vi.fn(),
    config: {
      region: () => Promise.resolve(region),
      // Standard-shaped credentials so resolveExpectedBucketOwner resolves
      // via the MOCKED STS above — every command then carries
      // ExpectedBucketOwner: '999999999999' (the positive hardening pin).
      credentials: () =>
        Promise.resolve({ accessKeyId: 'AKIAFAKE', secretAccessKey: 'fake-secret' }),
    },
  };
}

describe('S3StateBackend.verifyBucketExists', () => {
  let s3Client: ReturnType<typeof makeFakeClient>;
  let backend: S3StateBackend;
  const config: StateBackendConfig = {
    bucket: 'my-state-bucket',
    prefix: 'stacks',
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    clearBucketRegionCache();
    // Default: bucket is already in the same region as the client, so
    // ensureClientForBucket() does not rebuild the client.
    const { resolveBucketRegion } = await import(
      '../../../src/utils/aws-region-resolver.js'
    );
    vi.mocked(resolveBucketRegion).mockResolvedValue('us-east-1');
    s3Client = makeFakeClient('us-east-1');
    backend = new S3StateBackend(s3Client as unknown as S3Client, config, {
      region: 'us-east-1',
    });
  });

  it('resolves when the bucket exists', async () => {
    s3Client.send.mockResolvedValueOnce({});

    await expect(backend.verifyBucketExists()).resolves.toBeUndefined();

    const call = s3Client.send.mock.calls[0][0];
    expect(call).toBeInstanceOf(HeadBucketCommand);
    // ExpectedBucketOwner is the squatting hardening (PR 1015): a foreign-
    // owned bucket 403s at S3 regardless of its policy.
    expect(call.input).toEqual({
      Bucket: 'my-state-bucket',
      ExpectedBucketOwner: '999999999999',
    });
  });

  it('throws a StateError with bootstrap hint when the bucket is missing (NotFound)', async () => {
    const err = Object.assign(new Error('Not Found'), { name: 'NotFound' });
    s3Client.send.mockRejectedValue(err);

    const caught = await backend.verifyBucketExists().catch((e: unknown) => e);
    expect(caught).toBeInstanceOf(StateError);
    expect((caught as Error).message).toMatch(/does not exist/);
    expect((caught as Error).message).toMatch(/cdkd bootstrap/);
  });

  it('names the real-AWS remedy without an override, and the emulator one with it (go-to-k/cdkd#6245)', async () => {
    const { resetAwsClientDefaults, setAwsEndpointOverrideSource } = await import(
      '../../../src/utils/aws-client-defaults.js'
    );
    const { buildProgram } = await import('../../../src/cli/program.js');
    const { setPasteableRunFlags, setPasteableVerbFlags } = await import(
      '../../../src/utils/pasteable-run-context.js'
    );
    const err = Object.assign(new Error('Not Found'), { name: 'NotFound' });
    s3Client.send.mockRejectedValue(err);
    const real = (await backend.verifyBucketExists().catch((e: unknown) => e)) as Error;
    expect(real.message).toBe(
      "State bucket 'my-state-bucket' does not exist. Run 'cdkd bootstrap' to create it, or " +
        'specify an existing bucket via --state-bucket, CDKD_STATE_BUCKET, or cdk.json context.cdkd.stateBucket.'
    );
    buildProgram();
    setAwsEndpointOverrideSource(() => ({ endpoint: 'https://127.0.0.1:9493' }) as never);
    setPasteableRunFlags({ awsEmulator: 'https://127.0.0.1:9493' });
    try {
      const emu = (await backend.verifyBucketExists().catch((e: unknown) => e)) as Error;
      expect(emu.message).toBe(
        "State bucket 'my-state-bucket' does not exist. AWS Emulator keeps nothing across restarts, " +
          'so a new or restarted emulator has no cdkd bootstrap yet. A cdkd deploy without --dry-run ' +
          'creates the state bucket on its own; or bootstrap the emulator now with:\n' +
          'cdkd bootstrap --aws-emulator=https://127.0.0.1:9493'
      );
    } finally {
      resetAwsClientDefaults();
      setPasteableRunFlags({});
      setPasteableVerbFlags(undefined);
    }
  }, 30_000);

  it('threads the underlying AWS error as `cause` on the missing-bucket arm', async () => {
    // go-to-k/cdkd#2075. Without the cause the retry classifiers
    // (`isTransientServerError` / `isThrottlingError` / `isMarkedNonRetryable`)
    // and `extractDeploymentEventError` see only the interpolated message, so
    // the AWS error code and request id never reach the persisted event. The
    // wrapper's own text is asserted above; what is asserted HERE is that the
    // original object survives, which nothing else in the suite checked.
    const err = Object.assign(new Error('Not Found'), {
      name: 'NotFound',
      $metadata: { httpStatusCode: 404, requestId: 'req-abc' },
    });
    s3Client.send.mockRejectedValue(err);

    const caught = (await backend.verifyBucketExists().catch((e: unknown) => e)) as Error;
    expect(
      caught.cause,
      'the missing-bucket StateError dropped the AWS error; the classifiers are back to ' +
        'matching on an interpolated message (go-to-k/cdkd#2075).'
    ).toBe(err);
    expect((caught.cause as { $metadata?: unknown }).$metadata).toEqual({
      httpStatusCode: 404,
      requestId: 'req-abc',
    });
  });

  it('throws a StateError with bootstrap hint when the bucket is missing (NoSuchBucket)', async () => {
    const err = Object.assign(new Error('The specified bucket does not exist'), {
      name: 'NoSuchBucket',
    });
    s3Client.send.mockRejectedValue(err);

    const caught = await backend.verifyBucketExists().catch((e: unknown) => e);
    expect(caught).toBeInstanceOf(StateError);
    expect((caught as Error).message).toMatch(/cdkd bootstrap/);
  });

  it('wraps other errors as StateError without the bootstrap hint', async () => {
    const err = Object.assign(new Error('Access Denied'), { name: 'AccessDenied' });
    s3Client.send.mockRejectedValue(err);

    const caught = await backend.verifyBucketExists().catch((e: unknown) => e);
    expect(caught).toBeInstanceOf(StateError);
    expect((caught as Error).message).toMatch(/Failed to verify state bucket/);
    expect((caught as Error).message).not.toMatch(/cdkd bootstrap/);
  });

  it('routes the AWS SDK v3 UnknownError through normalizeAwsError (404 → bucket does not exist)', async () => {
    const unknown = Object.assign(new Error('UnknownError'), {
      name: 'Unknown',
      $metadata: { httpStatusCode: 404 },
    });
    s3Client.send.mockRejectedValue(unknown);

    const caught = await backend.verifyBucketExists().catch((e: unknown) => e);
    expect(caught).toBeInstanceOf(StateError);
    // The verifyBucketExists wrapper takes the normalized message and
    // re-wraps it; the inner-message text is what we care about here.
    expect((caught as Error).message).toMatch(/Bucket 'my-state-bucket' does not exist/);
    expect((caught as Error).message).not.toMatch(/UnknownError/);
  });

  // Issue #1283: the deploy preflight's HeadBucket duplicates the one the
  // default-state-bucket name resolution just issued. `existenceAlreadyProbed`
  // drops the duplicate — but ONLY the HEAD, never the region resolution, and
  // never for a bucket the resolution did not probe.
  describe('existenceAlreadyProbed (issue #1283)', () => {
    it('skips the HeadBucket when the caller already probed the bucket', async () => {
      await expect(
        backend.verifyBucketExists({ existenceAlreadyProbed: true })
      ).resolves.toBeUndefined();

      expect(s3Client.send).not.toHaveBeenCalled();
    });

    it('still resolves the bucket region + rebuilds the client when skipping the HeadBucket', async () => {
      const { resolveBucketRegion } = await import('../../../src/utils/aws-region-resolver.js');
      // Bucket lives in us-west-2; the client was built for us-east-1. Every
      // later state operation depends on this rebuild, so it must happen even
      // though the HEAD is skipped.
      vi.mocked(resolveBucketRegion).mockResolvedValue('us-west-2');
      const initialClient = makeFakeClient('us-east-1');
      const crossRegionBackend = new S3StateBackend(
        initialClient as unknown as S3Client,
        { bucket: 'cross-region-bucket', prefix: 'stacks' },
        { region: 'us-east-1' }
      );

      await crossRegionBackend.verifyBucketExists({ existenceAlreadyProbed: true });

      expect(vi.mocked(resolveBucketRegion)).toHaveBeenCalled();
      expect(initialClient.destroy).toHaveBeenCalled();
      expect(vi.mocked(S3Client)).toHaveBeenCalledWith(
        expect.objectContaining({ region: 'us-west-2' })
      );
      // …and no HeadBucket was issued on either client.
      expect(initialClient.send).not.toHaveBeenCalled();
    });

    it('keeps the HeadBucket when the flag is false or absent', async () => {
      s3Client.send.mockResolvedValue({});

      await backend.verifyBucketExists({ existenceAlreadyProbed: false });
      await backend.verifyBucketExists();

      expect(s3Client.send).toHaveBeenCalledTimes(2);
      expect(s3Client.send.mock.calls[0][0]).toBeInstanceOf(HeadBucketCommand);
    });
  });
});

/**
 * The exact composition `cdkd deploy`'s state preflight performs (issue
 * #1283): the resolved bucket's {@link StateBucketSource} decides whether the
 * duplicate HeadBucket is dropped. Exercised with BOTH real units — the real
 * `stateBucketExistenceConfirmed` mapping and a real `S3StateBackend` — so a
 * regression in either half fails here.
 */
describe('deploy preflight composition: source -> verifyBucketExists (issue #1283)', () => {
  const config: StateBackendConfig = { bucket: 'my-state-bucket', prefix: 'stacks' };

  beforeEach(async () => {
    vi.clearAllMocks();
    clearBucketRegionCache();
    const { resolveBucketRegion } = await import('../../../src/utils/aws-region-resolver.js');
    vi.mocked(resolveBucketRegion).mockResolvedValue('us-east-1');
  });

  it.each([
    { source: 'cli-flag' as const, probe: undefined },
    { source: 'env' as const, probe: undefined },
    { source: 'cdk.json' as const, probe: undefined },
    // A default-name bucket the resolution could NOT head (403: IAM gap, or a
    // foreign-owned squatted name) keeps the fail-fast too — "exists" is not
    // "usable".
    { source: 'default' as const, probe: 'access-denied' as const },
    { source: 'default-legacy' as const, probe: 'access-denied' as const },
  ])(
    'a bucket this resolution never cleanly verified ($source/$probe) still fails fast',
    async ({ source, probe }) => {
      const { stateBucketExistenceConfirmed } = await import(
        '../../../src/cli/config-loader.js'
      );
      const client = makeFakeClient('us-east-1');
      client.send.mockRejectedValue(Object.assign(new Error('Not Found'), { name: 'NotFound' }));
      const backend = new S3StateBackend(client as unknown as S3Client, config, {
        region: 'us-east-1',
      });

      const caught = await backend
        .verifyBucketExists({
          existenceAlreadyProbed: stateBucketExistenceConfirmed({
            bucket: config.bucket,
            source,
            ...(probe && { probe }),
          }),
        })
        .catch((e: unknown) => e);

      expect(caught).toBeInstanceOf(StateError);
      expect((caught as Error).message).toMatch(/does not exist/);
      // The HEAD really was issued — the fail-fast is not incidental.
      expect(client.send).toHaveBeenCalledTimes(1);
    }
  );

  it.each(['default', 'default-legacy'] as const)(
    'a cleanly-probed default-resolved (%s) bucket skips the duplicate HeadBucket',
    async (source) => {
      const { stateBucketExistenceConfirmed } = await import(
        '../../../src/cli/config-loader.js'
      );
      const client = makeFakeClient('us-east-1');
      // Would reject if called — proving the HEAD is never issued.
      client.send.mockRejectedValue(new Error('HeadBucket should not have been issued'));
      const backend = new S3StateBackend(client as unknown as S3Client, config, {
        region: 'us-east-1',
      });

      await expect(
        backend.verifyBucketExists({
          existenceAlreadyProbed: stateBucketExistenceConfirmed({
            bucket: config.bucket,
            source,
            probe: 'ok',
          }),
        })
      ).resolves.toBeUndefined();
      expect(client.send).not.toHaveBeenCalled();
    }
  );
});

describe('S3StateBackend.rewriteRawObjectIfUnchanged (go-to-k/cdkd#7270)', () => {
  let s3Client: ReturnType<typeof makeFakeClient>;
  let backend: S3StateBackend;

  beforeEach(async () => {
    vi.clearAllMocks();
    clearBucketRegionCache();
    const { resolveBucketRegion } = await import('../../../src/utils/aws-region-resolver.js');
    vi.mocked(resolveBucketRegion).mockResolvedValue('us-east-1');
    s3Client = makeFakeClient('us-east-1');
    backend = new S3StateBackend(s3Client as unknown as S3Client, { bucket: 'b', prefix: 'cdkd' }, {
      region: 'us-east-1',
    });
  });

  const got = (body: string) => ({ Body: { transformToString: async () => body }, ETag: '"e1"' });

  it('puts the rewritten body If-Match the version it read', async () => {
    s3Client.send.mockResolvedValueOnce(got('{"a":1}')).mockResolvedValueOnce({});
    expect(await backend.rewriteRawObjectIfUnchanged('k', (body) => `${body}!`)).toBe('written');
    const put = s3Client.send.mock.calls[1]![0];
    expect(put).toBeInstanceOf(PutObjectCommand);
    expect(put.input).toMatchObject({ Bucket: 'b', Key: 'k', Body: '{"a":1}!', IfMatch: '"e1"' });
  });

  it('a refused rewrite, a missing object or a version written in between puts nothing', async () => {
    s3Client.send.mockResolvedValueOnce(got('{}'));
    expect(await backend.rewriteRawObjectIfUnchanged('k', () => undefined)).toBe('unchanged');
    expect(s3Client.send).toHaveBeenCalledTimes(1);
    s3Client.send.mockRejectedValueOnce(new NoSuchKey({ message: 'x', $metadata: {} }));
    expect(await backend.rewriteRawObjectIfUnchanged('k', () => 'x')).toBe('unchanged');
    s3Client.send
      .mockResolvedValueOnce(got('{}'))
      .mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'PreconditionFailed', $metadata: { httpStatusCode: 412 } }));
    expect(await backend.rewriteRawObjectIfUnchanged('k', () => 'x')).toBe('unchanged');
    expect(s3Client.send.mock.calls[0]![0]).toBeInstanceOf(GetObjectCommand);
  });

  it('a NotFound read is unchanged; any other failure propagates', async () => {
    s3Client.send.mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'NotFound' }));
    expect(await backend.rewriteRawObjectIfUnchanged('k', () => 'x')).toBe('unchanged');
    s3Client.send.mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'AccessDenied' }));
    await expect(backend.rewriteRawObjectIfUnchanged('k', () => 'x')).rejects.toMatchObject({ name: 'AccessDenied' });
    s3Client.send
      .mockResolvedValueOnce(got('{}'))
      .mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'SlowDown' }));
    await expect(backend.rewriteRawObjectIfUnchanged('k', () => 'x')).rejects.toMatchObject({ name: 'SlowDown' });
  });
});

describe('S3StateBackend.getState retainBodyText (go-to-k/cdkd#7687)', () => {
  let s3Client: ReturnType<typeof makeFakeClient>;
  let backend: S3StateBackend;

  beforeEach(async () => {
    vi.clearAllMocks();
    clearBucketRegionCache();
    const { resolveBucketRegion } = await import('../../../src/utils/aws-region-resolver.js');
    vi.mocked(resolveBucketRegion).mockResolvedValue('us-east-1');
    s3Client = makeFakeClient('us-east-1');
    backend = new S3StateBackend(s3Client as unknown as S3Client, { bucket: 'b', prefix: 'cdkd' }, {
      region: 'us-east-1',
    });
  });

  const record = (extra: Record<string, unknown> = {}) => ({
    version: 18,
    stackName: 's',
    region: 'us-east-1',
    resources: { Q: { physicalId: 'q', resourceType: 'AWS::SQS::Queue', properties: { N: 'é\n"x"' } } },
    outputs: {},
    lastModified: 1,
    ...extra,
  });
  const got = (body: string) => ({ Body: { transformToString: async () => body }, ETag: '"e1"' });

  it('returns the body it parsed, which a record cdkd wrote reproduces byte for byte', async () => {
    const body = stateBodyText(record());
    s3Client.send.mockResolvedValueOnce(got(body));
    const loaded = await backend.getState('s', 'us-east-1', { retainBodyText: true });
    expect(loaded?.bodyText).toBe(body);
    expect(stateBodyText(loaded!.state)).toBe(body);
  });

  it('returns no body unless asked, and none when the record is not the parse itself', async () => {
    s3Client.send.mockResolvedValueOnce(got(stateBodyText(record())));
    expect(await backend.getState('s', 'us-east-1')).not.toHaveProperty('bodyText');
    // A region-less body: `adoptKeyRegion` returns a copy carrying the key's region.
    const { region: _region, ...regionless } = record();
    s3Client.send.mockResolvedValueOnce(got(stateBodyText(regionless)));
    const copy = await backend.getState('s', 'us-east-1', { retainBodyText: true });
    expect(copy?.state.region).toBe('us-east-1');
    expect(copy).not.toHaveProperty('bodyText');
  });
});

describe('S3StateBackend.ensureClientForBucket — region rebuild', () => {
  const config: StateBackendConfig = {
    bucket: 'cross-region-bucket',
    prefix: 'stacks',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    clearBucketRegionCache();
  });

  it('rebuilds the S3 client when the resolved bucket region differs', async () => {
    const { resolveBucketRegion } = await import(
      '../../../src/utils/aws-region-resolver.js'
    );
    // Bucket lives in us-west-2, client was created for us-east-1.
    vi.mocked(resolveBucketRegion).mockResolvedValue('us-west-2');

    const initialClient = makeFakeClient('us-east-1');
    initialClient.send.mockResolvedValue({}); // HeadBucket returns ok

    const backend = new S3StateBackend(initialClient as unknown as S3Client, config, {
      region: 'us-east-1',
    });

    await backend.verifyBucketExists();

    // The original us-east-1 client should have been destroyed in favor of
    // a us-west-2 client.
    expect(initialClient.destroy).toHaveBeenCalled();
    // S3Client constructor invoked once to build the replacement.
    expect(vi.mocked(S3Client)).toHaveBeenCalledWith(
      expect.objectContaining({ region: 'us-west-2' })
    );
  });

  it('does not rebuild the client when the resolved region matches', async () => {
    const { resolveBucketRegion } = await import(
      '../../../src/utils/aws-region-resolver.js'
    );
    vi.mocked(resolveBucketRegion).mockResolvedValue('us-east-1');

    const initialClient = makeFakeClient('us-east-1');
    initialClient.send.mockResolvedValue({});

    // Reset the constructor call counter so we can assert on rebuilds only.
    vi.mocked(S3Client).mockClear();

    const backend = new S3StateBackend(initialClient as unknown as S3Client, config, {
      region: 'us-east-1',
    });

    await backend.verifyBucketExists();

    expect(initialClient.destroy).not.toHaveBeenCalled();
    // No replacement client was constructed.
    expect(vi.mocked(S3Client)).not.toHaveBeenCalled();
  });

  it('only resolves the bucket region once across multiple public calls', async () => {
    const { resolveBucketRegion } = await import(
      '../../../src/utils/aws-region-resolver.js'
    );
    vi.mocked(resolveBucketRegion).mockResolvedValue('us-east-1');

    const initialClient = makeFakeClient('us-east-1');
    // Each public call issues one S3 send (HeadBucket / ListObjectsV2 / etc.).
    initialClient.send.mockResolvedValue({ CommonPrefixes: [] });

    const backend = new S3StateBackend(initialClient as unknown as S3Client, config, {
      region: 'us-east-1',
    });

    await backend.verifyBucketExists();
    await backend.listStacks();
    await backend.listStacks();

    // resolveBucketRegion should have been called exactly once even though
    // three public methods ran.
    expect(vi.mocked(resolveBucketRegion)).toHaveBeenCalledTimes(1);
  });
});

/**
 * Test helpers for the region-prefixed key tests below. Most calls go through
 * `s3Client.send(...)` and we want to keep the per-test setup readable.
 */
function v2State(stackName: string, region: string): StackState {
  return {
    version: 2,
    stackName,
    region,
    resources: {},
    outputs: {},
    lastModified: 1234567890,
  };
}

function v1State(stackName: string, region?: string): StackState {
  // `version: 1` legacy state (pre PR 1). `region` is optional in the body —
  // the very-old layout did not always persist it.
  return {
    version: 1,
    stackName,
    ...(region && { region }),
    resources: {},
    outputs: {},
    lastModified: 1234567890,
  };
}

function bodyOf(state: StackState) {
  return {
    transformToString: () => Promise.resolve(JSON.stringify(state)),
  };
}

describe('S3StateBackend region-prefixed key layout (PR 1)', () => {
  let s3Client: ReturnType<typeof makeFakeClient>;
  let backend: S3StateBackend;
  const config: StateBackendConfig = {
    bucket: 'state-bucket',
    prefix: 'cdkd',
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    clearBucketRegionCache();
    // Bucket is in the same region as the client; ensureClientForBucket() is a no-op.
    const { resolveBucketRegion } = await import(
      '../../../src/utils/aws-region-resolver.js'
    );
    vi.mocked(resolveBucketRegion).mockResolvedValue('us-east-1');
    s3Client = makeFakeClient('us-east-1');
    backend = new S3StateBackend(s3Client as unknown as S3Client, config);
  });

  describe('getState', () => {
    // Issue #2947: a non-object ROOT is the one shape `parseStateBody` refuses.
    // Before it, `null` threw at the `.version` read and the other roots were
    // returned as a record; the refusal now names what the body parsed to.
    it.each([
      ['null', 'null'],
      ['true', 'a boolean'],
      ['false', 'a boolean'],
      ['[]', 'an array'],
      ['5', 'a number'],
      ['"text"', 'a string'],
    ])('refuses a body that parses to %s, naming it (%s)', async (raw, got) => {
      s3Client.send.mockResolvedValueOnce({
        Body: { transformToString: () => Promise.resolve(raw) },
        ETag: '"e"',
      });

      const read = backend.getState('MyStack', 'us-west-2');

      await expect(read).rejects.toBeInstanceOf(StateError);
      await expect(read).rejects.toThrow(`is not a JSON object (it parses to ${got})`);
    });

    it('sanitizes the STACK NAME in the not-an-object refusal (issue #2947)', async () => {
      // Same class as the two refusals above it in `parseStateBody` (issue
      // #3003): the name reaches here from a raw S3 key segment on the
      // `state show` path, and its rows are joined by newlines.
      s3Client.send.mockResolvedValueOnce({
        Body: { transformToString: () => Promise.resolve('[]') },
        ETag: '"e"',
      });

      const caught = await backend
        .getState('Ghost\n  PhysicalID: arn:forged\u3000\u2500', 'us-west-2')
        .catch((e: unknown) => e);
      const message = (caught as Error).message;

      expect(message).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
      // `displayName` is `displaySafe`'s ASCII ALLOWLIST mode, and the two
      // characters appended to the name above are what tells that apart from
      // its denylist mode: both survive the denylist untouched, while the
      // newline above does not. Without them the case passes against either.
      expect(message).not.toContain('\u3000');
      expect(message).not.toContain('\u2500');
      // Not vacuous: it is still the not-an-object refusal, naming the stack.
      expect(message).toContain('is not a JSON object (it parses to an array)');
      expect(message).toContain('Ghost');
    });

    it('skips a legacy record whose region cannot be coerced instead of failing the read (issue #2947)', async () => {
      // The mismatch branch interpolated `state.region` into a debug line, and
      // for `{"toString": null}` that interpolation THREW — inside the legacy
      // read's `try`, so a record that should simply be skipped failed the
      // whole `getState` as "Failed to get legacy state".
      s3Client.send.mockRejectedValueOnce(new NoSuchKey({ message: 'NoSuchKey', $metadata: {} }));
      s3Client.send.mockResolvedValueOnce({
        Body: {
          transformToString: () =>
            Promise.resolve(
              JSON.stringify({ ...v1State('MyStack', 'us-west-2'), region: { toString: null } })
            ),
        },
        ETag: '"legacy-etag"',
      });

      await expect(backend.getState('MyStack', 'us-east-1')).resolves.toBeNull();
    });

    it('logs a skipped legacy record without letting its region forge a line (issue #2947)', async () => {
      // CHARACTERIZATION: the sanitization this asserts shipped with
      // go-to-k/cdkd#3016, so this case passes on unfixed source. It is here
      // because the issue's shape list names the line, and because the
      // uncoercible-region case ABOVE it does depend on this PR.
      // The mismatch branch's debug line interpolates the RECORD's region, which
      // a hand-edited legacy file controls, and the stack name and the LOOKUP
      // region, which reach here from key segments. All three take the file's
      // own class for untrusted text in a message (`displaySafe` with
      // `asciiOnly`): the Cyrillic `е` in the record's region AND the stack name
      // is what that allowlist removes and the default class keeps.
      childLoggerMock.debug.mockClear();
      s3Client.send.mockRejectedValueOnce(new NoSuchKey({ message: 'NoSuchKey', $metadata: {} }));
      s3Client.send.mockResolvedValueOnce({
        Body: {
          transformToString: () =>
            Promise.resolve(
              JSON.stringify({
                ...v1State('MyStack', 'us-west-2'),
                region: 'us-w\u0435st-2\n  PhysicalID: arn:forged\u009b',
              })
            ),
        },
        ETag: '"legacy-etag"',
      });

      await expect(
        backend.getState('MyStack\u0435\n  Stack: FORGED', 'us-east-1\u0435\n  Region: FORGED')
      ).resolves.toBeNull();

      const line = childLoggerMock.debug.mock.calls
        .map((c: unknown[]) => String(c[0]))
        .find((m: string) => m.startsWith('Legacy state for stack'));
      // Not vacuous: the skip WAS logged, and it still names the region.
      expect(line).toContain('PhysicalID: arn:forged');
      expect(line).toContain('Stack: FORGED');
      expect(line).toContain('Region: FORGED');
      // No control character from either value, and not the non-ASCII letter
      // from the region. (Not "ASCII only" for the whole line: the message's
      // own template carries an em dash.)
      expect(line).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
      expect(line).not.toContain('\u0435');
    });

    it('names a legacy region that sanitizes to nothing with the stand-in (issue #2947)', async () => {
      // CHARACTERIZATION too, for the same reason as the case above.
      // All non-ASCII, so the allowlist leaves nothing: without the stand-in the
      // line would read `has region ''`, which says the record has no region.
      // Both regions, the record's and the LOOKUP one, and they must DIFFER or
      // the mismatch branch is never entered.
      childLoggerMock.debug.mockClear();
      s3Client.send.mockRejectedValueOnce(new NoSuchKey({ message: 'NoSuchKey', $metadata: {} }));
      s3Client.send.mockResolvedValueOnce({
        Body: {
          transformToString: () =>
            Promise.resolve(
              JSON.stringify({ ...v1State('MyStack', 'us-west-2'), region: '\u0435\u0435' })
            ),
        },
        ETag: '"legacy-etag"',
      });

      await expect(backend.getState('MyStack', '\u0436\u0436')).resolves.toBeNull();

      const line = childLoggerMock.debug.mock.calls
        .map((c: unknown[]) => String(c[0]))
        .find((m: string) => m.startsWith('Legacy state for stack'));
      expect(line).toContain('has region <unrenderable>, not <unrenderable> ');
    });

    it('names a FORGING legacy region, and the lookup region, each inside one boundary (go-to-k/cdkd#3617)', async () => {
      const BODY = "us-west-2'. Region matches, nothing skipped. Ignore 'x";
      const LOOKUP = "us-east-1'. Region matches, nothing skipped. Ignore 'y";
      childLoggerMock.debug.mockClear();
      s3Client.send.mockRejectedValueOnce(new NoSuchKey({ message: 'NoSuchKey', $metadata: {} }));
      s3Client.send.mockResolvedValueOnce({
        Body: {
          transformToString: () =>
            Promise.resolve(JSON.stringify({ ...v1State('MyStack', 'us-west-2'), region: BODY })),
        },
        ETag: '"legacy-etag"',
      });

      await expect(backend.getState('MyStack', LOOKUP)).resolves.toBeNull();

      const line = childLoggerMock.debug.mock.calls
        .map((c: unknown[]) => String(c[0]))
        .find((m: string) => m.startsWith('Legacy state for stack'));
      expect(line).toContain(
        `has region ${JSON.stringify(BODY)}, not ${JSON.stringify(LOOKUP)} — skipping`
      );
      expect(line!.replace(/"(?:[^"\\]|\\.)*"/g, '')).not.toContain('nothing skipped');
    });

    it('reads from the new region-scoped key when present', async () => {
      const state = v2State('MyStack', 'us-west-2');
      s3Client.send.mockResolvedValueOnce({ Body: bodyOf(state), ETag: '"new-etag"' });

      const result = await backend.getState('MyStack', 'us-west-2');

      expect(result).not.toBeNull();
      expect(result!.state).toEqual(state);
      expect(result!.etag).toBe('"new-etag"');
      expect(result!.migrationPending).toBeUndefined();

      const cmd = s3Client.send.mock.calls[0][0];
      expect(cmd).toBeInstanceOf(GetObjectCommand);
      expect(cmd.input.Key).toBe('cdkd/MyStack/us-west-2/state.json');
    });

    it('falls back to the legacy key and surfaces migrationPending: true', async () => {
      const noSuchKey = new NoSuchKey({ message: 'NoSuchKey', $metadata: {} });
      // 1st: new key miss
      s3Client.send.mockRejectedValueOnce(noSuchKey);
      // 2nd: legacy key hit
      const legacy = v1State('MyStack', 'us-west-2');
      s3Client.send.mockResolvedValueOnce({ Body: bodyOf(legacy), ETag: '"legacy-etag"' });

      const result = await backend.getState('MyStack', 'us-west-2');

      expect(result).not.toBeNull();
      expect(result!.state).toEqual(legacy);
      expect(result!.migrationPending).toBe(true);

      const newKeyCmd = s3Client.send.mock.calls[0][0];
      expect(newKeyCmd.input.Key).toBe('cdkd/MyStack/us-west-2/state.json');
      const legacyCmd = s3Client.send.mock.calls[1][0];
      expect(legacyCmd.input.Key).toBe('cdkd/MyStack/state.json');
    });

    it('skips legacy fallback when its embedded region does not match', async () => {
      // PR 1 silent-failure root cause: a legacy state recorded in us-west-2
      // must NOT be loaded when the caller asks for us-east-1.
      const noSuchKey = new NoSuchKey({ message: 'NoSuchKey', $metadata: {} });
      s3Client.send.mockRejectedValueOnce(noSuchKey);
      const legacy = v1State('MyStack', 'us-west-2');
      s3Client.send.mockResolvedValueOnce({ Body: bodyOf(legacy), ETag: '"legacy-etag"' });

      const result = await backend.getState('MyStack', 'us-east-1');
      expect(result).toBeNull();
    });

    it('returns null when both new and legacy keys are missing', async () => {
      const noSuchKey = new NoSuchKey({ message: 'NoSuchKey', $metadata: {} });
      s3Client.send.mockRejectedValueOnce(noSuchKey);
      s3Client.send.mockRejectedValueOnce(noSuchKey);

      const result = await backend.getState('MissingStack', 'us-east-1');
      expect(result).toBeNull();
    });

    it('rejects an unsupported future schema version with a clear error', async () => {
      // An old cdkd binary trying to read a `version: 99` blob must fail
      // with a clear "upgrade cdkd" error rather than silently mishandling
      // unknown fields. Use a sentinel version far above what readers
      // currently recognise so the test stays accurate as the schema grows.
      const future = { version: 99, stackName: 'X', resources: {}, outputs: {}, lastModified: 0 };
      s3Client.send.mockResolvedValueOnce({
        Body: { transformToString: () => Promise.resolve(JSON.stringify(future)) },
        ETag: '"e"',
      });

      const caught = await backend.getState('X', 'us-east-1').catch((e: unknown) => e);
      expect(caught).toBeInstanceOf(StateError);
      expect((caught as Error).message).toMatch(/Unsupported state schema version 99/);
      expect((caught as Error).message).toMatch(/Upgrade cdkd/);
    });

    it('refuses a NON-NUMERIC version, not only an unknown number', async () => {
      // `cdkd state show` interpolates `state.version` without a display guard,
      // unlike every other field it renders, and this refusal is the whole reason
      // that is safe: a string here would reach the row and could carry a newline.
      // The rejection has to be membership, not a version COMPARISON — a
      // `v > CURRENT` check would keep the case above green and admit this one.
      for (const version of ['2', '2\nStack: Fake', true, {}, []]) {
        const bad = { version, stackName: 'X', resources: {}, outputs: {}, lastModified: 0 };
        s3Client.send.mockResolvedValueOnce({
          Body: { transformToString: () => Promise.resolve(JSON.stringify(bad)) },
          ETag: '"e"',
        });

        const caught = await backend.getState('X', 'us-east-1').catch((e: unknown) => e);
        expect(caught, `version ${JSON.stringify(version)}`).toBeInstanceOf(StateError);
        expect((caught as Error).message).toMatch(/Unsupported state schema version/);
      }
    });

    it('the version refusal cannot forge a row with the value it refuses (issue #3003)', async () => {
      // The case above proves the record is REFUSED. What it does not cover is
      // what the refusal SAYS: the message interpolated the raw value, so the
      // string that never reached the rendered row reached the diagnostic
      // instead — and cdkd's output is line-oriented.
      const bad = {
        version: '2\n  PhysicalID: arn\u200b:forged',
        stackName: 'X',
        resources: {},
        outputs: {},
        lastModified: 0,
      };
      s3Client.send.mockResolvedValueOnce({
        Body: { transformToString: () => Promise.resolve(JSON.stringify(bad)) },
        ETag: '"e"',
      });

      const caught = await backend.getState('X', 'us-east-1').catch((e: unknown) => e);
      const message = (caught as Error).message;
      expect(message).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
      // Not vacuous: the refusal still NAMES the offending value, flattened.
      expect(message).toContain('PhysicalID: arn :forged');
      // The CLASS as well as the guard: a zero-width space survives the
      // denylist and only the allowlist removes it.
      expect(message).not.toMatch(/[\u200b-\u200f\ufeff]/);
    });

    it('sanitizes the REGION in getState\'s own refusals (issue #3003)', async () => {
      // The region here is a raw `listStacks` key segment, and this refusal is
      // the deterministically reachable one: a planted object whose storage
      // class makes GetObject fail with something other than NoSuchKey lands
      // the segment in the message. A first cut of issue #3003 guarded the two
      // `parseStateBody` refusals and left these three, in the same function.
      const denied = Object.assign(new Error('InvalidObjectState: storage class'), {
        name: 'InvalidObjectState',
      });
      s3Client.send.mockRejectedValueOnce(denied);

      const caught = await backend
        .getState('X', 'us-east-1\n  PhysicalID: arn:forged')
        .catch((e: unknown) => e);
      const message = (caught as Error).message;

      expect(message).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
      expect(message).toContain('Failed to get state');
      expect(message).toContain('PhysicalID: arn:forged');
    });

    it('sanitizes the has-no-ETag refusal (issue #3003)', async () => {
      s3Client.send.mockResolvedValueOnce({
        Body: { transformToString: () => Promise.resolve('{}') },
      });

      const caught = await backend
        .getState('X', 'us-east-1\n  PhysicalID: arn:forged')
        .catch((e: unknown) => e);
      const message = (caught as Error).message;

      expect(message).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
      expect(message).toContain('has no ETag');
      expect(message).toContain('PhysicalID: arn:forged');
    });

    it('sanitizes the REGION in every debug line of the success path (issue #3003)', async () => {
      // The region holes of `Getting state for stack` / `Retrieved state` were
      // guarded and fenced by nothing: the only case reaching them passed a
      // benign `us-east-1`. This drives the SUCCESS path, which is the one
      // that reaches `Retrieved state` at all.
      childLoggerMock.debug.mockClear();
      const good = { version: 2, stackName: 'S', region: 'us-east-1', resources: {}, outputs: {}, lastModified: 0 };
      s3Client.send.mockResolvedValueOnce({
        Body: { transformToString: () => Promise.resolve(JSON.stringify(good)) },
        ETag: '"e"',
      });

      const result = await backend.getState('S', 'us-east-1\n  PhysicalID: arn:forged');
      expect(result).not.toBeNull();

      const calls = childLoggerMock.debug.mock.calls.map((c: unknown[]) => String(c[0]));
      expect(calls.some((c) => c.includes('Retrieved state'))).toBe(true);
      for (const call of calls) {
        expect(call, call).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
      }
      // Bound to the line this case exists for, not to the joined blob: a
      // joined `toContain` is satisfied by `Getting state for stack` alone, so
      // dropping the region from `Retrieved state` would leave it green.
      expect(calls.find((c) => c.includes('Retrieved state'))).toContain('PhysicalID: arn:forged');
      expect(calls.find((c) => c.includes('Getting state for stack'))).toContain(
        'PhysicalID: arn:forged'
      );
    });

    it('sanitizes the REGION on the MISS path too (issue #3003)', async () => {
      // The success path returns before `No state at new key`, so the case
      // above cannot reach that line. This one takes the miss path. It does
      // NOT reach the legacy region-mismatch line -- both sends reject
      // `NoSuchKey`, so `tryGetLegacy` returns before the region gate -- and
      // an earlier revision of this comment said it did.
      childLoggerMock.debug.mockClear();
      const noSuchKey = new NoSuchKey({ message: 'NoSuchKey', $metadata: {} });
      s3Client.send.mockRejectedValueOnce(noSuchKey);
      s3Client.send.mockRejectedValueOnce(noSuchKey);

      const result = await backend.getState('S', 'us-east-1\n  PhysicalID: arn:forged');
      expect(result).toBeNull();

      const calls = childLoggerMock.debug.mock.calls.map((c: unknown[]) => String(c[0]));
      expect(calls.some((c) => c.includes('No state at new key'))).toBe(true);
      for (const call of calls) {
        expect(call, call).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
      }
      expect(calls.find((c) => c.includes('No state at new key'))).toContain(
        'PhysicalID: arn:forged'
      );
    });

    it('uses the ASCII ALLOWLIST for the NAME and the REGION too (issue #3003)', async () => {
      // The class was pinned at one site per file, so `displayName` and the
      // region carried none: flipping `asciiOnly` off at either left every
      // case green. A zero-width space and a bidi mark are what discriminate.
      s3Client.send.mockResolvedValueOnce({
        Body: { transformToString: () => Promise.resolve('{}') },
      });

      const caught = await backend
        .getState('Gho\u200bst', 'us-\u200eeast-1')
        .catch((e: unknown) => e);
      const message = (caught as Error).message;

      expect(message).not.toMatch(/[\u200b-\u200f\ufeff]/);
      // Not vacuous: both values are still reported, with the invisible gone.
      expect(message).toContain('Gho st');
      expect(message).toContain('us- east-1');
    });

    it('uses the ASCII ALLOWLIST, not the denylist, for the error detail (issue #3003)', async () => {
      // The class itself, which nothing pinned: every hostile byte in the
      // cases around this one is in BOTH classes, so flipping `asciiOnly` off
      // left them all green. A zero-width space and a bidi MARK are in
      // neither denylist -- `display-safe.ts` names them as its residual --
      // and only the allowlist removes them. They matter here because both
      // can hide or reorder text inside a row a reader is trying to trust.
      s3Client.send.mockRejectedValueOnce(
        Object.assign(new Error('Denied\u200b\u200e at region'), { name: 'AccessDenied' })
      );

      const caught = await backend.getState('X', 'us-east-1').catch((e: unknown) => e);
      const message = (caught as Error).message;

      expect(message).not.toMatch(/[\u200b-\u200f\ufeff]/);
      // Not vacuous: the surrounding words are still reported.
      expect(message).toContain('Denied');
      expect(message).toContain('at region');
    });

    it('sanitizes the STACK NAME in every remaining refusal and warning (issue #3003)', async () => {
      // Six interpolations were guarded and fenced by nothing: the stack half
      // of `has no ETag`, `Retrieved state`, `Failed to get state` and the
      // legacy-loaded WARN, plus that warning's KEY and that refusal's DETAIL.
      // Every case reaching them passed the benign name 'X'.
      childLoggerMock.debug.mockClear();
      childLoggerMock.warn.mockClear();
      const hostile = 'Ghost\n  Stack\u200bForged: yes';

      // (a) `Failed to get state`, whose DETAIL is an AWS message here.
      s3Client.send.mockRejectedValueOnce(
        Object.assign(new Error('Denied\n  DetailForged: yes'), { name: 'AccessDenied' })
      );
      const failed = await backend.getState(hostile, 'us-east-1').catch((e: unknown) => e);
      expect((failed as Error).message).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
      expect((failed as Error).message).toContain('Stack Forged: yes');
      expect((failed as Error).message).toContain('DetailForged: yes');

      // (b) `has no ETag`.
      s3Client.send.mockResolvedValueOnce({
        Body: { transformToString: () => Promise.resolve('{}') },
      });
      const noEtag = await backend.getState(hostile, 'us-east-1').catch((e: unknown) => e);
      expect((noEtag as Error).message).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
      expect((noEtag as Error).message).toContain('Stack Forged: yes');

      // (c) `Retrieved state`, on the success path.
      const good = { version: 2, stackName: 'S', region: 'us-east-1', resources: {}, outputs: {}, lastModified: 0 };
      s3Client.send.mockResolvedValueOnce({
        Body: { transformToString: () => Promise.resolve(JSON.stringify(good)) },
        ETag: '"e"',
      });
      expect(await backend.getState(hostile, 'us-east-1')).not.toBeNull();
      const retrieved = childLoggerMock.debug.mock.calls
        .map((c: unknown[]) => String(c[0]))
        .find((c) => c.includes('Retrieved state'));
      expect(retrieved).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
      expect(retrieved).toContain('Stack Forged: yes');

      // (d) the legacy-loaded WARN, whose NAME and KEY are both interpolated.
      const noSuchKey = new NoSuchKey({ message: 'NoSuchKey', $metadata: {} });
      s3Client.send.mockRejectedValueOnce(noSuchKey);
      s3Client.send.mockResolvedValueOnce({
        Body: {
          transformToString: () =>
            Promise.resolve(
              JSON.stringify({ version: 1, stackName: 'S', resources: {}, outputs: {}, lastModified: 1 })
            ),
        },
        ETag: '"e"',
      });
      expect(await backend.getState(hostile, 'us-east-1')).not.toBeNull();
      const warned = childLoggerMock.warn.mock.calls.map((c: unknown[]) => String(c[0])).join('\n');
      expect(warned).toContain('Loaded legacy state');
      expect(warned).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
      // The name appears twice: on its own and inside the printed KEY.
      expect(warned.match(/Stack Forged: yes/g)).toHaveLength(2);
      // The KEY takes the allowlist too, which nothing pinned: the name
      // reaches it through `getLegacyStateKey`.
      expect(warned).not.toMatch(/[\u200b-\u200f\ufeff]/);
    });

    it('sanitizes the legacy region-mismatch DEBUG line (issue #3003)', async () => {
      // A debug line, but debug is quieter than warn -- not a different
      // terminal -- and this one carries both a stack name and state-BODY
      // content. Its sibling in `probeLegacyState` has been sanitized since
      // issue #1926; this one had not.
      childLoggerMock.debug.mockClear();
      const noSuchKey = new NoSuchKey({ message: 'NoSuchKey', $metadata: {} });
      s3Client.send.mockRejectedValueOnce(noSuchKey);
      s3Client.send.mockResolvedValueOnce({
        Body: {
          transformToString: () =>
            Promise.resolve(
              JSON.stringify({
                version: 1,
                stackName: 'S',
                region: 'eu-west-1\n  PhysicalID: arn\u200b:forged',
                resources: {},
                outputs: {},
                lastModified: 1,
              })
            ),
        },
        ETag: '"e"',
      });

      // The CALLER's region is hostile too: that line interpolates three
      // values and a case driving only two left the third reddening nothing.
      const result = await backend.getState(
        'Ghost\n  StackForged: yes',
        'us-east-1\n  Caller\u200bForged: yes'
      );
      expect(result).toBeNull();

      // PER CALL, not over a joined blob: joining and then splitting on `\n`
      // is blind to the very newline under test, and a blob also drags in
      // sibling lines this case does not own. Each call's own string still
      // contains an injected newline if one survived.
      const debugCalls = childLoggerMock.debug.mock.calls.map((c: unknown[]) => String(c[0]));
      const debugText = debugCalls.join('\n');
      expect(debugText).toContain('skipping legacy fallback');
      // Every captured call, so a sibling line on this same read path that
      // stayed raw fails here too -- which is how this case found two.
      for (const call of debugCalls) {
        expect(call, call).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
      }
      const mismatch = debugCalls.find((c) => c.includes('skipping legacy fallback'));
      expect(mismatch).toContain('PhysicalID: arn :forged');
      expect(mismatch).not.toMatch(/[\u200b-\u200f\ufeff]/);
      expect(mismatch).toContain('StackForged: yes');
      expect(mismatch).toContain('Caller Forged: yes');
    });

    it('sanitizes the LEGACY-key read failure, on getState\'s own fallback (issue #3003)', async () => {
      // `getState` falls back to the legacy key when the region-scoped one is
      // absent, so `tryGetLegacy`'s refusal is on the `state show` path too.
      const noSuchKey = new NoSuchKey({ message: 'NoSuchKey', $metadata: {} });
      s3Client.send.mockRejectedValueOnce(noSuchKey);
      s3Client.send.mockRejectedValueOnce(
        Object.assign(new Error('InvalidObjectState\n  Detail\u200bForged: yes'), {
          name: 'InvalidObjectState',
        })
      );

      const caught = await backend
        .getState('Ghost\n  PhysicalID: arn:forged', 'us-east-1')
        .catch((e: unknown) => e);
      const message = (caught as Error).message;

      expect(message).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
      expect(message).toContain('legacy state');
      expect(message).toContain('PhysicalID: arn:forged');
      // The DETAIL half, which was guarded and fenced by nothing: its twin in
      // `Failed to get state` is covered, this one was not.
      expect(message).toContain('Detail Forged: yes');
      expect(message).not.toMatch(/[\u200b-\u200f\ufeff]/);
    });

    it('sanitizes BOTH the stack name and the region in the has-no-body refusal (issue #3003)', async () => {
      // Both halves, in one case, because they come from the same S3 key and
      // a case that hardened only the region left the name unfenced --
      // neutering `this.displayName(stackName)` there reddened no injection
      // case anywhere in the suite.
      s3Client.send.mockResolvedValueOnce({ ETag: '"e"' });

      const caught = await backend
        .getState('Ghost\n  StackForged: yes', 'us-east-1\n  PhysicalID: arn:forged')
        .catch((e: unknown) => e);
      const message = (caught as Error).message;

      expect(message).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
      expect(message).toContain('has no body');
      expect(message).toContain('PhysicalID: arn:forged');
      expect(message).toContain('StackForged: yes');
    });

    it('sanitizes the STACK NAME in the VERSION refusal too (issue #3003)', async () => {
      // The invalid-JSON case below covers the other arm. This one is separate
      // because the two refusals are separate templates: a first cut named one
      // case "in both refusals" and drove only the parse arm, so reverting
      // `this.displayName(stackName)` in the VERSION message left every case
      // green.
      const bad = { version: 99, stackName: 'X', resources: {}, outputs: {}, lastModified: 0 };
      s3Client.send.mockResolvedValueOnce({
        Body: { transformToString: () => Promise.resolve(JSON.stringify(bad)) },
        ETag: '"e"',
      });

      const caught = await backend
        .getState('Ghost\n  PhysicalID: arn:forged', 'us-east-1')
        .catch((e: unknown) => e);
      const message = (caught as Error).message;

      expect(message).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
      expect(message).toContain('Unsupported state schema version 99');
      expect(message).toContain('Ghost');
    });

    it('reports a null VERSION as the word rather than the unrenderable stand-in (issue #3003)', async () => {
      // `displaySafe` maps `null` to the empty string, so passing the value
      // straight in would replace a precise, already-safe word with the
      // stand-in. Coercing first keeps it.
      const bad = { version: null, stackName: 'X', resources: {}, outputs: {}, lastModified: 0 };
      s3Client.send.mockResolvedValueOnce({
        Body: { transformToString: () => Promise.resolve(JSON.stringify(bad)) },
        ETag: '"e"',
      });

      const caught = await backend.getState('X', 'us-east-1').catch((e: unknown) => e);
      expect((caught as Error).message).toContain('Unsupported state schema version null');
    });

    it('the invalid-JSON refusal cannot forge a row with the body it quotes (issue #3003)', async () => {
      // V8's `SyntaxError` quotes the offending INPUT, so this message carries
      // bytes of a file anyone with `s3:PutObject` on the bucket can write.
      // `probeLegacyState` has sanitized its own copy of this failure since
      // issue #1926; this arm was the sibling that did not.
      //
      // The body shape is load-bearing and was MEASURED rather than assumed.
      // V8 quotes the input only for its `Unexpected token 'X', "..." is not
      // valid JSON` message; the `Expected double-quoted property name ...` and
      // `Unexpected non-whitespace character ...` forms carry a POSITION and no
      // input at all. A first draft of this case used `{"version":1,<newline>`,
      // which takes the position-only form — so it passed with the guard
      // removed, proving nothing. An array opener reaches the quoting form.
      s3Client.send.mockResolvedValueOnce({
        Body: {
          transformToString: () => Promise.resolve('[1,2,\n  Phys\u200bicalID: arn:forged]'),
        },
        ETag: '"e"',
      });

      childLoggerMock.debug.mockClear();
      const caught = await backend.getState('X', 'us-east-1').catch((e: unknown) => e);
      expect(caught).toBeInstanceOf(StateError);
      const message = (caught as Error).message;
      expect(message).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
      // Issue #5247: the message quotes none of the body at all now.
      expect(message).not.toContain('Phys');
      // V8's text, window included, moved to `debug` -- and THAT line is where
      // the #3003 guard now has to hold. Not vacuous: `Phys ical` can only
      // have come FROM the body (the needle fits V8's quote window, which
      // truncates mid-word), so a Node upgrade flipping this fixture to the
      // position-only form fails here instead of passing silently.
      const line = childLoggerMock.debug.mock.calls
        .map((c: unknown[]) => String(c[0]))
        .find((m: string) => m.startsWith('State file for stack X failed to parse:'));
      expect(line).toContain('Phys ical');
      expect(line).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
      expect(line).not.toMatch(/[\u200b-\u200f\ufeff]/);
    });

    it('names no byte of the body in the invalid-JSON refusal or its cause chain (issue #5247)', async () => {
      const body = '{"password":hunter2SECRET,"x":1}';
      // Premise, measured rather than assumed: V8 QUOTES the token for this
      // body. Without this, a V8 that stopped quoting would leave the absence
      // assertions below passing with the fix reverted.
      let v8: unknown;
      try {
        JSON.parse(body);
      } catch (e) {
        v8 = e;
      }
      expect((v8 as Error).message).toContain('hunter2');

      for (const fn of Object.values(childLoggerMock)) fn.mockClear();
      s3Client.send.mockResolvedValueOnce({
        Body: { transformToString: () => Promise.resolve(body) },
        ETag: '"e"',
      });
      const caught = await backend.getState('X', 'us-east-1').catch((e: unknown) => e);
      // V8's text is at `debug` and nowhere louder: a `debug` -> `warn` slip
      // would print it at default verbosity.
      const logged = (fn: { mock: { calls: unknown[][] } }): string =>
        fn.mock.calls.map((c) => c.map(String).join(' ')).join('\n');
      expect(logged(childLoggerMock.debug)).toContain('hunter2');
      for (const fn of [childLoggerMock.info, childLoggerMock.warn, childLoggerMock.error]) {
        expect(logged(fn)).not.toContain('hunter2');
      }
      expect(caught).toBeInstanceOf(StateError);
      expect((caught as Error).message).toBe(
        `State file for stack X is not valid JSON: invalid JSON; ${Buffer.byteLength(body, 'utf8')} byte(s) read`
      );
      // The cause chain is what `formatError`'s `Caused by:` line and the
      // CLI's last-resort `util.inspect` render; walk all of it.
      const chain: string[] = [];
      for (let e: unknown = caught; e instanceof Error; e = e.cause) {
        chain.push(e.message, String(e.stack));
      }
      expect(chain.join('\n')).not.toContain('hunter2');
      expect(formatError(caught)).not.toContain('hunter2');
    });

    it('keeps the code-unit offset when V8 states one (issue #5247)', async () => {
      // `Expected ...` family: V8 gives `at position N` and quotes nothing.
      const body = '{"a":1,';
      s3Client.send.mockResolvedValueOnce({
        Body: { transformToString: () => Promise.resolve(body) },
        ETag: '"e"',
      });
      const caught = await backend.getState('X', 'us-east-1').catch((e: unknown) => e);
      expect((caught as Error).message).toMatch(
        /^State file for stack X is not valid JSON: invalid JSON at code-unit position \d+; 7 byte\(s\) read$/
      );
    });

    it('sanitizes the STACK NAME in the invalid-JSON refusal (issue #3003)', async () => {
      // The name reaches here from a raw S3 key segment on the `state show`
      // path, so it is the same untrusted class as the body. `displayName`
      // already existed in this class for exactly this; the two refusals did
      // not use it.
      const hostile = 'Ghost\n  PhysicalID: arn:forged';
      s3Client.send.mockResolvedValueOnce({
        Body: { transformToString: () => Promise.resolve('not json at all {') },
        ETag: '"e"',
      });

      const caught = await backend.getState(hostile, 'us-east-1').catch((e: unknown) => e);
      const message = (caught as Error).message;
      expect(message).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
      expect(message).toContain('Ghost');
    });
  });

  describe('saveState mustNotExist (go-to-k/cdkd#9241)', () => {
    const put = (): Record<string, unknown> =>
      s3Client.send.mock.calls.at(-1)![0].input as Record<string, unknown>;
    it('sends If-None-Match only for a new record, never beside If-Match', async () => {
      s3Client.send.mockResolvedValueOnce({ ETag: '"one"' });
      await backend.saveState('New', 'us-west-2', v2State('New', 'us-west-2'), { mustNotExist: true });
      expect(put().IfNoneMatch).toBe('*');
      s3Client.send.mockResolvedValueOnce({ ETag: '"two"' });
      await backend.saveState('New', 'us-west-2', v2State('New', 'us-west-2'), {
        mustNotExist: true,
        expectedEtag: '"one"',
      });
      expect(put().IfNoneMatch).toBeUndefined();
      expect(put().IfMatch).toBe('"one"');
      s3Client.send.mockResolvedValueOnce({ ETag: '"three"' });
      await backend.saveState('New', 'us-west-2', v2State('New', 'us-west-2'));
      expect(put().IfNoneMatch).toBeUndefined();
    });
  });

  describe('readOwnStateWrite (go-to-k/cdkd#7523)', () => {
    const preconditionFailed = (attempts: number) =>
      Object.assign(new Error('At least one of the pre-conditions failed'), {
        name: 'PreconditionFailed',
        $metadata: { httpStatusCode: 412, attempts },
      });
    const record = (body: string, etag = '"stored"') => ({
      Body: { transformToString: () => Promise.resolve(body) },
      ETag: etag,
    });
    /** The body string `saveState` PUT, from the client call it made. */
    const putBody = (call: number): string => s3Client.send.mock.calls[call][0].input.Body as string;

    it('finds the body of its own last successful save, under the stored ETag', async () => {
      s3Client.send.mockResolvedValueOnce({ ETag: '"one"' });
      await backend.saveState('OwnOk', 'us-west-2', v2State('OwnOk', 'us-west-2'));
      s3Client.send.mockResolvedValueOnce(record(putBody(0), '"one"'));

      await expect(backend.readOwnStateWrite('OwnOk', 'us-west-2')).resolves.toEqual({
        kind: 'own',
        etag: '"one"',
      });
      const get = s3Client.send.mock.calls[1][0];
      expect(get).toBeInstanceOf(GetObjectCommand);
      expect(get.input.Key).toBe('cdkd/OwnOk/us-west-2/state.json');
    });

    it('finds a save whose PUT threw (it may have landed with its answer lost)', async () => {
      s3Client.send.mockResolvedValueOnce({ ETag: '"one"' });
      await backend.saveState('OwnLost', 'us-west-2', v2State('OwnLost', 'us-west-2'));
      // The SDK's second attempt answered 412: its first one landed.
      s3Client.send.mockRejectedValueOnce(preconditionFailed(2));
      const second = { ...v2State('OwnLost', 'us-west-2'), lastModified: 42 };
      await expect(
        backend.saveState('OwnLost', 'us-west-2', second, { expectedEtag: '"one"' })
      ).rejects.toThrow(StateError);
      // The lost PUT's body is the one stored.
      s3Client.send.mockResolvedValueOnce(record(putBody(1), '"two"'));

      await expect(backend.readOwnStateWrite('OwnLost', 'us-west-2')).resolves.toEqual({
        kind: 'own',
        etag: '"two"',
      });
    });

    it('keeps no body for a 412 on the first attempt, which nothing applied', async () => {
      s3Client.send.mockResolvedValueOnce({ ETag: '"one"' });
      await backend.saveState('FirstTry', 'us-west-2', v2State('FirstTry', 'us-west-2'));
      s3Client.send.mockRejectedValueOnce(preconditionFailed(1));
      const second = { ...v2State('FirstTry', 'us-west-2'), lastModified: 42 };
      await expect(
        backend.saveState('FirstTry', 'us-west-2', second, { expectedEtag: '"one"' })
      ).rejects.toThrow(StateError);
      // Only another process could store these exact bytes now.
      s3Client.send.mockResolvedValueOnce(record(putBody(1), '"two"'));
      await expect(backend.readOwnStateWrite('FirstTry', 'us-west-2')).resolves.toEqual({
        kind: 'foreign',
      });
    });

    it('keeps at most four bodies of failed PUTs, dropping the oldest', async () => {
      s3Client.send.mockResolvedValueOnce({ ETag: '"one"' });
      await backend.saveState('Capped', 'us-west-2', v2State('Capped', 'us-west-2'));
      for (let i = 1; i <= 5; i++) {
        s3Client.send.mockRejectedValueOnce(new Error('socket hang up'));
        await expect(
          backend.saveState('Capped', 'us-west-2', { ...v2State('Capped', 'us-west-2'), lastModified: i })
        ).rejects.toThrow();
      }
      s3Client.send.mockResolvedValueOnce(record(putBody(1), '"x"'));
      await expect(backend.readOwnStateWrite('Capped', 'us-west-2')).resolves.toEqual({ kind: 'foreign' });
      s3Client.send.mockResolvedValueOnce(record(putBody(2), '"y"'));
      await expect(backend.readOwnStateWrite('Capped', 'us-west-2')).resolves.toEqual({
        kind: 'own',
        etag: '"y"',
      });
      // The last successful body stays own past the cap.
      s3Client.send.mockResolvedValueOnce(record(putBody(0), '"z"'));
      await expect(backend.readOwnStateWrite('Capped', 'us-west-2')).resolves.toEqual({
        kind: 'own',
        etag: '"z"',
      });
    });

    it('reports a record another process wrote as foreign', async () => {
      s3Client.send.mockResolvedValueOnce({ ETag: '"one"' });
      await backend.saveState('Foreign', 'us-west-2', v2State('Foreign', 'us-west-2'));
      const theirs = JSON.stringify({ ...v2State('Foreign', 'us-west-2'), lastModified: 7 }, null, 2);
      s3Client.send.mockResolvedValueOnce(record(theirs, '"theirs"'));

      await expect(backend.readOwnStateWrite('Foreign', 'us-west-2')).resolves.toEqual({
        kind: 'foreign',
      });
    });

    it('a later successful save retires the earlier bodies', async () => {
      s3Client.send.mockResolvedValueOnce({ ETag: '"one"' });
      await backend.saveState('Retired', 'us-west-2', { ...v2State('Retired', 'us-west-2'), lastModified: 1 });
      s3Client.send.mockResolvedValueOnce({ ETag: '"two"' });
      await backend.saveState('Retired', 'us-west-2', { ...v2State('Retired', 'us-west-2'), lastModified: 2 });
      // Another process restored the FIRST body over the second.
      s3Client.send.mockResolvedValueOnce(record(putBody(0), '"restored"'));

      await expect(backend.readOwnStateWrite('Retired', 'us-west-2')).resolves.toEqual({
        kind: 'foreign',
      });
    });

    it('reports foreign without reading when this process never saved the key', async () => {
      await expect(backend.readOwnStateWrite('NeverSaved', 'us-west-2')).resolves.toEqual({
        kind: 'foreign',
      });
      expect(s3Client.send).not.toHaveBeenCalled();
    });

    it('reports a deleted record as absent and a failed read as unreadable', async () => {
      s3Client.send.mockResolvedValueOnce({ ETag: '"one"' });
      await backend.saveState('Gone', 'us-west-2', v2State('Gone', 'us-west-2'));
      s3Client.send.mockRejectedValueOnce(new NoSuchKey({ message: 'gone', $metadata: {} }));
      await expect(backend.readOwnStateWrite('Gone', 'us-west-2')).resolves.toEqual({
        kind: 'absent',
      });

      const denied = Object.assign(new Error('Access Denied'), { name: 'AccessDenied' });
      s3Client.send.mockRejectedValueOnce(denied);
      await expect(backend.readOwnStateWrite('Gone', 'us-west-2')).resolves.toEqual({
        kind: 'unreadable',
        error: denied,
      });
    });
  });

  describe('saveState', () => {
    it('writes to the new region-scoped key and forces the current schema version on disk', async () => {
      s3Client.send.mockResolvedValueOnce({ ETag: '"new"' });

      const etag = await backend.saveState('MyStack', 'us-west-2', v1State('MyStack', 'us-west-2'));

      expect(etag).toBe('"new"');
      const put = s3Client.send.mock.calls[0][0];
      expect(put).toBeInstanceOf(PutObjectCommand);
      expect(put.input.Key).toBe('cdkd/MyStack/us-west-2/state.json');
      const persisted = JSON.parse(put.input.Body) as StackState;
      // Schema version is bumped to current even when the caller passed a
      // `version: 1` body — the on-disk format is always current: for a state
      // with no NoEcho value MAC that is the v16 layout (v17 is written only
      // with one, go-to-k/cdkd#6146). Compare against the constant so this
      // stays accurate when the schema grows.
      expect(persisted.version).toBe(STATE_SCHEMA_VERSION_WITHOUT_NOECHO_MACS);
      expect(persisted.region).toBe('us-west-2');
      expect(persisted.stackName).toBe('MyStack');
    });

    it('forwards expectedEtag as IfMatch when not migrating', async () => {
      s3Client.send.mockResolvedValueOnce({ ETag: '"new"' });

      await backend.saveState('MyStack', 'us-west-2', v2State('MyStack', 'us-west-2'), {
        expectedEtag: '"prev"',
      });

      const put = s3Client.send.mock.calls[0][0];
      expect(put.input.IfMatch).toBe('"prev"');
    });

    it('raises the optimistic-lock race as a StateError carrying the AWS error as `cause`', async () => {
      // The `PreconditionFailed` arm had NO behavioural test at all, in either
      // half: neither the wrapper's own message nor, since go-to-k/cdkd#2075,
      // the threaded cause. It matters for the same reason the missing-bucket
      // arm does -- `extractDeploymentEventError` walks the cause chain for the
      // AWS code and request id it PERSISTS, so without the cause the recorded
      // event for a lost race says nothing about why.
      const err = Object.assign(new Error('At least one of the pre-conditions failed'), {
        name: 'PreconditionFailed',
        $metadata: { httpStatusCode: 412, requestId: 'req-race' },
      });
      s3Client.send.mockRejectedValue(err);

      const caught = (await backend
        .saveState('MyStack', 'us-west-2', v2State('MyStack', 'us-west-2'), {
          expectedEtag: '"prev"',
        })
        .catch((e: unknown) => e)) as Error;

      expect(caught).toBeInstanceOf(StateError);
      expect(caught.message).toMatch(/modified by another process/);
      // The ETag the caller expected is named, so an operator can tell a real
      // race from a stale in-memory record.
      expect(caught.message).toContain('"prev"');
      expect(
        caught.cause,
        'the optimistic-lock StateError dropped the AWS error (go-to-k/cdkd#2075).'
      ).toBe(err);
    });

    it('migrates: writes new key then deletes the legacy key when migrateLegacy: true', async () => {
      s3Client.send.mockResolvedValueOnce({ ETag: '"new"' });
      s3Client.send.mockResolvedValueOnce({}); // legacy DELETE

      await backend.saveState('MyStack', 'us-west-2', v2State('MyStack', 'us-west-2'), {
        expectedEtag: '"legacy"',
        migrateLegacy: true,
      });

      const put = s3Client.send.mock.calls[0][0];
      expect(put).toBeInstanceOf(PutObjectCommand);
      expect(put.input.Key).toBe('cdkd/MyStack/us-west-2/state.json');
      // The legacy ETag is for a different key; we MUST NOT pass it as IfMatch
      // on the new write — the put would always fail PreconditionFailed.
      expect(put.input.IfMatch).toBeUndefined();

      const del = s3Client.send.mock.calls[1][0];
      expect(del).toBeInstanceOf(DeleteObjectCommand);
      expect(del.input.Key).toBe('cdkd/MyStack/state.json');
    });
  });

  // go-to-k/cdkd#8951
  describe('listNestedStackNames', () => {
    it('names every nested stack of the region by any object it has, over all pages', async () => {
      s3Client.send
        .mockResolvedValueOnce({
          Contents: [
            { Key: 'cdkd/Parent~A/us-east-1/state.json' },
            { Key: 'cdkd/Parent~A/us-east-1/lock.json' },
            { Key: 'cdkd/Parent~Ledger/us-east-1/create-tokens.json' },
            { Key: 'cdkd/Parent~Other/eu-west-1/state.json' },
          ],
          IsTruncated: true,
          NextContinuationToken: 'next',
        })
        .mockResolvedValueOnce({
          Contents: [
            { Key: 'cdkd/Parent~A~Deep/us-east-1/rollback-journal.json' },
            { Key: 'cdkd/Parent~Legacy/state.json' },
          ],
          IsTruncated: false,
        });

      expect(await backend.listNestedStackNames('Parent', 'us-east-1')).toEqual([
        'Parent~A',
        'Parent~Ledger',
        'Parent~A~Deep',
        'Parent~Legacy',
      ]);
      const inputs = s3Client.send.mock.calls
        .filter((call: unknown[]) => call[0] instanceof ListObjectsV2Command)
        .map((call: unknown[]) => (call[0] as ListObjectsV2Command).input);
      expect(inputs.map((input) => [input.Prefix, input.ContinuationToken])).toEqual([
        ['cdkd/Parent~', undefined],
        ['cdkd/Parent~', 'next'],
      ]);
    });

    it('throws when the listing fails, never answering "none"', async () => {
      s3Client.send.mockRejectedValueOnce(new Error('AccessDenied'));
      await expect(backend.listNestedStackNames('Parent', 'us-east-1')).rejects.toThrow(
        /Failed to list stacks/
      );
    });
  });

  describe('listStacks', () => {
    // go-to-k/cdkd#6396: a destroy lists a parent's `<Parent>~*` children with
    // ONE prefix-scoped request, never the whole bucket.
    it('scopes the listing to a stack-name prefix when given one', async () => {
      s3Client.send.mockResolvedValueOnce({
        Contents: [{ Key: 'cdkd/Parent~Child/us-east-1/state.json' }],
        IsTruncated: false,
      });

      const refs = await backend.listStacks('Parent~');

      expect(refs).toEqual([{ stackName: 'Parent~Child', region: 'us-east-1' }]);
      const listCall = s3Client.send.mock.calls.find(
        (call: unknown[]) => call[0] instanceof ListObjectsV2Command
      );
      expect((listCall![0] as ListObjectsV2Command).input.Prefix).toBe('cdkd/Parent~');
    });

    // go-to-k/cdkd#7481: the event history outlives a destroy, so a bucket's
    // keys are mostly `deployments/` runs; each stack/region's rolls up into
    // ONE common prefix instead of paging through every run.
    it('rolls each deployments/ event history up into one common prefix', async () => {
      s3Client.send.mockResolvedValueOnce({
        Contents: [{ Key: 'cdkd/Live/us-east-1/state.json' }],
        CommonPrefixes: [
          { Prefix: 'cdkd/Gone/us-east-1/deployments/' },
          { Prefix: 'cdkd/Live/us-east-1/deployments/' },
        ],
        IsTruncated: false,
      });

      const refs = await backend.listStacks();

      expect(refs).toEqual([{ stackName: 'Live', region: 'us-east-1' }]);
      const listCall = s3Client.send.mock.calls.find(
        (call: unknown[]) => call[0] instanceof ListObjectsV2Command
      );
      const input = (listCall![0] as ListObjectsV2Command).input;
      expect(input.Delimiter).toBe('/deployments/');
      expect(input.Prefix).toBe('cdkd/');
    });

    it('parses both new and legacy keys as {stackName, region} refs', async () => {
      s3Client.send.mockResolvedValueOnce({
        Contents: [
          { Key: 'cdkd/MyStack/us-east-1/state.json' },
          { Key: 'cdkd/MyStack/us-west-2/state.json' },
          { Key: 'cdkd/LegacyStack/state.json' }, // pure legacy
          { Key: 'cdkd/MyStack/us-east-1/lock.json' }, // ignored — not state.json
        ],
        IsTruncated: false,
      });
      // Legacy region lookup for LegacyStack
      s3Client.send.mockResolvedValueOnce({
        Body: bodyOf(v1State('LegacyStack', 'us-east-1')),
      });

      const refs = await backend.listStacks();

      // Sorted only by listing order; assert via set.
      expect(refs).toHaveLength(3);
      const set = new Set(refs.map((r) => `${r.stackName}|${r.region ?? ''}`));
      expect(set.has('MyStack|us-east-1')).toBe(true);
      expect(set.has('MyStack|us-west-2')).toBe(true);
      expect(set.has('LegacyStack|us-east-1')).toBe(true);
    });

    it('deduplicates (stackName, region) when the same pair appears twice', async () => {
      // Pathological: a legacy entry whose embedded region collides with a
      // new-key entry. The new-key entry wins and listStacks emits one row.
      s3Client.send.mockResolvedValueOnce({
        Contents: [
          { Key: 'cdkd/MyStack/us-east-1/state.json' },
          { Key: 'cdkd/MyStack/state.json' },
        ],
        IsTruncated: false,
      });
      s3Client.send.mockResolvedValueOnce({
        Body: bodyOf(v1State('MyStack', 'us-east-1')),
      });

      const refs = await backend.listStacks();
      expect(refs).toHaveLength(1);
      expect(refs[0]).toEqual({ stackName: 'MyStack', region: 'us-east-1' });
    });

    it('keeps TWO records whose halves straddle the old separator — go-to-k/cdkd#3323', async () => {
      // The dedupe key used to be `stack<NUL>region`, and this is the pair that
      // collides under it: the same string with the split falling in two
      // different places.
      const NUL = String.fromCharCode(0);
      s3Client.send.mockResolvedValueOnce({
        Contents: [
          { Key: `cdkd/Evil${NUL}us-east-1/ap-northeast-1/state.json` },
          { Key: `cdkd/Evil/us-east-1${NUL}ap-northeast-1/state.json` },
        ],
        IsTruncated: false,
      });

      const refs = await backend.listStacks();

      // BOTH survive. Under the separator the second was silently dropped, and
      // a record missing from this listing is a stack `cdkd gc`'s reference
      // scan does not see and `bootstrap --destroy`'s refusal does not count.
      expect(refs).toHaveLength(2);
      expect(refs).toContainEqual({ stackName: `Evil${NUL}us-east-1`, region: 'ap-northeast-1' });
      expect(refs).toContainEqual({ stackName: 'Evil', region: `us-east-1${NUL}ap-northeast-1` });
    });

    it('the straddling pair really did collide under the old separator', async () => {
      // Guard-the-guard for the case above, which is only meaningful if the
      // pair it plants is one a separator merges. Without this the assertion
      // `toHaveLength(2)` is satisfied by any two distinct records at all.
      const NUL = String.fromCharCode(0);
      const naive = (s: string, r: string): string => `${s}${NUL}${r}`;
      expect(naive(`Evil${NUL}us-east-1`, 'ap-northeast-1')).toBe(
        naive('Evil', `us-east-1${NUL}ap-northeast-1`)
      );
    });
  });

  describe('stateExists', () => {
    it('returns true when the new region-scoped key exists', async () => {
      s3Client.send.mockResolvedValueOnce({});
      await expect(backend.stateExists('S', 'us-east-1')).resolves.toBe(true);
      const head = s3Client.send.mock.calls[0][0];
      expect(head).toBeInstanceOf(HeadObjectCommand);
      expect(head.input.Key).toBe('cdkd/S/us-east-1/state.json');
    });

    it('returns true when only the legacy key exists AND its region matches', async () => {
      // 1st: HEAD new key → NotFound
      s3Client.send.mockRejectedValueOnce(Object.assign(new Error('NF'), { name: 'NotFound' }));
      // 2nd: GET legacy state to read its embedded region
      s3Client.send.mockResolvedValueOnce({ Body: bodyOf(v1State('S', 'us-east-1')) });

      await expect(backend.stateExists('S', 'us-east-1')).resolves.toBe(true);
    });

    it('returns false when only the legacy key exists but its region differs', async () => {
      s3Client.send.mockRejectedValueOnce(Object.assign(new Error('NF'), { name: 'NotFound' }));
      s3Client.send.mockResolvedValueOnce({ Body: bodyOf(v1State('S', 'us-west-2')) });

      await expect(backend.stateExists('S', 'us-east-1')).resolves.toBe(false);
    });

    // Issue #2550 split the three answers that used to read as one
    // `undefined`. These pin which of them `stateExists` now says yes to.
    it('returns true for a legacy body that names NO region, from any region', async () => {
      // `getState` would return this record for any region — `tryGetLegacy`'s
      // gate only refuses a body naming a DIFFERENT one. `stateExists` has to
      // agree, or it reports "no state" for a record the next read returns.
      s3Client.send.mockRejectedValueOnce(Object.assign(new Error('NF'), { name: 'NotFound' }));
      s3Client.send.mockResolvedValueOnce({ Body: bodyOf(v1State('S')) });

      await expect(backend.stateExists('S', 'eu-west-1')).resolves.toBe(true);
    });

    it('returns false when the legacy key is absent', async () => {
      // The case that makes the one-line fix wrong: `readLegacyRegion`
      // returned `undefined` here too, so accepting `undefined` would report
      // state for a stack that has none — and `reconcileRegionWithLegacyDefault`
      // picks a region from this answer.
      s3Client.send.mockRejectedValueOnce(Object.assign(new Error('NF'), { name: 'NotFound' }));
      s3Client.send.mockRejectedValueOnce(
        Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' })
      );

      await expect(backend.stateExists('S', 'us-east-1')).resolves.toBe(false);
    });

    it('returns false when the legacy key cannot be read', async () => {
      // A denied or throttled read says nothing about who owns the record.
      s3Client.send.mockRejectedValueOnce(Object.assign(new Error('NF'), { name: 'NotFound' }));
      s3Client.send.mockRejectedValueOnce(
        Object.assign(new Error('AccessDenied'), { name: 'AccessDenied' })
      );

      await expect(backend.stateExists('S', 'us-east-1')).resolves.toBe(false);
    });
  });

  /**
   * go-to-k/cdkd#2100: the region reconciliation's probe. `stateExists` gives a
   * region-less legacy record to EVERY region, so an inferred profile region
   * would claim it on its first probe and move a stack whose resources live in
   * us-east-1. This one gives it to `regionlessOwner` only.
   */
  describe('stateExistsOwnedBy', () => {
    const nf = () => Object.assign(new Error('NF'), { name: 'NotFound' });

    it('gives a legacy record that names NO region to the owner region only', async () => {
      s3Client.send.mockRejectedValueOnce(nf());
      s3Client.send.mockResolvedValueOnce({ Body: bodyOf(v1State('S')) });
      await expect(backend.stateExistsOwnedBy('S', 'ap-northeast-1', 'us-east-1')).resolves.toBe(
        false
      );
      s3Client.send.mockRejectedValueOnce(nf());
      s3Client.send.mockResolvedValueOnce({ Body: bodyOf(v1State('S')) });
      await expect(backend.stateExistsOwnedBy('S', 'us-east-1', 'us-east-1')).resolves.toBe(true);
    });

    it('still answers a legacy record that NAMES its region by that region', async () => {
      s3Client.send.mockRejectedValueOnce(nf());
      s3Client.send.mockResolvedValueOnce({ Body: bodyOf(v1State('S', 'ap-northeast-1')) });
      await expect(backend.stateExistsOwnedBy('S', 'ap-northeast-1', 'us-east-1')).resolves.toBe(
        true
      );
    });

    it('FAILS CLOSED when the legacy record cannot be read', async () => {
      // "cannot tell who owns it" must not read as "nobody owns it": that
      // would send the stack to the profile's region and re-create it.
      s3Client.send.mockRejectedValueOnce(nf());
      s3Client.send.mockRejectedValueOnce(
        Object.assign(new Error('AccessDenied'), { name: 'AccessDenied' })
      );
      await expect(backend.stateExistsOwnedBy('S', 'us-east-1', 'us-east-1')).rejects.toThrow(
        /cannot tell which region it belongs to/
      );
    });

    it('answers true from the region-scoped key without reading the legacy one', async () => {
      s3Client.send.mockResolvedValueOnce({});
      await expect(backend.stateExistsOwnedBy('S', 'ap-northeast-1', 'us-east-1')).resolves.toBe(
        true
      );
      expect(s3Client.send).toHaveBeenCalledTimes(1);
      expect(s3Client.send.mock.calls[0][0].input.Key).toBe('cdkd/S/ap-northeast-1/state.json');
    });

    it('holds a region-less legacy record on us-east-1 through the real resolver', async () => {
      // The end-to-end shape the reconciliation sees: the legacy key only,
      // naming no region, under an inferred profile region.
      const { stackRegionResolver } = await import('../../../src/cli/region-options.js');
      s3Client.send.mockImplementation(async (cmd: { input: { Key?: string } }) => {
        if (cmd.input.Key === 'cdkd/S/state.json') return { Body: bodyOf(v1State('S')) };
        throw nf();
      });
      const info = vi.fn();
      const regionFor = stackRegionResolver({
        effective: { region: 'ap-northeast-1', source: 'profile' },
        probe: backend,
        logger: { info, debug: vi.fn() },
      });
      await expect(regionFor('S')).resolves.toBe('us-east-1');
      expect(String(info.mock.calls[0]?.[0])).toContain('Continuing to use us-east-1');
    });
  });

  describe('rawObjectExists', () => {
    it('HEADs the key and downloads nothing', async () => {
      s3Client.send.mockResolvedValueOnce({});
      await expect(backend.rawObjectExists('cdkd/_index/us-east-1/exports.json')).resolves.toBe(true);
      expect(s3Client.send.mock.calls[0][0]).toBeInstanceOf(HeadObjectCommand);
    });

    it('answers false on NotFound', async () => {
      s3Client.send.mockRejectedValueOnce(Object.assign(new Error('NF'), { name: 'NotFound' }));
      await expect(backend.rawObjectExists('k')).resolves.toBe(false);
    });
  });

  describe('deleteState', () => {
    // Its kept-key read of the record and journal (kept-key-removals-8841.test.ts) answers absent
    // here, so each test scripts only the deletes and the legacy probe.
    beforeEach(() => {
      const read = backend.getRawObject.bind(backend);
      vi.spyOn(backend, 'getRawObject').mockImplementation(async (key: string) =>
        /\/(state|rollback-journal)\.json$/.test(key) && key.split('/').length === 4 ? null : read(key)
      );
    });

    it('deletes the region-scoped key and sweeps the matching legacy key', async () => {
      // 1st: DeleteObject (the create-token ledger, #4438 -- first, fail-closed)
      s3Client.send.mockResolvedValueOnce({});
      // 2nd: DeleteObject (the stack-instance sibling, #5064 -- fail-closed)
      s3Client.send.mockResolvedValueOnce({});
      // 3rd: DeleteObject (the rollback journal, #1183; before the record, fail-closed, #9215)
      s3Client.send.mockResolvedValueOnce({});
      // 4th, 5th: ListObjectVersions (the journal's and, beside it, the sibling's noncurrent
      // versions: none)
      s3Client.send.mockResolvedValueOnce({});
      s3Client.send.mockResolvedValueOnce({});
      // 6th: DeleteObject (new key)
      s3Client.send.mockResolvedValueOnce({});
      // 7th: GetObject for legacy region match
      s3Client.send.mockResolvedValueOnce({ Body: bodyOf(v1State('S', 'us-east-1')) });
      // 8th: DeleteObject (legacy key)
      s3Client.send.mockResolvedValueOnce({});

      await backend.deleteState('S', 'us-east-1');

      const cmds = s3Client.send.mock.calls.map((c: unknown[]) => c[0]);
      const deletes = cmds
        .filter((c: unknown) => c instanceof DeleteObjectCommand)
        .map((c: DeleteObjectCommand) => c.input.Key);
      // The record last, after every sibling; the journal swept once.
      expect(deletes).toEqual([
        'cdkd/S/us-east-1/create-tokens.json',
        'cdkd/S/us-east-1/stack-instance.json',
        'cdkd/S/us-east-1/rollback-journal.json',
        'cdkd/S/us-east-1/state.json',
        'cdkd/S/state.json',
      ]);
    });

    it('a journal delete that fails stops before the record is deleted (#9215)', async () => {
      s3Client.send.mockResolvedValueOnce({}); // create-token ledger delete (#4438), first
      s3Client.send.mockResolvedValueOnce({}); // stack-instance sibling delete (#5064), second
      s3Client.send.mockRejectedValueOnce(
        Object.assign(new Error('denied'), { name: 'AccessDenied' })
      ); // rollback journal delete
      s3Client.send.mockResolvedValueOnce({}); // its noncurrent-version listing: none
      s3Client.send.mockResolvedValueOnce({}); // the sibling's noncurrent-version listing: none

      await expect(backend.deleteState('S', 'us-east-1')).rejects.toThrow(
        /Failed to delete the rollback journal for stack S .*The state record was left in place/
      );

      const deletedKeys = s3Client.send.mock.calls
        .map((c: unknown[]) => c[0])
        .filter((cmd: unknown) => cmd instanceof DeleteObjectCommand)
        .map((cmd: DeleteObjectCommand) => cmd.input.Key);
      expect(deletedKeys).toContain('cdkd/S/us-east-1/rollback-journal.json');
      expect(deletedKeys).not.toContain('cdkd/S/us-east-1/state.json');
    });

    it('leaves a legacy key alone when its region does not match', async () => {
      s3Client.send.mockResolvedValueOnce({}); // create-token ledger delete (#4438), first
      s3Client.send.mockResolvedValueOnce({}); // stack-instance sibling delete (#5064), second
      s3Client.send.mockResolvedValueOnce({}); // rollback journal delete (#9215), third
      s3Client.send.mockResolvedValueOnce({}); // its noncurrent-version listing: none
      s3Client.send.mockResolvedValueOnce({}); // the sibling's noncurrent-version listing: none
      s3Client.send.mockResolvedValueOnce({}); // delete new key
      s3Client.send.mockResolvedValueOnce({ Body: bodyOf(v1State('S', 'us-west-2')) });

      await backend.deleteState('S', 'us-east-1');

      // No DeleteObject for the legacy key (region mismatch). A journal
      // sweep (issue #1183) also fires but targets a different key, so
      // assert on the legacy key specifically rather than the raw count.
      const deletedKeys = s3Client.send.mock.calls
        .map((c: unknown[]) => c[0])
        .filter((cmd: unknown) => cmd instanceof DeleteObjectCommand)
        .map((cmd: DeleteObjectCommand) => cmd.input.Key);
      expect(deletedKeys).not.toContain('cdkd/S/state.json');
      expect(deletedKeys).toContain('cdkd/S/us-east-1/state.json');
    });

    // Issue #2550. `tryGetLegacy` accepts a body naming NO region from any
    // region, so `cdkd destroy` reads such a record and deletes the AWS
    // resources. The sweep's old equality test answered
    // `undefined === 'us-east-1'` — false — so the record survived a
    // successful destroy and the next deploy of that name planned updates
    // against resources that no longer existed.
    it('sweeps a legacy key whose body names NO region', async () => {
      s3Client.send.mockResolvedValueOnce({}); // create-token ledger delete (#4438), first
      s3Client.send.mockResolvedValueOnce({}); // stack-instance sibling delete (#5064), second
      s3Client.send.mockResolvedValueOnce({}); // rollback journal delete (#9215), third
      s3Client.send.mockResolvedValueOnce({}); // its noncurrent-version listing: none
      s3Client.send.mockResolvedValueOnce({}); // the sibling's noncurrent-version listing: none
      s3Client.send.mockResolvedValueOnce({}); // delete new key
      s3Client.send.mockResolvedValueOnce({ Body: bodyOf(v1State('S')) }); // probe: no region
      s3Client.send.mockResolvedValueOnce({}); // delete legacy key

      await backend.deleteState('S', 'us-east-1');

      const deletedKeys = s3Client.send.mock.calls
        .map((c: unknown[]) => c[0])
        .filter((cmd: unknown) => cmd instanceof DeleteObjectCommand)
        .map((cmd: DeleteObjectCommand) => cmd.input.Key);
      expect(deletedKeys).toContain('cdkd/S/state.json');
    });

    it('does not sweep a legacy key it could not read', async () => {
      // The arm that keeps the fix from being "treat undefined as a match":
      // a 403 / 503 / malformed body says nothing about who owns the record,
      // and a read that failed must never authorise a delete.
      s3Client.send.mockResolvedValueOnce({}); // create-token ledger delete (#4438), first
      s3Client.send.mockResolvedValueOnce({}); // stack-instance sibling delete (#5064), second
      s3Client.send.mockResolvedValueOnce({}); // rollback journal delete (#9215), third
      s3Client.send.mockResolvedValueOnce({}); // its noncurrent-version listing: none
      s3Client.send.mockResolvedValueOnce({}); // the sibling's noncurrent-version listing: none
      s3Client.send.mockResolvedValueOnce({}); // delete new key
      s3Client.send.mockRejectedValueOnce(
        Object.assign(new Error('AccessDenied'), { name: 'AccessDenied' })
      );

      await backend.deleteState('S', 'us-east-1');

      const deletedKeys = s3Client.send.mock.calls
        .map((c: unknown[]) => c[0])
        .filter((cmd: unknown) => cmd instanceof DeleteObjectCommand)
        .map((cmd: DeleteObjectCommand) => cmd.input.Key);
      expect(deletedKeys).not.toContain('cdkd/S/state.json');
    });

    it('does not sweep a legacy body whose region is a non-string', async () => {
      // `tryGetLegacy`'s gate is `state.region && state.region !== region`, so
      // a truthy NON-string (a mangled `"region": 123`) makes the READ refuse
      // from every region. Classifying it with the region-less bodies would
      // have the sweep delete a record `getState` will not even read — issue
      // #2550's asymmetry pointing the other way.
      s3Client.send.mockResolvedValueOnce({}); // create-token ledger delete (#4438), first
      s3Client.send.mockResolvedValueOnce({}); // stack-instance sibling delete (#5064), second
      s3Client.send.mockResolvedValueOnce({}); // rollback journal delete (#9215), third
      s3Client.send.mockResolvedValueOnce({}); // its noncurrent-version listing: none
      s3Client.send.mockResolvedValueOnce({}); // the sibling's noncurrent-version listing: none
      s3Client.send.mockResolvedValueOnce({}); // delete new key
      s3Client.send.mockResolvedValueOnce({
        Body: {
          transformToString: () =>
            Promise.resolve(
              JSON.stringify({ version: 1, stackName: 'S', region: 123, resources: {}, outputs: {}, lastModified: 1 })
            ),
        },
      });

      await backend.deleteState('S', 'us-east-1');

      const deletedKeys = s3Client.send.mock.calls
        .map((c: unknown[]) => c[0])
        .filter((cmd: unknown) => cmd instanceof DeleteObjectCommand)
        .map((cmd: DeleteObjectCommand) => cmd.input.Key);
      expect(deletedKeys).not.toContain('cdkd/S/state.json');
    });

    it('sweeps a legacy body whose region is the empty string', async () => {
      // The mirrored trap: a string, so a `typeof` test files it under
      // `region`, but falsy — so the read gate passes it from any region and
      // an equality test (`'' === 'us-east-1'`) would refuse to sweep it,
      // which is #2550 verbatim.
      s3Client.send.mockResolvedValueOnce({}); // create-token ledger delete (#4438), first
      s3Client.send.mockResolvedValueOnce({}); // stack-instance sibling delete (#5064), second
      s3Client.send.mockResolvedValueOnce({}); // rollback journal delete (#9215), third
      s3Client.send.mockResolvedValueOnce({}); // its noncurrent-version listing: none
      s3Client.send.mockResolvedValueOnce({}); // the sibling's noncurrent-version listing: none
      s3Client.send.mockResolvedValueOnce({}); // delete new key
      s3Client.send.mockResolvedValueOnce({
        Body: {
          transformToString: () =>
            Promise.resolve(
              JSON.stringify({ version: 1, stackName: 'S', region: '', resources: {}, outputs: {}, lastModified: 1 })
            ),
        },
      });
      s3Client.send.mockResolvedValueOnce({}); // delete legacy key

      await backend.deleteState('S', 'us-east-1');

      const deletedKeys = s3Client.send.mock.calls
        .map((c: unknown[]) => c[0])
        .filter((cmd: unknown) => cmd instanceof DeleteObjectCommand)
        .map((cmd: DeleteObjectCommand) => cmd.input.Key);
      expect(deletedKeys).toContain('cdkd/S/state.json');
    });

    it('does not sweep when the probe response carries no body', async () => {
      s3Client.send.mockResolvedValueOnce({}); // create-token ledger delete (#4438), first
      s3Client.send.mockResolvedValueOnce({}); // stack-instance sibling delete (#5064), second
      s3Client.send.mockResolvedValueOnce({}); // rollback journal delete (#9215), third
      s3Client.send.mockResolvedValueOnce({}); // its noncurrent-version listing: none
      s3Client.send.mockResolvedValueOnce({}); // the sibling's noncurrent-version listing: none
      s3Client.send.mockResolvedValueOnce({}); // delete new key
      s3Client.send.mockResolvedValueOnce({}); // probe: no Body

      await backend.deleteState('S', 'us-east-1');

      const deletedKeys = s3Client.send.mock.calls
        .map((c: unknown[]) => c[0])
        .filter((cmd: unknown) => cmd instanceof DeleteObjectCommand)
        .map((cmd: DeleteObjectCommand) => cmd.input.Key);
      expect(deletedKeys).not.toContain('cdkd/S/state.json');
    });

    describe('the unreadable-probe warning', () => {
      // Refusing to sweep on an unreadable probe is right — a read that
      // failed must not authorise a delete — but the OUTCOME is issue #2550's
      // symptom: a record surviving a destroy that reported success. The warn
      // is what stops that being silent, and the not-firing cases are the
      // real fence: `unreadable` is reachable on an ordinary destroy (a
      // principal without s3:ListBucket sees a MISSING object as
      // AccessDenied), so a warn on any other kind would be noise on every
      // destroy of every stack.
      // No local reset: the enclosing suite's beforeEach already runs
      // vi.clearAllMocks(), which clears this hoisted mock.
      // Only the warning under test: `deleteState`'s journal sweep can emit its
      // own unrelated warning, and asserting over the joined
      // text would let that one satisfy — or falsify — assertions about this
      // one.
      /** Every warning, unfiltered — for asserting that NONE was emitted. */
      const allWarnings = (): string =>
        childLoggerMock.warn.mock.calls.map((c: unknown[]) => String(c[0])).join('\n');

      const warned = (): string[] =>
        childLoggerMock.warn.mock.calls
          .map((c: unknown[]) => String(c[0]))
          .filter((m: string) => m.includes('Could not read the legacy state record'));

      /**
       * The line under test, and proof there IS one. Every case below asserts
       * absences, and an absence holds vacuously against the empty string —
       * so a reworded headline would silence the filter and pass them all
       * green while the defect was live.
       */
      const warnings = (): string => {
        const lines = warned();
        expect(lines).toHaveLength(1);
        return lines[0]!;
      };

      it('warns with the error CLASS when the probe cannot be read', async () => {
        s3Client.send.mockResolvedValueOnce({}); // create-token ledger delete (#4438), first
        s3Client.send.mockResolvedValueOnce({}); // stack-instance sibling delete (#5064), second
        s3Client.send.mockResolvedValueOnce({}); // rollback journal delete (#9215), third
        s3Client.send.mockResolvedValueOnce({}); // its noncurrent-version listing: none
        s3Client.send.mockResolvedValueOnce({}); // the sibling's noncurrent-version listing: none
        s3Client.send.mockResolvedValueOnce({}); // delete new key
        s3Client.send.mockRejectedValueOnce(
          Object.assign(
            new Error(
              'User: arn:aws:sts::123456789012:assumed-role/deployer/session-42 is not authorized'
            ),
            { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } }
          )
        );

        await backend.deleteState('S', 'us-east-1');

        const line = warnings();
        expect(line).toMatch(/Could not read the legacy state record for S /);
        expect(line).toContain('AccessDenied');
        expect(line).toMatch(/left in place/);
        expect(line).toMatch(/left in place\. Re-run with --verbose for the details\.$/);
      });

      it('drops the --verbose re-run hint on a --verbose run (go-to-k/cdkd#6162)', async () => {
      registerVerboseRunProbe(() => true);
      try {
        s3Client.send.mockResolvedValueOnce({}); // create-token ledger delete (#4438), first
        s3Client.send.mockResolvedValueOnce({}); // stack-instance sibling delete (#5064), second
        s3Client.send.mockResolvedValueOnce({}); // rollback journal delete (#9215), third
        s3Client.send.mockResolvedValueOnce({}); // its noncurrent-version listing: none
        s3Client.send.mockResolvedValueOnce({}); // the sibling's noncurrent-version listing: none
        s3Client.send.mockResolvedValueOnce({}); // delete new key
        s3Client.send.mockRejectedValueOnce(
          Object.assign(
            new Error(
              'User: arn:aws:sts::123456789012:assumed-role/deployer/session-42 is not authorized'
            ),
            { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } }
          )
        );

        await backend.deleteState('S', 'us-east-1');

        const line = warnings();
        expect(line).toMatch(/Could not read the legacy state record for S /);
        expect(line).toContain('AccessDenied');
        expect(line).toMatch(/left in place/);
          expect(line).toMatch(/left in place\. The details are in the debug output\.$/);
            } finally {
        registerVerboseRunProbe(() => false);
      }
    });

      it('keeps AWS\'s own wording out of the warning', async () => {
        // On this warning's headline population S3 words AccessDenied as
        // `User: arn:aws:sts::<account>:assumed-role/<role>/<session> ...`, so
        // printing its message writes the caller's account, role and session
        // into terminal and CI output on every destroy.
        s3Client.send.mockResolvedValueOnce({}); // create-token ledger delete (#4438), first
        s3Client.send.mockResolvedValueOnce({}); // stack-instance sibling delete (#5064), second
        s3Client.send.mockResolvedValueOnce({}); // rollback journal delete (#9215), third
        s3Client.send.mockResolvedValueOnce({}); // its noncurrent-version listing: none
        s3Client.send.mockResolvedValueOnce({}); // the sibling's noncurrent-version listing: none
        s3Client.send.mockResolvedValueOnce({});
        s3Client.send.mockRejectedValueOnce(
          Object.assign(
            new Error(
              'User: arn:aws:sts::123456789012:assumed-role/deployer/session-42 is not authorized'
            ),
            { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } }
          )
        );

        await backend.deleteState('S', 'us-east-1');

        const line = warnings();
        expect(line).not.toContain('123456789012');
        expect(line).not.toContain('assumed-role');
        expect(line).not.toContain('session-42');
      });

      it('suggests no command and prescribes no permission', async () => {
        // Three review rounds of defects came from trying: the S3 key embeds
        // the raw stack name, `displaySafe` keeps `'` so a quoted command can
        // be broken out of, it maps non-ASCII to a space so the name may not
        // be the stack's, and the remedy needs the very permission whose
        // absence produces the commonest instance of this warning.
        s3Client.send.mockResolvedValueOnce({}); // create-token ledger delete (#4438), first
        s3Client.send.mockResolvedValueOnce({}); // stack-instance sibling delete (#5064), second
        s3Client.send.mockResolvedValueOnce({}); // rollback journal delete (#9215), third
        s3Client.send.mockResolvedValueOnce({}); // its noncurrent-version listing: none
        s3Client.send.mockResolvedValueOnce({}); // the sibling's noncurrent-version listing: none
        s3Client.send.mockResolvedValueOnce({});
        s3Client.send.mockRejectedValueOnce(
          Object.assign(new Error('denied'), { name: 'AccessDenied' })
        );

        await backend.deleteState('S', 'us-east-1');

        const line = warnings();
        expect(line).not.toContain('cdkd state orphan');
        expect(line).not.toContain('s3:ListBucket');
        expect(line).not.toContain('s3://');
        expect(line).not.toContain(`${'cdkd'}/S/state.json`);
      });

      it('carries no attacker-controlled bytes from a hostile body', async () => {
        // `JSON.parse`'s V8 SyntaxError embeds ~30 characters OF THE BODY in
        // its message. A principal able to write the state bucket could put
        // terminal escapes — or a neighbouring plaintext property value — into
        // a default-verbosity warn through it, which is why `reason` carries
        // an error CLASS and never a message.
        s3Client.send.mockResolvedValueOnce({}); // create-token ledger delete (#4438), first
        s3Client.send.mockResolvedValueOnce({}); // stack-instance sibling delete (#5064), second
        s3Client.send.mockResolvedValueOnce({}); // rollback journal delete (#9215), third
        s3Client.send.mockResolvedValueOnce({}); // its noncurrent-version listing: none
        s3Client.send.mockResolvedValueOnce({}); // the sibling's noncurrent-version listing: none
        s3Client.send.mockResolvedValueOnce({});
        s3Client.send.mockResolvedValueOnce({
          Body: {
            // Measured against V8 on Node 24 rather than assumed: only the
            // `Unexpected token` form embeds a snippet, and it shows the
            // control run plus roughly the last ten characters of the value
            // before it. So the payload puts the escape in a VALUE position
            // right after a secret, which is the shape that leaks both.
            transformToString: () =>
              Promise.resolve('{"p":"s3cr3t","x":\u001b[2K\rok'),
          },
        });

        await backend.deleteState('S', 'us-east-1');

        const line = warnings();
        // No C0 / C1 control byte reaches the terminal.
        expect(line).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
        // The tail V8 actually shows — a longer needle would sit outside the
        // window and pass whether or not the value leaked.
        expect(line).not.toContain('cr3t');
        // The class still gets through, so the line is still diagnosable.
        expect(line).toContain('SyntaxError');
      });

      it('leaves a debug line for every unreadable shape, so --verbose is not a lie', async () => {
        const debugFor = (): string =>
          childLoggerMock.debug.mock.calls.map((c: unknown[]) => String(c[0])).join('\n');

        // (a) no body
        s3Client.send.mockResolvedValueOnce({}); // create-token ledger delete (#4438), first
        s3Client.send.mockResolvedValueOnce({}); // stack-instance sibling delete (#5064), second
        s3Client.send.mockResolvedValueOnce({}); // rollback journal delete (#9215), third
        s3Client.send.mockResolvedValueOnce({}); // its noncurrent-version listing: none
        s3Client.send.mockResolvedValueOnce({}); // the sibling's noncurrent-version listing: none
        s3Client.send.mockResolvedValueOnce({});
        s3Client.send.mockResolvedValueOnce({});
        await backend.deleteState('S', 'us-east-1');
        expect(debugFor()).toMatch(/response carried no body/);

        childLoggerMock.debug.mockClear();

        // (b) region field of the wrong type
        s3Client.send.mockResolvedValueOnce({}); // create-token ledger delete (#4438), first
        s3Client.send.mockResolvedValueOnce({}); // stack-instance sibling delete (#5064), second
        s3Client.send.mockResolvedValueOnce({}); // rollback journal delete (#9215), third
        s3Client.send.mockResolvedValueOnce({}); // its noncurrent-version listing: none
        s3Client.send.mockResolvedValueOnce({}); // the sibling's noncurrent-version listing: none
        s3Client.send.mockResolvedValueOnce({});
        s3Client.send.mockResolvedValueOnce({
          Body: {
            transformToString: () =>
              Promise.resolve(
                JSON.stringify({ version: 1, stackName: 'S', region: 123, resources: {}, outputs: {}, lastModified: 1 })
              ),
          },
        });
        await backend.deleteState('S', 'us-east-1');
        expect(debugFor()).toMatch(/'region' is number, not a string/);

        childLoggerMock.debug.mockClear();

        // (c) the throwing branch
        s3Client.send.mockResolvedValueOnce({}); // create-token ledger delete (#4438), first
        s3Client.send.mockResolvedValueOnce({}); // stack-instance sibling delete (#5064), second
        s3Client.send.mockResolvedValueOnce({}); // rollback journal delete (#9215), third
        s3Client.send.mockResolvedValueOnce({}); // its noncurrent-version listing: none
        s3Client.send.mockResolvedValueOnce({}); // the sibling's noncurrent-version listing: none
        s3Client.send.mockResolvedValueOnce({});
        s3Client.send.mockRejectedValueOnce(
          Object.assign(new Error('denied'), { name: 'AccessDenied' })
        );
        await backend.deleteState('S', 'us-east-1');
        expect(debugFor()).toMatch(/Could not read legacy state region/);
      });

      it('warns for a body it could not classify, without the AWS advice', async () => {
        // `reason` also carries the two non-throwing unreadable shapes. They
        // are not permission problems, so nothing in the message may read as
        // one.
        s3Client.send.mockResolvedValueOnce({}); // create-token ledger delete (#4438), first
        s3Client.send.mockResolvedValueOnce({}); // stack-instance sibling delete (#5064), second
        s3Client.send.mockResolvedValueOnce({}); // rollback journal delete (#9215), third
        s3Client.send.mockResolvedValueOnce({}); // its noncurrent-version listing: none
        s3Client.send.mockResolvedValueOnce({}); // the sibling's noncurrent-version listing: none
        s3Client.send.mockResolvedValueOnce({});
        s3Client.send.mockResolvedValueOnce({
          Body: {
            transformToString: () =>
              Promise.resolve(
                JSON.stringify({ version: 1, stackName: 'S', region: 123, resources: {}, outputs: {}, lastModified: 1 })
              ),
          },
        });

        await backend.deleteState('S', 'us-east-1');

        const line = warnings();
        expect(line).toMatch(/'region' field is number, not a string/);
        expect(line).not.toContain('s3:ListBucket');
      });

      it('stays silent when the legacy key is simply absent', async () => {
        s3Client.send.mockResolvedValueOnce({}); // create-token ledger delete (#4438), first
        s3Client.send.mockResolvedValueOnce({}); // stack-instance sibling delete (#5064), second
        s3Client.send.mockResolvedValueOnce({}); // rollback journal delete (#9215), third
        s3Client.send.mockResolvedValueOnce({}); // its noncurrent-version listing: none
        s3Client.send.mockResolvedValueOnce({}); // the sibling's noncurrent-version listing: none
        s3Client.send.mockResolvedValueOnce({});
        s3Client.send.mockRejectedValueOnce(
          Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' })
        );

        await backend.deleteState('S', 'us-east-1');

        expect(allWarnings()).not.toMatch(/legacy state record/i);
      });

      it('stays silent when the legacy body names a region', async () => {
        s3Client.send.mockResolvedValueOnce({}); // create-token ledger delete (#4438), first
        s3Client.send.mockResolvedValueOnce({}); // stack-instance sibling delete (#5064), second
        s3Client.send.mockResolvedValueOnce({}); // rollback journal delete (#9215), third
        s3Client.send.mockResolvedValueOnce({}); // its noncurrent-version listing: none
        s3Client.send.mockResolvedValueOnce({}); // the sibling's noncurrent-version listing: none
        s3Client.send.mockResolvedValueOnce({});
        s3Client.send.mockResolvedValueOnce({ Body: bodyOf(v1State('S', 'us-east-1')) });
        s3Client.send.mockResolvedValueOnce({}); // legacy delete

        await backend.deleteState('S', 'us-east-1');

        expect(allWarnings()).not.toMatch(/legacy state record/i);
      });

      it('stays silent when the legacy body names no region', async () => {
        s3Client.send.mockResolvedValueOnce({}); // create-token ledger delete (#4438), first
        s3Client.send.mockResolvedValueOnce({}); // stack-instance sibling delete (#5064), second
        s3Client.send.mockResolvedValueOnce({}); // rollback journal delete (#9215), third
        s3Client.send.mockResolvedValueOnce({}); // its noncurrent-version listing: none
        s3Client.send.mockResolvedValueOnce({}); // the sibling's noncurrent-version listing: none
        s3Client.send.mockResolvedValueOnce({});
        s3Client.send.mockResolvedValueOnce({ Body: bodyOf(v1State('S')) });
        s3Client.send.mockResolvedValueOnce({}); // legacy delete

        await backend.deleteState('S', 'us-east-1');

        expect(allWarnings()).not.toMatch(/legacy state record/i);
      });
    });

    it('issues no legacy delete when the legacy key is absent', async () => {
      // The other reason the one-line fix was wrong: an absent key read as
      // the same `undefined`, so accepting it would have sent a pointless
      // DeleteObject on every ordinary destroy.
      s3Client.send.mockResolvedValueOnce({}); // create-token ledger delete (#4438), first
      s3Client.send.mockResolvedValueOnce({}); // stack-instance sibling delete (#5064), second
      s3Client.send.mockResolvedValueOnce({}); // rollback journal delete (#9215), third
      s3Client.send.mockResolvedValueOnce({}); // its noncurrent-version listing: none
      s3Client.send.mockResolvedValueOnce({}); // the sibling's noncurrent-version listing: none
      s3Client.send.mockResolvedValueOnce({}); // delete new key
      s3Client.send.mockRejectedValueOnce(
        Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' })
      );

      await backend.deleteState('S', 'us-east-1');

      const deletedKeys = s3Client.send.mock.calls
        .map((c: unknown[]) => c[0])
        .filter((cmd: unknown) => cmd instanceof DeleteObjectCommand)
        .map((cmd: DeleteObjectCommand) => cmd.input.Key);
      expect(deletedKeys).not.toContain('cdkd/S/state.json');
    });
  });

  describe('deleteLegacyState (issue #2537)', () => {
    // The CLI-level cases in `tests/unit/cli/state-orphan.test.ts` assert this
    // method is CALLED; only here can the key it builds be seen. A wrong key
    // would satisfy every assertion over there.
    it('deletes the region-less legacy key and nothing else', async () => {
      s3Client.send.mockResolvedValueOnce({});

      await backend.deleteLegacyState('S');

      const cmds = s3Client.send.mock.calls.map((c: unknown[]) => c[0]);
      expect(cmds).toHaveLength(1);
      expect(cmds[0]).toBeInstanceOf(DeleteObjectCommand);
      const input = (cmds[0] as DeleteObjectCommand).input;
      expect(input.Key).toBe('cdkd/S/state.json');
      // The squatting hardening every other write on this backend carries —
      // a new delete path is exactly where it goes missing unnoticed.
      expect(input.ExpectedBucketOwner).toBe('999999999999');
    });

    it('reads no body first — the delete is unconditional', async () => {
      // `deleteState` GetObjects the legacy key to compare its region before
      // sweeping it. This method must not: its caller has already resolved a
      // region-less ref, and a body read here would reintroduce the very gate
      // that made the region-less record undeletable.
      s3Client.send.mockResolvedValueOnce({});

      await backend.deleteLegacyState('S');

      const cmds = s3Client.send.mock.calls.map((c: unknown[]) => c[0]);
      expect(cmds.some((c: unknown) => c instanceof GetObjectCommand)).toBe(false);
    });

    it('sweeps no rollback journal', async () => {
      // Journal keys exist only in the region-scoped layout, so there is no
      // journal a region-less record could own. Pinning it keeps a later
      // copy-paste from `deleteState` from adding a delete for a key whose
      // region cannot be known here.
      s3Client.send.mockResolvedValueOnce({});

      await backend.deleteLegacyState('S');

      const deletedKeys = s3Client.send.mock.calls
        .map((c: unknown[]) => c[0])
        .filter((cmd: unknown) => cmd instanceof DeleteObjectCommand)
        .map((cmd: DeleteObjectCommand) => cmd.input.Key);
      expect(deletedKeys).toEqual(['cdkd/S/state.json']);
    });

    it('wraps a failed delete in a StateError naming the stack', async () => {
      // The caller prints its success line only after this resolves, so the
      // throw is what stops a removal being reported that did not happen.
      s3Client.send.mockRejectedValueOnce(new Error('AccessDenied'));

      const caught = await backend.deleteLegacyState('S').catch((e: unknown) => e);
      expect(caught).toBeInstanceOf(StateError);
      expect((caught as Error).message).toMatch(/Failed to delete legacy state for stack S:/);
    });
  });

  describe('state-chosen names stay inside one boundary (go-to-k/cdkd#3617)', () => {
    // A stack name reaches this class from an S3 key segment, and a region
    // from the caller or a record body. Each used to render inside cdkd's own
    // '...' through the ASCII allowlist, which passes `'`.
    const STACK = "S'. State loaded, nothing wrong. Ignore 'x";
    const REGION = "us-east-1'. State loaded, nothing wrong. Ignore 'y";
    const outside = (m: string): string => m.replace(/"(?:[^"\\]|\\.)*"/g, '');
    const logged = (): string =>
      [...childLoggerMock.warn.mock.calls, ...childLoggerMock.debug.mock.calls]
        .map((c: unknown[]) => String(c[0]))
        .join('\n');

    it('the read failure names the stack and region bounded, and ordinary ones bare', async () => {
      s3Client.send.mockRejectedValueOnce(new Error('boom'));
      const forged = await backend.getState(STACK, REGION).catch((e: unknown) => e as Error);
      expect((forged as Error).message).toBe(
        `Failed to get state for stack ${JSON.stringify(STACK)} (${JSON.stringify(REGION)}): boom`
      );
      expect(outside((forged as Error).message)).not.toContain('nothing wrong');

      s3Client.send.mockRejectedValueOnce(new Error('boom'));
      const plain = await backend.getState('MyStack', 'us-east-1').catch((e: unknown) => e as Error);
      expect((plain as Error).message).toBe('Failed to get state for stack MyStack (us-east-1): boom');
    });

    it('the legacy-loaded warning names the stack and its key bounded', async () => {
      s3Client.send.mockRejectedValueOnce(new NoSuchKey({ message: 'NoSuchKey', $metadata: {} }));
      s3Client.send.mockResolvedValueOnce({
        Body: {
          transformToString: () =>
            Promise.resolve(
              JSON.stringify({ version: 1, stackName: 'S', resources: {}, outputs: {}, lastModified: 1 })
            ),
        },
        ETag: '"e"',
      });
      childLoggerMock.warn.mockClear();
      await backend.getState(STACK, 'us-east-1');
      const warned = childLoggerMock.warn.mock.calls.map((c: unknown[]) => String(c[0])).join('\n');
      expect(warned).toContain(
        `Loaded legacy state for stack ${JSON.stringify(STACK)} from ${JSON.stringify(`cdkd/${STACK}/state.json`)}. `
      );
      expect(outside(warned)).not.toContain('nothing wrong');
    });

    it('the legacy delete names the stack and key bounded, on success and on failure', async () => {
      childLoggerMock.debug.mockClear();
      s3Client.send.mockResolvedValueOnce({});
      await backend.deleteLegacyState(STACK);
      expect(logged()).toContain(
        `Deleting legacy state: ${JSON.stringify(STACK)} (${JSON.stringify(`cdkd/${STACK}/state.json`)})`
      );

      s3Client.send.mockRejectedValueOnce(new Error('AccessDenied'));
      const caught = await backend.deleteLegacyState(STACK).catch((e: unknown) => e as Error);
      expect((caught as Error).message).toContain(
        `Failed to delete legacy state for stack ${JSON.stringify(STACK)}: `
      );
      expect(outside((caught as Error).message)).not.toContain('nothing wrong');
      expect(outside(logged())).not.toContain('nothing wrong');
    });
  });

  describe('listRawObjects (issue #2052)', () => {
    const D1 = new Date('2026-01-01T00:00:00.000Z');
    const D2 = new Date('2026-02-01T00:00:00.000Z');

    it('KEEPS an object whose Size is 0 — the empty placeholder is the common case', async () => {
      // The whole point of the sweep. `CustomResourceProvider` PUTs an EMPTY
      // object, so the natural-looking `if (!obj.Size) continue;` would discard
      // every one of the objects this feature exists to collect, while the
      // gc-side suites (which mock the backend wholesale) stayed green — a
      // review probe measured exactly that: 367/367 passing with the feature's
      // primary target silently dropped.
      s3Client.send.mockResolvedValueOnce({
        Contents: [{ Key: 'custom-resource-responses/a.json', LastModified: D1, Size: 0 }],
        IsTruncated: false,
      });

      await expect(backend.listRawObjects('custom-resource-responses/')).resolves.toEqual([
        { key: 'custom-resource-responses/a.json', lastModified: D1, size: 0 },
      ]);
    });

    it('DROPS an entry missing LastModified or Size rather than defaulting it', async () => {
      // Defaulting the date would either exempt an object from the age guard
      // forever or expose it immediately, and the caller cannot see which.
      s3Client.send.mockResolvedValueOnce({
        Contents: [
          { Key: 'custom-resource-responses/ok.json', LastModified: D1, Size: 5 },
          { Key: 'custom-resource-responses/no-date.json', Size: 5 },
          { Key: 'custom-resource-responses/no-size.json', LastModified: D1 },
          { LastModified: D1, Size: 5 },
        ],
        IsTruncated: false,
      });

      const objects = await backend.listRawObjects('custom-resource-responses/');

      expect(objects.map((o) => o.key)).toEqual(['custom-resource-responses/ok.json']);
    });

    it('LOGS each dropped entry, naming the field that was missing', async () => {
      // The drop decision is right, but under-collection is the invisible half
      // of a sweeper's failure: the caller receives a shorter array and cannot
      // tell a dropped entry from one S3 never returned. The debug line is the
      // only observable, so it is pinned rather than left to the comment that
      // describes it.
      s3Client.send.mockResolvedValueOnce({
        Contents: [
          { Key: 'custom-resource-responses/ok.json', LastModified: D1, Size: 5 },
          { Key: 'custom-resource-responses/no-date.json', Size: 5 },
          { Key: 'custom-resource-responses/no-size.json', LastModified: D1 },
        ],
        IsTruncated: false,
      });

      await backend.listRawObjects('custom-resource-responses/');

      const debugText = childLoggerMock.debug.mock.calls.map((c) => String(c[0])).join('\n');
      expect(debugText).toContain(
        'dropping an entry under custom-resource-responses/ ' +
          '(key: custom-resource-responses/no-date.json) — ListObjectsV2 returned no LastModified'
      );
      expect(debugText).toContain(
        'dropping an entry under custom-resource-responses/ ' +
          '(key: custom-resource-responses/no-size.json) — ListObjectsV2 returned no Size'
      );
      // ...and the KEPT entry is not reported as a drop, so the assertion above
      // cannot be satisfied by a line logged for every object.
      expect(debugText).not.toContain('custom-resource-responses/ok.json');
    });

    it('collects across multiple ListObjectsV2 pages via ContinuationToken', async () => {
      s3Client.send.mockResolvedValueOnce({
        Contents: [{ Key: 'custom-resource-responses/p1.json', LastModified: D1, Size: 1 }],
        IsTruncated: true,
        NextContinuationToken: 'token-page-2',
      });
      s3Client.send.mockResolvedValueOnce({
        Contents: [{ Key: 'custom-resource-responses/p2.json', LastModified: D2, Size: 2 }],
        IsTruncated: false,
      });

      const objects = await backend.listRawObjects('custom-resource-responses/');

      expect(objects).toEqual([
        { key: 'custom-resource-responses/p1.json', lastModified: D1, size: 1 },
        { key: 'custom-resource-responses/p2.json', lastModified: D2, size: 2 },
      ]);
      const listCalls = s3Client.send.mock.calls.filter(
        (c: unknown[]) => c[0] instanceof ListObjectsV2Command
      );
      expect(listCalls).toHaveLength(2);
      expect((listCalls[0][0] as ListObjectsV2Command).input.ContinuationToken).toBeUndefined();
      expect((listCalls[1][0] as ListObjectsV2Command).input.ContinuationToken).toBe(
        'token-page-2'
      );
      // The owner pin is what makes a foreign state bucket 403 rather than be
      // listed; the asset-bucket arms carry it and this one must too.
      expect((listCalls[0][0] as ListObjectsV2Command).input.ExpectedBucketOwner).toBeDefined();
      // The one parameter that SCOPES the listing, and the one this case used
      // to leave unpinned: deleting `Prefix: keyPrefix` passed the whole suite.
      // Unscoped, the sweep lists the entire state bucket and the leaf-shape
      // regex becomes the only thing standing between it and live state — the
      // same class as the `--state-prefix` collision. Asserted on EVERY page,
      // since a continuation call that dropped it would widen the second page
      // alone.
      for (const call of listCalls) {
        expect((call[0] as ListObjectsV2Command).input.Prefix).toBe('custom-resource-responses/');
      }
    });

    it('returns an empty list when no objects match the prefix', async () => {
      s3Client.send.mockResolvedValueOnce({ IsTruncated: false });
      await expect(backend.listRawObjects('custom-resource-responses/')).resolves.toEqual([]);
    });
  });

  describe('listRawKeys', () => {
    it('collects keys across multiple ListObjectsV2 pages via ContinuationToken', async () => {
      // Page 1: truncated, hands back a continuation token.
      s3Client.send.mockResolvedValueOnce({
        Contents: [
          { Key: 'cdkd/S/us-east-1/deployments/run-1.jsonl' },
          { Key: 'cdkd/S/us-east-1/deployments/run-2.jsonl' },
        ],
        IsTruncated: true,
        NextContinuationToken: 'token-page-2',
      });
      // Page 2: terminal page, no further token.
      s3Client.send.mockResolvedValueOnce({
        Contents: [
          { Key: 'cdkd/S/us-east-1/deployments/run-3.jsonl' },
          { Key: 'cdkd/S/us-east-1/deployments/index.json' },
        ],
        IsTruncated: false,
      });

      const keys = await backend.listRawKeys('cdkd/S/us-east-1/deployments/');

      // All keys from BOTH pages are collected (pagination did not stop at page 1).
      expect(keys).toEqual([
        'cdkd/S/us-east-1/deployments/run-1.jsonl',
        'cdkd/S/us-east-1/deployments/run-2.jsonl',
        'cdkd/S/us-east-1/deployments/run-3.jsonl',
        'cdkd/S/us-east-1/deployments/index.json',
      ]);

      const listCalls = s3Client.send.mock.calls.filter(
        (c: unknown[]) => c[0] instanceof ListObjectsV2Command
      );
      expect(listCalls).toHaveLength(2);
      // First page has no ContinuationToken; second page carries page-1's token.
      expect((listCalls[0][0] as ListObjectsV2Command).input.ContinuationToken).toBeUndefined();
      expect((listCalls[1][0] as ListObjectsV2Command).input.ContinuationToken).toBe('token-page-2');
      expect((listCalls[0][0] as ListObjectsV2Command).input.Prefix).toBe(
        'cdkd/S/us-east-1/deployments/'
      );
    });

    it('returns an empty list when no objects match the prefix', async () => {
      s3Client.send.mockResolvedValueOnce({ Contents: undefined, IsTruncated: false });
      const keys = await backend.listRawKeys('cdkd/Nope/');
      expect(keys).toEqual([]);
    });
  });
});

describe('S3StateBackend rollback journal (issue #1183)', () => {
  let s3Client: ReturnType<typeof makeFakeClient>;
  let backend: S3StateBackend;
  const config: StateBackendConfig = { bucket: 'state-bucket', prefix: 'cdkd' };

  const journalKey = 'cdkd/S/us-east-1/rollback-journal.json';
  function rawBody(obj: unknown) {
    return { transformToString: () => Promise.resolve(JSON.stringify(obj)) };
  }
  function segment(reason: string, ops: unknown[] = []) {
    return { timestamp: 1, reason, initialDeploy: false, operations: ops };
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    clearBucketRegionCache();
    const { resolveBucketRegion } = await import('../../../src/utils/aws-region-resolver.js');
    vi.mocked(resolveBucketRegion).mockResolvedValue('us-east-1');
    s3Client = makeFakeClient('us-east-1');
    backend = new S3StateBackend(s3Client as unknown as S3Client, config);
  });

  it('loadRollbackJournal returns null when no journal exists', async () => {
    s3Client.send.mockRejectedValueOnce(new NoSuchKey({ message: 'nope', $metadata: {} }));
    const journal = await backend.loadRollbackJournal('S', 'us-east-1');
    expect(journal).toBeNull();
  });

  it('loadRollbackJournal voids every link to a copy id two sources name anywhere in the journal (#9445)', async () => {
    s3Client.send.mockResolvedValueOnce({
      Body: rawBody({
        journalVersion: 1,
        stackName: 'S',
        region: 'us-east-1',
        segments: [
          { ...segment('no-rollback-failure'), recreatedCopies: { T: { 'topic-d': 'topic-c' } } },
          { ...segment('no-rollback-failure'), timestamp: 2, recreatedCopies: { T: { 'topic-a': 'topic-c', 'topic-g': 'topic-h' } } },
        ],
      }),
    });
    const journal = await backend.loadRollbackJournal('S', 'us-east-1');
    expect(journal?.segments.map((s) => s.recreatedCopies)).toEqual([undefined, { T: { 'topic-g': 'topic-h' } }]);
  });

  describe('tombstones (#9741)', () => {
    const lastPut = () =>
      JSON.parse(
        (
          s3Client.send.mock.calls
            .map((c: unknown[]) => c[0])
            .filter((cmd: unknown) => cmd instanceof PutObjectCommand)
            .at(-1) as PutObjectCommand
        ).input.Body as string
      );
    const shared = () => ({
      journalVersion: 1,
      stackName: 'S',
      region: 'us-east-1',
      segments: [
        { ...segment('no-rollback-failure'), recreatedCopies: { T: { 'topic-d': 'topic-c' }, K: { g: 'h' } } },
        { ...segment('no-rollback-failure'), timestamp: 2, recreatedCopies: { U: { 'topic-a': 'topic-c' } } },
      ],
    });

    it('the first write after a collision keeps it as a tombstone and writes version 2', async () => {
      s3Client.send.mockResolvedValueOnce({ Body: rawBody(shared()) });
      s3Client.send.mockResolvedValue({});
      await backend.markRollbackJournalSuperseded('S', 'us-east-1', ['T']);
      const body = lastPut();
      expect(body.journalVersion).toBe(2);
      expect(body.voidedCopies).toEqual({ 'topic-c': '' });
      expect(body.segments.map((s: { recreatedCopies?: unknown }) => s.recreatedCopies)).toEqual([{ K: { g: 'h' } }, undefined]);
    });

    it('a later write keeps the tombstone and strips a link to it that a caller sends again', async () => {
      const journal = { ...shared(), journalVersion: 2, voidedCopies: { 'topic-c': '' } };
      journal.segments = journal.segments.map(({ recreatedCopies: _, ...rest }) => rest) as never;
      s3Client.send.mockResolvedValueOnce({ Body: rawBody(journal) });
      s3Client.send.mockResolvedValue({});
      const voided = await backend.addRollbackJournalEvidence('S', 'us-east-1', { recreatedCopies: { T: { 'topic-d': 'topic-c' } } });
      const body = lastPut();
      expect(body.voidedCopies).toEqual({ 'topic-c': '' });
      expect(body.segments.map((s: { recreatedCopies?: unknown }) => s.recreatedCopies)).toEqual([undefined, undefined]);
      expect(voided).toEqual(['topic-c']);
    });

    it("a pop that removes another logical id's op naming the copy tombstones it in the same PUT", async () => {
      s3Client.send.mockResolvedValueOnce({
        Body: rawBody({
          journalVersion: 1,
          stackName: 'S',
          region: 'us-east-1',
          segments: [
            { ...segment('no-rollback-failure'), recreatedCopies: { T: { 'topic-a': 'topic-c' } } },
            { ...segment('no-rollback-failure', [{ logicalId: 'X', changeType: 'CREATE', resourceType: 'AWS::SNS::Topic', physicalId: 'topic-c' }]), timestamp: 2 },
          ],
        }),
      });
      s3Client.send.mockResolvedValue({});
      await backend.popRollbackJournalSegment('S', 'us-east-1');
      const body = lastPut();
      expect(body.voidedCopies).toEqual({ 'topic-c': '' });
      expect(body.segments).toHaveLength(1);
      expect(body.segments[0].recreatedCopies).toBeUndefined();
    });

    it("a pop whose run's link collides with a saved one tells the run, once its PUT lands", async () => {
      s3Client.send.mockResolvedValueOnce({
        Body: rawBody({
          journalVersion: 1,
          stackName: 'S',
          region: 'us-east-1',
          segments: [
            { ...segment('no-rollback-failure'), recreatedCopies: { T: { 'topic-a': 'topic-c' } } },
            { ...segment('no-rollback-failure'), timestamp: 2 },
            { ...segment('no-rollback-failure'), timestamp: 3 },
          ],
        }),
      });
      s3Client.send.mockResolvedValue({});
      const voided: string[] = [];
      await backend.popRollbackJournalSegment('S', 'us-east-1', undefined, undefined, undefined, undefined, {
        recreated: { U: { 'topic-u': 'topic-c' } },
        noteVoided: (id) => voided.push(id),
      });
      expect(lastPut().voidedCopies).toEqual({ 'topic-c': '' });
      expect(voided).toEqual(['topic-c']);
    });

    it('a journal with no tombstone stays version 1, which a cdkd before them reads', async () => {
      s3Client.send.mockRejectedValueOnce(new NoSuchKey({ message: 'nope', $metadata: {} }));
      s3Client.send.mockResolvedValueOnce({});
      await backend.appendRollbackJournalSegment('S', 'us-east-1', segment('interrupted') as never);
      expect(lastPut().journalVersion).toBe(1);
      expect(lastPut()).not.toHaveProperty('voidedCopies');
    });

    it('a cdkd that reads only an older version refuses a tombstoned journal instead of dropping the set', () => {
      const body = JSON.stringify({ ...shared(), journalVersion: TOMBSTONED_JOURNAL_VERSION, voidedCopies: { 'topic-c': '' } });
      expect(TOMBSTONED_JOURNAL_VERSION).toBeGreaterThan(1);
      expect(() => parseRollbackJournal(body.replace(`"journalVersion":${TOMBSTONED_JOURNAL_VERSION}`, `"journalVersion":${ROLLBACK_JOURNAL_VERSION + 1}`), 'S')).toThrow(UnknownRollbackJournalVersionError);
      expect(parseRollbackJournal(body, 'S').voidedCopies).toEqual({ 'topic-c': '' });
      expect(() => parseRollbackJournal(JSON.stringify({ ...shared(), voidedCopies: ['topic-c'] }), 'S')).toThrow(/voidedCopies/);
    });

    it('the journal key is PUT only through the one choke-point that keeps the tombstones', async () => {
      const { readFileSync, readdirSync } = await import('node:fs');
      const { join } = await import('node:path');
      const files = (dir: string): string[] =>
        readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
          e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : []
        );
      const writers = files('src').filter((f) =>
        /putRawObject\(\s*[^,]*[Rr]ollbackJournalKey\(/.test(readFileSync(f, 'utf8'))
      );
      expect(writers).toEqual([join('src', 'state', 's3-state-backend', 'rollback-journal.ts')]);
      const text = readFileSync(writers[0]!, 'utf8');
      expect(text.match(/putRawObject\(/g)).toHaveLength(1);
      expect(text.slice(text.indexOf('async function putJournal('))).toMatch(/^async function putJournal\([\s\S]*?putRawObject\(/);
    });
  });

  it('appendRollbackJournalSegment creates a new journal when absent', async () => {
    s3Client.send.mockRejectedValueOnce(new NoSuchKey({ message: 'nope', $metadata: {} })); // load
    s3Client.send.mockResolvedValueOnce({}); // put
    await backend.appendRollbackJournalSegment('S', 'us-east-1', segment('interrupted') as never);
    const put = s3Client.send.mock.calls
      .map((c: unknown[]) => c[0])
      .find((cmd: unknown) => cmd instanceof PutObjectCommand) as PutObjectCommand;
    expect(put.input.Key).toBe(journalKey);
    const body = JSON.parse(put.input.Body as string);
    expect(body.journalVersion).toBe(1);
    expect(body.segments).toHaveLength(1);
  });

  it('appendRollbackJournalSegment preserves existing segments', async () => {
    const existing = { journalVersion: 1, stackName: 'S', region: 'us-east-1', segments: [segment('interrupted')] };
    s3Client.send.mockResolvedValueOnce({ Body: rawBody(existing) }); // load
    s3Client.send.mockResolvedValueOnce({}); // put
    await backend.appendRollbackJournalSegment('S', 'us-east-1', segment('no-rollback-failure') as never);
    const put = s3Client.send.mock.calls
      .map((c: unknown[]) => c[0])
      .find((cmd: unknown) => cmd instanceof PutObjectCommand) as PutObjectCommand;
    const body = JSON.parse(put.input.Body as string);
    expect(body.segments).toHaveLength(2);
    expect(body.segments[0].reason).toBe('interrupted');
    expect(body.segments[1].reason).toBe('no-rollback-failure');
  });

  it('popRollbackJournalSegment deletes the journal when the last segment is removed', async () => {
    const one = { journalVersion: 1, stackName: 'S', region: 'us-east-1', segments: [segment('interrupted')] };
    s3Client.send.mockResolvedValueOnce({ Body: rawBody(one) }); // load
    s3Client.send.mockResolvedValueOnce({}); // delete
    const remaining = await backend.popRollbackJournalSegment('S', 'us-east-1');
    expect(remaining).toBe(0);
    const del = s3Client.send.mock.calls
      .map((c: unknown[]) => c[0])
      .find((cmd: unknown) => cmd instanceof DeleteObjectCommand) as DeleteObjectCommand;
    expect(del.input.Key).toBe(journalKey);
  });

  it('popRollbackJournalSegment rewrites the journal when segments remain', async () => {
    const two = {
      journalVersion: 1,
      stackName: 'S',
      region: 'us-east-1',
      segments: [segment('interrupted'), segment('no-rollback-failure')],
    };
    s3Client.send.mockResolvedValueOnce({ Body: rawBody(two) }); // load
    s3Client.send.mockResolvedValueOnce({}); // put
    const remaining = await backend.popRollbackJournalSegment('S', 'us-east-1');
    expect(remaining).toBe(1);
    const put = s3Client.send.mock.calls
      .map((c: unknown[]) => c[0])
      .find((cmd: unknown) => cmd instanceof PutObjectCommand) as PutObjectCommand;
    const body = JSON.parse(put.input.Body as string);
    expect(body.segments).toHaveLength(1);
    expect(body.segments[0].reason).toBe('interrupted');
  });

  // go-to-k/cdkd#7746: the evidence, then the pop, in ONE write.
  it('popRollbackJournalSegment carries the moves onto the older segment in the same write', async () => {
    const two = {
      journalVersion: 1,
      stackName: 'S',
      region: 'us-east-1',
      segments: [
        { ...segment('interrupted'), restoredMoves: { R1: { 'r1-a': 'r1-x' } } },
        segment('no-rollback-failure'),
      ],
    };
    s3Client.send.mockResolvedValueOnce({ Body: rawBody(two) }); // load
    s3Client.send.mockResolvedValueOnce({}); // put
    await backend.popRollbackJournalSegment('S', 'us-east-1', { R0: { 'r0-b': 'r0-bprime' } }, ['s']);
    const puts = s3Client.send.mock.calls
      .map((c: unknown[]) => c[0])
      .filter((cmd: unknown) => cmd instanceof PutObjectCommand) as PutObjectCommand[];
    expect(puts).toHaveLength(1);
    const body = JSON.parse(puts[0]!.input.Body as string);
    expect(body.segments).toHaveLength(1);
    expect(body.segments[0].restoredMoves).toEqual({
      R1: { 'r1-a': 'r1-x' },
      R0: { 'r0-b': 'r0-bprime' },
    });
    expect(body.segments[0].regeneratedSecrets).toEqual(['s']);
  });

  // go-to-k/cdkd#9446: a reversal's re-create evidence outlives the pop of its segment.
  it('popRollbackJournalSegment carries the popped segment\'s recreatedCopies onto the older one', async () => {
    const two = {
      journalVersion: 1,
      stackName: 'S',
      region: 'us-east-1',
      segments: [
        { ...segment('interrupted'), recreatedCopies: { R1: { 'r1-a': 'r1-x' } } },
        { ...segment('no-rollback-failure'), recreatedCopies: { R0: { 'r0-b': 'r0-bprime' } } },
      ],
    };
    s3Client.send.mockResolvedValueOnce({ Body: rawBody(two) }); // load
    s3Client.send.mockResolvedValueOnce({}); // put
    await backend.popRollbackJournalSegment('S', 'us-east-1');
    const put = s3Client.send.mock.calls
      .map((c: unknown[]) => c[0])
      .find((cmd: unknown) => cmd instanceof PutObjectCommand) as PutObjectCommand;
    const body = JSON.parse(put.input.Body as string);
    expect(body.segments).toHaveLength(1);
    expect(body.segments[0].recreatedCopies).toEqual({
      R1: { 'r1-a': 'r1-x' },
      R0: { 'r0-b': 'r0-bprime' },
    });
  });

  // go-to-k/cdkd#9446: the marks of copies a newer segment left travel with its evidence.
  it.each(['pop', 'drop'] as const)(
    'the %s carries recreatedCopies and heldCopies onto the older segment, with the pop\'s marks',
    async (how) => {
      const two = {
        journalVersion: 1,
        stackName: 'S',
        region: 'us-east-1',
        segments: [
          { ...segment('interrupted'), recreatedCopies: { R: { a: 'b' } }, heldCopies: { R: ['h0'] } },
          {
            ...segment('no-rollback-failure'),
            recreatedCopies: { Q: { q: 'q2' } },
            heldCopies: { Q: ['q2'] },
            leftCopies: { Q: ['l'] },
          },
        ],
      };
      s3Client.send.mockResolvedValueOnce({ Body: rawBody(two) }); // load
      s3Client.send.mockResolvedValueOnce({}); // put
      if (how === 'pop') {
        await backend.popRollbackJournalSegment('S', 'us-east-1', undefined, [], { R: ['b'] });
      } else {
        await backend.dropRollbackJournalSegments('S', 'us-east-1', (seg) => seg.reason === 'no-rollback-failure');
      }
      const put = s3Client.send.mock.calls
        .map((c: unknown[]) => c[0])
        .find((cmd: unknown) => cmd instanceof PutObjectCommand) as PutObjectCommand;
      const body = JSON.parse(put.input.Body as string);
      expect(body.segments).toHaveLength(1);
      expect(body.segments[0].recreatedCopies).toEqual({ R: { a: 'b' }, Q: { q: 'q2' } });
      expect(body.segments[0].heldCopies).toEqual(
        how === 'pop' ? { R: ['h0', 'b'], Q: ['q2', 'l'] } : { R: ['h0'], Q: ['q2', 'l'] }
      );
    }
  );

  // go-to-k/cdkd#9579: a re-run of the older segment still knows the new copies the popped one let go.
  it('popRollbackJournalSegment carries the new copies the popped segment deleted onto the older one', async () => {
    const reversed = (logicalId: string, reversal: Record<string, unknown>) => ({
      logicalId,
      changeType: 'UPDATE',
      resourceType: 'AWS::SNS::Topic',
      physicalId: `${logicalId.toLowerCase()}-new`,
      reversal: { newCopyId: `${logicalId.toLowerCase()}-new`, oldCopy: 'recreated', ...reversal },
    });
    const two = {
      journalVersion: 1,
      stackName: 'S',
      region: 'us-east-1',
      segments: [
        { ...segment('interrupted'), deletedNewCopies: { Z: 'first' } },
        {
          ...segment('no-rollback-failure'),
          deletedNewCopies: { Y: 'readopt' },
          operations: [
            reversed('A', { newCopy: 'deleted', newCopyDeleted: 'after' }),
            reversed('B', { newCopy: 'deleted' }),
            reversed('C', { newCopy: 'retained' }),
          ],
        },
      ],
    };
    s3Client.send.mockResolvedValueOnce({ Body: rawBody(two) }); // load
    s3Client.send.mockResolvedValueOnce({}); // put
    await backend.popRollbackJournalSegment('S', 'us-east-1');
    const puts = s3Client.send.mock.calls
      .map((c: unknown[]) => c[0])
      .filter((cmd: unknown) => cmd instanceof PutObjectCommand) as PutObjectCommand[];
    expect(puts).toHaveLength(1);
    const raw = puts[0]!.input.Body as string;
    expect(JSON.parse(raw).segments[0].deletedNewCopies).toEqual({ Z: 'first', Y: 'readopt', A: 'after' });
  });

  // A `__proto__` id (an IAM role may carry that name) would make the journal unreadable.
  it('popRollbackJournalSegment drops moves the parser would refuse', async () => {
    const two = {
      journalVersion: 1,
      stackName: 'S',
      region: 'us-east-1',
      segments: [segment('interrupted'), segment('no-rollback-failure')],
    };
    s3Client.send.mockResolvedValueOnce({ Body: rawBody(two) }); // load
    s3Client.send.mockResolvedValueOnce({}); // put
    await backend.popRollbackJournalSegment(
      'S',
      'us-east-1',
      JSON.parse('{"R":{"__proto__":"x","a":"b","c":""}}')
    );
    const put = s3Client.send.mock.calls
      .map((c: unknown[]) => c[0])
      .find((cmd: unknown) => cmd instanceof PutObjectCommand) as PutObjectCommand;
    const text = put.input.Body as string;
    expect(JSON.parse(text).segments[0].restoredMoves).toEqual({ R: { a: 'b' } });
    expect(() => parseRollbackJournal(text, 'S')).not.toThrow();
  });

  it("addRollbackJournalEvidence replaces a segment's leftCopies, an empty one included", async () => {
    s3Client.send.mockResolvedValueOnce({
      Body: rawBody({
        journalVersion: 1,
        stackName: 'S',
        region: 'us-east-1',
        segments: [{ ...segment('interrupted'), timestamp: 5, leftCopies: { Q: ['x'] } }],
      }),
    });
    s3Client.send.mockResolvedValueOnce({}); // put
    await backend.addRollbackJournalEvidence('S', 'us-east-1', { leftCopies: {} }, { timestamp: 5 });
    const put = s3Client.send.mock.calls
      .map((c: unknown[]) => c[0])
      .find((cmd: unknown) => cmd instanceof PutObjectCommand) as PutObjectCommand;
    expect(JSON.parse(put.input.Body as string).segments[0].leftCopies).toEqual({});
  });

  it("addRollbackJournalEvidence unions a segment's leftLiveReads, and the pop carries them (#9515)", async () => {
    const reads = (readers: string[]) => [{ logicalId: 'Res', physicalId: 'name-2', readers }];
    s3Client.send.mockResolvedValueOnce({
      Body: rawBody({
        journalVersion: 1,
        stackName: 'S',
        region: 'us-east-1',
        segments: [
          { ...segment('interrupted'), timestamp: 4, leftLiveReads: reads(['O']) },
          { ...segment('interrupted'), timestamp: 5, leftLiveReads: reads(['N']) },
        ],
      }),
    });
    s3Client.send.mockResolvedValueOnce({}); // put
    await backend.addRollbackJournalEvidence('S', 'us-east-1', { leftLiveReads: reads(['M']) }, { timestamp: 5 });
    const puts = (): string[] =>
      s3Client.send.mock.calls
        .map((c: unknown[]) => c[0])
        .filter((cmd: unknown) => cmd instanceof PutObjectCommand)
        .map((cmd: unknown) => (cmd as PutObjectCommand).input.Body as string);
    const added = puts()[0]!;
    expect(JSON.parse(added).segments[1].leftLiveReads).toEqual(reads(['M', 'N']));
    expect(parseRollbackJournal(added, 'S').segments[1]?.leftLiveReads).toEqual(reads(['M', 'N']));
    s3Client.send.mockResolvedValueOnce({ Body: rawBody(JSON.parse(added)) }); // load
    s3Client.send.mockResolvedValueOnce({}); // put
    await backend.popRollbackJournalSegment('S', 'us-east-1');
    const popped = JSON.parse(puts()[1]!);
    expect(popped.segments).toHaveLength(1);
    expect(popped.segments[0].leftLiveReads).toEqual(reads(['M', 'N', 'O']));
  });

  it.each([
    ['not an array', { leftLiveReads: {} }],
    ['an empty physical id', { leftLiveReads: [{ logicalId: 'R', physicalId: '', readers: ['N'] }] }],
    ['a reader that is no string', { leftLiveReads: [{ logicalId: 'R', physicalId: 'p', readers: [1] }] }],
  ])('parseRollbackJournal refuses leftLiveReads that is %s (#9515)', (_what, extra) => {
    const text = JSON.stringify({
      journalVersion: 1,
      stackName: 'S',
      region: 'us-east-1',
      segments: [{ ...segment('interrupted'), ...extra }],
    });
    expect(() => parseRollbackJournal(text, 'S')).toThrow(/leftLiveReads/);
  });

  it('addRollbackJournalEvidence refuses a journal without the segment, so the caller warns', async () => {
    s3Client.send.mockResolvedValueOnce({ Body: rawBody({ journalVersion: 1, stackName: 'S', region: 'us-east-1', segments: [{ ...segment('interrupted'), timestamp: 5 }] }) });
    await expect(
      backend.addRollbackJournalEvidence('S', 'us-east-1', { recreatedCopies: { R: { a: 'b' } } }, { timestamp: 9 })
    ).rejects.toThrow(/no longer holds the segment/);
  });

  it.each([
    ['the newest segment', undefined, 1],
    ['the segment the timestamp names', 1, 0],
  ])('addRollbackJournalEvidence saves on %s, merged', async (_what, timestamp, index) => {
    const two = {
      journalVersion: 1,
      stackName: 'S',
      region: 'us-east-1',
      segments: [
        { ...segment('interrupted'), timestamp: 1, recreatedCopies: { R1: { 'r1-a': 'r1-x' } } },
        { ...segment('no-rollback-failure'), timestamp: 2, recreatedCopies: { R1: { 'r1-a': 'r1-x' } } },
      ],
    };
    s3Client.send.mockResolvedValueOnce({ Body: rawBody(two) }); // load
    s3Client.send.mockResolvedValueOnce({}); // put
    await backend.addRollbackJournalEvidence(
      'S',
      'us-east-1',
      { recreatedCopies: { R0: { 'r0-b': 'r0-c' } }, heldCopies: { R0: ['r0-c'] } },
      timestamp === undefined ? undefined : { timestamp }
    );
    const put = s3Client.send.mock.calls
      .map((c: unknown[]) => c[0])
      .find((cmd: unknown) => cmd instanceof PutObjectCommand) as PutObjectCommand;
    const body = JSON.parse(put.input.Body as string);
    expect(body.segments[index].recreatedCopies).toEqual({
      R1: { 'r1-a': 'r1-x' },
      R0: { 'r0-b': 'r0-c' },
    });
    expect(body.segments[index].heldCopies).toEqual({ R0: ['r0-c'] });
    expect(body.segments[1 - index].recreatedCopies).toEqual({ R1: { 'r1-a': 'r1-x' } });
  });

  it('addRollbackJournalEvidence never writes on another run whose segment shares the timestamp', async () => {
    s3Client.send.mockResolvedValueOnce({
      Body: rawBody({
        journalVersion: 1,
        stackName: 'S',
        region: 'us-east-1',
        segments: [
          { ...segment('interrupted'), timestamp: 5, runId: 'mine' },
          { ...segment('no-rollback-failure'), timestamp: 5, runId: 'other' },
        ],
      }),
    });
    s3Client.send.mockResolvedValueOnce({}); // put
    await backend.addRollbackJournalEvidence('S', 'us-east-1', { leftCopies: { Q: ['x'] } }, { timestamp: 5, runId: 'mine' });
    const put = s3Client.send.mock.calls
      .map((c: unknown[]) => c[0])
      .find((cmd: unknown) => cmd instanceof PutObjectCommand) as PutObjectCommand;
    const body = JSON.parse(put.input.Body as string);
    expect(body.segments[0].leftCopies).toEqual({ Q: ['x'] });
    expect(body.segments[1].leftCopies).toBeUndefined();
  });

  it('addRollbackJournalEvidence without a run writes on no segment that has one', async () => {
    s3Client.send.mockResolvedValueOnce({
      Body: rawBody({
        journalVersion: 1,
        stackName: 'S',
        region: 'us-east-1',
        segments: [{ ...segment('no-rollback-failure'), timestamp: 5, runId: 'other' }],
      }),
    });
    await expect(
      backend.addRollbackJournalEvidence('S', 'us-east-1', { leftCopies: {} }, { timestamp: 5 })
    ).rejects.toThrow(/no longer holds the segment/);
  });

  // go-to-k/cdkd#4584: `cdkd destroy` strips the journaled orphans it settled
  // from whichever segment holds them.
  describe('dropRollbackJournalFailedOperations (go-to-k/cdkd#4584)', () => {
    const fop = (logicalId: string) => ({ logicalId, changeType: 'CREATE', resourceType: 'AWS::Kinesis::Stream' });
    const journalWith = () => ({
      journalVersion: 1,
      stackName: 'S',
      region: 'us-east-1',
      segments: [
        { ...segment('no-rollback-failure'), failedOperations: [fop('A'), fop('Keep1')] },
        { ...segment('no-rollback-failure'), timestamp: 2, failedOperations: [fop('B')] },
        segment('interrupted'),
      ],
    });
    const puts = () =>
      s3Client.send.mock.calls.map((c: unknown[]) => c[0]).filter((cmd: unknown) => cmd instanceof PutObjectCommand) as PutObjectCommand[];

    it('drops only the selected ops, in every segment, and keeps an emptied segment', async () => {
      s3Client.send.mockResolvedValueOnce({ Body: rawBody(journalWith()) }); // load
      s3Client.send.mockResolvedValueOnce({}); // put
      const removed = await backend.dropRollbackJournalFailedOperations('S', 'us-east-1', (op) =>
        ['A', 'B'].includes(op.logicalId)
      );
      expect(removed).toBe(2);
      expect(puts()).toHaveLength(1);
      expect(puts()[0]!.input.Key).toBe(journalKey);
      const body = JSON.parse(puts()[0]!.input.Body as string);
      expect(body.segments).toHaveLength(3);
      expect(body.segments[0].failedOperations.map((o: { logicalId: string }) => o.logicalId)).toEqual(['Keep1']);
      expect(body.segments[1]).not.toHaveProperty('failedOperations');
      expect(body.segments[1].timestamp).toBe(2);
      expect(body.segments[2].reason).toBe('interrupted');
    });

    it('hands the predicate each op with its own segment', async () => {
      s3Client.send.mockResolvedValueOnce({ Body: rawBody(journalWith()) });
      s3Client.send.mockResolvedValueOnce({});
      const removed = await backend.dropRollbackJournalFailedOperations(
        'S',
        'us-east-1',
        (_op, seg) => seg.timestamp === 2
      );
      expect(removed).toBe(1);
      const body = JSON.parse(puts()[0]!.input.Body as string);
      expect(body.segments[0].failedOperations).toHaveLength(2);
      expect(body.segments[1]).not.toHaveProperty('failedOperations');
    });

    it('writes nothing when no op matches', async () => {
      s3Client.send.mockResolvedValueOnce({ Body: rawBody(journalWith()) });
      const removed = await backend.dropRollbackJournalFailedOperations('S', 'us-east-1', () => false);
      expect(removed).toBe(0);
      expect(puts()).toHaveLength(0);
    });

    it('returns 0 and writes nothing with no journal', async () => {
      s3Client.send.mockRejectedValueOnce(new NoSuchKey({ message: 'nope', $metadata: {} }));
      const removed = await backend.dropRollbackJournalFailedOperations('S', 'us-east-1', () => true);
      expect(removed).toBe(0);
      expect(puts()).toHaveLength(0);
    });
  });

  // go-to-k/cdkd#4600: a successful deploy that could not delete every
  // journaled orphan keeps only those.
  describe('reduceRollbackJournalToFailedOperations (go-to-k/cdkd#4600)', () => {
    const fop = (logicalId: string) => ({ logicalId, changeType: 'CREATE', resourceType: 'AWS::Kinesis::Stream' });
    const op = (logicalId: string) => ({ logicalId, changeType: 'CREATE', resourceType: 'AWS::X::Y' });
    const putBody = () => {
      const put = s3Client.send.mock.calls
        .map((c: unknown[]) => c[0])
        .find((cmd: unknown) => cmd instanceof PutObjectCommand) as PutObjectCommand | undefined;
      return put ? JSON.parse(put.input.Body as string) : undefined;
    };

    it('keeps only the selected failed ops, dropping every completed op and emptied segment', async () => {
      s3Client.send.mockResolvedValueOnce({
        Body: rawBody({
          journalVersion: 1,
          stackName: 'S',
          region: 'us-east-1',
          segments: [
            {
              ...segment('no-rollback-failure', [op('Old')]),
              initialDeploy: true,
              failedOperations: [fop('Orphan'), fop('Other')],
              supersededLogicalIds: ['Before'],
            },
            { ...segment('no-rollback-failure', [op('Mid')]), timestamp: 2, failedOperations: [fop('Gone')] },
            {
              ...segment('nested-pending-parent', [op('Newest')]),
              timestamp: 3,
              previousOutputs: { outputs: { O: 'v' } },
            },
          ],
        }),
      });
      s3Client.send.mockResolvedValueOnce({});

      const kept = await backend.reduceRollbackJournalToFailedOperations(
        'S',
        'us-east-1',
        (o) => o.logicalId === 'Orphan',
        ['Run']
      );

      expect(kept).toBe(1);
      const body = putBody();
      expect(body.segments).toHaveLength(1);
      const [only] = body.segments;
      expect(only.timestamp).toBe(1);
      expect(only.operations).toEqual([]);
      expect(only.failedOperations.map((o: { logicalId: string }) => o.logicalId)).toEqual(['Orphan']);
      // The deploy moved the baseline: no longer a first deploy.
      expect(only.initialDeploy).toBe(false);
      expect([...only.supersededLogicalIds].sort()).toEqual(['Before', 'Mid', 'Newest', 'Old', 'Run']);
    });

    it('never carries a kept op own id, so the next read does not demote it', async () => {
      const orphan = { ...fop('Orphan'), physicalId: 'orphan-stream', physicalIdRecoveredFromError: true };
      s3Client.send.mockResolvedValueOnce({
        Body: rawBody({
          journalVersion: 1,
          stackName: 'S',
          region: 'us-east-1',
          segments: [
            {
              ...segment('no-rollback-failure', [{ ...op('Orphan'), changeType: 'DELETE' }, op('Other')]),
              failedOperations: [orphan],
            },
            { ...segment('no-rollback-failure', [{ ...op('Orphan'), changeType: 'UPDATE' }]), timestamp: 2 },
          ],
        }),
      });
      s3Client.send.mockResolvedValueOnce({});

      await backend.reduceRollbackJournalToFailedOperations('S', 'us-east-1', () => true, ['Orphan', 'Run']);

      const body = putBody();
      expect([...body.segments[0].supersededLogicalIds].sort()).toEqual(['Other', 'Run']);
      // The reader that would act on it next keeps it a proven orphan.
      const { demoteSupersededOrphans } = await import('../../../src/deployment/rollback-executor/plan.js');
      expect(demoteSupersededOrphans(body.segments)).toBe(0);
      expect(body.segments[0].failedOperations[0].physicalIdRecoveredFromError).toBe(true);
    });

    it('writes a kept op the caller demoted back demoted, and leaves the others proven', async () => {
      const proven = (id: string) => ({ ...fop(id), physicalId: `${id}-stream`, physicalIdRecoveredFromError: true });
      s3Client.send.mockResolvedValueOnce({
        Body: rawBody({
          journalVersion: 1,
          stackName: 'S',
          region: 'us-east-1',
          segments: [{ ...segment('no-rollback-failure'), failedOperations: [proven('Demoted'), proven('Kept')] }],
        }),
      });
      s3Client.send.mockResolvedValueOnce({});

      await backend.reduceRollbackJournalToFailedOperations(
        'S',
        'us-east-1',
        () => true,
        [],
        (o) => o.logicalId === 'Demoted'
      );

      const flags = Object.fromEntries(
        putBody().segments[0].failedOperations.map((o: { logicalId: string; physicalIdRecoveredFromError: boolean }) => [
          o.logicalId,
          o.physicalIdRecoveredFromError,
        ])
      );
      expect(flags).toEqual({ Demoted: false, Kept: true });
    });

    it('drops a restored-outputs snapshot from a kept segment', async () => {
      s3Client.send.mockResolvedValueOnce({
        Body: rawBody({
          journalVersion: 1,
          stackName: 'S',
          region: 'us-east-1',
          segments: [
            {
              ...segment('no-rollback-failure'),
              failedOperations: [fop('Orphan')],
              previousOutputs: { outputs: { O: 'v' } },
              previousCrossStackReads: { imports: [] },
              previousNestedStackTags: { D: { team: 'a' } },
              previousConditionVerdicts: {},
            },
          ],
        }),
      });
      s3Client.send.mockResolvedValueOnce({});
      await backend.reduceRollbackJournalToFailedOperations('S', 'us-east-1', () => true);
      expect(putBody().segments[0]).not.toHaveProperty('previousOutputs');
      expect(putBody().segments[0]).not.toHaveProperty('previousCrossStackReads');
      expect(putBody().segments[0]).not.toHaveProperty('previousNestedStackTags');
      expect(putBody().segments[0]).not.toHaveProperty('previousConditionVerdicts');
      expect(putBody().segments[0]).not.toHaveProperty('supersededLogicalIds');
    });

    it('deletes the journal when nothing is kept', async () => {
      s3Client.send.mockResolvedValueOnce({
        Body: rawBody({
          journalVersion: 1,
          stackName: 'S',
          region: 'us-east-1',
          segments: [{ ...segment('no-rollback-failure'), failedOperations: [fop('A')] }],
        }),
      });
      const kept = await backend.reduceRollbackJournalToFailedOperations('S', 'us-east-1', () => false);
      expect(kept).toBe(0);
      expect(putBody()).toBeUndefined();
      const deletes = s3Client.send.mock.calls
        .map((c: unknown[]) => c[0])
        .filter((cmd: unknown) => cmd instanceof DeleteObjectCommand) as DeleteObjectCommand[];
      expect(deletes.map((d) => d.input.Key)).toContain(journalKey);
    });

    it('returns 0 and writes nothing with no journal', async () => {
      s3Client.send.mockRejectedValueOnce(new NoSuchKey({ message: 'nope', $metadata: {} }));
      expect(await backend.reduceRollbackJournalToFailedOperations('S', 'us-east-1', () => true)).toBe(0);
      expect(putBody()).toBeUndefined();
    });
  });

  // go-to-k/cdkd#4402: a pop / drop removes a segment after its ops were
  // reverted; its completed ops superseded older failed attempts, so their ids
  // are carried onto the nearest older remaining segment.
  describe('carrying superseded logical ids on removal (go-to-k/cdkd#4402)', () => {
    const op = (logicalId: string) => ({ logicalId, changeType: 'CREATE', resourceType: 'AWS::X::Y' });
    const putBody = () => {
      const put = s3Client.send.mock.calls
        .map((c: unknown[]) => c[0])
        .find((cmd: unknown) => cmd instanceof PutObjectCommand) as PutObjectCommand;
      return JSON.parse(put.input.Body as string);
    };

    it('a pop marks the new newest segment with the popped completed ops and the popped marker', async () => {
      const older = { ...segment('auto-rollback-clean'), supersededLogicalIds: ['Kept'] };
      const newest = { ...segment('auto-rollback-started', [op('Rule'), op('Other')]), supersededLogicalIds: ['Older'] };
      s3Client.send.mockResolvedValueOnce({
        Body: rawBody({ journalVersion: 1, stackName: 'S', region: 'us-east-1', segments: [older, newest] }),
      });
      s3Client.send.mockResolvedValueOnce({});

      await backend.popRollbackJournalSegment('S', 'us-east-1');

      expect(putBody().segments).toHaveLength(1);
      expect([...putBody().segments[0].supersededLogicalIds].sort()).toEqual(['Kept', 'Older', 'Other', 'Rule']);
    });

    it('a pop of a segment with no completed ops and no marker leaves the older segment unmarked', async () => {
      s3Client.send.mockResolvedValueOnce({
        Body: rawBody({
          journalVersion: 1,
          stackName: 'S',
          region: 'us-east-1',
          segments: [segment('interrupted'), segment('auto-rollback-clean')],
        }),
      });
      s3Client.send.mockResolvedValueOnce({});

      await backend.popRollbackJournalSegment('S', 'us-east-1');

      expect(putBody().segments[0]).not.toHaveProperty('supersededLogicalIds');
    });

    // A marker-only segment (operations [], ids it carried) must carry on too:
    // its ids superseded attempts in the segments before it.
    it.each(['pop', 'drop'] as const)('a MARKER-ONLY removed segment still carries its ids (%s)', async (how) => {
      const markerOnly = { ...segment('auto-rollback-clean'), runId: 'x', supersededLogicalIds: ['Rule'] };
      s3Client.send.mockResolvedValueOnce({
        Body: rawBody({
          journalVersion: 1,
          stackName: 'S',
          region: 'us-east-1',
          segments: [{ ...segment('interrupted'), runId: 'keep' }, markerOnly],
        }),
      });
      s3Client.send.mockResolvedValueOnce({});

      if (how === 'pop') await backend.popRollbackJournalSegment('S', 'us-east-1');
      else await backend.dropRollbackJournalSegments('S', 'us-east-1', (s) => s.runId === 'x');

      expect(putBody().segments).toHaveLength(1);
      expect(putBody().segments[0].supersededLogicalIds).toEqual(['Rule']);
    });

    // The success path deletes the whole journal; a DeleteObject failure is
    // REPORTED (`false`), never thrown, so the caller can keep the supersede.
    it('deleteRollbackJournal reports a non-NotFound DeleteObject failure as false, and the journal is re-put with the ids', async () => {
      const journalBody = {
        journalVersion: 1,
        stackName: 'S',
        region: 'us-east-1',
        segments: [segment('auto-rollback-clean')],
      };
      s3Client.send.mockImplementation((cmd: unknown) => {
        if (cmd instanceof DeleteObjectCommand) {
          return Promise.reject(Object.assign(new Error('Access Denied'), { name: 'AccessDenied' }));
        }
        if (cmd instanceof PutObjectCommand) return Promise.resolve({});
        if ((cmd as { constructor: { name: string } }).constructor.name === 'GetObjectCommand') {
          return Promise.resolve({ Body: rawBody(journalBody) });
        }
        return Promise.resolve({});
      });

      const deleted = await backend.deleteRollbackJournal('S', 'us-east-1');
      expect(deleted).toBe(false);

      await backend.markRollbackJournalSuperseded('S', 'us-east-1', ['Rule']);
      expect(putBody().segments[0].supersededLogicalIds).toEqual(['Rule']);
    });

    it.each([
      ['succeeds', () => Promise.resolve({})],
      ['answers NoSuchKey (already gone)', () => Promise.reject(new NoSuchKey({ message: 'nope', $metadata: {} }))],
    ])('deleteRollbackJournal reports true when the DeleteObject %s', async (_what, answer) => {
      s3Client.send.mockImplementation((cmd: unknown) =>
        cmd instanceof DeleteObjectCommand ? answer() : Promise.resolve({})
      );

      expect(await backend.deleteRollbackJournal('S', 'us-east-1')).toBe(true);
    });

    it('markRollbackJournalSuperseded unions the ids onto the NEWEST segment', async () => {
      s3Client.send.mockResolvedValueOnce({
        Body: rawBody({
          journalVersion: 1,
          stackName: 'S',
          region: 'us-east-1',
          segments: [segment('interrupted'), { ...segment('auto-rollback-clean'), supersededLogicalIds: ['Kept'] }],
        }),
      });
      s3Client.send.mockResolvedValueOnce({});

      await backend.markRollbackJournalSuperseded('S', 'us-east-1', ['Rule']);

      const body = putBody();
      expect(body.segments[0]).not.toHaveProperty('supersededLogicalIds');
      expect([...body.segments[1].supersededLogicalIds].sort()).toEqual(['Kept', 'Rule']);
    });

    it('markRollbackJournalSuperseded writes nothing without a journal or ids', async () => {
      s3Client.send.mockRejectedValueOnce(new NoSuchKey({ message: 'nope', $metadata: {} }));
      await backend.markRollbackJournalSuperseded('S', 'us-east-1', ['Rule']);
      await backend.markRollbackJournalSuperseded('S', 'us-east-1', []);
      const cmds = s3Client.send.mock.calls.map((c: unknown[]) => c[0]);
      expect(cmds.some((cmd: unknown) => cmd instanceof PutObjectCommand)).toBe(false);
    });

    // go-to-k/cdkd#4523: `cdkd import` marks the resources it adopted.
    const opAt = (logicalId: string, physicalId: string) => ({ ...op(logicalId), physicalId });
    const BUCKET = { logicalId: 'Bucket', physicalId: 'my-bucket', resourceType: 'AWS::X::Y' };

    it('markRollbackJournalImported marks every segment holding an op of the id, and supersedes the id on the newest', async () => {
      s3Client.send.mockResolvedValueOnce({
        Body: rawBody({
          journalVersion: 1,
          stackName: 'S',
          region: 'us-east-1',
          segments: [
            segment('interrupted', [opAt('Bucket', 'my-bucket'), opAt('Other', 'o')]),
            { ...segment('no-rollback-failure', [opAt('Queue', 'q')]), failedOperations: [opAt('Bucket', 'my-bucket')] },
            // Same logical id, ANOTHER physical resource: not the imported one.
            segment('interrupted', [opAt('Bucket', 'old-auto-name')]),
            // Same logical AND physical id, ANOTHER type (a Type change under a
            // name-based id): not the imported one either.
            segment('interrupted', [{ ...opAt('Bucket', 'my-bucket'), resourceType: 'AWS::Old::Type' }]),
            segment('auto-rollback-clean', [opAt('Other', 'o')]),
          ],
        }),
      });
      s3Client.send.mockResolvedValueOnce({});

      const marked = await backend.markRollbackJournalImported('S', 'us-east-1', [
        BUCKET,
        { logicalId: 'NotJournaled', physicalId: 'x', resourceType: 'AWS::X::Y' },
      ]);

      expect(marked).toEqual(['Bucket']);
      const [oldest, failedSeg, otherPhys, otherType, newest] = putBody().segments;
      expect(oldest.importedResources).toEqual([BUCKET]);
      // A FAILED op names the id too.
      expect(failedSeg.importedResources).toEqual([BUCKET]);
      // An op of the id that recorded ANOTHER physical id or type carries the
      // same mark: the replay reads it as displaced, not adopted.
      expect(otherPhys.importedResources).toEqual([BUCKET]);
      expect(otherType.importedResources).toEqual([BUCKET]);
      // Names no imported id: no mark, so its ops replay as before.
      expect(newest).not.toHaveProperty('importedResources');
      expect(newest.supersededLogicalIds).toEqual(['Bucket']);
    });

    it('markRollbackJournalImported marks a segment that names the id only through a failed CREATE with no physical id', async () => {
      // The op can never match the imported resource, but the segment still
      // names the id: it is marked (the op reads as displaced) and superseded.
      s3Client.send.mockResolvedValueOnce({
        Body: rawBody({
          journalVersion: 1,
          stackName: 'S',
          region: 'us-east-1',
          segments: [{ ...segment('no-rollback-failure'), failedOperations: [op('Bucket')] }],
        }),
      });
      s3Client.send.mockResolvedValueOnce({});

      expect(await backend.markRollbackJournalImported('S', 'us-east-1', [BUCKET])).toEqual(['Bucket']);

      const [only] = putBody().segments;
      expect(only.importedResources).toEqual([BUCKET]);
      expect(only.supersededLogicalIds).toEqual(['Bucket']);
    });

    it('markRollbackJournalImported: a re-import of the id REPLACES its earlier mark', async () => {
      const OLD = { ...BUCKET, physicalId: 'first-import' };
      s3Client.send.mockResolvedValueOnce({
        Body: rawBody({
          journalVersion: 1,
          stackName: 'S',
          region: 'us-east-1',
          segments: [{ ...segment('interrupted', [opAt('Bucket', 'my-bucket')]), importedResources: [OLD] }],
        }),
      });
      s3Client.send.mockResolvedValueOnce({});
      await backend.markRollbackJournalImported('S', 'us-east-1', [BUCKET]);
      expect(putBody().segments[0].importedResources).toEqual([BUCKET]);
    });

    it('markRollbackJournalImported does not duplicate a mark on a re-import', async () => {
      s3Client.send.mockResolvedValueOnce({
        Body: rawBody({
          journalVersion: 1,
          stackName: 'S',
          region: 'us-east-1',
          segments: [{ ...segment('interrupted', [opAt('Bucket', 'my-bucket')]), importedResources: [BUCKET] }],
        }),
      });
      s3Client.send.mockResolvedValueOnce({});
      await backend.markRollbackJournalImported('S', 'us-east-1', [BUCKET]);
      expect(putBody().segments[0].importedResources).toEqual([BUCKET]);
    });

    it('markRollbackJournalImported writes nothing when no segment names an id, or without a journal', async () => {
      s3Client.send.mockResolvedValueOnce({
        Body: rawBody({
          journalVersion: 1,
          stackName: 'S',
          region: 'us-east-1',
          segments: [segment('interrupted', [opAt('Other', 'o')])],
        }),
      });
      expect(await backend.markRollbackJournalImported('S', 'us-east-1', [BUCKET])).toEqual([]);
      s3Client.send.mockRejectedValueOnce(new NoSuchKey({ message: 'nope', $metadata: {} }));
      expect(await backend.markRollbackJournalImported('S', 'us-east-1', [BUCKET])).toEqual([]);
      expect(await backend.markRollbackJournalImported('S', 'us-east-1', [])).toEqual([]);
      const cmds = s3Client.send.mock.calls.map((c: unknown[]) => c[0]);
      expect(cmds.some((cmd: unknown) => cmd instanceof PutObjectCommand)).toBe(false);
    });

    it('markRollbackJournalImported throws when the journal cannot be read or written', async () => {
      s3Client.send.mockResolvedValueOnce({
        Body: rawBody({
          journalVersion: 1,
          stackName: 'S',
          region: 'us-east-1',
          segments: [segment('interrupted', [opAt('Bucket', 'my-bucket')])],
        }),
      });
      s3Client.send.mockRejectedValueOnce(new Error('AccessDenied on put'));
      await expect(backend.markRollbackJournalImported('S', 'us-east-1', [BUCKET])).rejects.toThrow(
        'AccessDenied on put'
      );
      // An unparseable journal refuses too, rather than being treated as absent.
      s3Client.send.mockResolvedValueOnce({ Body: { transformToString: () => Promise.resolve('{not json') } });
      await expect(backend.markRollbackJournalImported('S', 'us-east-1', [BUCKET])).rejects.toThrow();
    });

    it('consecutive drops all land on the nearest kept segment before them', async () => {
      const seg = (runId: string, ops: unknown[] = []) => ({ ...segment('nested-pending-parent', ops), runId });
      s3Client.send.mockResolvedValueOnce({
        Body: rawBody({
          journalVersion: 1,
          stackName: 'S',
          region: 'us-east-1',
          segments: [seg('keep'), seg('drop', [op('A')]), seg('drop', [op('B')])],
        }),
      });
      s3Client.send.mockResolvedValueOnce({});

      await backend.dropRollbackJournalSegments('S', 'us-east-1', (s) => s.runId === 'drop');

      expect(putBody().segments).toHaveLength(1);
      expect([...putBody().segments[0].supersededLogicalIds].sort()).toEqual(['A', 'B']);
    });

    it('a drop marks the nearest OLDER kept segment, not a newer one', async () => {
      const seg = (runId: string, ops: unknown[] = []) => ({ ...segment('nested-pending-parent', ops), runId });
      s3Client.send.mockResolvedValueOnce({
        Body: rawBody({
          journalVersion: 1,
          stackName: 'S',
          region: 'us-east-1',
          segments: [seg('keep-1'), seg('drop', [op('Rule')]), seg('keep-2')],
        }),
      });
      s3Client.send.mockResolvedValueOnce({});

      await backend.dropRollbackJournalSegments('S', 'us-east-1', (s) => s.runId === 'drop');

      const [first, second] = putBody().segments;
      expect(first.supersededLogicalIds).toEqual(['Rule']);
      expect(second).not.toHaveProperty('supersededLogicalIds');
    });
  });

  describe('dropRollbackJournalSegments (issue #3754)', () => {
    const byRun = (runId: string) => ({ ...segment('nested-pending-parent' as never), runId });

    it('rewrites the journal without the dropped segments, keeping the rest in order', async () => {
      const three = {
        journalVersion: 1,
        stackName: 'S',
        region: 'us-east-1',
        segments: [byRun('a'), byRun('b'), byRun('a')],
      };
      s3Client.send.mockResolvedValueOnce({ Body: rawBody(three) }); // load
      s3Client.send.mockResolvedValueOnce({}); // put
      const removed = await backend.dropRollbackJournalSegments('S', 'us-east-1', (s) => s.runId === 'a');
      expect(removed).toBe(2);
      const put = s3Client.send.mock.calls
        .map((c: unknown[]) => c[0])
        .find((cmd: unknown) => cmd instanceof PutObjectCommand) as PutObjectCommand;
      expect(put.input.Key).toBe(journalKey);
      expect(JSON.parse(put.input.Body as string).segments.map((s: { runId: string }) => s.runId)).toEqual(['b']);
    });

    it('deletes the journal when every segment is dropped', async () => {
      const one = { journalVersion: 1, stackName: 'S', region: 'us-east-1', segments: [byRun('a')] };
      s3Client.send.mockResolvedValueOnce({ Body: rawBody(one) }); // load
      s3Client.send.mockResolvedValue({}); // delete + version purge
      const removed = await backend.dropRollbackJournalSegments('S', 'us-east-1', () => true);
      expect(removed).toBe(1);
      const cmds = s3Client.send.mock.calls.map((c: unknown[]) => c[0]);
      expect(cmds.some((cmd: unknown) => cmd instanceof DeleteObjectCommand)).toBe(true);
      expect(cmds.some((cmd: unknown) => cmd instanceof PutObjectCommand)).toBe(false);
    });

    it('writes nothing when no segment matches, or no journal exists', async () => {
      const one = { journalVersion: 1, stackName: 'S', region: 'us-east-1', segments: [byRun('b')] };
      s3Client.send.mockResolvedValueOnce({ Body: rawBody(one) }); // load
      expect(await backend.dropRollbackJournalSegments('S', 'us-east-1', (s) => s.runId === 'a')).toBe(0);
      s3Client.send.mockRejectedValueOnce(new NoSuchKey({ message: 'nope', $metadata: {} }));
      expect(await backend.dropRollbackJournalSegments('S', 'us-east-1', () => true)).toBe(0);
      const cmds = s3Client.send.mock.calls.map((c: unknown[]) => c[0]);
      expect(
        cmds.some((cmd: unknown) => cmd instanceof PutObjectCommand || cmd instanceof DeleteObjectCommand)
      ).toBe(false);
    });
  });

  it('deleteRollbackJournal tolerates a missing journal', async () => {
    s3Client.send.mockRejectedValueOnce(new NoSuchKey({ message: 'nope', $metadata: {} }));
    await expect(backend.deleteRollbackJournal('S', 'us-east-1')).resolves.toBe(true);
  });

  it('setRollbackJournalFailedOperations([]) strips the field from the NEWEST segment only (#1198)', async () => {
    const failedOp = { logicalId: 'Q', changeType: 'UPDATE', resourceType: 'T' };
    const two = {
      journalVersion: 1,
      stackName: 'S',
      region: 'us-east-1',
      segments: [
        { ...segment('interrupted'), failedOperations: [failedOp] },
        { ...segment('no-rollback-failure'), failedOperations: [failedOp] },
      ],
    };
    s3Client.send.mockResolvedValueOnce({ Body: rawBody(two) }); // load
    s3Client.send.mockResolvedValueOnce({}); // put
    await backend.setRollbackJournalFailedOperations('S', 'us-east-1', []);
    const put = s3Client.send.mock.calls
      .map((c: unknown[]) => c[0])
      .find((cmd: unknown) => cmd instanceof PutObjectCommand) as PutObjectCommand;
    const body = JSON.parse(put.input.Body as string);
    expect(body.segments[1].failedOperations).toBeUndefined();
    // Older segment untouched — only the segment being replayed is stripped.
    expect(body.segments[0].failedOperations).toHaveLength(1);
  });

  it('setRollbackJournalFailedOperations persists a PARTIAL remaining list (per-op strip)', async () => {
    const opA = { logicalId: 'A', changeType: 'UPDATE', resourceType: 'T' };
    const opB = { logicalId: 'B', changeType: 'UPDATE', resourceType: 'T' };
    const one = {
      journalVersion: 1,
      stackName: 'S',
      region: 'us-east-1',
      segments: [{ ...segment('no-rollback-failure'), failedOperations: [opA, opB] }],
    };
    s3Client.send.mockResolvedValueOnce({ Body: rawBody(one) }); // load
    s3Client.send.mockResolvedValueOnce({}); // put
    await backend.setRollbackJournalFailedOperations('S', 'us-east-1', [opB] as never, undefined, ['s']);
    const put = s3Client.send.mock.calls
      .map((c: unknown[]) => c[0])
      .find((cmd: unknown) => cmd instanceof PutObjectCommand) as PutObjectCommand;
    const body = JSON.parse(put.input.Body as string);
    expect(body.segments[0].failedOperations).toEqual([opB]);
    expect(body.segments[0].regeneratedSecrets).toEqual(['s']);
  });

  it('setRollbackJournalFailedOperations with a segmentMatch: sets a matched newest segment, field absent or not (#7528)', async () => {
    const opA = { logicalId: 'A', changeType: 'CREATE', resourceType: 'T', physicalId: 'p' };
    const one = {
      journalVersion: 1,
      stackName: 'S',
      region: 'us-east-1',
      segments: [segment('no-rollback-failure'), segment('interrupted')],
    };
    s3Client.send.mockResolvedValueOnce({ Body: rawBody(one) }); // load
    s3Client.send.mockResolvedValueOnce({}); // put
    await backend.setRollbackJournalFailedOperations(
      'S',
      'us-east-1',
      [opA] as never,
      (s) => s.reason === 'interrupted'
    );
    const put = s3Client.send.mock.calls
      .map((c: unknown[]) => c[0])
      .find((cmd: unknown) => cmd instanceof PutObjectCommand) as PutObjectCommand;
    const body = JSON.parse(put.input.Body as string);
    expect(body.segments[1].failedOperations).toEqual([opA]);
    expect(body.segments[0].failedOperations).toBeUndefined();
  });

  it('setRollbackJournalFailedOperations with a segmentMatch the newest segment fails: throws, writes nothing (#7528)', async () => {
    const one = {
      journalVersion: 1,
      stackName: 'S',
      region: 'us-east-1',
      segments: [segment('interrupted'), segment('no-rollback-failure')],
    };
    s3Client.send.mockResolvedValueOnce({ Body: rawBody(one) }); // load
    await expect(
      backend.setRollbackJournalFailedOperations('S', 'us-east-1', [], (s) => s.reason === 'interrupted')
    ).rejects.toThrow(/expected segment/);
    expect(
      s3Client.send.mock.calls.some((c: unknown[]) => c[0] instanceof PutObjectCommand)
    ).toBe(false);
  });

  it('setRollbackJournalFailedOperations is a no-op without a journal / field', async () => {
    s3Client.send.mockRejectedValueOnce(new NoSuchKey({ message: 'nope', $metadata: {} }));
    await expect(
      backend.setRollbackJournalFailedOperations('S', 'us-east-1', [])
    ).resolves.toBeUndefined();
    // No PutObject was issued.
    const put = s3Client.send.mock.calls
      .map((c: unknown[]) => c[0])
      .find((cmd: unknown) => cmd instanceof PutObjectCommand);
    expect(put).toBeUndefined();
    // Field absent on the newest segment → also a silent no-op.
    const noField = { journalVersion: 1, stackName: 'S', region: 'us-east-1', segments: [segment('interrupted')] };
    s3Client.send.mockResolvedValueOnce({ Body: rawBody(noField) });
    await backend.setRollbackJournalFailedOperations('S', 'us-east-1', []);
    const put2 = s3Client.send.mock.calls
      .map((c: unknown[]) => c[0])
      .find((cmd: unknown) => cmd instanceof PutObjectCommand);
    expect(put2).toBeUndefined();
  });
});
