/**
 * What becomes of an entry taken out of a write-only top-level list on a type Cloud Control
 * updates. Every such list needs a verdict here, a LIST_ENTRY_REMOVALS step, or an
 * UNREVIEWED_LIST_SHRINKS line, which warns the user.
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
]);

export const UNREVIEWED_LIST_SHRINKS: ReadonlyMap<string, readonly string[]> = new Map([
  ['AWS::AppStream::AppBlockBuilder', ['AppBlockArns']],
  ['AWS::CloudFront::AnycastIpList', ['IpamCidrConfigs']],
  ['AWS::DevOpsAgent::Asset', ['Files']],
  ['AWS::DevOpsAgent::Association', ['LinkedAssociationIds']],
  ['AWS::EKS::Addon', ['PodIdentityAssociations']],
  ['AWS::EVS::Environment', ['Hosts']],
  ['AWS::ElastiCache::GlobalReplicationGroup', ['RegionalConfigurations']],
  ['AWS::Kendra::FeaturedResultsSet', ['FeaturedDocuments']],
  ['AWS::LicenseManager::Grant', ['AllowedOperations', 'Principals']],
  ['AWS::Lightsail::Database', ['RelationalDatabaseParameters']],
  ['AWS::ManagedBlockchain::Accessor', ['Tags']],
  [
    'AWS::MediaLive::SignalMap',
    ['CloudWatchAlarmTemplateGroupIdentifiers', 'EventBridgeRuleTemplateGroupIdentifiers'],
  ],
  ['AWS::NetworkFirewall::Firewall', ['NatGatewayCreateMappings']],
  ['AWS::NetworkManager::ConnectAttachment', ['NatGatewayRules']],
  ['AWS::NetworkManager::DirectConnectGatewayAttachment', ['NatGatewayRules']],
  ['AWS::NetworkManager::SiteToSiteVpnAttachment', ['NatGatewayRules']],
  ['AWS::NetworkManager::VpcAttachment', ['NatGatewayRules']],
  ['AWS::QuickSight::Analysis', ['FolderArns']],
  ['AWS::QuickSight::Dashboard', ['FolderArns']],
  ['AWS::QuickSight::DataSet', ['FolderArns']],
  ['AWS::QuickSight::DataSource', ['FolderArns']],
  ['AWS::QuickSight::Flow', ['Permissions']],
  ['AWS::QuickSight::VPCConnection', ['SubnetIds']],
  ['AWS::RAM::PermissionAssociation', ['PermissionTemplateParameters']],
  ['AWS::RAM::ResourceShare', ['PermissionArns', 'PermissionTemplateParameters']],
  ['AWS::RTBFabric::Link', ['ModuleConfigurationList']],
  ['AWS::RedshiftServerless::Workgroup', ['ConfigParameters', 'SubnetIds']],
  ['AWS::RoboMaker::RobotApplication', ['Sources']],
  ['AWS::RoboMaker::SimulationApplication', ['Sources']],
  ['AWS::SSMContacts::Contact', ['Plan']],
  ['AWS::SSMContacts::Plan', ['RotationIds']],
  ['AWS::SageMaker::ImageVersion', ['Aliases']],
  ['AWS::Transcribe::Vocabulary', ['Phrases']],
  [
    'AWS::ApplicationInsights::Application',
    ['ComponentMonitoringSettings', 'CustomComponents', 'LogPatternSets'],
  ],
  ['AWS::DataZone::Connection', ['Configurations']],
  ['AWS::DataZone::DataSource', ['AssetFormsInput']],
  ['AWS::DataZone::EnvironmentBlueprintConfiguration', ['ProvisioningConfigurations']],
  ['AWS::DataZone::Project', ['UserParameters']],
  ['AWS::ECS::Daemon', ['CapacityProviderArns']],
  ['AWS::ElastiCache::ReplicationGroup', ['CacheSecurityGroupNames', 'NodeGroupConfiguration']],
  ['AWS::MediaLive::Input', ['InputSecurityGroups']],
  ['AWS::ODB::OdbNetwork', ['CrossRegionS3RestoreSources']],
  ['AWS::ODB::OdbPeeringConnection', ['AdditionalPeerNetworkCidrs']],
  ['AWS::Redshift::RedshiftIdcApplication', ['ServiceIntegrations']],
  ['AWS::Route53GlobalResolver::FirewallDomainList', ['Domains']],
]);
