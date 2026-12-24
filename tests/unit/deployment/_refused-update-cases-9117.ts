export type Bag = Record<string, unknown>;
export type Lifted = 'replace' | 'provider' | 'invalid';

export interface Case {
  readonly type: string;
  readonly property: string;
  readonly shape: string;
  readonly before: Bag;
  readonly after: Bag;
  /** The nearest change the provider takes. */
  readonly near: Bag;
  readonly nearBefore?: Bag;
  readonly lifted?: Lifted;
  readonly physicalId?: string;
  /** `--replace` lifts the refusal, but the message names a remedy that keeps the resource. */
  readonly keeps?: true;
}

export const INSTANCE = 'AWS::EC2::Instance';
export const NAT = 'AWS::EC2::NatGateway';
export const SUBNET = 'AWS::EC2::Subnet';
export const EMR = 'AWS::EMR::Cluster';
export const FSX = 'AWS::FSx::FileSystem';
export const FIREHOSE = 'AWS::KinesisFirehose::DeliveryStream';
export const ESM = 'AWS::Lambda::EventSourceMapping';
export const DETECTOR = 'AWS::FraudDetector::Detector';
export const INTEGRATION = 'AWS::ApiGatewayV2::Integration';
export const SELF = 'SelfManagedKafkaEventSourceConfig';

const row = (type: string, base: Bag, physicalId: string) =>
  (
    property: string,
    shape: string,
    before: Bag,
    after: Bag,
    near: Bag,
    extra: Pick<Case, 'nearBefore' | 'lifted' | 'keeps'> = {}
  ): Case => ({
    type,
    property,
    shape,
    physicalId,
    before: { ...base, ...before },
    after: { ...base, ...after },
    near: { ...base, ...near },
    ...(extra.nearBefore && { nearBefore: { ...base, ...extra.nearBefore } }),
    ...(extra.lifted && { lifted: extra.lifted }),
    ...(extra.keeps && { keeps: extra.keeps }),
  });

const instance = row(INSTANCE, { ImageId: 'ami-1' }, 'i-0123456789abcdef0');
const nat = row(NAT, { SubnetId: 'subnet-1' }, 'nat-1');
const subnet = row(SUBNET, { VpcId: 'vpc-1' }, 'subnet-1');
const emr = row(EMR, { Name: 'n', JobFlowRole: 'j', ServiceRole: 's', ReleaseLabel: 'emr-7.0.0' }, 'j-ABCDEFGHIJKL');
const fsx = (kind: string) => row(FSX, { FileSystemType: kind, SubnetIds: ['subnet-1'] }, 'fs-0123456789abcdef0');
const esm = row(ESM, { FunctionName: 'f' }, '11111111-2222-3333-4444-555555555555');
export const rule = { RuleId: 'r', DetectorId: 'd', Expression: '$x > 1', Language: 'DETECTORPL', Outcomes: [{ Name: 'o', Inline: true }] };
const detector = row(DETECTOR, { DetectorId: 'd', Rules: [rule] }, 'arn:aws:frauddetector:us-east-1:123456789012:detector/d');
export const variable = (extra: Bag) => ({
  Name: 'v',
  Inline: true,
  DataType: 'STRING',
  DataSource: 'EVENT',
  VariableType: 'FREE_FORM_TEXT',
  ...extra,
});
export const eventType = (extra: Bag = {}) => ({
  Name: 'e',
  Inline: true,
  EntityTypes: [{ Name: 't', Inline: true }],
  Labels: [{ Name: 'l', Inline: true }],
  EventVariables: [variable({})],
  ...extra,
});
export const mapping = (Ebs: Bag, DeviceName = '/dev/xvda') => ({ DeviceName, Ebs });
export const instances = (extra: Bag) => ({ MasterInstanceGroup: { InstanceCount: 1, InstanceType: 'm5.xlarge' }, ...extra });
export const S3 = { BucketARN: 'arn:aws:s3:::b', RoleARN: 'arn:aws:iam::123456789012:role/r' };
export const DESTINATIONS = [
  'ExtendedS3DestinationConfiguration',
  'S3DestinationConfiguration',
  'HttpEndpointDestinationConfiguration',
  'RedshiftDestinationConfiguration',
  'ElasticsearchDestinationConfiguration',
  'AmazonopensearchserviceDestinationConfiguration',
  'SplunkDestinationConfiguration',
  'AmazonOpenSearchServerlessDestinationConfiguration',
  'IcebergDestinationConfiguration',
];

export const CASES: readonly Case[] = [
  row(INTEGRATION, { ApiId: 'api-1', IntegrationType: 'AWS_PROXY' }, 'api-1|i')(
    'IntegrationSubtype',
    'removed',
    { IntegrationSubtype: 'SQS-SendMessage' },
    {},
    { IntegrationUri: 'arn:aws:lambda:us-east-1:123456789012:function:f' },
    { lifted: 'provider' }
  ),
  ...(
    [
      ['ApiType', 'MERGED', 'GRAPHQL'],
      ['Visibility', 'PRIVATE', 'GLOBAL'],
    ] as const
  ).map(([property, value, byDefault]) =>
    row('AWS::AppSync::GraphQLApi', { Name: 'n', AuthenticationType: 'API_KEY' }, 'api')(
      property,
      'removed',
      { [property]: value },
      {},
      {},
      { nearBefore: { [property]: byDefault } }
    )
  ),
  row('AWS::DLM::LifecyclePolicy', { Description: 'd', State: 'ENABLED', ExecutionRoleArn: 'r' }, 'policy-1')(
    'DefaultPolicy',
    'changed',
    { DefaultPolicy: 'VOLUME' },
    { DefaultPolicy: 'INSTANCE' },
    { DefaultPolicy: 'VOLUME', State: 'DISABLED' }
  ),
  instance('InstanceType', 'removed', { InstanceType: 't3.micro' }, {}, { InstanceType: 't3.small' }, { lifted: 'provider' }),
  instance('EbsOptimized', 'removed', { EbsOptimized: true }, {}, { EbsOptimized: false }, { lifted: 'provider' }),
  ...['Affinity', 'HostId', 'KernelId', 'RamdiskId'].map((property) =>
    instance(property, 'removed', { [property]: 'one' }, {}, { [property]: 'two' }, { lifted: 'provider' })
  ),
  instance('Tenancy', 'moved', { Tenancy: 'dedicated' }, { Tenancy: 'host' }, { Tenancy: 'host' }, { nearBefore: {} }),
  instance(
    'BlockDeviceMappings',
    'flag removed',
    { BlockDeviceMappings: [mapping({ VolumeSize: 8, DeleteOnTermination: true })] },
    { BlockDeviceMappings: [mapping({ VolumeSize: 8 })] },
    { BlockDeviceMappings: [mapping({ VolumeSize: 8, DeleteOnTermination: false })] },
    { lifted: 'provider' }
  ),
  instance(
    'PrivateDnsNameOptions',
    'hostname removed',
    { PrivateDnsNameOptions: { HostnameType: 'resource-name', EnableResourceNameDnsARecord: true } },
    { PrivateDnsNameOptions: { EnableResourceNameDnsARecord: true } },
    { PrivateDnsNameOptions: { EnableResourceNameDnsARecord: true } },
    {
      nearBefore: { PrivateDnsNameOptions: { HostnameType: 'ip-name', EnableResourceNameDnsARecord: true } },
      lifted: 'provider',
    }
  ),
  nat('SecondaryAllocationIds', 'added', {}, { SecondaryAllocationIds: ['eipalloc-1'] }, { Tags: [{ Key: 'k', Value: 'v' }] }),
  nat('SecondaryPrivateIpAddresses', 'changed', { SecondaryPrivateIpAddresses: ['10.0.0.9'] }, { SecondaryPrivateIpAddresses: ['10.0.0.8'] }, { SecondaryPrivateIpAddresses: ['10.0.0.9'], Tags: [{ Key: 'k', Value: 'v' }] }),
  nat('SecondaryPrivateIpAddressCount', 'removed', { SecondaryPrivateIpAddressCount: 2 }, {}, { SecondaryPrivateIpAddressCount: 2, Tags: [{ Key: 'k', Value: 'v' }] }),
  nat(
    'AvailabilityZoneAddresses',
    'removed',
    { AvailabilityZoneAddresses: [{ AvailabilityZone: 'us-east-1a', AllocationIds: ['eipalloc-1'] }] },
    {},
    { AvailabilityZoneAddresses: [{ AvailabilityZone: 'us-east-1b', AllocationIds: ['eipalloc-1'] }] },
    { lifted: 'provider' }
  ),
  subnet(
    'Ipv6CidrBlock',
    'changed on an IPv6-only subnet',
    { Ipv6Native: true, Ipv6CidrBlock: '2001:db8::/64' },
    { Ipv6Native: true, Ipv6CidrBlock: '2001:db8:0:1::/64' },
    { CidrBlock: '10.0.0.0/24', Ipv6CidrBlock: '2001:db8:0:1::/64' },
    { nearBefore: { CidrBlock: '10.0.0.0/24', Ipv6CidrBlock: '2001:db8::/64' } }
  ),
  row('AWS::ECS::TaskDefinition', { Family: 'f' }, 'arn:aws:ecs:us-east-1:123456789012:task-definition/f:1')(
    'TrustedExecutionConfiguration',
    'changed',
    { TrustedExecutionConfiguration: { IsolationMode: 'one' } },
    { TrustedExecutionConfiguration: { IsolationMode: 'two' } },
    { TrustedExecutionConfiguration: { IsolationMode: 'one' }, Tags: [{ Key: 'k', Value: 'v' }] }
  ),
  row('AWS::ElasticLoadBalancingV2::TargetGroup', { Name: 'n' }, 'arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/n/0123456789abcdef')(
    'TargetControlPort',
    'changed',
    { TargetControlPort: 80, HealthCheckPath: '/a' },
    { TargetControlPort: '81', HealthCheckPath: '/a' },
    { TargetControlPort: '80', HealthCheckPath: '/b' }
  ),
  emr('Instances', 'removed', { Instances: instances({}) }, {}, { Instances: instances({ TerminationProtected: true }) }, { nearBefore: { Instances: instances({}) }, lifted: 'invalid' }),
  emr(
    'Instances',
    'instance count removed',
    { Instances: instances({ CoreInstanceGroup: { InstanceType: 'm5.xlarge', InstanceCount: 2 } }) },
    { Instances: instances({ CoreInstanceGroup: { InstanceType: 'm5.xlarge' } }) },
    { Instances: instances({ CoreInstanceGroup: { InstanceType: 'm5.xlarge', InstanceCount: 3 } }) },
    { lifted: 'invalid' }
  ),
  emr(
    'Instances',
    'fleet capacity removed',
    { Instances: { TaskInstanceFleets: [{ Name: 't', TargetOnDemandCapacity: 1, TargetSpotCapacity: 1 }] } },
    { Instances: { TaskInstanceFleets: [{ Name: 't', TargetOnDemandCapacity: 1 }] } },
    { Instances: { TaskInstanceFleets: [{ Name: 't', TargetOnDemandCapacity: 1, TargetSpotCapacity: 0 }] } },
    { keeps: true }
  ),
  detector('EventType', 'renamed', { EventType: eventType() }, { EventType: eventType({ Name: 'f' }) }, { EventType: eventType({ Description: 'new' }) }),
  detector('EventType', 'inline moved', { EventType: { Name: 'e', Inline: false } }, { EventType: eventType() }, { EventType: eventType({ Inline: 'true' }), Description: 'new' }, { nearBefore: { EventType: eventType() } }),
  detector(
    'EventType',
    'a variable retyped',
    { EventType: eventType() },
    { EventType: eventType({ EventVariables: [variable({ DataType: 'INTEGER' })] }) },
    { EventType: eventType({ EventVariables: [variable({ Description: 'new' })] }) }
  ),
  fsx('LUSTRE')(
    'LustreConfiguration',
    'EFA switched',
    { LustreConfiguration: { DeploymentType: 'PERSISTENT_2', EfaEnabled: true, PerUnitStorageThroughput: 125 } },
    { LustreConfiguration: { DeploymentType: 'PERSISTENT_2', EfaEnabled: false, PerUnitStorageThroughput: 125 } },
    { LustreConfiguration: { DeploymentType: 'PERSISTENT_2', EfaEnabled: 'true', PerUnitStorageThroughput: 250 } },
    { nearBefore: { LustreConfiguration: { DeploymentType: 'PERSISTENT_2', EfaEnabled: 'true', PerUnitStorageThroughput: 125 } } }
  ),
  ...(
    [
      ['WINDOWS', 'WindowsConfiguration', { ThroughputCapacity: 32, CopyTagsToBackups: true }, { Aliases: ['a.example.com'] }],
      ['ONTAP', 'OntapConfiguration', { ThroughputCapacity: 128, DeploymentType: 'MULTI_AZ_1' }, {}],
      ['OPENZFS', 'OpenZFSConfiguration', { ThroughputCapacity: 160, DeploymentType: 'MULTI_AZ_1' }, { Options: ['DELETE_CHILD_VOLUMES_AND_SNAPSHOTS'] }],
    ] as const
  ).map(([kind, property, block, exempt]) =>
    fsx(kind)(
      property,
      'removed with a fixed member',
      { [property]: block },
      {},
      { [property]: { ...block, ThroughputCapacity: 512, ...exempt } }
    )
  ),
  row('AWS::GameLift::GameServerGroup', { RoleArn: 'r', LaunchTemplate: { LaunchTemplateId: 'lt-1' }, InstanceDefinitions: [{ InstanceType: 'c5.large' }, { InstanceType: 'c5.xlarge' }] }, 'arn:aws:gamelift:us-east-1:123456789012:gameservergroup/one')(
    'GameServerGroupName',
    'renamed',
    { GameServerGroupName: 'one' },
    { GameServerGroupName: 'two' },
    { GameServerGroupName: 'one', BalancingStrategy: 'SPOT_ONLY' }
  ),
  row('AWS::Glue::SecurityConfiguration', { Name: 'n' }, 'n')(
    'EncryptionConfiguration',
    'changed',
    { EncryptionConfiguration: { S3Encryptions: [{ S3EncryptionMode: 'SSE-S3' }] } },
    { EncryptionConfiguration: { S3Encryptions: [{ S3EncryptionMode: 'DISABLED' }] } },
    { EncryptionConfiguration: { S3Encryptions: [{ S3EncryptionMode: 'SSE-S3' }] } }
  ),
  ...DESTINATIONS.map((property) => {
    const next = property === 'SplunkDestinationConfiguration' ? 'HttpEndpointDestinationConfiguration' : 'SplunkDestinationConfiguration';
    return row(FIREHOSE, { DeliveryStreamName: 'n' }, 'n')(property, 'switched', { [property]: S3 }, { [next]: S3 }, { [property]: { ...S3, Prefix: 'p' } });
  }),
  esm('Queues', 'changed', { Queues: ['one'] }, { Queues: ['two'] }, { Queues: ['one'], BatchSize: 5 }),
  esm('Topics', 'changed', { Topics: ['one'] }, { Topics: ['two'] }, { Topics: ['one'], BatchSize: 5 }),
  esm('Topics', 'removed', { Topics: ['one'] }, {}, { Topics: ['one'], BatchSize: 5 }),
  esm('AmazonManagedKafkaEventSourceConfig', 'removed', { AmazonManagedKafkaEventSourceConfig: { ConsumerGroupId: 'g' } }, {}, {}, {
    nearBefore: { AmazonManagedKafkaEventSourceConfig: { SchemaRegistryConfig: { SchemaRegistryURI: 'u' } } },
  }),
  esm(SELF, 'removed', { [SELF]: { ConsumerGroupId: 'g' } }, {}, { [SELF]: { ConsumerGroupId: 'g' }, BatchSize: 5 }),
  esm(SELF, 'mode changed', { [SELF]: { ConsumptionMode: 'Queue' } }, { [SELF]: { ConsumptionMode: 'Stream' } }, { [SELF]: {} }),
  row('AWS::RDS::DBProxyEndpoint', { DBProxyName: 'p', DBProxyEndpointName: 'e', VpcSubnetIds: ['a'] }, 'e')(
    'TargetRole',
    'removed',
    { TargetRole: 'READ_ONLY' },
    {},
    { TargetRole: 'READ_ONLY', VpcSecurityGroupIds: ['sg-1'] }
  ),
  row('AWS::Scheduler::Schedule', { Name: 'n', ScheduleExpression: 'rate(1 day)', FlexibleTimeWindow: { Mode: 'OFF' }, Target: { Arn: 'a', RoleArn: 'r' } }, 'n')(
    'GroupName',
    'moved',
    { GroupName: 'one' },
    { GroupName: 'two' },
    { GroupName: 'one', State: 'DISABLED' }
  ),
];
