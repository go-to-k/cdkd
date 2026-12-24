import { describe, it, expect } from 'vite-plus/test';
import { ELBv2Provider } from '../../../src/provisioning/providers/elbv2-provider.js';

const KEY = 'EnforceSecurityGroupInboundRulesOnPrivateLinkTraffic';
const LB = 'AWS::ElasticLoadBalancingV2::LoadBalancer';
const bag = (value?: string) => ({ Name: 'n', ...(value !== undefined && { [KEY]: value }) });

const pair = (recorded?: string, live?: string, type = LB) =>
  new ELBv2Provider().canonicalizeDriftPair!(type, bag(recorded), bag(live));

describe('an NLB PrivateLink enforcement AWS returns only while an endpoint service uses it (#9196)', () => {
  it.each([
    [undefined, 'on'],
    ['on', undefined],
    ['on', 'on'],
    [undefined, undefined],
  ])('recorded %s, live %s: equal', async (recorded, live) => {
    const { baseline, aws } = await pair(recorded, live);
    expect(baseline).toEqual(aws);
  });

  it.each([
    [undefined, 'off'],
    ['off', undefined],
    ['on', 'off'],
    ['off', 'on'],
  ])('recorded %s, live %s: still a difference', async (recorded, live) => {
    const { baseline, aws } = await pair(recorded, live);
    expect(baseline[KEY]).not.toBe(aws[KEY]);
  });

  it('leaves another type alone', async () => {
    const { baseline, aws } = await pair(undefined, 'on', 'AWS::ElasticLoadBalancingV2::Listener');
    expect(baseline).not.toHaveProperty(KEY);
    expect(aws[KEY]).toBe('on');
  });
});
