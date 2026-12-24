import { REFUSED_IN_PLACE_UPDATES } from '../../../src/deployment/refused-in-place-update-rows.js';

/** A change of the property; `undefined` on one side adds or removes it. */
export type Planned = readonly [property: string, before?: unknown, after?: unknown];

export type Verdict =
  /** The diff replaces the resource for each change, so `update()` is never asked. */
  | { readonly type: string | readonly string[]; readonly replaced: readonly Planned[] }
  /** As above for every property of the type's schema but these. */
  | { readonly type: string; readonly replacedExcept: readonly string[] }
  /** `<type>#<property>` rows of the table; `replaced` names the keys the diff replaces for. */
  | { readonly rows: readonly string[]; readonly type?: string; readonly replaced?: readonly Planned[] }
  /** What the plan would need and does not have. */
  | { readonly undecidable: string };

const API = 'AWS::ApiGatewayV2::';
const REVERT = 'only a drift --revert or a rollback reaches it, never a deploy';
const LIVE = 'compares with a live read';

const on = (type: string | readonly string[], ...replaced: Array<string | Planned>): Verdict => ({
  type,
  replaced: replaced.map((entry): Planned => (typeof entry === 'string' ? [entry] : entry)),
});
const rows = (...list: string[]): Verdict => ({ rows: list });
const no = (undecidable: string): Verdict => ({ undecidable });

/** One verdict per refusal, in source order. */
export const VERDICTS: Readonly<Record<string, readonly Verdict[]>> = {
  'providers/apigatewayv2/api.ts#updateApiInPlace': [on(`${API}Api`, 'ProtocolType')],
  'providers/apigatewayv2/authorizer.ts#updateAuthorizer': [on(`${API}Authorizer`, 'ApiId')],
  'providers/apigatewayv2/core.ts#update': [no('a type the provider does not know, never registered')],
  'providers/apigatewayv2/integration.ts#updateIntegration': [on(`${API}Integration`, 'ApiId')],
  'providers/apigatewayv2/route.ts#updateRoute': [on(`${API}Route`, 'ApiId')],
  'providers/apigatewayv2/stage.ts#updateStage': [on(`${API}Stage`, 'ApiId'), on(`${API}Stage`, 'StageName')],
  'providers/appsync/create-update.ts#updateGraphQLApi': [
    rows('AWS::AppSync::GraphQLApi#ApiType', 'AWS::AppSync::GraphQLApi#Visibility'),
  ],
  'providers/appsync/update-children.ts#updateGraphQLSchema': [rows('AWS::AppSync::GraphQLSchema#ApiId')],
  'providers/appsync/update-children.ts#updateDataSource': [on('AWS::AppSync::DataSource', 'ApiId', 'Name')],
  'providers/appsync/update-children.ts#updateResolver': [
    on('AWS::AppSync::Resolver', 'ApiId', 'TypeName', 'FieldName'),
  ],
  'providers/appsync/update-children.ts#updateApiKey': [on('AWS::AppSync::ApiKey', 'ApiId')],
  'providers/asg/update.ts#update': [on('AWS::AutoScaling::AutoScalingGroup', 'AutoScalingGroupName')],
  'providers/cognito/update.ts#update': [
    rows(
      'AWS::Cognito::UserPool#UsernameAttributes',
      'AWS::Cognito::UserPool#AliasAttributes',
      'AWS::Cognito::UserPool#UsernameConfiguration'
    ),
    rows('AWS::Cognito::UserPool#Schema'),
  ],
  'providers/dlm-lifecycle-policy-provider.ts#update': [
    { ...rows('AWS::DLM::LifecyclePolicy#DefaultPolicy'), type: 'AWS::DLM::LifecyclePolicy', replaced: [['PolicyClass']] },
  ],
  'providers/dynamodb-globaltable/update.ts#updateInScope': [
    on('AWS::DynamoDB::GlobalTable', 'TableName'),
    rows('AWS::DynamoDB::GlobalTable#KeySchema'),
    rows('AWS::DynamoDB::GlobalTable#LocalSecondaryIndexes'),
  ],
  'providers/ec2-transit-gateway-metering-policy-provider.ts#update': [
    on('AWS::EC2::TransitGatewayMeteringPolicy', 'TransitGatewayId'),
  ],
  'providers/ec2-vpc-endpoint-provider.ts#update': [
    on('AWS::EC2::VPCEndpoint', 'ServiceName', 'VpcId', 'VpcEndpointType'),
  ],
  'providers/ec2/dispatch.ts#applyUpdate': [
    on('AWS::EC2::SubnetNetworkAclAssociation', 'SubnetId', 'NetworkAclId'),
  ],
  'providers/ec2/gateway-attachment.ts#updateVpcGatewayAttachment': [on('AWS::EC2::VPCGatewayAttachment', 'VpcId')],
  'providers/ec2/igw-eip.ts#updateTagsOnly': [on('AWS::EC2::NetworkAcl', 'VpcId')],
  'providers/ec2/instance-apply.ts#planPrivateDnsNameOptions': [
    on('AWS::EC2::Instance', ['PrivateDnsNameOptions', { HostnameType: 'resource-name' }, undefined]),
  ],
  'providers/ec2/instance-apply.ts#prepareInstanceMemberUpdates': [no(LIVE), no(LIVE)],
  'providers/ec2/instance-update.ts#planInstanceMemberUpdates': [
    on(
      'AWS::EC2::Instance',
      ['CpuOptions', { CoreCount: 1 }, { CoreCount: 2 }],
      ['HibernationOptions', { Configured: true }, { Configured: false }],
      'PlacementGroupName',
      'PrivateIpAddress',
      ['Ipv6AddressCount', 1, 2],
      ['Ipv6Addresses', [{ Ipv6Address: '::1' }], [{ Ipv6Address: '::2' }]],
      ['LaunchTemplate', { LaunchTemplateId: 'a', Version: '1' }, { LaunchTemplateId: 'b', Version: '1' }],
      ['LicenseSpecifications', [{ LicenseConfigurationArn: 'a' }], [{ LicenseConfigurationArn: 'b' }]],
      ['EnclaveOptions', { Enabled: true }, { Enabled: false }],
      'HostResourceGroupArn',
      'AvailabilityZoneId',
      ['NetworkInterfaces', [{ DeviceIndex: '0', SubnetId: 'a' }], [{ DeviceIndex: '0', SubnetId: 'b' }]]
    ),
    rows('AWS::EC2::Instance#Tenancy'),
    on('AWS::EC2::Instance', ['Tenancy', 'dedicated', 'default'], ['Tenancy', 'default', 'dedicated'], ['Tenancy', 'dedicated', undefined]),
    on('AWS::EC2::Instance', ['SecurityGroups', ['a'], ['b']]),
  ],
  'providers/ec2/nat-gateway.ts#updateNatGateway': [
    on('AWS::EC2::NatGateway', 'SubnetId', 'ConnectivityType', 'AllocationId', 'PrivateIpAddress', 'AvailabilityMode', 'VpcId'),
    rows(
      'AWS::EC2::NatGateway#SecondaryAllocationIds',
      'AWS::EC2::NatGateway#SecondaryPrivateIpAddresses',
      'AWS::EC2::NatGateway#SecondaryPrivateIpAddressCount'
    ),
    on('AWS::EC2::NatGateway', [
      'AvailabilityZoneAddresses',
      undefined,
      [{ AvailabilityZone: 'us-east-1a', AllocationIds: ['a'] }],
    ]),
  ],
  'providers/ec2/network-acl.ts#updateNetworkAclEntry': [
    on('AWS::EC2::NetworkAclEntry', 'NetworkAclId', ['RuleNumber', 1, 2], ['Egress', true, false]),
  ],
  'providers/ec2/route.ts#updateSubnetRouteTableAssociation': [
    on('AWS::EC2::SubnetRouteTableAssociation', 'SubnetId', 'RouteTableId'),
  ],
  'providers/ec2/security-group.ts#updateSecurityGroup': [no(REVERT), no(REVERT)],
  'providers/ec2/sg-revert-guard.ts#refuseCcGroupRevertChangingRules': [no(REVERT)],
  'providers/ec2/subnet.ts#updateSubnetInPlace': [
    on('AWS::EC2::Subnet', 'VpcId', 'CidrBlock', 'AvailabilityZone', 'AvailabilityZoneId', 'Ipv4IpamPoolId', 'Ipv6IpamPoolId', ['Ipv4NetmaskLength', 24, 25], ['Ipv6NetmaskLength', 56, 60]),
    on('AWS::EC2::Subnet', ['Ipv6Native', true, false], ['Ipv6Native', undefined, true]),
    rows('AWS::EC2::Subnet#Ipv6CidrBlock'),
  ],
  'providers/ec2/vpc.ts#updateVpcInPlace': [
    on('AWS::EC2::VPC', ['InstanceTenancy', 'default', 'dedicated']),
    on('AWS::EC2::VPC', 'CidrBlock', 'Ipv4IpamPoolId', ['Ipv4NetmaskLength', 24, 25]),
  ],
  'providers/ecs/cluster-task-definition.ts#updateTaskDefinition': [
    { ...rows('AWS::ECS::TaskDefinition#TrustedExecutionConfiguration'), type: 'AWS::ECS::TaskDefinition', replacedExcept: ['Tags', 'TrustedExecutionConfiguration'] } as Verdict,
  ],
  'providers/ecs/service-update.ts#updateServiceInPlace': [
    no(REVERT),
    no(REVERT),
    on('AWS::ECS::Service', ['LaunchType', 'EC2', 'FARGATE']),
    no(REVERT),
  ],
  'providers/efs/access-point.ts#updateAccessPoint': [
    { type: 'AWS::EFS::AccessPoint', replacedExcept: ['AccessPointTags'] },
  ],
  'providers/efs/file-system.ts#updateFileSystem': [
    on('AWS::EFS::FileSystem', ['Encrypted', true, false], 'KmsKeyId', 'PerformanceMode', 'AvailabilityZoneName'),
  ],
  'providers/elbv2/load-balancer-update.ts#updateLoadBalancer': [
    on('AWS::ElasticLoadBalancingV2::LoadBalancer', 'Name', 'Type', 'Scheme'),
  ],
  'providers/elbv2/target-group.ts#updateTargetGroup': [
    {
      ...rows('AWS::ElasticLoadBalancingV2::TargetGroup#TargetControlPort'),
      type: 'AWS::ElasticLoadBalancingV2::TargetGroup',
      replaced: [['IpAddressType'], ['QuicCidEncryptionEnabled', true, false]],
    },
  ],
  'providers/emr-cluster/update.ts#update': [
    {
      ...rows('AWS::EMR::Cluster#Instances'),
      type: 'AWS::EMR::Cluster',
      replaced: [['Instances', { Ec2SubnetId: 'a' }, { Ec2SubnetId: 'b' }]],
    },
    {
      type: 'AWS::EMR::Cluster',
      replacedExcept: ['Instances', 'Tags', 'VisibleToAllUsers', 'StepConcurrencyLevel', 'ManagedScalingPolicy', 'AutoTerminationPolicy'],
    },
    rows('AWS::EMR::Cluster#Instances'),
    rows('AWS::EMR::Cluster#Instances'),
    no(LIVE),
  ],
  'providers/emr-instance-fleet-config/update.ts#update': [
    {
      type: 'AWS::EMR::InstanceFleetConfig',
      replacedExcept: ['TargetOnDemandCapacity', 'TargetSpotCapacity', 'ResizeSpecifications', 'InstanceTypeConfigs'],
    },
    no('a capacity that is not a number, which the scalar conversion before the plan refuses'),
  ],
  'providers/emr-instance-group-config-provider.ts#update': [
    { type: 'AWS::EMR::InstanceGroupConfig', replacedExcept: ['InstanceCount', 'AutoScalingPolicy'] },
  ],
  'providers/firehose/update.ts#applyUpdate': [
    rows(
      ...REFUSED_IN_PLACE_UPDATES.get('AWS::KinesisFirehose::DeliveryStream')!.map(
        ({ property }) => `AWS::KinesisFirehose::DeliveryStream#${property}`
      )
    ),
    on(
      'AWS::KinesisFirehose::DeliveryStream',
      'DeliveryStreamType',
      ['KinesisStreamSourceConfiguration', { RoleARN: 'a' }, { RoleARN: 'b' }],
      ['MSKSourceConfiguration', { TopicName: 'a' }, { TopicName: 'b' }],
      ['DirectPutSourceConfiguration', { ThroughputHintInMBs: 1 }, { ThroughputHintInMBs: 2 }]
    ),
  ],
  'providers/frauddetector-detector-provider.ts#update': [
    on('AWS::FraudDetector::Detector', 'DetectorId'),
    rows('AWS::FraudDetector::Detector#EventType'),
    no(LIVE),
    no('entries a failed update added, known only to the live event type'),
  ],
  'providers/fsx-filesystem/update.ts#update': [
    on('AWS::FSx::FileSystem', 'FileSystemType', ['SubnetIds', ['a'], ['b']], ['SecurityGroupIds', ['a'], ['b']], 'KmsKeyId', 'BackupId'),
  ],
  'providers/fsx-filesystem/variant-diff.ts#computeVariantConfigDiff': [
    {
      ...rows(
        'AWS::FSx::FileSystem#LustreConfiguration',
        'AWS::FSx::FileSystem#WindowsConfiguration',
        'AWS::FSx::FileSystem#OntapConfiguration',
        'AWS::FSx::FileSystem#OpenZFSConfiguration'
      ),
      type: 'AWS::FSx::FileSystem',
      replaced: [
        ['LustreConfiguration', { DeploymentType: 'a' }, { DeploymentType: 'b' }],
        ['WindowsConfiguration', { ActiveDirectoryId: 'a' }, { ActiveDirectoryId: 'b' }],
        ['OntapConfiguration', { PreferredSubnetId: 'a' }, { PreferredSubnetId: 'b' }],
        ['OpenZFSConfiguration', { RootVolumeConfiguration: { ReadOnly: true } }, { RootVolumeConfiguration: { ReadOnly: false } }],
      ],
    },
  ],
  'providers/gamelift-game-server-group-provider.ts#update': [rows('AWS::GameLift::GameServerGroup#GameServerGroupName')],
  'providers/glue/connection.ts#connectionUpdate': [
    on('AWS::Glue::Connection', ['ConnectionInput', { Name: 'a' }, { Name: 'b' }]),
    on('AWS::Glue::Connection', 'CatalogId'),
  ],
  'providers/glue/database.ts#updateDatabase': [
    rows('AWS::Glue::Database#DatabaseInput'),
    rows('AWS::Glue::Database#CatalogId'),
  ],
  'providers/glue/table-write.ts#updateTable': [
    on('AWS::Glue::Table', ['TableInput', { Name: 'a' }, { Name: 'b' }]),
    on('AWS::Glue::Table', 'CatalogId'),
  ],
  'providers/glue/security-configuration.ts#securityConfigurationUpdate': [
    {
      ...rows('AWS::Glue::SecurityConfiguration#EncryptionConfiguration'),
      type: 'AWS::Glue::SecurityConfiguration',
      replaced: [['Name']],
    },
  ],
  'providers/iam-role/update.ts#update': [on('AWS::IAM::Role', ['Path', '/a/', '/b/'])],
  'providers/kinesis-streamconsumer-provider.ts#applyUpdate': [
    on('AWS::Kinesis::StreamConsumer', 'ConsumerName', 'StreamARN'),
  ],
  'providers/kms/key-update.ts#updateKey': [no(LIVE)],
  'providers/lambda-eventsource/update.ts#update': [
    rows('AWS::Lambda::EventSourceMapping#Queues', 'AWS::Lambda::EventSourceMapping#Topics'),
    rows('AWS::Lambda::EventSourceMapping#SelfManagedKafkaEventSourceConfig'),
    rows(
      'AWS::Lambda::EventSourceMapping#SelfManagedKafkaEventSourceConfig',
      'AWS::Lambda::EventSourceMapping#AmazonManagedKafkaEventSourceConfig'
    ),
    no('the record names no consumption mode, so the live one decides'),
  ],
  'providers/lambda-layer-provider.ts#update': [{ type: 'AWS::Lambda::LayerVersion', replacedExcept: [] }],
  'providers/lambda-web-function-revision-provider.ts#update': [
    { type: 'AWS::Lambda::WebFunctionRevision', replacedExcept: [] },
  ],
  'providers/logs-loggroup/update.ts#applyUpdate': [
    on('AWS::Logs::LogGroup', ['LogGroupClass', 'STANDARD', 'INFREQUENT_ACCESS']),
  ],
  'providers/pipes/update.ts#updatePipe': [on('AWS::Pipes::Pipe', 'Name', 'Source')],
  'providers/rds-dbproxy-endpoint-provider.ts#update': [
    {
      ...rows('AWS::RDS::DBProxyEndpoint#TargetRole'),
      type: 'AWS::RDS::DBProxyEndpoint',
      replaced: [['DBProxyName'], ['DBProxyEndpointName'], ['VpcSubnetIds', ['a'], ['b']], ['TargetRole'], ['EndpointNetworkType']],
    },
  ],
  'providers/rds-dbproxy-targetgroup/update.ts#update': [
    on('AWS::RDS::DBProxyTargetGroup', 'DBProxyName', 'TargetGroupName'),
  ],
  'providers/rds-dbproxy/update.ts#update': [
    on('AWS::RDS::DBProxy', 'DBProxyName', 'EngineFamily', ['VpcSubnetIds', ['a'], ['b']], 'EndpointNetworkType', 'TargetConnectionNetworkType'),
  ],
  'providers/rds/instance-update.ts#updateDBInstance': [
    on('AWS::RDS::DBInstance', 'DBSnapshotIdentifier', 'DBClusterSnapshotIdentifier', 'SourceDbiResourceId', 'RestoreTime'),
    no(LIVE),
    no(LIVE),
  ],
  'providers/s3-bucket/update-delete.ts#updateBucket': [
    on('AWS::S3::Bucket', ['BucketName', 'a-bucket', undefined]),
    on('AWS::S3::Bucket', 'BucketName'),
  ],
  'providers/s3-vectors-provider.ts#updateVectorBucket': [
    on('AWS::S3Vectors::VectorBucket', 'VectorBucketName', ['EncryptionConfiguration', { SseType: 'a' }, { SseType: 'b' }]),
  ],
  'providers/scheduler-schedule/update.ts#update': [rows('AWS::Scheduler::Schedule#GroupName')],
  'revert-no-replace.ts#revertReplacementRefusal': [no(REVERT)],
};

/** Every type whose provider can refuse an update the plan might have foreseen. */
export const REFUSING_TYPES: readonly string[] = [
  ...new Set(
    Object.values(VERDICTS)
      .flat()
      .flatMap((verdict) => [
        ...('type' in verdict ? [verdict.type ?? []].flat() : []),
        ...('rows' in verdict ? verdict.rows.map((name) => name.split('#')[0]!) : []),
      ])
  ),
].sort();
