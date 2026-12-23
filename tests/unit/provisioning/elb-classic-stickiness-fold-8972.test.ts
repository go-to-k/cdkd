/**
 * go-to-k/cdkd#8972: a failed update created a stickiness policy through `Policies`; Cloud Control
 * reads it back only under its stickiness key, so the converge must still see it as cdkd's.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { settleUnsettledPrevious } from '../../../src/deployment/unsettled-convergence.js';
import {
  CLASSIC_ELB_STICKINESS_SENT_PATH,
  markClassicElbEvidence,
} from '../../../src/provisioning/cloud-control/elb-classic-held-before.js';
import type { ResourceProvider } from '../../../src/types/resource.js';

const TYPE = 'AWS::ElasticLoadBalancing::LoadBalancer';
const LISTENER = { LoadBalancerPort: '80', InstancePort: '80', Protocol: 'HTTP' };
const PP = { PolicyName: 'pp', PolicyType: 'ProxyProtocolPolicyType', Attributes: [] };
const sticky = (name: string, value: string) => ({
  PolicyName: name,
  PolicyType: 'LBCookieStickinessPolicyType',
  Attributes: [{ Name: 'CookieExpirationPeriod', Value: value }],
});
const ST = sticky('st', '60');
const RECORD = { Listeners: [LISTENER], Policies: [PP, ST] };
const names = (bag: Record<string, unknown>) =>
  (bag['Policies'] as Array<{ PolicyName: string }>).map((p) => p.PolicyName);

const LIVE = {
  Listeners: [LISTENER],
  Policies: [{ ...PP, InstancePorts: [], LoadBalancerPorts: [] }],
  LBCookieStickinessPolicy: [
    { PolicyName: 'st', CookieExpirationPeriod: '60' },
    { PolicyName: 'st9', CookieExpirationPeriod: '120' },
  ],
  AppCookieStickinessPolicy: [{ PolicyName: 'ap', CookieName: 'c' }],
};

const settle = (
  live: Record<string, unknown>,
  opts: {
    desired?: Record<string, unknown>;
    previous?: Record<string, unknown>;
    sent?: string[];
    names?: string[];
    type?: string;
  } = {}
) =>
  settleUnsettledPrevious({
    provider: { readCurrentState: vi.fn(async () => live) } as unknown as ResourceProvider,
    logicalId: 'Lb',
    physicalId: 'lb-1',
    resourceType: opts.type ?? TYPE,
    recordedProperties: opts.previous ?? RECORD,
    names: new Set(opts.names ?? ['Policies', 'Listeners']),
    previous: opts.previous ?? RECORD,
    desired: opts.desired ?? RECORD,
    ...(opts.sent !== undefined && {
      attemptedItems: new Map([[CLASSIC_ELB_STICKINESS_SENT_PATH, new Set(opts.sent)]]),
    }),
  });

describe('the forward update records the stickiness policies it creates (go-to-k/cdkd#8972)', () => {
  const mark = (held: Record<string, unknown> | undefined, properties: Record<string, unknown>) => {
    const marks = new Map<string, readonly string[]>();
    markClassicElbEvidence((path, items) => marks.set(path, items), held, [RECORD], properties);
    return marks.get(CLASSIC_ELB_STICKINESS_SENT_PATH);
  };

  it('names a stickiness policy sent under Policies that the read did not hold', () => {
    const properties = { ...RECORD, Policies: [PP, ST, sticky('st9', '120'), sticky('old', '5')] };
    const held = { ...LIVE, LBCookieStickinessPolicy: [{ PolicyName: 'old', CookieExpirationPeriod: '5' }] };
    expect(mark(held, properties)).toEqual(['st', 'st9']);
  });

  it('names nothing on an unread load balancer', () => {
    expect(mark(undefined, { ...RECORD, Policies: [sticky('st9', '120')] })).toBeUndefined();
  });
});

describe('the converge reads a sent stickiness policy under Policies (go-to-k/cdkd#8972)', () => {
  it("folds the failed update's stickiness policies into the previous Policies", async () => {
    const previous = await settle(LIVE, { sent: ['st9'] });
    expect(names(previous)).toEqual(['pp', 'st9']);
    expect(previous['Policies']).toContainEqual(sticky('st9', '120'));
  });

  it('folds an app-cookie policy in the Policies spelling', async () => {
    const previous = await settle(LIVE, { sent: ['ap'] });
    expect(previous['Policies']).toContainEqual({
      PolicyName: 'ap',
      PolicyType: 'AppCookieStickinessPolicyType',
      Attributes: [{ Name: 'CookieName', Value: 'c' }],
    });
  });

  it('never folds a policy no failed update sent: one created out of band stays', async () => {
    expect(names(await settle(LIVE))).toEqual(['pp']);
    expect(names(await settle(LIVE, { sent: ['other'] }))).toEqual(['pp']);
  });

  it('leaves out one the template still names', async () => {
    const desired = { ...RECORD, LBCookieStickinessPolicy: [{ PolicyName: 'st9', CookieExpirationPeriod: '120' }] };
    expect(names(await settle(LIVE, { desired, sent: ['st9'] }))).toEqual(['pp']);
  });

  it('folds one the failed update also attached to a listener', async () => {
    const live = { ...LIVE, Listeners: [{ ...LISTENER, PolicyNames: ['st9'] }] };
    expect(names(await settle(live, { sent: ['st9'] }))).toContain('st9');
  });

  it('folds nothing for a substituted stickiness key, whose own diff removes it', async () => {
    const both = await settle(LIVE, { names: ['Policies', 'LBCookieStickinessPolicy'], sent: ['st9'] });
    expect(names(both)).toEqual(['pp']);
    expect(both['LBCookieStickinessPolicy']).toEqual(LIVE.LBCookieStickinessPolicy);
  });

  it('folds nothing when Policies is not substituted, or for another type', async () => {
    expect((await settle(LIVE, { names: ['Listeners'], sent: ['st9'] }))['Policies']).toEqual(RECORD.Policies);
    expect((await settle(LIVE, { type: 'AWS::Some::Type', sent: ['st9'] }))['Policies']).toEqual(LIVE.Policies);
  });
});
