import { DESTINATIONS, DETECTOR, ESM, FIREHOSE, FSX, INSTANCE, INTEGRATION, NAT, S3, SUBNET, eventType, rule, type Bag } from './_refused-update-cases-9117.js';

export interface Seed {
  readonly physicalId?: string;
  /** Unchanged properties an update needs to get past the provider's input checks. */
  readonly bases?: readonly Bag[];
  /** Two valid values of a property whose shape the sweep cannot guess. */
  readonly values?: Readonly<Record<string, readonly [unknown, unknown]>>;
}

const zones = (id: string) => [{ AvailabilityZone: 'us-east-1a', AllocationIds: [id] }];
const api = (rest: Bag = {}): Seed => ({ bases: [{ ApiId: 'api-1', ...rest }] });

export const SEEDS: Readonly<Record<string, Seed>> = {
  'AWS::ApiGatewayV2::Authorizer': api(),
  [INTEGRATION]: api({ IntegrationType: 'AWS_PROXY' }),
  'AWS::ApiGatewayV2::Route': api(),
  'AWS::ApiGatewayV2::Stage': api({ StageName: 's' }),
  'AWS::AppSync::ApiKey': { physicalId: 'api-1|key-1', bases: [{ ApiId: 'api-1' }] },
  'AWS::AppSync::DataSource': { physicalId: 'api-1|source', bases: [{ ApiId: 'api-1', Name: 'source', Type: 'NONE' }] },
  'AWS::AppSync::Resolver': {
    physicalId: 'api-1|Query|get',
    bases: [{ ApiId: 'api-1', TypeName: 'Query', FieldName: 'get' }],
  },
  'AWS::AutoScaling::AutoScalingGroup': {
    values: {
      MetricsCollection: ['1Minute', '5Minute'].map((Granularity) => [{ Granularity }]) as [unknown, unknown],
      NotificationConfigurations: ['one', 'two'].map((TopicARN) => [
        { TopicARN, NotificationTypes: ['autoscaling:EC2_INSTANCE_LAUNCH'] },
      ]) as [unknown, unknown],
    },
  },
  [INSTANCE]: {
    physicalId: 'i-0123456789abcdef0',
    values: { PrivateDnsNameOptions: [{ HostnameType: 'resource-name' }, { HostnameType: 'ip-name' }] },
  },
  [NAT]: { physicalId: 'nat-1', bases: [{ SubnetId: 'subnet-1' }], values: { AvailabilityZoneAddresses: [zones('eipalloc-1'), zones('eipalloc-2')] } },
  'AWS::EC2::NetworkAclEntry': {
    physicalId: 'acl-1|100|false',
    bases: [{ NetworkAclId: 'acl-1', RuleNumber: 100, Egress: false, Protocol: 6, RuleAction: 'allow', CidrBlock: '10.0.0.0/8' }],
  },
  [SUBNET]: {
    physicalId: 'subnet-1',
    bases: [{ VpcId: 'vpc-1', CidrBlock: '10.0.0.0/24' }, { VpcId: 'vpc-1', Ipv6Native: true }],
    values: { Ipv6CidrBlock: ['2001:db8::/64', '2001:db8:0:1::/64'] },
  },
  'AWS::EC2::VPCGatewayAttachment': {
    physicalId: 'igw-1|vpc-1',
    bases: [
      { VpcId: 'vpc-1', InternetGatewayId: 'igw-1' },
      { VpcId: 'vpc-1', VpnGatewayId: 'vgw-1' },
    ],
  },
  'AWS::EMR::InstanceFleetConfig': { physicalId: 'if-1', bases: [{ ClusterId: 'j-1', InstanceFleetType: 'TASK' }] },
  'AWS::EMR::InstanceGroupConfig': { physicalId: 'ig-1', bases: [{ JobFlowId: 'j-1', InstanceCount: 1 }] },
  [DETECTOR]: {
    physicalId: 'arn:aws:frauddetector:us-east-1:123456789012:detector/d',
    bases: [{ DetectorId: 'd', Rules: [rule], EventType: eventType() }],
    values: {
      EventType: [eventType(), eventType({ Name: 'f' })],
      Rules: [[rule], [{ ...rule, Expression: '$x > 2' }]],
      DetectorVersionStatus: ['ACTIVE', 'DRAFT'],
    },
  },
  'AWS::GameLift::GameServerGroup': {
    physicalId: 'arn:aws:gamelift:us-east-1:123456789012:gameservergroup/one',
    bases: [{ RoleArn: 'r', GameServerGroupName: 'one' }],
  },
  'AWS::Glue::Connection': { bases: [{ ConnectionInput: { Name: 'p', ConnectionType: 'NETWORK' } }] },
  'AWS::Glue::Database': { bases: [{ DatabaseInput: { Name: 'p' } }] },
  'AWS::Glue::Table': { physicalId: 'd|t', bases: [{ DatabaseName: 'd', TableInput: { Name: 't' } }], values: { TableInput: [{ Description: 'x' }, { Name: 't2' }] } },
  [FIREHOSE]: {
    bases: [
      { HttpEndpointDestinationConfiguration: { EndpointConfiguration: { Url: 'https://example.com' } } },
      { IcebergDestinationConfiguration: { RoleARN: 'r' } },
    ],
    values: Object.fromEntries(
      DESTINATIONS.map((name) => [name, [S3, { ...S3, Prefix: 'p' }]])
    ) as unknown as Seed['values'],
  },
  [FSX]: {
    values: {
      WindowsConfiguration: [{ ThroughputCapacity: 32, CopyTagsToBackups: true }, { ThroughputCapacity: 64, CopyTagsToBackups: true }],
      OpenZFSConfiguration: [{ ThroughputCapacity: 160, DeploymentType: 'MULTI_AZ_1' }, { ThroughputCapacity: 320, DeploymentType: 'MULTI_AZ_1' }],
    },
  },
  [ESM]: { physicalId: '11111111-2222-3333-4444-555555555555' },
  'AWS::RDS::DBProxyTargetGroup': { bases: [{ DBProxyName: 'proxy', TargetGroupName: 'default' }] },
  'AWS::Scheduler::Schedule': {
    bases: [
      {
        Name: 'p',
        ScheduleExpression: 'rate(1 day)',
        FlexibleTimeWindow: { Mode: 'OFF' },
        Target: { Arn: 'a', RoleArn: 'r' },
      },
    ],
  },
};
