/**
 * #8040 batch 9, us-east-1. Each comparison removed one property through
 * Cloud Control and CloudFormation. We compared service reads on success
 * and both handler errors on refusal. Existing types keep their own rows.
 *
 * cfn-verdict: cc-top-level-removal-refusals-batch-9 (dated in scripts/cfn-verdicts.ts)
 */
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

// PR #8389: a Cloud Control `remove` of LoggingConfiguration left
// GetVectorBucketLogging answering an empty status, as CloudFormation's
// removal update did.
const LOGGING_8389: CcRemovalMeasurement = {
  measuredOn: '2026-12-16',
  evidence: '#8389',
  verdict: 'reset',
};

// go-to-k/cdkd#8559: AWS fixed CloudFormation's Cloud Map Service handler on
// 2026-12-10; batch 9 measured Description as kept before that fix reached
// us-east-1. Re-measured: a Cloud Control `remove` of Description or
// HealthCheckConfig clears it, as CloudFormation now does, and a `remove` of
// DnsConfig fails in both handlers.
const CLOUD_MAP_8559 = { measuredOn: '2026-12-18', evidence: '#8559' } as const;
const CLOUD_MAP_RESET_8559: CcRemovalMeasurement = { ...CLOUD_MAP_8559, verdict: 'reset' };
const CLOUD_MAP_DNS_CONFIG: CcRemovalMeasurement = {
  ...CLOUD_MAP_8559,
  verdict: 'refuse-cfn-fails',
  // The SDK provider refuses it in update() (removedDnsRecordsRefusal).
  onlyViaCloudControl: true,
  cause: 'Cloud Map cannot take the DNS configuration away from an existing DNS service',
  nextStep:
    'keep DnsConfig in the template, or replace the service, for example by giving it a new Name',
};

// Both handlers rejected a method with just the API, resource and HTTP verb.
const METHOD_AUTHORIZATION: CcRemovalMeasurement = {
  ...BATCH_9,
  verdict: 'refuse-cfn-fails',
  onlyViaCloudControl: true,
  cause: 'API Gateway requires an authorization type when updating a method',
  nextStep: 'keep AuthorizationType in the template or explicitly set the new authorization type',
};

// With only Scope and the other required key left, WAF rejected the null
// member on CloudFormation and Cloud Control rejected the missing key.
function requiredWebAclKey(property: 'DefaultAction' | 'VisibilityConfig'): CcRemovalMeasurement {
  return {
    ...BATCH_9,
    verdict: 'refuse-cfn-fails',
    onlyViaCloudControl: true,
    cause: `WAF requires ${property} when updating a web ACL`,
    nextStep: `keep ${property} in the template or specify its new value`,
  };
}

// PR #8543: one DocumentDB cluster per side, created with every property
// below declared and non-default, then updated without them (two groups of
// removals). CloudFormation and Cloud Control left the same values: Port went
// back to 27017 and the tags were removed; every other value stayed.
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
      Description: RESET_9,
      MetricsConfig: RESET_9,
      // AppSync stores no role for an HTTP source; the other types require one.
      ServiceRoleArn: neverHeld8672({ property: 'Type', values: ['HTTP'] }),
    },
  ],
  [
    'AWS::AppSync::Resolver',
    {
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
  ['AWS::EC2::SecurityGroup', { Tags: RESET_9, SecurityGroupEgress: RESET_10 }],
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
    { HealthEventsConfig: KEPT_9, MaxCityNetworksToMonitor: KEPT_9, Status: KEPT_9, Tags: RESET_9 },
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
    { UnreferencedFileRemoval: KEPT_12, StorageClassConfiguration: KEPT_9, Tags: RESET_9 },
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
  ['AWS::XRay::SamplingRule', { Tags: RESET_9 }],
];
