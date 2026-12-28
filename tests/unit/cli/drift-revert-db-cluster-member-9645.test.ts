import { expect, it, vi } from 'vite-plus/test';
import type { StackState } from '../../../src/types/state.js';

vi.mock('../../../src/utils/logger.js', () => ({
  reserveStdoutForPayload: vi.fn(),
  getLogger: () => ({
    setLevel: vi.fn(),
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
    get iam() {
      return { send: vi.fn() };
    },
    destroy: vi.fn(),
  })),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (_clients: unknown, fn: () => unknown) => fn(),
  getAwsClients: () => ({}),
}));

const mockGetState =
  vi.fn<(stackName: string, region: string) => Promise<{ state: StackState; etag: string } | null>>();
const mockListStacks = vi.fn<() => Promise<Array<{ stackName: string; region?: string }>>>();
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getState: mockGetState,
    listStacks: mockListStacks,
    verifyBucketExists: vi.fn(async () => undefined),
    saveState: vi.fn(async () => '"etag-2"'),
  })),
}));

vi.mock('../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    acquireLock: vi.fn(async () => true),
    releaseLock: vi.fn(async () => undefined),
  })),
}));

const mockRegistryGetProvider = vi.fn<(resourceType: string) => unknown>();
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProvider: mockRegistryGetProvider,
    getProviderFor: (input: { resourceType: string }) => ({
      provider: mockRegistryGetProvider(input.resourceType),
      provisionedBy: 'sdk',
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

async function runRevert(): Promise<void> {
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = (() => true) as typeof process.stdout.write;
  try {
    const cmd = createDriftCommand();
    cmd.exitOverride();
    await cmd.parseAsync(['TestStack', '--revert', '--yes'], { from: 'user' });
  } catch {
    // The command exits through the stubbed `process.exit`.
  } finally {
    process.stdout.write = original;
  }
}


/** What `--revert` sends for a DB instance whose cluster was upgraded after it was created. */
it('drift --revert sends a DB instance the values its cluster left, never the old engine’s (#9645)', async () => {
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
    throw new Error('__exit__');
  }) as never);
  const update = vi.fn().mockResolvedValue({ physicalId: 'member-1' });
  const base = { attributes: {}, dependencies: [], provisionedBy: 'sdk' as const };
  const upgraded = { Engine: 'aurora-postgresql', EngineVersion: '17.12', BackupRetentionPeriod: 3 };
  mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
  mockGetState.mockResolvedValueOnce({
    state: {
      version: 3,
      stackName: 'TestStack',
      region: 'us-east-1',
      resources: {
        Member: {
          ...base,
          physicalId: 'member-1',
          resourceType: 'AWS::RDS::DBInstance',
          properties: { DBClusterIdentifier: 'db' },
          observedProperties: {
            DBClusterIdentifier: 'db',
            EngineVersion: '16.13',
            BackupRetentionPeriod: 7,
            DBParameterGroupName: 'default.aurora-postgresql16',
          },
        },
        Db: {
          ...base,
          physicalId: 'db',
          resourceType: 'AWS::RDS::DBCluster',
          properties: upgraded,
          observedProperties: upgraded,
        },
      },
      outputs: {},
      lastModified: 0,
    } as StackState,
    etag: '"etag-1"',
  });
  mockRegistryGetProvider.mockImplementation((type) => ({
    readCurrentState: async () =>
      type === 'AWS::RDS::DBCluster'
        ? upgraded
        : {
            DBClusterIdentifier: 'db',
            EngineVersion: '17.12',
            BackupRetentionPeriod: 3,
            DBParameterGroupName: 'by-hand',
          },
    update,
  }));

  await runRevert();
  exitSpy.mockRestore();

  expect(update).toHaveBeenCalledTimes(1);
  expect(update.mock.calls[0]![3]).toEqual({
    DBClusterIdentifier: 'db',
    EngineVersion: '17.12',
    BackupRetentionPeriod: 3,
    DBParameterGroupName: 'default.aurora-postgresql17',
  });
});
