import type { ProviderRegistry } from './provider-registry.js';

export type ProviderClasses = typeof import('./provider-classes.js');

let providerClasses: Promise<ProviderClasses> | undefined;

/**
 * Lazy so every command does not load the AWS SDKs. Await before setting a stack's AWS globals,
 * with no await until registration.
 */
export function loadProviderClasses(): Promise<ProviderClasses> {
  providerClasses ??= import('./provider-classes.js');
  return providerClasses;
}

export function providerClassesRequested(): boolean {
  return providerClasses !== undefined;
}

export function registerAllProviders(registry: ProviderRegistry, classes: ProviderClasses): void {
  const {
    IAMRoleProvider,
    IAMPolicyProvider,
    IAMManagedPolicyProvider,
    IAMInstanceProfileProvider,
    IAMAccessKeyProvider,
    IAMUserGroupProvider,
    S3BucketProvider,
    S3BucketPolicyProvider,
    SQSQueueProvider,
    SQSQueuePolicyProvider,
    SNSTopicProvider,
    SNSSubscriptionProvider,
    SNSTopicPolicyProvider,
    LambdaFunctionProvider,
    LambdaPermissionProvider,
    LambdaUrlProvider,
    LambdaEventSourceMappingProvider,
    LambdaLayerVersionProvider,
    LambdaEventInvokeConfigProvider,
    LambdaMicrovmImageProvider,
    LambdaWebFunctionRevisionProvider,
    LambdaWebFunctionEndpointProvider,
    LambdaNetworkConnectorProvider,
    EmulatorLambdaVersionProvider,
    EmulatorLambdaAliasProvider,
    DynamoDBTableProvider,
    DynamoDBGlobalTableProvider,
    LogsLogGroupProvider,
    LogsDeliverySourceProvider,
    LogsDeliveryDestinationProvider,
    LogsDeliveryProvider,
    CloudWatchAlarmProvider,
    LightsailAlarmProvider,
    CloudWatchAnomalyDetectorProvider,
    SecretsManagerSecretProvider,
    EmulatorSecretTargetAttachmentProvider,
    EmulatorSecretResourcePolicyProvider,
    EmulatorSecretRotationScheduleProvider,
    SSMParameterProvider,
    SSMDocumentProvider,
    EventBridgeRuleProvider,
    EventBridgeBusProvider,
    EventBridgeArchiveProvider,
    ConnectInstanceProvider,
    GameLiftGameServerGroupProvider,
    FraudDetectorDetectorProvider,
    EC2Provider,
    EC2VPCEndpointProvider,
    LakeFormationDataLakeSettingsProvider,
    EC2TransitGatewayMeteringPolicyProvider,
    ApiGatewayProvider,
    ApiGatewayV2Provider,
    CloudFrontOAIProvider,
    CloudFrontOACProvider,
    CloudFrontDistributionProvider,
    AgentCoreRuntimeProvider,
    AgentCoreBrowserProvider,
    AgentCoreCodeInterpreterProvider,
    AgentCoreEvaluatorProvider,
    StepFunctionsProvider,
    ECSProvider,
    ELBv2Provider,
    ELBv2ListenerCertificateProvider,
    EmulatorListenerRuleProvider,
    EC2VPNGatewayRoutePropagationProvider,
    RDSProvider,
    EmulatorRDSParameterGroupProvider,
    RDSDBProxyProvider,
    RDSDBProxyEndpointProvider,
    RDSDBProxyTargetGroupProvider,
    DocDBProvider,
    DocDBSubnetGroupProvider,
    AppConfigEnvironmentProvider,
    NeptuneProvider,
    Route53Provider,
    WAFv2WebACLProvider,
    CognitoUserPoolProvider,
    ElastiCacheProvider,
    ServiceDiscoveryProvider,
    AppSyncProvider,
    GlueProvider,
    GlueWorkflowProvider,
    GlueSecurityConfigurationProvider,
    GlueJobProvider,
    GlueCrawlerProvider,
    GlueConnectionProvider,
    GlueTriggerProvider,
    KMSProvider,
    BudgetsBudgetProvider,
    KinesisStreamProvider,
    KinesisStreamConsumerProvider,
    SchedulerScheduleProvider,
    PipesPipeProvider,
    EFSProvider,
    FSxFileSystemProvider,
    EMRClusterProvider,
    EMRInstanceGroupConfigProvider,
    EMRInstanceFleetConfigProvider,
    FirehoseProvider,
    CloudTrailProvider,
    CodeBuildProvider,
    CodeCommitRepositoryProvider,
    DLMLifecyclePolicyProvider,
    S3VectorsProvider,
    S3DirectoryBucketProvider,
    S3TablesProvider,
    ECRProvider,
    ASGProvider,
    NestedStackProvider,
    WaitConditionHandleProvider,
    WaitConditionProvider,
    ACMCertificateProvider,
  } = classes;

  registry.register('AWS::IAM::Role', new IAMRoleProvider());
  registry.register('AWS::IAM::Policy', new IAMPolicyProvider());
  registry.register('AWS::IAM::ManagedPolicy', new IAMManagedPolicyProvider());
  registry.register('AWS::IAM::InstanceProfile', new IAMInstanceProfileProvider());
  registry.register('AWS::IAM::AccessKey', new IAMAccessKeyProvider());
  const iamUserGroupProvider = new IAMUserGroupProvider();
  registry.register('AWS::IAM::User', iamUserGroupProvider);
  registry.register('AWS::IAM::Group', iamUserGroupProvider);
  registry.register('AWS::IAM::UserToGroupAddition', iamUserGroupProvider);

  registry.register('AWS::S3::Bucket', new S3BucketProvider());
  registry.register('AWS::S3::BucketPolicy', new S3BucketPolicyProvider());
  registry.register('AWS::S3Express::DirectoryBucket', new S3DirectoryBucketProvider());

  registry.register('AWS::SQS::Queue', new SQSQueueProvider());
  registry.register('AWS::SQS::QueuePolicy', new SQSQueuePolicyProvider());

  registry.register('AWS::SNS::Topic', new SNSTopicProvider());
  registry.register('AWS::SNS::Subscription', new SNSSubscriptionProvider());
  registry.register('AWS::SNS::TopicPolicy', new SNSTopicPolicyProvider());

  registry.register('AWS::Lambda::Function', new LambdaFunctionProvider());
  registry.register('AWS::Lambda::Permission', new LambdaPermissionProvider());
  registry.register('AWS::Lambda::Url', new LambdaUrlProvider());
  registry.register('AWS::Lambda::EventSourceMapping', new LambdaEventSourceMappingProvider());
  registry.register('AWS::Lambda::LayerVersion', new LambdaLayerVersionProvider());
  registry.register('AWS::Lambda::EventInvokeConfig', new LambdaEventInvokeConfigProvider());
  registry.register('AWS::Lambda::MicrovmImage', new LambdaMicrovmImageProvider());
  registry.register('AWS::Lambda::WebFunctionRevision', new LambdaWebFunctionRevisionProvider());
  registry.register('AWS::Lambda::WebFunctionEndpoint', new LambdaWebFunctionEndpointProvider());
  registry.register('AWS::Lambda::NetworkConnector', new LambdaNetworkConnectorProvider());
  for (const Emulated of [EmulatorLambdaVersionProvider, EmulatorLambdaAliasProvider]) {
    if (!Emulated.isActive()) continue;
    const provider = new Emulated();
    for (const type of provider.handledProperties.keys()) registry.register(type, provider);
  }

  registry.register('AWS::DynamoDB::Table', new DynamoDBTableProvider());
  registry.register('AWS::DynamoDB::GlobalTable', new DynamoDBGlobalTableProvider());

  registry.register('AWS::Logs::LogGroup', new LogsLogGroupProvider());
  registry.register('AWS::Logs::DeliverySource', new LogsDeliverySourceProvider());
  registry.register('AWS::Logs::DeliveryDestination', new LogsDeliveryDestinationProvider());
  registry.register('AWS::Logs::Delivery', new LogsDeliveryProvider());
  registry.register('AWS::CloudWatch::Alarm', new CloudWatchAlarmProvider());
  registry.register('AWS::Lightsail::Alarm', new LightsailAlarmProvider());
  registry.register('AWS::CloudWatch::AnomalyDetector', new CloudWatchAnomalyDetectorProvider());

  registry.register('AWS::SecretsManager::Secret', new SecretsManagerSecretProvider());
  if (EmulatorSecretTargetAttachmentProvider.isActive()) {
    const attachment = new EmulatorSecretTargetAttachmentProvider();
    for (const type of attachment.handledProperties.keys()) registry.register(type, attachment);
  }
  for (const Emulated of [
    EmulatorSecretResourcePolicyProvider,
    EmulatorSecretRotationScheduleProvider,
  ]) {
    if (!Emulated.isActive()) continue;
    const provider = new Emulated();
    for (const type of provider.handledProperties.keys()) registry.register(type, provider);
  }
  registry.register('AWS::SSM::Parameter', new SSMParameterProvider());
  registry.register('AWS::SSM::Document', new SSMDocumentProvider());

  registry.register('AWS::Events::Rule', new EventBridgeRuleProvider());
  registry.register('AWS::Events::EventBus', new EventBridgeBusProvider());
  registry.register('AWS::Events::Archive', new EventBridgeArchiveProvider());
  registry.register('AWS::Connect::Instance', new ConnectInstanceProvider());
  registry.register('AWS::GameLift::GameServerGroup', new GameLiftGameServerGroupProvider());

  const ec2Provider = new EC2Provider();
  registry.register('AWS::EC2::VPC', ec2Provider);
  registry.register('AWS::EC2::Subnet', ec2Provider);
  registry.register('AWS::EC2::InternetGateway', ec2Provider);
  registry.register('AWS::EC2::EIP', ec2Provider);
  registry.register('AWS::EC2::VPCGatewayAttachment', ec2Provider);
  registry.register('AWS::EC2::NatGateway', ec2Provider);
  registry.register('AWS::EC2::RouteTable', ec2Provider);
  registry.register('AWS::EC2::Route', ec2Provider);
  registry.register('AWS::EC2::SubnetRouteTableAssociation', ec2Provider);
  registry.register('AWS::EC2::SecurityGroup', ec2Provider);
  registry.register('AWS::EC2::SecurityGroupIngress', ec2Provider);
  registry.register('AWS::EC2::Instance', ec2Provider);
  registry.register('AWS::EC2::NetworkAcl', ec2Provider);
  registry.register('AWS::EC2::NetworkAclEntry', ec2Provider);
  registry.register(
    'AWS::EC2::VPNGatewayRoutePropagation',
    new EC2VPNGatewayRoutePropagationProvider()
  );
  registry.register('AWS::EC2::SubnetNetworkAclAssociation', ec2Provider);
  registry.register('AWS::EC2::VPCEndpoint', new EC2VPCEndpointProvider());
  registry.register(
    'AWS::LakeFormation::DataLakeSettings',
    new LakeFormationDataLakeSettingsProvider()
  );
  registry.register(
    'AWS::EC2::TransitGatewayMeteringPolicy',
    new EC2TransitGatewayMeteringPolicyProvider()
  );

  registry.register('AWS::FraudDetector::Detector', new FraudDetectorDetectorProvider());

  const apigwProvider = new ApiGatewayProvider();
  registry.register('AWS::ApiGateway::Account', apigwProvider);
  registry.register('AWS::ApiGateway::Authorizer', apigwProvider);
  registry.register('AWS::ApiGateway::Resource', apigwProvider);
  registry.register('AWS::ApiGateway::Deployment', apigwProvider);
  registry.register('AWS::ApiGateway::Stage', apigwProvider);
  registry.register('AWS::ApiGateway::Method', apigwProvider);
  registry.register('AWS::ApiGateway::RestApi', apigwProvider);

  const apigwV2Provider = new ApiGatewayV2Provider();
  registry.register('AWS::ApiGatewayV2::Api', apigwV2Provider);
  registry.register('AWS::ApiGatewayV2::Stage', apigwV2Provider);
  registry.register('AWS::ApiGatewayV2::Integration', apigwV2Provider);
  registry.register('AWS::ApiGatewayV2::Route', apigwV2Provider);
  registry.register('AWS::ApiGatewayV2::Authorizer', apigwV2Provider);

  registry.register('AWS::CloudFront::CloudFrontOriginAccessIdentity', new CloudFrontOAIProvider());
  registry.register('AWS::CloudFront::OriginAccessControl', new CloudFrontOACProvider());
  registry.register('AWS::CloudFront::Distribution', new CloudFrontDistributionProvider());

  registry.register('AWS::StepFunctions::StateMachine', new StepFunctionsProvider());

  const ecsProvider = new ECSProvider();
  registry.register('AWS::ECS::Cluster', ecsProvider);
  registry.register('AWS::ECS::TaskDefinition', ecsProvider);
  registry.register('AWS::ECS::Service', ecsProvider);

  const elbv2Provider = new ELBv2Provider();
  registry.register('AWS::ElasticLoadBalancingV2::LoadBalancer', elbv2Provider);
  registry.register('AWS::ElasticLoadBalancingV2::TargetGroup', elbv2Provider);
  registry.register('AWS::ElasticLoadBalancingV2::Listener', elbv2Provider);
  registry.register(
    'AWS::ElasticLoadBalancingV2::ListenerCertificate',
    new ELBv2ListenerCertificateProvider()
  );
  if (EmulatorListenerRuleProvider.isActive()) {
    const rules = new EmulatorListenerRuleProvider(elbv2Provider);
    for (const type of rules.handledProperties.keys()) registry.register(type, rules);
  }

  const rdsProvider = new RDSProvider();
  registry.register('AWS::RDS::DBSubnetGroup', rdsProvider);
  registry.register('AWS::RDS::DBCluster', rdsProvider);
  registry.register('AWS::RDS::DBInstance', rdsProvider);
  if (EmulatorRDSParameterGroupProvider.isActive()) {
    const groups = new EmulatorRDSParameterGroupProvider(rdsProvider);
    for (const type of groups.handledProperties.keys()) registry.register(type, groups);
  }
  registry.register('AWS::RDS::DBProxy', new RDSDBProxyProvider());
  registry.register('AWS::RDS::DBProxyEndpoint', new RDSDBProxyEndpointProvider());
  registry.register('AWS::RDS::DBProxyTargetGroup', new RDSDBProxyTargetGroupProvider());

  registry.register('AWS::DocDB::DBSubnetGroup', new DocDBSubnetGroupProvider());
  registry.register('AWS::AppConfig::Environment', new AppConfigEnvironmentProvider());
  const docdbProvider = new DocDBProvider();
  registry.register('AWS::DocDB::DBCluster', docdbProvider);
  registry.register('AWS::DocDB::DBInstance', docdbProvider);

  const neptuneProvider = new NeptuneProvider();
  registry.register('AWS::Neptune::DBSubnetGroup', neptuneProvider);
  registry.register('AWS::Neptune::DBCluster', neptuneProvider);
  registry.register('AWS::Neptune::DBInstance', neptuneProvider);

  const route53Provider = new Route53Provider();
  registry.register('AWS::Route53::HostedZone', route53Provider);
  registry.register('AWS::Route53::RecordSet', route53Provider);
  registry.register('AWS::Route53::RecordSetGroup', route53Provider);

  registry.register('AWS::WAFv2::WebACL', new WAFv2WebACLProvider());

  registry.register('AWS::Cognito::UserPool', new CognitoUserPoolProvider());

  registry.register('AWS::CertificateManager::Certificate', new ACMCertificateProvider());

  const elasticacheProvider = new ElastiCacheProvider();
  registry.register('AWS::ElastiCache::SubnetGroup', elasticacheProvider);
  registry.register('AWS::ElastiCache::CacheCluster', elasticacheProvider);

  const serviceDiscoveryProvider = new ServiceDiscoveryProvider();
  registry.register('AWS::ServiceDiscovery::PrivateDnsNamespace', serviceDiscoveryProvider);
  registry.register('AWS::ServiceDiscovery::HttpNamespace', serviceDiscoveryProvider);
  registry.register('AWS::ServiceDiscovery::PublicDnsNamespace', serviceDiscoveryProvider);
  registry.register('AWS::ServiceDiscovery::Service', serviceDiscoveryProvider);

  registry.register('AWS::BedrockAgentCore::Runtime', new AgentCoreRuntimeProvider());
  registry.register('AWS::BedrockAgentCore::Browser', new AgentCoreBrowserProvider());
  registry.register(
    'AWS::BedrockAgentCore::CodeInterpreter',
    new AgentCoreCodeInterpreterProvider()
  );
  registry.register('AWS::BedrockAgentCore::Evaluator', new AgentCoreEvaluatorProvider());

  const appSyncProvider = new AppSyncProvider();
  registry.register('AWS::AppSync::GraphQLApi', appSyncProvider);
  registry.register('AWS::AppSync::GraphQLSchema', appSyncProvider);
  registry.register('AWS::AppSync::DataSource', appSyncProvider);
  registry.register('AWS::AppSync::Resolver', appSyncProvider);
  registry.register('AWS::AppSync::ApiKey', appSyncProvider);

  const glueProvider = new GlueProvider();
  registry.register('AWS::Glue::Database', glueProvider);
  registry.register('AWS::Glue::Table', glueProvider);
  registry.register('AWS::Glue::Workflow', new GlueWorkflowProvider());
  registry.register('AWS::Glue::SecurityConfiguration', new GlueSecurityConfigurationProvider());
  registry.register('AWS::Glue::Job', new GlueJobProvider());
  registry.register('AWS::Glue::Crawler', new GlueCrawlerProvider());
  registry.register('AWS::Glue::Connection', new GlueConnectionProvider());
  registry.register('AWS::Glue::Trigger', new GlueTriggerProvider());

  const kmsProvider = new KMSProvider();
  registry.register('AWS::KMS::Key', kmsProvider);
  registry.register('AWS::KMS::Alias', kmsProvider);

  registry.register('AWS::Kinesis::Stream', new KinesisStreamProvider());
  registry.register('AWS::Kinesis::StreamConsumer', new KinesisStreamConsumerProvider());
  registry.register('AWS::Scheduler::Schedule', new SchedulerScheduleProvider());
  registry.register('AWS::Pipes::Pipe', new PipesPipeProvider());

  const efsProvider = new EFSProvider();
  registry.register('AWS::EFS::FileSystem', efsProvider);
  registry.register('AWS::EFS::MountTarget', efsProvider);
  registry.register('AWS::EFS::AccessPoint', efsProvider);

  registry.register('AWS::FSx::FileSystem', new FSxFileSystemProvider());

  registry.register('AWS::EMR::Cluster', new EMRClusterProvider());

  registry.register('AWS::EMR::InstanceGroupConfig', new EMRInstanceGroupConfigProvider());
  registry.register('AWS::EMR::InstanceFleetConfig', new EMRInstanceFleetConfigProvider());

  registry.register('AWS::KinesisFirehose::DeliveryStream', new FirehoseProvider());

  registry.register('AWS::CloudTrail::Trail', new CloudTrailProvider());

  registry.register('AWS::CodeBuild::Project', new CodeBuildProvider());

  registry.register('AWS::CodeCommit::Repository', new CodeCommitRepositoryProvider());

  registry.register('AWS::DLM::LifecyclePolicy', new DLMLifecyclePolicyProvider());

  registry.register('AWS::S3Vectors::VectorBucket', new S3VectorsProvider());

  registry.register('AWS::ECR::Repository', new ECRProvider());

  registry.register('AWS::AutoScaling::AutoScalingGroup', new ASGProvider());

  const s3TablesProvider = new S3TablesProvider();
  registry.register('AWS::S3Tables::TableBucket', s3TablesProvider);
  registry.register('AWS::S3Tables::Namespace', s3TablesProvider);
  registry.register('AWS::S3Tables::Table', s3TablesProvider);

  registry.register('AWS::Budgets::Budget', new BudgetsBudgetProvider());

  registry.register('AWS::CloudFormation::Stack', new NestedStackProvider());

  registry.register(
    'AWS::CloudFormation::WaitConditionHandle',
    new WaitConditionHandleProvider(registry.waitConditionSignals)
  );
  registry.register(
    'AWS::CloudFormation::WaitCondition',
    new WaitConditionProvider(registry.waitConditionSignals)
  );
}
