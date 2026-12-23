import { describe, expect, it } from 'vite-plus/test';
import {
  declaresTheValues,
  memberVerdict,
} from '../../../src/provisioning/sibling-owned-members/declared-values.js';
import { REDACTED_SIBLING_SPECS } from '../../../src/provisioning/sibling-owned-members/redacted-siblings.js';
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
