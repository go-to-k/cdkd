import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { StackState } from '../../../src/types/state.js';

const logLines = vi.hoisted(() => [] as string[]);
vi.mock('../../../src/utils/logger.js', () => {
  const push = (...args: unknown[]): void => void logLines.push(args.map(String).join(' '));
  const make = (): Record<string, unknown> => ({
    setLevel: vi.fn(),
    getLevel: () => 'info',
    debug: push,
    info: push,
    warn: push,
    error: push,
    child: () => make(),
  });
  return { reserveStdoutForPayload: vi.fn(), getLogger: () => make() };
});
vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(() => ({ s3: {}, destroy: vi.fn() })),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (_clients: unknown, fn: () => unknown) => fn(),
  getAwsClients: () => ({}),
}));
const mockGetState = vi.fn<() => Promise<{ state: StackState; etag: string } | null>>();
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getState: mockGetState,
    listStacks: vi.fn(async () => [{ stackName: 'TestStack', region: 'us-east-1' }]),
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
const provider = { readCurrentState: vi.fn(), update: vi.fn() };
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProvider: () => provider,
    getProviderFor: () => ({ provider, provisionedBy: 'cc-api' }),
    shouldSkipResource: () => false,
    setCustomResourceResponseBucket: vi.fn(),
  })),
}));
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: vi.fn(() => provider),
}));
vi.mock('../../../src/provisioning/read-only-properties.js', () => ({
  getReadOnlyPropertyPaths: vi.fn(async () => ['VpnConnectionId']),
}));
vi.mock('../../../src/provisioning/write-only-properties.js', async (original) => ({
  ...(await original<object>()),
  tryGetLiveTopLevelWriteOnlyProperties: vi.fn(
    async () => new Set(['PreSharedKeyStorage', 'VpnTunnelOptionsSpecifications'])
  ),
}));

import { createDriftCommand } from '../../../src/cli/commands/drift.js';
import { withDeclaredTunnelKeys } from '../../../src/cli/commands/drift/revert-vpn-tunnel-keys.js';

type Tunnel = Record<string, unknown>;
const KEY = 'VpnTunnelOptionsSpecifications';
const TYPE = 'AWS::EC2::VPNConnection';
const [A, B] = ['169.254.10.0/30', '169.254.9.0/30'];
const [A6, B6] = ['fd00:1::/126', 'fd00:2::/126'];
const CIDRS = ['TunnelInsideCidr', 'TunnelInsideIpv6Cidr'];
const list = (...items: (string | number)[]): Tunnel[] => items.map((Value) => ({ Value }));
const LISTS = [
  'IKEVersions',
  'Phase1DHGroupNumbers',
  'Phase1EncryptionAlgorithms',
  'Phase1IntegrityAlgorithms',
  'Phase2DHGroupNumbers',
  'Phase2EncryptionAlgorithms',
  'Phase2IntegrityAlgorithms',
];

/** Each option with a value set by hand, then the default the revert sends. */
const OPTIONS: ReadonlyArray<readonly [string, unknown, unknown]> = [
  ['DPDTimeoutAction', 'restart', 'clear'],
  ['DPDTimeoutSeconds', 45, 30],
  ['DPDTimeoutSeconds', 40, 30],
  ['EnableTunnelLifecycleControl', true, false],
  ['IKEVersions', list('ikev2'), list('ikev1', 'ikev2')],
  ['Phase1DHGroupNumbers', list(14), list(2, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24)],
  [
    'Phase1EncryptionAlgorithms',
    list('AES256'),
    list('AES128', 'AES256', 'AES128-GCM-16', 'AES256-GCM-16'),
  ],
  ['Phase1IntegrityAlgorithms', list('SHA2-256'), list('SHA1', 'SHA2-256', 'SHA2-384', 'SHA2-512')],
  ['Phase1LifetimeSeconds', 14400, 28800],
  ['Phase2DHGroupNumbers', list(14), list(2, 5, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24)],
  [
    'Phase2EncryptionAlgorithms',
    list('AES256'),
    list('AES128', 'AES256', 'AES128-GCM-16', 'AES256-GCM-16'),
  ],
  ['Phase2IntegrityAlgorithms', list('SHA2-256'), list('SHA1', 'SHA2-256', 'SHA2-384', 'SHA2-512')],
  ['Phase2LifetimeSeconds', 1800, 3600],
  ['RekeyFuzzPercentage', 50, 100],
  ['RekeyMarginTimeSeconds', 100, 270],
  ['ReplayWindowSize', 512, 1024],
  ['StartupAction', 'start', 'add'],
];

const read = (cidr: string, set: Tunnel = {}): Tunnel => ({
  ...Object.fromEntries(LISTS.map((name) => [name, []])),
  TunnelInsideCidr: cidr,
  LogOptions: { CloudwatchLogOptions: { BgpLogEnabled: false, LogEnabled: false } },
  ...set,
});

let live: Tunnel[] = [];
let exitCode: number | undefined;
let exitSpy: ReturnType<typeof vi.spyOn>;
let stdout = '';

function record(template: Tunnel[] | undefined, observed: Tunnel[] | undefined): void {
  const base = { Type: 'ipsec.1' };
  mockGetState.mockResolvedValue({
    state: {
      version: 3,
      stackName: 'TestStack',
      region: 'us-east-1',
      resources: {
        Vpn: {
          physicalId: 'vpn-1',
          resourceType: TYPE,
          provisionedBy: 'cc-api',
          properties: { ...base, ...(template && { [KEY]: template }) },
          ...(observed && { observedProperties: { ...base, [KEY]: observed } }),
        },
      },
      outputs: {},
      lastModified: 0,
    },
    etag: '"etag-1"',
  });
}

async function drift(...flags: string[]): Promise<number | undefined> {
  exitCode = undefined;
  stdout = '';
  const write = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
    stdout += String(chunk);
    return true;
  }) as never);
  try {
    const command = createDriftCommand();
    command.exitOverride();
    await command.parseAsync(['TestStack', ...flags], { from: 'user' });
  } catch {
    // The command exits through the stubbed `process.exit`.
  } finally {
    write.mockRestore();
  }
  return exitCode;
}

/** The re-read is retried while a difference remains. */
async function revertThatLeavesDrift(): Promise<void> {
  vi.useFakeTimers();
  try {
    const run = drift('--revert', '--yes');
    await vi.runAllTimersAsync();
    await run;
  } finally {
    vi.useRealTimers();
  }
}

const sent = (cidr: string): Tunnel => {
  expect(provider.update).toHaveBeenCalledTimes(1);
  const tunnels = (provider.update.mock.calls[0]![3] as Record<string, Tunnel[]>)[KEY]!;
  return tunnels.find((tunnel) => tunnel['TunnelInsideCidr'] === cidr)!;
};

beforeEach(() => {
  logLines.length = 0;
  provider.readCurrentState.mockReset();
  // The order of the tunnels changes with each read.
  provider.readCurrentState.mockImplementation(async () => {
    live = [...live].reverse();
    return { Type: 'ipsec.1', [KEY]: structuredClone(live) };
  });
  provider.update.mockReset();
  // EC2 keeps an option it is not sent, and an empty list sends none. It never reads a key back.
  provider.update.mockImplementation(
    async (_id: string, physicalId: string, _type: string, properties: Record<string, Tunnel[]>) => {
      live = live.map((tunnel) => {
        const own = properties[KEY]!.find((t) => {
          const named = CIDRS.filter((name) => name in t);
          return named.length > 0 && named.every((name) => t[name] === tunnel[name]);
        });
        const { PreSharedKey: _key, ...set } = own ?? {};
        const options = Object.entries(set).filter(([, v]) => !(Array.isArray(v) && v.length === 0));
        return { ...tunnel, ...Object.fromEntries(options) };
      });
      return { physicalId, wasReplaced: false };
    }
  );
  exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    exitCode ??= code;
    throw new Error('__exit__');
  }) as never);
});
afterEach(() => {
  exitSpy.mockRestore();
});

const DECLARED = [{ TunnelInsideCidr: A }, { TunnelInsideCidr: B }];
const BASELINES: Record<string, () => void> = {
  'a capture, no option declared': () => record(undefined, [read(A), read(B)]),
  'a capture, both CIDRs declared': () => record(DECLARED, [read(A), read(B)]),
  'the template only': () => record(DECLARED, undefined),
};

describe('drift --revert of a tunnel option the template leaves out', () => {
  const cases = Object.keys(BASELINES).flatMap((baseline) =>
    OPTIONS.flatMap(([option, hand, byDefault]) =>
      ['one tunnel', 'both tunnels'].map((on) => ({ baseline, option, hand, byDefault, on }))
    )
  );

  it.each(cases)('$option $hand, $baseline, $on', async ({ baseline, option, hand, byDefault, on }) => {
    BASELINES[baseline]!();
    const other = on === 'both tunnels' ? { [option]: hand } : {};
    live = [read(A, { [option]: hand }), read(B, other)];
    expect(await drift()).toBe(1);
    await drift('--revert', '--yes');
    expect(sent(A)[option]).toEqual(byDefault);
    // The untouched tunnel is sent no option it did not have.
    if (on === 'one tunnel') expect(sent(B)[option] ?? []).toEqual([]);
    expect(live.find((t) => t['TunnelInsideCidr'] === A)![option]).toEqual(byDefault);
    expect(await drift(), stdout).toBeUndefined();
  });

  it('puts back a declared value changed by hand to the default', async () => {
    for (const [option, declared, byDefault] of OPTIONS) {
      provider.update.mockClear();
      record([{ TunnelInsideCidr: A, [option]: declared }], [read(A, { [option]: declared }), read(B)]);
      live = [read(A, { [option]: byDefault }), read(B)];
      expect(await drift(), option).toBe(1);
      await drift('--revert', '--yes');
      expect(sent(A)[option], option).toEqual(declared);
      expect(await drift(), option).toBeUndefined();
    }
  });

  it('keeps sending a declared pre-shared key beside the default, and prints it nowhere', async () => {
    const declared = DECLARED.map((tunnel, i) => ({ ...tunnel, PreSharedKey: `psk_example_${i}` }));
    record(declared, [read(A), read(B)]);
    live = [read(A, { StartupAction: 'start' }), read(B)];
    await drift('--revert', '--yes');
    expect(sent(A)).toMatchObject({ StartupAction: 'add', PreSharedKey: 'psk_example_0' });
    expect(sent(B)).toMatchObject({ PreSharedKey: 'psk_example_1' });
    expect(logLines.join('\n') + stdout).not.toContain('psk_example');
  });

  const V6 = [{ TunnelInsideIpv6Cidr: A6 }, { TunnelInsideIpv6Cidr: B6 }];
  const NAMED: Record<string, Tunnel> = {
    'its CIDR': { TunnelInsideCidr: A },
    'its IPv6 CIDR': V6[0]!,
    'both CIDRs': { TunnelInsideCidr: A, ...V6[0] },
    'no CIDR': {},
  };
  const PSK = { PreSharedKey: 'psk_example_a' };
  const shapes = Object.keys(NAMED).flatMap((named) =>
    [{}, { DPDTimeoutSeconds: 45 }].flatMap((own) =>
      [{}, PSK]
        .filter((key) => named !== 'no CIDR' || key !== PSK)
        .flatMap((key) =>
          [0, 1].flatMap((changed) => [1, 2].map((count) => ({ named, own, key, changed, count })))
        )
    )
  );

  it.each(shapes)(
    'a captured baseline, $count declared by $named with $own $key, tunnel $changed changed',
    async ({ named, own, key, changed, count }) => {
      const first = { ...NAMED[named], ...own, ...key };
      const second = named === 'no CIDR' ? {} : { TunnelInsideCidr: B };
      const untouched = [read(A, { ...V6[0], ...own }), read(B, V6[1])];
      record(count === 1 ? [first] : [second, first], untouched);
      live = untouched.map((t, i) => (i === changed ? { ...t, StartupAction: 'start' } : t));
      expect(await drift()).toBe(1);
      await drift('--revert', '--yes');
      expect(sent([A, B][changed]!)['StartupAction']).toBe('add');
      expect(sent([A, B][1 - changed]!)).not.toHaveProperty('StartupAction');
      expect(sent(A)['PreSharedKey']).toBe(key === PSK ? PSK.PreSharedKey : undefined);
      expect(sent(B)).not.toHaveProperty('PreSharedKey');
      expect(sent(A)['DPDTimeoutSeconds']).toBe('DPDTimeoutSeconds' in own ? 45 : undefined);
      expect(await drift(), stdout).toBeUndefined();
      expect(logLines.join('\n') + stdout).not.toContain('psk_example');
    }
  );

  // An imported connection: the record lacks what the template declares.
  const SET = { DPDTimeoutSeconds: 45 };
  const held: Record<string, [Tunnel[], number[]]> = {
    'one tunnel, no CIDR': [[SET], [0, 1]],
    'two tunnels, no CIDR': [[SET, {}], [0, 1]],
    'two tunnels, the other named': [[{ TunnelInsideCidr: B }, SET], [0, 1]],
    'a CIDR AWS does not have': [[{ ...SET, TunnelInsideCidr: '169.254.44.0/30' }], [0, 1]],
    'its CIDR': [[{ ...SET, TunnelInsideCidr: A }], [0]],
    'its IPv6 CIDR': [[{ ...SET, ...V6[0] }], [0]],
    'two tunnels, each named': [[{ TunnelInsideCidr: B }, { ...SET, TunnelInsideCidr: A }], [0]],
  };
  const holds = Object.keys(held).flatMap((name) => [0, 1].map((changed) => ({ name, changed })));

  it.each(holds)('a declared value never recorded, $name, tunnel $changed', async (row) => {
    const [template, kept] = held[row.name]!;
    const untouched = [read(A, V6[0]), read(B, V6[1])];
    record(template, untouched);
    const hand = { DPDTimeoutSeconds: 60, StartupAction: 'start' };
    live = untouched.map((t, i) => (i === row.changed ? { ...t, ...hand } : t));
    await revertThatLeavesDrift();
    const own = sent([A, B][row.changed]!);
    expect(own['StartupAction']).toBe('add');
    const out = logLines.join('\n') + stdout;
    if (kept.includes(row.changed)) {
      expect(own).not.toHaveProperty('DPDTimeoutSeconds');
      expect(out).toContain('cdkd withheld it: The template sets a tunnel option');
      expect(out.split('The template sets a tunnel option')).toHaveLength(2);
      expect(await drift()).toBe(1);
    } else {
      expect(own['DPDTimeoutSeconds']).toBe(30);
      expect(out).not.toContain('withheld');
      expect(await drift(), stdout).toBeUndefined();
    }
  });

  it('the template only, tunnels named by their IPv6 CIDR', async () => {
    record(V6, undefined);
    live = [read(A, { ...V6[0], StartupAction: 'start' }), read(B, V6[1])];
    expect(await drift()).toBe(1);
    await drift('--revert', '--yes');
    expect(await drift(), stdout).toBeUndefined();
  });

  it('sends the template list for a key that names no single tunnel', () => {
    const type = [TYPE, KEY] as const;
    const tunnels = [read(A), read(B)];
    for (const declared of [
      [PSK],
      [{ ...PSK, TunnelInsideCidr: '169.254.44.0/30' }],
      [{ ...PSK, TunnelInsideCidr: A }, { ...PSK, TunnelInsideCidr: A }],
      [{ ...PSK, TunnelInsideCidr: A }, PSK],
    ])
      expect(withDeclaredTunnelKeys(...type, tunnels, declared)).toBeUndefined();
    expect(withDeclaredTunnelKeys('AWS::EC2::Other', KEY, tunnels, [])).toBeUndefined();
  });

  it('sends no value for a pre-shared key or a CIDR it cannot match', async () => {
    record(undefined, [read(A), read(B)]);
    live = [read('169.254.44.0/30', { StartupAction: 'start' }), read(B)];
    await revertThatLeavesDrift();
    expect(sent(A)).toEqual(read(A));
    expect(sent(B)).toEqual(read(B));
  });
});
