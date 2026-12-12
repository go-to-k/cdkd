/**
 * go-to-k/cdkd#8144: a Classic ELB (`AWS::ElasticLoadBalancing::LoadBalancer`)
 * whose listeners Cloud Control's handler re-created read back in another
 * order, so `cdkd drift` reported `Listeners` drift by order alone and
 * `drift --revert` exited 1 ("not applied by AWS") forever. Elastic Load
 * Balancing keeps no order on any list of the type (measured, us-east-1,
 * 2026-12-12: listeners, a listener's policy names, the policies and their
 * attributes, both cookie-stickiness lists, the availability zones), while
 * the registry schema marks none of them; `UNMARKED_UNORDERED_LISTS` records
 * the measurements.
 *
 * Generated: every list of the type is permuted, alone and all at once, on
 * the baseline or the live side, through each comparator entry point (the
 * drift calculator and the revert's re-read check). A reorder is never drift;
 * a changed member always is.
 */
import { describe, it, expect } from 'vite-plus/test';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';
import { sentDiffPaths } from '../../../src/cli/commands/drift/revert-verify.js';

const ELB = 'AWS::ElasticLoadBalancing::LoadBalancer';
const provider = new CloudControlProvider();

type Bag = Record<string, unknown>;

const ssl = (name: string, ref: string) => ({
  PolicyName: name,
  PolicyType: 'SSLNegotiationPolicyType',
  Attributes: [
    { Name: 'Reference-Security-Policy', Value: ref },
    { Name: 'Protocol-TLSv1', Value: 'false' },
    { Name: 'Protocol-TLSv1.2', Value: 'true' },
    { Name: 'ECDHE-RSA-AES128-GCM-SHA256', Value: 'true' },
  ],
  InstancePorts: [],
  LoadBalancerPorts: [],
});

/** The read model a deploy recorded (shapes as Cloud Control reads them). */
const recorded: Bag = {
  AvailabilityZones: ['us-east-1a', 'us-east-1b', 'us-east-1c'],
  Listeners: [
    {
      PolicyNames: ['ssl', 'zzc'],
      InstancePort: '80',
      LoadBalancerPort: '443',
      Protocol: 'HTTPS',
      SSLCertificateId: 'arn:aws:iam::123456789012:server-certificate/c',
      InstanceProtocol: 'HTTP',
    },
    { PolicyNames: ['stl'], InstancePort: '80', LoadBalancerPort: '80', Protocol: 'HTTP', InstanceProtocol: 'HTTP' },
    { PolicyNames: [], InstancePort: '81', LoadBalancerPort: '81', Protocol: 'TCP', InstanceProtocol: 'TCP' },
  ],
  Policies: [
    ssl('ssl', 'ELBSecurityPolicy-TLS-1-2-2017-01'),
    ssl('ELBSecurityPolicy-2016-08', 'ELBSecurityPolicy-2016-08'),
    {
      PolicyName: 'pp',
      PolicyType: 'ProxyProtocolPolicyType',
      Attributes: [{ Name: 'ProxyProtocol', Value: 'true' }],
      InstancePorts: [],
      LoadBalancerPorts: [],
    },
  ],
  LBCookieStickinessPolicy: [
    { PolicyName: 'stl', CookieExpirationPeriod: '60' },
    { PolicyName: 'zzc', CookieExpirationPeriod: '10' },
  ],
  AppCookieStickinessPolicy: [
    { PolicyName: 'zza', CookieName: 'zz' },
    { PolicyName: 'aaa', CookieName: 'aa' },
  ],
};

const reversed = <T>(list: readonly T[]): T[] => [...list].reverse();
const rotated = <T>(list: readonly T[]): T[] => (list.length < 2 ? [...list] : [...list.slice(1), list[0]!]);

/** Each list of the type, by name, and how to reorder it within a bag. */
const REORDERS: Record<string, (bag: Bag, order: <T>(l: readonly T[]) => T[]) => Bag> = {
  AvailabilityZones: (b, o) => ({ ...b, AvailabilityZones: o(b['AvailabilityZones'] as string[]) }),
  Listeners: (b, o) => ({ ...b, Listeners: o(b['Listeners'] as Bag[]) }),
  'Listeners.PolicyNames': (b, o) => ({
    ...b,
    Listeners: (b['Listeners'] as Bag[]).map((l) => ({ ...l, PolicyNames: o(l['PolicyNames'] as string[]) })),
  }),
  Policies: (b, o) => ({ ...b, Policies: o(b['Policies'] as Bag[]) }),
  'Policies.Attributes': (b, o) => ({
    ...b,
    Policies: (b['Policies'] as Bag[]).map((p) => ({ ...p, Attributes: o(p['Attributes'] as Bag[]) })),
  }),
  LBCookieStickinessPolicy: (b, o) => ({
    ...b,
    LBCookieStickinessPolicy: o(b['LBCookieStickinessPolicy'] as Bag[]),
  }),
  AppCookieStickinessPolicy: (b, o) => ({
    ...b,
    AppCookieStickinessPolicy: o(b['AppCookieStickinessPolicy'] as Bag[]),
  }),
};

const ORDERS = { reversed, rotated } as const;

const cases: [string, string, (bag: Bag) => Bag][] = [];
for (const [orderName, order] of Object.entries(ORDERS)) {
  for (const [list, reorder] of Object.entries(REORDERS)) {
    cases.push([list, orderName, (bag) => reorder(bag, order)]);
  }
  cases.push([
    'every list',
    orderName,
    (bag) => Object.values(REORDERS).reduce((acc, reorder) => reorder(acc, order), bag),
  ]);
}

const drift = (state: Bag, aws: Bag) =>
  calculateResourceDrift(state, aws, { resourceType: ELB, unionWalkObjects: true });
const revertPaths = (sent: Bag, live: Bag) =>
  sentDiffPaths(sent, live, Object.keys(recorded), provider, ELB, recorded);

describe('Classic ELB list order is not drift (go-to-k/cdkd#8144)', () => {
  it('generates a case per list and order (literal floor)', () => {
    expect(cases.length).toBe(16);
  });

  it.each(cases)('%s %s: no drift on either side, and the revert check passes', (_list, _o, reorder) => {
    const live = reorder(recorded);
    expect(live).not.toEqual(recorded);
    expect(drift(recorded, live)).toEqual([]);
    expect(drift(live, recorded)).toEqual([]);
    expect(revertPaths(recorded, live)).toEqual([]);
  });

  it('the measured symptom: the re-created listeners read 80, 443 against a baseline of 443, 80', () => {
    const [https, http] = recorded['Listeners'] as Bag[];
    const baseline = { ...recorded, Listeners: [https, http] };
    const live = { ...recorded, Listeners: [http, https] };
    expect(drift(baseline, live)).toEqual([]);
    expect(revertPaths(baseline, live)).toEqual([]);
  });

  it.each(cases)('%s %s: a changed member beside the reorder is still drift', (list, _o, reorder) => {
    const changed = reorder(recorded);
    const listeners = changed['Listeners'] as Bag[];
    const live = {
      ...changed,
      Listeners: listeners.map((l) =>
        l['LoadBalancerPort'] === '80' ? { ...l, PolicyNames: [] } : l
      ),
    };
    expect(drift(recorded, live).map((d) => d.path)).toEqual(['Listeners']);
    expect(revertPaths(recorded, live)).toEqual(['Listeners']);
    expect(list.length).toBeGreaterThan(0);
  });

  it('a removed policy attribute is still drift', () => {
    const live = REORDERS['Policies.Attributes']!(recorded, reversed);
    const policies = (live['Policies'] as Bag[]).map((p) =>
      p['PolicyName'] === 'ssl'
        ? { ...p, Attributes: (p['Attributes'] as Bag[]).filter((a) => a['Name'] !== 'Protocol-TLSv1') }
        : p
    );
    expect(drift(recorded, { ...live, Policies: policies }).map((d) => d.path)).toEqual(['Policies']);
  });
});
