/**
 * go-to-k/cdkd#9815: `drift --revert` of a key noted as not shown only because AWS answers a KMS
 * alias with its key. The provider's alias lookup decides, and any other difference stays refused.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { savedKeyIsSentAlias } from '../../../src/cli/commands/drift/saved-alias-write.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

const logLines = vi.hoisted(() => [] as string[]);
vi.mock('../../../src/utils/logger.js', () => {
  const push =
    (level: string) =>
    (...args: unknown[]): void => {
      logLines.push(`${level} ${args.map(String).join(' ')}`);
    };
  const make = (): Record<string, unknown> => ({
    setLevel: vi.fn(),
    getLevel: () => 'info',
    debug: push('debug'),
    info: push('info'),
    warn: push('warn'),
    error: push('error'),
    child: () => make(),
  });
  return { reserveStdoutForPayload: vi.fn(), getLogger: () => make() };
});
vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
}));
vi.mock('../../../src/utils/aws-clients.ts', () => ({
  AwsClients: vi.fn(() => ({
    get s3() {
      return {};
    },
    destroy: vi.fn(),
  })),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (_clients: unknown, fn: () => unknown) => fn(),
  getAwsClients: () => ({}),
}));
const mockSaveState = vi.fn(async (..._args: unknown[]) => '"etag-2"');
const mockGetState = vi.fn<() => Promise<{ state: StackState; etag: string } | null>>();
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getState: mockGetState,
    listStacks: vi.fn(async () => [{ stackName: 'TestStack', region: 'us-east-1' }]),
    verifyBucketExists: vi.fn(async () => undefined),
    saveState: mockSaveState,
  })),
}));
vi.mock('../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    acquireLock: vi.fn(async () => true),
    getLockInfo: vi.fn(async () => null),
    releaseLock: vi.fn(async () => undefined),
  })),
}));
const mockGetProvider = vi.hoisted(() => vi.fn());
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProvider: (type: string) => mockGetProvider(type),
    getProviderFor: (input: { resourceType: string; provisionedBy?: string }) => ({
      provider: mockGetProvider(input.resourceType),
      provisionedBy: input.provisionedBy ?? 'sdk',
    }),
    shouldSkipResource: () => false,
    setCustomResourceResponseBucket: vi.fn(),
  })),
}));
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: vi.fn(() => ({
    readCurrentState: vi.fn(async () => undefined),
  })),
}));

import { createDriftCommand } from '../../../src/cli/commands/drift.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';

type Bag = Record<string, any>;

const KMS = 'arn:aws:kms:us-east-1:<ACCOUNT_ID>:';
const ALIAS = `${KMS}alias/mine`;
const KEY = `${KMS}key/11111111-1111-1111-1111-111111111111`;
const OTHER = `${KMS}key/22222222-2222-2222-2222-222222222222`;

async function revert(options: {
  sent: Bag;
  baseline: Bag;
  live: Bag;
  aliasNames?: string | Error;
}) {
  const state = {
    version: STATE_SCHEMA_VERSION_CURRENT,
    stackName: 'TestStack',
    region: 'us-east-1',
    resources: {
      Image: {
        physicalId: 'image-1',
        resourceType: 'AWS::Lambda::MicrovmImage',
        attributes: {},
        dependencies: [],
        properties: { Name: 'n', ...options.sent },
        observedProperties: { Name: 'n', ...options.baseline },
        sentUnshownKeys: ['KmsKeyIdentifier'],
      } as ResourceState,
    },
    outputs: {},
    lastModified: 0,
  } as StackState;
  const aws = { live: { Name: 'n', ...options.live } as Bag };
  const looked: string[] = [];
  mockGetState.mockResolvedValue({ state, etag: '"etag-1"' });
  mockGetProvider.mockReturnValue({
    readCurrentState: async () => structuredClone(aws.live),
    update: async (...args: unknown[]) => {
      aws.live = structuredClone(args[3] as Bag);
      return { physicalId: 'image-1', attributes: {} };
    },
    canonicalizeDriftPair: async (_type: string, baseline: Bag, read: Bag) => {
      const own = baseline['KmsKeyIdentifier'];
      if (own !== ALIAS) return { baseline, aws: read };
      looked.push(own);
      if (options.aliasNames instanceof Error) throw options.aliasNames;
      return { baseline: { ...baseline, KmsKeyIdentifier: options.aliasNames }, aws: read };
    },
  });
  const write = vi.spyOn(process.stdout, 'write').mockImplementation((() => true) as never);
  try {
    const cmd = createDriftCommand();
    cmd.exitOverride();
    await cmd.parseAsync(
      ['TestStack', '--state-bucket', 'b', '--region', 'us-east-1', '--revert', '--yes'],
      { from: 'user' }
    );
  } catch {
    // exit / process.exit stub
  } finally {
    write.mockRestore();
  }
  return {
    refused: logLines.join('\n').includes('refused to revert KmsKeyIdentifier'),
    key: aws.live['KmsKeyIdentifier'],
    looked,
  };
}

const byAlias = { sent: { KmsKeyIdentifier: ALIAS }, live: { KmsKeyIdentifier: OTHER } };

describe('drift --revert of a key AWS answers for a KMS alias (go-to-k/cdkd#9815)', () => {
  beforeEach(() => {
    logLines.length = 0;
    mockSaveState.mockClear();
    vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('puts the key back where the alias names the saved one', async () => {
    const result = await revert({ ...byAlias, baseline: { KmsKeyIdentifier: KEY }, aliasNames: KEY });
    expect(result).toMatchObject({ refused: false, key: KEY });
  });

  it.each<[string, Bag, string | Error]>([
    ['the alias names another key than the saved one', { KmsKeyIdentifier: KEY }, OTHER],
    ['the lookup fails', { KmsKeyIdentifier: KEY }, new Error('AccessDenied')],
    ['the saved value is another alias', { KmsKeyIdentifier: `${KMS}alias/old` }, KEY],
  ])('stays refused where %s', async (_what, baseline, aliasNames) => {
    const result = await revert({ ...byAlias, baseline, aliasNames });
    expect(result).toMatchObject({ refused: true, key: OTHER });
  });

  it('stays refused, unasked, where the deploy sent a key and not an alias', async () => {
    const result = await revert({
      ...byAlias,
      sent: { KmsKeyIdentifier: `${KMS}key/33333333-3333-3333-3333-333333333333` },
      baseline: { KmsKeyIdentifier: KEY },
    });
    expect(result).toMatchObject({ refused: true, key: OTHER, looked: [] });
  });

  it.each<[string, Bag, Partial<ResourceState>, boolean]>([
    ['only the alias differs', { Key: KEY }, {}, true],
    ['the read holds a member the template lacks', { Key: KEY, Kept: 30 }, {}, false],
    ['the read after the deploy was missed', { Key: KEY }, { observedCaptureMissed: true }, false],
  ])('a nested key: %s', async (_what, Config, more, expected) => {
    const provider = {
      canonicalizeDriftPair: (_type: string, baseline: Bag, aws: Bag) =>
        Promise.resolve({
          baseline: { Config: { ...(baseline['Config'] as Bag), Key: KEY } },
          aws,
        }),
    } as unknown as ResourceProvider;
    const record = {
      physicalId: 'p-1',
      resourceType: 'Test::Alias::Nested',
      properties: { Config: { Key: ALIAS } },
      observedProperties: { Config },
      ...more,
    } as unknown as ResourceState;
    expect(await savedKeyIsSentAlias(record, 'Config', provider)).toBe(expected);
  });
});
