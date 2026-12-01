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
 *   instead; the probe is then silent and no row is needed.
 * - `UNMEASURED` marks the rows that predate this check. Never add one:
 *   `MAX_UNMEASURED` is their exact count, pinned in
 *   `sdk-wire-coverage.test.ts`, and only goes down. Measuring a row
 *   replaces its marker with the issue; a KEEP fix deletes the row. Either
 *   way, lower `MAX_UNMEASURED` by one.
 *
 * Bounds: only the template-update path is probed. A nested member's
 * removal, and the rollback revert arms (`replayingState`), are not. The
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
export const MAX_UNMEASURED = 489;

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
    CloudWatchRoleArn: UNMEASURED,
  },
  'AWS::ApiGateway::Authorizer': {
    AuthType: UNMEASURED,
    AuthorizerCredentials: UNMEASURED,
    AuthorizerResultTtlInSeconds: UNMEASURED,
    IdentitySource: UNMEASURED,
    IdentityValidationExpression: UNMEASURED,
    Name: UNMEASURED,
    ProviderARNs: UNMEASURED,
    Type: UNMEASURED,
  },
  'AWS::ApiGateway::Deployment': {
    Description: UNMEASURED,
  },
  'AWS::ApiGateway::Method': {
    ApiKeyRequired: UNMEASURED,
    AuthorizationScopes: UNMEASURED,
    AuthorizationType: UNMEASURED,
    AuthorizerId: UNMEASURED,
    Integration: UNMEASURED,
    MethodResponses: UNMEASURED,
    OperationName: UNMEASURED,
    RequestModels: UNMEASURED,
    RequestParameters: UNMEASURED,
    RequestValidatorId: UNMEASURED,
  },
  'AWS::ApiGateway::RestApi': {
    BinaryMediaTypes: UNMEASURED,
    EndpointConfiguration: UNMEASURED,
    FailOnWarnings: UNMEASURED,
    Mode: UNMEASURED,
    Parameters: UNMEASURED,
    Tags: UNMEASURED,
  },
  'AWS::ApiGateway::Stage': {
    AccessLogSetting: UNMEASURED,
    CacheClusterEnabled: UNMEASURED,
    CanarySetting: UNMEASURED,
    ClientCertificateId: UNMEASURED,
    Description: UNMEASURED,
    DocumentationVersion: UNMEASURED,
    MethodSettings: UNMEASURED,
    Tags: UNMEASURED,
    TracingEnabled: UNMEASURED,
    Variables: UNMEASURED,
  },
  'AWS::ApiGatewayV2::Api': {
    CorsConfiguration: '#5004',
    Tags: UNMEASURED,
  },
  'AWS::ApiGatewayV2::Authorizer': {
    IdentitySource: UNMEASURED,
  },
  'AWS::ApiGatewayV2::Route': {
    AuthorizationScopes: '#5004',
  },
  'AWS::ApiGatewayV2::Stage': {
    AccessLogSettings: '#5004',
    AutoDeploy: '#5004',
    RouteSettings: '#5004',
    Tags: UNMEASURED,
  },
  'AWS::AppConfig::Environment': {
    Description: UNMEASURED,
    Monitors: UNMEASURED,
    Tags: UNMEASURED,
  },
  'AWS::AppSync::ApiKey': {
    Description: UNMEASURED,
    Expires: UNMEASURED,
  },
  'AWS::AppSync::DataSource': {
    Description: UNMEASURED,
    DynamoDBConfig: UNMEASURED,
    ElasticsearchConfig: UNMEASURED,
    EventBridgeConfig: UNMEASURED,
    HttpConfig: UNMEASURED,
    LambdaConfig: UNMEASURED,
    MetricsConfig: UNMEASURED,
    OpenSearchServiceConfig: UNMEASURED,
    RelationalDatabaseConfig: UNMEASURED,
    ServiceRoleArn: UNMEASURED,
    Type: UNMEASURED,
  },
  'AWS::AppSync::GraphQLApi': {
    AdditionalAuthenticationProviders: UNMEASURED,
    AuthenticationType: UNMEASURED,
    EnhancedMetricsConfig: UNMEASURED,
    EnvironmentVariables: UNMEASURED,
    IntrospectionConfig: UNMEASURED,
    LambdaAuthorizerConfig: UNMEASURED,
    LogConfig: UNMEASURED,
    MergedApiExecutionRoleArn: UNMEASURED,
    OpenIDConnectConfig: UNMEASURED,
    OwnerContact: UNMEASURED,
    QueryDepthLimit: UNMEASURED,
    ResolverCountLimit: UNMEASURED,
    Tags: UNMEASURED,
    UserPoolConfig: UNMEASURED,
    XrayEnabled: UNMEASURED,
  },
  'AWS::AppSync::Resolver': {
    CachingConfig: UNMEASURED,
    Code: UNMEASURED,
    CodeS3Location: UNMEASURED,
    DataSourceName: UNMEASURED,
    Kind: UNMEASURED,
    MaxBatchSize: UNMEASURED,
    MetricsConfig: UNMEASURED,
    PipelineConfig: UNMEASURED,
    RequestMappingTemplate: UNMEASURED,
    RequestMappingTemplateS3Location: UNMEASURED,
    ResponseMappingTemplate: UNMEASURED,
    ResponseMappingTemplateS3Location: UNMEASURED,
    Runtime: UNMEASURED,
    SyncConfig: UNMEASURED,
  },
  'AWS::AutoScaling::AutoScalingGroup': {
    AvailabilityZoneDistribution: '#5004',
    AvailabilityZoneImpairmentPolicy: UNMEASURED,
    CapacityReservationSpecification: '#5004',
    InstanceMaintenancePolicy: '#5004',
    LifecycleHookSpecificationList: UNMEASURED,
    LoadBalancerNames: UNMEASURED,
    MaxInstanceLifetime: '#5004',
    MetricsCollection: UNMEASURED,
    NotificationConfigurations: UNMEASURED,
    PlacementGroup: UNMEASURED,
    Tags: UNMEASURED,
    TargetGroupARNs: UNMEASURED,
    TrafficSources: UNMEASURED,
  },
  'AWS::BedrockAgentCore::Evaluator': {
    Tags: UNMEASURED,
  },
  'AWS::BedrockAgentCore::Runtime': {
    Tags: UNMEASURED,
  },
  'AWS::Budgets::Budget': {
    ResourceTags: UNMEASURED,
  },
  'AWS::CertificateManager::Certificate': {
    CertificateTransparencyLoggingPreference: UNMEASURED,
    Tags: UNMEASURED,
    ValidationMethod: UNMEASURED,
  },
  'AWS::CloudFormation::Stack': {
    Parameters: UNMEASURED,
  },
  'AWS::CloudFront::Distribution': {
    DistributionConfig: UNMEASURED,
    Tags: UNMEASURED,
  },
  'AWS::CloudTrail::Trail': {
    AdvancedEventSelectors: UNMEASURED,
    AggregationConfigurations: UNMEASURED,
    EnableLogFileValidation: '#1160',
    EventSelectors: '#1563',
    IncludeGlobalServiceEvents: '#1160',
    InsightSelectors: UNMEASURED,
    IsMultiRegionTrail: '#1160',
    KMSKeyId: '#1584',
    S3KeyPrefix: '#1160',
    SnsTopicName: '#1160',
    Tags: UNMEASURED,
  },
  'AWS::CloudWatch::Alarm': {
    Tags: UNMEASURED,
  },
  'AWS::CodeBuild::Project': {
    BuildBatchConfig: '#1160',
    EncryptionKey: UNMEASURED,
    ResourceAccessRole: UNMEASURED,
    Tags: UNMEASURED,
    Visibility: UNMEASURED,
  },
  'AWS::CodeCommit::Repository': {
    KmsKeyId: UNMEASURED,
    RepositoryDescription: UNMEASURED,
    Tags: UNMEASURED,
    Triggers: UNMEASURED,
  },
  'AWS::Cognito::UserPool': {
    DcrConfiguration: UNMEASURED,
    MfaConfiguration: UNMEASURED,
    UserPoolTags: UNMEASURED,
  },
  'AWS::Connect::Instance': {
    Tags: UNMEASURED,
  },
  'AWS::DLM::LifecyclePolicy': {
    Tags: UNMEASURED,
  },
  'AWS::DocDB::DBCluster': {
    GlobalClusterIdentifier: UNMEASURED,
    Port: UNMEASURED,
    Tags: UNMEASURED,
  },
  'AWS::DocDB::DBInstance': {
    Tags: UNMEASURED,
  },
  'AWS::DocDB::DBSubnetGroup': {
    DBSubnetGroupDescription: UNMEASURED,
    Tags: UNMEASURED,
  },
  'AWS::DynamoDB::GlobalTable': {
    BillingMode: UNMEASURED,
    DeletionProtectionEnabled: UNMEASURED,
    GlobalSecondaryIndexes: UNMEASURED,
    ReadOnDemandThroughputSettings: UNMEASURED,
    Replicas: UNMEASURED,
    SSESpecification: UNMEASURED,
    StreamSpecification: UNMEASURED,
    TimeToLiveSpecification: UNMEASURED,
    VectorIndexes: UNMEASURED,
    WriteOnDemandThroughputSettings: UNMEASURED,
    WriteProvisionedThroughputSettings: UNMEASURED,
  },
  'AWS::DynamoDB::Table': {
    ContributorInsightsSpecification: UNMEASURED,
    DeletionProtectionEnabled: UNMEASURED,
    GlobalSecondaryIndexes: UNMEASURED,
    KinesisStreamSpecification: UNMEASURED,
    OnDemandThroughput: UNMEASURED,
    PointInTimeRecoverySpecification: UNMEASURED,
    ProvisionedThroughput: UNMEASURED,
    ResourcePolicy: UNMEASURED,
    SSESpecification: UNMEASURED,
    StreamSpecification: UNMEASURED,
    TableClass: UNMEASURED,
    Tags: UNMEASURED,
    TimeToLiveSpecification: UNMEASURED,
    VectorIndexes: UNMEASURED,
  },
  'AWS::EC2::EIP': {
    InstanceId: UNMEASURED,
    Tags: UNMEASURED,
  },
  'AWS::EC2::Instance': {
    IamInstanceProfile: UNMEASURED,
    Monitoring: UNMEASURED,
    SecurityGroupIds: UNMEASURED,
    SourceDestCheck: UNMEASURED,
    SsmAssociations: UNMEASURED,
    Tags: UNMEASURED,
    UserData: UNMEASURED,
    Volumes: UNMEASURED,
  },
  'AWS::EC2::InternetGateway': {
    Tags: UNMEASURED,
  },
  'AWS::EC2::NatGateway': {
    Tags: UNMEASURED,
  },
  'AWS::EC2::NetworkAcl': {
    Tags: UNMEASURED,
  },
  'AWS::EC2::NetworkAclEntry': {
    CidrBlock: UNMEASURED,
    Icmp: UNMEASURED,
    Ipv6CidrBlock: UNMEASURED,
    PortRange: UNMEASURED,
  },
  'AWS::EC2::Route': {
    CarrierGatewayId: UNMEASURED,
    CoreNetworkArn: UNMEASURED,
    EgressOnlyInternetGatewayId: UNMEASURED,
    GatewayId: UNMEASURED,
    InstanceId: UNMEASURED,
    LocalGatewayId: UNMEASURED,
    NatGatewayId: UNMEASURED,
    NetworkInterfaceId: UNMEASURED,
    OdbNetworkArn: UNMEASURED,
    TransitGatewayId: UNMEASURED,
    VpcEndpointId: UNMEASURED,
    VpcPeeringConnectionId: UNMEASURED,
  },
  'AWS::EC2::RouteTable': {
    Tags: UNMEASURED,
  },
  'AWS::EC2::SecurityGroup': {
    SecurityGroupEgress: UNMEASURED,
    SecurityGroupIngress: UNMEASURED,
    Tags: UNMEASURED,
  },
  'AWS::EC2::SecurityGroupIngress': {
    Description: UNMEASURED,
  },
  'AWS::EC2::Subnet': {
    Ipv6CidrBlock: UNMEASURED,
    Tags: UNMEASURED,
  },
  'AWS::EC2::VPC': {
    EnableDnsHostnames: UNMEASURED,
    EnableDnsSupport: UNMEASURED,
    InstanceTenancy: UNMEASURED,
    Tags: UNMEASURED,
  },
  'AWS::EC2::VPCEndpoint': {
    PolicyDocument: UNMEASURED,
    PrivateDnsEnabled: UNMEASURED,
    RouteTableIds: UNMEASURED,
    SecurityGroupIds: UNMEASURED,
    SubnetIds: UNMEASURED,
    Tags: UNMEASURED,
  },
  'AWS::EC2::VPNGatewayRoutePropagation': {
    RouteTableIds: UNMEASURED,
  },
  'AWS::ECR::Repository': {
    ImageScanningConfiguration: UNMEASURED,
    ImageTagMutability: UNMEASURED,
    ImageTagMutabilityExclusionFilters: UNMEASURED,
    LifecyclePolicy: UNMEASURED,
    RepositoryPolicyText: UNMEASURED,
    Tags: UNMEASURED,
  },
  'AWS::ECS::Cluster': {
    CapacityProviders: UNMEASURED,
    DefaultCapacityProviderStrategy: UNMEASURED,
    Tags: UNMEASURED,
  },
  'AWS::ECS::Service': {
    LoadBalancers: UNMEASURED,
    Monitoring: UNMEASURED,
    ServiceConnectConfiguration: '#5004',
    ServiceRegistries: UNMEASURED,
    Tags: UNMEASURED,
    VolumeConfigurations: UNMEASURED,
    VpcLatticeConfigurations: UNMEASURED,
  },
  'AWS::ECS::TaskDefinition': {
    Tags: UNMEASURED,
  },
  'AWS::EFS::AccessPoint': {
    AccessPointTags: UNMEASURED,
  },
  'AWS::EFS::FileSystem': {
    BackupPolicy: UNMEASURED,
    BypassPolicyLockoutSafetyCheck: UNMEASURED,
    FileSystemPolicy: UNMEASURED,
    FileSystemProtection: UNMEASURED,
    FileSystemTags: UNMEASURED,
    LifecyclePolicies: UNMEASURED,
  },
  'AWS::EMR::Cluster': {
    AutoTerminationPolicy: UNMEASURED,
    Instances: UNMEASURED,
    ManagedScalingPolicy: UNMEASURED,
    Tags: UNMEASURED,
    VisibleToAllUsers: UNMEASURED,
  },
  'AWS::EMR::InstanceFleetConfig': {
    TargetOnDemandCapacity: UNMEASURED,
    TargetSpotCapacity: UNMEASURED,
  },
  'AWS::EMR::InstanceGroupConfig': {
    AutoScalingPolicy: UNMEASURED,
    InstanceCount: UNMEASURED,
  },
  'AWS::ElastiCache::CacheCluster': {
    LogDeliveryConfigurations: '#5004',
    Tags: UNMEASURED,
  },
  'AWS::ElastiCache::SubnetGroup': {
    CacheSubnetGroupDescription: UNMEASURED,
    Description: UNMEASURED,
    Tags: UNMEASURED,
  },
  'AWS::ElasticLoadBalancingV2::Listener': {
    Tags: UNMEASURED,
  },
  'AWS::ElasticLoadBalancingV2::ListenerCertificate': {
    Certificates: UNMEASURED,
  },
  'AWS::ElasticLoadBalancingV2::LoadBalancer': {
    IpAddressType: UNMEASURED,
    Ipv4IpamPoolId: UNMEASURED,
    MinimumLoadBalancerCapacity: UNMEASURED,
    SecurityGroups: UNMEASURED,
    SubnetMappings: UNMEASURED,
    Subnets: UNMEASURED,
    Tags: UNMEASURED,
  },
  'AWS::ElasticLoadBalancingV2::TargetGroup': {
    HealthCheckPort: '#1160',
    Tags: UNMEASURED,
    Targets: UNMEASURED,
  },
  'AWS::Events::Archive': {
    Description: UNMEASURED,
    EventPattern: UNMEASURED,
    KmsKeyIdentifier: UNMEASURED,
  },
  'AWS::Events::EventBus': {
    DeadLetterConfig: UNMEASURED,
    Description: UNMEASURED,
    KmsKeyIdentifier: UNMEASURED,
    LogConfig: UNMEASURED,
    Tags: UNMEASURED,
  },
  'AWS::Events::Rule': {
    Tags: UNMEASURED,
    Targets: UNMEASURED,
  },
  'AWS::FSx::FileSystem': {
    Tags: UNMEASURED,
  },
  'AWS::Glue::Connection': {
    Tags: UNMEASURED,
  },
  'AWS::Glue::Crawler': {
    Tags: UNMEASURED,
  },
  'AWS::Glue::Job': {
    Tags: UNMEASURED,
  },
  'AWS::Glue::Trigger': {
    Tags: UNMEASURED,
  },
  'AWS::Glue::Workflow': {
    Tags: UNMEASURED,
  },
  'AWS::IAM::Group': {
    ManagedPolicyArns: UNMEASURED,
    Path: UNMEASURED,
    Policies: UNMEASURED,
  },
  'AWS::IAM::InstanceProfile': {
    Roles: UNMEASURED,
  },
  'AWS::IAM::ManagedPolicy': {
    Groups: UNMEASURED,
    Roles: UNMEASURED,
    Tags: UNMEASURED,
    Users: UNMEASURED,
  },
  'AWS::IAM::Policy': {
    Groups: UNMEASURED,
    Roles: UNMEASURED,
    Users: UNMEASURED,
  },
  'AWS::IAM::Role': {
    Description: '#5004',
    ManagedPolicyArns: UNMEASURED,
    PermissionsBoundary: UNMEASURED,
    Policies: UNMEASURED,
    Tags: UNMEASURED,
  },
  'AWS::IAM::User': {
    Groups: UNMEASURED,
    LoginProfile: UNMEASURED,
    ManagedPolicyArns: UNMEASURED,
    Path: UNMEASURED,
    PermissionsBoundary: UNMEASURED,
    Policies: UNMEASURED,
    Tags: UNMEASURED,
  },
  'AWS::IAM::UserToGroupAddition': {
    GroupName: UNMEASURED,
    Users: UNMEASURED,
  },
  'AWS::KMS::Key': {
    Description: UNMEASURED,
    EnableKeyRotation: UNMEASURED,
    Enabled: UNMEASURED,
    KeyPolicy: UNMEASURED,
    RotationPeriodInDays: UNMEASURED,
    Tags: UNMEASURED,
  },
  'AWS::Kinesis::Stream': {
    DesiredShardLevelMetrics: UNMEASURED,
    MaxRecordSizeInKiB: UNMEASURED,
    RecordDistributionStrategy: UNMEASURED,
    RetentionPeriodHours: UNMEASURED,
    ShardCount: UNMEASURED,
    StreamEncryption: UNMEASURED,
    StreamModeDetails: UNMEASURED,
    Tags: UNMEASURED,
  },
  'AWS::KinesisFirehose::DeliveryStream': {
    AmazonOpenSearchServerlessDestinationConfiguration: UNMEASURED,
    AmazonopensearchserviceDestinationConfiguration: UNMEASURED,
    DeliveryStreamEncryptionConfigurationInput: UNMEASURED,
    ElasticsearchDestinationConfiguration: UNMEASURED,
    ExtendedS3DestinationConfiguration: UNMEASURED,
    HttpEndpointDestinationConfiguration: UNMEASURED,
    RedshiftDestinationConfiguration: UNMEASURED,
    S3DestinationConfiguration: UNMEASURED,
    SplunkDestinationConfiguration: UNMEASURED,
    Tags: UNMEASURED,
  },
  'AWS::Lambda::EventInvokeConfig': {
    DestinationConfig: UNMEASURED,
    MaximumEventAgeInSeconds: UNMEASURED,
    MaximumRetryAttempts: UNMEASURED,
  },
  'AWS::Lambda::EventSourceMapping': {
    AmazonManagedKafkaEventSourceConfig: UNMEASURED,
    BatchSize: UNMEASURED,
    BisectBatchOnFunctionError: UNMEASURED,
    DestinationConfig: UNMEASURED,
    Enabled: UNMEASURED,
    FilterCriteria: UNMEASURED,
    FunctionResponseTypes: UNMEASURED,
    KmsKeyArn: UNMEASURED,
    LoggingConfig: UNMEASURED,
    MaximumBatchingWindowInSeconds: UNMEASURED,
    MaximumRecordAgeInSeconds: UNMEASURED,
    MaximumRetryAttempts: UNMEASURED,
    MetricsConfig: UNMEASURED,
    ParallelizationFactor: UNMEASURED,
    ProvisionedPollerConfig: UNMEASURED,
    ScalingConfig: UNMEASURED,
    SelfManagedKafkaEventSourceConfig: UNMEASURED,
    SourceAccessConfigurations: UNMEASURED,
    Tags: UNMEASURED,
    TumblingWindowInSeconds: UNMEASURED,
  },
  'AWS::Lambda::Function': {
    Architectures: UNMEASURED,
    CodeSigningConfigArn: UNMEASURED,
    DeadLetterConfig: '#5004',
    Description: '#5004',
    DurableConfig: UNMEASURED,
    Environment: '#5004',
    EphemeralStorage: '#5004',
    FileSystemConfigs: '#5004',
    FunctionScalingConfig: UNMEASURED,
    Handler: UNMEASURED,
    ImageConfig: UNMEASURED,
    KmsKeyArn: '#5004',
    Layers: '#5004',
    LoggingConfig: '#5004',
    MemorySize: '#5004',
    RecursiveLoop: UNMEASURED,
    ReservedConcurrentExecutions: UNMEASURED,
    Role: UNMEASURED,
    Runtime: UNMEASURED,
    RuntimeConfig: UNMEASURED,
    RuntimeManagementConfig: UNMEASURED,
    SnapStart: '#5004',
    Tags: UNMEASURED,
    Timeout: '#5004',
    TracingConfig: '#5004',
    VpcConfig: UNMEASURED,
  },
  'AWS::Lambda::MicrovmImage': {
    AdditionalOsCapabilities: UNMEASURED,
    BaseImageVersion: UNMEASURED,
    CpuConfigurations: UNMEASURED,
    Description: UNMEASURED,
    EgressNetworkConnectors: UNMEASURED,
    EnvironmentVariables: UNMEASURED,
    Hooks: UNMEASURED,
    KmsKeyIdentifier: UNMEASURED,
    Logging: UNMEASURED,
    Resources: UNMEASURED,
    Tags: UNMEASURED,
  },
  'AWS::Lambda::NetworkConnector': {
    Tags: UNMEASURED,
  },
  'AWS::Lambda::Url': {
    AuthType: UNMEASURED,
    Cors: '#5004',
    InvokeMode: '#5004',
  },
  'AWS::Logs::Delivery': {
    Tags: UNMEASURED,
  },
  'AWS::Logs::DeliveryDestination': {
    DeliveryDestinationPolicy: UNMEASURED,
    Tags: UNMEASURED,
  },
  'AWS::Logs::DeliverySource': {
    DeliverySourceConfiguration: UNMEASURED,
    Tags: UNMEASURED,
  },
  'AWS::Logs::LogGroup': {
    BearerTokenAuthenticationEnabled: UNMEASURED,
    DataProtectionPolicy: UNMEASURED,
    DeletionProtectionEnabled: UNMEASURED,
    FieldIndexPolicies: UNMEASURED,
    KmsKeyId: UNMEASURED,
    RetentionInDays: UNMEASURED,
    Tags: UNMEASURED,
  },
  'AWS::Neptune::DBCluster': {
    AssociatedRoles: UNMEASURED,
    EnableCloudwatchLogsExports: UNMEASURED,
    Tags: UNMEASURED,
    VpcSecurityGroupIds: UNMEASURED,
  },
  'AWS::Neptune::DBInstance': {
    Tags: UNMEASURED,
  },
  'AWS::Neptune::DBSubnetGroup': {
    DBSubnetGroupDescription: UNMEASURED,
    Tags: UNMEASURED,
  },
  'AWS::Pipes::Pipe': {
    Description: UNMEASURED,
    DesiredState: UNMEASURED,
    Enrichment: UNMEASURED,
    EnrichmentParameters: UNMEASURED,
    KmsKeyIdentifier: UNMEASURED,
    LogConfiguration: UNMEASURED,
    RoleArn: UNMEASURED,
    Tags: UNMEASURED,
    Target: UNMEASURED,
    TargetParameters: UNMEASURED,
  },
  'AWS::RDS::DBCluster': {
    AssociatedRoles: UNMEASURED,
    BackupRetentionPeriod: '#5004',
    EnableCloudwatchLogsExports: UNMEASURED,
    EnableHttpEndpoint: UNMEASURED,
    EnableLocalWriteForwarding: UNMEASURED,
    GlobalClusterIdentifier: UNMEASURED,
    ManageMasterUserPassword: UNMEASURED,
    MasterUserSecret: UNMEASURED,
    Port: UNMEASURED,
    Tags: UNMEASURED,
    VpcSecurityGroupIds: UNMEASURED,
  },
  'AWS::RDS::DBInstance': {
    AdditionalStorageVolumes: UNMEASURED,
    AssociatedRoles: UNMEASURED,
    AutomaticBackupReplicationKmsKeyId: UNMEASURED,
    AutomaticBackupReplicationRegion: UNMEASURED,
    AutomaticBackupReplicationRetentionPeriod: UNMEASURED,
    EnableCloudwatchLogsExports: UNMEASURED,
    ManageMasterUserPassword: UNMEASURED,
    MasterUserSecret: UNMEASURED,
    MaxAllocatedStorage: UNMEASURED,
    ProcessorFeatures: UNMEASURED,
    SourceDBClusterIdentifier: UNMEASURED,
    SourceDBInstanceIdentifier: UNMEASURED,
    Tags: UNMEASURED,
    UseDefaultProcessorFeatures: UNMEASURED,
    VPCSecurityGroups: UNMEASURED,
  },
  'AWS::RDS::DBProxy': {
    Tags: UNMEASURED,
  },
  'AWS::RDS::DBProxyEndpoint': {
    Tags: UNMEASURED,
    VpcSecurityGroupIds: UNMEASURED,
  },
  'AWS::RDS::DBProxyTargetGroup': {
    ConnectionPoolConfigurationInfo: UNMEASURED,
    DBClusterIdentifiers: UNMEASURED,
    DBInstanceIdentifiers: UNMEASURED,
    Tags: UNMEASURED,
  },
  'AWS::RDS::DBSubnetGroup': {
    Tags: UNMEASURED,
  },
  'AWS::Route53::HostedZone': {
    HostedZoneFeatures: UNMEASURED,
    HostedZoneTags: '#1160',
    QueryLoggingConfig: '#1160',
  },
  'AWS::Route53::RecordSet': {
    SetIdentifier: UNMEASURED,
  },
  'AWS::S3::Bucket': {
    AbacStatus: UNMEASURED,
    AccelerateConfiguration: UNMEASURED,
    AnalyticsConfigurations: UNMEASURED,
    BucketEncryption: UNMEASURED,
    CorsConfiguration: UNMEASURED,
    DefaultStorageClass: UNMEASURED,
    IntelligentTieringConfigurations: UNMEASURED,
    InventoryConfigurations: UNMEASURED,
    LifecycleConfiguration: UNMEASURED,
    LoggingConfiguration: UNMEASURED,
    MetadataConfiguration: UNMEASURED,
    MetricsConfigurations: UNMEASURED,
    NotificationConfiguration: UNMEASURED,
    ObjectLockConfiguration: UNMEASURED,
    OwnershipControls: UNMEASURED,
    ReplicationConfiguration: UNMEASURED,
    Tags: UNMEASURED,
    VersioningConfiguration: UNMEASURED,
    WebsiteConfiguration: UNMEASURED,
  },
  'AWS::S3Express::DirectoryBucket': {
    BucketEncryption: UNMEASURED,
    InventoryConfigurations: UNMEASURED,
    LifecycleConfiguration: UNMEASURED,
    MetricsConfigurations: UNMEASURED,
    Tags: UNMEASURED,
  },
  'AWS::S3Tables::Table': {
    Tags: UNMEASURED,
  },
  'AWS::S3Tables::TableBucket': {
    LoggingConfiguration: UNMEASURED,
    MetricsConfiguration: UNMEASURED,
    ReplicationConfiguration: UNMEASURED,
    Tags: UNMEASURED,
  },
  'AWS::S3Vectors::VectorBucket': {
    Tags: UNMEASURED,
  },
  'AWS::SNS::Subscription': {
    DeliveryPolicy: UNMEASURED,
    FilterPolicy: UNMEASURED,
    FilterPolicyScope: UNMEASURED,
    RawMessageDelivery: UNMEASURED,
    RedrivePolicy: UNMEASURED,
    ReplayPolicy: UNMEASURED,
    SubscriptionRoleArn: UNMEASURED,
  },
  'AWS::SNS::Topic': {
    ArchivePolicy: UNMEASURED,
    ContentBasedDeduplication: UNMEASURED,
    DataProtectionPolicy: UNMEASURED,
    DeliveryStatusLogging: UNMEASURED,
    DisplayName: UNMEASURED,
    FifoThroughputScope: UNMEASURED,
    KmsMasterKeyId: UNMEASURED,
    MaximumMessageSize: UNMEASURED,
    SignatureVersion: UNMEASURED,
    Subscription: UNMEASURED,
    Tags: UNMEASURED,
    TracingConfig: UNMEASURED,
  },
  'AWS::SQS::Queue': {
    ContentBasedDeduplication: '#5004',
    DelaySeconds: '#5004',
    KmsDataKeyReusePeriodSeconds: UNMEASURED,
    KmsMasterKeyId: '#5004',
    MaximumMessageSize: '#5004',
    MessageRetentionPeriod: '#5004',
    ReceiveMessageWaitTimeSeconds: '#5004',
    RedriveAllowPolicy: '#5004',
    RedrivePolicy: '#5004',
    Tags: UNMEASURED,
    VisibilityTimeout: '#5004',
  },
  'AWS::SSM::Parameter': {
    Tags: UNMEASURED,
  },
  'AWS::SecretsManager::Secret': {
    ReplicaRegions: UNMEASURED,
    Tags: UNMEASURED,
  },
  'AWS::ServiceDiscovery::HttpNamespace': {
    Description: '#1160',
    Tags: UNMEASURED,
  },
  'AWS::ServiceDiscovery::PrivateDnsNamespace': {
    Description: '#1160',
    Properties: UNMEASURED,
    Tags: UNMEASURED,
  },
  'AWS::ServiceDiscovery::PublicDnsNamespace': {
    Description: '#1160',
    Properties: UNMEASURED,
    Tags: UNMEASURED,
  },
  'AWS::ServiceDiscovery::Service': {
    ServiceAttributes: UNMEASURED,
    Tags: UNMEASURED,
  },
  'AWS::StepFunctions::StateMachine': {
    EncryptionConfiguration: UNMEASURED,
    LoggingConfiguration: UNMEASURED,
    Tags: UNMEASURED,
    TracingConfiguration: UNMEASURED,
  },
  'AWS::WAFv2::WebACL': {
    Tags: UNMEASURED,
  },
};
