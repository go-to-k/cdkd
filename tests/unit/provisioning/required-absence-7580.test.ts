/**
 * go-to-k/cdkd#7580: a desired bag missing a property its type requires used
 * to be read as a value. Since #7578 the deploy pre-flight refuses such a
 * TEMPLATE, but a state record written by `cdkd import` or an earlier binary
 * still reaches the providers as a rollback revert's desired side:
 *
 * - `AWS::IAM::InstanceProfile` without `Roles` diffed `[]` against the
 *   recorded roles and DETACHED them, taking every instance's credentials;
 * - `AWS::EC2::SecurityGroupIngress` without `IpProtocol` was sent as `-1`,
 *   all protocols on every port, opening the group to all traffic.
 *
 * The profile keeps its roles on a state-borne update and refuses on the
 * template path; the ingress rule refuses on every path before any call.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const iamSend = vi.fn();
const ec2Send = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    iam: { send: iamSend, config: { region: () => Promise.resolve('us-east-1') } },
    ec2: { send: ec2Send, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

const { childLogger } = vi.hoisted(() => ({
  childLogger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn((): unknown => childLogger),
  },
}));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    child: () => childLogger,
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

import { IAMInstanceProfileProvider } from '../../../src/provisioning/providers/iam-instance-profile-provider.js';
import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';
import type { UpdateContext } from '../../../src/types/resource.js';

const names = (send: ReturnType<typeof vi.fn>): string[] =>
  send.mock.calls.map((c) => (c[0] as { constructor: { name: string } }).constructor.name);

beforeEach(() => {
  vi.clearAllMocks();
  iamSend.mockReset();
  ec2Send.mockReset();
  iamSend.mockImplementation(async (command: { constructor: { name: string } }) => {
    if (command.constructor.name === 'GetInstanceProfileCommand') {
      return {
        InstanceProfile: {
          InstanceProfileName: 'my-profile',
          InstanceProfileId: 'AIPA-profile',
          Arn: 'arn:aws:iam::1:instance-profile/my-profile',
          Roles: [{ RoleName: 'my-role' }],
        },
      };
    }
    return {};
  });
  ec2Send.mockResolvedValue({ SecurityGroupRules: [{ SecurityGroupRuleId: 'sgr-1' }] });
});

describe('AWS::IAM::InstanceProfile update with no desired Roles', () => {
  const TYPE = 'AWS::IAM::InstanceProfile';
  const recorded = { InstanceProfileName: 'my-profile', Roles: ['my-role'] };
  const update = (properties: Record<string, unknown>, context?: UpdateContext) =>
    new IAMInstanceProfileProvider().update(
      'Profile',
      'my-profile',
      TYPE,
      properties,
      recorded,
      context
    );
  const roleWrites = () => names(iamSend).filter((n) => /RoleFromInstanceProfile|RoleToInstanceProfile/.test(n));

  it.each<[string, UpdateContext]>([
    ['a rollback revert (replayingState)', { replayingState: true }],
    ['drift --revert (desiredFromAwsReadback)', { desiredFromAwsReadback: true }],
  ])('keeps the attached roles on %s and warns', async (_label, context) => {
    const result = await update({ InstanceProfileName: 'my-profile' }, context);
    expect(result.wasReplaced).toBe(false);
    expect(roleWrites()).toEqual([]);
    expect(childLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('The roles attached to the profile are kept for this update')
    );
  });

  it('reads Roles: null as absent: kept on a revert, refused on the template path', async () => {
    await update({ InstanceProfileName: 'my-profile', Roles: null }, { replayingState: true });
    expect(roleWrites()).toEqual([]);
    iamSend.mockClear();
    await expect(update({ InstanceProfileName: 'my-profile', Roles: null })).rejects.toThrow(
      /declares no Roles/
    );
    expect(iamSend).not.toHaveBeenCalled();
  });

  it('an explicit Roles: [] on a revert still removes the recorded role', async () => {
    await update({ InstanceProfileName: 'my-profile', Roles: [] }, { replayingState: true });
    expect(roleWrites()).toEqual(['RemoveRoleFromInstanceProfileCommand']);
  });

  it('refuses on the template path, before any call', async () => {
    await expect(update({ InstanceProfileName: 'my-profile' })).rejects.toThrow(
      /declares no Roles, which AWS::IAM::InstanceProfile requires/
    );
    expect(iamSend).not.toHaveBeenCalled();
  });
});

describe('AWS::EC2::SecurityGroupIngress with no IpProtocol', () => {
  const TYPE = 'AWS::EC2::SecurityGroupIngress';
  const rule = { GroupId: 'sg-1', FromPort: 22, ToPort: 22, CidrIp: '10.0.0.0/16' };
  const REFUSAL = /declares no IpProtocol, and cdkd does not send the default -1/;
  const writes = () => names(ec2Send).filter((n) => /^(Authorize|Revoke|Modify|Update)/.test(n));

  it.each<[string, UpdateContext | undefined]>([
    ['a template-path create', undefined],
    ['a rollback reverse-replacement create', { replayingState: true }],
  ])('refuses %s before any call, marked non-retryable', async (_label, context) => {
    const error = await new EC2Provider()
      .create('Ingress', TYPE, rule, context)
      .catch((e: unknown) => e);
    expect(String(error)).toMatch(REFUSAL);
    expect(isMarkedNonRetryable(error)).toBe(true);
    expect(ec2Send).not.toHaveBeenCalled();
  });

  it.each<[string, UpdateContext | undefined]>([
    ['a template-path update', undefined],
    ['a rollback revert', { replayingState: true }],
  ])('refuses %s before the revoke', async (_label, context) => {
    await expect(
      new EC2Provider().update(
        'Ingress',
        'sg-1|tcp|22|22',
        TYPE,
        rule,
        { ...rule, IpProtocol: 'tcp' },
        context
      )
    ).rejects.toThrow(REFUSAL);
    expect(writes()).toEqual([]);
  });

  it("refuses a revert's restore of the same record (--revert-failed) before authorizing", async () => {
    await expect(
      new EC2Provider().update('Ingress', 'sg-1|-1|22|22', TYPE, rule, rule, {
        replayingState: true,
      })
    ).rejects.toThrow(REFUSAL);
    expect(writes()).toEqual([]);
  });

  it('a template-path update whose bag is unchanged makes no call and does not refuse', async () => {
    const result = await new EC2Provider().update('Ingress', 'sg-1|-1|22|22', TYPE, rule, rule);
    expect(result.wasReplaced).toBe(false);
    expect(ec2Send).not.toHaveBeenCalled();
  });

  it.each([['tcp'], [-1], ['-1']])('still authorizes a declared protocol %j', async (protocol) => {
    await new EC2Provider().create('Ingress', TYPE, { ...rule, IpProtocol: protocol });
    expect(writes()).toEqual(['AuthorizeSecurityGroupIngressCommand']);
  });
});

describe('AWS::EC2::SecurityGroup inline rules with no IpProtocol', () => {
  const TYPE = 'AWS::EC2::SecurityGroup';
  const REFUSAL = /declares a SecurityGroup(Ingress|Egress) rule with no usable IpProtocol/;
  const base = { GroupDescription: 'd', VpcId: 'vpc-1' };
  const open = { FromPort: 22, ToPort: 22, CidrIp: '10.0.0.0/16' };

  it.each([
    ['ingress', { SecurityGroupIngress: [open] }],
    ['egress', { SecurityGroupEgress: [open] }],
    ['malformed ingress', { SecurityGroupIngress: [{ ...open, IpProtocol: '' }] }],
  ])('a create with a %s rule refuses before any call', async (_label, rules) => {
    await expect(
      new EC2Provider().create('Sg', TYPE, { ...base, ...rules }, { replayingState: true })
    ).rejects.toThrow(REFUSAL);
    expect(ec2Send).not.toHaveBeenCalled();
  });

  it('an update adding such a rule refuses before any write, a revert too', async () => {
    for (const context of [undefined, { replayingState: true }]) {
      ec2Send.mockClear();
      await expect(
        new EC2Provider().update(
          'Sg',
          'sg-1',
          TYPE,
          { ...base, SecurityGroupIngress: [open] },
          { ...base, SecurityGroupIngress: [] },
          context
        )
      ).rejects.toThrow(REFUSAL);
      expect(ec2Send).not.toHaveBeenCalled();
    }
  });

  it('an update that sends nothing for an unchanged such rule does not refuse', async () => {
    const result = await new EC2Provider().update(
      'Sg',
      'sg-1',
      TYPE,
      { ...base, SecurityGroupIngress: [open], Tags: [{ Key: 'k', Value: 'v2' }] },
      { ...base, SecurityGroupIngress: [open], Tags: [{ Key: 'k', Value: 'v1' }] }
    );
    expect(result.physicalId).toBe('sg-1');
    expect(names(ec2Send).filter((n) => /SecurityGroup(Ingress|Egress)/.test(n))).toEqual([]);
  });

  it('a declared protocol on every rule still creates', async () => {
    ec2Send.mockResolvedValue({ GroupId: 'sg-1' });
    await new EC2Provider().create('Sg', TYPE, {
      ...base,
      SecurityGroupIngress: [{ ...open, IpProtocol: 'tcp' }],
    });
    expect(names(ec2Send)).toContain('AuthorizeSecurityGroupIngressCommand');
  });
});
