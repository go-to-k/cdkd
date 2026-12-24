/** cfn-verdict: cc-top-level-removal-refusals-batch-9 (dated in scripts/cfn-verdicts.ts) */
import { refusedViaCc16 } from './cc-top-level-removals-batch-16.js';
import { KEPT_8874 } from './cc-lifted-removal-rows.js';
import { KEPT_14, RESET_14 } from './cc-top-level-removals-batch-14.js';
import { refusedViaCc13 } from './cc-top-level-removals-batch-13.js';
import { KEPT_12, RESET_12, refused12 } from './cc-top-level-removals-batch-12.js';
import { refused11 } from './cc-top-level-removals-batch-11.js';
import {
  APPSYNC_RESOLVER_10,
  KEPT_10,
  RESET_10,
  neverHeld8672,
  omitted10,
  refusedViaCc10,
} from './cc-top-level-removals-batch-10.js';
import type { CcRemovalMeasurement } from './cc-top-level-removals.js';

const BATCH_9 = { measuredOn: '2026-12-15', evidence: '#8040' } as const;
export const RESET_9: CcRemovalMeasurement = { ...BATCH_9, verdict: 'reset' };
export const KEPT_9: CcRemovalMeasurement = { ...BATCH_9, verdict: 'kept-cfn-parity' };

const LOGGING_8389: CcRemovalMeasurement = {
  measuredOn: '2026-12-16',
  evidence: '#8389',
  verdict: 'reset',
};

const CLOUD_MAP_8559 = { measuredOn: '2026-12-18', evidence: '#8559' } as const;
const CLOUD_MAP_RESET_8559: CcRemovalMeasurement = { ...CLOUD_MAP_8559, verdict: 'reset' };
const CLOUD_MAP_DNS_CONFIG: CcRemovalMeasurement = {
  ...CLOUD_MAP_8559,
  verdict: 'refuse-cfn-fails',
  onlyViaCloudControl: true,
  cause: 'Cloud Map cannot take the DNS configuration away from an existing DNS service',
  nextStep:
    'keep DnsConfig in the template, or replace the service, for example by giving it a new Name',
};

const METHOD_AUTHORIZATION: CcRemovalMeasurement = {
  ...BATCH_9,
  verdict: 'refuse-cfn-fails',
  onlyViaCloudControl: true,
  cause: 'API Gateway requires an authorization type when updating a method',
  nextStep: 'keep AuthorizationType in the template or explicitly set the new authorization type',
};

function requiredWebAclKey(property: 'DefaultAction' | 'VisibilityConfig'): CcRemovalMeasurement {
  return {
    ...BATCH_9,
    verdict: 'refuse-cfn-fails',
    onlyViaCloudControl: true,
    cause: `WAF requires ${property} when updating a web ACL`,
    nextStep: `keep ${property} in the template or specify its new value`,
  };
}

const DOCDB_8543 = { measuredOn: '2026-12-17', evidence: '#8543' } as const;
const DOCDB_RESET: CcRemovalMeasurement = { ...DOCDB_8543, verdict: 'reset' };
const DOCDB_KEPT: CcRemovalMeasurement = { ...DOCDB_8543, verdict: 'kept-cfn-parity' };

export const CC_TOP_LEVEL_REMOVALS_BATCH_9: ReadonlyArray<
  readonly [string, Readonly<Record<string, CcRemovalMeasurement>>]
> = [
  ['AWS::ApiGateway::Deployment', { Description: RESET_9 }],
  [
    'AWS::ApiGateway::Method',
    {
      AuthorizerId: refusedViaCc16(
        'API Gateway requires AuthorizerId while AuthorizationType is CUSTOM or COGNITO_USER_POOLS',
        'keep AuthorizerId, or set AuthorizationType to a value other than CUSTOM or COGNITO_USER_POOLS in the same deploy',
        {
          onlyWhileSiblingValue: {
            property: 'AuthorizationType',
            values: ['CUSTOM', 'COGNITO_USER_POOLS'],
          },
        }
      ),
      ApiKeyRequired: RESET_9,
      AuthorizationType: METHOD_AUTHORIZATION,
      Integration: RESET_9,
      MethodResponses: RESET_9,
      OperationName: RESET_9,
      RequestModels: RESET_9,
      RequestParameters: RESET_9,
      RequestValidatorId: RESET_9,
      AuthorizationScopes: RESET_10,
    },
  ],
  [
    'AWS::ApiGateway::Stage',
    {
      AccessLogSetting: KEPT_14,
      DeploymentId: KEPT_9,
      Description: KEPT_9,
      MethodSettings: RESET_9,
      Tags: RESET_9,
      Variables: RESET_9,
      CacheClusterEnabled: KEPT_10,
      CacheClusterSize: KEPT_10,
      CanarySetting: KEPT_10,
      ClientCertificateId: KEPT_10,
      DocumentationVersion: KEPT_10,
      TracingEnabled: KEPT_10,
    },
  ],
  [
    'AWS::ApiGatewayV2::Integration',
    {
      IntegrationSubtype: refusedViaCc16(
        'an AWS_PROXY integration without IntegrationSubtype needs IntegrationUri',
        'keep IntegrationSubtype, or declare IntegrationUri and IntegrationMethod without RequestParameters in the same deploy',
        { onlyWhileUndeclared: ['IntegrationUri'] }
      ),
      TlsConfig: KEPT_14,
      Description: KEPT_9,
      PassthroughBehavior: KEPT_9,
      RequestTemplates: KEPT_9,
      TemplateSelectionExpression: KEPT_9,
      TimeoutInMillis: KEPT_9,
      ConnectionId: KEPT_10,
      ConnectionType: KEPT_10,
      ContentHandlingStrategy: KEPT_10,
      CredentialsArn: KEPT_10,
      IntegrationMethod: KEPT_10,
      IntegrationUri: KEPT_10,
      PayloadFormatVersion: KEPT_10,
      RequestParameters: KEPT_10,
      ResponseParameters: KEPT_10,
    },
  ],
  [
    'AWS::ApiGatewayV2::Route',
    {
      ApiKeyRequired: KEPT_9,
      AuthorizationType: KEPT_9,
      ModelSelectionExpression: KEPT_9,
      OperationName: KEPT_9,
      RequestModels: KEPT_9,
      RouteResponseSelectionExpression: KEPT_9,
      Target: KEPT_9,
      AuthorizationScopes: RESET_10,
    },
  ],
  [
    'AWS::AppSync::DataSource',
    {
      DynamoDBConfig: refusedViaCc16(
        'AppSync requires DynamoDBConfig while Type is AMAZON_DYNAMODB',
        'keep DynamoDBConfig, or set Type to a value other than AMAZON_DYNAMODB in the same deploy',
        { onlyWhileSiblingValue: { property: 'Type', values: ['AMAZON_DYNAMODB'] } }
      ),
      ElasticsearchConfig: refusedViaCc16(
        'AppSync requires ElasticsearchConfig while Type is AMAZON_ELASTICSEARCH',
        'keep ElasticsearchConfig, or set Type to a value other than AMAZON_ELASTICSEARCH in the same deploy',
        { onlyWhileSiblingValue: { property: 'Type', values: ['AMAZON_ELASTICSEARCH'] } }
      ),
      EventBridgeConfig: refusedViaCc16(
        'AppSync requires EventBridgeConfig while Type is AMAZON_EVENTBRIDGE',
        'keep EventBridgeConfig, or set Type to a value other than AMAZON_EVENTBRIDGE in the same deploy',
        { onlyWhileSiblingValue: { property: 'Type', values: ['AMAZON_EVENTBRIDGE'] } }
      ),
      HttpConfig: refusedViaCc16(
        'AppSync requires HttpConfig while Type is HTTP',
        'keep HttpConfig, or set Type to a value other than HTTP in the same deploy',
        { onlyWhileSiblingValue: { property: 'Type', values: ['HTTP'] } }
      ),
      LambdaConfig: refusedViaCc16(
        'AppSync requires LambdaConfig while Type is AWS_LAMBDA',
        'keep LambdaConfig, or set Type to a value other than AWS_LAMBDA in the same deploy',
        { onlyWhileSiblingValue: { property: 'Type', values: ['AWS_LAMBDA'] } }
      ),
      OpenSearchServiceConfig: refusedViaCc16(
        'AppSync requires OpenSearchServiceConfig while Type is AMAZON_OPENSEARCH_SERVICE',
        'keep OpenSearchServiceConfig, or set Type to a value other than AMAZON_OPENSEARCH_SERVICE in the same deploy',
        { onlyWhileSiblingValue: { property: 'Type', values: ['AMAZON_OPENSEARCH_SERVICE'] } }
      ),
      RelationalDatabaseConfig: refusedViaCc16(
        'AppSync requires RelationalDatabaseConfig while Type is RELATIONAL_DATABASE',
        'keep RelationalDatabaseConfig, or set Type to a value other than RELATIONAL_DATABASE in the same deploy',
        { onlyWhileSiblingValue: { property: 'Type', values: ['RELATIONAL_DATABASE'] } }
      ),
      Description: RESET_9,
      MetricsConfig: RESET_9,
      ServiceRoleArn: neverHeld8672({ property: 'Type', values: ['HTTP'] }),
    },
  ],
  [
    'AWS::AppSync::Resolver',
    {
      DataSourceName: refusedViaCc16(
        'AppSync requires DataSourceName while Kind is UNIT',
        'keep DataSourceName, or set Kind to a value other than UNIT in the same deploy',
        { onlyWhileSiblingValue: { property: 'Kind', values: ['UNIT'], orUndeclared: true } }
      ),
      PipelineConfig: refusedViaCc16(
        'AppSync requires PipelineConfig while Kind is PIPELINE',
        'keep PipelineConfig, or set Kind to a value other than PIPELINE in the same deploy',
        { onlyWhileSiblingValue: { property: 'Kind', values: ['PIPELINE'] } }
      ),
      MetricsConfig: RESET_9,
      ...APPSYNC_RESOLVER_10,
      CachingConfig: RESET_10,
      MaxBatchSize: RESET_10,
      SyncConfig: RESET_10,
    },
  ],
  [
    'AWS::B2BI::Transformer',
    {
      SampleDocument: KEPT_14,
      SampleDocuments: KEPT_14,
      EdiType: KEPT_9,
      FileFormat: KEPT_9,
      InputConversion: KEPT_9,
      Mapping: KEPT_9,
      MappingTemplate: KEPT_9,
      OutputConversion: KEPT_9,
      Tags: RESET_9,
    },
  ],
  ['AWS::Bedrock::RetrievalInstruction', { Tags: RESET_12, Description: RESET_9 }],
  [
    'AWS::DocDB::DBCluster',
    {
      MasterUserSecretKmsKeyId: KEPT_14,
      NetworkType: KEPT_14,
      BackupRetentionPeriod: DOCDB_KEPT,
      CopyTagsToSnapshot: DOCDB_KEPT,
      DBClusterParameterGroupName: DOCDB_KEPT,
      DeletionProtection: DOCDB_KEPT,
      EnableCloudwatchLogsExports: DOCDB_KEPT,
      EngineVersion: DOCDB_KEPT,
      Port: DOCDB_RESET,
      PreferredBackupWindow: DOCDB_KEPT,
      PreferredMaintenanceWindow: DOCDB_KEPT,
      ServerlessV2ScalingConfiguration: DOCDB_KEPT,
      StorageType: DOCDB_KEPT,
      Tags: DOCDB_RESET,
      VpcSecurityGroupIds: DOCDB_KEPT,
    },
  ],
  [
    'AWS::DynamoDB::Table',
    {
      BillingMode: refusedViaCc16(
        'without BillingMode the table is PROVISIONED, which needs ProvisionedThroughput',
        'keep BillingMode, or declare ProvisionedThroughput in the same deploy',
        { onlyWhileUndeclared: ['ProvisionedThroughput'] }
      ),
      ProvisionedThroughput: refusedViaCc16(
        'DynamoDB requires ProvisionedThroughput while BillingMode is PROVISIONED',
        'keep ProvisionedThroughput, or set BillingMode to PAY_PER_REQUEST in the same deploy',
        {
          onlyWhileSiblingValue: {
            property: 'BillingMode',
            values: ['PROVISIONED'],
            orUndeclared: true,
          },
        }
      ),
      OnDemandThroughput: RESET_9,
      StreamSpecification: RESET_9,
      TableClass: RESET_9,
      Tags: RESET_9,
      TimeToLiveSpecification: RESET_9,
      AttributeDefinitions: refusedViaCc10(
        "a table's key schema needs its attribute definitions; both handlers fail the update",
        'keep AttributeDefinitions in the template'
      ),
      ContributorInsightsSpecification: RESET_10,
      DeletionProtectionEnabled: RESET_10,
      GlobalSecondaryIndexes: RESET_10,
      KinesisStreamSpecification: RESET_10,
      PointInTimeRecoverySpecification: RESET_10,
      ResourcePolicy: RESET_10,
      SSESpecification: RESET_10,
      VectorIndexes: RESET_10,
      WarmThroughput: KEPT_10,
    },
  ],
  ['AWS::EC2::InternetGateway', { Tags: RESET_9 }],
  ['AWS::EC2::NetworkAcl', { Tags: RESET_9 }],
  ['AWS::EC2::RouteTable', { Tags: RESET_9 }],
  [
    'AWS::EC2::SecurityGroup',
    {
      MaxRules: { measuredOn: '2026-12-23', evidence: '#9015', verdict: 'reset' },
      Tags: RESET_9,
      SecurityGroupEgress: RESET_10,
    },
  ],
  ['AWS::EC2::SecurityGroupIngress', { Description: RESET_9 }],
  [
    'AWS::EC2::Subnet',
    {
      AssignIpv6AddressOnCreation: KEPT_9,
      EnableDns64: KEPT_9,
      MapPublicIpOnLaunch: KEPT_9,
      PrivateDnsNameOptionsOnLaunch: KEPT_9,
      Tags: RESET_9,
      Ipv6CidrBlock: RESET_10,
    },
  ],
  ['AWS::EC2::SubnetCidrReservation', { Tags: RESET_9 }],
  [
    'AWS::EC2::VPC',
    {
      EnableDnsHostnames: RESET_9,
      EnableDnsSupport: RESET_9,
      Tags: RESET_9,
      InstanceTenancy: RESET_10,
    },
  ],
  [
    'AWS::EC2::VPCEndpoint',
    {
      SecurityGroupIds: refusedViaCc13(
        'An interface VPC endpoint must always have at least one security group',
        'keep SecurityGroupIds in the template'
      ),
      RouteTableIds: RESET_9,
      Tags: RESET_9,
      DnsOptions: omitted10(
        'the Cloud Control patch removes create-only DnsOptions members, which it refuses'
      ),
      IpAddressType: KEPT_10,
      PolicyDocument: RESET_10,
      PrivateDnsEnabled: KEPT_10,
      SubnetIds: RESET_10,
    },
  ],
  [
    'AWS::ECR::Repository',
    {
      ImageTagMutabilityExclusionFilters: refusedViaCc16(
        'ECR requires ImageTagMutabilityExclusionFilters while ImageTagMutability is IMMUTABLE_WITH_EXCLUSION or MUTABLE_WITH_EXCLUSION',
        'keep ImageTagMutabilityExclusionFilters, or set ImageTagMutability to a value other than IMMUTABLE_WITH_EXCLUSION or MUTABLE_WITH_EXCLUSION in the same deploy',
        {
          onlyWhileSiblingValue: {
            property: 'ImageTagMutability',
            values: ['IMMUTABLE_WITH_EXCLUSION', 'MUTABLE_WITH_EXCLUSION'],
          },
        }
      ),
      ImageScanningConfiguration: KEPT_9,
      ImageTagMutability: KEPT_9,
      LifecyclePolicy: RESET_9,
      RepositoryPolicyText: RESET_9,
      Tags: RESET_9,
    },
  ],
  [
    'AWS::ECS::Cluster',
    {
      CapacityProviders: RESET_9,
      ClusterSettings: KEPT_9,
      Configuration: KEPT_9,
      DefaultCapacityProviderStrategy: RESET_9,
      Tags: RESET_9,
    },
  ],
  ['AWS::ElastiCache::SubnetGroup', { Tags: RESET_9 }],
  [
    'AWS::ElasticLoadBalancingV2::TargetGroup',
    {
      HealthCheckIntervalSeconds: KEPT_9,
      HealthCheckPath: KEPT_9,
      HealthCheckPort: RESET_9,
      HealthCheckProtocol: KEPT_9,
      HealthCheckTimeoutSeconds: KEPT_9,
      HealthyThresholdCount: KEPT_9,
      Matcher: KEPT_9,
      Tags: RESET_9,
      TargetGroupAttributes: KEPT_9,
      UnhealthyThresholdCount: KEPT_9,
      HealthCheckEnabled: KEPT_10,
      TargetControlPort: refusedViaCc10(
        'Elastic Load Balancing cannot change the target control port',
        'keep TargetControlPort in the template, or replace the target group'
      ),
      Targets: RESET_10,
    },
  ],
  [
    'AWS::Glue::Workflow',
    {
      DefaultRunProperties: RESET_9,
      Description: RESET_9,
      MaxConcurrentRuns: RESET_9,
      Tags: RESET_9,
    },
  ],
  [
    'AWS::InternetMonitor::Monitor',
    {
      InternetMeasurementsLogDelivery: KEPT_14,
      Resources: KEPT_14,
      TrafficPercentageToMonitor: KEPT_14,
      HealthEventsConfig: KEPT_9,
      MaxCityNetworksToMonitor: KEPT_9,
      Status: KEPT_9,
      Tags: RESET_9,
    },
  ],
  ['AWS::MediaTailor::LiveSource', { Tags: RESET_9 }],
  ['AWS::MediaTailor::VodSource', { Tags: RESET_9 }],
  [
    'AWS::MemoryDB::SubnetGroup',
    {
      Tags: RESET_9,
      Description: refused11(
        'MemoryDB rejects a subnet group update with nothing to modify ("No modifications were requested")',
        'keep Description in the template',
        { onlyWhileSetUnchanged: 'SubnetIds' }
      ),
    },
  ],
  ['AWS::NetworkManager::ContextStore', { Description: KEPT_9, Tags: RESET_9 }],
  [
    'AWS::RUM::AppMonitor',
    {
      CwLogEnabled: KEPT_14,
      DeobfuscationConfiguration: KEPT_14,
      ResourcePolicy: RESET_14,
      AppMonitorConfiguration: KEPT_9,
      CustomEvents: KEPT_9,
      Domain: KEPT_9,
      DomainList: KEPT_9,
      Tags: RESET_9,
    },
  ],
  ['AWS::Redshift::ClusterSubnetGroup', { Tags: RESET_9 }],
  ['AWS::Rekognition::Dataset', { Tags: RESET_9 }],
  [
    'AWS::S3::Bucket',
    {
      AccelerateConfiguration: KEPT_9,
      CorsConfiguration: RESET_9,
      IntelligentTieringConfigurations: RESET_9,
      MetricsConfigurations: RESET_9,
      OwnershipControls: RESET_9,
      Tags: RESET_9,
      AbacStatus: RESET_10,
      AnalyticsConfigurations: RESET_10,
      BucketEncryption: RESET_10,
      DefaultStorageClass: RESET_10,
      InventoryConfigurations: RESET_10,
      LoggingConfiguration: RESET_10,
      NotificationConfiguration: RESET_10,
      ObjectLockConfiguration: RESET_10,
      ObjectLockEnabled: omitted10(
        'Cloud Control fails the update ("Object lock configuration can only be set on Object lock enabled buckets"); S3 cannot turn Object Lock off'
      ),
      PublicAccessBlockConfiguration: RESET_10,
      VersioningConfiguration: RESET_10,
      WebsiteConfiguration: RESET_10,
    },
  ],
  [
    'AWS::S3Tables::TableBucket',
    {
      EncryptionConfiguration: RESET_14,
      LoggingConfiguration: RESET_14,
      MetricsConfiguration: RESET_14,
      ReplicationConfiguration: RESET_14,
      UnreferencedFileRemoval: KEPT_12,
      StorageClassConfiguration: KEPT_9,
      Tags: RESET_9,
    },
  ],
  ['AWS::S3Vectors::VectorBucket', { LoggingConfiguration: LOGGING_8389, Tags: RESET_9 }],
  ['AWS::SSM::Parameter', { DataType: KEPT_9, Tags: RESET_9 }],
  ['AWS::ServiceDiscovery::HttpNamespace', { Description: RESET_9, Tags: RESET_9 }],
  [
    'AWS::ServiceDiscovery::Service',
    {
      Description: CLOUD_MAP_RESET_8559,
      DnsConfig: CLOUD_MAP_DNS_CONFIG,
      HealthCheckConfig: CLOUD_MAP_RESET_8559,
      ServiceAttributes: RESET_9,
      Tags: RESET_9,
    },
  ],
  ['AWS::Transcribe::CallAnalyticsCategory', { Tags: RESET_9 }],
  ['AWS::Transcribe::Vocabulary', { Tags: RESET_9 }],
  [
    'AWS::WAFv2::WebACL',
    {
      AnalyticsConfig: RESET_14,
      MonetizationConfig: RESET_14,
      AssociationConfig: RESET_9,
      CaptchaConfig: RESET_9,
      ChallengeConfig: RESET_9,
      CustomResponseBodies: RESET_9,
      DataProtectionConfig: RESET_9,
      DefaultAction: requiredWebAclKey('DefaultAction'),
      Description: RESET_9,
      OnSourceDDoSProtectionConfig: RESET_9,
      Rules: RESET_9,
      Tags: RESET_9,
      TokenDomains: RESET_9,
      VisibilityConfig: requiredWebAclKey('VisibilityConfig'),
    },
  ],
  ['AWS::WellArchitected::ReviewTemplate', { Notes: KEPT_9, Tags: RESET_9 }],
  [
    'AWS::WellArchitected::Workload',
    {
      Industry: KEPT_12,
      ReviewOwner: refused12(
        'Well-Architected rejects removal of an assigned review owner as an invalid owner acknowledgement',
        'keep ReviewOwner or specify a new owner'
      ),
      AccountIds: KEPT_9,
      ArchitecturalDesign: KEPT_9,
      AwsRegions: KEPT_9,
      IndustryType: KEPT_9,
      NonAwsRegions: KEPT_9,
      Notes: KEPT_9,
      PillarPriorities: KEPT_9,
      Tags: RESET_9,
    },
  ],
  [
    'AWS::XRay::SamplingRule',
    {
      RuleName: KEPT_14,
      SamplingRuleRecord: KEPT_8874,
      SamplingRuleUpdate: KEPT_8874,
      Tags: RESET_9,
    },
  ],
];
