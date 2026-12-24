/** Where a property that AWS keeps after its removal holds the ids and ARNs of other resources. */
const SG: readonly [string, RegExp] = ['AWS::EC2::SecurityGroup', /^sg-[a-f0-9]+$/];
const SUBNET: readonly [string, RegExp] = ['AWS::EC2::Subnet', /^subnet-[a-f0-9]+$/];
const CERT: readonly [string, RegExp] = ['AWS::Transfer::Certificate', /^cert-[a-f0-9]+$/];
const DOMAIN: readonly [string, RegExp] = ['AWS::SecurityAgent::TargetDomain', /^td-[a-f0-9-]+$/];
export const RETAINED_ID_LISTS = new Map<string, ReadonlyMap<string, readonly [string, RegExp]>>([
  ['AWS::AmazonMQ::Broker', new Map([['SecurityGroups', SG]])],
  ['AWS::DocDB::DBCluster', new Map([['VpcSecurityGroupIds', SG]])],
  ['AWS::DAX::Cluster', new Map([['SecurityGroupIds', SG]])],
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

/** Kept references whose name does not end in Id(s) or Arn(s). */
export const RETAINED_OTHER_KEYS: ReadonlyMap<string, string> = new Map([
  ['AWS::DAX::Cluster', 'ParameterGroupName'],
  ['AWS::DMS::InstanceProfile', 'SubnetGroupIdentifier'],
  ['AWS::Redshift::Cluster', 'ElasticIp'],
  ['AWS::SecurityLake::DataLake', 'EncryptionConfiguration'],
  ['AWS::WorkSpaces::Workspace', 'VolumeEncryptionKey'],
]);

type IdMember = readonly [member: string, targetType: string, pattern: RegExp];
/** Kept objects that hold bare ids in their members, each one id or a list. */
export const RETAINED_ID_MEMBERS: ReadonlyMap<
  string,
  { readonly key: string; readonly members: readonly IdMember[] }
> = new Map([
  [
    'AWS::AppStream::Fleet',
    {
      key: 'DomainJoinInfo',
      members: [['DirectoryName', 'AWS::AppStream::DirectoryConfig', /./]],
    },
  ],
  [
    'AWS::CodeConnections::Host',
    {
      key: 'VpcConfiguration',
      members: [
        ['SecurityGroupIds', ...SG],
        ['SubnetIds', ...SUBNET],
        ['VpcId', 'AWS::EC2::VPC', /^vpc-[a-f0-9]+$/],
      ],
    },
  ],
  [
    'AWS::WorkSpaces::Directory',
    { key: 'WorkspaceCreationProperties', members: [['CustomSecurityGroupId', ...SG]] },
  ],
]);
