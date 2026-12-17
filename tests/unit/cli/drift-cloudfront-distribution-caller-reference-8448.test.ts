import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';

// go-to-k/cdkd#8448: `DistributionConfig.CallerReference` is not a
// CloudFormation member (the registry schema's `DistributionConfig` is closed
// without it), so it is no longer declared drift-unknown: the read returns it.
// cdkd mints its own at create (issue #2079), and a record written before the
// #7944 pre-flight refused a template carrying one may still hold the
// template's value. Real `cdkd drift`, real Distribution provider, a mocked
// CloudFront client answering with the shape `GetDistributionConfig` documents.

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
import { CloudFrontDistributionProvider } from '../../../src/provisioning/providers/cloudfront-distribution-provider.js';
import { unsettledAfterUpdate } from '../../../src/deployment/unsettled-convergence.js';

const DIST_ID = 'E1ABCDEF123456';
const TYPE = 'AWS::CloudFront::Distribution';
/** The token cdkd minted at create; the template's own value never reaches AWS. */
const MINTED = 'cdkd-0123456789abcdef';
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
    .filter((cmd) => cmd.constructor.name === 'UpdateDistributionCommand')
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
  DistributionConfig: {
    Comment: 'cdk-dist',
    Enabled: true,
    ...(withReference && { CallerReference: 'Dist' }),
  },
});

const stackOf = (properties: Record<string, unknown>, extra: Partial<ResourceState> = {}) => ({
  state: {
    version: STATE_SCHEMA_VERSION_CURRENT,
    stackName: 'TestStack',
    region: 'us-east-1',
    resources: {
      Dist: {
        physicalId: DIST_ID,
        resourceType: TYPE,
        properties,
        attributes: { Id: DIST_ID, DomainName: 'd111.cloudfront.net' },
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
  live.comment = 'cdk-dist';
  clearWriteOnlyDriftPathsCache();
  cfSend.mockReset().mockImplementation(
    async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
      switch (cmd.constructor.name) {
        case 'GetDistributionConfigCommand':
          return {
            ETag: 'etag',
            DistributionConfig: { CallerReference: MINTED, Comment: live.comment, Enabled: true },
          };
        case 'GetDistributionCommand':
          return {
            ETag: 'etag',
            Distribution: {
              Id: DIST_ID,
              ARN: `arn:aws:cloudfront::<ACCOUNT_ID>:distribution/${DIST_ID}`,
              Status: 'Deployed',
              DomainName: 'd111.cloudfront.net',
              DistributionConfig: { CallerReference: MINTED, Comment: live.comment, Enabled: true },
            },
          };
        case 'ListTagsForResourceCommand':
          return { Tags: { Items: [] } };
        case 'UpdateDistributionCommand': {
          const config = cmd.input['DistributionConfig'] as Record<string, unknown>;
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
  registry.provider = new CloudFrontDistributionProvider();
  saved.mockReset().mockResolvedValue('"etag-2"');
  exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
    throw new Error('__exit__');
  }) as never);
});
afterEach(() => {
  exitSpy.mockRestore();
});

describe('AWS::CloudFront::Distribution CallerReference (go-to-k/cdkd#8448)', () => {
  it('declares no drift-unknown path: the read returns CallerReference', () => {
    const provider: ResourceProvider = new CloudFrontDistributionProvider();
    expect(provider.getDriftUnknownPaths).toBeUndefined();
  });

  it('strips CallerReference from a Distribution bag only, by identity otherwise', () => {
    const provider = new CloudFrontDistributionProvider();
    const withRef = templateProps(true);
    expect(provider.canonicalizeDriftProperties(TYPE, withRef)).toEqual(templateProps(false));
    expect(withRef).toEqual(templateProps(true));
    const without = templateProps(false);
    expect(provider.canonicalizeDriftProperties(TYPE, without)).toBe(without);
    expect(provider.canonicalizeUnsettledProperties(TYPE, withRef)).toEqual(templateProps(false));
    expect(provider.canonicalizeDriftProperties('AWS::S3::Bucket', withRef)).toBe(withRef);
  });

  for (const withReference of [true, false]) {
    const label = withReference ? 'a record holding a CallerReference' : 'a record without one';

    it(`${label}: an untouched distribution is clean against its template baseline`, async () => {
      mockGetState.mockResolvedValue(stackOf(templateProps(withReference)));
      expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
      expect(exitCode()).toBe(0);
    });

    // Coverage, not the fix: an observed baseline is the read's own shape.
    it(`${label}: an untouched distribution is clean against an observed baseline`, async () => {
      const observed = (await new CloudFrontDistributionProvider().readCurrentState(
        DIST_ID,
        'Dist',
        TYPE
      )) as Record<string, unknown>;
      mockGetState.mockResolvedValue(stackOf(templateProps(withReference), { observedProperties: observed }));
      expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
      expect(exitCode()).toBe(0);
    });

    it(`${label}: an out-of-band Comment is reported alone and reverted with the minted reference`, async () => {
      mockGetState.mockResolvedValue(stackOf(templateProps(withReference)));
      live.comment = 'changed in the console';
      expect(driftedPaths(await runDrift(['--json']))).toEqual(['DistributionConfig.Comment']);
      expect(exitCode()).toBe(1);

      exitSpy.mockClear();
      logged.lines.length = 0;
      await runDrift(['--revert', '--yes']);
      expect(exitCode()).toBe(0);
      expect(logged.lines.join('\n')).not.toMatch(/does not yet show|unsettled/);
      const sent = updates();
      expect(sent).toHaveLength(1);
      expect(sent[0]!['DistributionConfig']).toEqual(
        expect.objectContaining({ CallerReference: MINTED, Comment: 'cdk-dist' })
      );
      expect(live.comment).toBe('cdk-dist');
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
        provider: new CloudFrontDistributionProvider(),
        logicalId: 'Dist',
        physicalId: DIST_ID,
        resourceType: TYPE,
        recordedProperties: desired,
        names: new Set(['DistributionConfig']),
        desired,
      });
      expect(kept).toEqual([]);
    });
  }

  it('an update whose Comment AWS does not show stays unsettled', async () => {
    const desired = templateProps(true);
    live.comment = 'not yet applied';
    const kept = await unsettledAfterUpdate({
      provider: new CloudFrontDistributionProvider(),
      logicalId: 'Dist',
      physicalId: DIST_ID,
      resourceType: TYPE,
      recordedProperties: desired,
      names: new Set(['DistributionConfig']),
      desired,
    });
    expect(kept).toEqual(['DistributionConfig']);
  });
});
