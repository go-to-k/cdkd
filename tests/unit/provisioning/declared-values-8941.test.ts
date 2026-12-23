import { describe, expect, it } from 'vite-plus/test';
import {
  declaresTheValues,
  memberVerdict,
  statementVerdict,
} from '../../../src/provisioning/sibling-owned-members/declared-values.js';
import { REDACTED_SIBLING_SPECS, withoutRedactedSiblingMembers } from '../../../src/provisioning/sibling-owned-members/redacted-siblings.js';
import { hasUnexplainedMember } from '../../../src/provisioning/sibling-owned-members/unexplained-members.js';
import {
  unrecordedSecretKeys,
  withUnrecordedMembers,
  withoutUnrecordedMembers,
} from '../../../src/provisioning/sibling-owned-members/unrecorded-members.js';

/** go-to-k/cdkd#8941: when AWS holds a member as the template declares it. */

const spec = (key: string) => REDACTED_SIBLING_SPECS.find((s) => s.key === key)!;
const hook = (more: object) => ({ LifecycleHookName: 'h', ...more });
const rule = (more: object) => ({ IpProtocol: 'tcp', FromPort: 443, ToPort: 443, ...more });

describe('memberVerdict', () => {
  const hooks = spec('LifecycleHookSpecificationList');
  it.each([
    ['a default the template omits', {}, { HeartbeatTimeout: 3600, DefaultResult: 'ABANDON' }, 'equal'],
    ['another value the template omits', {}, { HeartbeatTimeout: 60 }, 'differs'],
    ['a default in place of a declared value', { HeartbeatTimeout: 60 }, { HeartbeatTimeout: 3600 }, 'differs'],
    ['a declared value AWS lacks', { NotificationMetadata: 'm' }, {}, 'differs'],
    ['an empty value on either side', { NotificationMetadata: '' }, { RoleARN: null }, 'equal'],
    ['a number for its string', { HeartbeatTimeout: '60' }, { HeartbeatTimeout: 60 }, 'equal'],
    ['JSON text that reads as the same', { NotificationMetadata: '1' }, { NotificationMetadata: '1.0' }, 'differs'],
    ['a secret beside a difference', { NotificationMetadata: '***' }, { HeartbeatTimeout: 60 }, 'redacted'],
  ])('%s', (_label, declared, live, verdict) => {
    expect(memberVerdict(hooks, hook(declared), hook(live))).toBe(verdict);
  });

  it('takes the owner of a source group AWS adds, and no owner other than a declared one', () => {
    const ingress = spec('SecurityGroupIngress');
    const live = rule({ SourceSecurityGroupId: 'sg-1', SourceSecurityGroupOwnerId: 'owner' });
    expect(memberVerdict(ingress, rule({ SourceSecurityGroupId: 'sg-1' }), live)).toBe('equal');
    const other = rule({ SourceSecurityGroupId: 'sg-1', SourceSecurityGroupOwnerId: 'other' });
    expect(memberVerdict(ingress, other, live)).toBe('differs');
  });
});

it('needs no look at other stacks for a value AWS does not hold', () => {
  const hooks = spec('LifecycleHookSpecificationList');
  expect(declaresTheValues(hooks, hook({ NotificationMetadata: 'm' }), hook({}))).toBe(true);
  expect(declaresTheValues(hooks, hook({}), hook({ NotificationMetadata: 'm' }))).toBe(false);
});

it('takes a member either of two declared entries describes', () => {
  const declared = [rule({ CidrIp: '10.0.0.0/8', Description: 'a' }), rule({ CidrIp: '10.0.0.0/8', Description: 'b' })];
  const bags = [{ SecurityGroupIngress: [] }, { SecurityGroupIngress: [declared[1]] }, { SecurityGroupIngress: declared }] as const;
  expect(withoutUnrecordedMembers('AWS::EC2::SecurityGroup', ...bags)).toEqual({ SecurityGroupIngress: [] });
});

it('knows a declared secret address the snapshot holds from a rule someone added', () => {
  const properties = { SecurityGroupIngress: [rule({ CidrIp: '***' })] };
  const added = rule({ CidrIp: '192.0.2.1/32' });
  const own = rule({ CidrIp: '10.0.0.0/8' });
  const keys = (recorded: object[]) =>
    unrecordedSecretKeys(
      'AWS::EC2::SecurityGroup',
      { SecurityGroupIngress: recorded },
      { SecurityGroupIngress: [added] },
      properties
    );
  expect(keys([own])).toEqual([]);
  expect(keys([]).map(({ key }) => key)).toEqual(['SecurityGroupIngress']);
});

it('pairs statements without an id by their content', () => {
  const statement = { Effect: 'Allow', Action: ['events:PutEvents'], Principal: '*' };
  const live = { Effect: 'Allow', Action: 'events:PutEvents', Principal: '*' };
  const other = { Effect: 'Deny', Action: 'events:PutEvents', Principal: '*' };
  const bus = (...Statement: object[]) => ({ Policy: { Statement } });
  const type = 'AWS::Events::EventBus';
  expect(withoutUnrecordedMembers(type, bus(), bus(live, other), bus(statement))).toEqual(bus(other));
  expect(withoutUnrecordedMembers(type, bus(live), bus(live, other), bus(statement))).toEqual(bus(live, other));
  expect(withUnrecordedMembers(type, bus(), bus(live, other), bus(statement))).toEqual({
    desired: bus(live),
    withheld: [],
  });
});

describe('the lists of a policy in another order', () => {
  const statement = (Action: string[], AWS: string[], more: object = {}) => ({
    Effect: 'Allow',
    Action,
    Resource: ['r1', 'r2'],
    Principal: { AWS },
    ...more,
  });
  const declared = statement(['a:B', 'a:C'], ['arn:aws:iam::1:role/x', 'arn:aws:iam::1:role/y']);
  const reordered = { ...statement(['a:C', 'a:B'], ['arn:aws:iam::1:role/y', 'arn:aws:iam::1:role/x']), Resource: ['r2', 'r1'] };
  const policy = (Statement: object) => ({ PolicyName: 'P', PolicyDocument: { Statement: [Statement] } });
  const policies = spec('Policies');

  it('is the declared value', () => {
    expect(statementVerdict(declared, reordered)).toBe('equal');
    expect(memberVerdict(policies, policy(declared), policy(reordered))).toBe('equal');
    expect(declaresTheValues(policies, policy(declared), policy(reordered))).toBe(true);
  });
  it('needs no look at other stacks', () => {
    const asked = (type: string, key: string, wrap: (s: object) => unknown) =>
      hasUnexplainedMember(type, 'p', { [key]: wrap(reordered) }, { [key]: wrap(declared) }, {});
    expect(asked('AWS::Events::EventBus', 'Policy', (s) => ({ Statement: [s] }))).toBe(false);
    expect(asked('AWS::IAM::Role', 'Policies', (s) => [policy(s)])).toBe(false);
  });
  it.each([
    ['an action more', { Action: ['a:B', 'a:C', 'a:D'] }],
    ['an action less', { Action: 'a:B' }],
    ['another principal', { Principal: { AWS: ['arn:aws:iam::1:role/x', 'arn:aws:iam::1:role/z'] } }],
    ['another effect', { Effect: 'Deny' }],
  ])('is not with %s', (_label, more) => {
    const live = { ...reordered, ...more };
    expect(statementVerdict(declared, live)).toBe('differs');
    expect(declaresTheValues(policies, policy(declared), policy(live))).toBe(false);
  });
});

describe('a member the parent declares beside a record that hides which member it wrote', () => {
  const ASG = 'AWS::AutoScaling::AutoScalingGroup';
  const SG = 'AWS::EC2::SecurityGroup';
  const TOPIC = 'AWS::SNS::Topic';
  const ROLE = 'AWS::IAM::Role';
  const document = (Action: string) => ({ Statement: [{ Effect: 'Allow', Action, Resource: '*' }] });
  const child = (resourceType: string, properties: object, more: object = {}) => ({
    X: { resourceType, physicalId: 'x', properties: properties as Record<string, unknown>, ...more },
  });
  const otherHook = { AutoScalingGroupName: 'p', LifecycleHookName: '***', NotificationMetadata: '***' };
  const hookChild = 'AWS::AutoScaling::LifecycleHook';
  const mine = hook({ NotificationMetadata: 'mine' });
  const changed = hook({ NotificationMetadata: 'changed' });
  const subscription = { Protocol: 'https', Endpoint: 'https://a.example' };
  const otherPolicy = { RoleName: 'p', PolicyName: '***', PolicyDocument: '***' };
  const policy = (Action: string) => ({ PolicyName: 'P', PolicyDocument: document(Action) });

  it.each([
    ['holds the value that record hides', ASG, 'LifecycleHookSpecificationList', mine, changed, child(hookChild, otherHook), false],
    ['holds the document that record hides', ROLE, 'Policies', policy('s3:*'), policy('sqs:*'), child('AWS::IAM::RolePolicy', otherPolicy), false],
    ['is as declared', ASG, 'LifecycleHookSpecificationList', mine, mine, child(hookChild, otherHook), true],
    ['differs elsewhere', ASG, 'LifecycleHookSpecificationList', mine, { ...mine, HeartbeatTimeout: 60 }, child(hookChild, otherHook), true],
    ['is of an earlier copy of the record', ASG, 'LifecycleHookSpecificationList', mine, changed, child(hookChild, otherHook, { past: true }), true],
    [
      'shows nothing of what that record hides',
      TOPIC,
      'Subscription',
      subscription,
      subscription,
      child('AWS::SNS::Subscription', { TopicArn: 'p', Protocol: 'https', Endpoint: '***', FilterPolicy: '***' }),
      true,
    ],
    [
      'spells the hidden address another way',
      SG,
      'SecurityGroupIngress',
      rule({ CidrIp: '10.0.0.5/8' }),
      rule({ CidrIp: '10.0.0.0/8' }),
      child('AWS::EC2::SecurityGroupIngress', rule({ GroupId: 'p', CidrIp: '***' })),
      true,
    ],
  ])('%s', (_label, type, key, declared, live, siblings, kept) => {
    const out = withoutRedactedSiblingMembers(type, 'p', { [key]: [live] }, { [key]: [declared] }, siblings);
    expect(out[key]).toEqual(kept ? [live] : []);
  });
});
