import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

// Mock node:fs before importing the module under test
vi.mock('node:fs', () => ({
  existsSync: vi.fn(),
  readFileSync: vi.fn(),
}));

// Mock logger to avoid console output in tests. Singleton shape so
// tests can assert on `warn()` etc. across invocations.
const loggerMock = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  child: vi.fn((): unknown => loggerMock),
};
vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => loggerMock,
}));

import { existsSync, readFileSync } from 'node:fs';
import {
  loadCdkJson,
  loadUserCdkJson,
  resolveApp,
  resolveCaptureObservedState,
  resolveUpdatePolicy,
  resolveSkipPrefix,
  resolveAutoAssetStorage,
  resolveUseCdkBootstrapAssets,
  warnDeprecatedNoPrefixCliFlag,
  resolveStateBucket,
  resolveStateBucketWithSource,
  getDefaultStateBucketName,
  getLegacyStateBucketName,
  stateBucketExistenceConfirmed,
} from '../../../src/cli/config-loader.js';
// `resolveStateBucketWithDefault` is intentionally imported dynamically inside
// each test below — it pulls in the AWS SDK which is mocked via `vi.doMock`,
// and `vi.doMock` only affects imports issued *after* it runs.

describe('config-loader', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.resetAllMocks();
    // Clone env so mutations don't leak between tests
    process.env = { ...originalEnv };
    delete process.env['CDKD_APP'];
    delete process.env['CDKD_STATE_BUCKET'];
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  describe('loadCdkJson', () => {
    it('should return null when no cdk.json exists', () => {
      vi.mocked(existsSync).mockReturnValue(false);

      const result = loadCdkJson('/some/dir');

      expect(result).toBeNull();
      expect(existsSync).toHaveBeenCalledWith('/some/dir/cdk.json');
    });

    it('should parse valid cdk.json', () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readFileSync).mockReturnValue(
        JSON.stringify({
          app: 'node bin/app.ts',
          output: 'cdk.out',
          context: { foo: 'bar' },
        })
      );

      const result = loadCdkJson('/project');

      expect(result).toEqual({
        app: 'node bin/app.ts',
        output: 'cdk.out',
        context: { foo: 'bar' },
      });
    });

    it('should return null when cdk.json contains invalid JSON', () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readFileSync).mockReturnValue('{ invalid json !!!');

      const result = loadCdkJson('/project');

      expect(result).toBeNull();
    });

    it('should use process.cwd() when no cwd argument is provided', () => {
      vi.mocked(existsSync).mockReturnValue(false);

      loadCdkJson();

      // Should have been called with a path ending in cdk.json based on cwd
      expect(existsSync).toHaveBeenCalledTimes(1);
      const calledPath = vi.mocked(existsSync).mock.calls[0][0] as string;
      expect(calledPath).toMatch(/cdk\.json$/);
    });
  });

  describe('resolveApp', () => {
    it('should return CLI value when provided', () => {
      const result = resolveApp('node bin/app.ts');

      expect(result).toBe('node bin/app.ts');
    });

    it('should fall back to CDKD_APP env var when CLI value is not provided', () => {
      process.env['CDKD_APP'] = 'node bin/env-app.ts';

      const result = resolveApp();

      expect(result).toBe('node bin/env-app.ts');
    });

    it('should fall back to cdk.json app field when CLI and env are not set', () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readFileSync).mockReturnValue(
        JSON.stringify({ app: 'node bin/cdk-app.ts' })
      );

      const result = resolveApp();

      expect(result).toBe('node bin/cdk-app.ts');
    });

    it('should return undefined when no source provides a value', () => {
      vi.mocked(existsSync).mockReturnValue(false);

      const result = resolveApp();

      expect(result).toBeUndefined();
    });

    it('should prioritize CLI over env var', () => {
      process.env['CDKD_APP'] = 'env-app';

      const result = resolveApp('cli-app');

      expect(result).toBe('cli-app');
    });

    it('should prioritize env var over cdk.json', () => {
      process.env['CDKD_APP'] = 'env-app';
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readFileSync).mockReturnValue(JSON.stringify({ app: 'cdk-json-app' }));

      const result = resolveApp();

      expect(result).toBe('env-app');
    });
  });

  describe('resolveStateBucket', () => {
    it('should return CLI value when provided', () => {
      const result = resolveStateBucket('my-cli-bucket');

      expect(result).toBe('my-cli-bucket');
    });

    it('should fall back to CDKD_STATE_BUCKET env var when CLI value is not provided', () => {
      process.env['CDKD_STATE_BUCKET'] = 'my-env-bucket';

      const result = resolveStateBucket();

      expect(result).toBe('my-env-bucket');
    });

    it('should fall back to cdk.json context when CLI and env are not set', () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readFileSync).mockReturnValue(
        JSON.stringify({
          app: 'node bin/app.ts',
          context: {
            cdkd: {
              stateBucket: 'my-cdk-json-bucket',
            },
          },
        })
      );

      const result = resolveStateBucket();

      expect(result).toBe('my-cdk-json-bucket');
    });

    it('should return undefined when no source provides a value', () => {
      vi.mocked(existsSync).mockReturnValue(false);

      const result = resolveStateBucket();

      expect(result).toBeUndefined();
    });

    it('should prioritize CLI over env var', () => {
      process.env['CDKD_STATE_BUCKET'] = 'env-bucket';

      const result = resolveStateBucket('cli-bucket');

      expect(result).toBe('cli-bucket');
    });

    it('should prioritize env var over cdk.json', () => {
      process.env['CDKD_STATE_BUCKET'] = 'env-bucket';
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readFileSync).mockReturnValue(
        JSON.stringify({
          context: { cdkd: { stateBucket: 'cdk-json-bucket' } },
        })
      );

      const result = resolveStateBucket();

      expect(result).toBe('env-bucket');
    });

    it('should return undefined when cdk.json context.cdkd.stateBucket is not a string', () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readFileSync).mockReturnValue(
        JSON.stringify({
          context: { cdkd: { stateBucket: 12345 } },
        })
      );

      const result = resolveStateBucket();

      expect(result).toBeUndefined();
    });

    it('should return undefined when cdk.json has no cdkd context', () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readFileSync).mockReturnValue(
        JSON.stringify({
          app: 'node bin/app.ts',
          context: { someOtherKey: 'value' },
        })
      );

      const result = resolveStateBucket();

      expect(result).toBeUndefined();
    });
  });

  describe('resolveStateBucketWithSource', () => {
    it('reports cli-flag source when CLI value is provided', () => {
      const result = resolveStateBucketWithSource('my-cli-bucket');

      expect(result).toEqual({ bucket: 'my-cli-bucket', source: 'cli-flag' });
    });

    it('reports env source when CDKD_STATE_BUCKET is set', () => {
      process.env['CDKD_STATE_BUCKET'] = 'my-env-bucket';

      const result = resolveStateBucketWithSource();

      expect(result).toEqual({ bucket: 'my-env-bucket', source: 'env' });
    });

    it('reports cdk.json source when context provides the bucket', () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readFileSync).mockReturnValue(
        JSON.stringify({
          context: { cdkd: { stateBucket: 'my-cdk-json-bucket' } },
        })
      );

      const result = resolveStateBucketWithSource();

      expect(result).toEqual({ bucket: 'my-cdk-json-bucket', source: 'cdk.json' });
    });

    it('returns undefined when no source provides a value', () => {
      vi.mocked(existsSync).mockReturnValue(false);

      const result = resolveStateBucketWithSource();

      expect(result).toBeUndefined();
    });

    it('prioritizes cli-flag over env and cdk.json', () => {
      process.env['CDKD_STATE_BUCKET'] = 'env-bucket';
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readFileSync).mockReturnValue(
        JSON.stringify({ context: { cdkd: { stateBucket: 'cdk-json' } } })
      );

      const result = resolveStateBucketWithSource('cli-bucket');

      expect(result).toEqual({ bucket: 'cli-bucket', source: 'cli-flag' });
    });
  });

  describe('loadUserCdkJson', () => {
    it('should load ~/.cdk.json when it exists', () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readFileSync).mockReturnValue(
        JSON.stringify({ context: { 'user-key': 'user-value' } })
      );

      const result = loadUserCdkJson();

      expect(result).toEqual({ context: { 'user-key': 'user-value' } });
      const calledPath = vi.mocked(existsSync).mock.calls[0]![0] as string;
      expect(calledPath).toMatch(/\.cdk\.json$/);
    });

    it('should return null when ~/.cdk.json does not exist', () => {
      vi.mocked(existsSync).mockReturnValue(false);

      const result = loadUserCdkJson();

      expect(result).toBeNull();
    });
  });

  describe('getDefaultStateBucketName', () => {
    it('should generate region-free format from account ID', () => {
      const result = getDefaultStateBucketName('123456789012');

      expect(result).toBe('cdkd-state-123456789012');
    });

    it('should not embed region (different account, same shape)', () => {
      const result = getDefaultStateBucketName('111122223333');

      expect(result).toBe('cdkd-state-111122223333');
    });
  });

  describe('getLegacyStateBucketName', () => {
    it('should generate the pre-v0.8 region-suffixed format', () => {
      const result = getLegacyStateBucketName('123456789012', 'us-east-1');

      expect(result).toBe('cdkd-state-123456789012-us-east-1');
    });

    it('should handle non-us-east-1 regions', () => {
      const result = getLegacyStateBucketName('111122223333', 'ap-northeast-1');

      expect(result).toBe('cdkd-state-111122223333-ap-northeast-1');
    });
  });

  describe('resolveStateBucketWithDefault', () => {
    // Mocks for the dynamically-imported AWS SDK modules. The implementation
    // calls `await import('@aws-sdk/client-sts')` etc., so we mock both the
    // STS GetCallerIdentity command and the S3 HeadBucket existence probe.
    let stsSendMock: ReturnType<typeof vi.fn>;
    let s3SendMock: ReturnType<typeof vi.fn>;
    let s3DestroyMock: ReturnType<typeof vi.fn>;

    beforeEach(async () => {
      stsSendMock = vi.fn().mockResolvedValue({ Account: '123456789012' });
      s3SendMock = vi.fn();
      s3DestroyMock = vi.fn();

      // Hoisted mocks would be cleaner, but vi.doMock works mid-test and
      // matches the dynamic-import shape used in resolveStateBucketWithDefault.
      vi.doMock('@aws-sdk/client-sts', () => ({
        GetCallerIdentityCommand: class {},
      }));
      vi.doMock('@aws-sdk/client-s3', () => ({
        S3Client: class {
          send = s3SendMock;
          destroy = s3DestroyMock;
        },
        HeadBucketCommand: class HeadBucketCommand {
          static __cmd = 'HeadBucket' as const;
          input: { Bucket: string };
          constructor(input: { Bucket: string }) {
            this.input = input;
          }
        },
        ListObjectsV2Command: class ListObjectsV2Command {
          static __cmd = 'ListObjectsV2' as const;
          input: { Bucket: string; Prefix?: string; MaxKeys?: number };
          constructor(input: { Bucket: string; Prefix?: string; MaxKeys?: number }) {
            this.input = input;
          }
        },
      }));
      vi.doMock('../../../src/utils/aws-clients.js', () => ({
        getAwsClients: () => ({
          sts: { send: stsSendMock },
        }),
      }));
      // The ExpectedBucketOwner cache is module-level (issue #1283) and would
      // otherwise carry a seeded account across tests in this file.
      const { clearExpectedBucketOwnerCache } = await import(
        '../../../src/utils/expected-bucket-owner.js'
      );
      clearExpectedBucketOwnerCache();
    });

    afterEach(() => {
      vi.doUnmock('@aws-sdk/client-sts');
      vi.doUnmock('@aws-sdk/client-s3');
      vi.doUnmock('../../../src/utils/aws-clients.js');
    });

    it('should short-circuit on explicit --state-bucket value (skip lookup)', async () => {
      const { resolveStateBucketWithDefault: fn } = await import(
        '../../../src/cli/config-loader.js'
      );
      const result = await fn('explicit-bucket', 'us-east-1');

      expect(result).toBe('explicit-bucket');
      expect(stsSendMock).not.toHaveBeenCalled();
      expect(s3SendMock).not.toHaveBeenCalled();
    });

    it('should short-circuit on CDKD_STATE_BUCKET env var', async () => {
      process.env['CDKD_STATE_BUCKET'] = 'env-bucket';
      const { resolveStateBucketWithDefault: fn } = await import(
        '../../../src/cli/config-loader.js'
      );
      const result = await fn(undefined, 'us-east-1');

      expect(result).toBe('env-bucket');
      expect(stsSendMock).not.toHaveBeenCalled();
    });

    it('should short-circuit on cdk.json context.cdkd.stateBucket', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readFileSync).mockReturnValue(
        JSON.stringify({ context: { cdkd: { stateBucket: 'cdk-json-bucket' } } })
      );
      const { resolveStateBucketWithDefault: fn } = await import(
        '../../../src/cli/config-loader.js'
      );
      const result = await fn(undefined, 'us-east-1');

      expect(result).toBe('cdk-json-bucket');
      expect(stsSendMock).not.toHaveBeenCalled();
    });

    /**
     * Drive the s3SendMock by command-class name. Cleaner than chaining
     * `mockResolvedValueOnce` — the resolution flow now probes both
     * buckets and may also list objects, so positional mocking is fragile.
     */
    function planS3({
      newHead,
      legacyHead,
      newList,
      legacyList,
    }: {
      newHead: 'ok' | '404' | '403' | '301';
      legacyHead: 'ok' | '404' | '403' | '301';
      newList?: 'empty' | 'has-state' | 'error';
      legacyList?: 'empty' | 'has-state' | 'error';
    }) {
      const headResult = (kind: 'ok' | '404' | '403' | '301') => {
        if (kind === 'ok') return Promise.resolve({});
        const status = kind === '404' ? 404 : kind === '403' ? 403 : 301;
        const name = kind === '404' ? 'NotFound' : kind === '403' ? 'Forbidden' : 'PermanentRedirect';
        return Promise.reject(
          Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } })
        );
      };
      const listResult = (kind: 'empty' | 'has-state' | 'error') => {
        if (kind === 'empty') return Promise.resolve({ KeyCount: 0 });
        if (kind === 'has-state') return Promise.resolve({ KeyCount: 1 });
        return Promise.reject(new Error('list failed'));
      };

      s3SendMock.mockImplementation((cmd: { constructor: { __cmd?: string }; input: { Bucket: string } }) => {
        const kind = (cmd.constructor as unknown as { __cmd?: string }).__cmd;
        const bucket = cmd.input.Bucket;
        const isNew = bucket === 'cdkd-state-123456789012';
        if (kind === 'HeadBucket') {
          return headResult(isNew ? newHead : legacyHead);
        }
        if (kind === 'ListObjectsV2') {
          const which = isNew ? newList : legacyList;
          if (!which) {
            return Promise.reject(new Error(`Unexpected ListObjectsV2 on ${bucket} (no plan)`));
          }
          return listResult(which);
        }
        return Promise.reject(new Error(`Unexpected command ${kind ?? '?'}`));
      });
    }

    it('returns the new region-free name when it exists and legacy does not', async () => {
      planS3({ newHead: 'ok', legacyHead: '404' });
      const { resolveStateBucketWithDefault: fn } = await import(
        '../../../src/cli/config-loader.js'
      );
      const result = await fn(undefined, 'us-east-1');

      expect(result).toBe('cdkd-state-123456789012');
    });

    /** The region known for the default bucket after its probe answered `head`. */
    async function regionAfterProbe(head: () => Promise<unknown>): Promise<string> {
      const { clearBucketRegionCache, resolveBucketRegion } = await import(
        '../../../src/utils/aws-region-resolver.js'
      );
      clearBucketRegionCache();
      s3SendMock.mockImplementation((cmd: { input: { Bucket: string } }) =>
        cmd.input.Bucket === 'cdkd-state-123456789012'
          ? head()
          : Promise.reject(
              Object.assign(new Error('NotFound'), {
                name: 'NotFound',
                $metadata: { httpStatusCode: 404 },
              })
            )
      );
      const { resolveStateBucketWithDefault: fn } = await import(
        '../../../src/cli/config-loader.js'
      );
      try {
        // This mock has no GetBucketLocation, so a lookup answers the us-east-1 fallback.
        return await resolveBucketRegion(await fn(undefined, 'us-east-1'));
      } finally {
        clearBucketRegionCache();
      }
    }

    it('keeps the bucket region a 200 names, so nothing asks for it again (issue #9026)', async () => {
      expect(await regionAfterProbe(() => Promise.resolve({ BucketRegion: 'eu-west-1' }))).toBe(
        'eu-west-1'
      );
    });

    it('does not trust the region of a 301, which is not owner-checked', async () => {
      const redirect = Object.assign(new Error('Unknown'), {
        $metadata: { httpStatusCode: 301 },
        $response: { headers: { 'x-amz-bucket-region': 'eu-west-1' } },
      });
      expect(await regionAfterProbe(() => Promise.reject(redirect))).toBe('us-east-1');
    });

    it('falls back to legacy name when new returns NoSuchBucket', async () => {
      planS3({ newHead: '404', legacyHead: 'ok' });
      const { resolveStateBucketWithDefault: fn } = await import(
        '../../../src/cli/config-loader.js'
      );
      const result = await fn(undefined, 'us-east-1');

      expect(result).toBe('cdkd-state-123456789012-us-east-1');
    });

    it('treats 403 on the new name as "exists" and uses it (legacy not present)', async () => {
      planS3({ newHead: '403', legacyHead: '404' });
      const { resolveStateBucketWithDefault: fn } = await import(
        '../../../src/cli/config-loader.js'
      );
      const result = await fn(undefined, 'us-east-1');

      expect(result).toBe('cdkd-state-123456789012');
    });

    it('treats 301 on the new name as "exists" and uses it (legacy not present)', async () => {
      planS3({ newHead: '301', legacyHead: '404' });
      const { resolveStateBucketWithDefault: fn } = await import(
        '../../../src/cli/config-loader.js'
      );
      const result = await fn(undefined, 'us-east-1');

      expect(result).toBe('cdkd-state-123456789012');
    });

    it('throws a "run cdkd bootstrap" error when neither bucket exists', async () => {
      planS3({ newHead: '404', legacyHead: '404' });
      const { resolveStateBucketWithDefault: fn } = await import(
        '../../../src/cli/config-loader.js'
      );

      await expect(fn(undefined, 'us-east-1')).rejects.toThrow(/cdkd bootstrap/);
      // A `StateError` (a CdkdError), so the `cdkd local *` warns that relay
      // it print the remedy instead of withholding it (go-to-k/cdkd#4857).
      const { StateError } = await import('../../../src/utils/error-handler.js');
      await expect(fn(undefined, 'us-east-1')).rejects.toBeInstanceOf(StateError);
    });

    it('under --aws-emulator, explains the restart and keeps the flag on bootstrap (go-to-k/cdkd#6245)', async () => {
      planS3({ newHead: '404', legacyHead: '404' });
      const { resolveStateBucketWithDefault: fn } = await import(
        '../../../src/cli/config-loader.js'
      );
      const { buildProgram } = await import('../../../src/cli/program.js');
      const { resetAwsClientDefaults, setAwsEndpointOverrideSource } = await import(
        '../../../src/utils/aws-client-defaults.js'
      );
      const { setPasteableRunFlags, setPasteableVerbFlags } = await import(
        '../../../src/utils/pasteable-run-context.js'
      );
      buildProgram();
      setAwsEndpointOverrideSource(() => ({ endpoint: 'https://127.0.0.1:9493' }) as never);
      setPasteableRunFlags({ awsEmulator: 'https://127.0.0.1:9493' });
      try {
        const err = (await fn(undefined, 'us-east-1').catch((e: unknown) => e)) as Error;
        expect(err.message).toContain('AWS Emulator keeps nothing across restarts');
        expect(err.message).not.toContain("Run 'cdkd bootstrap'");
        expect(err.message).toMatch(/\ncdkd bootstrap --aws-emulator=https:\/\/127\.0\.0\.1:9493$/);
      } finally {
        resetAwsClientDefaults();
        setPasteableRunFlags({});
        setPasteableVerbFlags(undefined);
      }
    }, 30_000);

    /**
     * go-to-k/cdkd#2100: a bare command's region now comes from the AWS
     * profile, so the legacy name it builds moved from
     * `cdkd-state-{acct}-us-east-1` to `cdkd-state-{acct}-{profile region}`.
     * The old default's legacy bucket must stay findable as a second
     * candidate, or an upgrade turns a working setup into "No cdkd state
     * bucket found".
     */
    describe('a second legacy candidate for the old us-east-1 default (go-to-k/cdkd#2100)', () => {
      const ACCT = '123456789012';
      function planBuckets(
        existing: string[],
        withState: string[] = existing,
        forbidden: string[] = [],
        listFails: string[] = []
      ) {
        s3SendMock.mockImplementation((cmd: { constructor: { __cmd?: string }; input: { Bucket: string } }) => {
          const kind = (cmd.constructor as unknown as { __cmd?: string }).__cmd;
          if (kind === 'HeadBucket') {
            if (forbidden.includes(cmd.input.Bucket)) {
              return Promise.reject(
                Object.assign(new Error('Forbidden'), {
                  name: 'Forbidden',
                  $metadata: { httpStatusCode: 403 },
                })
              );
            }
            return existing.includes(cmd.input.Bucket)
              ? Promise.resolve({})
              : Promise.reject(
                  Object.assign(new Error('NotFound'), {
                    name: 'NotFound',
                    $metadata: { httpStatusCode: 404 },
                  })
                );
          }
          if (kind === 'ListObjectsV2') {
            if (listFails.includes(cmd.input.Bucket)) return Promise.reject(new Error('throttled'));
            return Promise.resolve({ KeyCount: withState.includes(cmd.input.Bucket) ? 1 : 0 });
          }
          return Promise.reject(new Error(`Unexpected command ${kind ?? '?'}`));
        });
      }
      const headedBuckets = () =>
        s3SendMock.mock.calls
          .map(([cmd]) => cmd as { constructor: { __cmd?: string }; input: { Bucket: string } })
          .filter((cmd) => cmd.constructor.__cmd === 'HeadBucket')
          .map((cmd) => cmd.input.Bucket);

      it('finds the old default legacy bucket when the profile region has none (old bucket present)', async () => {
        loggerMock.warn.mockClear();
        planBuckets([`cdkd-state-${ACCT}-us-east-1`]);
        const { resolveStateBucketWithDefaultAndSource: fn } = await import(
          '../../../src/cli/config-loader.js'
        );
        await expect(fn(undefined, 'ap-northeast-1', 'us-east-1')).resolves.toMatchObject({
          bucket: `cdkd-state-${ACCT}-us-east-1`,
          source: 'default-legacy',
        });
        // The remedy names the bucket that was READ, not the profile region's.
        const said = loggerMock.warn.mock.calls.map((c) => String(c[0])).join('\n');
        expect(said).toContain('cdkd state migrate --region us-east-1');
        expect(said).not.toContain('--region ap-northeast-1');
      });

      it('finds it when its HeadBucket is 403 too (exists, not headable)', async () => {
        planBuckets([], [], [`cdkd-state-${ACCT}-us-east-1`]);
        const { resolveStateBucketWithDefault: fn } = await import(
          '../../../src/cli/config-loader.js'
        );
        await expect(fn(undefined, 'ap-northeast-1', 'us-east-1')).resolves.toBe(
          `cdkd-state-${ACCT}-us-east-1`
        );
      });

      it("keeps the old default's legacy bucket when BOTH exist and it holds state", async () => {
        // Every bare command read this bucket before #2100. Picking the profile
        // region's (perhaps empty) one would make each stack look absent and
        // get re-created.
        planBuckets([`cdkd-state-${ACCT}-ap-northeast-1`, `cdkd-state-${ACCT}-us-east-1`]);
        const { resolveStateBucketWithDefault: fn } = await import(
          '../../../src/cli/config-loader.js'
        );
        await expect(fn(undefined, 'ap-northeast-1', 'us-east-1')).resolves.toBe(
          `cdkd-state-${ACCT}-us-east-1`
        );
      });

      it("keeps the old default's legacy bucket when its state listing FAILS (the pre-#2100 answer)", async () => {
        planBuckets(
          [`cdkd-state-${ACCT}-ap-northeast-1`, `cdkd-state-${ACCT}-us-east-1`],
          [`cdkd-state-${ACCT}-ap-northeast-1`],
          [],
          [`cdkd-state-${ACCT}-us-east-1`]
        );
        const { resolveStateBucketWithDefault: fn } = await import(
          '../../../src/cli/config-loader.js'
        );
        await expect(fn(undefined, 'ap-northeast-1', 'us-east-1')).resolves.toBe(
          `cdkd-state-${ACCT}-us-east-1`
        );
      });

      it("keeps a cleanly-answering profile-region legacy bucket over a 403 old-default name", async () => {
        // A 403 there (another owner, or denied) could only fail closed. Its
        // listing is denied too, as for a real 403 bucket — the case where the
        // state check alone would pick it.
        planBuckets(
          [`cdkd-state-${ACCT}-ap-northeast-1`],
          [`cdkd-state-${ACCT}-ap-northeast-1`],
          [`cdkd-state-${ACCT}-us-east-1`],
          [`cdkd-state-${ACCT}-us-east-1`]
        );
        const { resolveStateBucketWithDefault: fn } = await import(
          '../../../src/cli/config-loader.js'
        );
        await expect(fn(undefined, 'ap-northeast-1', 'us-east-1')).resolves.toBe(
          `cdkd-state-${ACCT}-ap-northeast-1`
        );
      });

      it('asks the old-default legacy bucket for ANY object, not only `cdkd/` (a custom --state-prefix)', async () => {
        planBuckets([`cdkd-state-${ACCT}-ap-northeast-1`, `cdkd-state-${ACCT}-us-east-1`]);
        const { resolveStateBucketWithDefault: fn } = await import(
          '../../../src/cli/config-loader.js'
        );
        await fn(undefined, 'ap-northeast-1', 'us-east-1');
        const lists = s3SendMock.mock.calls
          .map(([cmd]) => cmd as { constructor: { __cmd?: string }; input: Record<string, unknown> })
          .filter(
            (cmd) =>
              cmd.constructor.__cmd === 'ListObjectsV2' &&
              cmd.input['Bucket'] === `cdkd-state-${ACCT}-us-east-1`
          );
        expect(lists).toHaveLength(1);
        expect(lists[0]!.input).not.toHaveProperty('Prefix');
      });

      it('decides between the two legacy names only when the region-free bucket does not settle it', async () => {
        // n4: a region-free bucket WITH state wins outright, so no legacy
        // listing is spent.
        planBuckets(
          [`cdkd-state-${ACCT}`, `cdkd-state-${ACCT}-ap-northeast-1`, `cdkd-state-${ACCT}-us-east-1`],
          [`cdkd-state-${ACCT}`, `cdkd-state-${ACCT}-us-east-1`]
        );
        const { resolveStateBucketWithDefault: fn } = await import(
          '../../../src/cli/config-loader.js'
        );
        await expect(fn(undefined, 'ap-northeast-1', 'us-east-1')).resolves.toBe(`cdkd-state-${ACCT}`);
        const listed = s3SendMock.mock.calls
          .map(([cmd]) => cmd as { constructor: { __cmd?: string }; input: { Bucket: string } })
          .filter((cmd) => cmd.constructor.__cmd === 'ListObjectsV2')
          .map((cmd) => cmd.input.Bucket);
        expect(listed).toEqual([`cdkd-state-${ACCT}`]);
      });

      it("takes the profile region's own legacy bucket when the old default's is EMPTY", async () => {
        planBuckets(
          [`cdkd-state-${ACCT}-ap-northeast-1`, `cdkd-state-${ACCT}-us-east-1`],
          [`cdkd-state-${ACCT}-ap-northeast-1`]
        );
        const { resolveStateBucketWithDefault: fn } = await import(
          '../../../src/cli/config-loader.js'
        );
        await expect(fn(undefined, 'ap-northeast-1', 'us-east-1')).resolves.toBe(
          `cdkd-state-${ACCT}-ap-northeast-1`
        );
      });

      it('reads the old default legacy bucket over an EMPTY region-free one, as for a single legacy bucket', async () => {
        loggerMock.warn.mockClear();
        planBuckets(
          [`cdkd-state-${ACCT}`, `cdkd-state-${ACCT}-ap-northeast-1`, `cdkd-state-${ACCT}-us-east-1`],
          [`cdkd-state-${ACCT}-us-east-1`]
        );
        const { resolveStateBucketWithDefault: fn } = await import(
          '../../../src/cli/config-loader.js'
        );
        await expect(fn(undefined, 'ap-northeast-1', 'us-east-1')).resolves.toBe(
          `cdkd-state-${ACCT}-us-east-1`
        );
        expect(loggerMock.warn.mock.calls.map((c) => String(c[0])).join('\n')).toContain(
          'cdkd state migrate --region us-east-1'
        );
      });

      it('still prefers the region-free default over either legacy name', async () => {
        planBuckets([`cdkd-state-${ACCT}`, `cdkd-state-${ACCT}-us-east-1`]);
        const { resolveStateBucketWithDefault: fn } = await import(
          '../../../src/cli/config-loader.js'
        );
        await expect(fn(undefined, 'ap-northeast-1', 'us-east-1')).resolves.toBe(
          `cdkd-state-${ACCT}`
        );
      });

      it('names every candidate it looked for when none exists (old bucket absent)', async () => {
        planBuckets([]);
        const { resolveStateBucketWithDefault: fn } = await import(
          '../../../src/cli/config-loader.js'
        );
        await expect(fn(undefined, 'ap-northeast-1', 'us-east-1')).rejects.toThrow(
          `'cdkd-state-${ACCT}-ap-northeast-1' / 'cdkd-state-${ACCT}-us-east-1' (legacy default)`
        );
      });

      it('probes no second candidate when none is passed, or it equals the region', async () => {
        planBuckets([`cdkd-state-${ACCT}`]);
        const { resolveStateBucketWithDefault: fn } = await import(
          '../../../src/cli/config-loader.js'
        );
        await fn(undefined, 'ap-northeast-1');
        await fn(undefined, 'us-east-1', 'us-east-1');
        expect(headedBuckets().sort()).toEqual(
          [
            `cdkd-state-${ACCT}`,
            `cdkd-state-${ACCT}`,
            `cdkd-state-${ACCT}-ap-northeast-1`,
            `cdkd-state-${ACCT}-us-east-1`,
          ].sort()
        );
      });
    });

    it('both buckets exist + new has state -> use new (legacy is probably stale)', async () => {
      planS3({
        newHead: 'ok',
        legacyHead: 'ok',
        newList: 'has-state',
      });
      const { resolveStateBucketWithDefaultAndSource: fn } = await import(
        '../../../src/cli/config-loader.js'
      );
      const result = await fn(undefined, 'us-east-1');

      expect(result).toEqual({
        bucket: 'cdkd-state-123456789012',
        source: 'default',
        probe: 'ok',
      });
    });

    it('both buckets exist + new EMPTY + legacy has state -> fall back to legacy with warning', async () => {
      // The upgrade-from-v0.7.0 case: legacy has state, a partial migration
      // / probe / bootstrap left an empty new bucket behind. The previous
      // code picked new and silently lost track of the existing stack;
      // now we detect it and route to legacy.
      planS3({
        newHead: 'ok',
        legacyHead: 'ok',
        newList: 'empty',
        legacyList: 'has-state',
      });
      const { resolveStateBucketWithDefaultAndSource: fn } = await import(
        '../../../src/cli/config-loader.js'
      );
      const result = await fn(undefined, 'us-east-1');

      expect(result).toEqual({
        bucket: 'cdkd-state-123456789012-us-east-1',
        source: 'default-legacy',
        probe: 'ok',
      });
    });

    it('both buckets exist + both empty -> use new (no state to preserve)', async () => {
      planS3({
        newHead: 'ok',
        legacyHead: 'ok',
        newList: 'empty',
        legacyList: 'empty',
      });
      const { resolveStateBucketWithDefaultAndSource: fn } = await import(
        '../../../src/cli/config-loader.js'
      );
      const result = await fn(undefined, 'us-east-1');

      expect(result).toEqual({
        bucket: 'cdkd-state-123456789012',
        source: 'default',
        probe: 'ok',
      });
    });

    it('both buckets exist + new ListObjectsV2 errors -> conservatively use new', async () => {
      // bucketHasAnyState's catch-all returns true so we don't silently
      // route to legacy when we couldn't tell whether new is empty.
      planS3({
        newHead: 'ok',
        legacyHead: 'ok',
        newList: 'error',
      });
      const { resolveStateBucketWithDefaultAndSource: fn } = await import(
        '../../../src/cli/config-loader.js'
      );
      const result = await fn(undefined, 'us-east-1');

      expect(result).toEqual({
        bucket: 'cdkd-state-123456789012',
        source: 'default',
        probe: 'ok',
      });
    });

    // Issue #1283: the probe OUTCOME (not just "exists") is reported, so the
    // deploy preflight can tell "already verified" from "merely known to be
    // there". A 403 is the case that must NOT skip the state backend's own
    // HeadBucket.
    it('reports probe: access-denied when the chosen bucket 403s (still resolves the name)', async () => {
      planS3({ newHead: '403', legacyHead: '404' });
      const { resolveStateBucketWithDefaultAndSource: fn } = await import(
        '../../../src/cli/config-loader.js'
      );

      await expect(fn(undefined, 'us-east-1')).resolves.toEqual({
        bucket: 'cdkd-state-123456789012',
        source: 'default',
        probe: 'access-denied',
      });
    });

    it('reports probe: ok for a 301 (bucket exists, just in another region)', async () => {
      planS3({ newHead: '301', legacyHead: '404' });
      const { resolveStateBucketWithDefaultAndSource: fn } = await import(
        '../../../src/cli/config-loader.js'
      );

      // The state client is region-corrected before use, so a cross-region
      // redirect is a clean probe — no reason to re-HEAD it.
      await expect(fn(undefined, 'us-east-1')).resolves.toEqual({
        bucket: 'cdkd-state-123456789012',
        source: 'default',
        probe: 'ok',
      });
    });

    // Issue #1283: the two candidate-name probes are independent, so they run
    // concurrently instead of as two back-to-back S3 round trips on the
    // deploy's critical path.
    it('probes the new and legacy names CONCURRENTLY, not one after the other', async () => {
      let started = 0;
      let releaseBoth!: () => void;
      const bothStarted = new Promise<void>((resolve) => {
        releaseBoth = resolve;
      });
      s3SendMock.mockImplementation(async (cmd: { input: { Bucket: string } }) => {
        started += 1;
        if (started === 2) releaseBoth();
        // Only completes once BOTH probes are in flight — a sequential
        // implementation never gets here and trips the guard below.
        await bothStarted;
        return cmd.input.Bucket === 'cdkd-state-123456789012'
          ? {}
          : Promise.reject(
              Object.assign(new Error('NotFound'), {
                name: 'NotFound',
                $metadata: { httpStatusCode: 404 },
              })
            );
      });

      const { resolveStateBucketWithDefault: fn } = await import(
        '../../../src/cli/config-loader.js'
      );

      let timer: ReturnType<typeof setTimeout> | undefined;
      const guard = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error('the two bucket-existence probes did not overlap (still sequential)')
            ),
          2000
        );
      });
      try {
        await expect(Promise.race([fn(undefined, 'us-east-1'), guard])).resolves.toBe(
          'cdkd-state-123456789012'
        );
      } finally {
        if (timer) clearTimeout(timer);
      }
      expect(started).toBe(2);
    });

    // Issue #1283, two halves of one behavior: the probe S3 client is built
    // with the STS client's OWN credential provider, and the account id that
    // client's GetCallerIdentity already returned is reused as the probes'
    // ExpectedBucketOwner instead of each probe re-resolving it.
    //
    // The credential threading is what makes the whole thing correct: the
    // bucket name being probed was derived from the STS identity's account,
    // so probing as anyone else answers a different question (under
    // `--profile`, the ambient default chain can be a different account
    // entirely, in which case every probe 403s = "exists" by accident).
    //
    // The S3Client double therefore MIRRORS the real client rather than
    // hard-coding one identity: `config.credentials` is whatever the
    // constructor received, falling back to a DIFFERENT ambient provider when
    // nothing was passed. A double that ignored its constructor argument
    // would keep this test green with the credential spread deleted from
    // config-loader.ts — which is exactly the state it was in before.
    it("builds the probe client with the STS client's own credentials and seeds ExpectedBucketOwner from its GetCallerIdentity (no second STS call)", async () => {
      const stsCredentials = async () => ({
        accessKeyId: 'AKIASEEDED',
        secretAccessKey: 'secret',
      });
      // Stands in for the SDK's default credential chain — a different
      // identity, whose access key id is NOT the one seeded into the
      // ExpectedBucketOwner cache. Falling back to it means the header
      // resolution misses the cache and tries to construct a real STSClient,
      // which the mocked @aws-sdk/client-sts does not export.
      const ambientCredentials = async () => ({
        accessKeyId: 'AKIAAMBIENT',
        secretAccessKey: 'other-secret',
      });
      const stsClientConfig = { region: async () => 'us-east-1', credentials: stsCredentials };
      const probeClientInputs: Array<Record<string, unknown>> = [];

      vi.doMock('../../../src/utils/aws-clients.js', () => ({
        getAwsClients: () => ({ sts: { send: stsSendMock, config: stsClientConfig } }),
      }));
      vi.doMock('@aws-sdk/client-s3', () => ({
        S3Client: class {
          config: { region: () => Promise<unknown>; credentials: unknown };
          send = s3SendMock;
          destroy = s3DestroyMock;
          constructor(input: Record<string, unknown> = {}) {
            probeClientInputs.push(input);
            this.config = {
              region: async () => input['region'] ?? 'us-east-1',
              credentials: input['credentials'] ?? ambientCredentials,
            };
          }
        },
        HeadBucketCommand: class HeadBucketCommand {
          static __cmd = 'HeadBucket' as const;
          input: { Bucket: string };
          constructor(input: { Bucket: string }) {
            this.input = input;
          }
        },
        ListObjectsV2Command: class ListObjectsV2Command {
          static __cmd = 'ListObjectsV2' as const;
          input: { Bucket: string };
          constructor(input: { Bucket: string }) {
            this.input = input;
          }
        },
      }));
      planS3({ newHead: 'ok', legacyHead: '404' });

      const { resolveStateBucketWithDefault: fn } = await import(
        '../../../src/cli/config-loader.js'
      );
      await expect(fn(undefined, 'us-east-1')).resolves.toBe('cdkd-state-123456789012');

      // One probe client, constructed with the STS client's provider itself
      // (identity, not an equivalent-looking copy).
      expect(probeClientInputs).toHaveLength(1);
      expect(probeClientInputs[0]?.['credentials']).toBe(stsCredentials);

      // Exactly one GetCallerIdentity for the whole resolution…
      expect(stsSendMock).toHaveBeenCalledTimes(1);
      // …and its account reached the probes as ExpectedBucketOwner. This only
      // resolves because the probe signs as the seeded identity: on the
      // ambient fallback the cache misses and the header is omitted.
      for (const [cmd] of s3SendMock.mock.calls) {
        expect((cmd as { input: Record<string, unknown> }).input['ExpectedBucketOwner']).toBe(
          '123456789012'
        );
      }
      expect(s3SendMock).toHaveBeenCalledTimes(2);
    });
  });

  describe('stateBucketExistenceConfirmed', () => {
    it('confirms a CLEANLY-probed default-name bucket', () => {
      expect(stateBucketExistenceConfirmed({ bucket: 'b', source: 'default', probe: 'ok' })).toBe(
        true
      );
      expect(
        stateBucketExistenceConfirmed({ bucket: 'b', source: 'default-legacy', probe: 'ok' })
      ).toBe(true);
    });

    it('does NOT confirm explicitly-specified buckets (fail-fast preserved)', () => {
      // These are taken verbatim and never probed, so the state backend's own
      // HeadBucket must still run — issue #1283.
      for (const source of ['cli-flag', 'env', 'cdk.json'] as const) {
        expect(stateBucketExistenceConfirmed({ bucket: 'b', source })).toBe(false);
        // Even a stray probe value cannot promote an explicit source.
        expect(stateBucketExistenceConfirmed({ bucket: 'b', source, probe: 'ok' })).toBe(false);
      }
    });

    it('does NOT confirm a default-name bucket whose probe was 403 (exists != usable)', () => {
      expect(
        stateBucketExistenceConfirmed({ bucket: 'b', source: 'default', probe: 'access-denied' })
      ).toBe(false);
      expect(
        stateBucketExistenceConfirmed({
          bucket: 'b',
          source: 'default-legacy',
          probe: 'access-denied',
        })
      ).toBe(false);
      // …nor one with no probe recorded at all.
      expect(stateBucketExistenceConfirmed({ bucket: 'b', source: 'default' })).toBe(false);
    });
  });

  describe('resolveCaptureObservedState', () => {
    it('returns false when CLI explicitly opts out, regardless of cdk.json', () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readFileSync).mockReturnValue(
        JSON.stringify({ context: { cdkd: { captureObservedState: true } } })
      );
      expect(resolveCaptureObservedState(false)).toBe(false);
    });

    it('returns false when cdk.json sets captureObservedState=false and CLI is at default', () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readFileSync).mockReturnValue(
        JSON.stringify({ context: { cdkd: { captureObservedState: false } } })
      );
      expect(resolveCaptureObservedState(true)).toBe(false);
    });

    it('returns true when nothing is set (the default)', () => {
      vi.mocked(existsSync).mockReturnValue(false);
      expect(resolveCaptureObservedState(true)).toBe(true);
    });

    it('ignores non-boolean cdk.json values and falls through to true (captureObservedState)', () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readFileSync).mockReturnValue(
        JSON.stringify({ context: { cdkd: { captureObservedState: 'yes' } } })
      );
      expect(resolveCaptureObservedState(true)).toBe(true);
    });
  });

  describe('resolveUpdatePolicy (go-to-k/cdkd#6437)', () => {
    const withCdkJson = (updatePolicy: unknown) => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readFileSync).mockReturnValue(
        JSON.stringify({ context: { cdkd: { updatePolicy } } })
      );
    };

    it('--update-policy wins over cdk.json false', () => {
      withCdkJson(false);
      expect(resolveUpdatePolicy(true)).toBe(true);
    });

    it('--no-update-policy wins over cdk.json true', () => {
      withCdkJson(true);
      expect(resolveUpdatePolicy(false)).toBe(false);
    });

    it('falls through to the cdk.json boolean when neither flag was passed', () => {
      withCdkJson(true);
      expect(resolveUpdatePolicy(undefined)).toBe(true);
      withCdkJson(false);
      expect(resolveUpdatePolicy(undefined)).toBe(false);
    });

    it('stays undefined (the default) with no flag and no cdk.json key', () => {
      vi.mocked(existsSync).mockReturnValue(false);
      expect(resolveUpdatePolicy(undefined)).toBeUndefined();
    });

    it('ignores a non-boolean cdk.json value', () => {
      withCdkJson('true');
      expect(resolveUpdatePolicy(undefined)).toBeUndefined();
    });
  });

  describe('resolveAutoAssetStorage', () => {
    it('returns false when CLI explicitly opts out (--no-auto-asset-storage), regardless of cdk.json', () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readFileSync).mockReturnValue(
        JSON.stringify({ context: { cdkd: { autoAssetStorage: true } } })
      );
      expect(resolveAutoAssetStorage(false)).toBe(false);
    });

    it('returns false when cdk.json sets autoAssetStorage=false and CLI is at default', () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readFileSync).mockReturnValue(
        JSON.stringify({ context: { cdkd: { autoAssetStorage: false } } })
      );
      expect(resolveAutoAssetStorage(true)).toBe(false);
    });

    it('returns true when nothing is set (the default)', () => {
      vi.mocked(existsSync).mockReturnValue(false);
      expect(resolveAutoAssetStorage(true)).toBe(true);
    });

    it('ignores non-boolean cdk.json values and falls through to true', () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readFileSync).mockReturnValue(
        JSON.stringify({ context: { cdkd: { autoAssetStorage: 'off' } } })
      );
      expect(resolveAutoAssetStorage(true)).toBe(true);
    });
  });

  describe('resolveUseCdkBootstrapAssets', () => {
    it('returns true when the CLI flag is passed, regardless of cdk.json', () => {
      vi.mocked(existsSync).mockReturnValue(false);
      expect(resolveUseCdkBootstrapAssets(true)).toBe(true);
    });

    it('returns true when cdk.json sets useCdkBootstrapAssets=true (per-app pin)', () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readFileSync).mockReturnValue(
        JSON.stringify({ context: { cdkd: { useCdkBootstrapAssets: true } } })
      );
      expect(resolveUseCdkBootstrapAssets(false)).toBe(true);
      expect(resolveUseCdkBootstrapAssets(undefined)).toBe(true);
    });

    it('returns false when nothing is set (the default)', () => {
      vi.mocked(existsSync).mockReturnValue(false);
      expect(resolveUseCdkBootstrapAssets(false)).toBe(false);
      expect(resolveUseCdkBootstrapAssets(undefined)).toBe(false);
    });

    it('ignores non-boolean cdk.json values (truthy strings do not pin)', () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readFileSync).mockReturnValue(
        JSON.stringify({ context: { cdkd: { useCdkBootstrapAssets: 'yes' } } })
      );
      expect(resolveUseCdkBootstrapAssets(false)).toBe(false);
    });
  });

  describe('resolveSkipPrefix', () => {
    beforeEach(() => {
      delete process.env['CDKD_PREFIX_USER_SUPPLIED_NAMES'];
      delete process.env['CDKD_NO_PREFIX_USER_SUPPLIED_NAMES'];
      loggerMock.warn.mockClear();
    });

    // ---- New default since v0.94.0: skip prefix unless opted back in. ----

    it('returns true (skip prefix) when nothing is set — new v0.94.0 default', () => {
      vi.mocked(existsSync).mockReturnValue(false);
      expect(resolveSkipPrefix({})).toBe(true);
      // Empty Commander shape (no Option keys defined) behaves like default.
      expect(resolveSkipPrefix()).toBe(true);
    });

    // ---- New --prefix-user-supplied-names opt-in to legacy prefixing. ----

    it('returns false when CLI passes --prefix-user-supplied-names (opt back in to legacy prefixing)', () => {
      vi.mocked(existsSync).mockReturnValue(false);
      expect(resolveSkipPrefix({ prefixUserSuppliedNames: true })).toBe(false);
    });

    it('returns false when env var CDKD_PREFIX_USER_SUPPLIED_NAMES=true', () => {
      vi.mocked(existsSync).mockReturnValue(false);
      process.env['CDKD_PREFIX_USER_SUPPLIED_NAMES'] = 'true';
      expect(resolveSkipPrefix({})).toBe(false);
    });

    it('returns false when cdk.json sets prefixUserSuppliedNames=true and CLI/env unset', () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readFileSync).mockReturnValue(
        JSON.stringify({ context: { cdkd: { prefixUserSuppliedNames: true } } })
      );
      expect(resolveSkipPrefix({})).toBe(false);
    });

    it('CLI flag --prefix-user-supplied-names wins over cdk.json prefixUserSuppliedNames=false', () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readFileSync).mockReturnValue(
        JSON.stringify({ context: { cdkd: { prefixUserSuppliedNames: false } } })
      );
      expect(resolveSkipPrefix({ prefixUserSuppliedNames: true })).toBe(false);
    });

    it('ignores non-true env var values for CDKD_PREFIX_USER_SUPPLIED_NAMES', () => {
      vi.mocked(existsSync).mockReturnValue(false);
      process.env['CDKD_PREFIX_USER_SUPPLIED_NAMES'] = '1';
      expect(resolveSkipPrefix({})).toBe(true);
      process.env['CDKD_PREFIX_USER_SUPPLIED_NAMES'] = 'yes';
      expect(resolveSkipPrefix({})).toBe(true);
    });

    it('ignores non-boolean cdk.json prefixUserSuppliedNames values', () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readFileSync).mockReturnValue(
        JSON.stringify({ context: { cdkd: { prefixUserSuppliedNames: 'yes' } } })
      );
      expect(resolveSkipPrefix({})).toBe(true);
    });

    // ---- Deprecated env / cdk.json aliases ----
    // (CLI-flag deprecation tested separately on warnDeprecatedNoPrefixCliFlag.)

    it('deprecated CDKD_NO_PREFIX_USER_SUPPLIED_NAMES=true matches new default (still returns true) AND emits warning', () => {
      vi.mocked(existsSync).mockReturnValue(false);
      process.env['CDKD_NO_PREFIX_USER_SUPPLIED_NAMES'] = 'true';
      expect(resolveSkipPrefix({})).toBe(true);
      expect(loggerMock.warn).toHaveBeenCalledWith(
        expect.stringContaining('CDKD_NO_PREFIX_USER_SUPPLIED_NAMES is deprecated')
      );
    });

    it('deprecated cdk.json noPrefixUserSuppliedNames=true matches new default (still returns true) AND emits warning', () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readFileSync).mockReturnValue(
        JSON.stringify({ context: { cdkd: { noPrefixUserSuppliedNames: true } } })
      );
      expect(resolveSkipPrefix({})).toBe(true);
      expect(loggerMock.warn).toHaveBeenCalledWith(
        expect.stringContaining(
          'cdk.json context.cdkd.noPrefixUserSuppliedNames is deprecated'
        )
      );
    });

    it('quiet: true resolves the same value but emits neither deprecation warning (rollback fallback)', () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readFileSync).mockReturnValue(
        JSON.stringify({ context: { cdkd: { noPrefixUserSuppliedNames: true } } })
      );
      process.env['CDKD_NO_PREFIX_USER_SUPPLIED_NAMES'] = 'true';
      expect(resolveSkipPrefix({ quiet: true })).toBe(true);
      expect(loggerMock.warn).not.toHaveBeenCalled();
    });

    it('new --prefix-user-supplied-names overrides deprecated CDKD_NO_PREFIX_USER_SUPPLIED_NAMES env', () => {
      vi.mocked(existsSync).mockReturnValue(false);
      process.env['CDKD_NO_PREFIX_USER_SUPPLIED_NAMES'] = 'true';
      expect(resolveSkipPrefix({ prefixUserSuppliedNames: true })).toBe(false);
    });

    it('new CDKD_PREFIX_USER_SUPPLIED_NAMES env overrides deprecated CDKD_NO_PREFIX_USER_SUPPLIED_NAMES env', () => {
      vi.mocked(existsSync).mockReturnValue(false);
      process.env['CDKD_PREFIX_USER_SUPPLIED_NAMES'] = 'true';
      process.env['CDKD_NO_PREFIX_USER_SUPPLIED_NAMES'] = 'true';
      expect(resolveSkipPrefix({})).toBe(false);
    });

    it('does NOT emit a warning when only the new keys are set', () => {
      vi.mocked(existsSync).mockReturnValue(false);
      process.env['CDKD_PREFIX_USER_SUPPLIED_NAMES'] = 'true';
      resolveSkipPrefix({});
      expect(loggerMock.warn).not.toHaveBeenCalled();
    });
  });

  describe('warnDeprecatedNoPrefixCliFlag', () => {
    beforeEach(() => {
      loggerMock.warn.mockClear();
    });

    it('emits a deprecation warning when --no-prefix-user-supplied-names appears in argv', () => {
      warnDeprecatedNoPrefixCliFlag([
        'node',
        'cdkd',
        'deploy',
        '--no-prefix-user-supplied-names',
      ]);
      expect(loggerMock.warn).toHaveBeenCalledWith(
        expect.stringContaining('--no-prefix-user-supplied-names is deprecated')
      );
    });

    it('emits a deprecation warning when --no-prefix-user-supplied-names=true appears in argv', () => {
      warnDeprecatedNoPrefixCliFlag([
        'node',
        'cdkd',
        'deploy',
        '--no-prefix-user-supplied-names=true',
      ]);
      expect(loggerMock.warn).toHaveBeenCalledWith(
        expect.stringContaining('--no-prefix-user-supplied-names is deprecated')
      );
    });

    it('does NOT emit when only --prefix-user-supplied-names is passed', () => {
      warnDeprecatedNoPrefixCliFlag(['node', 'cdkd', 'deploy', '--prefix-user-supplied-names']);
      expect(loggerMock.warn).not.toHaveBeenCalled();
    });

    it('does NOT emit when neither flag is passed', () => {
      warnDeprecatedNoPrefixCliFlag(['node', 'cdkd', 'deploy']);
      expect(loggerMock.warn).not.toHaveBeenCalled();
    });
  });
});
