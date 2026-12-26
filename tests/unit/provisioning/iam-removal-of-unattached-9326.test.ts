import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { NoSuchEntityException } from '@aws-sdk/client-iam';

const send = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getAwsClients: () => ({ iam: { send, config: { region: async () => 'us-east-1' } } }),
}));

import { IAMRoleProvider } from '../../../src/provisioning/providers/iam-role-provider.js';
import { IAMUserGroupProvider } from '../../../src/provisioning/providers/iam-user-group-provider.js';

const trust = { Version: '2012-10-17', Statement: [] };
const inline = { PolicyName: 'P', PolicyDocument: trust };
const gone = 'arn:aws:iam::aws:policy/Gone';

describe('undoing an IAM update that failed before it added everything (go-to-k/cdkd#9326)', () => {
  let failure: Error;
  let removals: string[];
  beforeEach(() => {
    removals = [];
    send.mockReset();
    send.mockImplementation(async (command: { constructor: { name: string } }) => {
      const { name } = command.constructor;
      if (/^(Detach|Delete)/.test(name)) {
        removals.push(name);
        throw failure;
      }
      return {
        Role: { RoleName: 'r', Arn: 'arn:aws:iam::123456789012:role/r', RoleId: 'AROA' },
        Group: { GroupName: 'g', Arn: 'arn:aws:iam::123456789012:group/g', GroupId: 'AGPA' },
      };
    });
  });

  const updates: Array<[string, string[], () => Promise<unknown>]> = [
    [
      'a role',
      ['DetachRolePolicyCommand', 'DeleteRolePolicyCommand'],
      () =>
        new IAMRoleProvider().update(
          'R',
          'r',
          'AWS::IAM::Role',
          { AssumeRolePolicyDocument: trust },
          { AssumeRolePolicyDocument: trust, ManagedPolicyArns: [gone], Policies: [inline] }
        ),
    ],
    [
      'a group',
      ['DetachGroupPolicyCommand', 'DeleteGroupPolicyCommand'],
      () =>
        new IAMUserGroupProvider().update(
          'G',
          'g',
          'AWS::IAM::Group',
          {},
          { ManagedPolicyArns: [gone], Policies: [inline] }
        ),
    ],
  ];

  it.each(updates)('%s: a policy that was never added is no failure', async (_title, expected, update) => {
    failure = new NoSuchEntityException({ message: 'not attached', $metadata: {} });
    await update();
    expect(removals.sort()).toEqual(expected.sort());
  });

  it.each(updates)('%s: any other refusal still is', async (_title, _expected, update) => {
    failure = Object.assign(new Error('not authorized'), { name: 'AccessDeniedException' });
    await expect(update()).rejects.toThrow('not authorized');
  });
});
