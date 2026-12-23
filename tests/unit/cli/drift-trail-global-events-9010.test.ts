import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';

// go-to-k/cdkd#9010: a template that omits IncludeGlobalServiceEvents leaves the
// trail true (created by an older cdkd) or false (created now). Neither is drift.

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
  getAwsClients: () => ({ clientsForRegion: () => ({}) }),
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
  const actual = await importOriginal<typeof import('../../../src/provisioning/write-only-properties.js')>();
  return {
    ...actual,
    tryGetTopLevelWriteOnlyProperties: vi.fn(async (type: string) =>
      actual.getSnapshotTopLevelWriteOnlyProperties(type)
    ),
  };
});

const trailSend = vi.hoisted(() => vi.fn());
vi.mock('@aws-sdk/client-cloudtrail', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-cloudtrail')>()),
  CloudTrailClient: function CloudTrailClient() {
    return { send: trailSend, config: { region: async () => 'us-east-1' } };
  },
}));
vi.mock('@aws-sdk/client-sts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-sts')>()),
  STSClient: function STSClient() {
    return { send: async () => ({ Account: '000000000000' }), config: {} };
  },
}));

import { createDriftCommand } from '../../../src/cli/commands/drift.js';
import { clearWriteOnlyDriftPathsCache } from '../../../src/cli/commands/drift/baseline-keys.js';
import { CloudTrailProvider } from '../../../src/provisioning/providers/cloudtrail-provider.js';

const ARN = 'arn:aws:cloudtrail:us-east-1:0:trail/t';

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

let live: { multiRegion: boolean; globalEvents: boolean };
let exitSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.clearAllMocks();
  logged.lines.length = 0;
  clearWriteOnlyDriftPathsCache();
  exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
    throw new Error('exit');
  }) as never);
  registry.provider = new CloudTrailProvider();
  trailSend.mockImplementation(async (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
    switch (command.constructor.name) {
      case 'GetTrailCommand':
        return {
          Trail: {
            Name: 't',
            TrailARN: ARN,
            S3BucketName: 'b',
            IsMultiRegionTrail: live.multiRegion,
            IncludeGlobalServiceEvents: live.globalEvents,
          },
        };
      case 'GetTrailStatusCommand':
        return { IsLogging: true };
      case 'GetEventSelectorsCommand':
        return { EventSelectors: [{ ReadWriteType: 'All', IncludeManagementEvents: true }] };
      case 'UpdateTrailCommand': {
        const sent = command.input;
        live = {
          multiRegion: (sent['IsMultiRegionTrail'] as boolean | undefined) ?? live.multiRegion,
          globalEvents: (sent['IncludeGlobalServiceEvents'] as boolean | undefined) ?? live.globalEvents,
        };
        return { TrailARN: ARN };
      }
      default:
        return {};
    }
  });
});
afterEach(() => {
  exitSpy.mockRestore();
});

async function report(
  properties: Record<string, unknown>,
  observed: 'captured' | 'none',
  args: string[] = []
): Promise<string> {
  const provider = new CloudTrailProvider();
  const observedProperties =
    observed === 'captured'
      ? ((await provider.readCurrentState(ARN, 'Trail', 'AWS::CloudTrail::Trail')) as Record<
          string,
          unknown
        >)
      : undefined;
  mockGetState.mockResolvedValue({
    state: {
      version: 18,
      stackName: 'TestStack',
      region: 'us-east-1',
      resources: {
        Trail: {
          physicalId: ARN,
          resourceType: 'AWS::CloudTrail::Trail',
          properties: { S3BucketName: 'b', IsLogging: true, ...properties },
          ...(observedProperties && { observedProperties }),
          attributes: {},
          dependencies: [],
          provisionedBy: 'sdk',
        } as ResourceState,
      },
      outputs: {},
      lastModified: 1,
    } as StackState,
    etag: 'e',
  });
  const out = await runDrift(args);
  return out + logged.lines.join('\n');
}

describe('cdkd drift on a trail whose template omits IncludeGlobalServiceEvents', () => {
  const cases = (['captured', 'none'] as const).flatMap((observed) =>
    [
      { multiRegion: false, globalEvents: true },
      { multiRegion: false, globalEvents: false },
      { multiRegion: true, globalEvents: true },
    ].map((state) => ({ observed, ...state }))
  );
  it.each(cases)('is clean: %o', async ({ observed, ...state }) => {
    live = state;
    const text = await report(
      state.multiRegion ? { IsMultiRegionTrail: true } : {},
      observed
    );
    expect(text).toContain('no drift detected');
    expect(text).not.toContain('IncludeGlobalServiceEvents');
  });

  it('still reports a declared value that differs from AWS', async () => {
    live = { multiRegion: false, globalEvents: false };
    expect(await report({ IncludeGlobalServiceEvents: true }, 'none')).toContain(
      'IncludeGlobalServiceEvents'
    );
  });
});

describe('cdkd drift --revert on a trail that declares IncludeGlobalServiceEvents: false', () => {
  const updates = (): unknown[] =>
    trailSend.mock.calls.filter((c) => c[0].constructor.name === 'UpdateTrailCommand');

  // A revert that AWS did not apply is read again after a wait.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const reverted = async (properties: Record<string, unknown>): Promise<string> => {
    const run = report(properties, 'none', ['--revert', '--yes']);
    for (let i = 0; i < 10; i++) await vi.advanceTimersByTimeAsync(5_000);
    return run;
  };

  it('refuses when multi-region was also turned on by hand and nothing recorded it', async () => {
    live = { multiRegion: true, globalEvents: true };
    const text = await reverted({ IncludeGlobalServiceEvents: false });
    expect(text).toContain('drift --revert not sent');
    expect(text).toContain('the live trail is multi-region');
    expect(text).toContain('Declare IsMultiRegionTrail: false and deploy');
    expect(text).toContain('Nothing on this trail was reverted');
    // The template edit fixes this, so nothing may advise a re-create.
    expect(text).not.toMatch(/re-create|destroy/);
    expect(updates()).toEqual([]);
  });

  it('still reverts a declared single-region trail', async () => {
    live = { multiRegion: true, globalEvents: true };
    await reverted({ IsMultiRegionTrail: false, IncludeGlobalServiceEvents: false });
    expect(updates()).toHaveLength(1);
    expect(live).toEqual({ multiRegion: false, globalEvents: false });
  });
});
