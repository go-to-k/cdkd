import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';

/**
 * go-to-k/cdkd#7985 (recurrence of #7980 on the Cloud Control route): a Cloud
 * Control read reports an EC2 CIDR canonical (MEASURED us-east-1 2026-12-10:
 * `VPCCidrBlock` `10.1.0.5/16` reads `10.1.0.0/16`, `SubnetCidrReservation`
 * `10.0.1.133/26` reads `10.0.1.128/26`, `SecurityGroupEgress`
 * `2001:DB8:0:0::/64` reads `2001:db8::/64`), while a record with no observed
 * capture compares against the template's spelling.
 *
 * Generated over the class's input space: every row of the shared table ×
 * non-canonical spellings of several networks, through BOTH providers' pair
 * canonicalizers, and end to end through `cdkd drift` on each route; a
 * different network through the same doors must still be drift.
 */

vi.mock('../../../src/utils/logger.js', () => {
  const child = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
  };
  return {
    reserveStdoutForPayload: vi.fn(),
    getLogger: () => ({
      setLevel: vi.fn(),
      getLevel: () => 'info',
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      child: () => child,
    }),
  };
});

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
  getAwsClients: () => {
    const client = { send: vi.fn(), config: { region: () => Promise.resolve('us-east-1') } };
    return { cloudControl: client, ec2: client, ec2SingleSend: client };
  },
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

const routed = vi.hoisted(() => ({
  provider: undefined as unknown,
  by: 'cc-api' as 'sdk' | 'cc-api',
}));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProvider: () => routed.provider,
    getProviderFor: () => ({ provider: routed.provider, provisionedBy: routed.by }),
    shouldSkipResource: () => false,
    setCustomResourceResponseBucket: vi.fn(),
  })),
}));

vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));

vi.mock('../../../src/provisioning/read-only-properties.js', () => ({
  getReadOnlyPropertyPaths: vi.fn(async () => []),
}));

vi.mock('../../../src/provisioning/write-only-properties.js', () => ({
  // drift --revert must take the live variant (#7240, #8015).
  tryGetTopLevelWriteOnlyProperties: vi.fn(async () => {
    throw new Error('drift --revert called the snapshot-backed write-only lookup');
  }),
  tryGetLiveTopLevelWriteOnlyProperties: vi.fn(async () => new Set()),
  getTopLevelKeysHoldingUnreadableCreateOnly: vi.fn(() => new Set()),
  getSettledWriteOnlyPropertyPaths: () => [],
}));

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';
import { EC2_DRIFT_CIDR_KEYS } from '../../../src/provisioning/providers/ec2/cidr-spelling.js';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';
import { createDriftCommand } from '../../../src/cli/commands/drift.js';
import type { ResourceProvider } from '../../../src/types/resource.js';

// ---- the input space: each spelling built from a known network

type Case = { spelling: string; canonical: string; other: string };
const V4: Case[] = [
  { spelling: '10.1.0.5/16', canonical: '10.1.0.0/16', other: '10.2.0.0/16' },
  { spelling: '10.0.1.133/26', canonical: '10.0.1.128/26', other: '10.0.1.192/26' },
  { spelling: '172.16.47.255/20', canonical: '172.16.32.0/20', other: '172.16.48.0/20' },
  { spelling: '0.0.0.1/0', canonical: '0.0.0.0/0', other: '128.0.0.0/1' },
];
const V6: Case[] = [
  { spelling: '2001:DB8:0:0::/64', canonical: '2001:db8::/64', other: '2001:db8:0:1::/64' },
  { spelling: '2001:0db8:0000:0000::5/64', canonical: '2001:db8::/64', other: '2001:db9::/64' },
  { spelling: '2600:1F18:40C1:A8FF::/56', canonical: '2600:1f18:40c1:a800::/56', other: '2600:1f18:40c1:a900::/56' },
];
const isV6Key = (key: string): boolean => /Ipv6/.test(key);

const ROWS = Object.entries(EC2_DRIFT_CIDR_KEYS).flatMap(([type, keys]) =>
  keys.flatMap((key) => (isV6Key(key) ? V6 : V4).map((c) => ({ type, key, ...c })))
);

describe('the CIDR spelling table (go-to-k/cdkd#7985)', () => {
  it('holds the measured Cloud Control rows beside the #7980 ones', () => {
    for (const [type, key] of [
      ['AWS::EC2::VPCCidrBlock', 'CidrBlock'],
      ['AWS::EC2::SubnetCidrReservation', 'Cidr'],
      ['AWS::EC2::SecurityGroupEgress', 'CidrIp'],
      ['AWS::EC2::SecurityGroupEgress', 'CidrIpv6'],
      ['AWS::EC2::Route', 'DestinationCidrBlock'],
    ] as const) {
      expect(EC2_DRIFT_CIDR_KEYS[type]).toContain(key);
    }
    // Every spelling differs from its network, or the case asserts nothing.
    expect(ROWS.every((r) => r.spelling !== r.canonical)).toBe(true);
    expect(ROWS.length).toBeGreaterThanOrEqual(40);
  });
});

describe.each([
  ['CloudControlProvider', () => new CloudControlProvider() as ResourceProvider],
  ['EC2Provider', () => new EC2Provider() as ResourceProvider],
])('%s.canonicalizeDriftPair over every CIDR row', (_name, make) => {
  const provider = make();

  it.each(ROWS)('$type $key: $spelling is the live $canonical, not $other', async (r) => {
    const baseline = { [r.key]: r.spelling, Other: 'x' };
    const same = await provider.canonicalizeDriftPair!(r.type, baseline, { [r.key]: r.canonical, Other: 'x' }, {});
    expect(calculateResourceDrift(same.baseline, same.aws)).toEqual([]);
    // The baseline is what --revert sends and --accept keeps: never rewritten.
    expect(same.baseline).toBe(baseline);
    const moved = await provider.canonicalizeDriftPair!(r.type, baseline, { [r.key]: r.other, Other: 'x' }, {});
    expect(calculateResourceDrift(moved.baseline, moved.aws).map((d) => d.path)).toEqual([r.key]);
  });

  it('returns both bags by identity for a type outside the table', async () => {
    const baseline = { CidrBlock: '10.1.0.5/16' };
    const aws = { CidrBlock: '10.1.0.0/16' };
    const pair = await provider.canonicalizeDriftPair!('AWS::Example::Thing', baseline, aws, {});
    expect(pair.baseline).toBe(baseline);
    expect(pair.aws).toBe(aws);
  });
});

it('EC2Provider SecurityGroupIngress: the undeclared owner strip and the CIDR alignment both apply', async () => {
  const provider = new EC2Provider() as ResourceProvider;
  const type = 'AWS::EC2::SecurityGroupIngress';
  const baseline = { CidrIp: '10.40.0.5/16', SourceSecurityGroupOwnerId: '123456789012' };
  const same = await provider.canonicalizeDriftPair!(type, baseline, { CidrIp: '10.40.0.0/16' }, {});
  expect(same.baseline).toEqual({ CidrIp: '10.40.0.5/16' });
  expect(calculateResourceDrift(same.baseline, same.aws)).toEqual([]);
  const moved = await provider.canonicalizeDriftPair!(type, baseline, { CidrIp: '10.41.0.0/16' }, {});
  expect(calculateResourceDrift(moved.baseline, moved.aws).map((d) => d.path)).toEqual(['CidrIp']);
});

// ---- end to end: `cdkd drift` over a record with no observed baseline

let live: Record<string, unknown> = {};
let record: ResourceState;

function stack(): { state: StackState; etag: string } {
  return {
    state: {
      version: 3,
      stackName: 'TestStack',
      region: 'us-east-1',
      resources: { R: record },
      outputs: {},
      lastModified: 0,
    },
    etag: '"etag-1"',
  };
}

let exitSpy: ReturnType<typeof vi.spyOn>;

async function runDrift(): Promise<number | undefined> {
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = (() => true) as typeof process.stdout.write;
  exitSpy.mockClear();
  try {
    const cmd = createDriftCommand();
    cmd.exitOverride();
    await cmd.parseAsync(['TestStack'], { from: 'user' });
  } catch {
    // The command exits through the stubbed `process.exit`.
  } finally {
    process.stdout.write = original;
  }
  const calls = exitSpy.mock.calls;
  return calls.length === 0 ? 0 : (calls[calls.length - 1]![0] as number | undefined);
}

describe('cdkd drift on a Cloud-Control-routed record with no observed baseline (go-to-k/cdkd#7985)', () => {
  beforeEach(() => {
    mockGetState.mockReset();
    mockListStacks.mockReset();
    mockListStacks.mockResolvedValue([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockImplementation(async () => stack());
    const cc = new CloudControlProvider();
    cc.readCurrentState = vi.fn(async () => ({ ...live }));
    routed.provider = cc;
    routed.by = 'cc-api';
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
  });

  // One row per measured type, the input selection `cdkd drift` makes itself.
  const MEASURED = [
    { type: 'AWS::EC2::VPCCidrBlock', key: 'CidrBlock', c: V4[0]!, rest: { VpcId: 'vpc-1' } },
    { type: 'AWS::EC2::SubnetCidrReservation', key: 'Cidr', c: V4[1]!, rest: { SubnetId: 'subnet-1', ReservationType: 'explicit' } },
    { type: 'AWS::EC2::SecurityGroupEgress', key: 'CidrIp', c: V4[0]!, rest: { GroupId: 'sg-1', IpProtocol: 'tcp', FromPort: 443, ToPort: 443 } },
    { type: 'AWS::EC2::SecurityGroupEgress', key: 'CidrIpv6', c: V6[0]!, rest: { GroupId: 'sg-1', IpProtocol: 'tcp', FromPort: 444, ToPort: 444 } },
  ];

  it.each(MEASURED)('$type $key: the same network is clean, another is drift', async (m) => {
    record = {
      physicalId: 'id-1',
      resourceType: m.type,
      properties: { ...m.rest, [m.key]: m.c.spelling },
    } as ResourceState;
    live = { ...m.rest, [m.key]: m.c.canonical };
    expect(await runDrift()).toBe(0);
    live = { ...m.rest, [m.key]: m.c.other };
    expect(await runDrift()).toBe(1);
  });
});
