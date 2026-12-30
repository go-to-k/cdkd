/**
 * Every top-level property whose REMOVAL from a template makes an SDK
 * provider's `update()` send something it would not send had the property
 * never been there (go-to-k/cdkd#7506): a reset value (`[]`, `false`, `0`,
 * `''`), a `Delete*` / `Disable*` / `Stop*` call, or a whole-resource call
 * that now carries the rest. The wire harness's `update-remove` probe finds
 * them (`removalResets` in `sdk-wire-harness.ts`), and `describeWireCases`
 * fails on one this file does not list, and on a row whose removal no
 * longer sends anything.
 *
 * Each row cites the issue (or PR) whose text carries the CloudFormation
 * A/B for that removal: deploy with the property set, deploy again with it
 * removed, read the live value (the method of go-to-k/cdkd#5004). A row
 * cites a KEEP measurement too when `update()` still sends a call for the
 * rest of the resource and that call leaves the value in place.
 *
 * - A NEW reset: measure it first, then add `Property: '#<issue>'`. Where
 *   CloudFormation keeps the value, make `update()` send nothing for it
 *   instead; the probe is then silent and no row is needed. Where
 *   CloudFormation's own update FAILS on the removal, cite the issue
 *   whose A/B names cdkd's recorded deviation (`SsmAssociations`, #5884).
 * - `UNMEASURED` marks the rows that predate this check. Never add one:
 *   `MAX_UNMEASURED` is their exact count, pinned in
 *   `sdk-wire-coverage.test.ts`, and only goes down. Measuring a row
 *   replaces its marker with the issue; a KEEP fix deletes the row. Either
 *   way, lower `MAX_UNMEASURED` by one. Parallel PRs each lowering it
 *   conflict on rebase: keep both sides' rows and set the count the test
 *   reports. The rows still `UNMEASURED` each need input this account
 *   cannot supply (an owned domain, an Outpost, an account enablement, a
 *   feature AWS does not offer here yet). Measuring them is not planned;
 *   go-to-k/cdkd#7665 (closed) records each blocker and how to re-check it,
 *   should a user need one of these types.
 *
 * Bounds: only the template-update path is probed. A nested member's
 * removal is `sdk-wire-nested-removals.ts`'s (go-to-k/cdkd#7683), and the
 * rollback revert arms (`replayingState`) are not probed. The
 * probe sees a reset only when the wire DIFFERS from the never-declared
 * side: an `update()` that sends one call on every update and fills a
 * removed property with a default that the never-declared side gets too is
 * silent here, and so is a property whose removal throws.
 */

/** The legacy marker: a removal that sends something, with no CloudFormation A/B cited yet. */
export const UNMEASURED = 'unmeasured';

/** An issue carrying the CloudFormation A/B for the removal, or the legacy marker. */
export type Evidence = `#${number}` | typeof UNMEASURED;

/** The exact number of `UNMEASURED` rows. Lower it with each row measured or removed; never raise it. */
export const MAX_UNMEASURED = 7;

/** This file, as a failure message names it. */
export const REMOVAL_LEDGER_FILE = 'tests/unit/provisioning/sdk-wire-removal-resets.ts';

/** The failure for removals of `resourceType` that send something but have no row here. */
export function unrecordedRemovalMessage(resourceType: string, keys: readonly string[]): string {
  return (
    `${resourceType}: removing ${keys.join(', ')} from a template makes update() send something ` +
    `(a reset), and ${REMOVAL_LEDGER_FILE} has no row for it. Measure what CloudFormation does on ` +
    'the same removal (deploy with it set, deploy with it removed, read the live value: the A/B of ' +
    "go-to-k/cdkd#5004), then add `<Property>: '#<issue carrying the A/B>'` under the type; " +
    'if CloudFormation keeps the value, make update() send nothing for it instead.'
  );
}

/** Resource type -> property -> the measurement of its removal. */
export const REMOVAL_RESETS: Record<string, Record<string, Evidence>> = {
  'AWS::ApiGateway::Account': {
    CloudWatchRoleArn: '#7538',
  },
  'AWS::ApiGateway::Authorizer': {
    Name: '#7538',
    ProviderARNs: '#7538',
    Type: '#7538',
  },
  'AWS::ApiGateway::Deployment': {
    Description: '#7538',
  },
  'AWS::ApiGateway::Method': {
    ApiKeyRequired: '#7538',
    AuthorizationScopes: '#7538',
    AuthorizationType: '#7538',
    AuthorizerId: '#7538',
    Integration: '#7538',
    MethodResponses: '#7538',
    OperationName: '#7538',
    RequestModels: '#7538',
    RequestParameters: '#7538',
    RequestValidatorId: '#7538',
  },
  'AWS::ApiGateway::RestApi': {
    BinaryMediaTypes: '#7538',
    EndpointConfiguration: '#7538',
    FailOnWarnings: '#7538',
    Mode: '#7538',
    Parameters: '#7538',
    Tags: '#7538',
  },
  'AWS::ApiGateway::Stage': {
    MethodSettings: '#7538',
    Tags: '#7538',
    Variables: '#7538',
  },
  'AWS::ApiGatewayV2::Api': {
    CorsConfiguration: '#5004',
    Tags: '#7538',
  },
  'AWS::ApiGatewayV2::Authorizer': {
    IdentitySource: '#7538',
  },
  'AWS::ApiGatewayV2::Route': {
    AuthorizationScopes: '#5004',
  },
  'AWS::ApiGatewayV2::Stage': {
    AccessLogSettings: '#5004',
    AutoDeploy: '#5004',
    RouteSettings: '#5004',
    Tags: '#7538',
  },
  'AWS::AppConfig::Environment': {
    Monitors: '#7538',
    Tags: '#7538',
  },
  'AWS::AppSync::ApiKey': {
    Description: '#7538',
    Expires: '#7538',
  },
  'AWS::AppSync::DataSource': {
    Description: '#7538',
    DynamoDBConfig: '#7538',
    ElasticsearchConfig: '#7538',
    EventBridgeConfig: '#7538',
    HttpConfig: '#7538',
    LambdaConfig: '#7538',
    MetricsConfig: '#7538',
    OpenSearchServiceConfig: '#7538',
    RelationalDatabaseConfig: '#7538',
    ServiceRoleArn: '#7538',
    Type: '#7538',
  },
  'AWS::AppSync::GraphQLApi': {
    AdditionalAuthenticationProviders: '#7538',
    AuthenticationType: '#7538',
    EnhancedMetricsConfig: '#7538',
    EnvironmentVariables: '#7538',
    IntrospectionConfig: '#7538',
    LambdaAuthorizerConfig: '#7538',
    LogConfig: '#7538',
    MergedApiExecutionRoleArn: '#7538',
    OpenIDConnectConfig: '#7538',
    OwnerContact: '#7538',
    QueryDepthLimit: '#7538',
    ResolverCountLimit: '#7538',
    Tags: '#7538',
    XrayEnabled: '#7538',
  },
  'AWS::AppSync::Resolver': {
    CachingConfig: '#7538',
    Code: '#7538',
    CodeS3Location: '#7538',
    DataSourceName: '#7538',
    Kind: '#7538',
    MaxBatchSize: '#7538',
    MetricsConfig: '#7538',
    PipelineConfig: '#7538',
    RequestMappingTemplate: '#7538',
    RequestMappingTemplateS3Location: '#7538',
    ResponseMappingTemplate: '#7538',
    ResponseMappingTemplateS3Location: '#7538',
    Runtime: '#7538',
    SyncConfig: '#7538',
  },
  'AWS::AutoScaling::AutoScalingGroup': {
    AvailabilityZoneDistribution: '#5004',
    AvailabilityZoneImpairmentPolicy: '#7538',
    CapacityReservationSpecification: '#5004',
    InstanceMaintenancePolicy: '#5004',
    LifecycleHookSpecificationList: '#7538',
    LoadBalancerNames: '#7538',
    MaxInstanceLifetime: '#5004',
    MetricsCollection: '#7538',
    NotificationConfigurations: '#7538',
    PlacementGroup: '#7538',
    Tags: '#7538',
    TargetGroupARNs: '#7538',
    TrafficSources: '#7538',
  },
  'AWS::BedrockAgentCore::Evaluator': {
    Tags: '#7538',
  },
  'AWS::BedrockAgentCore::Runtime': {
    Tags: '#7538',
  },
  'AWS::Budgets::Budget': {
    ResourceTags: '#7538',
  },
  'AWS::CertificateManager::Certificate': {
    CertificateTransparencyLoggingPreference: UNMEASURED,
    Tags: UNMEASURED,
    ValidationMethod: UNMEASURED,
  },
  'AWS::CloudFormation::Stack': {
    Parameters: '#7538',
  },
  'AWS::CloudFront::Distribution': {
    DistributionConfig: '#7538',
    Tags: '#7538',
  },
  'AWS::CloudTrail::Trail': {
    AdvancedEventSelectors: '#7538',
    AggregationConfigurations: '#7506',
    EnableLogFileValidation: '#1160',
    EventSelectors: '#1563',
    IncludeGlobalServiceEvents: '#1160',
    InsightSelectors: '#7538',
    IsMultiRegionTrail: '#1160',
    KMSKeyId: '#1584',
    S3KeyPrefix: '#1160',
    SnsTopicName: '#1160',
    Tags: '#7538',
  },
  'AWS::CloudWatch::Alarm': {
    Tags: '#7538',
  },
  'AWS::CodeBuild::Project': {
    BuildBatchConfig: '#1160',
    EncryptionKey: '#7538',
    ResourceAccessRole: '#7538',
    Tags: '#7538',
    Visibility: '#7538',
  },
  'AWS::CodeCommit::Repository': {
    KmsKeyId: '#7538',
    RepositoryDescription: '#7538',
    Tags: '#7538',
    Triggers: '#7538',
  },
  'AWS::Cognito::UserPool': {
    DcrConfiguration: '#7538',
    UserPoolTags: '#7538',
  },
  'AWS::Connect::Instance': {
    Tags: '#7538',
  },
  'AWS::DLM::LifecyclePolicy': {
    Tags: '#7538',
  },
  'AWS::DocDB::DBCluster': {
    GlobalClusterIdentifier: '#7538',
    Port: '#7538',
    Tags: '#7538',
  },
  'AWS::DocDB::DBInstance': {
    Tags: '#7538',
  },
  'AWS::DocDB::DBSubnetGroup': {
    DBSubnetGroupDescription: '#7538',
    Tags: '#7538',
  },
  'AWS::DynamoDB::GlobalTable': {
    DeletionProtectionEnabled: '#7538',
    GlobalSecondaryIndexes: '#7538',
    ReadOnDemandThroughputSettings: '#7538',
    Replicas: '#7538',
    SSESpecification: '#7538',
    StreamSpecification: '#7538',
    TimeToLiveSpecification: '#7538',
    VectorIndexes: '#7538',
    WriteOnDemandThroughputSettings: '#7538',
  },
  'AWS::DynamoDB::Table': {
    ContributorInsightsSpecification: '#7538',
    DeletionProtectionEnabled: '#7538',
    GlobalSecondaryIndexes: '#7538',
    KinesisStreamSpecification: '#7538',
    OnDemandThroughput: '#7538',
    PointInTimeRecoverySpecification: '#7538',
    ProvisionedThroughput: '#7538',
    ResourcePolicy: '#7538',
    SSESpecification: '#7538',
    StreamSpecification: '#7506',
    TableClass: '#7538',
    Tags: '#7538',
    TimeToLiveSpecification: '#7538',
    VectorIndexes: '#7538',
  },
  'AWS::EC2::EIP': {
    InstanceId: '#7538',
    Tags: '#7538',
  },
  'AWS::EC2::Instance': {
    DisableApiTermination: '#8006',
    IamInstanceProfile: '#7538',
    InstanceInitiatedShutdownBehavior: '#8006',
    Monitoring: '#7538',
    SecurityGroupIds: '#7538',
    SourceDestCheck: '#7538',
    SsmAssociations: '#7665',
    Tags: '#7538',
    UserData: '#7538',
    Volumes: '#7538',
  },
  'AWS::EC2::InternetGateway': {
    Tags: '#7538',
  },
  'AWS::EC2::NatGateway': {
    Tags: '#7538',
  },
  'AWS::EC2::NetworkAcl': {
    Tags: '#7538',
  },
  'AWS::EC2::NetworkAclEntry': {
    CidrBlock: '#7538',
    Icmp: '#7538',
    Ipv6CidrBlock: '#7538',
    PortRange: '#7538',
  },
  'AWS::EC2::Route': {
    CarrierGatewayId: '#7538',
    CoreNetworkArn: '#7538',
    EgressOnlyInternetGatewayId: '#7538',
    GatewayId: '#7538',
    InstanceId: '#7538',
    LocalGatewayId: UNMEASURED,
    NatGatewayId: '#7538',
    NetworkInterfaceId: '#7538',
    OdbNetworkArn: UNMEASURED,
    TransitGatewayId: '#7538',
    VpcEndpointId: '#7538',
    VpcPeeringConnectionId: '#7538',
  },
  'AWS::EC2::RouteTable': {
    Tags: '#7538',
  },
  'AWS::EC2::SecurityGroup': {
    MaxRules: '#9015',
    SecurityGroupEgress: '#7538',
    SecurityGroupIngress: '#7538',
    Tags: '#7538',
  },
  'AWS::EC2::SecurityGroupIngress': {
    Description: '#7538',
  },
  'AWS::EC2::Subnet': {
    Ipv6CidrBlock: '#7538',
    Tags: '#7538',
  },
  'AWS::EC2::VPC': {
    EnableDnsHostnames: '#7538',
    EnableDnsSupport: '#7538',
    InstanceTenancy: '#7538',
    Tags: '#7538',
  },
  'AWS::EC2::TransitGatewayMeteringPolicy': {
    MiddleboxAttachmentIds: '#8878',
    Tags: '#8878',
  },
  'AWS::EC2::VPCEndpoint': {
    PolicyDocument: '#7538',
    RouteTableIds: '#7538',
    SecurityGroupIds: '#7538',
    SubnetIds: '#7538',
    Tags: '#7538',
  },
  'AWS::EC2::VPNGatewayRoutePropagation': {
    RouteTableIds: '#7538',
  },
  'AWS::ECR::Repository': {
    ImageTagMutabilityExclusionFilters: '#7538',
    LifecyclePolicy: '#7506',
    RepositoryPolicyText: '#7506',
    Tags: '#7538',
  },
  'AWS::ECS::Cluster': {
    CapacityProviders: '#7538',
    DefaultCapacityProviderStrategy: '#7538',
    Tags: '#7538',
  },
  'AWS::ECS::Service': {
    DeploymentConfiguration: '#9756',
    Monitoring: '#7538',
    ServiceConnectConfiguration: '#5004',
    Tags: '#7538',
    VolumeConfigurations: '#7538',
    VpcLatticeConfigurations: '#7538',
  },
  'AWS::ECS::TaskDefinition': {
    Tags: '#7538',
  },
  'AWS::EFS::AccessPoint': {
    AccessPointTags: '#7538',
  },
  'AWS::EFS::FileSystem': {
    BackupPolicy: '#7538',
    BypassPolicyLockoutSafetyCheck: '#7538',
    FileSystemPolicy: '#7538',
    FileSystemProtection: '#7538',
    FileSystemTags: '#7538',
    LifecyclePolicies: '#7538',
  },
  'AWS::EMR::Cluster': {
    AutoTerminationPolicy: '#7538',
    // Also `UnhealthyNodeReplacement` removed: EMR's default, true, is sent (#8006).
    Instances: '#7538',
    ManagedScalingPolicy: '#7538',
    Tags: '#7538',
  },
  'AWS::EMR::InstanceGroupConfig': {
    AutoScalingPolicy: '#7538',
    InstanceCount: '#7538',
  },
  'AWS::ElastiCache::CacheCluster': {
    LogDeliveryConfigurations: '#5004',
    Tags: '#7538',
  },
  'AWS::ElastiCache::SubnetGroup': {
    CacheSubnetGroupDescription: '#7538',
    Description: '#7538',
    Tags: '#7538',
  },
  'AWS::ElasticLoadBalancingV2::Listener': {
    Tags: '#7538',
  },
  'AWS::ElasticLoadBalancingV2::ListenerCertificate': {
    Certificates: '#7538',
  },
  'AWS::ElasticLoadBalancingV2::LoadBalancer': {
    IpAddressType: '#7538',
    Ipv4IpamPoolId: '#7538',
    MinimumLoadBalancerCapacity: UNMEASURED,
    SecurityGroups: '#7538',
    SubnetMappings: '#7538',
    Subnets: '#7538',
    Tags: '#7538',
  },
  'AWS::ElasticLoadBalancingV2::TargetGroup': {
    HealthCheckPort: '#1160',
    Tags: '#7538',
    Targets: '#7538',
  },
  'AWS::Events::EventBus': {
    DeadLetterConfig: '#7538',
    Description: '#7538',
    KmsKeyIdentifier: '#7538',
    LogConfig: '#7538',
    Tags: '#7538',
  },
  'AWS::Events::Rule': {
    Tags: '#7538',
    Targets: '#7538',
  },
  'AWS::FSx::FileSystem': {
    Tags: '#7538',
  },
  'AWS::FraudDetector::Detector': {
    Description: '#9003',
    DetectorVersionStatus: '#9003',
    RuleExecutionMode: '#9003',
    Tags: '#9003',
  },
  'AWS::GameLift::GameServerGroup': {
    Tags: '#7549',
  },
  'AWS::Glue::Connection': {
    Tags: '#7538',
  },
  'AWS::Glue::Crawler': {
    Tags: '#7538',
  },
  'AWS::Glue::Job': {
    Tags: '#7538',
  },
  'AWS::Glue::Trigger': {
    Tags: '#7538',
  },
  'AWS::Glue::Workflow': {
    Tags: '#7538',
  },
  'AWS::IAM::Group': {
    ManagedPolicyArns: '#7538',
    Policies: '#7538',
  },
  'AWS::IAM::ManagedPolicy': {
    Groups: '#7538',
    Roles: '#7538',
    Tags: '#7573',
    Users: '#7538',
  },
  'AWS::IAM::Policy': {
    Groups: '#7538',
    // CloudFormation refuses the removal (a required property); cdkd renames (#8263).
    PolicyName: '#8263',
    Roles: '#7538',
    Users: '#7538',
  },
  'AWS::IAM::Role': {
    Description: '#5004',
    ManagedPolicyArns: '#7538',
    MaxSigninSessionDuration: '#8318',
    PermissionsBoundary: '#7506',
    Policies: '#7538',
    Tags: '#7538',
  },
  'AWS::IAM::User': {
    Groups: '#7538',
    LoginProfile: '#7538',
    ManagedPolicyArns: '#7538',
    PermissionsBoundary: '#7538',
    Policies: '#7538',
    Tags: '#7538',
  },
  'AWS::IAM::UserToGroupAddition': {
    GroupName: '#7538',
    Users: '#7538',
  },
  'AWS::KMS::Key': {
    Description: '#7538',
    EnableKeyRotation: '#7538',
    Enabled: '#7538',
    KeyPolicy: '#7538',
    RotationPeriodInDays: '#7538',
    Tags: '#7538',
  },
  'AWS::Kinesis::Stream': {
    MaxRecordSizeInKiB: '#7538',
    RecordDistributionStrategy: '#2762',
    StreamEncryption: '#7506',
    Tags: '#7538',
  },
  'AWS::KinesisFirehose::DeliveryStream': {
    DeliveryStreamEncryptionConfigurationInput: '#7538',
    Tags: '#7538',
  },
  'AWS::Lambda::EventSourceMapping': {
    BatchSize: '#7538',
    BisectBatchOnFunctionError: '#7538',
    DestinationConfig: '#7538',
    Enabled: '#7538',
    FilterCriteria: '#7538',
    FunctionResponseTypes: '#7538',
    LoggingConfig: '#1160',
    MaximumBatchingWindowInSeconds: '#7538',
    MaximumRecordAgeInSeconds: '#7538',
    MaximumRetryAttempts: '#7538',
    MetricsConfig: '#7538',
    ParallelizationFactor: '#7538',
    ProvisionedPollerConfig: '#1160',
    ScalingConfig: '#7538',
    Tags: '#7538',
    TumblingWindowInSeconds: '#7538',
  },
  'AWS::Lambda::Function': {
    Architectures: '#7538',
    CodeSigningConfigArn: '#7506',
    DeadLetterConfig: '#5004',
    Description: '#5004',
    Environment: '#5004',
    EphemeralStorage: '#5004',
    FileSystemConfigs: '#5004',
    FunctionScalingConfig: '#7538',
    ImageConfig: '#7538',
    KmsKeyArn: '#5004',
    Layers: '#5004',
    LoggingConfig: '#5004',
    MemorySize: '#5004',
    RecursiveLoop: '#7538',
    ReservedConcurrentExecutions: '#7506',
    Role: '#7538',
    Runtime: '#7538',
    RuntimeConfig: '#7538',
    RuntimeManagementConfig: '#7538',
    SnapStart: '#5004',
    Tags: '#7538',
    Timeout: '#5004',
    TracingConfig: '#5004',
    VpcConfig: '#7538',
  },
  'AWS::Lambda::MicrovmImage': {
    AdditionalOsCapabilities: '#7538',
    BaseImageVersion: '#7538',
    CpuConfigurations: '#7538',
    Description: '#7538',
    EgressNetworkConnectors: '#7538',
    EnvironmentVariables: '#7538',
    Hooks: '#7538',
    KmsKeyIdentifier: '#7538',
    Logging: '#7538',
    Resources: '#7538',
    Tags: '#7538',
  },
  'AWS::Lambda::NetworkConnector': {
    Tags: '#7538',
  },
  'AWS::Lambda::Url': {
    Cors: '#5004',
    InvokeMode: '#5004',
  },
  'AWS::Logs::Delivery': {
    Tags: '#7538',
  },
  'AWS::Logs::DeliveryDestination': {
    DeliveryDestinationPolicy: '#7506',
    Tags: '#7538',
  },
  'AWS::Logs::DeliverySource': {
    DeliverySourceConfiguration: '#7538',
    Tags: '#7538',
  },
  'AWS::Logs::LogGroup': {
    BearerTokenAuthenticationEnabled: '#7538',
    DataProtectionPolicy: '#7506',
    DeletionProtectionEnabled: '#7538',
    FieldIndexPolicies: '#7506',
    KmsKeyId: '#7506',
    RetentionInDays: '#7506',
    Tags: '#7538',
  },
  'AWS::Neptune::DBCluster': {
    AssociatedRoles: '#7538',
    EnableCloudwatchLogsExports: '#7538',
    Tags: '#7538',
    VpcSecurityGroupIds: '#7538',
  },
  'AWS::Neptune::DBInstance': {
    Tags: '#7538',
  },
  'AWS::Neptune::DBSubnetGroup': {
    DBSubnetGroupDescription: '#7538',
    Tags: '#7538',
  },
  'AWS::Pipes::Pipe': {
    Description: '#7538',
    DesiredState: '#7538',
    Enrichment: '#7538',
    EnrichmentParameters: '#7538',
    RoleArn: '#7538',
    Tags: '#7538',
    Target: '#7538',
    TargetParameters: '#7538',
  },
  'AWS::RDS::DBCluster': {
    AssociatedRoles: '#7538',
    BackupRetentionPeriod: '#5004',
    EnableCloudwatchLogsExports: '#7538',
    EnableHttpEndpoint: '#7538',
    EngineLifecycleSupport: '#8006',
    EnableLocalWriteForwarding: '#7538',
    GlobalClusterIdentifier: '#7538',
    ManageMasterUserPassword: '#7538',
    MasterUserSecret: '#7538',
    Port: '#7538',
    Tags: '#7538',
    VpcSecurityGroupIds: '#7538',
  },
  'AWS::RDS::DBInstance': {
    AdditionalStorageVolumes: '#7538',
    AssociatedRoles: '#7538',
    AutomaticBackupReplicationKmsKeyId: '#7538',
    AutomaticBackupReplicationRegion: '#7538',
    AutomaticBackupReplicationRetentionPeriod: '#7538',
    EnableCloudwatchLogsExports: '#7538',
    EngineLifecycleSupport: '#8006',
    ManageMasterUserPassword: '#7538',
    MasterUserSecret: '#7538',
    MaxAllocatedStorage: '#7538',
    ProcessorFeatures: '#7538',
    SourceDBClusterIdentifier: '#7538',
    SourceDBInstanceIdentifier: '#7538',
    Tags: '#7538',
    UseDefaultProcessorFeatures: '#7538',
    VPCSecurityGroups: '#7538',
  },
  'AWS::RDS::DBProxy': {
    Tags: '#7538',
  },
  'AWS::RDS::DBProxyEndpoint': {
    Tags: '#7538',
  },
  'AWS::RDS::DBProxyTargetGroup': {
    DBClusterIdentifiers: '#7538',
    DBInstanceIdentifiers: '#7538',
    Tags: '#7538',
  },
  'AWS::RDS::DBSubnetGroup': {
    Tags: '#7538',
  },
  'AWS::Route53::HostedZone': {
    HostedZoneFeatures: '#7538',
    HostedZoneTags: '#1160',
    QueryLoggingConfig: '#1160',
  },
  'AWS::Route53::RecordSet': {
    SetIdentifier: '#7538',
  },
  'AWS::S3::Bucket': {
    AbacStatus: '#7538',
    AnalyticsConfigurations: '#7506',
    BucketEncryption: '#7506',
    CorsConfiguration: '#7506',
    DefaultStorageClass: '#7538',
    IntelligentTieringConfigurations: '#7506',
    InventoryConfigurations: '#7506',
    LifecycleConfiguration: '#7506',
    LoggingConfiguration: '#7538',
    MetadataConfiguration: '#7538',
    MetricsConfigurations: '#7506',
    NotificationConfiguration: '#7538',
    ObjectLockConfiguration: '#7538',
    OwnershipControls: '#7506',
    ReplicationConfiguration: '#7506',
    Tags: '#7538',
    VersioningConfiguration: '#7506',
    WebsiteConfiguration: '#7506',
  },
  'AWS::S3Express::DirectoryBucket': {
    BucketEncryption: '#7538',
    InventoryConfigurations: '#7538',
    LifecycleConfiguration: '#7538',
    MetricsConfigurations: '#7538',
    Tags: '#7538',
  },
  'AWS::S3Tables::Table': {
    Tags: '#7538',
  },
  'AWS::S3Tables::TableBucket': {
    LoggingConfiguration: '#7538',
    MetricsConfiguration: '#7538',
    ReplicationConfiguration: '#7538',
    Tags: '#7538',
  },
  'AWS::S3Vectors::VectorBucket': {
    LoggingConfiguration: '#8389',
    Tags: '#7538',
  },
  'AWS::SNS::Subscription': {
    DeliveryPolicy: '#7538',
    FilterPolicy: '#7538',
    FilterPolicyScope: '#7538',
    RawMessageDelivery: '#7538',
    RedrivePolicy: '#7538',
    ReplayPolicy: '#7538',
    SubscriptionRoleArn: '#7538',
  },
  'AWS::SNS::Topic': {
    ArchivePolicy: '#7538',
    ContentBasedDeduplication: '#7538',
    DataProtectionPolicy: UNMEASURED,
    DeliveryStatusLogging: '#7538',
    DisplayName: '#7538',
    FifoThroughputScope: '#7538',
    KmsMasterKeyId: '#7538',
    MaximumMessageSize: '#7538',
    SignatureVersion: '#8000',
    Subscription: '#7538',
    Tags: '#7538',
    TracingConfig: '#7538',
  },
  'AWS::SQS::Queue': {
    ContentBasedDeduplication: '#5004',
    DelaySeconds: '#5004',
    KmsDataKeyReusePeriodSeconds: '#7538',
    KmsMasterKeyId: '#5004',
    MaximumMessageSize: '#5004',
    MessageRetentionPeriod: '#5004',
    ReceiveMessageWaitTimeSeconds: '#5004',
    RedriveAllowPolicy: '#5004',
    RedrivePolicy: '#5004',
    Tags: '#7538',
    VisibilityTimeout: '#5004',
  },
  // go-to-k/cdkd#8040 batch 1 (lane H), a NewVersion Command document: a
  // removed Tags entry is untagged under CloudFormation too; removing
  // DocumentFormat, TargetType or VersionName alone makes no version (AWS answers
  // DuplicateDocumentContent) and completes, under both; beside a Content change
  // the new version is sent without it. Removing DocumentFormat YAML from an
  // object Content changes the text, so a version is made (go-to-k/cdkd#8952).
  'AWS::SSM::Document': {
    DocumentFormat: '#8040',
    Tags: '#8040',
    TargetType: '#8040',
    VersionName: '#8040',
  },
  'AWS::SSM::Parameter': {
    Tags: '#7538',
  },
  'AWS::SecretsManager::Secret': {
    ReplicaRegions: '#7538',
    Tags: '#7538',
  },
  'AWS::ServiceDiscovery::HttpNamespace': {
    Description: '#1160',
    Tags: '#7538',
  },
  'AWS::ServiceDiscovery::PrivateDnsNamespace': {
    Description: '#1160',
    Properties: '#7538',
    Tags: '#7538',
  },
  'AWS::ServiceDiscovery::PublicDnsNamespace': {
    Description: '#1160',
    Properties: '#7538',
    Tags: '#7538',
  },
  'AWS::ServiceDiscovery::Service': {
    Description: '#8559',
    HealthCheckConfig: '#8559',
    ServiceAttributes: '#7538',
    Tags: '#7538',
  },
  'AWS::StepFunctions::StateMachine': {
    Tags: '#7538',
  },
  'AWS::WAFv2::WebACL': {
    Tags: '#7538',
  },
};
