import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';

/**
 * go-to-k/cdkd#7353: `cdkd drift --revert` records the value the provider
 * reports it applied (`effectiveProperties`) into `observedProperties`. When
 * AWS keeps an element beside the reverted list (`upgrade` beside the declared
 * `postgresql`), that list no longer pairs with the baseline, and the value
 * scan re-spelled the literal around the generated username `postgres` as
 * `{{resolve:...}}ql`. It is recorded as written.
 */

vi.mock('../../../src/utils/logger.js', () => ({
  reserveStdoutForPayload: vi.fn(),
  getLogger: () => ({
    setLevel: vi.fn(),
    getLevel: () => 'info',
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  }),
}));

vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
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

const USERNAME =
  '{{resolve:secretsmanager:arn:aws:secretsmanager:us-east-1:123456789012:secret:Db-AbCdEf:SecretString:username::}}';

vi.mock('../../../src/deployment/intrinsic-resolver/dynamic-refs.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/deployment/intrinsic-resolver/dynamic-refs.js')>();
  return {
    ...actual,
    resolveDynamicReferences: vi.fn(
      async (_r: unknown, leaf: string, ctx: { recordedSecretValues?: Map<string, string> }) => {
        if (!leaf.includes(USERNAME)) return leaf;
        ctx.recordedSecretValues?.set('postgres', USERNAME);
        return leaf.split(USERNAME).join('postgres');
      }
    ),
  };
});

const mockGetState = vi.fn<() => Promise<{ state: StackState; etag: string } | null>>();
const mockSaveState = vi.fn(async () => '"etag-2"');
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
    releaseLock: vi.fn(async () => undefined),
  })),
}));

const mockProvider = vi.fn<() => unknown>();
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProvider: () => mockProvider(),
    getProviderFor: () => ({ provider: mockProvider(), provisionedBy: 'sdk' }),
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

import { createDriftCommand } from '../../../src/cli/commands/drift.js';

const PROPS = { MasterUsername: USERNAME, EnableCloudwatchLogsExports: ['postgresql'] };

function stateOf(): { state: StackState; etag: string } {
  const db: ResourceState = {
    physicalId: 'db-1',
    resourceType: 'AWS::RDS::DBInstance',
    properties: { ...PROPS },
    observedProperties: { ...PROPS },
    attributes: {},
    provisionedBy: 'sdk',
  };
  return {
    state: {
      version: 3,
      stackName: 'TestStack',
      region: 'us-east-1',
      resources: { Db: db },
      outputs: {},
      lastModified: 0,
    },
    etag: '"etag-1"',
  };
}

async function runRevert(): Promise<void> {
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = (() => true) as typeof process.stdout.write;
  try {
    const cmd = createDriftCommand();
    cmd.exitOverride();
    const done = cmd
      .parseAsync(['TestStack', '--revert', '--yes'], { from: 'user' })
      .catch(() => undefined);
    for (let i = 0; i < 10; i++) await vi.advanceTimersByTimeAsync(5_000);
    await done;
  } catch {
    // The command exits through the stubbed `process.exit`.
  } finally {
    process.stdout.write = original;
  }
}

describe('cdkd drift --revert records a declared literal around a secret as written (#7353)', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    mockGetState.mockReset();
    mockSaveState.mockClear();
    mockProvider.mockReset();
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
    vi.useRealTimers();
  });

  it('keeps `postgresql` in the narrowed list AWS reports back', async () => {
    let reads = 0;
    const applied = { MasterUsername: 'postgres', EnableCloudwatchLogsExports: ['postgresql', 'upgrade'] };
    const provider = {
      // Disabled out of band on the first read; what AWS applied afterwards.
      readCurrentState: vi.fn(async () =>
        reads++ === 0 ? { MasterUsername: 'postgres', EnableCloudwatchLogsExports: [] } : { ...applied }
      ),
      update: vi.fn(async () => ({
        physicalId: 'db-1',
        wasReplaced: false,
        effectiveProperties: { ...applied },
      })),
      create: vi.fn(),
      delete: vi.fn(),
    };
    mockProvider.mockReturnValue(provider);
    mockGetState.mockImplementation(async () => stateOf());
    await runRevert();
    expect(provider.update).toHaveBeenCalledTimes(1);
    expect(mockSaveState).toHaveBeenCalled();
    const saved = (mockSaveState.mock.calls.at(-1) as unknown as [string, string, StackState])[2];
    const observed = saved.resources['Db']!.observedProperties!;
    expect(observed['EnableCloudwatchLogsExports']).toEqual(['postgresql', 'upgrade']);
    expect(observed['MasterUsername']).toBe(USERNAME);
    expect(JSON.stringify(saved)).not.toContain('"postgres"');
  });
});
