type Bag = Record<string, unknown>;

/** One case per key whose members a parent and a separate record can both name. */
export interface DeclaredMemberCase {
  type: string;
  key: string;
  /** As the template declares it, and as AWS reports the same member. */
  declared: unknown;
  aws: unknown;
  /** The same member with a value changed outside cdkd; absent when its identity is all it holds. */
  changed?: unknown;
  /** The declared member with a secret; `hidden` is what the state holds of it. */
  secret?: (hidden: string) => unknown;
  /** Another member of the list. */
  beside: unknown;
}

const document = (Action: unknown): Bag => ({
  Version: '2012-10-17',
  Statement: [{ Effect: 'Allow', Action, Resource: '*' }],
});
const inlinePolicies = (type: string): DeclaredMemberCase => ({
  type,
  key: 'Policies',
  declared: { PolicyName: 'P', PolicyDocument: document(['s3:GetObject']) },
  aws: { PolicyName: 'P', PolicyDocument: document('s3:GetObject') },
  changed: { PolicyName: 'P', PolicyDocument: document('*') },
  secret: (h) => ({ PolicyName: 'P', PolicyDocument: document(h) }),
  beside: { PolicyName: 'Q', PolicyDocument: document('sqs:SendMessage') },
});
const rule = (more: Bag): Bag => ({ IpProtocol: 'tcp', FromPort: 443, ToPort: 443, ...more });
const rules = (key: string): DeclaredMemberCase => ({
  type: 'AWS::EC2::SecurityGroup',
  key,
  declared: rule({ FromPort: '443', CidrIp: '10.0.0.0/8' }),
  aws: rule({ CidrIp: '10.0.0.0/8' }),
  changed: rule({ CidrIp: '10.0.0.0/8', Description: 'outside' }),
  secret: (h) => rule({ CidrIp: '10.0.0.0/8', Description: h }),
  beside: rule({ FromPort: 80, ToPort: 80, CidrIp: '10.0.0.0/8' }),
});
const hook = (more: Bag): Bag => ({ LifecycleHookName: 'h', LifecycleTransition: 'launch', ...more });
const group = (more: Bag): Bag => ({ Name: 'g', InstanceType: 'm5.xlarge', InstanceCount: 1, ...more });
const statement = (more: Bag): Bag => ({ Sid: 'S', Effect: 'Allow', Action: 'events:PutEvents', ...more });

export const DECLARED_MEMBERS: Record<string, DeclaredMemberCase> = {
  role: inlinePolicies('AWS::IAM::Role'),
  user: inlinePolicies('AWS::IAM::User'),
  group: inlinePolicies('AWS::IAM::Group'),
  'user groups': { type: 'AWS::IAM::User', key: 'Groups', declared: 'G', aws: 'G', beside: 'H' },
  topic: {
    type: 'AWS::SNS::Topic',
    key: 'Subscription',
    declared: { Protocol: 'email', Endpoint: 'a@example.com' },
    aws: { Protocol: 'email', Endpoint: 'a@example.com' },
    secret: (h) => ({ Protocol: 'email', Endpoint: h }),
    beside: { Protocol: 'sqs', Endpoint: 'q' },
  },
  'auto scaling group': {
    type: 'AWS::AutoScaling::AutoScalingGroup',
    key: 'LifecycleHookSpecificationList',
    declared: hook({ NotificationMetadata: 'm' }),
    aws: hook({ NotificationMetadata: 'm', HeartbeatTimeout: 3600, DefaultResult: 'ABANDON' }),
    changed: hook({ NotificationMetadata: 'outside', HeartbeatTimeout: 3600 }),
    secret: (h) => hook({ NotificationMetadata: h }),
    beside: { LifecycleHookName: 'other', LifecycleTransition: 'launch' },
  },
  'cluster groups': {
    type: 'AWS::EMR::Cluster',
    key: 'Instances.TaskInstanceGroups',
    declared: group({ InstanceCount: '1', Configurations: [{ Classification: 'c', ConfigurationProperties: { a: 'b' } }] }),
    aws: group({ Market: 'ON_DEMAND', Configurations: [{ Classification: 'c', ConfigurationProperties: { a: 'b' } }] }),
    changed: group({ Configurations: [{ Classification: 'c', ConfigurationProperties: { a: 'outside' } }] }),
    secret: (h) => group({ Configurations: [{ Classification: 'c', ConfigurationProperties: { a: h } }] }),
    beside: { Name: 'other', InstanceType: 'm5.xlarge', InstanceCount: 1 },
  },
  'cluster fleets': {
    type: 'AWS::EMR::Cluster',
    key: 'Instances.TaskInstanceFleets',
    declared: { Name: 'f', InstanceTypeConfigs: [{ InstanceType: 'm5.xlarge', Configurations: [{ Classification: 'c' }] }] },
    aws: { Name: 'f', InstanceTypeConfigs: [{ InstanceType: 'm5.xlarge', Configurations: [{ Classification: 'c', ConfigurationProperties: {} }] }] },
    changed: { Name: 'f', InstanceTypeConfigs: [{ InstanceType: 'm5.xlarge', Configurations: [{ Classification: 'outside' }] }] },
    secret: (h) => ({ Name: 'f', InstanceTypeConfigs: [{ InstanceType: 'm5.xlarge', Configurations: [{ Classification: h }] }] }),
    beside: { Name: 'other' },
  },
  'instance volumes': {
    type: 'AWS::EC2::Instance',
    key: 'Volumes',
    declared: { VolumeId: 'vol-1', Device: '/dev/sdf' },
    aws: { VolumeId: 'vol-1', Device: '/dev/sdf' },
    changed: { VolumeId: 'vol-1', Device: '/dev/outside' },
    secret: (h) => ({ VolumeId: 'vol-1', Device: h }),
    beside: { VolumeId: 'vol-2', Device: '/dev/sdg' },
  },
  'instance interfaces': {
    type: 'AWS::EC2::Instance',
    key: 'NetworkInterfaces',
    declared: { NetworkInterfaceId: 'eni-1', DeviceIndex: '1' },
    aws: { NetworkInterfaceId: 'eni-1', DeviceIndex: '1' },
    changed: { NetworkInterfaceId: 'eni-1', DeviceIndex: '1', Description: 'outside' },
    beside: { NetworkInterfaceId: 'eni-2', DeviceIndex: '2' },
  },
  analyzer: {
    type: 'AWS::AccessAnalyzer::Analyzer',
    key: 'ArchiveRules',
    declared: { RuleName: 'r', Filter: [{ Property: 'principal', Eq: ['b', 'a'] }] },
    aws: { RuleName: 'r', Filter: [{ Property: 'principal', Eq: ['a', 'b'], Neq: [] }] },
    changed: { RuleName: 'r', Filter: [{ Property: 'principal', Eq: ['outside'] }] },
    secret: (h) => ({ RuleName: 'r', Filter: [{ Property: 'principal', Eq: [h] }] }),
    beside: { RuleName: 'other', Filter: [{ Property: 'resource', Eq: ['x'] }] },
  },
  'event bus': {
    type: 'AWS::Events::EventBus',
    key: 'Policy.Statement',
    declared: statement({ Principal: { AWS: ['123456789012'] } }),
    aws: statement({ Principal: { AWS: 'arn:aws:iam::123456789012:root' } }),
    changed: statement({ Principal: '*' }),
    secret: (h) => statement({ Principal: { AWS: h } }),
    beside: statement({ Sid: 'T', Principal: { AWS: '210987654321' } }),
  },
  'group ingress': rules('SecurityGroupIngress'),
  'group egress': rules('SecurityGroupEgress'),
};
