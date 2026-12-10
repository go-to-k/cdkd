/**
 * go-to-k/cdkd#7977: `readResourceAbsence` of the EC2-family SDK providers
 * (EC2, VPC endpoint, ASG, EFS access point, ECS, ElastiCache, DocDB subnet
 * group), through the REAL provider classes with only their SDK client
 * replaced: `true` only on the exact-id read's own not-found, never on another
 * error, another region or another id form.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mocks = vi.hoisted(() => ({
  send: vi.fn(),
  state: { region: 'us-east-1' },
}));

const fakeClient = () => ({
  send: mocks.send,
  config: { region: () => Promise.resolve(mocks.state.region) },
});

vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/utils/aws-clients.js')>();
  return {
    ...actual,
    getAwsClients: vi.fn(() => {
      const ec2 = fakeClient();
      return { ec2, ec2SingleSend: ec2 };
    }),
  };
});
vi.mock('@aws-sdk/client-auto-scaling', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-auto-scaling')>()),
  AutoScalingClient: vi.fn(() => fakeClient()),
}));
vi.mock('@aws-sdk/client-efs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-efs')>()),
  EFSClient: vi.fn(() => fakeClient()),
}));
vi.mock('@aws-sdk/client-ecs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-ecs')>()),
  ECSClient: vi.fn(() => fakeClient()),
}));
vi.mock('@aws-sdk/client-elasticache', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-elasticache')>()),
  ElastiCacheClient: vi.fn(() => fakeClient()),
}));
vi.mock('@aws-sdk/client-docdb', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-docdb')>()),
  DocDBClient: vi.fn(() => fakeClient()),
}));

import {
  DescribeInternetGatewaysCommand,
  DescribeNetworkAclsCommand,
  DescribeRouteTablesCommand,
  DescribeSecurityGroupsCommand,
  DescribeVpcEndpointsCommand,
  DescribeVpnGatewaysCommand,
  AttachmentStatus,
  RouteTableAssociationStateCode,
  State as VpcEndpointState,
  VpnState,
} from '@aws-sdk/client-ec2';
import { DescribeAutoScalingGroupsCommand } from '@aws-sdk/client-auto-scaling';
import { DescribeAccessPointsCommand, LifeCycleState } from '@aws-sdk/client-efs';
import {
  DescribeClustersCommand,
  DescribeServicesCommand,
  DescribeTaskDefinitionCommand,
  TaskDefinitionStatus,
} from '@aws-sdk/client-ecs';
import {
  DescribeCacheClustersCommand,
  DescribeCacheSubnetGroupsCommand,
} from '@aws-sdk/client-elasticache';
import { DescribeDBSubnetGroupsCommand } from '@aws-sdk/client-docdb';
import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';
import { EC2VPCEndpointProvider } from '../../../src/provisioning/providers/ec2-vpc-endpoint-provider.js';
import { ASGProvider } from '../../../src/provisioning/providers/asg-provider.js';
import { EFSProvider } from '../../../src/provisioning/providers/efs-provider.js';
import { ECSProvider } from '../../../src/provisioning/providers/ecs-provider.js';
import { ElastiCacheProvider } from '../../../src/provisioning/providers/elasticache-provider.js';
import { DocDBSubnetGroupProvider } from '../../../src/provisioning/providers/docdb-subnet-group-provider.js';
import type { ResourceProvider } from '../../../src/types/resource.js';

const REGION = { expectedRegion: 'us-east-1' };
const awsError = (name: string, message = `${name} raised`): Error =>
  Object.assign(new Error(message), { name });

const SVC_ARN = 'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-svc';
const TD_ARN = 'arn:aws:ecs:us-east-1:123456789012:task-definition/my-family:3';

interface Case {
  type: string;
  provider: () => ResourceProvider;
  id: string;
  command: new (input: never) => { input: unknown };
  input: unknown;
  notFound: Error;
  found: unknown;
  malformed: string;
}

const CASES: Case[] = [
  {
    type: 'AWS::EC2::InternetGateway',
    provider: () => new EC2Provider(),
    id: 'igw-0abc',
    command: DescribeInternetGatewaysCommand,
    input: { InternetGatewayIds: ['igw-0abc'] },
    notFound: awsError('InvalidInternetGatewayID.NotFound'),
    found: { InternetGateways: [{ InternetGatewayId: 'igw-0abc' }] },
    malformed: 'IGW',
  },
  {
    type: 'AWS::EC2::RouteTable',
    provider: () => new EC2Provider(),
    id: 'rtb-0abc',
    command: DescribeRouteTablesCommand,
    input: { RouteTableIds: ['rtb-0abc'] },
    notFound: awsError('InvalidRouteTableID.NotFound'),
    found: { RouteTables: [{ RouteTableId: 'rtb-0abc' }] },
    malformed: 'rtb-0abc|x',
  },
  {
    type: 'AWS::EC2::NetworkAcl',
    provider: () => new EC2Provider(),
    id: 'acl-0abc',
    command: DescribeNetworkAclsCommand,
    input: { NetworkAclIds: ['acl-0abc'] },
    notFound: awsError('InvalidNetworkAclID.NotFound'),
    found: { NetworkAcls: [{ NetworkAclId: 'acl-0abc' }] },
    malformed: 'acl-*',
  },
  {
    type: 'AWS::EC2::Route',
    provider: () => new EC2Provider(),
    id: 'rtb-0abc|0.0.0.0/0',
    command: DescribeRouteTablesCommand,
    input: { RouteTableIds: ['rtb-0abc'] },
    notFound: awsError('InvalidRouteTableID.NotFound'),
    found: {
      RouteTables: [
        {
          RouteTableId: 'rtb-0abc',
          Routes: [{ DestinationCidrBlock: '0.0.0.0/0', Origin: 'CreateRoute', State: 'blackhole' }],
        },
      ],
    },
    malformed: 'rtb-0abc',
  },
  {
    type: 'AWS::EC2::NetworkAclEntry',
    provider: () => new EC2Provider(),
    id: 'acl-0abc|100|false',
    command: DescribeNetworkAclsCommand,
    input: { NetworkAclIds: ['acl-0abc'] },
    notFound: awsError('InvalidNetworkAclID.NotFound'),
    found: {
      NetworkAcls: [{ NetworkAclId: 'acl-0abc', Entries: [{ RuleNumber: 100, Egress: false }] }],
    },
    malformed: 'acl-0abc|100|maybe',
  },
  {
    type: 'AWS::EC2::SecurityGroupIngress',
    provider: () => new EC2Provider(),
    id: 'sg-0abc|6|443|443',
    command: DescribeSecurityGroupsCommand,
    input: { GroupIds: ['sg-0abc'] },
    notFound: awsError('InvalidGroup.NotFound'),
    found: {
      SecurityGroups: [
        { GroupId: 'sg-0abc', IpPermissions: [{ IpProtocol: 'tcp', FromPort: 443, ToPort: 443 }] },
      ],
    },
    malformed: 'sg-0abc|6|443',
  },
  {
    type: 'AWS::EC2::VPCGatewayAttachment',
    provider: () => new EC2Provider(),
    id: 'igw-0abc|vpc-0def',
    command: DescribeInternetGatewaysCommand,
    input: { InternetGatewayIds: ['igw-0abc'] },
    notFound: awsError('InvalidInternetGatewayID.NotFound'),
    found: {
      InternetGateways: [
        { InternetGatewayId: 'igw-0abc', Attachments: [{ VpcId: 'vpc-0def', State: 'available' }] },
      ],
    },
    malformed: 'IGW|vpc-0def',
  },
  {
    type: 'AWS::EC2::VPCEndpoint',
    provider: () => new EC2VPCEndpointProvider(),
    id: 'vpce-0abc',
    command: DescribeVpcEndpointsCommand,
    input: { VpcEndpointIds: ['vpce-0abc'] },
    notFound: awsError('InvalidVpcEndpointId.NotFound'),
    found: { VpcEndpoints: [{ VpcEndpointId: 'vpce-0abc', State: 'deleting' }] },
    malformed: 'vpce-0abc|x',
  },
  {
    type: 'AWS::AutoScaling::AutoScalingGroup',
    provider: () => new ASGProvider(),
    id: 'my-asg',
    command: DescribeAutoScalingGroupsCommand,
    input: { AutoScalingGroupNames: ['my-asg'] },
    // No error: ASG answers an exact name it does not hold with an empty list.
    notFound: undefined as unknown as Error,
    found: { AutoScalingGroups: [{ AutoScalingGroupName: 'my-asg', Status: 'Delete in progress' }] },
    malformed: 'arn:aws:autoscaling:us-east-1:123456789012:autoScalingGroup:x:autoScalingGroupName/my-asg',
  },
  {
    type: 'AWS::EFS::AccessPoint',
    provider: () => new EFSProvider(),
    id: 'fsap-0abc',
    command: DescribeAccessPointsCommand,
    input: { AccessPointId: 'fsap-0abc' },
    notFound: awsError('AccessPointNotFound'),
    found: { AccessPoints: [{ AccessPointId: 'fsap-0abc', LifeCycleState: 'deleting' }] },
    malformed: 'fs-0abc',
  },
  {
    type: 'AWS::ECS::Cluster',
    provider: () => new ECSProvider(),
    id: 'my-cluster',
    command: DescribeClustersCommand,
    input: { clusters: ['my-cluster'] },
    notFound: awsError('ClusterNotFoundException'),
    found: { clusters: [{ clusterName: 'my-cluster', status: 'DEPROVISIONING' }] },
    malformed: 'arn:aws:ecs:us-east-1:123456789012:cluster/my-cluster',
  },
  {
    type: 'AWS::ECS::Service',
    provider: () => new ECSProvider(),
    id: SVC_ARN,
    command: DescribeServicesCommand,
    input: { cluster: 'my-cluster', services: [SVC_ARN] },
    notFound: awsError('ServiceNotFoundException'),
    found: { services: [{ serviceArn: SVC_ARN, status: 'DRAINING' }] },
    // The short-format ARN names no cluster.
    malformed: 'arn:aws:ecs:us-east-1:123456789012:service/my-svc',
  },
  {
    type: 'AWS::ECS::TaskDefinition',
    provider: () => new ECSProvider(),
    id: TD_ARN,
    command: DescribeTaskDefinitionCommand,
    input: { taskDefinition: TD_ARN },
    notFound: awsError('ClientException', 'Unable to describe task definition.'),
    found: { taskDefinition: { taskDefinitionArn: TD_ARN, status: 'ACTIVE' } },
    malformed: 'my-family:3',
  },
  {
    type: 'AWS::ElastiCache::CacheCluster',
    provider: () => new ElastiCacheProvider(),
    id: 'my-cache',
    command: DescribeCacheClustersCommand,
    input: { CacheClusterId: 'my-cache' },
    notFound: awsError('CacheClusterNotFoundFault'),
    found: { CacheClusters: [{ CacheClusterId: 'my-cache', CacheClusterStatus: 'deleting' }] },
    malformed: 'arn:aws:elasticache:us-east-1:123456789012:cluster:my-cache',
  },
  {
    type: 'AWS::ElastiCache::SubnetGroup',
    provider: () => new ElastiCacheProvider(),
    id: 'my-group',
    command: DescribeCacheSubnetGroupsCommand,
    input: { CacheSubnetGroupName: 'my-group' },
    notFound: awsError('CacheSubnetGroupNotFoundFault'),
    found: { CacheSubnetGroups: [{ CacheSubnetGroupName: 'my-group' }] },
    malformed: '',
  },
  {
    type: 'AWS::DocDB::DBSubnetGroup',
    provider: () => new DocDBSubnetGroupProvider(),
    id: 'my-docdb-group',
    command: DescribeDBSubnetGroupsCommand,
    input: { DBSubnetGroupName: 'my-docdb-group' },
    notFound: awsError('DBSubnetGroupNotFoundFault'),
    found: { DBSubnetGroups: [{ DBSubnetGroupName: 'my-docdb-group' }] },
    malformed: 'arn:aws:rds:us-east-1:123456789012:subgrp:my-docdb-group',
  },
];

const read = (c: Case, id = c.id, type = c.type, region = REGION) =>
  c.provider().readResourceAbsence!(id, type, region);

beforeEach(() => {
  mocks.state.region = 'us-east-1';
  mocks.send.mockResolvedValue({});
});

describe.each(CASES)('$type', (c) => {
  it('is gone on the exact-id read’s own not-found', async () => {
    if (c.notFound === undefined) {
      mocks.send.mockResolvedValue({ AutoScalingGroups: [] });
    } else {
      mocks.send.mockRejectedValue(c.notFound);
    }
    await expect(read(c)).resolves.toBe(true);
    expect(mocks.send).toHaveBeenCalledTimes(1);
    const sent = mocks.send.mock.calls[0]![0] as { input: unknown };
    expect(sent).toBeInstanceOf(c.command);
    expect(sent.input).toEqual(c.input);
  });

  it('is present when the read finds the id (transitional states included)', async () => {
    mocks.send.mockResolvedValue(c.found);
    await expect(read(c)).resolves.toBe(false);
  });

  it('is never gone on another error', async () => {
    for (const error of [
      awsError('InternalFailure'),
      awsError('ValidationException'),
      awsError('AccessDeniedException'),
      awsError('ThrottlingException'),
    ]) {
      mocks.send.mockRejectedValueOnce(error);
      const answer = await read(c).catch(() => 'threw');
      expect(answer).not.toBe(true);
    }
  });

  it('asks nothing when the client sends to another region', async () => {
    mocks.state.region = 'eu-west-1';
    mocks.send.mockRejectedValue(c.notFound ?? awsError('X'));
    await expect(read(c)).resolves.toBeUndefined();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('asks nothing for another id form', async () => {
    mocks.send.mockRejectedValue(c.notFound ?? awsError('X'));
    await expect(read(c, c.malformed)).resolves.toBeUndefined();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('answers nothing for a type it does not read', async () => {
    await expect(read(c, c.id, 'AWS::SQS::Queue')).resolves.toBeUndefined();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('is unknown when the read names another id', async () => {
    mocks.send.mockResolvedValue(
      JSON.parse(JSON.stringify(c.found).split(c.id.split('|')[0]!).join('other-1'))
    );
    await expect(read(c)).resolves.toBeUndefined();
  });
});

describe('composite and terminal-state arms', () => {
  const ec2 = () => new EC2Provider();
  const absent = (type: string, id: string) =>
    ec2().readResourceAbsence!(id, type, REGION) as Promise<boolean | undefined>;

  it('Route: a table without the route (a propagated one aside) is gone', async () => {
    mocks.send.mockResolvedValue({
      RouteTables: [
        {
          RouteTableId: 'rtb-0abc',
          Routes: [{ DestinationCidrBlock: '0.0.0.0/0', Origin: 'EnableVgwRoutePropagation' }],
        },
      ],
    });
    await expect(absent('AWS::EC2::Route', 'rtb-0abc|0.0.0.0/0')).resolves.toBe(true);
  });

  it('NetworkAclEntry: the same rule number on the other direction is not it', async () => {
    mocks.send.mockResolvedValue({
      NetworkAcls: [{ NetworkAclId: 'acl-0abc', Entries: [{ RuleNumber: 100, Egress: true }] }],
    });
    await expect(absent('AWS::EC2::NetworkAclEntry', 'acl-0abc|100|false')).resolves.toBe(true);
  });

  it('SecurityGroupIngress: AWS’s `tcp` matches a recorded `6`; other ports are gone', async () => {
    mocks.send.mockResolvedValue({
      SecurityGroups: [
        { GroupId: 'sg-0abc', IpPermissions: [{ IpProtocol: 'tcp', FromPort: 80, ToPort: 80 }] },
      ],
    });
    await expect(absent('AWS::EC2::SecurityGroupIngress', 'sg-0abc|6|443|443')).resolves.toBe(true);
    await expect(absent('AWS::EC2::SecurityGroupIngress', 'sg-0abc|tcp|80|80')).resolves.toBe(
      false
    );
  });

  it('SecurityGroupIngress: a port-less protocol rule is held whatever ports the id spells', async () => {
    mocks.send.mockResolvedValue({
      SecurityGroups: [{ GroupId: 'sg-0abc', IpPermissions: [{ IpProtocol: '-1' }] }],
    });
    await expect(absent('AWS::EC2::SecurityGroupIngress', 'sg-0abc|-1|0|65535')).resolves.toBe(
      false
    );
  });

  it('SubnetRouteTableAssociation: an exact-id filter with no table is gone', async () => {
    mocks.send.mockResolvedValue({ RouteTables: [] });
    await expect(
      absent('AWS::EC2::SubnetRouteTableAssociation', 'rtbassoc-0abc')
    ).resolves.toBe(true);
    const sent = mocks.send.mock.calls[0]![0] as { input: unknown };
    expect(sent).toBeInstanceOf(DescribeRouteTablesCommand);
    expect(sent.input).toEqual({
      Filters: [{ Name: 'association.route-table-association-id', Values: ['rtbassoc-0abc'] }],
    });
  });

  it('SubnetRouteTableAssociation: associated is present, a paged miss unknown', async () => {
    mocks.send.mockResolvedValueOnce({
      RouteTables: [
        {
          Associations: [
            { RouteTableAssociationId: 'rtbassoc-0abc', AssociationState: { State: 'associated' } },
          ],
        },
      ],
    });
    await expect(
      absent('AWS::EC2::SubnetRouteTableAssociation', 'rtbassoc-0abc')
    ).resolves.toBe(false);
    mocks.send.mockResolvedValueOnce({ RouteTables: [], NextToken: 't' });
    await expect(
      absent('AWS::EC2::SubnetRouteTableAssociation', 'rtbassoc-0abc')
    ).resolves.toBeUndefined();
  });

  it('SubnetRouteTableAssociation: a wildcard id is no exact key', async () => {
    await expect(absent('AWS::EC2::SubnetRouteTableAssociation', 'rtbassoc-*')).resolves.toBe(
      undefined
    );
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('SubnetNetworkAclAssociation: an exact-id filter, held or gone', async () => {
    mocks.send.mockResolvedValueOnce({ NetworkAcls: [] });
    await expect(
      absent('AWS::EC2::SubnetNetworkAclAssociation', 'aclassoc-0abc')
    ).resolves.toBe(true);
    const sent = mocks.send.mock.calls[0]![0] as { input: unknown };
    expect(sent).toBeInstanceOf(DescribeNetworkAclsCommand);
    expect(sent.input).toEqual({
      Filters: [{ Name: 'association.association-id', Values: ['aclassoc-0abc'] }],
    });
    mocks.send.mockResolvedValueOnce({
      NetworkAcls: [{ Associations: [{ NetworkAclAssociationId: 'aclassoc-0abc' }] }],
    });
    await expect(
      absent('AWS::EC2::SubnetNetworkAclAssociation', 'aclassoc-0abc')
    ).resolves.toBe(false);
    await expect(absent('AWS::EC2::SubnetNetworkAclAssociation', 'acl-0abc')).resolves.toBe(
      undefined
    );
  });

  it('VPCGatewayAttachment: a gateway attached elsewhere is gone; a VPN gateway is read by its own id', async () => {
    mocks.send.mockResolvedValueOnce({
      InternetGateways: [
        { InternetGatewayId: 'igw-0abc', Attachments: [{ VpcId: 'vpc-0999', State: 'available' }] },
      ],
    });
    await expect(absent('AWS::EC2::VPCGatewayAttachment', 'igw-0abc|vpc-0def')).resolves.toBe(
      true
    );
    mocks.send.mockRejectedValueOnce(awsError('InvalidVpnGatewayID.NotFound'));
    await expect(absent('AWS::EC2::VPCGatewayAttachment', 'vgw-0abc|vpc-0def')).resolves.toBe(
      true
    );
    const sent = mocks.send.mock.calls[1]![0] as { input: unknown };
    expect(sent).toBeInstanceOf(DescribeVpnGatewaysCommand);
    expect(sent.input).toEqual({ VpnGatewayIds: ['vgw-0abc'] });
    mocks.send.mockResolvedValueOnce({
      VpnGateways: [
        { VpnGatewayId: 'vgw-0abc', VpcAttachments: [{ VpcId: 'vpc-0def', State: 'detaching' }] },
      ],
    });
    await expect(absent('AWS::EC2::VPCGatewayAttachment', 'vgw-0abc|vpc-0def')).resolves.toBe(
      false
    );
  });

  it('a `deleted` VPC endpoint / EFS access point and an INACTIVE ECS cluster, service or revision are gone', async () => {
    mocks.send.mockResolvedValueOnce({
      VpcEndpoints: [{ VpcEndpointId: 'vpce-0abc', State: 'Deleted' }],
    });
    await expect(
      new EC2VPCEndpointProvider().readResourceAbsence!('vpce-0abc', 'AWS::EC2::VPCEndpoint', REGION)
    ).resolves.toBe(true);
    mocks.send.mockResolvedValueOnce({
      AccessPoints: [{ AccessPointId: 'fsap-0abc', LifeCycleState: 'deleted' }],
    });
    await expect(
      new EFSProvider().readResourceAbsence!('fsap-0abc', 'AWS::EFS::AccessPoint', REGION)
    ).resolves.toBe(true);
    const ecs = new ECSProvider();
    mocks.send.mockResolvedValueOnce({
      clusters: [{ clusterName: 'my-cluster', status: 'INACTIVE' }],
    });
    await expect(ecs.readResourceAbsence!('my-cluster', 'AWS::ECS::Cluster', REGION)).resolves.toBe(
      true
    );
    mocks.send.mockResolvedValueOnce({ services: [{ serviceArn: SVC_ARN, status: 'INACTIVE' }] });
    await expect(ecs.readResourceAbsence!(SVC_ARN, 'AWS::ECS::Service', REGION)).resolves.toBe(
      true
    );
    mocks.send.mockResolvedValueOnce({
      taskDefinition: { taskDefinitionArn: TD_ARN, status: 'INACTIVE' },
    });
    await expect(
      ecs.readResourceAbsence!(TD_ARN, 'AWS::ECS::TaskDefinition', REGION)
    ).resolves.toBe(true);
  });

  it('ECS: only MISSING failures say a cluster is gone; an ARN in another region is not asked', async () => {
    const ecs = new ECSProvider();
    mocks.send.mockResolvedValueOnce({ clusters: [], failures: [{ reason: 'MISSING' }] });
    await expect(ecs.readResourceAbsence!('my-cluster', 'AWS::ECS::Cluster', REGION)).resolves.toBe(
      true
    );
    mocks.send.mockResolvedValueOnce({ clusters: [], failures: [{ reason: 'ACCESS_DENIED' }] });
    await expect(
      ecs.readResourceAbsence!('my-cluster', 'AWS::ECS::Cluster', REGION)
    ).resolves.toBeUndefined();
    await expect(
      ecs.readResourceAbsence!(SVC_ARN.replace('us-east-1', 'eu-west-1'), 'AWS::ECS::Service', REGION)
    ).resolves.toBeUndefined();
    expect(mocks.send).toHaveBeenCalledTimes(2);
  });

  it('ECS TaskDefinition: a ClientException of another kind is not gone', async () => {
    mocks.send.mockRejectedValueOnce(awsError('ClientException', 'Not authorized'));
    const answer = await new ECSProvider()
      .readResourceAbsence!(TD_ARN, 'AWS::ECS::TaskDefinition', REGION)
      .catch(() => 'threw');
    expect(answer).not.toBe(true);
  });
});

describe('Route: destinations compare canonical on both sides', () => {
  const absent = (id: string, route: Record<string, string>) => {
    mocks.send.mockResolvedValueOnce({
      RouteTables: [{ RouteTableId: 'rtb-0abc', Routes: [{ ...route, Origin: 'CreateRoute' }] }],
    });
    return new EC2Provider().readResourceAbsence!(id, 'AWS::EC2::Route', REGION);
  };

  it('an IPv4 destination with host bits set is the network AWS reports: held', async () => {
    await expect(
      absent('rtb-0abc|10.0.0.5/24', { DestinationCidrBlock: '10.0.0.0/24' })
    ).resolves.toBe(false);
  });

  it('an uncompressed upper-case IPv6 destination is the compressed one AWS reports: held', async () => {
    await expect(
      absent('rtb-0abc|2001:DB8:0:0::/56', { DestinationIpv6CidrBlock: '2001:db8::/56' })
    ).resolves.toBe(false);
  });

  it('another network is gone', async () => {
    await expect(
      absent('rtb-0abc|10.0.1.0/24', { DestinationCidrBlock: '10.0.0.0/24' })
    ).resolves.toBe(true);
  });

  it('a prefix list destination matches exactly: held', async () => {
    await expect(
      absent('rtb-0abc|pl-0123abcd', { DestinationPrefixListId: 'pl-0123abcd' })
    ).resolves.toBe(false);
  });
});

/**
 * Every state value the SDK enum has (or, where the SDK types the field as a
 * plain string, every value the API reference documents), with the verdict the
 * provider code gives it: only the documented terminal states are gone, a
 * `failed`-like state is unknown where the code says so, the rest are held.
 */
describe('terminal-state arms: every state value', () => {
  const verdict = (terminal: readonly string[], unknown: readonly string[] = []) => (v: string) =>
    terminal.includes(v) ? true : unknown.includes(v) ? undefined : false;
  const rows = <T extends string>(values: readonly T[], judge: (v: string) => boolean | undefined) =>
    values.map((value) => ({ value, expected: judge(value) }));

  it.each(
    rows(
      Object.values(RouteTableAssociationStateCode),
      verdict(['disassociated'], ['failed'])
    )
  )('SubnetRouteTableAssociation $value -> $expected', async ({ value, expected }) => {
    mocks.send.mockResolvedValueOnce({
      RouteTables: [
        {
          Associations: [
            { RouteTableAssociationId: 'rtbassoc-0abc', AssociationState: { State: value } },
          ],
        },
      ],
    });
    await expect(
      new EC2Provider().readResourceAbsence!(
        'rtbassoc-0abc',
        'AWS::EC2::SubnetRouteTableAssociation',
        REGION
      )
    ).resolves.toBe(expected);
  });

  it.each(rows(Object.values(AttachmentStatus), verdict(['detached'])))(
    'VPCGatewayAttachment (internet gateway) attachment $value -> $expected',
    async ({ value, expected }) => {
      mocks.send.mockResolvedValueOnce({
        InternetGateways: [
          { InternetGatewayId: 'igw-0abc', Attachments: [{ VpcId: 'vpc-0def', State: value }] },
        ],
      });
      await expect(
        new EC2Provider().readResourceAbsence!(
          'igw-0abc|vpc-0def',
          'AWS::EC2::VPCGatewayAttachment',
          REGION
        )
      ).resolves.toBe(expected);
    }
  );

  it.each(rows(Object.values(AttachmentStatus), verdict(['detached'])))(
    'VPCGatewayAttachment (VPN gateway) attachment $value -> $expected',
    async ({ value, expected }) => {
      mocks.send.mockResolvedValueOnce({
        VpnGateways: [
          {
            VpnGatewayId: 'vgw-0abc',
            State: 'available',
            VpcAttachments: [{ VpcId: 'vpc-0def', State: value }],
          },
        ],
      });
      await expect(
        new EC2Provider().readResourceAbsence!(
          'vgw-0abc|vpc-0def',
          'AWS::EC2::VPCGatewayAttachment',
          REGION
        )
      ).resolves.toBe(expected);
    }
  );

  it.each(rows(Object.values(VpnState), verdict(['deleted'])))(
    'VPCGatewayAttachment (VPN gateway still attached) gateway $value -> $expected',
    async ({ value, expected }) => {
      mocks.send.mockResolvedValueOnce({
        VpnGateways: [
          {
            VpnGatewayId: 'vgw-0abc',
            State: value,
            VpcAttachments: [{ VpcId: 'vpc-0def', State: 'attached' }],
          },
        ],
      });
      await expect(
        new EC2Provider().readResourceAbsence!(
          'vgw-0abc|vpc-0def',
          'AWS::EC2::VPCGatewayAttachment',
          REGION
        )
      ).resolves.toBe(expected);
    }
  );

  it.each(rows(Object.values(VpcEndpointState), verdict(['Deleted'])))(
    'VPCEndpoint $value -> $expected',
    async ({ value, expected }) => {
      mocks.send.mockResolvedValueOnce({
        VpcEndpoints: [{ VpcEndpointId: 'vpce-0abc', State: value }],
      });
      await expect(
        new EC2VPCEndpointProvider().readResourceAbsence!(
          'vpce-0abc',
          'AWS::EC2::VPCEndpoint',
          REGION
        )
      ).resolves.toBe(expected);
    }
  );

  it.each(rows(Object.values(LifeCycleState), verdict(['deleted'])))(
    'EFS AccessPoint $value -> $expected',
    async ({ value, expected }) => {
      mocks.send.mockResolvedValueOnce({
        AccessPoints: [{ AccessPointId: 'fsap-0abc', LifeCycleState: value }],
      });
      await expect(
        new EFSProvider().readResourceAbsence!('fsap-0abc', 'AWS::EFS::AccessPoint', REGION)
      ).resolves.toBe(expected);
    }
  );

  // The SDK types `Cluster.status` / `Service.status` as `string`: these are the
  // values the ECS API reference documents.
  it.each(
    rows(['ACTIVE', 'PROVISIONING', 'DEPROVISIONING', 'FAILED', 'INACTIVE'], verdict(['INACTIVE']))
  )('ECS Cluster $value -> $expected', async ({ value, expected }) => {
    mocks.send.mockResolvedValueOnce({ clusters: [{ clusterName: 'my-cluster', status: value }] });
    await expect(
      new ECSProvider().readResourceAbsence!('my-cluster', 'AWS::ECS::Cluster', REGION)
    ).resolves.toBe(expected);
  });

  it.each(rows(['ACTIVE', 'DRAINING', 'INACTIVE'], verdict(['INACTIVE'])))(
    'ECS Service $value -> $expected',
    async ({ value, expected }) => {
      mocks.send.mockResolvedValueOnce({ services: [{ serviceArn: SVC_ARN, status: value }] });
      await expect(
        new ECSProvider().readResourceAbsence!(SVC_ARN, 'AWS::ECS::Service', REGION)
      ).resolves.toBe(expected);
    }
  );

  it.each(rows(Object.values(TaskDefinitionStatus), verdict(['INACTIVE', 'DELETE_IN_PROGRESS'])))(
    'ECS TaskDefinition $value -> $expected',
    async ({ value, expected }) => {
      mocks.send.mockResolvedValueOnce({
        taskDefinition: { taskDefinitionArn: TD_ARN, status: value },
      });
      await expect(
        new ECSProvider().readResourceAbsence!(TD_ARN, 'AWS::ECS::TaskDefinition', REGION)
      ).resolves.toBe(expected);
    }
  );
});
