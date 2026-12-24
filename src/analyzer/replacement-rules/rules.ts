import type { ReplacementRulesRegistry } from '../replacement-rules.js';
import type { ConditionalReplacement } from './types.js';
import { batchComputeResourcesChangeReplaces } from './batch-compute-environment.js';
import {
  vpcInstanceTenancyChangeReplaces,
  instanceSecurityGroupIdsChangeReplaces,
  instanceTenancyChangeReplaces,
  instancePrivateDnsNameOptionsChangeReplaces,
  instanceBlockDeviceMappingsChangeReplaces,
  durableConfigPresenceToggled,
  workloadIdentityTemplatePresenceToggled,
  eventInvokeConfigFunctionChanged,
  attributeTypeChangedForSharedAttribute,
  dynamoDbLocalSecondaryIndexesRemoved,
  logGroupClassChanged,
  nameCleared,
  budgetNameChanged,
  iamRolePathChanged,
  glueTableNameChanged,
  natZoneAddressesAddedToAutomaticGateway,
  ecsServiceLaunchTypeSetOrChanged,
  elastiCacheAzModeRemovedFromSingleAz,
  emrClusterInstancesReplaced,
  dbClusterEngineChangeReplaces,
  dbInstanceEngineChangeReplaces,
  elastiCachePreferredAvailabilityZonesReplaced,
  recordSetGroupRecordZoneChanged,
  route53ZoneReferenceChanged,
  ssmDocumentChangeReplaces,
  thingGroupKindChanged,
  thingTypeReplacingMemberChanged,
  networkFirewallVpcEndpointVpcChanged,
} from './predicates.js';
import {
  dbClusterGlobalClusterChangeReplaces,
  dbInstanceAvailabilityZoneChangeReplaces,
  dbInstancePerformanceInsightsKmsKeyChangeReplaces,
  dbInstanceReplicaSourceChangeReplaces,
  dbInstanceRestoreInputChangeReplaces,
  dbInstanceUseLatestRestorableTimeChangeReplaces,
} from './rds-immutability.js';

/**
 * Entries here override the registry schema; a predicate, or an entry disagreeing with the schema
 * or service spec, needs evidence in ./evidence.ts.
 */
export function initializeRules(this: ReplacementRulesRegistry): void {
  this.rules.set('AWS::S3::Bucket', {
    replacementProperties: new Set(['BucketName', 'BucketNamePrefix', 'BucketNamespace']),
    updateableProperties: new Set([
      'AbacStatus',
      'MetadataConfiguration',
      'Tags',
      'VersioningConfiguration',
      'LifecycleConfiguration',
      'PublicAccessBlockConfiguration',
      'BucketEncryption',
      'LoggingConfiguration',
      'WebsiteConfiguration',
      'CorsConfiguration',
      'NotificationConfiguration',
    ]),
  });

  this.rules.set('AWS::Lambda::Function', {
    replacementProperties: new Set(['FunctionName', 'TenancyConfig']),
    updateableProperties: new Set([
      'Code',
      'Handler',
      'Runtime',
      'Description',
      'Timeout',
      'MemorySize',
      'Role',
      'Environment',
      'Tags',
      'VpcConfig',
      'DeadLetterConfig',
      'TracingConfig',
      'Layers',
      'FileSystemConfigs',
      'Architectures',
      'CodeSigningConfigArn',
      'RuntimeManagementConfig',
    ]),
    conditionalReplacements: new Map([['DurableConfig', durableConfigPresenceToggled]]),
  });

  this.rules.set('AWS::BedrockAgentCore::Runtime', {
    replacementProperties: new Set(),
    conditionalReplacements: new Map([
      ['WorkloadIdentityTemplateArn', workloadIdentityTemplatePresenceToggled],
    ]),
  });

  this.rules.set('AWS::Lambda::LayerVersion', {
    replacementProperties: new Set([
      'Content',
      'LayerName',
      'Description',
      'CompatibleRuntimes',
      'CompatibleArchitectures',
      'LicenseInfo',
    ]),
  });

  this.rules.set('AWS::Lambda::Version', {
    replacementProperties: new Set([
      'CodeSha256',
      'Description',
      'FunctionName',
      'ProvisionedConcurrencyConfig',
      'RuntimePolicy',
    ]),
  });

  // Keep listed: AWS Emulator's DescribeType returns no createOnlyProperties, so a rename would
  // update the old alias in place.
  this.rules.set('AWS::Lambda::Alias', {
    replacementProperties: new Set(['FunctionName', 'Name']),
  });

  // A FunctionName re-spelled (name <-> ARN) must not replace: the new config would be Put and
  // then deleted.
  this.rules.set('AWS::Lambda::EventInvokeConfig', {
    replacementProperties: new Set(['Qualifier']),
    conditionalReplacements: new Map([['FunctionName', eventInvokeConfigFunctionChanged]]),
    updateableProperties: new Set([
      'MaximumEventAgeInSeconds',
      'MaximumRetryAttempts',
      'DestinationConfig',
    ]),
  });

  this.rules.set('AWS::Batch::ComputeEnvironment', {
    replacementProperties: new Set(),
    conditionalReplacements: new Map([['ComputeResources', batchComputeResourcesChangeReplaces]]),
  });

  this.rules.set('AWS::DynamoDB::GlobalTable', {
    replacementProperties: new Set(),
    conditionalReplacements: new Map([
      ['LocalSecondaryIndexes', dynamoDbLocalSecondaryIndexesRemoved],
    ]),
  });

  this.rules.set('AWS::DynamoDB::Table', {
    replacementProperties: new Set(['TableName', 'KeySchema']),
    updateableProperties: new Set([
      'BillingMode',
      'ProvisionedThroughput',
      'GlobalSecondaryIndexes',
      'StreamSpecification',
      'SSESpecification',
      'Tags',
      'TimeToLiveSpecification',
      'PointInTimeRecoverySpecification',
    ]),
    conditionalReplacements: new Map([
      ['AttributeDefinitions', attributeTypeChangedForSharedAttribute],
      // Only removing the indexes replaces; CloudFormation fails an add or change without
      // replacing.
      ['LocalSecondaryIndexes', dynamoDbLocalSecondaryIndexesRemoved],
    ]),
  });

  this.rules.set('AWS::SQS::Queue', {
    replacementProperties: new Set(['QueueName', 'FifoQueue']),
    updateableProperties: new Set([
      'DelaySeconds',
      'MaximumMessageSize',
      'MessageRetentionPeriod',
      'ReceiveMessageWaitTimeSeconds',
      'VisibilityTimeout',
      'RedrivePolicy',
      'Tags',
      'ContentBasedDeduplication',
    ]),
  });

  this.rules.set('AWS::IAM::Role', {
    replacementProperties: new Set(['RoleName']),
    updateableProperties: new Set([
      'AssumeRolePolicyDocument',
      'Description',
      'ManagedPolicyArns',
      'MaxSessionDuration',
      'MaxSigninSessionDuration',
      'PermissionsBoundary',
      'Policies',
      'Tags',
    ]),
    conditionalReplacements: new Map([['Path', iamRolePathChanged]]),
  });

  this.rules.set('AWS::SNS::Topic', {
    replacementProperties: new Set(['TopicName']),
    updateableProperties: new Set(['DisplayName', 'Subscription', 'KmsMasterKeyId', 'Tags']),
  });

  this.rules.set('AWS::CodeCommit::Repository', {
    replacementProperties: new Set([]),
    updateableProperties: new Set([
      // CloudFormation renames a repository in place; replacing on RepositoryName would delete it
      // and its git history.
      'RepositoryName',
      'RepositoryDescription',
      'KmsKeyId',
      'Tags',
    ]),
  });

  this.rules.set('AWS::ECR::Repository', {
    replacementProperties: new Set(['RepositoryName']),
    updateableProperties: new Set([
      'ImageScanningConfiguration',
      'ImageTagMutability',
      'LifecyclePolicy',
      'RepositoryPolicyText',
      'Tags',
    ]),
  });

  this.rules.set('AWS::Logs::LogGroup', {
    replacementProperties: new Set(['LogGroupName']),
    updateableProperties: new Set(['RetentionInDays', 'KmsKeyId']),
    conditionalReplacements: new Map([['LogGroupClass', logGroupClassChanged]]),
  });

  this.rules.set('AWS::Kinesis::Stream', {
    replacementProperties: new Set(['Name']),
    updateableProperties: new Set([
      'RetentionPeriodHours',
      'ShardCount',
      'StreamModeDetails',
      'StreamEncryption',
      'Tags',
    ]),
  });

  this.rules.set('AWS::SecretsManager::Secret', {
    replacementProperties: new Set(['Name']),
    updateableProperties: new Set([
      'Description',
      'KmsKeyId',
      'SecretString',
      'GenerateSecretString',
      'ReplicaRegions',
      'Tags',
    ]),
  });

  this.rules.set('AWS::StepFunctions::StateMachine', {
    replacementProperties: new Set(['StateMachineName', 'StateMachineType']),
    updateableProperties: new Set([
      'DefinitionString',
      'DefinitionS3Location',
      'Definition',
      'DefinitionSubstitutions',
      'RoleArn',
      'LoggingConfiguration',
      'TracingConfiguration',
      'Tags',
      'EncryptionConfiguration',
    ]),
  });

  this.rules.set('AWS::Events::Rule', {
    replacementProperties: new Set(['Name', 'EventBusName']),
    updateableProperties: new Set([
      'ScheduleExpression',
      'EventPattern',
      'State',
      'Description',
      'Targets',
      'RoleArn',
    ]),
  });

  this.rules.set('AWS::SSM::Parameter', {
    replacementProperties: new Set(['Name']),
    updateableProperties: new Set([
      'Value',
      'Description',
      'Type',
      'Tier',
      'AllowedPattern',
      'Policies',
      'DataType',
      'Tags',
    ]),
  });

  this.rules.set('AWS::SSM::Document', {
    replacementProperties: new Set(['Name', 'DocumentType']),
    conditionalReplacements: new Map(
      ['Content', 'Attachments', 'DocumentFormat', 'Requires', 'TargetType', 'VersionName'].map(
        (prop): [string, ConditionalReplacement] => [prop, ssmDocumentChangeReplaces]
      )
    ),
  });

  // NotificationsWithSubscribers is createOnly in CloudFormation, but the provider reconciles it
  // in place.
  this.rules.set('AWS::Budgets::Budget', {
    replacementProperties: new Set<string>(),
    updateableProperties: new Set(['NotificationsWithSubscribers', 'ResourceTags']),
    conditionalReplacements: new Map([['Budget', budgetNameChanged]]),
  });

  // No AWS::Glue::Database entry on purpose: CloudFormation fails a DatabaseInput.Name change
  // rather than replacing.
  this.rules.set('AWS::Glue::Table', {
    replacementProperties: new Set<string>(),
    conditionalReplacements: new Map([['TableInput', glueTableNameChanged]]),
  });

  this.rules.set('AWS::IoT::ThingGroup', {
    replacementProperties: new Set<string>(),
    conditionalReplacements: new Map([['QueryString', thingGroupKindChanged]]),
  });

  this.rules.set('AWS::IoT::ThingType', {
    replacementProperties: new Set<string>(),
    conditionalReplacements: new Map([['ThingTypeProperties', thingTypeReplacingMemberChanged]]),
  });

  this.rules.set('AWS::IVS::AdConfiguration', {
    replacementProperties: new Set<string>(),
    conditionalReplacements: new Map([['Name', nameCleared]]),
    replacedWhenEmptied: new Set(['Name']),
  });

  this.rules.set('AWS::NetworkFirewall::Firewall', {
    replacementProperties: new Set<string>(),
    conditionalReplacements: new Map([['VpcEndpoint', networkFirewallVpcEndpointVpcChanged]]),
  });

  // Switching between HostedZoneName and HostedZoneId for the same zone updates in place, so
  // neither may be an unconditional replacement.
  this.rules.set('AWS::Route53::RecordSet', {
    replacementProperties: new Set<string>(),
    conditionalReplacements: new Map([
      ['HostedZoneId', route53ZoneReferenceChanged],
      ['HostedZoneName', route53ZoneReferenceChanged],
    ]),
  });
  this.rules.set('AWS::Route53::RecordSetGroup', {
    replacementProperties: new Set<string>(),
    updateableProperties: new Set(['Comment']),
    conditionalReplacements: new Map([
      ['HostedZoneId', route53ZoneReferenceChanged],
      ['HostedZoneName', route53ZoneReferenceChanged],
      ['RecordSets', recordSetGroupRecordZoneChanged],
    ]),
  });

  this.rules.set('AWS::CloudWatch::Alarm', {
    replacementProperties: new Set(['AlarmName']),
    updateableProperties: new Set([
      'ComparisonOperator',
      'EvaluationPeriods',
      'DatapointsToAlarm',
      'Threshold',
      'TreatMissingData',
      'MetricName',
      'Namespace',
      'Period',
      'Statistic',
      'ExtendedStatistic',
      'Dimensions',
      'Metrics',
      'AlarmDescription',
      'ActionsEnabled',
      'AlarmActions',
      'OKActions',
      'InsufficientDataActions',
      'Unit',
      'EvaluateLowSampleCountPercentile',
      'ThresholdMetricId',
      'Tags',
    ]),
  });

  this.rules.set('AWS::ApiGateway::RestApi', {
    replacementProperties: new Set(),
    updateableProperties: new Set([
      'Name',
      'Description',
      'Version',
      'Body',
      'BodyS3Location',
      'Mode',
      'FailOnWarnings',
      'Parameters',
      'CloneFrom',
      'Policy',
      'EndpointConfiguration',
      'BinaryMediaTypes',
      'MinimumCompressionSize',
      'ApiKeySourceType',
      'DisableExecuteApiEndpoint',
      'SecurityPolicy',
      'EndpointAccessMode',
      'Tags',
    ]),
  });

  // The schema's createOnlyProperties is empty, so list ApiType/Visibility here; Name renames in
  // place.
  this.rules.set('AWS::AppSync::GraphQLApi', {
    replacementProperties: new Set(['ApiType', 'Visibility']),
    updateableProperties: new Set([
      'AuthenticationType',
      'LogConfig',
      'XrayEnabled',
      'Tags',
      'UserPoolConfig',
      'OpenIDConnectConfig',
      'LambdaAuthorizerConfig',
      'AdditionalAuthenticationProviders',
      'EnhancedMetricsConfig',
      'EnvironmentVariables',
      'IntrospectionConfig',
      'QueryDepthLimit',
      'ResolverCountLimit',
      'OwnerContact',
      'MergedApiExecutionRoleArn',
    ]),
  });

  this.rules.set('AWS::RDS::DBProxy', {
    replacementProperties: new Set([
      'DBProxyName',
      'EngineFamily',
      'VpcSubnetIds',
      'EndpointNetworkType',
      'TargetConnectionNetworkType',
    ]),
  });

  this.rules.set('AWS::RDS::DBProxyEndpoint', {
    replacementProperties: new Set([
      'DBProxyName',
      'DBProxyEndpointName',
      'VpcSubnetIds',
      'TargetRole',
      'EndpointNetworkType',
    ]),
  });

  this.rules.set('AWS::S3Tables::Table', {
    replacementProperties: new Set([
      'TableBucketARN',
      'OpenTableFormat',
      'IcebergMetadata',
      'StorageClassConfiguration',
      'WithoutMetadata',
    ]),
  });

  this.rules.set('AWS::RDS::DBProxyTargetGroup', {
    replacementProperties: new Set(['DBProxyName', 'TargetGroupName']),
  });

  this.rules.set('AWS::EC2::VPC', {
    replacementProperties: new Set([
      'CidrBlock',
      'Ipv4IpamPoolId',
      'Ipv4NetmaskLength',
      'VpcEncryptionControl',
    ]),
    conditionalReplacements: new Map([['InstanceTenancy', vpcInstanceTenancyChangeReplaces]]),
  });

  this.rules.set('AWS::RDS::DBCluster', {
    replacementProperties: new Set(),
    conditionalReplacements: new Map<string, ConditionalReplacement>([
      ['Engine', dbClusterEngineChangeReplaces],
      ['GlobalClusterIdentifier', dbClusterGlobalClusterChangeReplaces],
    ]),
  });
  this.rules.set('AWS::RDS::DBInstance', {
    replacementProperties: new Set(),
    conditionalReplacements: new Map<string, ConditionalReplacement>([
      ['Engine', dbInstanceEngineChangeReplaces],
      ['AvailabilityZone', dbInstanceAvailabilityZoneChangeReplaces],
      ['PerformanceInsightsKMSKeyId', dbInstancePerformanceInsightsKmsKeyChangeReplaces],
      ['SourceDBInstanceIdentifier', dbInstanceReplicaSourceChangeReplaces],
      ['SourceDBClusterIdentifier', dbInstanceReplicaSourceChangeReplaces],
      ['DBSnapshotIdentifier', dbInstanceRestoreInputChangeReplaces],
      ['DBClusterSnapshotIdentifier', dbInstanceRestoreInputChangeReplaces],
      ['RestoreTime', dbInstanceRestoreInputChangeReplaces],
      ['SourceDBInstanceAutomatedBackupsArn', dbInstanceRestoreInputChangeReplaces],
      ['SourceDbiResourceId', dbInstanceRestoreInputChangeReplaces],
      ['UseLatestRestorableTime', dbInstanceUseLatestRestorableTimeChangeReplaces],
    ]),
  });

  this.rules.set('AWS::EC2::Subnet', {
    replacementProperties: new Set([
      'VpcId',
      'CidrBlock',
      'AvailabilityZone',
      'AvailabilityZoneId',
      'Ipv4IpamPoolId',
      'Ipv4NetmaskLength',
      'Ipv6IpamPoolId',
      'Ipv6NetmaskLength',
      'Ipv6Native',
    ]),
    updateableProperties: new Set(['MapPublicIpOnLaunch', 'EnableDns64', 'Ipv6CidrBlock', 'Tags']),
  });

  // createOnly properties are listed too: if DescribeType fails, an unlisted change is silently
  // ignored while state records it.
  this.rules.set('AWS::EC2::Instance', {
    replacementProperties: new Set([
      'AvailabilityZone',
      'ImageId',
      'SubnetId',
      'KeyName',
      'NetworkInterfaces',
      'CpuOptions',
      'HibernationOptions',
      'PlacementGroupName',
      'PrivateIpAddress',
      'Ipv6AddressCount',
      'Ipv6Addresses',
      'EnclaveOptions',
      'HostResourceGroupArn',
      'AvailabilityZoneId',
      'SecurityGroups',
    ]),
    updateableProperties: new Set(['EbsOptimized']),
    conditionalReplacements: new Map<string, ConditionalReplacement>([
      ['SecurityGroupIds', instanceSecurityGroupIdsChangeReplaces],
      ['BlockDeviceMappings', instanceBlockDeviceMappingsChangeReplaces],
      ['Tenancy', instanceTenancyChangeReplaces],
      ['PrivateDnsNameOptions', instancePrivateDnsNameOptionsChangeReplaces],
    ]),
  });

  this.rules.set('AWS::EC2::NatGateway', {
    replacementProperties: new Set(),
    conditionalReplacements: new Map([
      ['AvailabilityZoneAddresses', natZoneAddressesAddedToAutomaticGateway],
    ]),
  });

  // Volume schema has no createOnlyProperties; leave unsure ones unlisted (replacing loses data).
  // ACM cannot change ValidationMethod in place.
  this.rules.set('AWS::CertificateManager::Certificate', {
    replacementProperties: new Set(['ValidationMethod']),
  });

  this.rules.set('AWS::EC2::Volume', {
    replacementProperties: new Set([
      'AvailabilityZone',
      'AvailabilityZoneId',
      'Encrypted',
      'KmsKeyId',
      'OutpostArn',
      'SnapshotId',
    ]),
    updateableProperties: new Set([
      'AutoEnableIO',
      'Iops',
      'Size',
      'Throughput',
      'VolumeType',
      'Tags',
    ]),
  });

  this.rules.set('AWS::ECS::TaskDefinition', {
    replacementProperties: new Set([
      'Family',
      'ContainerDefinitions',
      'Cpu',
      'Memory',
      'NetworkMode',
      'RequiresCompatibilities',
      'ExecutionRoleArn',
      'TaskRoleArn',
      'Volumes',
    ]),
  });

  this.rules.set('AWS::ECS::Service', {
    replacementProperties: new Set(),
    conditionalReplacements: new Map([['LaunchType', ecsServiceLaunchTypeSetOrChanged]]),
  });

  this.rules.set('AWS::ElastiCache::CacheCluster', {
    replacementProperties: new Set(),
    conditionalReplacements: new Map<string, ConditionalReplacement>([
      ['AZMode', elastiCacheAzModeRemovedFromSingleAz],
      ['PreferredAvailabilityZones', elastiCachePreferredAvailabilityZonesReplaced],
    ]),
  });

  // Neither the registry schema nor the service spec says so; UpdateRuleGroup takes no Capacity.
  this.rules.set('AWS::WAFv2::RuleGroup', {
    replacementProperties: new Set(['Capacity']),
  });

  this.rules.set('AWS::EMR::Cluster', {
    replacementProperties: new Set(),
    conditionalReplacements: new Map([['Instances', emrClusterInstancesReplaced]]),
  });

  // Replacing a listener deletes its rules, so a ListenerArn change must re-create the rule.
  this.rules.set('AWS::ElasticLoadBalancingV2::ListenerRule', {
    replacementProperties: new Set(['ListenerArn']),
  });

  this.logger.debug(`Initialized replacement rules for ${this.rules.size} resource types`);
}
