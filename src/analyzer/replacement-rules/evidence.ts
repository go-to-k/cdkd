/**
 * Rows are required and checked by replacement-evidence.test.ts; `replace` spec rows also reach
 * deploy via the generated file.
 */

import { DOCS_NOT_SUPPORTED_EVIDENCE } from './evidence-docs-not-supported.ts';
import { FSX_FILE_SYSTEM_EVIDENCE } from './evidence-fsx.ts';
import {
  type ReplacementEvidence,
  cannotProbe,
  conditional,
  nested,
  replace,
  unmeasurable,
  update,
} from './evidence-rows.ts';

export type {
  ReplacementEvidence,
  ReplacementEvidenceKind,
  ReplacementVerdict,
} from './evidence-rows.ts';

const WORKSPACES_ROLE = cannotProbe(
  'WorkSpaces refuses to register a directory unless the account-level role workspaces_DefaultRole exists, and creating that role is an account-level change'
);

export const REPLACEMENT_EVIDENCE: ReadonlyMap<string, ReplacementEvidence> = new Map([
  ['AWS::Lambda::Function#DurableConfig', conditional('cfn-measured', 7038)],
  ['AWS::BedrockAgentCore::Runtime#WorkloadIdentityTemplateArn', conditional('cfn-measured', 7855)],
  ['AWS::NetworkFirewall::Firewall#VpcEndpoint', conditional('cfn-measured', 7617)],
  ['AWS::Lambda::EventInvokeConfig#FunctionName', conditional('deviation', 4118, 7038)],
  ['AWS::DynamoDB::GlobalTable#LocalSecondaryIndexes', conditional('cfn-measured', 5489)],
  ['AWS::DynamoDB::Table#AttributeDefinitions', conditional('cfn-measured', 7038)],
  ['AWS::DynamoDB::Table#LocalSecondaryIndexes', conditional('cfn-measured', 8635, 5354)],
  ['AWS::IAM::Role#Path', conditional('cfn-measured', 4739)],
  ['AWS::IoT::ThingGroup#QueryString', conditional('cfn-measured', 9101)],
  ['AWS::IoT::ThingType#ThingTypeProperties', conditional('cfn-measured', 7083)],
  ['AWS::IVS::AdConfiguration#Name', conditional('cfn-measured', 9004)],
  ['AWS::SSM::Document#Content', conditional('cfn-measured', 6568)],
  ['AWS::SSM::Document#Attachments', conditional('cfn-measured', 6568)],
  ['AWS::SSM::Document#DocumentFormat', conditional('cfn-measured', 6568)],
  ['AWS::SSM::Document#Requires', conditional('cfn-measured', 6568)],
  ['AWS::SSM::Document#TargetType', conditional('cfn-measured', 6568)],
  ['AWS::SSM::Document#VersionName', conditional('cfn-measured', 6568)],
  ['AWS::Budgets::Budget#Budget', conditional('schema-nested')],
  ['AWS::Glue::Table#TableInput', conditional('cfn-measured', 3750)],
  ['AWS::Route53::RecordSet#HostedZoneId', conditional('cfn-measured', 6537)],
  ['AWS::Route53::RecordSet#HostedZoneName', conditional('cfn-measured', 6537)],
  ['AWS::Route53::RecordSetGroup#HostedZoneId', conditional('cfn-measured', 6537)],
  ['AWS::Route53::RecordSetGroup#HostedZoneName', conditional('cfn-measured', 6537)],
  ['AWS::Route53::RecordSetGroup#RecordSets', conditional('cfn-measured', 6530)],
  ['AWS::EC2::VPC#InstanceTenancy', conditional('cfn-measured', 5449)],
  ['AWS::RDS::DBCluster#Engine', conditional('cfn-handler', 5467)],
  ['AWS::RDS::DBInstance#Engine', conditional('cfn-handler', 5467)],
  ['AWS::RDS::DBCluster#GlobalClusterIdentifier', conditional('cfn-handler', 7044)],
  ['AWS::RDS::DBInstance#AvailabilityZone', conditional('cfn-measured', 7038, 7044, 7713)],
  [
    'AWS::RDS::DBInstance#PerformanceInsightsKMSKeyId',
    conditional('cfn-measured', 7038, 7044, 7713),
  ],
  ['AWS::RDS::DBInstance#DBSnapshotIdentifier', conditional('cfn-handler', 7044)],
  ['AWS::RDS::DBInstance#DBClusterSnapshotIdentifier', conditional('cfn-handler', 7044)],
  ['AWS::RDS::DBInstance#RestoreTime', conditional('cfn-handler', 7044)],
  ['AWS::RDS::DBInstance#UseLatestRestorableTime', conditional('cfn-handler', 7044)],
  ['AWS::RDS::DBInstance#SourceDBInstanceAutomatedBackupsArn', conditional('cfn-handler', 7044)],
  ['AWS::RDS::DBInstance#SourceDbiResourceId', conditional('cfn-handler', 7044)],
  ['AWS::RDS::DBInstance#SourceDBInstanceIdentifier', conditional('cfn-handler', 7044)],
  ['AWS::RDS::DBInstance#SourceDBClusterIdentifier', conditional('cfn-handler', 7044)],
  ['AWS::EC2::Instance#SecurityGroupIds', conditional('cfn-measured', 5446)],
  ['AWS::EC2::Instance#BlockDeviceMappings', conditional('cfn-measured', 5446)],
  ['AWS::EC2::Instance#Tenancy', conditional('cfn-measured', 5630)],
  ['AWS::EC2::Instance#PrivateDnsNameOptions', conditional('cfn-measured', 5630)],
  ['AWS::EC2::NatGateway#AvailabilityZoneAddresses', conditional('cfn-measured', 2762)],
  ['AWS::ECS::Service#LaunchType', conditional('cfn-measured', 5392)],
  ['AWS::ElastiCache::CacheCluster#AZMode', conditional('cfn-measured', 5558, 7038, 7045)],
  [
    'AWS::ElastiCache::CacheCluster#PreferredAvailabilityZones',
    conditional('cfn-measured', 5458, 5558, 7038, 7045),
  ],
  ['AWS::EMR::Cluster#Instances', conditional('cfn-measured', 5418)],
  ['AWS::Batch::ComputeEnvironment#ComputeResources', conditional('cc-measured', 7083, 7098)],
  ['AWS::SNS::Subscription#FilterPolicy', conditional('cfn-measured', 6509)],
  ['AWS::SNS::Subscription#FilterPolicyScope', conditional('cfn-measured', 6509)],
  ['AWS::SNS::Subscription#SubscriptionRoleArn', conditional('cfn-measured', 6509)],
  ['AWS::Route53::RecordSet#Name', conditional('cfn-measured', 6656)],
  ['AWS::AppSync::GraphQLApi#ApiType', replace('aws-api', 5359)],
  ['AWS::AppSync::GraphQLApi#Visibility', replace('aws-api', 5359)],
  ['AWS::CertificateManager::Certificate#ValidationMethod', replace('aws-api', 6513, 7038)],
  ['AWS::DynamoDB::Table#KeySchema', replace('cfn-measured', 7038)],
  ['AWS::Events::Rule#EventBusName', replace('cfn-measured', 7038)],
  ['AWS::RDS::DBProxyEndpoint#TargetRole', replace('aws-api', 7038)],
  ['AWS::WAFv2::RuleGroup#Capacity', replace('cfn-measured', 9049)],
  ['AWS::EC2::Volume#AvailabilityZone', replace('aws-api', 1356)],
  ['AWS::EC2::Volume#AvailabilityZoneId', replace('aws-api', 1356)],
  ['AWS::EC2::Volume#Encrypted', replace('aws-api', 1356)],
  ['AWS::EC2::Volume#KmsKeyId', replace('aws-api', 1356)],
  ['AWS::EC2::Volume#OutpostArn', replace('aws-api', 1356)],
  ['AWS::EC2::Volume#SnapshotId', replace('aws-api', 1356)],
  ['AWS::BedrockAgentCore::Evaluator#EvaluatorConfig', nested('schema-nested')],
  ['AWS::EC2::VPCEndpoint#DnsOptions', nested('schema-nested')],
  ['AWS::Glue::Connection#ConnectionInput', nested('schema-nested')],
  [
    'AWS::KinesisFirehose::DeliveryStream#AmazonOpenSearchServerlessDestinationConfiguration',
    nested('schema-nested'),
  ],
  [
    'AWS::KinesisFirehose::DeliveryStream#AmazonopensearchserviceDestinationConfiguration',
    nested('schema-nested'),
  ],
  [
    'AWS::KinesisFirehose::DeliveryStream#ElasticsearchDestinationConfiguration',
    nested('schema-nested'),
  ],
  ['AWS::KinesisFirehose::DeliveryStream#IcebergDestinationConfiguration', nested('schema-nested')],
  [
    'AWS::KinesisFirehose::DeliveryStream#SnowflakeDestinationConfiguration',
    nested('schema-nested'),
  ],
  ['AWS::Pipes::Pipe#SourceParameters', nested('schema-nested')],
  ['AWS::AppSync::GraphQLSchema#ApiId', update('refused', 5359, 7038)],
  ['AWS::DocDB::DBCluster#EngineVersion', update('cfn-measured', 7038, 7048)],
  ['AWS::DynamoDB::GlobalTable#KeySchema', update('refused', 7038)],
  ['AWS::EC2::EIP#Domain', update('single-value', 5449)],
  [
    'AWS::ECS::Service#DeploymentController',
    unmeasurable(
      'a change that succeeds needs a load-balanced service and a CodeDeploy deployment group; without them CloudFormation fails before showing whether it replaces',
      5634,
      7038
    ),
  ],
  ['AWS::EMR::InstanceFleetConfig#InstanceTypeConfigs', update('cfn-measured', 1160)],
  ['AWS::Events::EventBus#EventSourceName', update('aws-api', 7038)],
  ['AWS::FSx::FileSystem#FileSystemTypeVersion', update('cfn-measured', 7038, 7048)],
  ['AWS::Glue::Database#CatalogId', update('refused', 7038)],
  [
    'AWS::Lambda::EventSourceMapping#AmazonManagedKafkaEventSourceConfig',
    unmeasurable('needs an MSK cluster (cost)', 7038),
  ],
  [
    'AWS::Lambda::EventSourceMapping#SelfManagedKafkaEventSourceConfig',
    update('cfn-measured', 7038),
  ],
  ['AWS::RDS::DBCluster#AvailabilityZones', update('cfn-handler', 5639)],
  ['AWS::RDS::DBInstance#Port', update('cfn-measured', 7038, 7048)],
  ['AWS::S3::Bucket#ObjectLockEnabled', update('cfn-measured', 5395, 7038)],
  ['AWS::CodeCommit::Repository#Triggers', update('cfn-measured', 1066, 7038, 7048)],
  ['AWS::EC2::Instance#AdditionalInfo', update('cfn-measured', 5630)],
  ['AWS::EC2::Instance#Affinity', unmeasurable('needs a Dedicated Host', 5630)],
  ['AWS::EC2::Instance#HostId', unmeasurable('needs a Dedicated Host', 5630)],
  [
    'AWS::EC2::Instance#KernelId',
    unmeasurable('needs a paravirtual AMI no current instance type launches', 5630),
  ],
  [
    'AWS::EC2::Instance#RamdiskId',
    unmeasurable('needs a paravirtual AMI no current instance type launches', 5630),
  ],
  ['AWS::EC2::Instance#UserData', update('cfn-measured', 5446)],
  ['AWS::ElastiCache::CacheCluster#PreferredAvailabilityZone', update('cfn-measured', 5444)],
  ['AWS::RDS::DBCluster#MasterUsername', update('cfn-measured', 5467)],
  ['AWS::RDS::DBInstance#AutoMinorVersionUpgrade', update('cfn-handler', 7038)],
  ['AWS::RDS::DBInstance#BackupRetentionPeriod', update('cfn-handler', 7038)],
  ['AWS::RDS::DBInstance#MultiAZ', update('cfn-handler', 7038)],
  ['AWS::RDS::DBInstance#PreferredMaintenanceWindow', update('cfn-handler', 7038)],
  ['AWS::RDS::DBInstance#StorageType', update('cfn-handler', 7038)],
  ['AWS::RDS::DBInstance#DBParameterGroupName', update('cfn-measured', 7038, 7048)],
  ['AWS::AppSync::GraphQLApi#LambdaAuthorizerConfig', update('cfn-measured', 7038, 7048)],
  ['AWS::AppSync::GraphQLApi#OpenIDConnectConfig', update('cfn-measured', 7038, 7048)],
  ['AWS::AppSync::GraphQLApi#UserPoolConfig', update('cfn-measured', 7038, 7048)],
  [
    'AWS::AutoScaling::AutoScalingGroup#LaunchConfigurationName',
    unmeasurable('launch configurations can no longer be created', 6437),
  ],
  ['AWS::AutoScaling::AutoScalingGroup#LaunchTemplate', update('cfn-measured', 6437, 7048)],
  ['AWS::AutoScaling::AutoScalingGroup#MixedInstancesPolicy', update('cfn-measured', 6437, 7048)],
  ['AWS::AutoScaling::AutoScalingGroup#VPCZoneIdentifier', update('cfn-measured', 6437, 7048)],
  [
    'AWS::DynamoDB::GlobalTable#GlobalTableSourceArn',
    unmeasurable('needs a second AWS account', 7038),
  ],
  ['AWS::ElastiCache::CacheCluster#IpDiscovery', update('cfn-measured', 5545, 7038, 7048)],
  ['AWS::Lambda::Function#AcceleratorConfig', update('refused', 6352, 6789)],
  ['AWS::Neptune::DBInstance#AutoMinorVersionUpgrade', update('cfn-measured', 5544)],
  ['AWS::Neptune::DBInstance#DBParameterGroupName', update('cfn-measured', 5544, 7038, 7048)],
  ['AWS::Neptune::DBInstance#PreferredMaintenanceWindow', update('cfn-measured', 5544, 7038, 7048)],
  ['AWS::SNS::Subscription#Region', update('cfn-measured', 7038, 7048)],
  ['AWS::EC2::Instance#InstanceType', update('cfn-measured', 5446, 7038)],
  ['AWS::ElastiCache::CacheCluster#NumCacheNodes', update('cfn-measured', 7038)],
  ['AWS::Route53Resolver::ResolverRule#DomainName', replace('cfn-measured', 7069, 7070)],
  ['AWS::Glue::Database#DatabaseInput.Name', update('refused', 3750, 7070)],
  ['AWS::Batch::SchedulingPolicy#Tags', update('cc-measured', 7070)],
  ['AWS::DataBrew::Recipe#Tags', update('cc-measured', 7070)],
  ['AWS::ElastiCache::User#Engine', update('cc-measured', 7070)],
  ['AWS::EntityResolution::SchemaMapping#Description', update('cc-measured', 7070)],
  ['AWS::ImageBuilder::Component#Tags', update('cc-measured', 7070)],
  ['AWS::IoTWireless::NetworkAnalyzerConfiguration#Tags', update('cc-measured', 7070)],
  ['AWS::Location::GeofenceCollection#Description', update('cc-measured', 7070)],
  ['AWS::Location::Map#Description', update('cc-measured', 7070)],
  ['AWS::Location::RouteCalculator#Description', update('cc-measured', 7070)],
  ['AWS::Location::Tracker#PositionFiltering', update('cc-measured', 7070)],
  ['AWS::RedshiftServerless::Namespace#Tags', update('cc-measured', 7070)],
  ['AWS::SageMaker::AppImageConfig#Tags', update('cc-measured', 7070)],
  ['AWS::Wisdom::KnowledgeBase#Tags', update('cc-measured', 7890)],
  ['AWS::AppConfig::ConfigurationProfile#Type', replace('aws-api', 7083)],
  ['AWS::AppConfig::Extension#Tags', update('cc-measured', 7083)],
  ['AWS::AppConfig::ExtensionAssociation#Tags', update('cc-measured', 7083)],
  ['AWS::Batch::JobDefinition#Tags', update('cc-measured', 7083)],
  ['AWS::Batch::JobQueue#Tags', update('cc-measured', 7083)],
  ['AWS::Cassandra::Keyspace#ReplicationSpecification', update('cc-measured', 7083)],
  ['AWS::Cassandra::Table#RegularColumns.*.ColumnName', update('element-refused', 7083)],
  ['AWS::Cassandra::Table#RegularColumns.*.ColumnType', update('element-refused', 7083)],
  ['AWS::DataSync::LocationS3#S3Config', update('cc-measured', 7083)],
  ['AWS::DataSync::LocationS3#S3StorageClass', update('cc-measured', 7083)],
  ['AWS::DataSync::LocationS3#Subdirectory', update('cc-measured', 7083)],
  [
    'AWS::DynamoDB::GlobalTable#GlobalSecondaryIndexes.*.KeySchema.*.AttributeName',
    update('element-refused', 7083),
  ],
  [
    'AWS::DynamoDB::GlobalTable#GlobalSecondaryIndexes.*.KeySchema.*.KeyType',
    update('element-refused', 7083),
  ],
  [
    'AWS::DynamoDB::GlobalTable#GlobalSecondaryIndexes.*.Projection.NonKeyAttributes',
    update('element-refused', 7083),
  ],
  [
    'AWS::DynamoDB::GlobalTable#GlobalSecondaryIndexes.*.Projection.ProjectionType',
    update('element-refused', 7083),
  ],
  ['AWS::EKS::Cluster#ResourcesVpcConfig.SecurityGroupIds', update('cc-measured', 7083)],
  ['AWS::EKS::Cluster#ResourcesVpcConfig.SubnetIds', update('cc-measured', 7083)],
  ['AWS::EMRServerless::Application#Architecture', update('cc-measured', 7083)],
  ['AWS::EMRServerless::Application#AutoStartConfiguration', update('cc-measured', 7083)],
  ['AWS::EMRServerless::Application#AutoStartConfiguration.Enabled', update('cc-measured', 7083)],
  ['AWS::EMRServerless::Application#AutoStopConfiguration', update('cc-measured', 7083)],
  ['AWS::EMRServerless::Application#AutoStopConfiguration.Enabled', update('cc-measured', 7083)],
  [
    'AWS::EMRServerless::Application#AutoStopConfiguration.IdleTimeoutMinutes',
    update('cc-measured', 7083),
  ],
  ['AWS::EMRServerless::Application#InitialCapacity', update('cc-measured', 7083)],
  ['AWS::EMRServerless::Application#InitialCapacity.*.Key', update('cc-measured', 7083)],
  ['AWS::EMRServerless::Application#InitialCapacity.*.Value', update('cc-measured', 7083)],
  [
    'AWS::EMRServerless::Application#InitialCapacity.*.Value.WorkerConfiguration',
    update('cc-measured', 7083),
  ],
  [
    'AWS::EMRServerless::Application#InitialCapacity.*.Value.WorkerConfiguration.Cpu',
    update('cc-measured', 7083),
  ],
  [
    'AWS::EMRServerless::Application#InitialCapacity.*.Value.WorkerConfiguration.Disk',
    update('cc-measured', 7083),
  ],
  [
    'AWS::EMRServerless::Application#InitialCapacity.*.Value.WorkerConfiguration.Memory',
    update('cc-measured', 7083),
  ],
  [
    'AWS::EMRServerless::Application#InitialCapacity.*.Value.WorkerCount',
    update('cc-measured', 7083),
  ],
  ['AWS::EMRServerless::Application#MaximumCapacity', update('cc-measured', 7083)],
  ['AWS::EMRServerless::Application#MaximumCapacity.Cpu', update('cc-measured', 7083)],
  ['AWS::EMRServerless::Application#MaximumCapacity.Disk', update('cc-measured', 7083)],
  ['AWS::EMRServerless::Application#MaximumCapacity.Memory', update('cc-measured', 7083)],
  ['AWS::EMRServerless::Application#NetworkConfiguration', update('cc-measured', 7083)],
  [
    'AWS::EMRServerless::Application#NetworkConfiguration.SecurityGroupIds',
    update('cc-measured', 7083),
  ],
  ['AWS::EMRServerless::Application#NetworkConfiguration.SubnetIds', update('cc-measured', 7083)],
  ['AWS::EMRServerless::Application#ReleaseLabel', update('cc-measured', 7083)],
  ['AWS::ElastiCache::ReplicationGroup#AuthToken', update('cc-measured', 7083)],
  ['AWS::ElastiCache::ReplicationGroup#Engine', update('cc-measured', 7083)],
  ['AWS::ElastiCache::ReplicationGroup#ReplicasPerNodeGroup', update('cc-measured', 7083)],
  // Measured: without UseOnlineResharding, CloudFormation replaces on these despite change sets
  // saying False/Conditional.
  [
    'AWS::ElastiCache::ReplicationGroup#NodeGroupConfiguration',
    replace('cfn-measured', 7083, 7100),
  ],
  ['AWS::ElastiCache::ReplicationGroup#NumNodeGroups', replace('cfn-measured', 7083, 7100)],
  ['AWS::ElastiCache::UserGroup#Engine', update('cc-measured', 7083)],
  ['AWS::ElasticLoadBalancing::LoadBalancer#AvailabilityZones', update('cc-measured', 7083)],
  ['AWS::ElasticLoadBalancing::LoadBalancer#HealthCheck', update('cc-measured', 7083)],
  ['AWS::ElasticLoadBalancing::LoadBalancer#Subnets', update('cc-measured', 7083)],
  [
    'AWS::KinesisAnalytics::ApplicationOutput#Output.Name',
    cannotProbe('SQL applications can no longer be created (UnsupportedOperationException)'),
  ],
  ['AWS::KinesisAnalyticsV2::Application#RuntimeEnvironment', update('cc-measured', 7083)],
  [
    'AWS::KinesisAnalyticsV2::ApplicationOutput#Output.Name',
    cannotProbe('SQL applications can no longer be created (UnsupportedOperationException)'),
  ],
  [
    'AWS::KinesisAnalyticsV2::ApplicationReferenceDataSource#ReferenceDataSource.TableName',
    cannotProbe('SQL applications can no longer be created (UnsupportedOperationException)'),
  ],
  ['AWS::Location::Map#PricingPlan', update('single-value', 7083)],
  ['AWS::Location::PlaceIndex#DataSourceConfiguration', update('cc-measured', 7083)],
  ['AWS::Location::PlaceIndex#Description', update('cc-measured', 7083)],
  ['AWS::Location::PlaceIndex#PricingPlan', update('single-value', 7083)],
  ['AWS::Location::RouteCalculator#PricingPlan', update('single-value', 7083)],
  ['AWS::Location::Tracker#Description', update('cc-measured', 7083)],
  ['AWS::ServiceDiscovery::Service#DnsConfig.NamespaceId', update('cfn-measured', 5373, 7083)],
  ['AWS::Transfer::Server#EndpointDetails.AddressAllocationIds', update('cc-measured', 7083)],
  ['AWS::Transfer::Server#IdentityProviderType', update('cc-measured', 7083)],
  ['AWS::XRay::SamplingRule#SamplingRuleRecord.SamplingRule.Version', update('single-value', 7083)],
  ['AWS::AmplifyUIBuilder::Component#Tags', update('cc-measured', 7083)],
  ['AWS::AmplifyUIBuilder::Form#Tags', update('cc-measured', 7083)],
  ['AWS::AmplifyUIBuilder::Theme#Tags', update('cc-measured', 7083)],
  ['AWS::CleanRooms::ConfiguredTable#AllowedColumns', update('cc-measured', 7083)],
  ['AWS::CleanRooms::ConfiguredTable#AnalysisMethod', update('cc-measured', 7083)],
  ['AWS::CleanRooms::ConfiguredTable#TableReference', update('cc-measured', 7083)],
  ['AWS::DataBrew::Dataset#Tags', update('cc-measured', 7083)],
  ['AWS::DataBrew::Job#Tags', update('cc-measured', 7083)],
  ['AWS::DataBrew::Project#Tags', update('cc-measured', 7083)],
  ['AWS::DataBrew::Schedule#Tags', update('cc-measured', 7083)],
  ['AWS::DataSync::LocationEFS#AccessPointArn', update('cc-measured', 7083)],
  ['AWS::DataSync::LocationEFS#FileSystemAccessRoleArn', update('cc-measured', 7083)],
  ['AWS::DataSync::LocationEFS#InTransitEncryption', update('cc-measured', 7083)],
  ['AWS::DataSync::LocationEFS#Subdirectory', update('cc-measured', 7083)],
  [
    'AWS::DynamoDB::GlobalTable#VectorIndexes.*.Projection.NonKeyAttributes',
    update('element-refused', 7083),
  ],
  [
    'AWS::DynamoDB::GlobalTable#VectorIndexes.*.Projection.ProjectionType',
    update('element-refused', 7083),
  ],
  ['AWS::EC2::CapacityReservation#InstanceMatchCriteria', update('cc-measured', 7083)],
  ['AWS::EC2::CapacityReservation#TagSpecifications', update('cc-measured', 7083)],
  ['AWS::EC2::CapacityReservationFleet#TagSpecifications', update('cc-measured', 7083)],
  ['AWS::EC2::TransitGatewayRouteTable#Tags', update('cc-measured', 7083)],
  ['AWS::EntityResolution::SchemaMapping#MappedInputFields', update('cc-measured', 7083)],
  ['AWS::FIS::ExperimentTemplate#Tags', update('cc-measured', 7083)],
  ['AWS::ImageBuilder::ContainerRecipe#Tags', update('cc-measured', 7083)],
  ['AWS::ImageBuilder::ImageRecipe#Tags', update('cc-measured', 7083)],
  [
    'AWS::MediaStore::Container#CorsPolicy.*.AllowedMethods',
    cannotProbe('Cloud Control refuses CREATE for the type (UnsupportedActionException)'),
  ],
  ['AWS::Omics::SequenceStore#Description', update('cc-measured', 7083)],
  ['AWS::Omics::SequenceStore#FallbackLocation', update('cc-measured', 7083)],
  ['AWS::Omics::SequenceStore#Name', update('cc-measured', 7083)],
  ['AWS::Omics::SequenceStore#Tags', update('cc-measured', 7083)],
  ['AWS::OpenSearchServerless::Collection#Tags', update('cc-measured', 7083)],
  [
    'AWS::WorkSpacesWeb::UserSettings#AdditionalEncryptionContext',
    cannotProbe(
      'WorkSpaces Secure Browser is in maintenance mode: new resources cannot be created (AccessDeniedException)'
    ),
  ],
  [
    'AWS::WorkSpacesWeb::UserSettings#CustomerManagedKey',
    cannotProbe(
      'WorkSpaces Secure Browser is in maintenance mode: new resources cannot be created (AccessDeniedException)'
    ),
  ],
  [
    'AWS::AuditManager::Assessment#Scope.AwsAccounts.*.EmailAddress',
    cannotProbe(
      'Audit Manager is not enabled for the account (INACTIVE); enabling it is an account-level change'
    ),
  ],
  [
    'AWS::AuditManager::Assessment#Scope.AwsAccounts.*.Id',
    cannotProbe(
      'Audit Manager is not enabled for the account (INACTIVE); enabling it is an account-level change'
    ),
  ],
  [
    'AWS::AuditManager::Assessment#Scope.AwsAccounts.*.Name',
    cannotProbe(
      'Audit Manager is not enabled for the account (INACTIVE); enabling it is an account-level change'
    ),
  ],
  ['AWS::EC2::NetworkInterface#PrivateIpAddresses', update('cfn-measured', 7083, 7099)],
  ['AWS::EC2::NetworkInterface#PrivateIpAddresses.*.Primary', update('cfn-measured', 7083)],
  [
    'AWS::EC2::NetworkInterface#PrivateIpAddresses.*.PrivateIpAddress',
    update('cfn-measured', 7083),
  ],
  [
    'AWS::EC2::VPCPeeringConnection#PeerRoleArn',
    cannotProbe('A peer role is for a peer in another account; this account has no second one'),
  ],
  [
    'AWS::GuardDuty::Member#Email',
    cannotProbe('A member is another account; this account has no second one, nor a detector'),
  ],
  [
    'AWS::RDS::DBSecurityGroup#DBSecurityGroupIngress.*.EC2SecurityGroupId',
    cannotProbe('Cloud Control refuses CREATE for the type (UnsupportedActionException)'),
  ],
  [
    'AWS::RDS::DBSecurityGroup#DBSecurityGroupIngress.*.EC2SecurityGroupName',
    cannotProbe('Cloud Control refuses CREATE for the type (UnsupportedActionException)'),
  ],
  [
    'AWS::RDS::DBSecurityGroup#DBSecurityGroupIngress.*.EC2SecurityGroupOwnerId',
    cannotProbe('Cloud Control refuses CREATE for the type (UnsupportedActionException)'),
  ],
  [
    'AWS::SES::DedicatedIpPool#ScalingMode',
    cannotProbe(
      'A MANAGED pool subscribes the account to managed dedicated IPs, a billed account-level change'
    ),
  ],
  [
    'AWS::ServiceCatalog::PortfolioShare#AcceptLanguage',
    cannotProbe('A share targets another account; this account has no second one'),
  ],
  [
    'AWS::Timestream::ScheduledQuery#ClientToken',
    cannotProbe('Only existing Timestream for LiveAnalytics customers can use the service'),
  ],
  ['AWS::LakeFormation::Resource#UseServiceLinkedRole', update('cfn-measured', 7083, 7121)],
  ['AWS::EC2::TrafficMirrorSession#NetworkInterfaceId', update('cfn-measured', 7083)],
  ['AWS::EC2::VPNConnection#CustomerGatewayId', update('cc-measured', 7083)],
  ['AWS::EC2::VPNConnection#TransitGatewayId', update('cc-measured', 7083)],
  ['AWS::EC2::VPNConnection#VpnGatewayId', update('cc-measured', 7083)],
  ['AWS::EC2::VPNConnection#VpnTunnelOptionsSpecifications', update('cc-measured', 7083)],
  ['AWS::Connect::PhoneNumber#Description', update('cfn-measured', 7083)],
  ['AWS::Connect::ViewVersion#VersionDescription', update('cfn-measured', 7083)],
  [
    'AWS::EC2::SpotFleet#SpotFleetRequestConfigData.LaunchTemplateConfigs',
    update('cfn-measured', 7083),
  ],
  [
    'AWS::EC2::SpotFleet#SpotFleetRequestConfigData.OnDemandTargetCapacity',
    update('cfn-measured', 7083),
  ],
  ['AWS::Elasticsearch::Domain#AdvancedSecurityOptions', update('cfn-measured', 7083)],
  ['AWS::Elasticsearch::Domain#AdvancedSecurityOptions.Enabled', update('cfn-measured', 7083)],
  // The two encryption blocks: measured for false to true only; true to false replaces
  // (`switchedOff` in removal-arm.ts).
  ['AWS::Elasticsearch::Domain#EncryptionAtRestOptions.Enabled', update('cfn-measured', 7083)],
  ['AWS::Elasticsearch::Domain#NodeToNodeEncryptionOptions', update('cfn-measured', 7083)],
  ['AWS::Elasticsearch::Domain#NodeToNodeEncryptionOptions.Enabled', update('cfn-measured', 7083)],
  ['AWS::Elasticsearch::Domain#ElasticsearchVersion', replace('cfn-measured', 7083, 7130)],
  [
    'AWS::Elasticsearch::Domain#EncryptionAtRestOptions.KmsKeyId',
    replace('cfn-measured', 7083, 7130),
  ],
  ['AWS::Route53RecoveryControl::SafetyRule#Tags', update('cfn-measured', 7083)],
  ['AWS::SageMaker::Domain#AppNetworkAccessType', update('cc-measured', 7083)],
  [
    'AWS::SageMaker::Domain#DefaultSpaceSettings.JupyterLabAppSettings.DefaultResourceSpec.InstanceType',
    update('cc-measured', 7083),
  ],
  [
    'AWS::SageMaker::Domain#DefaultSpaceSettings.JupyterLabAppSettings.DefaultResourceSpec.LifecycleConfigArn',
    update('cc-measured', 7083),
  ],
  [
    'AWS::SageMaker::Domain#DefaultSpaceSettings.JupyterLabAppSettings.DefaultResourceSpec.SageMakerImageArn',
    update('cc-measured', 7083),
  ],
  [
    'AWS::SageMaker::Domain#DefaultSpaceSettings.JupyterLabAppSettings.DefaultResourceSpec.SageMakerImageVersionArn',
    update('cc-measured', 7083),
  ],
  [
    'AWS::SageMaker::Domain#DefaultSpaceSettings.JupyterServerAppSettings.DefaultResourceSpec.InstanceType',
    update('cc-measured', 7083),
  ],
  [
    'AWS::SageMaker::Domain#DefaultSpaceSettings.JupyterServerAppSettings.DefaultResourceSpec.LifecycleConfigArn',
    update('cc-measured', 7083),
  ],
  [
    'AWS::SageMaker::Domain#DefaultSpaceSettings.JupyterServerAppSettings.DefaultResourceSpec.SageMakerImageArn',
    update('cc-measured', 7083),
  ],
  [
    'AWS::SageMaker::Domain#DefaultSpaceSettings.JupyterServerAppSettings.DefaultResourceSpec.SageMakerImageVersionArn',
    cannotProbe('SageMaker refuses any image version for a JupyterServer app (InvalidRequest)'),
  ],
  [
    'AWS::SageMaker::Domain#DefaultSpaceSettings.KernelGatewayAppSettings.DefaultResourceSpec.InstanceType',
    update('cc-measured', 7083),
  ],
  [
    'AWS::SageMaker::Domain#DefaultSpaceSettings.KernelGatewayAppSettings.DefaultResourceSpec.LifecycleConfigArn',
    update('cc-measured', 7083),
  ],
  [
    'AWS::SageMaker::Domain#DefaultSpaceSettings.KernelGatewayAppSettings.DefaultResourceSpec.SageMakerImageArn',
    update('cc-measured', 7083),
  ],
  [
    'AWS::SageMaker::Domain#DefaultSpaceSettings.KernelGatewayAppSettings.DefaultResourceSpec.SageMakerImageVersionArn',
    update('cc-measured', 7083),
  ],
  [
    'AWS::SageMaker::Domain#DefaultUserSettings.CodeEditorAppSettings.DefaultResourceSpec.InstanceType',
    update('cc-measured', 7083),
  ],
  [
    'AWS::SageMaker::Domain#DefaultUserSettings.CodeEditorAppSettings.DefaultResourceSpec.LifecycleConfigArn',
    update('cc-measured', 7083),
  ],
  [
    'AWS::SageMaker::Domain#DefaultUserSettings.CodeEditorAppSettings.DefaultResourceSpec.SageMakerImageArn',
    update('cc-measured', 7083),
  ],
  [
    'AWS::SageMaker::Domain#DefaultUserSettings.CodeEditorAppSettings.DefaultResourceSpec.SageMakerImageVersionArn',
    update('cc-measured', 7083),
  ],
  [
    'AWS::SageMaker::Domain#DefaultUserSettings.JupyterLabAppSettings.DefaultResourceSpec.InstanceType',
    update('cc-measured', 7083),
  ],
  [
    'AWS::SageMaker::Domain#DefaultUserSettings.JupyterLabAppSettings.DefaultResourceSpec.LifecycleConfigArn',
    update('cc-measured', 7083),
  ],
  [
    'AWS::SageMaker::Domain#DefaultUserSettings.JupyterLabAppSettings.DefaultResourceSpec.SageMakerImageArn',
    update('cc-measured', 7083),
  ],
  [
    'AWS::SageMaker::Domain#DefaultUserSettings.JupyterLabAppSettings.DefaultResourceSpec.SageMakerImageVersionArn',
    update('cc-measured', 7083),
  ],
  [
    'AWS::SageMaker::Domain#DefaultUserSettings.JupyterServerAppSettings.DefaultResourceSpec.InstanceType',
    update('cc-measured', 7083),
  ],
  [
    'AWS::SageMaker::Domain#DefaultUserSettings.JupyterServerAppSettings.DefaultResourceSpec.LifecycleConfigArn',
    update('cc-measured', 7083),
  ],
  [
    'AWS::SageMaker::Domain#DefaultUserSettings.JupyterServerAppSettings.DefaultResourceSpec.SageMakerImageArn',
    update('cc-measured', 7083),
  ],
  [
    'AWS::SageMaker::Domain#DefaultUserSettings.JupyterServerAppSettings.DefaultResourceSpec.SageMakerImageVersionArn',
    cannotProbe('SageMaker refuses any image version for a JupyterServer app (InvalidRequest)'),
  ],
  [
    'AWS::SageMaker::Domain#DefaultUserSettings.KernelGatewayAppSettings.DefaultResourceSpec.InstanceType',
    update('cc-measured', 7083),
  ],
  [
    'AWS::SageMaker::Domain#DefaultUserSettings.KernelGatewayAppSettings.DefaultResourceSpec.LifecycleConfigArn',
    update('cc-measured', 7083),
  ],
  [
    'AWS::SageMaker::Domain#DefaultUserSettings.KernelGatewayAppSettings.DefaultResourceSpec.SageMakerImageArn',
    update('cc-measured', 7083),
  ],
  [
    'AWS::SageMaker::Domain#DefaultUserSettings.KernelGatewayAppSettings.DefaultResourceSpec.SageMakerImageVersionArn',
    update('cc-measured', 7083),
  ],
  [
    'AWS::SageMaker::Domain#DefaultUserSettings.RSessionAppSettings.DefaultResourceSpec.InstanceType',
    update('cc-measured', 7083),
  ],
  [
    'AWS::SageMaker::Domain#DefaultUserSettings.RSessionAppSettings.DefaultResourceSpec.LifecycleConfigArn',
    cannotProbe('Studio lifecycle configurations have no RSession app type'),
  ],
  [
    'AWS::SageMaker::Domain#DefaultUserSettings.RSessionAppSettings.DefaultResourceSpec.SageMakerImageArn',
    update('cc-measured', 7083),
  ],
  [
    'AWS::SageMaker::Domain#DefaultUserSettings.RSessionAppSettings.DefaultResourceSpec.SageMakerImageVersionArn',
    update('cc-measured', 7083),
  ],
  ['AWS::SageMaker::Domain#SubnetIds', update('cc-measured', 7083)],
  ['AWS::SageMaker::Domain#Tags', update('cc-measured', 7083)],
  [
    'AWS::SageMaker::Domain#VpcId',
    { ...replace('cfn-measured', 7083, 7126), cfnKeepsName: 'DomainName' },
  ],
  [
    'AWS::SageMaker::ModelPackage#AdditionalInferenceSpecifications.*.Containers.*.ContainerHostname',
    update('cfn-measured', 7083),
  ],
  [
    'AWS::SageMaker::ModelPackage#AdditionalInferenceSpecifications.*.Containers.*.Environment',
    update('cfn-measured', 7083),
  ],
  [
    'AWS::SageMaker::ModelPackage#AdditionalInferenceSpecifications.*.Containers.*.FrameworkVersion',
    update('cfn-measured', 7083),
  ],
  [
    'AWS::SageMaker::ModelPackage#AdditionalInferenceSpecifications.*.Containers.*.Image',
    update('cfn-measured', 7083),
  ],
  [
    'AWS::SageMaker::ModelPackage#AdditionalInferenceSpecifications.*.Containers.*.ModelDataUrl',
    update('cfn-measured', 7083),
  ],
  [
    'AWS::SageMaker::ModelPackage#AdditionalInferenceSpecifications.*.Containers.*.ModelInput',
    update('cfn-measured', 7083),
  ],
  [
    'AWS::SageMaker::ModelPackage#AdditionalInferenceSpecifications.*.Containers.*.ModelInput.DataInputConfig',
    update('cfn-measured', 7083),
  ],
  [
    'AWS::SageMaker::ModelPackage#AdditionalInferenceSpecifications.*.Containers.*.NearestModelName',
    update('cfn-measured', 7083),
  ],
  [
    'AWS::SageMaker::ModelPackage#AdditionalInferenceSpecificationsToAdd.*.Containers.*.ContainerHostname',
    update('cfn-measured', 7083),
  ],
  [
    'AWS::SageMaker::ModelPackage#AdditionalInferenceSpecificationsToAdd.*.Containers.*.Environment',
    update('cfn-measured', 7083),
  ],
  [
    'AWS::SageMaker::ModelPackage#AdditionalInferenceSpecificationsToAdd.*.Containers.*.FrameworkVersion',
    update('cfn-measured', 7083),
  ],
  [
    'AWS::SageMaker::ModelPackage#AdditionalInferenceSpecificationsToAdd.*.Containers.*.Image',
    update('cfn-measured', 7083),
  ],
  [
    'AWS::SageMaker::ModelPackage#AdditionalInferenceSpecificationsToAdd.*.Containers.*.ModelDataUrl',
    update('cfn-measured', 7083),
  ],
  [
    'AWS::SageMaker::ModelPackage#AdditionalInferenceSpecificationsToAdd.*.Containers.*.ModelInput',
    update('cfn-measured', 7083),
  ],
  [
    'AWS::SageMaker::ModelPackage#AdditionalInferenceSpecificationsToAdd.*.Containers.*.ModelInput.DataInputConfig',
    update('cfn-measured', 7083),
  ],
  [
    'AWS::SageMaker::ModelPackage#AdditionalInferenceSpecificationsToAdd.*.Containers.*.NearestModelName',
    update('cfn-measured', 7083),
  ],
  ['AWS::SageMaker::UserProfile#Tags', update('cc-measured', 7083)],
  [
    'AWS::SageMaker::Workteam#MemberDefinitions.*.CognitoMemberDefinition.CognitoUserPool',
    cannotProbe(
      "A Cognito work team's pool is the private workforce's, one per account and Region, and UpdateWorkforce cannot change its Cognito pool: no second pool can be named"
    ),
  ],
  ...FSX_FILE_SYSTEM_EVIDENCE,
  ['AWS::DataSync::LocationFSxLustre#Subdirectory', update('cc-measured', 7083)],
  ['AWS::DataSync::LocationFSxONTAP#Subdirectory', update('cc-measured', 7083)],
  ['AWS::DataSync::LocationFSxOpenZFS#Protocol', update('cc-measured', 7083)],
  ['AWS::DataSync::LocationFSxOpenZFS#Subdirectory', update('cc-measured', 7083)],
  ['AWS::DataSync::LocationFSxWindows#Domain', update('cc-measured', 7083)],
  ['AWS::DataSync::LocationFSxWindows#Password', update('cc-measured', 7083)],
  ['AWS::DataSync::LocationFSxWindows#Subdirectory', update('cc-measured', 7083)],
  ['AWS::DataSync::LocationFSxWindows#User', update('cc-measured', 7083)],
  ['AWS::DataSync::LocationNFS#ServerHostname', update('cc-measured', 7083)],
  ['AWS::DataSync::LocationObjectStorage#ServerHostname', update('cc-measured', 7083)],
  ['AWS::DataSync::LocationSMB#ServerHostname', update('cc-measured', 7083)],
  ['AWS::WorkSpaces::Workspace#BundleId', WORKSPACES_ROLE],
  ['AWS::WorkSpaces::Workspace#RootVolumeEncryptionEnabled', WORKSPACES_ROLE],
  ['AWS::WorkSpaces::Workspace#UserVolumeEncryptionEnabled', WORKSPACES_ROLE],
  ['AWS::WorkSpaces::Workspace#VolumeEncryptionKey', WORKSPACES_ROLE],
  ['AWS::HealthLake::FHIRDatastore#DatastoreName', update('cfn-measured', 7083)],
  ['AWS::HealthLake::FHIRDatastore#IdentityProviderConfiguration', update('cfn-measured', 7083)],
  ['AWS::ImageBuilder::Image#Tags', update('cfn-measured', 7083)],
  ['AWS::SageMaker::App#Tags', update('cfn-measured', 7083)],
  [
    'AWS::SageMaker::ModelPackage#AdditionalInferenceSpecifications.*.Containers.*.Framework',
    update('cfn-measured', 7083),
  ],
  [
    'AWS::SageMaker::ModelPackage#AdditionalInferenceSpecifications.*.Containers.*.ImageDigest',
    update('cfn-measured', 7083),
  ],
  [
    'AWS::SageMaker::ModelPackage#AdditionalInferenceSpecificationsToAdd.*.Containers.*.Framework',
    update('cfn-measured', 7083),
  ],
  [
    'AWS::SageMaker::ModelPackage#AdditionalInferenceSpecificationsToAdd.*.Containers.*.ImageDigest',
    update('cfn-measured', 7083),
  ],
  ['AWS::EMRServerless::Application#ImageConfiguration', update('cfn-measured', 7083)],
  ['AWS::EMRServerless::Application#ImageConfiguration.ImageUri', update('cfn-measured', 7083)],
  ['AWS::EMRServerless::Application#WorkerTypeSpecifications', update('cfn-measured', 7083)],
  [
    'AWS::EMRServerless::Application#WorkerTypeSpecifications.*.ImageConfiguration',
    update('cfn-measured', 7083),
  ],
  [
    'AWS::EMRServerless::Application#WorkerTypeSpecifications.*.ImageConfiguration.ImageUri',
    update('cfn-measured', 7083),
  ],
  ['AWS::KafkaConnect::Connector#ConnectorConfiguration', update('cfn-measured', 7083)],
  ['AWS::KafkaConnect::Connector#Plugins', update('cfn-measured', 7083)],
  ['AWS::KafkaConnect::Connector#WorkerConfiguration', update('cfn-measured', 7083)],
  ['AWS::Batch::ComputeEnvironment#EksConfiguration', replace('cfn-measured', 7083)],
  // Schema no longer lists this create-only, but UpdateProject has no project profile member: keep
  // it a replacement.
  ['AWS::DataZone::Project#ProjectProfileId', replace('aws-api', 8747)],
  [
    'AWS::CloudFront::KeyValueStore#ImportSource',
    { ...replace('cfn-measured', 8047), cfnKeepsName: 'Name' },
  ],
  ...DOCS_NOT_SUPPORTED_EVIDENCE,
  ['AWS::Budgets::Budget#NotificationsWithSubscribers', update('deviation', 7038)],
  ['AWS::EC2::Subnet#Ipv6CidrBlock', update('cfn-measured', 5632)],
  ['AWS::EC2::Instance#EbsOptimized', update('cfn-measured', 7023)],
]);
