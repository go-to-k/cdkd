import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';

/**
 * go-to-k/cdkd#7510: Application Auto Scaling raised a provisioned table's
 * write capacity and an ECS service's desired count. `cdkd drift` reported
 * both as drift, and `--revert` lowered them back to the template's initial
 * values (below the scalable target's own MinCapacity). End to end through
 * `cdkd drift` / `--revert` over in-memory providers: the scaled values are
 * not drift and are never written, while a genuine drift on another property
 * of the same resource is still reported and reverted.
 */

const mockInfo = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/logger.js', () => ({
  reserveStdoutForPayload: vi.fn(),
  getLogger: () => ({
    setLevel: vi.fn(),
    getLevel: () => 'info',
    debug: vi.fn(),
    info: mockInfo,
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

const TABLE = 'MyTable-ABC';
const SERVICE = 'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/svc';

/** Live AWS, per physical id; each provider reads and writes it. */
let live: Record<string, Record<string, unknown>> = {};
const sent: Array<{ physicalId: string; properties: Record<string, unknown> }> = [];

const inMemoryProvider = {
  readCurrentState: async (physicalId: string) => structuredClone(live[physicalId]),
  update: async (
    _lid: string,
    physicalId: string,
    _type: string,
    properties: Record<string, unknown>
  ) => {
    sent.push({ physicalId, properties: structuredClone(properties) });
    live[physicalId] = structuredClone(properties);
    return { physicalId, wasReplaced: false };
  },
};

const tableBag = (write: number, gsiWrite: number, protection = false) => ({
  TableName: TABLE,
  BillingMode: 'PROVISIONED',
  DeletionProtectionEnabled: protection,
  ProvisionedThroughput: { ReadCapacityUnits: 1, WriteCapacityUnits: write },
  GlobalSecondaryIndexes: [
    { IndexName: 'gsi', ProvisionedThroughput: { ReadCapacityUnits: 1, WriteCapacityUnits: gsiWrite } },
  ],
});
const serviceBag = (count: number, grace = 0) => ({
  ServiceName: 'svc',
  DesiredCount: count,
  HealthCheckGracePeriodSeconds: grace,
});

const target = (resourceId: string, dimension: string): ResourceState =>
  ({
    physicalId: `${resourceId}|${dimension}|x`,
    resourceType: 'AWS::ApplicationAutoScaling::ScalableTarget',
    properties: {
      ResourceId: resourceId,
      ScalableDimension: dimension,
      ServiceNamespace: dimension.split(':')[0],
      MinCapacity: 2,
      MaxCapacity: 4,
    },
    observedProperties: {
      ResourceId: resourceId,
      ScalableDimension: dimension,
      ServiceNamespace: dimension.split(':')[0],
      MinCapacity: 2,
      MaxCapacity: 4,
    },
  }) as ResourceState;

function stack(withTargets: boolean): { state: StackState; etag: string } {
  const resources: Record<string, ResourceState> = {
    Table: {
      physicalId: TABLE,
      resourceType: 'AWS::DynamoDB::Table',
      properties: tableBag(1, 1),
      observedProperties: tableBag(1, 1),
    } as ResourceState,
    Service: {
      physicalId: SERVICE,
      resourceType: 'AWS::ECS::Service',
      properties: { ...serviceBag(1), Cluster: 'my-cluster' },
      observedProperties: serviceBag(1),
    } as ResourceState,
  };
  if (withTargets) {
    resources['WriteScaling'] = target(`table/${TABLE}`, 'dynamodb:table:WriteCapacityUnits');
    resources['IndexScaling'] = target(`table/${TABLE}/index/gsi`, 'dynamodb:index:WriteCapacityUnits');
    resources['TaskCount'] = target('service/my-cluster/svc', 'ecs:service:DesiredCount');
  }
  return {
    state: {
      version: 3,
      stackName: 'TestStack',
      region: 'us-east-1',
      resources,
      outputs: {},
      lastModified: 0,
    },
    etag: '"etag-1"',
  };
}

let exitSpy: ReturnType<typeof vi.spyOn>;

async function runDrift(flags: string[]): Promise<number> {
  exitSpy.mockClear();
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = (() => true) as typeof process.stdout.write;
  try {
    const cmd = createDriftCommand();
    cmd.exitOverride();
    await cmd.parseAsync(['TestStack', ...flags], { from: 'user' });
  } catch {
    // The command exits through the stubbed `process.exit`.
  } finally {
    process.stdout.write = original;
  }
  const calls = exitSpy.mock.calls;
  return calls.length === 0 ? 0 : ((calls[calls.length - 1]![0] as number | undefined) ?? 0);
}

const infoLines = (): string[] => mockInfo.mock.calls.map((c) => String(c[0]));

describe('cdkd drift on properties Application Auto Scaling owns (go-to-k/cdkd#7510)', () => {
  beforeEach(() => {
    mockGetState.mockReset();
    mockListStacks.mockReset();
    mockRegistryGetProvider.mockReset();
    mockRegistryGetProvider.mockImplementation(() => inMemoryProvider);
    mockListStacks.mockResolvedValue([{ stackName: 'TestStack', region: 'us-east-1' }]);
    sent.length = 0;
    live = {
      [TABLE]: tableBag(4, 3),
      [SERVICE]: serviceBag(3),
    };
    for (const [, r] of Object.entries(stack(true).state.resources)) {
      if (r.resourceType === 'AWS::ApplicationAutoScaling::ScalableTarget') {
        live[r.physicalId] = structuredClone(r.observedProperties!);
      }
    }
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
  });

  it('reports no drift for the scaled capacity and desired count, and names them', async () => {
    mockGetState.mockResolvedValue(stack(true));

    expect(await runDrift([])).toBe(0);
    const lines = infoLines();
    expect(lines.filter((l) => l.startsWith('Table (AWS::DynamoDB::Table): '))).toHaveLength(1);
    const table = lines.find((l) => l.startsWith('Table '))!;
    expect(table).toContain('ProvisionedThroughput.WriteCapacityUnits (set by WriteScaling,');
    expect(table).toContain(
      'GlobalSecondaryIndexes[IndexName=gsi].ProvisionedThroughput.WriteCapacityUnits (set by IndexScaling,'
    );
    expect(lines.find((l) => l.startsWith('Service '))).toContain('DesiredCount (set by TaskCount,');
  });

  it('without the scalable targets, the same values are drift', async () => {
    mockGetState.mockResolvedValue(stack(false));

    expect(await runDrift([])).toBe(1);
    expect(infoLines().filter((l) => l.includes('set by'))).toEqual([]);
  });

  it('--revert writes nothing when only the scaled values moved', async () => {
    mockGetState.mockResolvedValue(stack(true));

    expect(await runDrift(['--revert', '--yes'])).toBe(0);
    expect(sent).toEqual([]);
    expect(live[TABLE]).toEqual(tableBag(4, 3));
    expect(live[SERVICE]).toEqual(serviceBag(3));
  });

  it('--revert of a genuine drift on the same resources keeps the scaled values live', async () => {
    live[TABLE] = tableBag(4, 3, true);
    live[SERVICE] = serviceBag(3, 60);
    mockGetState.mockResolvedValue(stack(true));

    expect(await runDrift([])).toBe(1);
    await runDrift(['--revert', '--yes']);

    expect(sent.map((s) => s.physicalId).sort()).toEqual([SERVICE, TABLE].sort());
    expect(live[TABLE]).toEqual(tableBag(4, 3, false));
    expect(live[SERVICE]).toMatchObject(serviceBag(3, 0));
  });

  it('--revert of an unowned member beside a scaled one (same block) restores it alone', async () => {
    // ReadCapacityUnits has no scalable target: a genuine out-of-band change in
    // the block whose WriteCapacityUnits the target owns, and in the GSI list.
    live[TABLE] = {
      ...tableBag(4, 3),
      ProvisionedThroughput: { ReadCapacityUnits: 5, WriteCapacityUnits: 4 },
      GlobalSecondaryIndexes: [
        { IndexName: 'gsi', ProvisionedThroughput: { ReadCapacityUnits: 6, WriteCapacityUnits: 3 } },
      ],
    };
    mockGetState.mockResolvedValue(stack(true));

    expect(await runDrift([])).toBe(1);
    await runDrift(['--revert', '--yes']);

    expect(live[TABLE]).toEqual(tableBag(4, 3));
  });
});
