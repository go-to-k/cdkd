import { REDACTED_SIBLING_SPECS } from '../../../src/provisioning/sibling-owned-members/redacted-siblings.js';

type Bag = Record<string, unknown>;

/** One case per pair whose sibling can hide a member of its parent. */
export interface PairCase {
  parentId?: string;
  parentProperties?: Bag;
  /** The sibling's properties, with its hidden value spelled `hidden`. */
  child: (hidden: string) => Bag;
  childId?: string;
  /** What AWS reports for the sibling's member, holding `secret`. */
  live: (secret: string) => unknown;
  secret?: string;
  oldSecret?: string;
  /** A member that cannot be the sibling's; absent for a key the sibling owns whole. */
  stranger?: unknown;
}

export const PARENT = 'parent-1';
const inlinePolicy = (names: Bag): PairCase => ({
  child: (hidden) => ({ ...names, PolicyName: 'sib', PolicyDocument: { Sid: hidden } }),
  live: (secret) => ({ PolicyName: 'sib', PolicyDocument: { Sid: secret } }),
  stranger: { PolicyName: 'other', PolicyDocument: { Sid: 'x' } },
});
const sgRule = (peer: Bag, stranger: Bag): PairCase => ({
  child: (hidden) => ({ GroupId: PARENT, IpProtocol: 'tcp', FromPort: 443, ToPort: 443, CidrIp: hidden }),
  live: (secret) => ({ IpProtocol: 'tcp', FromPort: 443, ToPort: 443, CidrIp: secret, ...peer }),
  secret: '198.51.100.7/32',
  oldSecret: '198.51.100.99/32',
  stranger,
});

export const CASES: Record<string, PairCase> = {
  'AWS::ECS::ClusterCapacityProviderAssociations|AWS::ECS::Cluster|CapacityProviders': {
    child: (h) => ({ Cluster: PARENT, CapacityProviders: [h], DefaultCapacityProviderStrategy: [] }),
    live: (s) => [s],
  },
  'AWS::ECS::ClusterCapacityProviderAssociations|AWS::ECS::Cluster|DefaultCapacityProviderStrategy':
    {
      child: (h) => ({ Cluster: PARENT, DefaultCapacityProviderStrategy: [{ CapacityProvider: h }] }),
      live: (s) => [{ CapacityProvider: s }],
    },
  'AWS::SNS::Subscription|AWS::SNS::Topic|Subscription': {
    child: (h) => ({ TopicArn: PARENT, Protocol: 'https', Endpoint: h }),
    live: (s) => ({ Protocol: 'https', Endpoint: s }),
    stranger: { Protocol: 'email', Endpoint: 'ops@example.com' },
  },
  'AWS::AutoScaling::LifecycleHook|AWS::AutoScaling::AutoScalingGroup|LifecycleHookSpecificationList':
    {
      child: (h) => ({ AutoScalingGroupName: PARENT, NotificationMetadata: h }),
      childId: `${PARENT}|hook`,
      live: (s) => ({ LifecycleHookName: 'hook', NotificationMetadata: s }),
      stranger: { LifecycleHookName: 'other', NotificationMetadata: 'm' },
    },
  'AWS::EMR::InstanceGroupConfig|AWS::EMR::Cluster|Instances.TaskInstanceGroups': {
    child: (h) => ({
      JobFlowId: PARENT,
      InstanceRole: 'TASK',
      Name: 'task',
      InstanceType: 'm5.xlarge',
      Configurations: [{ ConfigurationProperties: { password: h } }],
    }),
    live: (s) => ({
      Name: 'task',
      InstanceType: 'm5.xlarge',
      Configurations: [{ ConfigurationProperties: { password: s } }],
    }),
    stranger: { Name: 'other', InstanceType: 'm5.xlarge' },
  },
  'AWS::EMR::InstanceFleetConfig|AWS::EMR::Cluster|Instances.TaskInstanceFleets': {
    child: (h) => ({ ClusterId: PARENT, InstanceFleetType: 'TASK', Name: 'f', Configurations: h }),
    live: (s) => ({ Name: 'f', Configurations: s }),
    stranger: { Name: 'other' },
  },
  // The member is the volume id itself, so any volume the instance does not declare may be it.
  'AWS::EC2::VolumeAttachment|AWS::EC2::Instance|Volumes': {
    parentProperties: { Volumes: [{ VolumeId: 'vol-own', Device: '/dev/sdf' }] },
    child: (h) => ({ InstanceId: PARENT, VolumeId: h, Device: '/dev/sdg' }),
    live: (s) => ({ VolumeId: s, Device: '/dev/sdg' }),
    stranger: { VolumeId: 'vol-own', Device: '/dev/sdf' },
  },
  'AWS::EC2::NetworkInterfaceAttachment|AWS::EC2::Instance|NetworkInterfaces': {
    parentProperties: { NetworkInterfaces: [{ NetworkInterfaceId: 'eni-own', DeviceIndex: '0' }] },
    child: (h) => ({ InstanceId: PARENT, NetworkInterfaceId: h, DeviceIndex: '1' }),
    live: (s) => ({ NetworkInterfaceId: s, DeviceIndex: '1' }),
    stranger: { NetworkInterfaceId: 'eni-own', DeviceIndex: '0' },
  },
  'AWS::EC2::EIPAssociation|AWS::EC2::EIP|InstanceId': {
    parentId: '203.0.113.9|eipalloc-1',
    child: (h) => ({ AllocationId: 'eipalloc-1', InstanceId: h }),
    live: (s) => s,
  },
  'AWS::Route53::QueryLoggingConfig|AWS::Route53::HostedZone|QueryLoggingConfig': {
    child: (h) => ({ HostedZoneId: `/hostedzone/${PARENT}`, CloudWatchLogsLogGroupArn: h }),
    live: (s) => ({ CloudWatchLogsLogGroupArn: s }),
  },
  'AWS::AccessAnalyzer::ArchiveRule|AWS::AccessAnalyzer::Analyzer|ArchiveRules': {
    child: (h) => ({ AnalyzerName: PARENT, RuleName: 'r', Filter: { principal: { Eq: [h] } } }),
    live: (s) => ({ RuleName: 'r', Filter: [{ Property: 'principal', Eq: [s] }] }),
    stranger: { RuleName: 'other', Filter: [] },
  },
  'AWS::IAM::Policy|AWS::IAM::Role|Policies': inlinePolicy({ Roles: [PARENT] }),
  'AWS::IAM::Policy|AWS::IAM::User|Policies': inlinePolicy({ Users: [PARENT] }),
  'AWS::IAM::Policy|AWS::IAM::Group|Policies': inlinePolicy({ Groups: [PARENT] }),
  'AWS::IAM::RolePolicy|AWS::IAM::Role|Policies': inlinePolicy({ RoleName: PARENT }),
  'AWS::IAM::UserPolicy|AWS::IAM::User|Policies': inlinePolicy({ UserName: PARENT }),
  'AWS::IAM::GroupPolicy|AWS::IAM::Group|Policies': inlinePolicy({ GroupName: PARENT }),
  'AWS::IAM::UserToGroupAddition|AWS::IAM::User|Groups': {
    parentProperties: { Groups: ['own-group'] },
    child: (h) => ({ GroupName: h, Users: [PARENT] }),
    live: (s) => s,
    stranger: 'own-group',
  },
  'Custom::S3BucketNotifications|AWS::S3::Bucket|NotificationConfiguration': {
    child: (h) => ({ BucketName: PARENT, NotificationConfiguration: { TopicConfigurations: [h] } }),
    live: (s) => ({ TopicConfigurations: [{ TopicArn: s }] }),
  },
  'AWS::Events::EventBusPolicy|AWS::Events::EventBus|Policy': {
    child: (h) => ({ EventBusName: PARENT, StatementId: 's', Statement: { Principal: h } }),
    live: (s) => ({ Statement: [{ Sid: 's', Principal: s }] }),
  },
  'AWS::EC2::SubnetCidrBlock|AWS::EC2::Subnet|Ipv6CidrBlock': {
    child: (h) => ({ SubnetId: PARENT, Ipv6CidrBlock: h }),
    live: (s) => s,
  },
  'AWS::EC2::VPCEncryptionControl|AWS::EC2::VPC|VpcEncryptionControl': {
    child: (h) => ({ VpcId: PARENT, Mode: h }),
    live: (s) => ({ Mode: s }),
  },
  'AWS::EC2::SecurityGroupIngress|AWS::EC2::SecurityGroup|SecurityGroupIngress': sgRule(
    {},
    { IpProtocol: 'tcp', FromPort: 22, ToPort: 22, SourceSecurityGroupId: 'sg-2' }
  ),
  'AWS::EC2::SecurityGroupEgress|AWS::EC2::SecurityGroup|SecurityGroupEgress': sgRule(
    {},
    { IpProtocol: 'tcp', FromPort: 443, ToPort: 443, DestinationSecurityGroupId: 'sg-2' }
  ),
};

export function put(path: string, value: unknown): Bag {
  return path
    .split('.')
    .reverse()
    .reduce<unknown>((inner, segment) => ({ [segment]: inner }), value) as Bag;
}

/**
 * A readable record of the same kind whose parent only is redacted, so it may or may not be this
 * one's: it explains no member for certain, and the member shows no secret of its own.
 */
export function withHiddenParent(pair: string): { resourceType: string; physicalId: string; properties: Bag } {
  const [child, parent, key] = pair.split('|') as [string, string, string];
  const spec = REDACTED_SIBLING_SPECS.find((s) => s.child === child && s.parent === parent && s.key === key)!;
  const c = CASES[pair]!;
  const properties = c.child('PUBLIC');
  for (const field of spec.parentFields) {
    if (field in properties) properties[field] = Array.isArray(properties[field]) ? ['***'] : '***';
  }
  return { resourceType: child, physicalId: c.childId ?? 'hidden-parent-1', properties };
}
