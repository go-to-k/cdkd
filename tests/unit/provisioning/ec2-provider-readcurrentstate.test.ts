import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  DescribeVpcsCommand,
  DescribeVpcAttributeCommand,
  DescribeSubnetsCommand,
  DescribeInternetGatewaysCommand,
  DescribeNatGatewaysCommand,
  DescribeRouteTablesCommand,
  DescribeSecurityGroupsCommand,
  DescribeInstancesCommand,
  DescribeNetworkAclsCommand,
  DescribeAddressesCommand,
  DescribeSecurityGroupRulesCommand,
} from '@aws-sdk/client-ec2';

const mockSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    ec2: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) { return this; }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import type { ResourceNotFound } from '../../../src/types/resource.js';

/** Narrow a `readCurrentState` result to its property bag; fails on `RESOURCE_NOT_FOUND`. */
function bagOf(
  r: Record<string, unknown> | ResourceNotFound | undefined
): Record<string, unknown> | undefined {
  expect(r).not.toBe(RESOURCE_NOT_FOUND);
  return r as Record<string, unknown> | undefined;
}

describe('EC2Provider.readCurrentState', () => {
  let provider: EC2Provider;

  beforeEach(() => {
    vi.clearAllMocks();
    // Also drop queued `mockResolvedValueOnce` answers a failing case left unconsumed.
    mockSend.mockReset();
    provider = new EC2Provider();
  });

  describe('AWS::EC2::VPC', () => {
    it('returns CFn-shaped properties incl. DNS attributes', async () => {
      mockSend.mockResolvedValueOnce({
        Vpcs: [{ VpcId: 'vpc-1', CidrBlock: '10.0.0.0/16', InstanceTenancy: 'default' }],
      });
      mockSend.mockResolvedValueOnce({ EnableDnsHostnames: { Value: true } });
      mockSend.mockResolvedValueOnce({ EnableDnsSupport: { Value: true } });

      const result = bagOf(await provider.readCurrentState('vpc-1', 'Logical', 'AWS::EC2::VPC'));

      expect(mockSend.mock.calls[0]?.[0]).toBeInstanceOf(DescribeVpcsCommand);
      expect(mockSend.mock.calls[1]?.[0]).toBeInstanceOf(DescribeVpcAttributeCommand);
      expect(mockSend.mock.calls[2]?.[0]).toBeInstanceOf(DescribeVpcAttributeCommand);
      expect(result).toEqual({
        CidrBlock: '10.0.0.0/16',
        InstanceTenancy: 'default',
        EnableDnsHostnames: true,
        EnableDnsSupport: true,
      });
    });

    it('returns RESOURCE_NOT_FOUND when VPC not found', async () => {
      const err = new Error('not found');
      (err as { name?: string }).name = 'InvalidVpcID.NotFound';
      mockSend.mockRejectedValueOnce(err);

      const result = await provider.readCurrentState('vpc-x', 'Logical', 'AWS::EC2::VPC');
      expect(result).toBe(RESOURCE_NOT_FOUND);
    });
  });

  describe('AWS::EC2::Subnet', () => {
    it('returns CFn-shaped properties', async () => {
      mockSend.mockResolvedValueOnce({
        Subnets: [
          {
            SubnetId: 'subnet-1',
            VpcId: 'vpc-1',
            CidrBlock: '10.0.1.0/24',
            AvailabilityZone: 'us-east-1a',
            MapPublicIpOnLaunch: true,
          },
        ],
      });

      const result = bagOf(await provider.readCurrentState('subnet-1', 'Logical', 'AWS::EC2::Subnet'));

      expect(mockSend.mock.calls[0]?.[0]).toBeInstanceOf(DescribeSubnetsCommand);
      expect(result).toEqual({
        VpcId: 'vpc-1',
        CidrBlock: '10.0.1.0/24',
        AvailabilityZone: 'us-east-1a',
        MapPublicIpOnLaunch: true,
      });
    });
  });

  describe('AWS::EC2::InternetGateway', () => {
    it('returns empty object when IGW exists (existence-only check)', async () => {
      mockSend.mockResolvedValueOnce({
        InternetGateways: [{ InternetGatewayId: 'igw-1' }],
      });

      const result = bagOf(await provider.readCurrentState(
        'igw-1',
        'Logical',
        'AWS::EC2::InternetGateway'
      ));

      expect(mockSend.mock.calls[0]?.[0]).toBeInstanceOf(DescribeInternetGatewaysCommand);
      expect(result).toEqual({});
    });

    it('returns RESOURCE_NOT_FOUND when IGW not found', async () => {
      mockSend.mockResolvedValueOnce({ InternetGateways: [] });
      const result = await provider.readCurrentState(
        'igw-x',
        'Logical',
        'AWS::EC2::InternetGateway'
      );
      expect(result).toBe(RESOURCE_NOT_FOUND);
    });
  });

  describe('AWS::EC2::NatGateway', () => {
    it('returns CFn-shaped properties (skip deleted gateway)', async () => {
      mockSend.mockResolvedValueOnce({
        NatGateways: [
          {
            NatGatewayId: 'nat-1',
            State: 'available',
            SubnetId: 'subnet-1',
            ConnectivityType: 'public',
            NatGatewayAddresses: [
              { AllocationId: 'eipalloc-1', PrivateIp: '10.0.0.5' },
            ],
          },
        ],
      });

      const result = bagOf(await provider.readCurrentState(
        'nat-1',
        'Logical',
        'AWS::EC2::NatGateway'
      ));

      expect(mockSend.mock.calls[0]?.[0]).toBeInstanceOf(DescribeNatGatewaysCommand);
      expect(result).toEqual({
        SubnetId: 'subnet-1',
        ConnectivityType: 'public',
        AllocationId: 'eipalloc-1',
        PrivateIpAddress: '10.0.0.5',
      });
    });
  });

  describe('AWS::EC2::RouteTable', () => {
    it('returns VpcId', async () => {
      mockSend.mockResolvedValueOnce({
        RouteTables: [{ RouteTableId: 'rtb-1', VpcId: 'vpc-1' }],
      });

      const result = bagOf(await provider.readCurrentState(
        'rtb-1',
        'Logical',
        'AWS::EC2::RouteTable'
      ));

      expect(mockSend.mock.calls[0]?.[0]).toBeInstanceOf(DescribeRouteTablesCommand);
      expect(result).toEqual({ VpcId: 'vpc-1' });
    });
  });

  describe('AWS::EC2::SecurityGroup', () => {
    // Issue #1649. Every SIBLING standalone type declares `Tags` in
    // getDriftUnknownPaths because its read cannot return them;
    // AWS::EC2::SecurityGroup was in neither camp — not declared, not read — so
    // a templated Tags block compared against `undefined` on the
    // properties-fallback baseline and reported permanent phantom drift.
    it('reads Tags back so a templated tag block is comparable (#1649)', async () => {
      mockSend.mockResolvedValueOnce({
        SecurityGroups: [
          {
            GroupId: 'sg-1',
            GroupName: 'web',
            Description: 'web tier',
            VpcId: 'vpc-1',
            Tags: [
              { Key: 'Zone', Value: 'z1' },
              { Key: 'Owner', Value: 'cdkd-integ' },
            ],
          },
        ],
      });

      const result = bagOf(await provider.readCurrentState('sg-1', 'Logical', 'AWS::EC2::SecurityGroup'));

      // `normalizeAwsTagsToCfn` emits Key-sorted output. Order is not
      // load-bearing for the comparator either way — `canonicalizeTagListsDeep`
      // sorts tag lists on BOTH sides — but pinning the real shape keeps the
      // test honest about what the provider returns.
      expect(result?.['Tags']).toEqual([
        { Key: 'Owner', Value: 'cdkd-integ' },
        { Key: 'Zone', Value: 'z1' },
      ]);
    });

    it('strips the reserved aws:-prefixed tags a template can never declare (#1649)', async () => {
      mockSend.mockResolvedValueOnce({
        SecurityGroups: [
          {
            GroupId: 'sg-1',
            Description: 'web tier',
            Tags: [
              { Key: 'aws:cloudformation:stack-name', Value: 'Other' },
              { Key: 'Zone', Value: 'z1' },
            ],
          },
        ],
      });

      const result = bagOf(await provider.readCurrentState('sg-1', 'Logical', 'AWS::EC2::SecurityGroup'));

      expect(result?.['Tags']).toEqual([{ Key: 'Zone', Value: 'z1' }]);
    });

    it('omits Tags entirely when AWS reports none, so an untagged group is not compared against [] (#1649)', async () => {
      mockSend.mockResolvedValueOnce({
        SecurityGroups: [{ GroupId: 'sg-1', Description: 'web tier' }],
      });

      const result = bagOf(await provider.readCurrentState('sg-1', 'Logical', 'AWS::EC2::SecurityGroup'));

      expect(result).not.toHaveProperty('Tags');
    });

    it('returns GroupName + GroupDescription + VpcId, with empty rule placeholders when AWS reports no rules', async () => {
      mockSend.mockResolvedValueOnce({
        SecurityGroups: [
          {
            GroupId: 'sg-1',
            GroupName: 'web',
            Description: 'web tier',
            VpcId: 'vpc-1',
          },
        ],
      });

      const result = bagOf(await provider.readCurrentState(
        'sg-1',
        'Logical',
        'AWS::EC2::SecurityGroup'
      ));

      expect(mockSend.mock.calls[0]?.[0]).toBeInstanceOf(DescribeSecurityGroupsCommand);
      // SecurityGroupIngress / SecurityGroupEgress always emitted (even
      // as `[]`) so the v3 observedProperties baseline catches a
      // console-side rule ADD on a templated SG.
      expect(result).toEqual({
        GroupName: 'web',
        GroupDescription: 'web tier',
        VpcId: 'vpc-1',
        SecurityGroupIngress: [],
        SecurityGroupEgress: [],
      });
    });

    it('reverse-maps AWS IpPermissions[] into CFn SecurityGroupIngress[] (one rule per IpRanges entry)', async () => {
      mockSend.mockResolvedValueOnce({
        SecurityGroups: [
          {
            GroupId: 'sg-1',
            GroupName: 'web',
            Description: 'web tier',
            VpcId: 'vpc-1',
            IpPermissions: [
              {
                IpProtocol: 'tcp',
                FromPort: 80,
                ToPort: 80,
                IpRanges: [
                  { CidrIp: '10.0.0.0/8', Description: 'office' },
                  { CidrIp: '192.168.0.0/16' },
                ],
                Ipv6Ranges: [],
                UserIdGroupPairs: [],
                PrefixListIds: [],
              },
              {
                IpProtocol: 'tcp',
                FromPort: 443,
                ToPort: 443,
                IpRanges: [{ CidrIp: '0.0.0.0/0', Description: 'public-https' }],
              },
            ],
          },
        ],
      });

      const result = bagOf(await provider.readCurrentState(
        'sg-1',
        'Logical',
        'AWS::EC2::SecurityGroup'
      ));

      expect(result?.['SecurityGroupIngress']).toEqual([
        { IpProtocol: 'tcp', FromPort: 80, ToPort: 80, CidrIp: '10.0.0.0/8', Description: 'office' },
        { IpProtocol: 'tcp', FromPort: 80, ToPort: 80, CidrIp: '192.168.0.0/16' },
        {
          IpProtocol: 'tcp',
          FromPort: 443,
          ToPort: 443,
          CidrIp: '0.0.0.0/0',
          Description: 'public-https',
        },
      ]);
    });

    it('flattens UserIdGroupPairs and PrefixListIds into separate CFn ingress rules', async () => {
      mockSend.mockResolvedValueOnce({
        SecurityGroups: [
          {
            GroupId: 'sg-1',
            VpcId: 'vpc-1',
            IpPermissions: [
              {
                IpProtocol: 'tcp',
                FromPort: 5432,
                ToPort: 5432,
                UserIdGroupPairs: [
                  { GroupId: 'sg-2', UserId: '111122223333', Description: 'app' },
                ],
                PrefixListIds: [{ PrefixListId: 'pl-abc', Description: 's3-vpce' }],
              },
            ],
          },
        ],
      });

      const result = bagOf(await provider.readCurrentState(
        'sg-1',
        'Logical',
        'AWS::EC2::SecurityGroup'
      ));

      expect(result?.['SecurityGroupIngress']).toEqual([
        {
          IpProtocol: 'tcp',
          FromPort: 5432,
          ToPort: 5432,
          SourceSecurityGroupId: 'sg-2',
          SourceSecurityGroupOwnerId: '111122223333',
          Description: 'app',
        },
        {
          IpProtocol: 'tcp',
          FromPort: 5432,
          ToPort: 5432,
          SourcePrefixListId: 'pl-abc',
          Description: 's3-vpce',
        },
      ]);
    });

    it('uses Destination* field names for egress (not Source*)', async () => {
      // Pass state-egress so the AWS-default filter doesn't strip
      // DestinationSecurityGroupId-only rules; this test focuses on
      // direction-aware field naming.
      mockSend.mockResolvedValueOnce({
        SecurityGroups: [
          {
            GroupId: 'sg-1',
            VpcId: 'vpc-1',
            IpPermissionsEgress: [
              {
                IpProtocol: 'tcp',
                FromPort: 5432,
                ToPort: 5432,
                UserIdGroupPairs: [{ GroupId: 'sg-db' }],
              },
              {
                IpProtocol: 'tcp',
                FromPort: 443,
                ToPort: 443,
                PrefixListIds: [{ PrefixListId: 'pl-xyz' }],
              },
            ],
          },
        ],
      });

      const result = bagOf(await provider.readCurrentState(
        'sg-1',
        'Logical',
        'AWS::EC2::SecurityGroup',
        // state egress matters for the filter logic — non-empty here.
        {
          SecurityGroupEgress: [
            { IpProtocol: 'tcp', FromPort: 5432, ToPort: 5432, DestinationSecurityGroupId: 'sg-db' },
          ],
        }
      ));

      expect(result?.['SecurityGroupEgress']).toEqual([
        // state-templated rule is reconciled to position 0
        {
          IpProtocol: 'tcp',
          FromPort: 5432,
          ToPort: 5432,
          DestinationSecurityGroupId: 'sg-db',
        },
        // unmatched AWS rule appended after state-matched rules
        {
          IpProtocol: 'tcp',
          FromPort: 443,
          ToPort: 443,
          DestinationPrefixListId: 'pl-xyz',
        },
      ]);
    });

    it('reads back AWS auto-default egress when state did not template SecurityGroupEgress (#6761)', async () => {
      mockSend.mockResolvedValueOnce({
        SecurityGroups: [
          {
            GroupId: 'sg-1',
            VpcId: 'vpc-1',
            IpPermissionsEgress: [
              // AWS-default rule (allow all)
              {
                IpProtocol: '-1',
                IpRanges: [{ CidrIp: '0.0.0.0/0' }],
              },
            ],
          },
        ],
      });

      const result = bagOf(await provider.readCurrentState(
        'sg-1',
        'Logical',
        'AWS::EC2::SecurityGroup'
      ));

      // go-to-k/cdkd#6761: the default rule is the group's configuration
      // (CloudFormation's group carries it too), so the baseline records it and
      // an out-of-band revoke of it reads as drift.
      expect(result?.['SecurityGroupEgress']).toEqual([{ IpProtocol: '-1', CidrIp: '0.0.0.0/0' }]);
    });

    it('keeps AWS auto-default egress when state DID template egress (state owns the list)', async () => {
      mockSend.mockResolvedValueOnce({
        SecurityGroups: [
          {
            GroupId: 'sg-1',
            VpcId: 'vpc-1',
            IpPermissionsEgress: [
              {
                IpProtocol: '-1',
                IpRanges: [{ CidrIp: '0.0.0.0/0' }],
              },
            ],
          },
        ],
      });

      const result = bagOf(await provider.readCurrentState(
        'sg-1',
        'Logical',
        'AWS::EC2::SecurityGroup',
        { SecurityGroupEgress: [{ IpProtocol: '-1', CidrIp: '0.0.0.0/0' }] }
      ));

      // State templated egress — a rule matching the AWS-default tuple is
      // surfaced as-is, as it is on an undeclared list (#6761).
      expect(result?.['SecurityGroupEgress']).toEqual([{ IpProtocol: '-1', CidrIp: '0.0.0.0/0' }]);
    });

    it('reorders AWS rules to match state-templated order (state-driven order reconciliation)', async () => {
      // AWS returns rules in normalized order (typically port-ascending);
      // state has them in user-templated order. Reconcile so the
      // comparator's positional array compare doesn't fire on order alone.
      mockSend.mockResolvedValueOnce({
        SecurityGroups: [
          {
            GroupId: 'sg-1',
            VpcId: 'vpc-1',
            IpPermissions: [
              { IpProtocol: 'tcp', FromPort: 22, ToPort: 22, IpRanges: [{ CidrIp: '0.0.0.0/0' }] },
              { IpProtocol: 'tcp', FromPort: 443, ToPort: 443, IpRanges: [{ CidrIp: '0.0.0.0/0' }] },
              { IpProtocol: 'tcp', FromPort: 80, ToPort: 80, IpRanges: [{ CidrIp: '0.0.0.0/0' }] },
            ],
          },
        ],
      });

      const result = bagOf(await provider.readCurrentState(
        'sg-1',
        'Logical',
        'AWS::EC2::SecurityGroup',
        {
          SecurityGroupIngress: [
            { IpProtocol: 'tcp', FromPort: 80, ToPort: 80, CidrIp: '0.0.0.0/0' },
            { IpProtocol: 'tcp', FromPort: 443, ToPort: 443, CidrIp: '0.0.0.0/0' },
            { IpProtocol: 'tcp', FromPort: 22, ToPort: 22, CidrIp: '0.0.0.0/0' },
          ],
        }
      ));

      expect(result?.['SecurityGroupIngress']).toEqual([
        { IpProtocol: 'tcp', FromPort: 80, ToPort: 80, CidrIp: '0.0.0.0/0' },
        { IpProtocol: 'tcp', FromPort: 443, ToPort: 443, CidrIp: '0.0.0.0/0' },
        { IpProtocol: 'tcp', FromPort: 22, ToPort: 22, CidrIp: '0.0.0.0/0' },
      ]);
    });

    it('appends unmatched AWS rules after state-matched rules (console-side ADD detection)', async () => {
      mockSend.mockResolvedValueOnce({
        SecurityGroups: [
          {
            GroupId: 'sg-1',
            VpcId: 'vpc-1',
            IpPermissions: [
              { IpProtocol: 'tcp', FromPort: 80, ToPort: 80, IpRanges: [{ CidrIp: '0.0.0.0/0' }] },
              // Console-side add: not in state.
              { IpProtocol: 'tcp', FromPort: 22, ToPort: 22, IpRanges: [{ CidrIp: '1.2.3.4/32' }] },
            ],
          },
        ],
      });

      const result = bagOf(await provider.readCurrentState(
        'sg-1',
        'Logical',
        'AWS::EC2::SecurityGroup',
        {
          SecurityGroupIngress: [
            { IpProtocol: 'tcp', FromPort: 80, ToPort: 80, CidrIp: '0.0.0.0/0' },
          ],
        }
      ));

      // State has 1 rule (port 80), AWS has 2. Reconciled output: state
      // rule first (matched), then unmatched AWS rule (port 22). The
      // comparator sees positional drift on index 1 (state has nothing,
      // AWS has the SSH rule) — correct console-side ADD detection.
      expect(result?.['SecurityGroupIngress']).toEqual([
        { IpProtocol: 'tcp', FromPort: 80, ToPort: 80, CidrIp: '0.0.0.0/0' },
        { IpProtocol: 'tcp', FromPort: 22, ToPort: 22, CidrIp: '1.2.3.4/32' },
      ]);
    });

    it('flattens IPv6 ranges into separate rules with CidrIpv6 field', async () => {
      mockSend.mockResolvedValueOnce({
        SecurityGroups: [
          {
            GroupId: 'sg-1',
            VpcId: 'vpc-1',
            IpPermissions: [
              {
                IpProtocol: 'tcp',
                FromPort: 80,
                ToPort: 80,
                IpRanges: [{ CidrIp: '0.0.0.0/0' }],
                Ipv6Ranges: [{ CidrIpv6: '::/0', Description: 'all-v6' }],
              },
            ],
          },
        ],
      });

      const result = bagOf(await provider.readCurrentState(
        'sg-1',
        'Logical',
        'AWS::EC2::SecurityGroup'
      ));

      expect(result?.['SecurityGroupIngress']).toEqual([
        { IpProtocol: 'tcp', FromPort: 80, ToPort: 80, CidrIp: '0.0.0.0/0' },
        {
          IpProtocol: 'tcp',
          FromPort: 80,
          ToPort: 80,
          CidrIpv6: '::/0',
          Description: 'all-v6',
        },
      ]);
    });
  });

  describe('AWS::EC2::Instance', () => {
    // The per-property reads a case does not shape answer `{}` (#6759: a
    // failed one now rejects the read).
    beforeEach(() => {
      mockSend.mockResolvedValue({});
    });

    it('returns top-level fields with always-emit placeholders for running instance with no EBS volumes', async () => {
      mockSend.mockResolvedValueOnce({
        Reservations: [
          {
            Instances: [
              {
                InstanceId: 'i-1',
                ImageId: 'ami-1',
                InstanceType: 't3.micro',
                SubnetId: 'subnet-1',
                State: { Name: 'running' },
              },
            ],
          },
        ],
      });

      const result = bagOf(await provider.readCurrentState('i-1', 'Logical', 'AWS::EC2::Instance'));

      expect(mockSend.mock.calls[0]?.[0]).toBeInstanceOf(DescribeInstancesCommand);
      // SecurityGroupIds / BlockDeviceMappings / Tags / Monitoring always
      // emitted so the v3 observedProperties baseline catches console-side
      // ADDs even on minimum-config instances.
      expect(result).toEqual({
        ImageId: 'ami-1',
        InstanceType: 't3.micro',
        SubnetId: 'subnet-1',
        SecurityGroupIds: [],
        Monitoring: false,
        BlockDeviceMappings: [],
        Tags: [],
      });
    });

    it('returns RESOURCE_NOT_FOUND for terminated instance', async () => {
      mockSend.mockResolvedValueOnce({
        Reservations: [
          {
            Instances: [
              { InstanceId: 'i-1', State: { Name: 'terminated' } },
            ],
          },
        ],
      });

      const result = await provider.readCurrentState('i-1', 'Logical', 'AWS::EC2::Instance');
      expect(result).toBe(RESOURCE_NOT_FOUND);
    });

    it('surfaces SecurityGroupIds sorted (stable positional compare against template order)', async () => {
      mockSend.mockResolvedValueOnce({
        Reservations: [
          {
            Instances: [
              {
                InstanceId: 'i-1',
                State: { Name: 'running' },
                // AWS does not preserve template order — sort the result so
                // the comparator's positional array compare is stable.
                SecurityGroups: [
                  { GroupId: 'sg-z', GroupName: 'last' },
                  { GroupId: 'sg-a', GroupName: 'first' },
                  { GroupId: 'sg-m', GroupName: 'middle' },
                ],
              },
            ],
          },
        ],
      });

      const result = bagOf(await provider.readCurrentState('i-1', 'Logical', 'AWS::EC2::Instance'));
      expect(result?.['SecurityGroupIds']).toEqual(['sg-a', 'sg-m', 'sg-z']);
    });

    it('maps Monitoring.State to CFn boolean', async () => {
      // Cover the two enabled-ish states (enabled, pending) → true,
      // and a disabled-ish state (disabled, disabling) → false.
      for (const [state, expected] of [
        ['enabled', true],
        ['pending', true],
        ['disabled', false],
        ['disabling', false],
      ] as const) {
        mockSend.mockResolvedValueOnce({
          Reservations: [
            {
              Instances: [
                {
                  InstanceId: 'i-1',
                  State: { Name: 'running' },
                  Monitoring: { State: state },
                },
              ],
            },
          ],
        });

        const result = bagOf(await provider.readCurrentState('i-1', 'Logical', 'AWS::EC2::Instance'));
        expect(result?.['Monitoring']).toBe(expected);
      }
    });

    it('surfaces SourceDestCheck / Tenancy / IamInstanceProfile / PrivateIpAddress when set', async () => {
      mockSend.mockResolvedValueOnce({
        Reservations: [
          {
            Instances: [
              {
                InstanceId: 'i-1',
                State: { Name: 'running' },
                SourceDestCheck: false,
                PrivateIpAddress: '10.0.1.42',
                Placement: { Tenancy: 'dedicated' },
                IamInstanceProfile: { Arn: 'arn:aws:iam::1:instance-profile/web' },
              },
            ],
          },
        ],
      });

      const result = bagOf(await provider.readCurrentState('i-1', 'Logical', 'AWS::EC2::Instance'));
      expect(result?.['SourceDestCheck']).toBe(false);
      expect(result?.['PrivateIpAddress']).toBe('10.0.1.42');
      expect(result?.['Tenancy']).toBe('dedicated');
      expect(result?.['IamInstanceProfile']).toBe('arn:aws:iam::1:instance-profile/web');
    });

    it('reverse-maps BlockDeviceMappings using DescribeVolumes for full Ebs sub-shape', async () => {
      // First call: DescribeInstances. Second call: DescribeVolumes for the
      // attached volumes.
      mockSend
        .mockResolvedValueOnce({
          Reservations: [
            {
              Instances: [
                {
                  InstanceId: 'i-1',
                  State: { Name: 'running' },
                  BlockDeviceMappings: [
                    {
                      DeviceName: '/dev/sda1',
                      Ebs: { VolumeId: 'vol-aaa', DeleteOnTermination: true },
                    },
                    {
                      DeviceName: '/dev/sdb',
                      Ebs: { VolumeId: 'vol-bbb', DeleteOnTermination: false },
                    },
                  ],
                },
              ],
            },
          ],
        })
        .mockResolvedValueOnce({
          Volumes: [
            {
              VolumeId: 'vol-aaa',
              VolumeType: 'gp3',
              Size: 8,
              Iops: 3000,
              Throughput: 125,
              Encrypted: true,
              KmsKeyId: 'arn:aws:kms:us-east-1:1:key/abc',
            },
            {
              VolumeId: 'vol-bbb',
              VolumeType: 'gp2',
              Size: 100,
              Encrypted: false,
              SnapshotId: 'snap-xyz',
            },
          ],
        });

      const result = bagOf(await provider.readCurrentState('i-1', 'Logical', 'AWS::EC2::Instance'));

      expect(result?.['BlockDeviceMappings']).toEqual([
        {
          DeviceName: '/dev/sda1',
          Ebs: {
            DeleteOnTermination: true,
            VolumeType: 'gp3',
            VolumeSize: 8,
            Iops: 3000,
            Throughput: 125,
            Encrypted: true,
            KmsKeyId: 'arn:aws:kms:us-east-1:1:key/abc',
          },
        },
        {
          DeviceName: '/dev/sdb',
          Ebs: {
            DeleteOnTermination: false,
            VolumeType: 'gp2',
            VolumeSize: 100,
            Encrypted: false,
            SnapshotId: 'snap-xyz',
          },
        },
      ]);
    });

    it('rejects on a DescribeVolumes failure other than its not-found (#6759)', async () => {
      mockSend
        .mockResolvedValueOnce({
          Reservations: [
            {
              Instances: [
                {
                  InstanceId: 'i-1',
                  State: { Name: 'running' },
                  BlockDeviceMappings: [
                    {
                      DeviceName: '/dev/sda1',
                      Ebs: { VolumeId: 'vol-aaa', DeleteOnTermination: true },
                    },
                  ],
                },
              ],
            },
          ],
        })
        .mockRejectedValueOnce(new Error('UnauthorizedOperation: ec2:DescribeVolumes'));

      await expect(
        provider.readCurrentState('i-1', 'Logical', 'AWS::EC2::Instance')
      ).rejects.toThrow('UnauthorizedOperation');
    });

    it('falls back to DeleteOnTermination-only when a volume is gone (InvalidVolume.NotFound)', async () => {
      mockSend
        .mockResolvedValueOnce({
          Reservations: [
            {
              Instances: [
                {
                  InstanceId: 'i-1',
                  State: { Name: 'running' },
                  BlockDeviceMappings: [
                    {
                      DeviceName: '/dev/sda1',
                      Ebs: { VolumeId: 'vol-aaa', DeleteOnTermination: true },
                    },
                  ],
                },
              ],
            },
          ],
        })
        .mockRejectedValueOnce(
          Object.assign(new Error('vol-aaa does not exist'), { name: 'InvalidVolume.NotFound' })
        );

      const result = bagOf(await provider.readCurrentState('i-1', 'Logical', 'AWS::EC2::Instance'));

      // Volume-side fields absent — the partial shape (DeleteOnTermination
      // only) is still surfaced.
      expect(result?.['BlockDeviceMappings']).toEqual([
        {
          DeviceName: '/dev/sda1',
          Ebs: { DeleteOnTermination: true },
        },
      ]);
    });

    it('surfaces Tags with aws:* filtered out', async () => {
      mockSend.mockResolvedValueOnce({
        Reservations: [
          {
            Instances: [
              {
                InstanceId: 'i-1',
                State: { Name: 'running' },
                Tags: [
                  { Key: 'Name', Value: 'web-1' },
                  { Key: 'aws:cdk:path', Value: 'MyStack/web' },
                ],
              },
            ],
          },
        ],
      });

      const result = bagOf(await provider.readCurrentState('i-1', 'Logical', 'AWS::EC2::Instance'));
      expect(result?.['Tags']).toEqual([{ Key: 'Name', Value: 'web-1' }]);
    });

    it('surfaces DisableApiTermination via DescribeInstanceAttribute', async () => {
      // First call: DescribeInstances. Second: DescribeInstanceAttribute
      // (DisableApiTermination=true).
      mockSend
        .mockResolvedValueOnce({
          Reservations: [
            {
              Instances: [
                {
                  InstanceId: 'i-1',
                  State: { Name: 'running' },
                },
              ],
            },
          ],
        })
        .mockResolvedValueOnce({ DisableApiTermination: { Value: true } });

      const result = bagOf(await provider.readCurrentState('i-1', 'Logical', 'AWS::EC2::Instance'));
      expect(result?.['DisableApiTermination']).toBe(true);
    });

    it('rejects when DescribeInstanceAttribute fails with anything but the instance not-found (#6759)', async () => {
      mockSend
        .mockResolvedValueOnce({
          Reservations: [
            {
              Instances: [
                {
                  InstanceId: 'i-1',
                  State: { Name: 'running' },
                },
              ],
            },
          ],
        })
        .mockRejectedValueOnce(new Error('UnauthorizedOperation: ec2:DescribeInstanceAttribute'));

      await expect(
        provider.readCurrentState('i-1', 'Logical', 'AWS::EC2::Instance')
      ).rejects.toThrow('UnauthorizedOperation');
    });

    it('surfaces EbsOptimized when DescribeInstances reports it (#609)', async () => {
      mockSend.mockResolvedValueOnce({
        Reservations: [
          {
            Instances: [{ InstanceId: 'i-1', State: { Name: 'running' }, EbsOptimized: true }],
          },
        ],
      });

      const result = bagOf(await provider.readCurrentState('i-1', 'Logical', 'AWS::EC2::Instance'));
      expect(result?.['EbsOptimized']).toBe(true);
    });

    it('reverse-maps MetadataOptions to the CFn input shape, excluding AWS-managed State (#609)', async () => {
      mockSend.mockResolvedValueOnce({
        Reservations: [
          {
            Instances: [
              {
                InstanceId: 'i-1',
                State: { Name: 'running' },
                MetadataOptions: {
                  State: 'applied', // AWS-managed lifecycle — must NOT surface
                  HttpTokens: 'required',
                  HttpEndpoint: 'enabled',
                  HttpPutResponseHopLimit: 2,
                  HttpProtocolIpv6: 'disabled',
                  InstanceMetadataTags: 'enabled',
                },
              },
            ],
          },
        ],
      });

      const result = bagOf(await provider.readCurrentState('i-1', 'Logical', 'AWS::EC2::Instance'));
      expect(result?.['MetadataOptions']).toEqual({
        HttpTokens: 'required',
        HttpEndpoint: 'enabled',
        HttpPutResponseHopLimit: 2,
        HttpProtocolIpv6: 'disabled',
        InstanceMetadataTags: 'enabled',
      });
    });

    it('surfaces CreditSpecification as { CPUCredits } via DescribeInstanceCreditSpecifications (#609)', async () => {
      // 1: DescribeInstances. 2: DescribeInstanceAttribute (disableApiTermination,
      // no value -> omitted). 3: DescribeInstanceCreditSpecifications.
      mockSend
        .mockResolvedValueOnce({
          Reservations: [{ Instances: [{ InstanceId: 'i-1', State: { Name: 'running' } }] }],
        })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({
          InstanceCreditSpecifications: [{ InstanceId: 'i-1', CpuCredits: 'unlimited' }],
        });

      const result = bagOf(await provider.readCurrentState('i-1', 'Logical', 'AWS::EC2::Instance'));
      expect(result?.['CreditSpecification']).toEqual({ CPUCredits: 'unlimited' });
    });

    it('omits CreditSpecification when EC2 answers UnsupportedOperation (#609, #6759)', async () => {
      mockSend
        .mockResolvedValueOnce({
          Reservations: [{ Instances: [{ InstanceId: 'i-1', State: { Name: 'running' } }] }],
        })
        .mockResolvedValueOnce({})
        .mockRejectedValueOnce(
          Object.assign(new Error('not available for this instance'), {
            name: 'UnsupportedOperation',
          })
        );

      const result = bagOf(await provider.readCurrentState('i-1', 'Logical', 'AWS::EC2::Instance'));
      expect(result?.['CreditSpecification']).toBeUndefined();
    });
  });

  describe('AWS::EC2::NetworkAcl', () => {
    it('returns VpcId', async () => {
      mockSend.mockResolvedValueOnce({
        NetworkAcls: [{ NetworkAclId: 'acl-1', VpcId: 'vpc-1' }],
      });

      const result = bagOf(await provider.readCurrentState(
        'acl-1',
        'Logical',
        'AWS::EC2::NetworkAcl'
      ));

      expect(mockSend.mock.calls[0]?.[0]).toBeInstanceOf(DescribeNetworkAclsCommand);
      expect(result).toEqual({ VpcId: 'vpc-1' });
    });
  });

  describe('AWS::EC2::VPCGatewayAttachment', () => {
    it('returns InternetGatewayId + VpcId when IGW is attached to the recorded VPC', async () => {
      mockSend.mockResolvedValueOnce({
        InternetGateways: [
          {
            InternetGatewayId: 'igw-1',
            Attachments: [{ VpcId: 'vpc-1', State: 'available' }],
          },
        ],
      });

      const result = bagOf(await provider.readCurrentState(
        'igw-1|vpc-1',
        'Logical',
        'AWS::EC2::VPCGatewayAttachment'
      ));

      expect(mockSend.mock.calls[0]?.[0]).toBeInstanceOf(DescribeInternetGatewaysCommand);
      expect(result).toEqual({ InternetGatewayId: 'igw-1', VpcId: 'vpc-1' });
    });

    it('returns RESOURCE_NOT_FOUND when IGW is no longer attached to the recorded VPC', async () => {
      mockSend.mockResolvedValueOnce({
        InternetGateways: [
          {
            InternetGatewayId: 'igw-1',
            Attachments: [{ VpcId: 'vpc-other' }],
          },
        ],
      });

      const result = await provider.readCurrentState(
        'igw-1|vpc-1',
        'Logical',
        'AWS::EC2::VPCGatewayAttachment'
      );
      expect(result).toBe(RESOURCE_NOT_FOUND);
    });
  });

  describe('AWS::EC2::Route', () => {
    it('returns target field AWS reports for the route (NatGatewayId)', async () => {
      mockSend.mockResolvedValueOnce({
        RouteTables: [
          {
            RouteTableId: 'rtb-1',
            Routes: [
              {
                DestinationCidrBlock: '10.0.0.0/16',
                GatewayId: 'local',
                State: 'active',
              },
              {
                DestinationCidrBlock: '0.0.0.0/0',
                NatGatewayId: 'nat-abc',
                State: 'active',
              },
            ],
          },
        ],
      });

      const result = bagOf(await provider.readCurrentState(
        'rtb-1|0.0.0.0/0',
        'Logical',
        'AWS::EC2::Route'
      ));
      expect(result).toEqual({
        RouteTableId: 'rtb-1',
        DestinationCidrBlock: '0.0.0.0/0',
        NatGatewayId: 'nat-abc',
      });
    });

    it('matches IPv6 cidr in physicalId against DestinationIpv6CidrBlock', async () => {
      mockSend.mockResolvedValueOnce({
        RouteTables: [
          {
            RouteTableId: 'rtb-1',
            Routes: [
              {
                DestinationIpv6CidrBlock: '::/0',
                EgressOnlyInternetGatewayId: 'eigw-1',
              },
            ],
          },
        ],
      });

      const result = bagOf(await provider.readCurrentState(
        'rtb-1|::/0',
        'Logical',
        'AWS::EC2::Route'
      ));
      expect(result).toEqual({
        RouteTableId: 'rtb-1',
        DestinationIpv6CidrBlock: '::/0',
        EgressOnlyInternetGatewayId: 'eigw-1',
      });
    });

    it('returns RESOURCE_NOT_FOUND when route has been removed', async () => {
      mockSend.mockResolvedValueOnce({
        RouteTables: [{ RouteTableId: 'rtb-1', Routes: [] }],
      });
      const result = await provider.readCurrentState(
        'rtb-1|10.0.0.0/0',
        'Logical',
        'AWS::EC2::Route'
      );
      expect(result).toBe(RESOURCE_NOT_FOUND);
    });

    // go-to-k/cdkd#6854: a propagated or local route at the destination is
    // not this route.
    it.each([
      ['a VGW-propagated route', 'EnableVgwRoutePropagation', { GatewayId: 'vgw-1' }],
      ["the table's local route", 'CreateRouteTable', { GatewayId: 'local' }],
    ])('reads %s at the destination as the route gone', async (_label, origin, target) => {
      mockSend.mockResolvedValueOnce({
        RouteTables: [
          {
            RouteTableId: 'rtb-1',
            Routes: [{ DestinationCidrBlock: '10.1.0.0/16', Origin: origin, State: 'active', ...target }],
          },
        ],
      });
      expect(
        await provider.readCurrentState('rtb-1|10.1.0.0/16', 'Logical', 'AWS::EC2::Route')
      ).toBe(RESOURCE_NOT_FOUND);
    });

    it('reads the CreateRoute route when a propagated one shares its destination', async () => {
      mockSend.mockResolvedValueOnce({
        RouteTables: [
          {
            RouteTableId: 'rtb-1',
            Routes: [
              { DestinationCidrBlock: '10.1.0.0/16', GatewayId: 'vgw-2', Origin: 'EnableVgwRoutePropagation' },
              { DestinationCidrBlock: '10.1.0.0/16', GatewayId: 'vgw-1', Origin: 'CreateRoute' },
            ],
          },
        ],
      });
      expect(
        bagOf(await provider.readCurrentState('rtb-1|10.1.0.0/16', 'Logical', 'AWS::EC2::Route'))
      ).toEqual({ RouteTableId: 'rtb-1', DestinationCidrBlock: '10.1.0.0/16', GatewayId: 'vgw-1' });
    });
  });

  describe('AWS::EC2::SubnetRouteTableAssociation', () => {
    it('returns SubnetId + RouteTableId when AWS still has the association', async () => {
      mockSend.mockResolvedValueOnce({
        RouteTables: [
          {
            RouteTableId: 'rtb-1',
            Associations: [
              {
                RouteTableAssociationId: 'rtbassoc-1',
                SubnetId: 'subnet-1',
                RouteTableId: 'rtb-1',
                AssociationState: { State: 'associated' },
              },
            ],
          },
        ],
      });

      const result = bagOf(await provider.readCurrentState(
        'rtbassoc-1',
        'Logical',
        'AWS::EC2::SubnetRouteTableAssociation'
      ));
      expect(result).toEqual({ SubnetId: 'subnet-1', RouteTableId: 'rtb-1' });
    });

    it('returns RESOURCE_NOT_FOUND when no route table has the association', async () => {
      mockSend.mockResolvedValueOnce({ RouteTables: [] });
      const result = await provider.readCurrentState(
        'rtbassoc-missing',
        'Logical',
        'AWS::EC2::SubnetRouteTableAssociation'
      );
      expect(result).toBe(RESOURCE_NOT_FOUND);
    });
  });

  describe('AWS::EC2::SecurityGroupIngress (standalone)', () => {
    // go-to-k/cdkd#6854: EC2 stores 192.168.5.5/16 as 192.168.0.0/16, so the
    // record's host-bit spelling pairs with that rule and reads back as written;
    // a rule on another network does not.
    it('pairs a host-bit CIDR record with the network AWS stores, in the record spelling', async () => {
      const sg = {
        SecurityGroups: [
          {
            GroupId: 'sg-1',
            IpPermissions: [
              {
                IpProtocol: 'tcp',
                FromPort: 80,
                ToPort: 80,
                IpRanges: [{ CidrIp: '10.0.0.0/8' }, { CidrIp: '192.168.0.0/16' }],
              },
            ],
          },
        ],
      };
      const state = { GroupId: 'sg-1', IpProtocol: 'tcp', FromPort: 80, ToPort: 80, CidrIp: '192.168.5.5/16' };
      mockSend.mockResolvedValueOnce(sg);
      expect(
        bagOf(await provider.readCurrentState('sg-1|tcp|80|80', 'Logical', 'AWS::EC2::SecurityGroupIngress', state))
      ).toEqual(state);
      mockSend.mockResolvedValueOnce(sg);
      expect(
        await provider.readCurrentState('sg-1|tcp|80|80', 'Logical', 'AWS::EC2::SecurityGroupIngress', {
          ...state,
          CidrIp: '192.169.0.0/16',
        })
      ).toBeUndefined();
    });

    it('finds the matching rule by full state signature when multiple AWS rules share the (group, protocol, ports) tuple', async () => {
      mockSend.mockResolvedValueOnce({
        SecurityGroups: [
          {
            GroupId: 'sg-1',
            IpPermissions: [
              {
                IpProtocol: 'tcp',
                FromPort: 80,
                ToPort: 80,
                IpRanges: [
                  { CidrIp: '10.0.0.0/8' },
                  { CidrIp: '192.168.0.0/16' },
                ],
              },
            ],
          },
        ],
      });

      // State has the second rule (192.168.x).
      const result = bagOf(await provider.readCurrentState(
        'sg-1|tcp|80|80',
        'Logical',
        'AWS::EC2::SecurityGroupIngress',
        {
          GroupId: 'sg-1',
          IpProtocol: 'tcp',
          FromPort: 80,
          ToPort: 80,
          CidrIp: '192.168.0.0/16',
        }
      ));
      expect(result).toEqual({
        GroupId: 'sg-1',
        IpProtocol: 'tcp',
        FromPort: 80,
        ToPort: 80,
        CidrIp: '192.168.0.0/16',
      });
    });

    // Issue #1643. The physicalId's protocol segment is what cdkd SENT, so a
    // template `IpProtocol: 6` yields `sg-1|6|9443|9443` while AWS reports the
    // rule as `tcp`. Before the fix BOTH the tuple pre-filter and the
    // full-signature `sgRuleKey` compare missed, this method returned
    // `undefined`, and `cdkd drift` reported the rule as "drift unknown"
    // forever — measured live against real AWS on 2026-08-12.
    it('matches a numeric-protocol physicalId against the NAME AWS substitutes (#1643)', async () => {
      mockSend.mockResolvedValueOnce({
        SecurityGroups: [
          {
            GroupId: 'sg-1',
            IpPermissions: [
              {
                IpProtocol: 'tcp',
                FromPort: 9443,
                ToPort: 9443,
                IpRanges: [{ CidrIp: '10.0.9.0/24', Description: 'numeric-protocol-6' }],
              },
            ],
          },
        ],
      });

      const result = bagOf(await provider.readCurrentState(
        'sg-1|6|9443|9443',
        'Logical',
        'AWS::EC2::SecurityGroupIngress',
        {
          GroupId: 'sg-1',
          IpProtocol: '6',
          FromPort: 9443,
          ToPort: 9443,
          CidrIp: '10.0.9.0/24',
          Description: 'numeric-protocol-6',
        }
      ));
      // AWS's spelling is returned verbatim; collapsing it against the
      // recorded '6' is the drift comparator's job (drift-protocol-normalize).
      expect(result).toEqual({
        GroupId: 'sg-1',
        IpProtocol: 'tcp',
        FromPort: 9443,
        ToPort: 9443,
        CidrIp: '10.0.9.0/24',
        Description: 'numeric-protocol-6',
      });
    });

    it('applies the `?? -1` fallback when AWS reports a rule with no IpProtocol (#1643)', async () => {
      // Routing the AWS side through `sgProtocolKey` rather than reading it raw
      // is what keeps the absent-member fallback. It is NOT claimed to fence
      // AWS-side FOLDING: AWS only ever reports a lower-case name or a numeric
      // string, so no reachable AWS value needs canonicalizing that the
      // physicalId segment does not already match — a one-sided mutant is
      // near-equivalent here, and pretending otherwise would be a test that
      // asserts a shape the service never produces.
      mockSend.mockResolvedValueOnce({
        SecurityGroups: [
          {
            GroupId: 'sg-1',
            // No IpProtocol member at all -> the all-protocols rule.
            IpPermissions: [{ IpRanges: [{ CidrIp: '10.0.0.0/8' }] }],
          },
        ],
      });

      const result = bagOf(await provider.readCurrentState(
        'sg-1|-1|-1|-1',
        'Logical',
        'AWS::EC2::SecurityGroupIngress',
        { GroupId: 'sg-1', IpProtocol: '-1', CidrIp: '10.0.0.0/8' }
      ));
      expect(result).toEqual({ GroupId: 'sg-1', CidrIp: '10.0.0.0/8' });
    });

    it('still returns RESOURCE_NOT_FOUND when a numeric protocol genuinely has no matching rule (#1643)', async () => {
      // The canonicalization must not turn the lookup into a wildcard: udp (17)
      // must not match the tcp rule.
      mockSend.mockResolvedValueOnce({
        SecurityGroups: [
          {
            GroupId: 'sg-1',
            IpPermissions: [
              {
                IpProtocol: 'tcp',
                FromPort: 9443,
                ToPort: 9443,
                IpRanges: [{ CidrIp: '10.0.9.0/24' }],
              },
            ],
          },
        ],
      });

      const result = await provider.readCurrentState(
        'sg-1|17|9443|9443',
        'Logical',
        'AWS::EC2::SecurityGroupIngress',
        { GroupId: 'sg-1', IpProtocol: '17', FromPort: 9443, ToPort: 9443, CidrIp: '10.0.9.0/24' }
      );
      expect(result).toBe(RESOURCE_NOT_FOUND);
    });

    it('returns the first candidate when state passes no properties (best-effort, unique tuple)', async () => {
      mockSend.mockResolvedValueOnce({
        SecurityGroups: [
          {
            GroupId: 'sg-1',
            IpPermissions: [
              {
                IpProtocol: 'tcp',
                FromPort: 22,
                ToPort: 22,
                IpRanges: [{ CidrIp: '0.0.0.0/0' }],
              },
            ],
          },
        ],
      });

      const result = bagOf(await provider.readCurrentState(
        'sg-1|tcp|22|22',
        'Logical',
        'AWS::EC2::SecurityGroupIngress'
      ));
      expect(result).toEqual({
        GroupId: 'sg-1',
        IpProtocol: 'tcp',
        FromPort: 22,
        ToPort: 22,
        CidrIp: '0.0.0.0/0',
      });
    });

    it('keeps undefined when the state signature matches no AWS rule sharing the tuple (cannot tell it is gone)', async () => {
      mockSend.mockResolvedValueOnce({
        SecurityGroups: [
          {
            GroupId: 'sg-1',
            IpPermissions: [
              // tuple matches but cidr is different — comparator should
              // fail to match and return undefined (gone) rather than
              // return a different rule that happens to share the tuple.
              {
                IpProtocol: 'tcp',
                FromPort: 80,
                ToPort: 80,
                IpRanges: [{ CidrIp: '10.0.0.0/8' }],
              },
            ],
          },
        ],
      });

      const result = await provider.readCurrentState(
        'sg-1|tcp|80|80',
        'Logical',
        'AWS::EC2::SecurityGroupIngress',
        {
          GroupId: 'sg-1',
          IpProtocol: 'tcp',
          FromPort: 80,
          ToPort: 80,
          CidrIp: '192.168.0.0/16',
        }
      );
      expect(result).toBeUndefined();
    });

    it.each([
      ['an ICMP echo rule (8 / -1)', 'sg-1|icmp|8|-1', 8, -1],
      ['an all-ICMP rule (-1 / -1)', 'sg-1|icmp|-1|-1', -1, -1],
    ])('does not report %s as gone: AWS reports -1 explicitly', async (_label, id, from, to) => {
      mockSend.mockResolvedValueOnce({
        SecurityGroups: [
          {
            GroupId: 'sg-1',
            IpPermissions: [
              { IpProtocol: 'icmp', FromPort: from, ToPort: to, IpRanges: [{ CidrIp: '10.0.0.0/8' }] },
            ],
          },
        ],
      });

      const result = await provider.readCurrentState(id, 'Logical', 'AWS::EC2::SecurityGroupIngress', {
        GroupId: 'sg-1',
        IpProtocol: 'icmp',
        FromPort: from,
        ToPort: to,
        CidrIp: '10.0.0.0/8',
      });
      expect(result).not.toBe(RESOURCE_NOT_FOUND);
      expect(result).toBeDefined();
    });

    it('does not report a live same-account SG-to-SG rule as gone (template omits the peer owner)', async () => {
      mockSend.mockResolvedValueOnce({
        SecurityGroups: [
          {
            GroupId: 'sg-db',
            IpPermissions: [
              {
                IpProtocol: 'tcp',
                FromPort: 5432,
                ToPort: 5432,
                UserIdGroupPairs: [
                  { GroupId: 'sg-app', UserId: '111122223333', Description: 'from sg-app:5432' },
                ],
              },
            ],
          },
        ],
      });

      const result = await provider.readCurrentState(
        'sg-db|tcp|5432|5432',
        'Logical',
        'AWS::EC2::SecurityGroupIngress',
        {
          GroupId: 'sg-db',
          IpProtocol: 'tcp',
          FromPort: 5432,
          ToPort: 5432,
          SourceSecurityGroupId: 'sg-app',
          Description: 'from sg-app:5432',
        }
      );
      expect(result).not.toBe(RESOURCE_NOT_FOUND);
    });

    describe('the identity fallback (go-to-k/cdkd#4447)', () => {
      // go-to-k/cdkd#6641 reads a record holding its id by that id first
      // (`tests/unit/provisioning/ec2-sg-rule-by-id-6641.test.ts`); this
      // fallback answers when the group's rule listing cannot be read whole
      // (more pages than cdkd reads), the by-id call still answering.
      beforeEach(() => {
        vi.spyOn(provider, 'listGroupRules').mockResolvedValue(undefined);
      });
      const ID = 'sgr-0a1b2c3d4e5f60718';
      const TYPE = 'AWS::EC2::SecurityGroupIngress';
      const PHYS = 'sg-1|tcp|443|443';
      const declared = {
        GroupId: 'sg-1',
        IpProtocol: 'tcp',
        FromPort: 443,
        ToPort: 443,
        CidrIp: '10.0.0.0/16',
        Description: 'from the VPC',
      };
      const own = { attributes: { Id: ID } };
      const liveGroup = (ranges: Array<Record<string, unknown>>): Record<string, unknown> => ({
        SecurityGroups: [
          {
            GroupId: 'sg-1',
            IpPermissions: [{ IpProtocol: 'tcp', FromPort: 443, ToPort: 443, IpRanges: ranges }],
          },
        ],
      });
      const byId = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
        SecurityGroupRules: [
          {
            SecurityGroupRuleId: ID,
            GroupId: 'sg-1',
            IsEgress: false,
            IpProtocol: 'tcp',
            FromPort: 443,
            ToPort: 443,
            CidrIpv4: '10.0.0.0/16',
            Description: 'edited in the console',
            ...overrides,
          },
        ],
      });
      const edited = liveGroup([
        { CidrIp: '10.0.0.0/16', Description: 'edited in the console' },
        { CidrIp: '192.168.0.0/16', Description: 'from the VPC' },
      ]);
      const awsError = (name: string, message: string): Error => {
        const err = new Error(message);
        err.name = name;
        return err;
      };

      it('returns the live rule when the recorded Id proves it ours, so a Description edit is drift', async () => {
        mockSend.mockResolvedValueOnce(edited).mockResolvedValueOnce(byId());

        const result = await provider.readCurrentState(PHYS, 'Logical', TYPE, declared, own);

        expect(result).toEqual({
          GroupId: 'sg-1',
          IpProtocol: 'tcp',
          FromPort: 443,
          ToPort: 443,
          CidrIp: '10.0.0.0/16',
          Description: 'edited in the console',
        });
        const call = mockSend.mock.calls[1]?.[0];
        expect(call).toBeInstanceOf(DescribeSecurityGroupRulesCommand);
        expect((call as DescribeSecurityGroupRulesCommand).input).toEqual({
          SecurityGroupRuleIds: [ID],
        });
      });

      // go-to-k/cdkd#6854: EC2 stores 10.0.5.5/16 as 10.0.0.0/16, so a host-bit
      // record pairs by identity and reads back in its own spelling.
      it('returns a host-bit record in its own CIDR spelling, the Description edit still drift', async () => {
        mockSend.mockResolvedValueOnce(edited).mockResolvedValueOnce(byId());

        const result = await provider.readCurrentState(
          PHYS,
          'Logical',
          TYPE,
          { ...declared, CidrIp: '10.0.5.5/16' },
          own
        );

        expect(result).toEqual({
          GroupId: 'sg-1',
          IpProtocol: 'tcp',
          FromPort: 443,
          ToPort: 443,
          CidrIp: '10.0.5.5/16',
          Description: 'edited in the console',
        });
      });

      it('returns the live rule without a Description when it was removed', async () => {
        mockSend
          .mockResolvedValueOnce(liveGroup([{ CidrIp: '10.0.0.0/16' }]))
          .mockResolvedValueOnce(byId({ Description: undefined }));

        const result = bagOf(await provider.readCurrentState(PHYS, 'Logical', TYPE, declared, own));

        expect(result).toEqual({
          GroupId: 'sg-1',
          IpProtocol: 'tcp',
          FromPort: 443,
          ToPort: 443,
          CidrIp: '10.0.0.0/16',
        });
      });

      it('lets an exact match win first, with no by-id call (a stale Id, description unchanged)', async () => {
        mockSend.mockResolvedValueOnce(liveGroup([{ CidrIp: '10.0.0.0/16', Description: 'from the VPC' }]));

        const result = bagOf(
          await provider.readCurrentState(PHYS, 'Logical', TYPE, declared, {
            attributes: { Id: 'sgr-0ffffffffffffffff' },
          })
        );

        expect(result).toMatchObject({ CidrIp: '10.0.0.0/16', Description: 'from the VPC' });
        expect(mockSend).toHaveBeenCalledTimes(1);
      });

      it.each([
        ['InvalidSecurityGroupRuleId.NotFound', `The security group rule ID '${ID}' does not exist`],
        ['InvalidSecurityGroupRuleId.Malformed', `Invalid id: "${ID}"`],
      ])('keeps undefined, never gone, when the by-id read fails with %s (a stranger’s rule)', async (name, message) => {
        mockSend.mockResolvedValueOnce(edited).mockRejectedValueOnce(awsError(name, message));

        const result = await provider.readCurrentState(PHYS, 'Logical', TYPE, declared, own);

        expect(result).toBeUndefined();
      });

      // go-to-k/cdkd#6759: a failure that says nothing about the recorded id
      // rejects (still never gone), so `cdkd drift` reports it read-failed.
      it('rejects, never gone, when the by-id read fails with UnauthorizedOperation', async () => {
        mockSend
          .mockResolvedValueOnce(edited)
          .mockRejectedValueOnce(
            awsError('UnauthorizedOperation', 'You are not authorized to perform this operation.')
          );

        await expect(
          provider.readCurrentState(PHYS, 'Logical', TYPE, declared, own)
        ).rejects.toMatchObject({ name: 'UnauthorizedOperation' });
      });

      it('keeps undefined with no recorded Id (a legacy record), and makes no by-id call', async () => {
        mockSend.mockResolvedValueOnce(edited);

        const result = bagOf(await provider.readCurrentState(PHYS, 'Logical', TYPE, declared));

        expect(result).toBeUndefined();
        expect(mockSend).toHaveBeenCalledTimes(1);
      });

      it('keeps undefined on the deploy capture (afterOwnWrite), with no by-id call', async () => {
        mockSend.mockResolvedValueOnce(edited);

        const result = bagOf(
          await provider.readCurrentState(PHYS, 'Logical', TYPE, declared, {
            ...own,
            afterOwnWrite: true,
          })
        );

        expect(result).toBeUndefined();
        expect(mockSend).toHaveBeenCalledTimes(1);
      });

      it.each([
        ['another description', { Description: 'something else' }],
        ['an egress rule', { IsEgress: true }],
        ['another group', { GroupId: 'sg-2' }],
        ['another source', { CidrIpv4: '172.16.0.0/12' }],
      ])('keeps undefined when the recorded rule carries %s', async (_label, overrides) => {
        mockSend.mockResolvedValueOnce(edited).mockResolvedValueOnce(byId(overrides));

        const result = bagOf(await provider.readCurrentState(PHYS, 'Logical', TYPE, declared, own));

        expect(result).toBeUndefined();
      });

      it('keeps undefined when no live rule shares the identity', async () => {
        mockSend.mockResolvedValueOnce(liveGroup([{ CidrIp: '192.168.0.0/16', Description: 'x' }]));

        const result = bagOf(await provider.readCurrentState(PHYS, 'Logical', TYPE, declared, own));

        expect(result).toBeUndefined();
        expect(mockSend).toHaveBeenCalledTimes(1);
      });

      it('keeps undefined when more than one live rule shares the identity', async () => {
        mockSend.mockResolvedValueOnce({
          SecurityGroups: [
            {
              GroupId: 'sg-1',
              IpPermissions: [
                {
                  IpProtocol: 'tcp',
                  FromPort: 443,
                  ToPort: 443,
                  UserIdGroupPairs: [
                    { GroupId: 'sg-peer', UserId: '111122223333', Description: 'a' },
                    { GroupId: 'sg-peer', UserId: '444455556666', Description: 'b' },
                  ],
                },
              ],
            },
          ],
        });

        const result = bagOf(
          await provider.readCurrentState(
            PHYS,
            'Logical',
            TYPE,
            { ...declared, CidrIp: undefined, SourceSecurityGroupId: 'sg-peer', Description: 'c' },
            own
          )
        );

        expect(result).toBeUndefined();
        expect(mockSend).toHaveBeenCalledTimes(1);
      });

      // go-to-k/cdkd#7198: the twin's create met this rule and recorded its id
      // (Aurora's `addIngressRule(sg, 3306)` beside a DatabaseProxy's
      // `Endpoint.Port` rule). AWS keeps the first writer's description, the
      // twin's here, so this record reads in sync in its own.
      it('reads a rule a sibling shares under the same recorded id clean, in its own description (#7198)', async () => {
        mockSend.mockResolvedValueOnce(edited).mockResolvedValueOnce(byId());

        const result = bagOf(
          await provider.readCurrentState(PHYS, 'Logical', TYPE, declared, {
            ...own,
            siblings: {
              Twin: {
                resourceType: TYPE,
                physicalId: PHYS,
                properties: { ...declared, Description: 'edited in the console' },
                attributes: { Id: ID },
              },
            },
          })
        );

        expect(result).toEqual(declared);
      });

      it('keeps undefined when a sibling declares the same rule under ANOTHER recorded id (#4492)', async () => {
        // Isolates the identity-holder arm: the twin's id differs, so the
        // same-id arm cannot be what refuses it.
        mockSend.mockResolvedValueOnce(edited).mockResolvedValueOnce(byId());

        const result = bagOf(
          await provider.readCurrentState(PHYS, 'Logical', TYPE, declared, {
            ...own,
            siblings: {
              Twin: {
                resourceType: TYPE,
                physicalId: PHYS,
                properties: { ...declared, Description: 'edited in the console' },
                attributes: { Id: 'sgr-0ffffffffffffffff' },
              },
            },
          })
        );

        expect(result).toBeUndefined();
        expect(mockSend).toHaveBeenCalledTimes(1);
      });

      it('reads a rule a sibling records under the same id in another spelling (#7198)', async () => {
        mockSend.mockResolvedValueOnce(edited).mockResolvedValueOnce(byId());

        const result = bagOf(
          await provider.readCurrentState(PHYS, 'Logical', TYPE, declared, {
            ...own,
            siblings: {
              Twin: {
                resourceType: TYPE,
                physicalId: PHYS,
                // The same rule, its CIDR spelled with host bits: no identity pairing.
                properties: { ...declared, CidrIp: '10.0.0.1/16' },
                attributes: { Id: ID },
              },
            },
          })
        );

        // Neither record declares AWS's description: an out-of-band edit.
        expect(result).toEqual({ ...declared, Description: 'edited in the console' });
      });

      it('keeps undefined when the group’s own SecurityGroup record declares the rule inline (#4492)', async () => {
        // The by-id answer would PROVE ownership: only the holder check refuses.
        mockSend.mockResolvedValueOnce(edited).mockResolvedValueOnce(byId());

        const result = bagOf(
          await provider.readCurrentState(PHYS, 'Logical', TYPE, declared, {
            ...own,
            siblings: {
              Group: {
                resourceType: 'AWS::EC2::SecurityGroup',
                physicalId: 'sg-1',
                properties: {
                  GroupDescription: 'g',
                  SecurityGroupIngress: [
                    { IpProtocol: 'tcp', FromPort: 443, ToPort: 443, CidrIp: '10.0.0.0/16' },
                  ],
                },
              },
            },
          })
        );

        expect(result).toBeUndefined();
        expect(mockSend).toHaveBeenCalledTimes(1);
      });

      it('still answers when an unrelated sibling rule is declared', async () => {
        mockSend.mockResolvedValueOnce(edited).mockResolvedValueOnce(byId());

        const result = bagOf(
          await provider.readCurrentState(PHYS, 'Logical', TYPE, declared, {
            ...own,
            siblings: {
              Other: {
                resourceType: TYPE,
                physicalId: 'sg-1|tcp|443|443',
                properties: { ...declared, CidrIp: '192.168.0.0/16' },
                attributes: { Id: 'sgr-0ffffffffffffffff' },
              },
            },
          })
        );

        expect(result).toMatchObject({ Description: 'edited in the console' });
      });

      // go-to-k/cdkd#7198: the rds-aurora shape. Two records share one
      // self-referencing rule under one id; each read used to answer nothing,
      // so `cdkd drift` exited 2 on a freshly deployed stack.
      describe('a rule two records share under one recorded id (#7198)', () => {
        const peerGroup = (
          protocol: string,
          ports: { FromPort?: number; ToPort?: number },
          description: string
        ): Record<string, unknown> => ({
          SecurityGroups: [
            {
              GroupId: 'sg-1',
              IpPermissions: [
                {
                  IpProtocol: protocol,
                  ...ports,
                  UserIdGroupPairs: [{ GroupId: 'sg-1', UserId: '111122223333', Description: description }],
                },
              ],
            },
          ],
        });
        const peerRuleById = (
          protocol: string,
          port: number,
          description: string
        ): Record<string, unknown> => ({
          SecurityGroupRules: [
            {
              SecurityGroupRuleId: ID,
              GroupId: 'sg-1',
              IsEgress: false,
              IpProtocol: protocol,
              FromPort: port,
              ToPort: port,
              ReferencedGroupInfo: { GroupId: 'sg-1', UserId: '111122223333' },
              Description: description,
            },
          ],
        });
        const mysql = {
          GroupId: 'sg-1',
          IpProtocol: 'tcp',
          FromPort: 3306,
          ToPort: 3306,
          SourceSecurityGroupId: 'sg-1',
          Description: 'Allow MySQL access from within security group',
        };
        // The proxy's rule: `Fn::GetAtt Cluster.Endpoint.Port` resolves to a string.
        const proxy = {
          ...mysql,
          FromPort: '3306',
          ToPort: '3306',
          Description: 'Allow connections to the database Cluster from the Proxy',
        };
        const sibling = (properties: Record<string, unknown>) => ({
          resourceType: TYPE,
          physicalId: 'sg-1|tcp|3306|3306',
          properties,
          attributes: { Id: ID },
        });
        const tcpGroup = (description: string) =>
          peerGroup('tcp', { FromPort: 3306, ToPort: 3306 }, description);

        it.each([
          ['the first writer', mysql, proxy],
          ['the record whose description AWS did not keep', proxy, mysql],
        ])('reads %s clean (tcp, a source group)', async (_label, self, twin) => {
          mockSend
            .mockResolvedValueOnce(tcpGroup(mysql.Description))
            .mockResolvedValueOnce(peerRuleById('tcp', 3306, mysql.Description));

          const result = await provider.readCurrentState('sg-1|tcp|3306|3306', 'Self', TYPE, self, {
            ...own,
            siblings: { Twin: sibling(twin) },
          });

          // go-to-k/cdkd#7620: no owner the record does not declare, as the
          // by-id read answers: a baseline holding it would read as drift.
          expect(result).toEqual(self);
        });

        it('reads an all-protocols (-1) shared rule clean', async () => {
          const all = {
            GroupId: 'sg-1',
            IpProtocol: '-1',
            SourceSecurityGroupId: 'sg-1',
            Description: 'self',
          };
          mockSend
            .mockResolvedValueOnce(peerGroup('-1', {}, 'other'))
            .mockResolvedValueOnce(peerRuleById('-1', -1, 'other'));

          const result = await provider.readCurrentState('sg-1|-1|-1|-1', 'Self', TYPE, all, {
            ...own,
            siblings: { Twin: sibling({ ...all, Description: 'other' }) },
          });

          expect(result).toEqual(all);
        });

        it('reports a description neither record declares as drift', async () => {
          mockSend
            .mockResolvedValueOnce(tcpGroup('edited in the console'))
            .mockResolvedValueOnce(peerRuleById('tcp', 3306, 'edited in the console'));

          const result = await provider.readCurrentState('sg-1|tcp|3306|3306', 'Self', TYPE, proxy, {
            ...own,
            siblings: { Twin: sibling(mysql) },
          });

          expect(result).toEqual({
            ...proxy,
            Description: 'edited in the console',
          });
        });

        it('reads the rule gone when the group no longer holds it', async () => {
          mockSend.mockResolvedValueOnce({ SecurityGroups: [{ GroupId: 'sg-1', IpPermissions: [] }] });

          const result = await provider.readCurrentState('sg-1|tcp|3306|3306', 'Self', TYPE, mysql, {
            ...own,
            siblings: { Twin: sibling(proxy) },
          });

          expect(result).toBe(RESOURCE_NOT_FOUND);
        });

        it('rejects when the read by the recorded id fails', async () => {
          mockSend
            .mockResolvedValueOnce(tcpGroup(mysql.Description))
            .mockRejectedValueOnce(
              awsError('UnauthorizedOperation', 'You are not authorized to perform this operation.')
            );

          await expect(
            provider.readCurrentState('sg-1|tcp|3306|3306', 'Self', TYPE, proxy, {
              ...own,
              siblings: { Twin: sibling(mysql) },
            })
          ).rejects.toMatchObject({ name: 'UnauthorizedOperation' });
        });

        it('keeps undefined when a sharing record holds a redacted description', async () => {
          mockSend.mockResolvedValueOnce(tcpGroup(mysql.Description));

          const result = await provider.readCurrentState('sg-1|tcp|3306|3306', 'Self', TYPE, proxy, {
            ...own,
            siblings: { Twin: sibling({ ...mysql, Description: '***' }) },
          });

          expect(result).toBeUndefined();
          expect(mockSend).toHaveBeenCalledTimes(1);
        });
      });

      it('matches a token-resolved string port numerically (FromPort: "443")', async () => {
        mockSend.mockResolvedValueOnce(edited).mockResolvedValueOnce(byId());

        const result = bagOf(
          await provider.readCurrentState(
            PHYS,
            'Logical',
            TYPE,
            { ...declared, FromPort: '443', ToPort: '443' },
            own
          )
        );

        // Ports come back in the TEMPLATE's spelling, so a type-strict compare
        // against the record's "443" sees no port drift.
        expect(result).toEqual({
          GroupId: 'sg-1',
          IpProtocol: 'tcp',
          FromPort: '443',
          ToPort: '443',
          CidrIp: '10.0.0.0/16',
          Description: 'edited in the console',
        });
      });

      it('matches a same-account SG-to-SG rule whose template omits the peer owner', async () => {
        mockSend
          .mockResolvedValueOnce({
            SecurityGroups: [
              {
                GroupId: 'sg-1',
                IpPermissions: [
                  {
                    IpProtocol: 'tcp',
                    FromPort: 443,
                    ToPort: 443,
                    UserIdGroupPairs: [
                      { GroupId: 'sg-peer', UserId: '111122223333', Description: 'from peer' },
                    ],
                  },
                ],
              },
            ],
          })
          .mockResolvedValueOnce(
            byId({
              CidrIpv4: undefined,
              ReferencedGroupInfo: { GroupId: 'sg-peer', UserId: '111122223333' },
              Description: 'from peer',
            })
          );

        const result = bagOf(
          await provider.readCurrentState(
            PHYS,
            'Logical',
            TYPE,
            {
              GroupId: 'sg-1',
              IpProtocol: 'tcp',
              FromPort: 443,
              ToPort: 443,
              SourceSecurityGroupId: 'sg-peer',
              Description: 'from peer',
            },
            own
          )
        );

        expect(result).toEqual({
          GroupId: 'sg-1',
          IpProtocol: 'tcp',
          FromPort: 443,
          ToPort: 443,
          SourceSecurityGroupId: 'sg-peer',
          Description: 'from peer',
        });
      });
    });
  });

  describe('AWS::EC2::NetworkAclEntry', () => {
    it('returns matching entry by RuleNumber + Egress with Protocol normalized to number', async () => {
      mockSend.mockResolvedValueOnce({
        NetworkAcls: [
          {
            NetworkAclId: 'acl-1',
            Entries: [
              {
                RuleNumber: 100,
                Protocol: '6', // tcp
                RuleAction: 'allow',
                Egress: false,
                CidrBlock: '0.0.0.0/0',
                PortRange: { From: 80, To: 80 },
              },
              // Different rule — should not match.
              {
                RuleNumber: 200,
                Protocol: '17',
                RuleAction: 'allow',
                Egress: false,
              },
            ],
          },
        ],
      });

      const result = bagOf(await provider.readCurrentState(
        'acl-1|100|false',
        'Logical',
        'AWS::EC2::NetworkAclEntry'
      ));
      expect(result).toEqual({
        NetworkAclId: 'acl-1',
        RuleNumber: 100,
        Egress: false,
        Protocol: 6,
        RuleAction: 'allow',
        CidrBlock: '0.0.0.0/0',
        PortRange: { From: 80, To: 80 },
      });
    });

    it('handles ICMP entries (emitted under both `Icmp` and `IcmpTypeCode` keys)', async () => {
      mockSend.mockResolvedValueOnce({
        NetworkAcls: [
          {
            NetworkAclId: 'acl-1',
            Entries: [
              {
                RuleNumber: 110,
                Protocol: '1', // icmp
                RuleAction: 'allow',
                Egress: true,
                CidrBlock: '0.0.0.0/0',
                IcmpTypeCode: { Type: 8, Code: -1 },
              },
            ],
          },
        ],
      });

      const result = bagOf(await provider.readCurrentState(
        'acl-1|110|true',
        'Logical',
        'AWS::EC2::NetworkAclEntry'
      ));
      // CFn-canonical name is `Icmp`; AWS API uses `IcmpTypeCode`. Both
      // emitted so drift works for state files written by either name.
      expect(result?.['Icmp']).toEqual({ Type: 8, Code: -1 });
      expect(result?.['IcmpTypeCode']).toEqual({ Type: 8, Code: -1 });
      expect(result?.['Protocol']).toBe(1);
    });

    it('returns RESOURCE_NOT_FOUND when entry has been removed', async () => {
      mockSend.mockResolvedValueOnce({
        NetworkAcls: [{ NetworkAclId: 'acl-1', Entries: [] }],
      });
      const result = await provider.readCurrentState(
        'acl-1|100|false',
        'Logical',
        'AWS::EC2::NetworkAclEntry'
      );
      expect(result).toBe(RESOURCE_NOT_FOUND);
    });
  });

  describe('AWS::EC2::SubnetNetworkAclAssociation', () => {
    it('returns NetworkAclId + SubnetId when AWS still has the association', async () => {
      mockSend.mockResolvedValueOnce({
        NetworkAcls: [
          {
            NetworkAclId: 'acl-2',
            Associations: [
              {
                NetworkAclAssociationId: 'aclassoc-1',
                NetworkAclId: 'acl-2',
                SubnetId: 'subnet-1',
              },
            ],
          },
        ],
      });

      const result = bagOf(await provider.readCurrentState(
        'aclassoc-1',
        'Logical',
        'AWS::EC2::SubnetNetworkAclAssociation'
      ));
      expect(result).toEqual({ NetworkAclId: 'acl-2', SubnetId: 'subnet-1' });
    });

    it('returns RESOURCE_NOT_FOUND when no NACL has the association id', async () => {
      mockSend.mockResolvedValueOnce({ NetworkAcls: [] });
      const result = await provider.readCurrentState(
        'aclassoc-missing',
        'Logical',
        'AWS::EC2::SubnetNetworkAclAssociation'
      );
      expect(result).toBe(RESOURCE_NOT_FOUND);
    });
  });

  describe('gone vs no read path (go-to-k/cdkd#4283)', () => {
    it.each([
      ['AWS::EC2::Subnet', 'subnet-x', { Subnets: [] }],
      ['AWS::EC2::RouteTable', 'rtb-x', { RouteTables: [] }],
      ['AWS::EC2::SecurityGroup', 'sg-x', { SecurityGroups: [] }],
      ['AWS::EC2::NetworkAcl', 'acl-x', { NetworkAcls: [] }],
      ['AWS::EC2::NatGateway', 'nat-x', { NatGateways: [{ NatGatewayId: 'nat-x', State: 'deleted' }] }],
      ['AWS::EC2::VPCGatewayAttachment', 'igw-x|vpc-x', { InternetGateways: [] }],
      ['AWS::EC2::Route', 'rtb-x|10.0.0.0/16', { RouteTables: [] }],
      ['AWS::EC2::SecurityGroupIngress', 'sg-x|tcp|80|80', { SecurityGroups: [] }],
      ['AWS::EC2::NetworkAclEntry', 'acl-x|100|false', { NetworkAcls: [] }],
      ['AWS::EC2::VPC', 'vpc-x', { Vpcs: [] }],
    ])('returns RESOURCE_NOT_FOUND for %s when the describe no longer carries it', async (type, id, resp) => {
      mockSend.mockResolvedValueOnce(resp);
      const result = await provider.readCurrentState(id, 'Logical', type);
      expect(result).toBe(RESOURCE_NOT_FOUND);
    });

    it('returns RESOURCE_NOT_FOUND for a shutting-down instance', async () => {
      mockSend.mockResolvedValueOnce({
        Reservations: [{ Instances: [{ InstanceId: 'i-1', State: { Name: 'shutting-down' } }] }],
      });
      const result = await provider.readCurrentState('i-1', 'Logical', 'AWS::EC2::Instance');
      expect(result).toBe(RESOURCE_NOT_FOUND);
    });

    it('returns RESOURCE_NOT_FOUND when the describe rejects with a *.NotFound error', async () => {
      const err = new Error('The subnet ID does not exist');
      err.name = 'InvalidSubnetID.NotFound';
      mockSend.mockRejectedValueOnce(err);
      const result = await provider.readCurrentState('subnet-x', 'Logical', 'AWS::EC2::Subnet');
      expect(result).toBe(RESOURCE_NOT_FOUND);
    });

    it('keeps undefined for InvalidParameterValue (not an EC2 *.NotFound code)', async () => {
      const err = new Error('InvalidParameterValue: bad filter');
      err.name = 'InvalidParameterValue';
      mockSend.mockRejectedValueOnce(err);
      const result = await provider.readCurrentState('subnet-x', 'Logical', 'AWS::EC2::Subnet');
      expect(result).toBeUndefined();
    });

    it('rethrows a non-not-found error instead of reporting the resource gone', async () => {
      const err = new Error('You are not authorized to perform this operation.');
      err.name = 'UnauthorizedOperation';
      mockSend.mockRejectedValueOnce(err);
      await expect(
        provider.readCurrentState('subnet-x', 'Logical', 'AWS::EC2::Subnet')
      ).rejects.toThrow('not authorized');
    });

    it.each([
      ['AWS::EC2::VPCGatewayAttachment', 'igw-only'],
      ['AWS::EC2::Route', 'rtb-only'],
      ['AWS::EC2::SecurityGroupIngress', 'sg-x|tcp'],
      ['AWS::EC2::NetworkAclEntry', 'acl-x|100'],
    ])('keeps undefined for an unparseable %s physicalId (no AWS answer)', async (type, id) => {
      const result = bagOf(await provider.readCurrentState(id, 'Logical', type));
      expect(result).toBeUndefined();
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('keeps undefined for an unsupported type', async () => {
      const result = bagOf(
        await provider.readCurrentState('x', 'Logical', 'AWS::EC2::LaunchTemplate')
      );
      expect(result).toBeUndefined();
      expect(mockSend).not.toHaveBeenCalled();
    });
  });

  describe('AWS::EC2::EIP (go-to-k/cdkd#4447)', () => {
    const ALLOC = 'eipalloc-0a1b2c3d4e5f60718';
    const IP = '203.0.113.25';
    const PHYSICAL = `${IP}|${ALLOC}`;

    it('reads the CFn-shaped properties by the allocation id the physicalId carries', async () => {
      mockSend.mockResolvedValueOnce({
        Addresses: [
          {
            AllocationId: ALLOC,
            PublicIp: IP,
            Domain: 'vpc',
            InstanceId: 'i-0123456789abcdef0',
            AssociationId: 'eipassoc-0123456789abcdef0',
            NetworkInterfaceId: 'eni-0123456789abcdef0',
            NetworkBorderGroup: 'us-east-1',
            PublicIpv4Pool: 'amazon',
            Tags: [
              { Key: 'Name', Value: 'Stack/Vpc/PublicSubnet1' },
              { Key: 'aws:cloudformation:stack-name', Value: 'Stack' },
            ],
          },
        ],
      });

      const result = bagOf(await provider.readCurrentState(PHYSICAL, 'Eip', 'AWS::EC2::EIP'));

      const cmd = mockSend.mock.calls[0]?.[0];
      expect(cmd).toBeInstanceOf(DescribeAddressesCommand);
      expect((cmd as DescribeAddressesCommand).input).toEqual({ AllocationIds: [ALLOC] });
      // No properties were passed, so the association is not this EIP's to report.
      expect(result).toEqual({
        Domain: 'vpc',
        NetworkBorderGroup: 'us-east-1',
        PublicIpv4Pool: 'amazon',
        Tags: [{ Key: 'Name', Value: 'Stack/Vpc/PublicSubnet1' }],
      });
    });

    it('omits InstanceId and Tags when the address is unassociated and untagged', async () => {
      mockSend.mockResolvedValueOnce({
        Addresses: [
          {
            AllocationId: ALLOC,
            PublicIp: IP,
            Domain: 'vpc',
            NetworkBorderGroup: 'us-east-1',
            PublicIpv4Pool: 'amazon',
            Tags: [],
          },
        ],
      });

      const result = bagOf(await provider.readCurrentState(PHYSICAL, 'Eip', 'AWS::EC2::EIP'));

      expect(result).toEqual({
        Domain: 'vpc',
        NetworkBorderGroup: 'us-east-1',
        PublicIpv4Pool: 'amazon',
      });
    });

    it('reads by public IP when the physicalId carries no allocation id', async () => {
      mockSend.mockResolvedValueOnce({
        Addresses: [{ AllocationId: ALLOC, PublicIp: IP, Domain: 'vpc' }],
      });

      const result = bagOf(await provider.readCurrentState(IP, 'Eip', 'AWS::EC2::EIP'));

      expect((mockSend.mock.calls[0]?.[0] as DescribeAddressesCommand).input).toEqual({
        PublicIps: [IP],
      });
      expect(result).toEqual({ Domain: 'vpc' });
    });

    it.each([
      ['InvalidAllocationID.NotFound', PHYSICAL, `The allocation IDs '${ALLOC}' do not exist`],
      ['InvalidAddress.NotFound', IP, `Address ${IP} not found.`],
    ])('returns RESOURCE_NOT_FOUND on EC2 %s', async (name, id, message) => {
      const err = new Error(message);
      err.name = name;
      mockSend.mockRejectedValueOnce(err);

      const result = await provider.readCurrentState(id, 'Eip', 'AWS::EC2::EIP');

      expect(result).toBe(RESOURCE_NOT_FOUND);
    });

    it('returns RESOURCE_NOT_FOUND when the response does not list the address', async () => {
      mockSend.mockResolvedValueOnce({
        Addresses: [{ AllocationId: 'eipalloc-0ffffffffffffffff', PublicIp: '198.51.100.7' }],
      });

      const result = await provider.readCurrentState(PHYSICAL, 'Eip', 'AWS::EC2::EIP');

      expect(result).toBe(RESOURCE_NOT_FOUND);
    });

    it('never reports a malformed address (InvalidParameterValue) as gone', async () => {
      const err = new Error("Invalid value 'not-an-ip' for PublicIp");
      err.name = 'InvalidParameterValue';
      mockSend.mockRejectedValueOnce(err);

      await expect(provider.readCurrentState('not-an-ip', 'Eip', 'AWS::EC2::EIP')).rejects.toBe(
        err
      );
    });

    it('rethrows an access-denied read instead of reporting the address gone', async () => {
      const err = new Error('You are not authorized to perform this operation.');
      err.name = 'UnauthorizedOperation';
      mockSend.mockRejectedValueOnce(err);

      await expect(provider.readCurrentState(PHYSICAL, 'Eip', 'AWS::EC2::EIP')).rejects.toThrow(
        'not authorized'
      );
    });

    it('keeps undefined, with no call, for an empty physicalId', async () => {
      const result = bagOf(await provider.readCurrentState('', 'Eip', 'AWS::EC2::EIP'));

      expect(result).toBeUndefined();
      expect(mockSend).not.toHaveBeenCalled();
    });

    describe('InstanceId only when the template declares it', () => {
      const associated = {
        Addresses: [
          { AllocationId: ALLOC, PublicIp: IP, Domain: 'vpc', InstanceId: 'i-0123456789abcdef0' },
        ],
      };

      it('omits an association the template does not declare from the capture', async () => {
        mockSend.mockResolvedValueOnce(associated);

        const result = bagOf(
          await provider.readCurrentState(
            PHYSICAL,
            'Eip',
            'AWS::EC2::EIP',
            { Domain: 'vpc' },
            { afterOwnWrite: true }
          )
        );

        expect(result).toEqual({ Domain: 'vpc' });
      });

      it('keeps a declared InstanceId in the capture', async () => {
        mockSend.mockResolvedValueOnce(associated);

        const result = bagOf(
          await provider.readCurrentState(
            PHYSICAL,
            'Eip',
            'AWS::EC2::EIP',
            { Domain: 'vpc', InstanceId: 'i-0123456789abcdef0' },
            { afterOwnWrite: true }
          )
        );

        expect(result).toEqual({ Domain: 'vpc', InstanceId: 'i-0123456789abcdef0' });
      });

      it('omits an undeclared association on every other read too (import, refresh, drift)', async () => {
        mockSend.mockResolvedValueOnce(associated);

        const result = bagOf(
          await provider.readCurrentState(PHYSICAL, 'Eip', 'AWS::EC2::EIP', { Domain: 'vpc' })
        );

        expect(result).toEqual({ Domain: 'vpc' });
      });

      it('reports a declared association on a non-capture read', async () => {
        mockSend.mockResolvedValueOnce(associated);

        const result = bagOf(
          await provider.readCurrentState(PHYSICAL, 'Eip', 'AWS::EC2::EIP', {
            Domain: 'vpc',
            InstanceId: 'i-0fedcba9876543210',
          })
        );

        expect(result).toEqual({ Domain: 'vpc', InstanceId: 'i-0123456789abcdef0' });
      });
    });

    describe('Tags right after cdkd’s own write (afterOwnWrite, #4112)', () => {
      const declaredTags = [{ Key: 'Name', Value: 'Stack/Vpc/PublicSubnet1' }];
      const untagged = { Addresses: [{ AllocationId: ALLOC, PublicIp: IP, Domain: 'vpc' }] };

      it('keeps the declared Tags when the capture read reports none', async () => {
        mockSend.mockResolvedValueOnce(untagged);

        const result = bagOf(
          await provider.readCurrentState(
            PHYSICAL,
            'Eip',
            'AWS::EC2::EIP',
            { Domain: 'vpc', Tags: declaredTags },
            { afterOwnWrite: true }
          )
        );

        expect(result).toEqual({ Domain: 'vpc', Tags: declaredTags });
      });

      it('believes the live answer on every other read (drift, import)', async () => {
        mockSend.mockResolvedValueOnce(untagged);

        const result = bagOf(
          await provider.readCurrentState(PHYSICAL, 'Eip', 'AWS::EC2::EIP', {
            Domain: 'vpc',
            Tags: declaredTags,
          })
        );

        expect(result).toEqual({ Domain: 'vpc' });
      });

      it('keeps the declared Tags when the capture read still shows OLD tags (in-place update)', async () => {
        mockSend.mockResolvedValueOnce({
          Addresses: [
            {
              AllocationId: ALLOC,
              PublicIp: IP,
              Domain: 'vpc',
              Tags: [{ Key: 'Name', Value: 'live' }],
            },
          ],
        });

        const result = bagOf(
          await provider.readCurrentState(
            PHYSICAL,
            'Eip',
            'AWS::EC2::EIP',
            { Tags: declaredTags },
            { afterOwnWrite: true }
          )
        );

        expect(result).toEqual({ Domain: 'vpc', Tags: declaredTags });
      });

      it('reads the declared pairs back on the capture when AWS lists them in another order', async () => {
        const declaredTwo = [
          { Key: 'A', Value: '1' },
          { Key: 'B', Value: '2' },
        ];
        mockSend.mockResolvedValueOnce({
          Addresses: [
            {
              AllocationId: ALLOC,
              PublicIp: IP,
              Domain: 'vpc',
              Tags: [
                { Key: 'B', Value: '2' },
                { Key: 'A', Value: '1' },
              ],
            },
          ],
        });

        const result = bagOf(
          await provider.readCurrentState(
            PHYSICAL,
            'Eip',
            'AWS::EC2::EIP',
            { Tags: declaredTwo },
            { afterOwnWrite: true }
          )
        );

        expect(result).toEqual({ Domain: 'vpc', Tags: declaredTwo });
      });

      it('reports live tags that differ from the declared ones on a non-capture read', async () => {
        mockSend.mockResolvedValueOnce({
          Addresses: [
            {
              AllocationId: ALLOC,
              PublicIp: IP,
              Domain: 'vpc',
              Tags: [{ Key: 'Name', Value: 'live' }],
            },
          ],
        });

        const result = bagOf(
          await provider.readCurrentState(PHYSICAL, 'Eip', 'AWS::EC2::EIP', { Tags: declaredTags })
        );

        expect(result).toEqual({ Domain: 'vpc', Tags: [{ Key: 'Name', Value: 'live' }] });
      });
    });
  });

  describe('getDriftUnknownPaths', () => {
    // Sub-resource types whose AWS objects do NOT carry tags (route
    // entries, NACL entries, route-table associations, NACL
    // associations, IGW attachments). The CFn schemas for these types
    // also do not model `Tags`. Declaring `'Tags'` as drift-unknown is
    // defense-in-depth for future schema changes / custom property
    // overrides.
    const SUB_RESOURCE_TYPES = [
      'AWS::EC2::Route',
      'AWS::EC2::VPCGatewayAttachment',
      'AWS::EC2::SubnetRouteTableAssociation',
      'AWS::EC2::SecurityGroupIngress',
      'AWS::EC2::NetworkAclEntry',
      'AWS::EC2::SubnetNetworkAclAssociation',
    ] as const;

    for (const t of SUB_RESOURCE_TYPES) {
      it(`returns ['Tags'] for ${t}`, () => {
        expect(provider.getDriftUnknownPaths(t)).toEqual(['Tags']);
      });
    }

    it('returns [] for tag-bearing parent resource types (VPC / Subnet / SG / etc.)', () => {
      const TAG_BEARING_TYPES = [
        'AWS::EC2::InternetGateway',
        'AWS::EC2::NatGateway',
        'AWS::EC2::RouteTable',
        'AWS::EC2::SecurityGroup',
        'AWS::EC2::NetworkAcl',
      ];
      for (const t of TAG_BEARING_TYPES) {
        expect(provider.getDriftUnknownPaths(t)).toEqual([]);
      }
    });

    it('Subnet declares only its two IPAM pool ids unreadable: DescribeSubnets names no pool (go-to-k/cdkd#5632)', () => {
      expect(provider.getDriftUnknownPaths('AWS::EC2::Subnet')).toEqual([
        'Ipv4IpamPoolId',
        'Ipv6IpamPoolId',
      ]);
    });

    it('VPC declares only Ipv4IpamPoolId unreadable: DescribeVpcs names no pool (go-to-k/cdkd#5633)', () => {
      expect(provider.getDriftUnknownPaths('AWS::EC2::VPC')).toEqual(['Ipv4IpamPoolId']);
    });

    it('Instance declares only the unread NetworkInterfaces members (#1281, #8510), PropagateTagsToVolumeOnCreation, the launch inputs, LaunchTemplate and LicenseSpecifications (#5630) unreadable', () => {
      // go-to-k/cdkd#8510: the interfaces are read per declared entry; the
      // launch-time AssociatePublicIpAddress (and its carrier twin) and the
      // unmeasured IPv6 / ENA Express members are not. PropagateTagsToVolumeOnCreation is a CloudFormation-side
      // switch with no EC2 attribute; AdditionalInfo / Ipv6AddressCount /
      // Ipv6Addresses are launch inputs the schema declares write-only;
      // LaunchTemplate surfaces only as `aws:ec2launchtemplate:*` tags (an id
      // and a resolved version, never a name or `$Latest`); DescribeInstances
      // reports no `Licenses` for a licensed instance (measured), so
      // LicenseSpecifications is readable only through License Manager.
      // Everything else the Instance reverse-mapper emits IS faithful, so the
      // list stays exactly these seven, plus two mapping members.
      expect(provider.getDriftUnknownPaths('AWS::EC2::Instance')).toEqual([
        'NetworkInterfaces.*.AssociatePublicIpAddress',
        'NetworkInterfaces.*.AssociateCarrierIpAddress',
        'NetworkInterfaces.*.Ipv6Addresses',
        'NetworkInterfaces.*.Ipv6AddressCount',
        'NetworkInterfaces.*.EnaSrdSpecification',
        'PropagateTagsToVolumeOnCreation',
        'AdditionalInfo',
        'Ipv6AddressCount',
        'Ipv6Addresses',
        'LaunchTemplate',
        'LicenseSpecifications',
        // go-to-k/cdkd#8428: two mapping members DescribeInstances never reports.
        'BlockDeviceMappings.*.NoDevice',
        'BlockDeviceMappings.*.VirtualName',
      ]);
    });
  });
});
