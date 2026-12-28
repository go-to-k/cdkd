import { describe, expect, it } from 'vite-plus/test';
import {
  isVpnTunnelDefault,
  VPN_TUNNEL_DEFAULTS,
} from '../../../src/analyzer/drift-vpn-tunnels.js';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';

type Tunnel = Record<string, unknown>;

const LOGS = {
  LogEnabled: true,
  LogGroupArn: 'arn:aws:logs:us-east-1:000000000000:log-group:g:*',
  LogOutputFormat: 'json',
};

/** One tunnel as EC2 answers it, with the options in `set`. */
function read(cidr: string, set: Tunnel = {}): Tunnel {
  const { LogOptions, ...options } = set;
  const logs = (LogOptions as { CloudwatchLogOptions: object } | undefined)?.CloudwatchLogOptions;
  return {
    Phase1EncryptionAlgorithms: [],
    Phase1IntegrityAlgorithms: [],
    Phase1DHGroupNumbers: [],
    Phase2EncryptionAlgorithms: [],
    Phase2IntegrityAlgorithms: [],
    Phase2DHGroupNumbers: [],
    IKEVersions: [],
    TunnelInsideCidr: cidr,
    LogOptions: { CloudwatchLogOptions: { BgpLogEnabled: false, LogEnabled: false, ...logs } },
    ...options,
  };
}

const drift = (declared: Tunnel[], live: Tunnel[]) =>
  calculateResourceDrift(
    { VpnTunnelOptionsSpecifications: declared },
    { VpnTunnelOptionsSpecifications: live },
    { resourceType: 'AWS::EC2::VPNConnection' }
  ).map((d) => d.path);

const [A, B, OTHER] = ['169.254.10.0/30', '169.254.9.0/30', '169.254.44.0/30'];

/** Each option a template can give a tunnel, with another value of it. */
const OPTIONS: Readonly<Record<string, readonly [Tunnel, Tunnel]>> = {
  cidr: [{ TunnelInsideCidr: A }, { TunnelInsideCidr: OTHER }],
  logs: [
    { LogOptions: { CloudwatchLogOptions: LOGS } },
    { LogOptions: { CloudwatchLogOptions: { ...LOGS, LogOutputFormat: 'text' } } },
  ],
  versions: [{ IKEVersions: [{ Value: 'ikev2' }] }, { IKEVersions: [{ Value: 'ikev1' }] }],
  algorithms: [
    { Phase1EncryptionAlgorithms: [{ Value: 'AES256' }, { Value: 'AES128' }] },
    { Phase1EncryptionAlgorithms: [{ Value: 'AES256' }] },
  ],
  timeout: [{ DPDTimeoutSeconds: 40 }, { DPDTimeoutSeconds: 60 }],
  action: [{ StartupAction: 'start' }, { StartupAction: 'add' }],
};

describe('the tunnels of a VPN connection against a template baseline', () => {
  const names = Object.keys(OPTIONS);
  const pairs = names.flatMap((one) => [undefined, ...names].map((two) => [one, two] as const));

  it.each(pairs)('%s on one tunnel, %s on the other', (one, two) => {
    const first = OPTIONS[one]![0];
    let second: Tunnel | undefined;
    if (two !== undefined) second = two === 'cidr' ? { TunnelInsideCidr: B } : OPTIONS[two]![0];
    const live = (tunnels: readonly (Tunnel | undefined)[]) =>
      tunnels.map((set, i) => read([A, B][i]!, set));
    for (const declared of [second ? [first, second] : [first], [first, second ?? {}]]) {
      expect(drift(declared, live([first, second]))).toEqual([]);
      expect(drift(declared, live([first, second]).reverse())).toEqual([]);
      const changed = live([OPTIONS[one]![1], second]);
      expect(drift(declared, changed), 'another value').not.toEqual([]);
      expect(drift(declared, changed.reverse()), 'another value').not.toEqual([]);
      const bare = one === 'cidr' ? read(OTHER) : read(A);
      expect(drift(declared, [bare, live([first, second])[1]!]), 'unset').not.toEqual([]);
    }
  });

  it('a tunnel without a CIDR declared before one that names its own', () => {
    const declared = [{}, { TunnelInsideCidr: A }];
    expect(drift(declared, [read(A), read(B)])).toEqual([]);
    expect(drift(declared, [read(B), read(A)])).toEqual([]);
    expect(drift(declared, [read(B), read(OTHER)])).not.toEqual([]);
  });

  it('a log group read back without its closing `:*`, in either order', () => {
    const logs = (group: string) => ({
      LogOptions: { CloudwatchLogOptions: { ...LOGS, LogGroupArn: group } },
    });
    const bare = LOGS.LogGroupArn.slice(0, -2);
    for (const [group, drifts] of [[bare, 0], [`${bare}2`, 1]] as const) {
      const live = [read(A, logs(group)), read(B)];
      expect(drift([logs(LOGS.LogGroupArn), {}], live)).toHaveLength(drifts);
      expect(drift([logs(LOGS.LogGroupArn), {}], live.reverse())).toHaveLength(drifts);
    }
  });

  it.each(names.filter((name) => name !== 'cidr'))('%s set on the undeclared tunnel', (name) => {
    expect(drift([{ TunnelInsideCidr: A }], [read(A), read(B, OPTIONS[name]![0])])).not.toEqual([]);
  });
});

describe('the tunnels of an IPv6 connection', () => {
  const [A6, B6] = ['fd00:1::/126', 'fd00:2::/126'];
  const live = [
    read(A, { TunnelInsideIpv6Cidr: A6 }),
    read(B, { TunnelInsideIpv6Cidr: B6 }),
  ];
  it.each([[{}], [{ TunnelInsideCidr: A }], [{ TunnelInsideIpv6Cidr: A6 }]])('%o', (own) => {
    expect(drift([own], live)).toEqual([]);
    expect(drift([own], [...live].reverse())).toEqual([]);
    expect(drift([own], [live[1]!, { ...live[0], StartupAction: 'start' }])).not.toEqual([]);
  });
  it('another IPv6 CIDR than the declared one', () => {
    expect(drift([{ TunnelInsideIpv6Cidr: 'fd00:3::/126' }], live)).not.toEqual([]);
  });
});

describe('an option at its default against one left out', () => {
  const others: Readonly<Record<string, unknown>> = {
    DPDTimeoutAction: 'none',
    DPDTimeoutSeconds: 40,
    EnableTunnelLifecycleControl: true,
    Phase1LifetimeSeconds: 900,
    Phase2LifetimeSeconds: 900,
    RekeyFuzzPercentage: 0,
    RekeyMarginTimeSeconds: 60,
    ReplayWindowSize: 64,
    StartupAction: 'start',
  };
  const rows = Object.entries(VPN_TUNNEL_DEFAULTS).map(([option, byDefault]) => {
    const other = Array.isArray(byDefault) ? byDefault.slice(1) : others[option];
    return { option, byDefault, other };
  });

  it.each(rows)('$option', ({ option, byDefault, other }) => {
    const sides = { absent: {}, default: { [option]: byDefault }, other: { [option]: other } };
    for (const [recorded, own] of Object.entries(sides)) {
      for (const [now, set] of Object.entries(sides)) {
        const same = recorded === now || (recorded !== 'other' && now !== 'other');
        for (const cidr of [{ TunnelInsideCidr: A }, {}]) {
          for (const two of [[], [{ TunnelInsideCidr: B }]]) {
            const live = [read(A, set), read(B)];
            const where = `${recorded} -> ${now}`;
            const baseline = [{ ...cidr, ...own }, ...two];
            expect(drift(baseline, live).length === 0, where).toBe(same);
            expect(drift(baseline, live.reverse()).length === 0, where).toBe(same);
          }
        }
        // The capture of an older run, with every member the read shows.
        expect(drift([read(A, own), read(B)], [read(B), read(A, set)]).length === 0).toBe(same);
      }
    }
  });

  it('on the tunnel the template does not name', () => {
    expect(drift([{ TunnelInsideCidr: A }], [read(A), read(B, VPN_TUNNEL_DEFAULTS)])).toEqual([]);
  });

  it('takes the text a template may hold for a number, and a list in any order', () => {
    expect(isVpnTunnelDefault('DPDTimeoutSeconds', '30')).toBe(true);
    const reversed = [...(VPN_TUNNEL_DEFAULTS['Phase1DHGroupNumbers'] as unknown[])].reverse();
    expect(isVpnTunnelDefault('Phase1DHGroupNumbers', reversed)).toBe(true);
  });

  it('has none for the key, the CIDRs, the logs and the additional key exchanges', () => {
    for (const option of ['PreSharedKey', 'TunnelInsideCidr', 'TunnelInsideIpv6Cidr', 'LogOptions'])
      expect(VPN_TUNNEL_DEFAULTS).not.toHaveProperty(option);
    expect(VPN_TUNNEL_DEFAULTS).not.toHaveProperty('Phase1AdditionalKeyExchanges');
    expect(VPN_TUNNEL_DEFAULTS).not.toHaveProperty('Phase2AdditionalKeyExchanges');
  });
});
