/** Where a property that AWS keeps after its removal holds the ids and ARNs of other resources. */
const SG: readonly [string, RegExp] = ['AWS::EC2::SecurityGroup', /^sg-[a-f0-9]+$/];
const SUBNET: readonly [string, RegExp] = ['AWS::EC2::Subnet', /^subnet-[a-f0-9]+$/];
const VPC: readonly [string, RegExp] = ['AWS::EC2::VPC', /^vpc-[a-f0-9]+$/];
const CERT: readonly [string, RegExp] = ['AWS::Transfer::Certificate', /^cert-[a-f0-9]+$/];
const DOMAIN: readonly [string, RegExp] = ['AWS::SecurityAgent::TargetDomain', /^td-[a-f0-9-]+$/];
export const RETAINED_ID_LISTS = new Map<string, ReadonlyMap<string, readonly [string, RegExp]>>([
  ['AWS::AmazonMQ::Broker', new Map([['SecurityGroups', SG]])],
  ['AWS::AutoScaling::AutoScalingGroup', new Map([['VPCZoneIdentifier', SUBNET]])],
  ['AWS::DocDB::DBCluster', new Map([['VpcSecurityGroupIds', SG]])],
  ['AWS::DAX::Cluster', new Map([['SecurityGroupIds', SG]])],
  ['AWS::DMS::InstanceProfile', new Map([['VpcSecurityGroups', SG]])],
  ['AWS::DMS::ReplicationInstance', new Map([['VpcSecurityGroupIds', SG]])],
  [
    'AWS::DocDBElastic::Cluster',
    new Map([
      ['SubnetIds', SUBNET],
      ['VpcSecurityGroupIds', SG],
    ]),
  ],
  ['AWS::EC2::ClientVpnEndpoint', new Map([['SecurityGroupIds', SG]])],
  ['AWS::ElastiCache::CacheCluster', new Map([['VpcSecurityGroupIds', SG]])],
  ['AWS::ElastiCache::ServerlessCache', new Map([['SecurityGroupIds', SG]])],
  ['AWS::MemoryDB::Cluster', new Map([['SecurityGroupIds', SG]])],
  ['AWS::RDS::DBProxy', new Map([['VpcSecurityGroupIds', SG]])],
  ['AWS::RDS::DBProxyEndpoint', new Map([['VpcSecurityGroupIds', SG]])],
  ['AWS::Redshift::Cluster', new Map([['VpcSecurityGroupIds', SG]])],
  ['AWS::SageMaker::Domain', new Map([['SubnetIds', SUBNET]])],
  ['AWS::SecurityAgent::AgentSpace', new Map([['TargetDomainIds', DOMAIN]])],
  ['AWS::Transfer::Profile', new Map([['CertificateIds', CERT]])],
]);

type ArnPath = readonly [targetType: string, ...members: string[]];
/** Kept properties that hold the ARNs of one type in members, or (no member) in the value itself. */
export const RETAINED_ARN_PATHS = new Map<string, ReadonlyMap<string, readonly ArnPath[]>>([
  [
    'AWS::ElasticLoadBalancingV2::Listener',
    new Map<string, readonly ArnPath[]>([
      ['MutualAuthentication', [['AWS::ElasticLoadBalancingV2::TrustStore', 'TrustStoreArn']]],
    ]),
  ],
  [
    'AWS::Elasticsearch::Domain',
    new Map<string, readonly ArnPath[]>([
      [
        'DomainEndpointOptions',
        [['AWS::CertificateManager::Certificate', 'CustomEndpointCertificateArn']],
      ],
    ]),
  ],
  [
    'AWS::OpenSearchService::Domain',
    new Map<string, readonly ArnPath[]>([
      [
        'DomainEndpointOptions',
        [['AWS::CertificateManager::Certificate', 'CustomEndpointCertificateArn']],
      ],
    ]),
  ],
  [
    'AWS::EMRServerless::Application',
    new Map<string, readonly ArnPath[]>([
      ['IdentityCenterConfiguration', [['AWS::SSO::Instance', 'IdentityCenterInstanceArn']]],
    ]),
  ],
  [
    'AWS::GroundStation::MissionProfile',
    new Map<string, readonly ArnPath[]>([
      [
        'StreamsKmsKey',
        [
          ['AWS::KMS::Key', 'KmsKeyArn'],
          ['AWS::KMS::Alias', 'KmsAliasArn'],
        ],
      ],
    ]),
  ],
  [
    'AWS::IVSChat::Room',
    new Map<string, readonly ArnPath[]>([
      ['LoggingConfigurationIdentifiers', [['AWS::IVSChat::LoggingConfiguration']]],
    ]),
  ],
  [
    'AWS::MediaConnect::FlowSource',
    new Map<string, readonly ArnPath[]>([
      ['GatewayBridgeSource', [['AWS::MediaConnect::Bridge', 'BridgeArn']]],
    ]),
  ],
  [
    'AWS::MSK::Cluster',
    new Map<string, readonly ArnPath[]>([
      ['ConfigurationInfo', [['AWS::MSK::Configuration', 'Arn']]],
    ]),
  ],
  [
    'AWS::NetworkSecurityManager::Deployment',
    new Map<string, readonly ArnPath[]>([
      ['AssociatedPolicyList', [['AWS::NetworkSecurityManager::Policy', 'PolicyArn']]],
      ['AssociatedScopeList', [['AWS::NetworkSecurityManager::Scope', 'ScopeArn']]],
    ]),
  ],
  [
    'AWS::NetworkSecurityManager::Policy',
    new Map<string, readonly ArnPath[]>([
      [
        'AssociatedTemplateAndRuleList',
        [
          ['AWS::NetworkSecurityManager::Template', 'TemplateArn'],
          ['AWS::NetworkSecurityManager::Rule', 'RuleArn'],
        ],
      ],
    ]),
  ],
  [
    'AWS::NetworkSecurityManager::Template',
    new Map<string, readonly ArnPath[]>([
      ['AssociatedRuleList', [['AWS::NetworkSecurityManager::Rule', 'RuleArn']]],
    ]),
  ],
  [
    'AWS::Redshift::RedshiftIdcApplication',
    new Map<string, readonly ArnPath[]>([
      ['AuthorizedTokenIssuerList', [['AWS::SSO::TrustedTokenIssuer', 'TrustedTokenIssuerArn']]],
    ]),
  ],
  [
    'AWS::ResilienceHubV2::Service',
    new Map<string, readonly ArnPath[]>([
      ['AssociatedSystems', [['AWS::ResilienceHubV2::System', 'SystemArn']]],
      ['DevOpsAgentConfiguration', [['AWS::DevOpsAgent::AgentSpace', 'AgentSpaceArn']]],
    ]),
  ],
  [
    'AWS::SecurityLake::DataLake',
    new Map<string, readonly ArnPath[]>([
      ['ReplicationConfiguration', [['AWS::IAM::Role', 'RoleArn']]],
    ]),
  ],
  [
    'AWS::Transfer::Connector',
    new Map<string, readonly ArnPath[]>([
      [
        'EgressConfig',
        [['AWS::VpcLattice::ResourceConfiguration', 'VpcLattice', 'ResourceConfigurationArn']],
      ],
    ]),
  ],
]);

/** Other kept references, each read by its own rule. */
export const RETAINED_OTHER_KEYS: ReadonlyMap<string, string> = new Map([
  ['AWS::AppConfig::ConfigurationProfile', 'KmsKeyIdentifier'],
  ['AWS::CustomerProfiles::Domain', 'DefaultEncryptionKey'],
  ['AWS::DSQL::Cluster', 'KmsEncryptionKey'],
  ['AWS::Lambda::EventSourceMapping', 'SourceAccessConfigurations'],
  ['AWS::MediaConnect::FlowSource', 'VpcInterfaceName'],
  ['AWS::Redshift::Cluster', 'ElasticIp'],
  ['AWS::SecurityLake::DataLake', 'EncryptionConfiguration'],
  ['AWS::WorkSpaces::Workspace', 'VolumeEncryptionKey'],
]);

const NAME = /^[a-z0-9._-]+$/i;
const DATABREW_NAME = /^[\w .-]+$/;
/** Kept properties that hold the name of another stack resource, as its id or one end of it. */
export const RETAINED_NAMES = new Map<string, ReadonlyMap<string, readonly [string, RegExp]>>([
  [
    'AWS::CodeDeploy::DeploymentGroup',
    new Map([['DeploymentConfigName', ['AWS::CodeDeploy::DeploymentConfig', NAME]]]),
  ],
  ['AWS::DAX::Cluster', new Map([['ParameterGroupName', ['AWS::DAX::ParameterGroup', NAME]]])],
  [
    'AWS::DataBrew::Job',
    new Map([
      ['DatasetName', ['AWS::DataBrew::Dataset', DATABREW_NAME]],
      ['ProjectName', ['AWS::DataBrew::Project', DATABREW_NAME]],
    ]),
  ],
  [
    'AWS::DMS::InstanceProfile',
    new Map([['SubnetGroupIdentifier', ['AWS::DMS::ReplicationSubnetGroup', NAME]]]),
  ],
  [
    'AWS::DocDB::DBCluster',
    new Map([['DBClusterParameterGroupName', ['AWS::DocDB::DBClusterParameterGroup', NAME]]]),
  ],
  [
    'AWS::ElastiCache::CacheCluster',
    new Map([['CacheParameterGroupName', ['AWS::ElastiCache::ParameterGroup', NAME]]]),
  ],
  [
    'AWS::MemoryDB::Cluster',
    new Map([['ParameterGroupName', ['AWS::MemoryDB::ParameterGroup', NAME]]]),
  ],
  [
    'AWS::Neptune::DBCluster',
    new Map([['DBClusterParameterGroupName', ['AWS::Neptune::DBClusterParameterGroup', NAME]]]),
  ],
  [
    'AWS::Neptune::DBInstance',
    new Map([['DBParameterGroupName', ['AWS::Neptune::DBParameterGroup', NAME]]]),
  ],
  [
    'AWS::RDS::DBCluster',
    new Map([
      ['DBClusterParameterGroupName', ['AWS::RDS::DBClusterParameterGroup', NAME]],
      ['Domain', ['AWS::DirectoryService::MicrosoftAD', /^d-[a-f0-9]+$/]],
    ]),
  ],
  [
    'AWS::RDS::DBInstance',
    new Map([
      ['DBParameterGroupName', ['AWS::RDS::DBParameterGroup', NAME]],
      ['OptionGroupName', ['AWS::RDS::OptionGroup', NAME]],
    ]),
  ],
  [
    'AWS::Redshift::Cluster',
    new Map([['SnapshotCopyGrantName', ['AWS::Redshift::SnapshotCopyGrant', NAME]]]),
  ],
  ['AWS::SSM::Association', new Map([['Name', ['AWS::SSM::Document', NAME]]])],
]);

/** These services store the name in lower case; a record may keep the template's spelling. */
export const LOWER_CASED_NAME_TYPES: ReadonlySet<string> = new Set([
  'AWS::DAX::ParameterGroup',
  'AWS::DMS::ReplicationSubnetGroup',
  'AWS::DocDB::DBClusterParameterGroup',
  'AWS::ElastiCache::ParameterGroup',
  'AWS::MemoryDB::ParameterGroup',
  'AWS::Neptune::DBClusterParameterGroup',
  'AWS::Neptune::DBParameterGroup',
  'AWS::RDS::DBClusterParameterGroup',
  'AWS::RDS::DBParameterGroup',
  'AWS::RDS::OptionGroup',
  'AWS::Redshift::SnapshotCopyGrant',
]);

type IdMember = readonly [member: string, targetType: string, pattern: RegExp];
/** Kept objects that hold bare ids in their members (a dotted path), each one id or a list. */
export const RETAINED_ID_MEMBERS: ReadonlyMap<
  string,
  ReadonlyMap<string, readonly IdMember[]>
> = new Map<string, ReadonlyMap<string, readonly IdMember[]>>([
  [
    'AWS::AppStream::Fleet',
    new Map<string, readonly IdMember[]>([
      ['DomainJoinInfo', [['DirectoryName', 'AWS::AppStream::DirectoryConfig', /./]]],
      [
        'VpcConfig',
        [
          ['SecurityGroupIds', ...SG],
          ['SubnetIds', ...SUBNET],
        ],
      ],
    ]),
  ],
  [
    'AWS::CodeBuild::Project',
    new Map<string, readonly IdMember[]>([
      [
        'VpcConfig',
        [
          ['SecurityGroupIds', ...SG],
          ['Subnets', ...SUBNET],
          ['VpcId', ...VPC],
        ],
      ],
    ]),
  ],
  [
    'AWS::CodeConnections::Host',
    new Map<string, readonly IdMember[]>([
      [
        'VpcConfiguration',
        [
          ['SecurityGroupIds', ...SG],
          ['SubnetIds', ...SUBNET],
          ['VpcId', ...VPC],
        ],
      ],
    ]),
  ],
  [
    'AWS::ECS::Service',
    new Map<string, readonly IdMember[]>([
      [
        'NetworkConfiguration',
        [
          ['AwsvpcConfiguration.SecurityGroups', ...SG],
          ['AwsvpcConfiguration.Subnets', ...SUBNET],
        ],
      ],
    ]),
  ],
  [
    'AWS::EMRServerless::Application',
    new Map<string, readonly IdMember[]>([
      [
        'NetworkConfiguration',
        [
          ['SecurityGroupIds', ...SG],
          ['SubnetIds', ...SUBNET],
        ],
      ],
    ]),
  ],
  [
    'AWS::SageMaker::Domain',
    new Map<string, readonly IdMember[]>([
      ['DefaultSpaceSettings', [['SecurityGroups', ...SG]]],
      ['DomainSettings', [['SecurityGroupIds', ...SG]]],
    ]),
  ],
  [
    'AWS::SageMaker::UserProfile',
    new Map<string, readonly IdMember[]>([['UserSettings', [['SecurityGroups', ...SG]]]]),
  ],
  [
    'AWS::WorkSpaces::Directory',
    new Map<string, readonly IdMember[]>([
      ['WorkspaceCreationProperties', [['CustomSecurityGroupId', ...SG]]],
    ]),
  ],
]);
