import { afterEach, describe, expect, it } from 'vite-plus/test';
import { ACCOUNT, record, setOutputOverrides, type Outcome } from './sdk-wire-harness.js';
import { EmulatorListenerRuleProvider } from '../../../src/provisioning/providers/elbv2-listener-rule-emulator-provider.js';
import { ELBv2Provider } from '../../../src/provisioning/providers/elbv2-provider.js';

/**
 * `AWS::ElasticLoadBalancingV2::ListenerRule` on AWS Emulator only
 * (go-to-k/cdkd#8391). It has no committed CloudFormation schema fixture, so
 * the runner pins each serialized write request (ELBv2's query protocol, as
 * its form parameters) against the template bag that produced it.
 */
export const LISTENER_RULE_CASES = [
  {
    resourceType: 'AWS::ElasticLoadBalancingV2::ListenerRule',
    provider: () => new EmulatorListenerRuleProvider(new ELBv2Provider()),
  },
];

const PREFIX = `arn:aws:elasticloadbalancing:us-east-1:${ACCOUNT}`;
const LISTENER = `${PREFIX}:listener/app/lb/0123456789abcdef/fedcba9876543210`;
const RULE = `${PREFIX}:listener-rule/app/lb/0123456789abcdef/fedcba9876543210/00112233aabbccdd`;
const TG = `${PREFIX}:targetgroup/tg/0123456789abcdef`;

/** Each write as its command and form parameters (`Action` and `Version` left out). */
function writes(outcome: Outcome): [string, Record<string, string>][] {
  if (outcome.threw) throw new Error(outcome.message);
  return outcome.wire
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const request = JSON.parse(line) as unknown[];
      const params = Object.fromEntries(new URLSearchParams(request.at(-1) as string));
      delete params['Action'];
      delete params['Version'];
      return [request[0] as string, params];
    });
}

/** Every top-level key the provider handles, each member declared. */
const BAG = {
  ListenerArn: LISTENER,
  Priority: 10,
  Actions: [
    { Type: 'forward', TargetGroupArn: TG, Order: 1 },
  ],
  Conditions: [
    { Field: 'path-pattern', PathPatternConfig: { Values: ['/a/*'] } },
    { Field: 'http-header', HttpHeaderConfig: { HttpHeaderName: 'x-k', Values: ['v'] } },
  ],
  Transforms: [
    { Type: 'url-rewrite', UrlRewriteConfig: { Rewrites: [{ Regex: '^/a/(.*)', Replace: '/$1' }] } },
  ],
  Tags: [{ Key: 'k', Value: 'v' }],
};

const ACTIONS = {
  'Actions.member.1.Type': 'forward',
  'Actions.member.1.TargetGroupArn': TG,
  'Actions.member.1.Order': '1',
};
const CONDITIONS = {
  'Conditions.member.1.Field': 'path-pattern',
  'Conditions.member.1.PathPatternConfig.Values.member.1': '/a/*',
  'Conditions.member.2.Field': 'http-header',
  'Conditions.member.2.HttpHeaderConfig.HttpHeaderName': 'x-k',
  'Conditions.member.2.HttpHeaderConfig.Values.member.1': 'v',
};
const TRANSFORMS = {
  'Transforms.member.1.Type': 'url-rewrite',
  'Transforms.member.1.UrlRewriteConfig.Rewrites.member.1.Regex': '^/a/(.*)',
  'Transforms.member.1.UrlRewriteConfig.Rewrites.member.1.Replace': '/$1',
};

export function describeListenerRuleWire(cases: typeof LISTENER_RULE_CASES): void {
  describe.each(cases)('$resourceType SDK wire', ({ provider, resourceType }) => {
    afterEach(() => setOutputOverrides(undefined));

    it('sends every declared property on create', async () => {
      setOutputOverrides({ CreateRuleCommand: () => ({ Rules: [{ RuleArn: RULE }] }) });
      const result = await record(() => provider().create('L', resourceType, BAG));
      expect(writes(result)).toEqual([
        [
          'CreateRuleCommand',
          {
            ListenerArn: LISTENER,
            Priority: '10',
            ...ACTIONS,
            ...CONDITIONS,
            ...TRANSFORMS,
            'Tags.member.1.Key': 'k',
            'Tags.member.1.Value': 'v',
          },
        ],
      ]);
    });

    it('sends every changed property on update', async () => {
      setOutputOverrides({});
      const previous = {
        ListenerArn: LISTENER,
        Priority: 5,
        Actions: [{ Type: 'fixed-response', FixedResponseConfig: { StatusCode: '404' } }],
        Conditions: [{ Field: 'host-header', HostHeaderConfig: { Values: ['x'] } }],
      };
      const result = await record(() =>
        provider().update('L', RULE, resourceType, BAG, previous)
      );
      expect(writes(result)).toEqual([
        [
          'SetRulePrioritiesCommand',
          { 'RulePriorities.member.1.RuleArn': RULE, 'RulePriorities.member.1.Priority': '10' },
        ],
        ['ModifyRuleCommand', { RuleArn: RULE, ...ACTIONS, ...CONDITIONS, ...TRANSFORMS }],
        [
          'AddTagsCommand',
          { 'ResourceArns.member.1': RULE, 'Tags.member.1.Key': 'k', 'Tags.member.1.Value': 'v' },
        ],
      ]);
    });

    it('deletes the rule', async () => {
      setOutputOverrides({});
      const result = await record(() => provider().delete('L', RULE, resourceType, {}));
      expect(writes(result)).toEqual([['DeleteRuleCommand', { RuleArn: RULE }]]);
    });
  });
}
