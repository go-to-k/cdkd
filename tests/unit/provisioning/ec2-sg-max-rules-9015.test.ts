import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  AuthorizeSecurityGroupIngressCommand,
  CreateSecurityGroupCommand,
  DescribeSecurityGroupsCommand,
  ModifySecurityGroupAttributeCommand,
  ResetSecurityGroupAttributeCommand,
  RevokeSecurityGroupIngressCommand,
} from '@aws-sdk/client-ec2';

const mockSend = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    ec2: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
    ec2SingleSend: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';
import { maxRulesChangeOrder } from '../../../src/provisioning/providers/ec2/sg-max-rules.js';

const TYPE = 'AWS::EC2::SecurityGroup';
const GROUP_ID = 'sg-0123456789abcdef0';

const rules = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    IpProtocol: 'tcp',
    FromPort: 1000 + i,
    ToPort: 1000 + i,
    CidrIp: '10.0.0.0/16',
  }));
const group = (n: number, max?: number | string) => ({
  GroupDescription: 'd',
  VpcId: 'vpc-1',
  SecurityGroupIngress: rules(n),
  ...(max !== undefined && { MaxRules: max }),
});

/** EC2 as measured: an update stays in progress for `lag` reads, and a limit below the rules fails. */
function fakeEc2(live: { max?: number | undefined; count: number }, lag = 2) {
  let update: { Value?: number | undefined; Status: string; Message?: string } | undefined;
  let left = 0;
  mockSend.mockImplementation(async (command: { input: Record<string, unknown> }) => {
    if (command instanceof DescribeSecurityGroupsCommand) {
      if (update?.Status === 'modify-in-progress' && left-- <= 0) {
        const quota = update.Value ?? 60;
        if (live.count > quota) {
          update = { ...update, Status: 'modify-failed', Message: 'less than the current rule count' };
        } else {
          live.max = update.Value;
          update = { ...update, Status: 'modify-complete' };
        }
      }
      return {
        SecurityGroups: [{ GroupId: GROUP_ID, VpcId: 'vpc-1', MaxRules: live.max, MaxRulesUpdate: update }],
      };
    }
    if (
      command instanceof ModifySecurityGroupAttributeCommand ||
      command instanceof ResetSecurityGroupAttributeCommand
    ) {
      if (update?.Status === 'modify-in-progress') throw new Error('IncorrectState');
      const value = command.input['MaxRules'] as number | undefined;
      if (value !== undefined && value === live.max) throw new Error('already set');
      update = { Value: value, Status: 'modify-in-progress' };
      left = lag;
      return { MaxRulesUpdate: update };
    }
    if (command instanceof AuthorizeSecurityGroupIngressCommand) {
      const added = (command.input['IpPermissions'] as unknown[]).length;
      if (live.count + added > (live.max ?? 60)) throw new Error('RulesPerSecurityGroupLimitExceeded');
      live.count += added;
    }
    if (command instanceof RevokeSecurityGroupIngressCommand) live.count--;
    return { Return: true, GroupId: GROUP_ID };
  });
  return live;
}

const sent = () => mockSend.mock.calls.map((c) => c[0] as { input: Record<string, unknown> });
const limitCalls = () =>
  sent()
    .filter(
      (c) =>
        c instanceof ModifySecurityGroupAttributeCommand || c instanceof ResetSecurityGroupAttributeCommand
    )
    .map((c) => c.input);

let provider: EC2Provider;

beforeEach(() => {
  vi.clearAllMocks();
  provider = new EC2Provider();
  provider.sleep = vi.fn(async () => {});
});

describe('SecurityGroup MaxRules', () => {
  it('create sends it, as a number, only when declared', async () => {
    fakeEc2({ count: 0, max: 80 });
    await provider.create('Sg', TYPE, group(65, '80'));
    await provider.create('Sg', TYPE, group(1));
    const inputs = sent()
      .filter((c) => c instanceof CreateSecurityGroupCommand)
      .map((c) => c.input);
    expect(inputs[0]!['MaxRules']).toBe(80);
    expect(inputs[1]).not.toHaveProperty('MaxRules');
  });

  it.each([
    ['raised for more rules', group(3, 5), group(65, 80), { max: 80, count: 65 }],
    ['lowered below the old rule count', group(65, 80), group(3, 5), { max: 5, count: 3 }],
    ['declared below the old rule count', group(10), group(3, 5), { max: 5, count: 3 }],
    ['declared for more rules than the quota', group(3), group(65, 80), { max: 80, count: 65 }],
    ['removed with the rules above the quota', group(65, 80), group(3), { max: undefined, count: 3 }],
    ['removed for more rules than it allowed', group(3, 5), group(20), { max: undefined, count: 20 }],
    ['changed alone', group(3, 5), group(3, 9), { max: 9, count: 3 }],
  ])('update: %s', async (_name, previous, next, want) => {
    const live = fakeEc2({
      count: previous.SecurityGroupIngress.length,
      max: (previous as { MaxRules?: number }).MaxRules,
    });
    await provider.update('Sg', GROUP_ID, TYPE, next, previous);
    expect(live).toEqual(want);
    expect(limitCalls()).toEqual([
      want.max === undefined
        ? { GroupId: GROUP_ID, Attribute: 'maxRules' }
        : { GroupId: GROUP_ID, MaxRules: want.max },
    ]);
  });

  it('an unchanged value makes no limit call, whichever way it is spelled', async () => {
    fakeEc2({ count: 1, max: 80 });
    await provider.update('Sg', GROUP_ID, TYPE, group(2, '80'), group(1, 80));
    expect(limitCalls()).toEqual([]);
    expect(maxRulesChangeOrder(group(1), group(1))).toBe('none');
  });

  it('a value the group already has is not sent again, which EC2 refuses', async () => {
    fakeEc2({ count: 1, max: 80 });
    await provider.update('Sg', GROUP_ID, TYPE, group(1, 80), group(1, 70));
    expect(limitCalls()).toEqual([]);
  });

  it('fails with the reason EC2 gives when the update fails', async () => {
    fakeEc2({ count: 30, max: 80 });
    await expect(provider.update('Sg', GROUP_ID, TYPE, group(1, 5), group(1, 80))).rejects.toThrow(
      /could not set MaxRules to 5 on SecurityGroup Sg: less than the current rule count/
    );
  });

  it('the drift read returns it only when the group has one', async () => {
    fakeEc2({ count: 0, max: 80 });
    expect(await provider.readCurrentState(GROUP_ID, 'Sg', TYPE, group(0, 80))).toMatchObject({ MaxRules: 80 });
    fakeEc2({ count: 0 });
    expect(await provider.readCurrentState(GROUP_ID, 'Sg', TYPE, group(0))).not.toHaveProperty('MaxRules');
  });
});
