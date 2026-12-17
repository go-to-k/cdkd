import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';

// go-to-k/cdkd#8448: `CloudFrontOriginAccessIdentityConfig.CallerReference` is
// not a CloudFormation member (the registry schema's config is closed on
// `Comment`), so it is no longer declared drift-unknown: the read returns it.
// cdkd mints its own at create, and a record written before the #7944
// pre-flight refused a template carrying one may still hold the template's
// value. Real `cdkd drift`, real OAI provider, a mocked CloudFront client
// answering with the shape `GetCloudFrontOriginAccessIdentity` documents.

const logged = vi.hoisted(() => ({ lines: [] as string[] }));
vi.mock('../../../src/utils/logger.js', () => {
  const log = (...args: unknown[]) => {
    logged.lines.push(args.map(String).join(' '));
  };
  const logger = {
    setLevel: vi.fn(),
    getLevel: () => 'info',
    debug: log,
    info: log,
    warn: log,
    error: log,
  };
  return { reserveStdoutForPayload: vi.fn(), getLogger: () => ({ ...logger, child: () => logger }) };
});
vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
}));

const cfSend = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(() => ({
    get s3() {
      return {};
    },
    get iam() {
      return { send: vi.fn() };
    },
    clientsForRegion: () => ({}),
    destroy: vi.fn(),
  })),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (_clients: unknown, fn: () => unknown) => fn(),
  getAwsClients: () => ({
    cloudFront: { send: cfSend, config: { region: () => Promise.resolve('us-east-1') } },
    ec2: { send: vi.fn() },
    clientsForRegion: () => ({}),
  }),
}));

const mockGetState = vi.fn<() => Promise<{ state: StackState; etag: string } | null>>();
const saved = vi.hoisted(() => vi.fn());
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getState: mockGetState,
    listStacks: vi.fn(async () => [{ stackName: 'TestStack', region: 'us-east-1' }]),
    verifyBucketExists: vi.fn(async () => undefined),
    saveState: (...args: unknown[]) => saved(...args),
  })),
}));
vi.mock('../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    acquireLock: vi.fn(async () => true),
    getLockInfo: vi.fn(async () => undefined),
    releaseLock: vi.fn(async () => undefined),
  })),
}));

const registry = vi.hoisted(() => ({ provider: undefined as unknown }));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProvider: () => registry.provider,
    getProviderFor: () => ({ provider: registry.provider, provisionedBy: 'sdk' }),
    shouldSkipResource: () => false,
    setCustomResourceResponseBucket: vi.fn(),
  })),
}));
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: vi.fn(() => ({ readCurrentState: vi.fn(async () => undefined) })),
}));
vi.mock('../../../src/provisioning/write-only-properties.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/provisioning/write-only-properties.js')>();
  return {
    ...actual,
    tryGetTopLevelWriteOnlyProperties: vi.fn(async (type: string) =>
      actual.getSnapshotTopLevelWriteOnlyProperties(type)
    ),
  };
});
vi.mock('@aws-sdk/client-sts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-sts')>()),
  STSClient: function STSClient() {
    return { send: async () => ({ Account: '000000000000' }), config: {} };
  },
}));

import { createDriftCommand } from '../../../src/cli/commands/drift.js';
import { clearWriteOnlyDriftPathsCache } from '../../../src/cli/commands/drift/baseline-keys.js';
import { CloudFrontOAIProvider } from '../../../src/provisioning/providers/cloudfront-oai-provider.js';
import { unsettledAfterUpdate } from '../../../src/deployment/unsettled-convergence.js';

const OAI_ID = 'E1ABCDEF123456';
const TYPE = 'AWS::CloudFront::CloudFrontOriginAccessIdentity';
/** The token cdkd minted at create; the template's own value never reaches AWS. */
const MINTED = 'TestStack-us-east-1-Oai-a1b2c3';
const live = vi.hoisted(() => ({ comment: '' }));

async function runDrift(args: string[]): Promise<string> {
  const original = process.stdout.write.bind(process.stdout);
  let out = '';
  process.stdout.write = ((chunk: string | Uint8Array) => {
    out += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  try {
    const cmd = createDriftCommand();
    cmd.exitOverride();
    await cmd.parseAsync(['TestStack', '--state-bucket', 'b', '--region', 'us-east-1', ...args], {
      from: 'user',
    });
  } catch {
    // drift exits through the stubbed process.exit
  } finally {
    process.stdout.write = original;
  }
  return out;
}

const updates = () =>
  cfSend.mock.calls
    .map(([cmd]) => cmd as { constructor: { name: string }; input: Record<string, unknown> })
    .filter((cmd) => cmd.constructor.name === 'UpdateCloudFrontOriginAccessIdentityCommand')
    .map((cmd) => cmd.input);

let exitSpy: ReturnType<typeof vi.spyOn>;
const exitCode = (): number | undefined => {
  const calls = exitSpy.mock.calls;
  return calls.length === 0 ? 0 : (calls[calls.length - 1]![0] as number | undefined);
};
const driftedPaths = (out: string): string[] => {
  const [report] = JSON.parse(out) as Array<{ drifted: Array<{ changes: Array<{ path: string }> }> }>;
  return report!.drifted.flatMap((d) => d.changes.map((c) => c.path));
};

/** The template's config; `withReference` adds a CallerReference override. */
const templateProps = (withReference: boolean): Record<string, unknown> => ({
  CloudFrontOriginAccessIdentityConfig: {
    Comment: 'cdk-oai',
    ...(withReference && { CallerReference: 'Oai' }),
  },
});

const stackOf = (properties: Record<string, unknown>, extra: Partial<ResourceState> = {}) => ({
  state: {
    version: STATE_SCHEMA_VERSION_CURRENT,
    stackName: 'TestStack',
    region: 'us-east-1',
    resources: {
      Oai: {
        physicalId: OAI_ID,
        resourceType: TYPE,
        properties,
        attributes: { Id: OAI_ID, S3CanonicalUserId: 'canonical' },
        ...extra,
      } as ResourceState,
    },
    outputs: {},
    lastModified: 0,
  } as StackState,
  etag: '"etag-1"',
});

beforeEach(() => {
  logged.lines.length = 0;
  live.comment = 'cdk-oai';
  clearWriteOnlyDriftPathsCache();
  cfSend.mockReset().mockImplementation(
    async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
      switch (cmd.constructor.name) {
        case 'GetCloudFrontOriginAccessIdentityCommand':
          return {
            ETag: 'etag',
            CloudFrontOriginAccessIdentity: {
              Id: OAI_ID,
              S3CanonicalUserId: 'canonical',
              CloudFrontOriginAccessIdentityConfig: { CallerReference: MINTED, Comment: live.comment },
            },
          };
        case 'UpdateCloudFrontOriginAccessIdentityCommand': {
          const config = cmd.input['CloudFrontOriginAccessIdentityConfig'] as Record<string, unknown>;
          // CloudFront refuses a changed CallerReference (IllegalUpdate).
          if (config['CallerReference'] !== MINTED) throw new Error('IllegalUpdate');
          live.comment = config['Comment'] as string;
          return { ETag: 'etag-2' };
        }
        default:
          return {};
      }
    }
  );
  registry.provider = new CloudFrontOAIProvider();
  saved.mockReset().mockResolvedValue('"etag-2"');
  exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
    throw new Error('__exit__');
  }) as never);
});
afterEach(() => {
  exitSpy.mockRestore();
});

describe('AWS::CloudFront::CloudFrontOriginAccessIdentity CallerReference (go-to-k/cdkd#8448)', () => {
  it('declares no drift-unknown path: the read returns CallerReference', () => {
    const provider: ResourceProvider = new CloudFrontOAIProvider();
    expect(provider.getDriftUnknownPaths).toBeUndefined();
  });

  for (const withReference of [true, false]) {
    const label = withReference ? 'a record holding a CallerReference' : 'a record without one';

    it(`${label}: an untouched identity is clean against its template baseline`, async () => {
      mockGetState.mockResolvedValue(stackOf(templateProps(withReference)));
      expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
      expect(exitCode()).toBe(0);
    });

    // Coverage, not the fix: an observed baseline is the read's own shape.
    it(`${label}: an untouched identity is clean against an observed baseline`, async () => {
      const observed = (await new CloudFrontOAIProvider().readCurrentState(OAI_ID, 'Oai', TYPE)) as Record<
        string,
        unknown
      >;
      mockGetState.mockResolvedValue(stackOf(templateProps(withReference), { observedProperties: observed }));
      expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
      expect(exitCode()).toBe(0);
    });

    it(`${label}: an out-of-band Comment is reported alone and reverted with the minted reference`, async () => {
      mockGetState.mockResolvedValue(stackOf(templateProps(withReference)));
      live.comment = 'changed in the console';
      expect(driftedPaths(await runDrift(['--json']))).toEqual([
        'CloudFrontOriginAccessIdentityConfig.Comment',
      ]);
      expect(exitCode()).toBe(1);

      exitSpy.mockClear();
      logged.lines.length = 0;
      await runDrift(['--revert', '--yes']);
      expect(exitCode()).toBe(0);
      expect(logged.lines.join('\n')).not.toMatch(/does not yet show|unsettled/);
      expect(updates()).toEqual([
        expect.objectContaining({
          CloudFrontOriginAccessIdentityConfig: { CallerReference: MINTED, Comment: 'cdk-oai' },
        }),
      ]);
      expect(live.comment).toBe('cdk-oai');
    });
  }

  // The proof after a successful update compares what it sent with the read.
  // A sent bag holding a recorded CallerReference (an automatic rollback's
  // target, or a template the #7944 pre-flight could not confirm) is settled:
  // update() sends back the live reference, never the bag's.
  for (const withReference of [true, false]) {
    it(`an update sending ${withReference ? 'a recorded' : 'no'} CallerReference settles its config`, async () => {
      const desired = templateProps(withReference);
      const kept = await unsettledAfterUpdate({
        provider: new CloudFrontOAIProvider(),
        logicalId: 'Oai',
        physicalId: OAI_ID,
        resourceType: TYPE,
        recordedProperties: desired,
        names: new Set(['CloudFrontOriginAccessIdentityConfig']),
        desired,
      });
      expect(kept).toEqual([]);
    });
  }

  it('an update whose Comment AWS does not show stays unsettled', async () => {
    const desired = templateProps(true);
    live.comment = 'not yet applied';
    const kept = await unsettledAfterUpdate({
      provider: new CloudFrontOAIProvider(),
      logicalId: 'Oai',
      physicalId: OAI_ID,
      resourceType: TYPE,
      recordedProperties: desired,
      names: new Set(['CloudFrontOriginAccessIdentityConfig']),
      desired,
    });
    expect(kept).toEqual(['CloudFrontOriginAccessIdentityConfig']);
  });
});
