/**
 * go-to-k/cdkd#8972: a failed update created a stickiness policy through `Policies`; Cloud Control
 * reads it back only under its stickiness key, so the converge must still see it as cdkd's.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { settleUnsettledPrevious } from '../../../src/deployment/unsettled-convergence.js';
import type { ResourceProvider } from '../../../src/types/resource.js';

const TYPE = 'AWS::ElasticLoadBalancing::LoadBalancer';
const LISTENER = { LoadBalancerPort: '80', InstancePort: '80', Protocol: 'HTTP' };
const PP = { PolicyName: 'pp', PolicyType: 'ProxyProtocolPolicyType', Attributes: [] };
const ST = {
  PolicyName: 'st',
  PolicyType: 'LBCookieStickinessPolicyType',
  Attributes: [{ Name: 'CookieExpirationPeriod', Value: '60' }],
};
const RECORD = { Listeners: [LISTENER], Policies: [PP, ST] };

const settle = (
  live: Record<string, unknown>,
  opts: { desired?: Record<string, unknown>; held?: string[]; names?: string[]; type?: string } = {}
) =>
  settleUnsettledPrevious({
    provider: { readCurrentState: vi.fn(async () => live) } as unknown as ResourceProvider,
    logicalId: 'Lb',
    physicalId: 'lb-1',
    resourceType: opts.type ?? TYPE,
    recordedProperties: RECORD,
    names: new Set(opts.names ?? ['Policies', 'Listeners']),
    previous: RECORD,
    desired: opts.desired ?? RECORD,
    ...(opts.held !== undefined && {
      attemptedItems: new Map([['Policies.heldBefore', new Set(opts.held)]]),
    }),
  });

const LIVE = {
  Listeners: [LISTENER],
  Policies: [{ ...PP, InstancePorts: [], LoadBalancerPorts: [] }],
  LBCookieStickinessPolicy: [
    { PolicyName: 'st', CookieExpirationPeriod: '60' },
    { PolicyName: 'st9', CookieExpirationPeriod: '120' },
  ],
  AppCookieStickinessPolicy: [{ PolicyName: 'ap', CookieName: 'c' }],
};

describe('the converge reads a stickiness policy under Policies (go-to-k/cdkd#8972)', () => {
  it("folds a failed update's stickiness policies into the previous Policies", async () => {
    const previous = await settle(LIVE);
    const names = (previous['Policies'] as Array<{ PolicyName: string }>).map((p) => p.PolicyName);
    expect(names).toEqual(['pp', 'st9', 'ap']);
    expect(previous['Policies']).toContainEqual({
      PolicyName: 'st9',
      PolicyType: 'LBCookieStickinessPolicyType',
      Attributes: [{ Name: 'CookieExpirationPeriod', Value: '120' }],
    });
    expect(previous['Policies']).toContainEqual({
      PolicyName: 'ap',
      PolicyType: 'AppCookieStickinessPolicyType',
      Attributes: [{ Name: 'CookieName', Value: 'c' }],
    });
  });

  it('leaves out a policy held before the failed update, and one the template names', async () => {
    const desired = { ...RECORD, LBCookieStickinessPolicy: [{ PolicyName: 'st9', CookieExpirationPeriod: '120' }] };
    const previous = await settle(LIVE, { desired, held: ['ap'] });
    const names = (previous['Policies'] as Array<{ PolicyName: string }>).map((p) => p.PolicyName);
    expect(names).toEqual(['pp']);
  });

  it('folds nothing when Policies is not substituted, or for another type', async () => {
    expect((await settle(LIVE, { names: ['Listeners'] }))['Policies']).toEqual(RECORD.Policies);
    const other = await settle(LIVE, { type: 'AWS::Some::Type' });
    expect(other['Policies']).toEqual(LIVE.Policies);
  });
});
