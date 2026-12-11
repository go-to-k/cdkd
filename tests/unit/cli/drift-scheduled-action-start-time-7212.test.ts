import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';

/**
 * go-to-k/cdkd#7212: Auto Scaling reads a recurring scheduled action back with
 * the NEXT run as `StartTime`, and advances it after every run. With no
 * `StartTime` declared, the deploy-time baseline must not make `cdkd drift`
 * report it, and `--revert` must not send it back (a past `StartTime` is
 * refused). End to end through `cdkd drift` / `--revert` over a provider that
 * behaves like the Cloud Control handler.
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
let routedBy: 'sdk' | 'cc-api' = 'cc-api';
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProvider: mockRegistryGetProvider,
    getProviderFor: (input: { resourceType: string }) => ({
      provider: mockRegistryGetProvider(input.resourceType),
      provisionedBy: routedBy,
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

vi.mock('../../../src/provisioning/read-only-properties.js', () => ({
  getReadOnlyPropertyPaths: vi.fn(async () => ['Id']),
}));

const mockWriteOnly = vi.hoisted(() =>
  vi.fn<(type: string) => Promise<ReadonlySet<string> | undefined>>()
);
const mockUnreadableCreateOnly = vi.hoisted(() =>
  vi.fn<(type: string, properties: Record<string, unknown>) => ReadonlySet<string>>()
);
vi.mock('../../../src/provisioning/write-only-properties.js', () => ({
  // drift --revert must take the live variant (#7240, #8015).
  tryGetTopLevelWriteOnlyProperties: vi.fn(async () => {
    throw new Error('drift --revert called the snapshot-backed write-only lookup');
  }),
  tryGetLiveTopLevelWriteOnlyProperties: mockWriteOnly,
  getTopLevelKeysHoldingUnreadableCreateOnly: mockUnreadableCreateOnly,
  getSettledWriteOnlyPropertyPaths: () => [],
}));

import { createDriftCommand } from '../../../src/cli/commands/drift.js';
import { stripDerivedEchoMembers } from '../../../src/cli/commands/drift/baseline-keys.js';

const TYPE = 'AWS::AutoScaling::ScheduledAction';
const ID = 'n|g';
const FIRST_RUN = '2026-11-28T20:00:00Z';

let live: Record<string, unknown> = {};
const sentBags: Record<string, unknown>[] = [];

const provider = {
  readCurrentState: async () => ({ ...live }),
  update: async (
    _lid: string,
    physicalId: string,
    _type: string,
    properties: Record<string, unknown>
  ) => {
    sentBags.push(properties);
    if (typeof properties['StartTime'] === 'string' && properties['StartTime'] < '2026-11-29') {
      throw new Error('Given start time is in the past');
    }
    live = { ...live, ...properties, StartTime: '2026-11-29T21:00:00Z' };
    return { physicalId, wasReplaced: false };
  },
};

function liveAction(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ScheduledActionName: 'n',
    AutoScalingGroupName: 'g',
    Recurrence: '0 20 * * *',
    MinSize: 0,
    MaxSize: 1,
    EndTime: 'null',
    StartTime: FIRST_RUN,
    ...overrides,
  };
}

let declared: Record<string, unknown> = {};
function stack(): { state: StackState; etag: string } {
  const action: ResourceState = {
    physicalId: ID,
    resourceType: TYPE,
    properties: {
      AutoScalingGroupName: 'g',
      Recurrence: '0 20 * * *',
      MinSize: 0,
      MaxSize: 1,
      ...declared,
    },
    observedProperties: liveAction(declared),
  };
  return {
    state: {
      version: 3,
      stackName: 'TestStack',
      region: 'us-east-1',
      resources: { Sa: action },
      outputs: {},
      lastModified: 0,
    },
    etag: '"etag-1"',
  };
}

let exitSpy: ReturnType<typeof vi.spyOn>;
let stdout = '';

async function runDrift(flags: string[]): Promise<number | undefined> {
  const original = process.stdout.write.bind(process.stdout);
  stdout = '';
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  exitSpy.mockClear();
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
  return calls.length === 0 ? 0 : (calls[calls.length - 1]![0] as number | undefined);
}

describe('cdkd drift on a recurring scheduled action whose StartTime AWS advanced (go-to-k/cdkd#7212)', () => {
  beforeEach(() => {
    mockGetState.mockReset();
    mockListStacks.mockReset();
    mockRegistryGetProvider.mockReset();
    mockRegistryGetProvider.mockImplementation(() => provider);
    mockListStacks.mockResolvedValue([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockImplementation(async () => stack());
    sentBags.length = 0;
    declared = {};
    routedBy = 'cc-api';
    mockWriteOnly.mockReset();
    mockWriteOnly.mockResolvedValue(new Set());
    mockUnreadableCreateOnly.mockReset();
    mockUnreadableCreateOnly.mockReturnValue(new Set());
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
  });

  it('is clean after the first run advanced the undeclared StartTime', async () => {
    live = liveAction({ StartTime: '2026-11-29T20:00:00Z' });
    expect(await runDrift([])).toBe(0);
  });

  it('--revert of an out-of-band recurrence sends no StartTime', async () => {
    live = liveAction({ Recurrence: '30 21 * * *', StartTime: '2026-11-28T21:30:00Z' });
    expect(await runDrift([])).toBe(1);

    expect(await runDrift(['--revert', '--yes'])).toBe(0);
    expect(sentBags).toHaveLength(1);
    expect(sentBags[0]).toMatchObject({ Recurrence: '0 20 * * *' });
    expect(sentBags[0]).not.toHaveProperty('StartTime');
  });

  it('still reports a declared StartTime that changed', async () => {
    declared = { StartTime: '2027-01-01T00:00:00Z' };
    live = liveAction({ StartTime: '2027-02-01T00:00:00Z' });
    expect(await runDrift([])).toBe(1);
  });
});

describe('stripDerivedEchoMembers: a top-level, undeclared-only echo (go-to-k/cdkd#7212)', () => {
  const bag = { Recurrence: '0 20 * * *', StartTime: FIRST_RUN, MaxSize: 1 };

  it('drops an undeclared StartTime beside Recurrence, without mutating the bag', () => {
    expect(stripDerivedEchoMembers(TYPE, bag, { Recurrence: '0 20 * * *' })).toEqual({
      Recurrence: '0 20 * * *',
      MaxSize: 1,
    });
    expect(bag.StartTime).toBe(FIRST_RUN);
  });

  it.each([
    ['a declared StartTime', { Recurrence: '0 20 * * *', StartTime: FIRST_RUN }],
    ['no declared bag at all', undefined],
  ])('returns the bag by identity for %s', (_l, decl) => {
    expect(stripDerivedEchoMembers(TYPE, bag, decl)).toBe(bag);
  });

  it('applies only undeclared-only rules under undeclaredOnlyRules (the overlaid revert bag)', () => {
    expect(
      stripDerivedEchoMembers(TYPE, bag, { Recurrence: '0 20 * * *' }, { undeclaredOnlyRules: true })
    ).toEqual({ Recurrence: '0 20 * * *', MaxSize: 1 });
    // A #6497 pair the overlay put back is left whole.
    const rules = {
      RotationRules: { ScheduleExpression: 'rate(10 days)', AutomaticallyAfterDays: 30 },
    };
    expect(
      stripDerivedEchoMembers('AWS::SecretsManager::RotationSchedule', rules, {}, {
        undeclaredOnlyRules: true,
      })
    ).toBe(rules);
  });

  it('keeps a StartTime with no Recurrence beside it (a one-time action)', () => {
    const once = { StartTime: FIRST_RUN, MaxSize: 1 };
    expect(stripDerivedEchoMembers(TYPE, once, {})).toBe(once);
  });
});
