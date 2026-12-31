/**
 * What becomes of an entry taken out of a write-only list on a type Cloud Control updates, by
 * property path (`*` is a list entry, `{}` a map value). Every such list needs a verdict here, a LIST_ENTRY_REMOVALS
 * step, or an UNREVIEWED_LIST_SHRINKS line, which warns the user.
 */
export const REVIEWED_LIST_SHRINKS: Readonly<Record<string, string>> = {
  'AWS::AmazonMQ::Broker Users':
    'measured: the handler deletes the user the shorter list lacks, as under CloudFormation',
  'AWS::EC2::LaunchTemplate TagSpecifications':
    'measured: CloudFormation keeps the tag on the launch template, too',
  'AWS::ElasticBeanstalk::Environment OptionSettings':
    'measured: CloudFormation keeps the option on the environment, too',
  'AWS::ElastiCache::ReplicationGroup SecurityGroupIds':
    'measured: the shorter list replaces the stored one',
  'AWS::RedshiftServerless::Workgroup SecurityGroupIds':
    'measured: the shorter list replaces the stored one',
  'AWS::ElastiCache::User Passwords': 'measured: the shorter list replaces the stored one',
  'AWS::Route53Resolver::FirewallDomainList Domains':
    'measured: the shorter list replaces the stored one',
  'AWS::Transcribe::VocabularyFilter Words': 'measured: the shorter list replaces the stored one',
  'AWS::Cassandra::Table ReplicaSpecifications':
    'measured: CloudFormation leaves the capacity of the Region taken out as it was, too',
  'AWS::Amplify::App AutoBranchCreationConfig.AutoBranchCreationPatterns':
    'measured: the shorter list replaces the stored one',
  'AWS::Amplify::App AutoBranchCreationConfig.EnvironmentVariables':
    'measured: the shorter list replaces the stored one',
  'AWS::ApplicationInsights::Application CustomComponents':
    'measured: the shorter list replaces the stored one',
  'AWS::ApplicationInsights::Application CustomComponents.*.ResourceList':
    'measured: the shorter list replaces the stored one',
  'AWS::ApplicationInsights::Application LogPatternSets':
    'measured: the shorter list replaces the stored one',
  'AWS::ApplicationInsights::Application LogPatternSets.*.LogPatterns':
    'measured: the shorter list replaces the stored one',
  'AWS::ApplicationInsights::Application ComponentMonitoringSettings':
    'measured: CloudFormation keeps monitoring the component, too',
  'AWS::Athena::WorkGroup WorkGroupConfigurationUpdates.EngineConfiguration.Classifications':
    'measured: CloudFormation never applies the list, either',
  'AWS::Cassandra::Keyspace ReplicationSpecification.RegionList':
    'measured: AWS refuses to take a Region out, under CloudFormation, too',
  'AWS::CustomerProfiles::Integration FlowDefinition.Tasks':
    'measured: CloudFormation does not update the flow, either',
  'AWS::CustomerProfiles::Integration FlowDefinition.Tasks.*.SourceFields':
    'measured: CloudFormation does not update the flow, either',
  'AWS::CustomerProfiles::Integration FlowDefinition.Tasks.*.TaskProperties':
    'measured: CloudFormation does not update the flow, either',
  'AWS::DataZone::EnvironmentBlueprintConfiguration ProvisioningConfigurations':
    'measured: cdkd refuses every in-place update of the type',
  'AWS::DataZone::EnvironmentBlueprintConfiguration ProvisioningConfigurations.*.LakeFormationConfiguration.LocationRegistrationExcludeS3Locations':
    'measured: cdkd refuses every in-place update of the type',
  'AWS::DevOpsAgent::Asset Files': 'measured: the shorter list replaces the stored one',
  'AWS::ECS::Daemon CapacityProviderArns': 'measured: the shorter list replaces the stored one',
  'AWS::ECS::Daemon DeploymentConfiguration.Alarms.AlarmNames':
    'measured: the shorter list replaces the stored one',
  'AWS::ECS::ExpressGatewayService NetworkConfiguration.SecurityGroups':
    'measured: the shorter list replaces the stored one',
  'AWS::ECS::ExpressGatewayService NetworkConfiguration.Subnets':
    'measured: the shorter list replaces the stored one',
  'AWS::ECS::ExpressGatewayService PrimaryContainer.Command':
    'measured: the shorter list replaces the stored one',
  'AWS::ECS::ExpressGatewayService PrimaryContainer.Environment':
    'measured: the shorter list replaces the stored one',
  'AWS::ECS::ExpressGatewayService PrimaryContainer.Secrets':
    'measured: the shorter list replaces the stored one',
  'AWS::EKS::Addon PodIdentityAssociations':
    'measured: the handler deletes the association the shorter list lacks, as under CloudFormation',
  'AWS::ElastiCache::ReplicationGroup CacheSecurityGroupNames':
    'measured: AWS lets no account create the cache security group a second entry needs',
  'AWS::ElastiCache::ReplicationGroup NodeGroupConfiguration':
    'measured: Cloud Control refuses the shorter list, and the deploy fails',
  'AWS::ElastiCache::User AuthenticationMode.Passwords':
    'measured: the shorter list replaces the stored one',
  'AWS::Events::Connection AuthParameters.InvocationHttpParameters.BodyParameters':
    'measured: the shorter list replaces the stored one',
  'AWS::Events::Connection AuthParameters.InvocationHttpParameters.HeaderParameters':
    'measured: the shorter list replaces the stored one',
  'AWS::Events::Connection AuthParameters.InvocationHttpParameters.QueryStringParameters':
    'measured: the shorter list replaces the stored one',
  'AWS::Events::Connection AuthParameters.OAuthParameters.OAuthHttpParameters.BodyParameters':
    'measured: the shorter list replaces the stored one',
  'AWS::Events::Connection AuthParameters.OAuthParameters.OAuthHttpParameters.HeaderParameters':
    'measured: the shorter list replaces the stored one',
  'AWS::Events::Connection AuthParameters.OAuthParameters.OAuthHttpParameters.QueryStringParameters':
    'measured: the shorter list replaces the stored one',
  'AWS::KinesisAnalyticsV2::Application ApplicationConfiguration.EnvironmentProperties.PropertyGroups':
    'measured: the shorter list replaces the stored one',
  'AWS::Lightsail::Database RelationalDatabaseParameters':
    'measured: CloudFormation leaves the parameter as it was, too',
  'AWS::MemoryDB::User AuthenticationMode.Passwords':
    'measured: the shorter list replaces the stored one',
  'AWS::OSIS::Pipeline VpcOptions.SecurityGroupIds':
    'measured: CloudFormation keeps the entry, too',
  'AWS::OSIS::Pipeline VpcOptions.SubnetIds': 'measured: CloudFormation keeps the entry, too',
  'AWS::RedshiftServerless::Workgroup SubnetIds':
    'measured: the shorter list replaces the stored one',
  'AWS::RedshiftServerless::Workgroup ConfigParameters':
    'measured: CloudFormation leaves the parameter as it was, too',
  'AWS::SageMaker::ImageVersion Aliases':
    'measured: the handler fails every change to it, under CloudFormation, too',
  'AWS::SageMaker::Space SpaceSettings.CustomFileSystems':
    'measured: the shorter list replaces the stored one',
  'AWS::SageMaker::Space SpaceSettings.JupyterLabAppSettings.CodeRepositories':
    'measured: the shorter list replaces the stored one',
  'AWS::SageMaker::Space SpaceSettings.JupyterServerAppSettings.LifecycleConfigArns':
    'measured: the shorter list replaces the stored one',
  'AWS::SageMaker::Space SpaceSettings.KernelGatewayAppSettings.CustomImages':
    'measured: the shorter list replaces the stored one',
  'AWS::SageMaker::Space SpaceSettings.KernelGatewayAppSettings.LifecycleConfigArns':
    'measured: the shorter list replaces the stored one',
  'AWS::EC2::LaunchTemplate TagSpecifications.*.Tags':
    'measured: CloudFormation keeps the tag on the launch template, too',
  'AWS::Transcribe::Vocabulary Phrases': 'measured: the shorter list replaces the stored one',
  'AWS::CloudFormation::StackSet StackInstancesGroup.*.DeploymentTargets.Accounts':
    'the removal step of the group deletes the stacks',
  'AWS::CloudFormation::StackSet StackInstancesGroup.*.DeploymentTargets.OrganizationalUnitIds':
    'the removal step of the group deletes the stacks',
  'AWS::CloudFormation::StackSet StackInstancesGroup.*.Regions':
    'the removal step of the group deletes the stacks',
  'AWS::Cognito::UserPool EnabledMfas': 'measured: the shorter list replaces the stored one',
  'AWS::Synthetics::Canary Replicas.*.Tags': 'the removal step of the replicas takes the tag off',
  'AWS::Lex::Bot BotLocales': 'measured: the shorter list replaces the stored one',
  'AWS::Lex::Bot TestBotAliasSettings.BotAliasLocaleSettings':
    'measured: the shorter list replaces the stored one',
  'AWS::Lex::Bot TestBotAliasSettings.ConversationLogSettings.AudioLogSettings':
    'measured: the shorter list replaces the stored one',
  'AWS::Lex::Bot TestBotAliasSettings.ConversationLogSettings.TextLogSettings':
    'measured: the shorter list replaces the stored one',
  'AWS::Synthetics::Canary VisualReference.BaseScreenshots':
    'measured: the shorter list replaces the stored one',
  'AWS::Synthetics::Canary VisualReferences.*.BaseScreenshots':
    'measured: the shorter list replaces the stored one',
  'AWS::Synthetics::Canary VisualReferences':
    'measured: CloudFormation keeps the browser taken out, too',
  'AWS::Synthetics::Canary ResourcesToReplicateTags':
    'measured: CloudFormation keeps the tags on the function, too',
  'AWS::Synthetics::Canary Replicas.*.ResourcesToReplicateTags':
    'measured: CloudFormation keeps the tags on the function, too',
  'AWS::GameLift::GameServerGroup VpcSubnets':
    'measured: CloudFormation keeps the subnet in the Auto Scaling group, too',
  'AWS::ElastiCache::CacheCluster CacheSecurityGroupNames': 'AWS has retired cache security groups',
  'AWS::ECS::Service VolumeConfigurations': 'AWS takes one volume configuration per service',
  'AWS::SSM::Document Attachments': 'measured: the shorter list replaces the stored one',
  'AWS::SSM::Document Attachments.*.Values': 'the entry goes with the attachment that holds it',
  'AWS::Glue::Table OpenTableFormatInput.IcebergInput.IcebergTableInput.PartitionSpec.Fields':
    'measured: the shorter list replaces the stored one',
  'AWS::Glue::Table OpenTableFormatInput.IcebergInput.IcebergTableInput.Schema.Fields':
    'measured: the shorter list replaces the stored one',
  'AWS::Glue::Table OpenTableFormatInput.IcebergInput.IcebergTableInput.Schema.IdentifierFieldIds':
    'measured: the shorter list replaces the stored one',
  'AWS::Glue::Table OpenTableFormatInput.IcebergInput.IcebergTableInput.WriteOrder.Fields':
    'measured: the shorter list replaces the stored one',
  'AWS::CloudFormation::StackSet StackInstancesGroup.*.ParameterOverrides':
    'measured: the shorter list replaces the stored one',
  'AWS::DeviceFarm::TestGridProject VpcConfig.SecurityGroupIds':
    'measured: the shorter list replaces the stored one',
  'AWS::DeviceFarm::TestGridProject VpcConfig.SubnetIds':
    'measured: the shorter list replaces the stored one',
  'AWS::AmazonMQ::Broker Users.*.Groups': 'measured: the shorter list replaces the stored one',
  'AWS::RAM::PermissionAssociation PermissionTemplateParameters':
    'measured: AWS refuses the shorter list, under CloudFormation, too',
  'AWS::RAM::PermissionAssociation PermissionTemplateParameters.*.Values':
    'measured: AWS refuses the shorter list, under CloudFormation, too',
  'AWS::RAM::ResourceShare PermissionArns': 'measured: CloudFormation keeps the permission, too',
  'AWS::RAM::ResourceShare PermissionTemplateParameters':
    'measured: CloudFormation keeps the entry, too',
  'AWS::RAM::ResourceShare PermissionTemplateParameters.*.PermissionTemplateParameters':
    'measured: CloudFormation keeps the entry, too',
  'AWS::RAM::ResourceShare PermissionTemplateParameters.*.PermissionTemplateParameters.*.Values':
    'measured: CloudFormation keeps the entry, too',
  'AWS::ApiGateway::Deployment StageDescription.MethodSettings':
    'the update step takes the entry off the stage, as CloudFormation does',
  'AWS::ApiGateway::Deployment StageDescription.Tags':
    'the update step takes the tag off the stage, as CloudFormation does',
  'AWS::RTBFabric::Link ModuleConfigurationList':
    'measured: the shorter list replaces the stored one',
  'AWS::MediaLive::SignalMap CloudWatchAlarmTemplateGroupIdentifiers':
    'measured: the shorter list replaces the stored one',
  'AWS::MediaLive::SignalMap EventBridgeRuleTemplateGroupIdentifiers':
    'measured: the shorter list replaces the stored one',
  'AWS::MediaLive::Input InputSecurityGroups':
    'measured: AWS takes exactly one security group, so none can leave',
  'AWS::NetworkManager::VpcAttachment NatGatewayRules':
    'measured: the shorter list replaces the stored one',
  'AWS::NetworkManager::SiteToSiteVpnAttachment NatGatewayRules':
    'measured: the shorter list replaces the stored one',
  'AWS::NetworkManager::DirectConnectGatewayAttachment NatGatewayRules':
    'measured: the shorter list replaces the stored one',
  'AWS::NetworkFirewall::Firewall NatGatewayCreateMappings':
    'measured: CloudFormation keeps the NAT gateway, too',
  'AWS::NetworkFirewall::Firewall NatGatewayCreateMappings.*.AllocationIds':
    'measured: CloudFormation keeps the NAT gateway, too',
  'AWS::NetworkFirewall::Firewall NatGatewayCreateMappings.*.PrivateIps':
    'measured: CloudFormation keeps the NAT gateway, too',
};

/**
 * Documents one request replaces whole, so no handler compares the lists inside them. By the
 * service's API unless the line says measured.
 */
export const REPLACED_WHOLE: Readonly<Record<string, string>> = {
  'AWS::AppFlow::ConnectorProfile ConnectorProfileConfig': 'UpdateConnectorProfile',
  'AWS::ApplicationInsights::Application ComponentMonitoringSettings.*':
    'UpdateComponentConfiguration takes the configuration of the component as one string',
  'AWS::Bedrock::AutomatedReasoningPolicy PolicyDefinition': 'measured on four of its lists',
  'AWS::BedrockAgentCore::OAuth2CredentialProvider Oauth2ProviderConfigInput':
    'measured on two of its lists',
  'AWS::CredentialBroker::CredentialProvider ProviderConfigurationInput':
    'UpdateCredentialProvider',
  'AWS::EC2::LaunchTemplate LaunchTemplateData':
    'each update creates a version from the whole of it',
  'AWS::QuickSight::Analysis Definition': 'UpdateAnalysis',
  'AWS::QuickSight::Analysis Parameters': 'UpdateAnalysis',
  'AWS::QuickSight::Analysis SourceEntity': 'UpdateAnalysis',
  'AWS::QuickSight::Dashboard Definition': 'UpdateDashboard creates a version from the whole of it',
  'AWS::QuickSight::Dashboard Parameters': 'UpdateDashboard creates a version from the whole of it',
  'AWS::QuickSight::Dashboard SourceEntity':
    'UpdateDashboard creates a version from the whole of it',
  'AWS::Lex::Bot BotLocales.*': 'measured on intents, slots, slot types and vocabulary',
  'AWS::RTBFabric::Link ModuleConfigurationList.*': 'UpdateLinkModuleFlow',
  'AWS::Synthetics::Canary VisualReference.BaseScreenshots.*': 'UpdateCanary',
  'AWS::Synthetics::Canary VisualReferences.*.BaseScreenshots.*': 'UpdateCanary',
  'AWS::ECS::Service Monitoring': 'measured on the metric configurations',
  'AWS::ECS::Service ServiceConnectConfiguration': 'measured on the services',
  'AWS::ECS::Service VolumeConfigurations.*': 'measured on the volume tags',
  'AWS::Glue::Table TableInput': 'UpdateTable',
  'AWS::KinesisFirehose::DeliveryStream AmazonOpenSearchServerlessDestinationConfiguration':
    'UpdateDestination',
  'AWS::KinesisFirehose::DeliveryStream AmazonopensearchserviceDestinationConfiguration':
    'UpdateDestination',
  'AWS::KinesisFirehose::DeliveryStream ElasticsearchDestinationConfiguration': 'UpdateDestination',
  'AWS::KinesisFirehose::DeliveryStream HttpEndpointDestinationConfiguration':
    'measured on the processor parameters',
  'AWS::KinesisFirehose::DeliveryStream IcebergDestinationConfiguration': 'UpdateDestination',
  'AWS::KinesisFirehose::DeliveryStream RedshiftDestinationConfiguration': 'UpdateDestination',
  'AWS::KinesisFirehose::DeliveryStream SnowflakeDestinationConfiguration': 'UpdateDestination',
  'AWS::KinesisFirehose::DeliveryStream SplunkDestinationConfiguration':
    'measured on the processors',
  'AWS::Pipes::Pipe SourceParameters': 'measured on the filters',
  'AWS::Pipes::Pipe TargetParameters': 'measured on the event bus, HTTP and ECS targets',
  'AWS::QuickSight::DataSet FieldFolders': 'UpdateDataSet',
  'AWS::QuickSight::DataSource Credentials': 'UpdateDataSource',
  'AWS::QuickSight::Template Definition': 'UpdateTemplate creates a version from the whole of it',
  'AWS::QuickSight::Template SourceEntity': 'UpdateTemplate creates a version from the whole of it',
};

/** Instructions to one request, not settings AWS holds: a shorter list takes nothing back. */
export const REQUEST_ONLY_LISTS: ReadonlySet<string> = new Set([
  'AWS::AppStream::Application AttributesToDelete',
  'AWS::AppStream::Fleet AttributesToDelete',
  'AWS::AppStream::Stack AttributesToDelete',
  'AWS::EC2::TransitGatewayVpcAttachment AddSubnetIds',
  'AWS::EC2::TransitGatewayVpcAttachment RemoveSubnetIds',
  'AWS::InternetMonitor::Monitor ResourcesToAdd',
  'AWS::InternetMonitor::Monitor ResourcesToRemove',
  'AWS::OpenSearchService::Domain AcceptedWarnings',
  'AWS::Route53Resolver::ResolverEndpoint UpdateIpAddresses',
  'AWS::SageMaker::ModelPackage AdditionalInferenceSpecificationsToAdd',
  'AWS::SageMaker::Endpoint ExcludeRetainedVariantProperties',
  'AWS::CloudFormation::StackSet OperationPreferences.RegionOrder',
  'AWS::FSx::Volume OpenZFSConfiguration.Options',
  'AWS::SageMaker::Cluster InstanceGroups.*.DeploymentConfig.AutoRollbackConfiguration',
  'AWS::SageMaker::InferenceComponent DeploymentConfig.AutoRollbackConfiguration.Alarms',
  'AWS::StepFunctions::StateMachineAlias DeploymentPreference.Alarms',
]);

export const UNREVIEWED_LIST_SHRINKS: ReadonlyMap<string, readonly string[]> = new Map([
  ['AWS::AppStream::AppBlockBuilder', ['AppBlockArns']],
  [
    'AWS::Athena::WorkGroup',
    [
      'WorkGroupConfigurationUpdates.MonitoringConfiguration.CloudWatchLoggingConfiguration.LogTypes.{}',
    ],
  ],
  ['AWS::AuditManager::Assessment', ['Scope.AwsServices']],
  ['AWS::CloudFront::AnycastIpList', ['IpamCidrConfigs']],
  [
    'AWS::CodeBuild::Project',
    ['Triggers.FilterGroups', 'Triggers.PullRequestBuildPolicy.ApproverRoles'],
  ],
  ['AWS::Cognito::IdentityPool', ['PushSync.ApplicationArns']],
  [
    'AWS::DataZone::Connection',
    [
      'Configurations',
      'Props.GlueProperties.GlueConnectionInput.PhysicalConnectionRequirements.SecurityGroupIdList',
      'Props.GlueProperties.GlueConnectionInput.PhysicalConnectionRequirements.SubnetIdList',
      'Props.GlueProperties.GlueConnectionInput.ValidateForComputeEnvironments',
    ],
  ],
  [
    'AWS::DataZone::DataSource',
    [
      'AssetFormsInput',
      'Configuration.SageMakerRunConfiguration.TrackingAssets.{}',
      'Configuration.GlueRunConfiguration.RelationalFilterConfigurations',
      'Configuration.RedshiftRunConfiguration.RelationalFilterConfigurations',
    ],
  ],
  ['AWS::DataZone::Project', ['UserParameters']],
  ['AWS::DevOpsAgent::Association', ['LinkedAssociationIds']],
  [
    'AWS::DevOpsAgent::Service',
    [
      'ServiceDetails.MCPServer.AuthorizationConfig.OAuthClientCredentials.Scopes',
      'ServiceDetails.MCPServerNewRelic.AuthorizationConfig.ApiKey.AlertPolicyIds',
      'ServiceDetails.MCPServerNewRelic.AuthorizationConfig.ApiKey.ApplicationIds',
      'ServiceDetails.MCPServerNewRelic.AuthorizationConfig.ApiKey.EntityGuids',
    ],
  ],
  ['AWS::ECS::Service', ['GatewayConnectors']],
  ['AWS::EVS::Environment', ['Hosts']],
  ['AWS::ElastiCache::GlobalReplicationGroup', ['RegionalConfigurations']],
  ['AWS::ElastiCache::ReplicationGroup', ['NodeGroupConfiguration.*.ReplicaAvailabilityZones']],
  ['AWS::Glue::Connection', ['ConnectionInput.ValidateForComputeEnvironments']],
  ['AWS::Kendra::FeaturedResultsSet', ['FeaturedDocuments']],
  [
    'AWS::Lambda::MicrovmImage',
    [
      'AdditionalOsCapabilities',
      'CpuConfigurations',
      'EgressNetworkConnectors',
      'EnvironmentVariables',
      'Resources',
    ],
  ],
  ['AWS::Lex::Bot', ['BotMembers', 'Replication.ReplicaRegions']],
  ['AWS::LicenseManager::Grant', ['AllowedOperations', 'Principals']],
  ['AWS::ManagedBlockchain::Accessor', ['Tags']],
  ['AWS::NetworkManager::ConnectAttachment', ['NatGatewayRules']],
  ['AWS::ODB::OdbNetwork', ['CrossRegionS3RestoreSources']],
  ['AWS::ODB::OdbPeeringConnection', ['AdditionalPeerNetworkCidrs']],
  ['AWS::ObservabilityAdmin::OrganizationTelemetryRule', ['Rule.Regions']],
  ['AWS::ObservabilityAdmin::TelemetryRule', ['Rule.Regions']],
  ['AWS::QuickSight::Analysis', ['FolderArns']],
  ['AWS::QuickSight::Assignment', ['Identities.{}']],
  ['AWS::QuickSight::Dashboard', ['FolderArns', 'LinkSharingConfiguration.Permissions']],
  ['AWS::QuickSight::DataSet', ['FolderArns']],
  ['AWS::QuickSight::DataSource', ['FolderArns']],
  ['AWS::QuickSight::Flow', ['Permissions']],
  ['AWS::QuickSight::VPCConnection', ['SubnetIds']],
  ['AWS::Redshift::RedshiftIdcApplication', ['ServiceIntegrations']],
  ['AWS::RedshiftServerless::ExpressConfiguration', ['LoggingConfiguration.S3TableNames']],
  ['AWS::RoboMaker::RobotApplication', ['Sources']],
  ['AWS::RoboMaker::SimulationApplication', ['Sources']],
  ['AWS::Route53GlobalResolver::FirewallDomainList', ['Domains']],
  ['AWS::SSMContacts::Contact', ['Plan']],
  ['AWS::SSMContacts::Plan', ['RotationIds']],
  [
    'AWS::SecurityAgent::Pentest',
    [
      'ReportFilters.ConfidenceLevels',
      'ReportFilters.FindingTypes',
      'ReportFilters.RiskLevels',
      'ReportFilters.RiskTypes',
      'ReportFilters.Statuses',
      'ReportFilters.TaskStatuses',
    ],
  ],
]);
