/**
 * The third batch of go-to-k/cdkd#8040's Cloud Control top-level removal
 * measurements, merged into `CC_TOP_LEVEL_REMOVALS`
 * (`./cc-top-level-removals.ts`, which documents the verdicts). A module of
 * its own so no batch file nears the 1000-line source cap. Rows of types an
 * earlier batch measured live in that batch's file: `measuredTable` refuses a
 * type listed in two batches.
 *
 * Each row is a one-property removal from a non-default value: the same
 * `cdk synth` template through cdkd (Cloud Control) and through
 * CloudFormation, read back from the service API (us-east-1, 2026-12-12 UTC).
 * The rows left unmeasured stay in
 * `scripts/cc-top-level-removal-unmeasured-baseline.txt`; why each was left
 * is in the #8040 comments.
 *
 * cfn-verdict: cc-top-level-removal-refusals-batch-3 (dated in scripts/cfn-verdicts.ts, #8006)
 */
import type { CcRemovalMeasurement } from './cc-top-level-removals.js';

/** The live A/Bs of go-to-k/cdkd#8040's third batch. */
const BATCH_3 = { measuredOn: '2026-12-12', evidence: '#8040' } as const;
const RESET: CcRemovalMeasurement = { ...BATCH_3, verdict: 'reset' };
const KEPT: CcRemovalMeasurement = { ...BATCH_3, verdict: 'kept-cfn-parity' };

/**
 * A required property of the registry schema, removed: CloudFormation fails
 * the update, and Cloud Control rejects it ("Model validation failed (#:
 * required key [X] not found)"), measured per row. Only for a property the
 * top-level required pre-flight does not enforce: CloudFormation's
 * `Properties: {}` change set named no required property of these types
 * (`tests/fixtures/cfn-top-level-required-measured.json`), so the pre-flight
 * does not check them (see the batch-1 helper in `./cc-top-level-removals.ts`,
 * go-to-k/cdkd#8100). Before this row, cdkd accepted the `ECS::PrimaryTaskSet`
 * `TaskSetId` removal, exited 0 and left the primary task set unchanged.
 */
function requiredProperty(property: string): CcRemovalMeasurement {
  return {
    ...BATCH_3,
    verdict: 'refuse-cfn-fails',
    cause:
      `${property} is a required property, so CloudFormation and Cloud Control both reject ` +
      `the update`,
    nextStep: `keep ${property} in the template`,
  };
}

/** A measured refusal that is not a schema-required property. */
function refused(
  cause: string,
  nextStep: string,
  condition: Pick<CcRemovalMeasurement, 'onlyWhileDeclared' | 'onlyWhileUndeclared'> = {}
): CcRemovalMeasurement {
  return { ...BATCH_3, verdict: 'refuse-cfn-fails', cause, nextStep, ...condition };
}

/** The measured rows, by resource type then top-level property. */
export const CC_TOP_LEVEL_REMOVALS_BATCH_3: ReadonlyArray<
  readonly [string, Readonly<Record<string, CcRemovalMeasurement>>]
> = [
  [
    'AWS::Amplify::App',
    {
      BuildSpec: KEPT,
      CacheConfig: KEPT,
      ComputeRoleArn: KEPT,
      CustomRules: KEPT,
      Description: KEPT,
      EnableBranchAutoDeletion: KEPT,
      EnvironmentVariables: KEPT,
      IAMServiceRole: KEPT,
      JobConfig: KEPT,
      Platform: KEPT,
      Tags: RESET,
    },
  ],
  [
    'AWS::Amplify::Branch',
    {
      BuildSpec: KEPT,
      ComputeRoleArn: KEPT,
      Description: KEPT,
      EnableAutoBuild: KEPT,
      EnablePerformanceMode: KEPT,
      EnablePullRequestPreview: KEPT,
      EnableSkewProtection: KEPT,
      EnvironmentVariables: KEPT,
      Framework: KEPT,
      PullRequestEnvironmentName: KEPT,
      Stage: KEPT,
      Tags: RESET,
    },
  ],
  ['AWS::Amplify::Webhook', { Description: KEPT, Tags: RESET }],
  [
    'AWS::ApiGateway::BasePathMapping',
    {
      RestApiId: refused(
        'a base path mapping must point at a REST API ("Invalid API identifier specified"); Cloud Control and CloudFormation both fail this update',
        'keep RestApiId, or remove the whole base path mapping'
      ),
      Stage: RESET,
    },
  ],
  ['AWS::ApiGateway::BasePathMappingV2', { Stage: RESET }],
  ['AWS::ApiGateway::ClientCertificate', { Description: RESET, Tags: RESET }],
  ['AWS::ApiGateway::DocumentationVersion', { Description: RESET }],
  [
    'AWS::ApiGateway::DomainName',
    {
      EndpointConfiguration: refused(
        'removing it resets the endpoint type, which API Gateway will not change in place ("Unable to update the endpoint type"); Cloud Control and CloudFormation both fail this update in every combination measured',
        'keep EndpointConfiguration; to change the endpoint type, replace the domain name'
      ),
      RegionalCertificateArn: refused(
        'a REGIONAL domain name needs a regional certificate ("A certificate was not provided for the endpoint type REGIONAL"); Cloud Control and CloudFormation both fail this update',
        'keep RegionalCertificateArn in the template'
      ),
      RoutingMode: RESET,
      SecurityPolicy: refused(
        'API Gateway resets the security policy only with the endpoint access mode unset in the same update ("Unable to update the security policy"); Cloud Control and CloudFormation both fail this update',
        'remove EndpointAccessMode in the same deploy',
        { onlyWhileDeclared: ['EndpointAccessMode'] }
      ),
      Tags: RESET,
    },
  ],
  [
    'AWS::ApiGateway::DomainNameV2',
    {
      CertificateArn: refused(
        'a PRIVATE domain name needs a certificate ("A certificate was not provided for the endpoint type PRIVATE"); Cloud Control and CloudFormation both fail this update',
        'keep CertificateArn in the template'
      ),
      EndpointAccessMode: refused(
        'a SecurityPolicy_* security policy needs an endpoint access mode ("Endpoint access mode is not supported for this security policy"); Cloud Control and CloudFormation both fail this update',
        'keep EndpointAccessMode, or replace the domain name with a TLS_1_2 policy and no access mode',
        { onlyWhileDeclared: ['SecurityPolicy'] }
      ),
      RoutingMode: RESET,
      Tags: RESET,
    },
  ],
  [
    'AWS::ApiGatewayV2::ApiGatewayManagedOverrides',
    {
      Integration: RESET,
      // Measured with Integration declared: removing Route resets it on both engines.
      // cfn-verdict: cc-top-level-removal-refusals-batch-3 (CloudFormation A/B in #8040)
      Route: refused(
        "once every override is cleared the handler cannot read the overrides back (NotFound); Cloud Control and CloudFormation both fail this update, and CloudFormation's rollback fails too",
        'keep a Route override, or remove the whole ApiGatewayManagedOverrides resource',
        { onlyWhileUndeclared: ['Integration'] }
      ),
      Stage: KEPT,
    },
  ],
  [
    'AWS::ApiGatewayV2::IntegrationResponse',
    {
      ContentHandlingStrategy: KEPT,
      TemplateSelectionExpression: KEPT,
    },
  ],
  ['AWS::ApiGatewayV2::PortalProduct', { Description: KEPT, Tags: RESET }],
  [
    'AWS::AppConfig::ExperimentDefinition',
    {
      AudienceDescription: RESET,
      Hypothesis: RESET,
      LaunchCriteria: RESET,
      Tags: RESET,
    },
  ],
  ['AWS::AppConfig::ExperimentRun', { Description: KEPT, Tags: RESET }],
  ['AWS::AppSync::ApiCache', { HealthMetricsConfig: RESET }],
  ['AWS::Backup::BackupAccessPoint', { Tags: RESET }],
  ['AWS::Backup::LegalHold', { Tags: RESET }],
  ['AWS::Backup::LogicallyAirGappedBackupVault', { Notifications: RESET }],
  ['AWS::Backup::ReportPlan', { ReportPlanDescription: KEPT, ReportPlanTags: RESET }],
  [
    'AWS::Backup::RestoreTestingPlan',
    {
      ScheduleExpressionTimezone: KEPT,
      StartWindowHours: KEPT,
      Tags: RESET,
    },
  ],
  [
    'AWS::Backup::RestoreTestingSelection',
    {
      ProtectedResourceArns: KEPT,
      ProtectedResourceConditions: KEPT,
      ValidationWindowHours: KEPT,
    },
  ],
  ['AWS::BedrockAgentCore::ApiKeyCredentialProvider', { Tags: RESET }],
  [
    'AWS::BedrockAgentCore::Gateway',
    {
      Description: RESET,
      ExceptionLevel: RESET,
      InterceptorConfigurations: RESET,
      KmsKeyArn: refused(
        'the gateway\'s KMS key is fixed at creation ("KMS key cannot be updated for an existing gateway"); Cloud Control and CloudFormation both fail this update',
        'keep KmsKeyArn, or replace the gateway (a new Name) to drop the key'
      ),
      PolicyEngineConfiguration: RESET,
      ProtocolConfiguration: RESET,
    },
  ],
  [
    'AWS::BedrockAgentCore::GatewayTarget',
    {
      Description: RESET,
      MetadataConfiguration: RESET,
      TargetConfiguration: requiredProperty('TargetConfiguration'),
    },
  ],
  [
    'AWS::BedrockAgentCore::Memory',
    {
      Description: KEPT,
      IndexedKeys: KEPT,
      MemoryExecutionRoleArn: KEPT,
      NamespaceKeys: RESET,
      StreamDeliveryResources: KEPT,
    },
  ],
  ['AWS::BedrockAgentCore::OAuth2CredentialProvider', { Tags: RESET }],
  [
    'AWS::BedrockAgentCore::OnlineEvaluationConfig',
    {
      ClusteringConfig: RESET,
      Description: KEPT,
      Evaluators: KEPT,
      ExecutionStatus: KEPT,
      Insights: refused(
        'the service requires exactly one of Evaluators or Insights ("Exactly one of evaluators or insights must be provided"); Cloud Control and CloudFormation both fail this update',
        'declare Evaluators in the same deploy, or keep Insights',
        { onlyWhileUndeclared: ['Evaluators'] }
      ),
      OutputConfig: KEPT,
      Tags: RESET,
    },
  ],
  ['AWS::BedrockAgentCore::Policy', { Description: RESET, EnforcementMode: RESET }],
  ['AWS::BedrockAgentCore::PolicyEngine', { Description: KEPT, Tags: RESET }],
  ['AWS::BedrockAgentCore::RuntimeEndpoint', { AgentRuntimeVersion: RESET, Description: KEPT }],
  [
    'AWS::BedrockAgentCore::WorkloadIdentity',
    {
      AllowedResourceOauth2ReturnUrls: RESET,
      Tags: RESET,
    },
  ],
  ['AWS::CloudFormation::GeneratedTemplate', { TemplateConfiguration: KEPT }],
  [
    'AWS::CloudFormation::GuardHook',
    {
      LogBucket: RESET,
      Options: RESET,
      StackFilters: RESET,
      TargetFilters: RESET,
    },
  ],
  [
    'AWS::CloudFormation::HookTypeConfig',
    {
      Configuration: refused(
        'every hook type configuration needs Configuration (registry schema oneOf); Cloud Control and CloudFormation both reject the update',
        'keep Configuration in the template'
      ),
      // Fail-opens before these rows: cdkd exited 0 and AWS kept the old configuration.
      // cfn-verdict: cc-top-level-removal-refusals-batch-3 (CloudFormation A/B in #8040)
      TypeArn: refused(
        'a hook type configuration must name its hook by TypeArn or TypeName; Cloud Control would report success while AWS kept the configuration, and CloudFormation fails this update',
        'declare TypeName in the same deploy, or keep TypeArn',
        { onlyWhileUndeclared: ['TypeName'] }
      ),
      TypeName: refused(
        'a hook type configuration must name its hook by TypeArn or TypeName; Cloud Control would report success while AWS kept the configuration, and CloudFormation fails this update',
        'declare TypeArn in the same deploy, or keep TypeName',
        { onlyWhileUndeclared: ['TypeArn'] }
      ),
    },
  ],
  ['AWS::CloudFormation::LambdaHook', { StackFilters: RESET, TargetFilters: RESET }],
  [
    'AWS::CloudFormation::StackSet',
    {
      AdministrationRoleARN: refused(
        'without it the update falls back to the default AWSCloudFormationStackSetAdministrationRole ("You must provide an administration role ARN"), which the measured account lacked; Cloud Control and CloudFormation both fail this update',
        'keep AdministrationRoleARN in the template'
      ),
      Capabilities: KEPT,
      Description: RESET,
      ExecutionRoleName: KEPT,
      ManagedExecution: RESET,
      Parameters: RESET,
      Tags: RESET,
      TemplateBody: refused(
        'a stack set needs TemplateBody or TemplateURL; Cloud Control and CloudFormation both reject the update',
        'declare TemplateURL in the same deploy, or keep TemplateBody',
        { onlyWhileUndeclared: ['TemplateURL'] }
      ),
    },
  ],
  [
    'AWS::CloudFormation::TypeActivation',
    {
      PublicTypeArn: refused(
        'an activation needs PublicTypeArn or PublisherId, Type and TypeName, and AWS rejects switching forms in place; Cloud Control and CloudFormation both fail this update',
        'keep PublicTypeArn; to change form, remove the activation and add it back'
      ),
      // Fail-opens before these rows: cdkd exited 0 and AWS kept the activation.
      // cfn-verdict: cc-top-level-removal-refusals-batch-3 (CloudFormation A/B in #8040)
      PublisherId: refused(
        'an activation named by type name needs PublisherId; Cloud Control would report success while AWS kept the activation, and CloudFormation fails this update',
        'keep PublisherId in the template',
        { onlyWhileUndeclared: ['PublicTypeArn'] }
      ),
      TypeName: refused(
        'an activation named by type name needs TypeName; Cloud Control would report success while AWS kept the activation, and CloudFormation fails this update',
        'keep TypeName in the template',
        { onlyWhileUndeclared: ['PublicTypeArn'] }
      ),
      TypeNameAlias: refused(
        'AWS looks the activation up by its public name once the alias is gone, but it is registered under the alias (NotFound); Cloud Control and CloudFormation both fail this update',
        'keep TypeNameAlias in the template'
      ),
    },
  ],
  ['AWS::CloudFront::ConnectionFunction', { Tags: RESET }],
  ['AWS::CloudFront::ConnectionGroup', { Enabled: KEPT, Ipv6Enabled: KEPT, Tags: RESET }],
  ['AWS::CloudFront::FieldLevelEncryptionConfig', { Comment: RESET }],
  ['AWS::CloudFront::TrustStore', { Tags: RESET, UseClientCertificateOCSPEndpoint: RESET }],
  ['AWS::CloudFront::VpcOrigin', { Tags: RESET }],
  [
    'AWS::CloudTrail::Dashboard',
    {
      Name: KEPT,
      RefreshSchedule: KEPT,
      Tags: RESET,
      TerminationProtectionEnabled: KEPT,
    },
  ],
  ['AWS::CloudWatch::Experiment', { Description: RESET, Name: KEPT, Tags: RESET }],
  ['AWS::CloudWatch::InsightRule', { ApplyOnTransformedLogs: RESET, Tags: RESET }],
  ['AWS::CloudWatch::Integration', { RoleArn: KEPT, Tags: RESET }],
  [
    'AWS::CloudWatch::LogAlarm',
    {
      ActionConfiguration: RESET,
      ActionLogLineCount: RESET,
      ActionsEnabled: RESET,
      AlarmActions: RESET,
      AlarmDescription: RESET,
      InsufficientDataActions: RESET,
      OKActions: RESET,
      Tags: RESET,
      TreatMissingData: RESET,
      WarmUpConfiguration: RESET,
    },
  ],
  ['AWS::CloudWatch::MetricDataQueryDefinition', { Tags: RESET }],
  [
    'AWS::CloudWatch::MetricStream',
    {
      ExcludeFilters: RESET,
      FirehoseArn: refused(
        'every branch of the registry schema requires FirehoseArn; Cloud Control and CloudFormation both reject the update',
        'keep FirehoseArn in the template'
      ),
      IncludeFilters: RESET,
      IncludeLinkedAccountsMetrics: KEPT,
      OutputFormat: refused(
        'every branch of the registry schema requires OutputFormat; Cloud Control and CloudFormation both reject the update',
        'keep OutputFormat in the template'
      ),
      RoleArn: refused(
        'every branch of the registry schema requires RoleArn; Cloud Control and CloudFormation both reject the update',
        'keep RoleArn in the template'
      ),
      StatisticsConfigurations: RESET,
      Tags: RESET,
    },
  ],
  ['AWS::CloudWatch::OmniDashboard', { Description: KEPT, Tags: RESET }],
  ['AWS::CloudWatch::Space', { EncryptionConfiguration: KEPT, Tags: RESET }],
  ['AWS::CloudWatch::View', { Description: RESET, Tags: RESET }],
  [
    'AWS::CodeBuild::Fleet',
    {
      BaseCapacity: KEPT,
      ComputeType: KEPT,
      EnvironmentType: KEPT,
      FleetProxyConfiguration: RESET,
      FleetServiceRole: KEPT,
      FleetVpcConfig: RESET,
      ImageId: KEPT,
      OverflowBehavior: KEPT,
      ScalingConfiguration: RESET,
    },
  ],
  ['AWS::CodePipeline::Webhook', { Tags: RESET }],
  ['AWS::Cognito::CIMDPolicy', { CacheDuration: RESET }],
  ['AWS::Cognito::IdentityPoolPrincipalTag', { UseDefaults: KEPT }],
  [
    'AWS::Cognito::LogDeliveryConfiguration',
    {
      LogConfigurations: refused(
        'the Cognito handler rejects a log delivery configuration with no LogConfigurations ("Invalid request provided"); Cloud Control and CloudFormation both fail this update',
        'keep LogConfigurations, or remove the resource to stop log delivery'
      ),
    },
  ],
  [
    'AWS::Cognito::ManagedLoginBranding',
    {
      Assets: KEPT,
      UseCognitoProvidedValues: refused(
        'Cognito requires exactly one of UseCognitoProvidedValues or Settings; Cloud Control and CloudFormation both fail this update',
        'declare Settings in the same deploy, or keep UseCognitoProvidedValues',
        { onlyWhileUndeclared: ['Settings'] }
      ),
    },
  ],
  [
    'AWS::Cognito::UserPoolRiskConfigurationAttachment',
    {
      AccountTakeoverRiskConfiguration: RESET,
      CompromisedCredentialsRiskConfiguration: RESET,
      RiskExceptionConfiguration: RESET,
    },
  ],
  ['AWS::Cognito::UserPoolUICustomizationAttachment', { CSS: RESET }],
  [
    'AWS::DocDB::EventSubscription',
    {
      Enabled: KEPT,
      EventCategories: RESET,
      SourceIds: RESET,
      SourceType: refused(
        'DocumentDB will not clear a subscription\'s source type once set ("It is not possible to set empty source type"); Cloud Control and CloudFormation both fail this update',
        'keep SourceType, or recreate the subscription under a new SubscriptionName'
      ),
    },
  ],
  ['AWS::DocDB::GlobalCluster', { DeletionProtection: KEPT, Tags: RESET }],
  ['AWS::ECR::PublicRepository', { RepositoryCatalogData: KEPT, Tags: RESET }],
  [
    'AWS::ECR::RepositoryCreationTemplate',
    {
      CustomRoleArn: RESET,
      Description: RESET,
      EncryptionConfiguration: RESET,
      ImageTagMutability: refused(
        'the removal resets the mutability to MUTABLE, which ECR rejects while exclusion filters are set; Cloud Control and CloudFormation both fail this update',
        'remove ImageTagMutabilityExclusionFilters in the same deploy, or keep ImageTagMutability',
        { onlyWhileDeclared: ['ImageTagMutabilityExclusionFilters'] }
      ),
      LifecyclePolicy: RESET,
      RepositoryPolicy: RESET,
      ResourceTags: RESET,
    },
  ],
  ['AWS::ECS::Daemon', { Tags: RESET }],
  ['AWS::ECS::DaemonTaskDefinition', { Tags: RESET }],
  ['AWS::ECS::Gateway', { DeletionProtection: RESET, PropagateTags: KEPT, Tags: RESET }],
  ['AWS::ECS::PrimaryTaskSet', { TaskSetId: requiredProperty('TaskSetId') }],
  ['AWS::ECS::TaskSet', { Scale: RESET, Tags: RESET }],
  ['AWS::ElasticBeanstalk::Application', { Description: KEPT, ResourceLifecycleConfig: RESET }],
  ['AWS::ElasticBeanstalk::ApplicationVersion', { Description: KEPT }],
  ['AWS::ElasticBeanstalk::ConfigurationTemplate', { Description: KEPT, OptionSettings: RESET }],
  [
    'AWS::ElasticBeanstalk::Environment',
    {
      Description: KEPT,
      OperationsRole: RESET,
      PlatformArn: KEPT,
      Tags: RESET,
      VersionLabel: KEPT,
    },
  ],
  ['AWS::FSx::Backup', { Tags: RESET }],
  ['AWS::FSx::DataRepositoryAssociation', { Tags: RESET }],
  ['AWS::FSx::FileCache', { Tags: RESET }],
  [
    'AWS::FSx::SnapmirrorPolicy',
    {
      NetworkCompressionEnabled: KEPT,
      RetentionRules: KEPT,
      Tags: RESET,
      ThrottleInKbps: KEPT,
      TransferSchedule: RESET,
    },
  ],
  ['AWS::FSx::Snapshot', { Tags: RESET }],
  ['AWS::FSx::SnapshotPolicy', { Enabled: KEPT, Tags: RESET }],
  ['AWS::FSx::StorageVirtualMachine', { Tags: RESET }],
  ['AWS::FSx::StorageVirtualMachinePeer', { PeerSvmAlias: KEPT, Tags: RESET }],
  ['AWS::FSx::Volume', { Tags: RESET }],
  ['AWS::Glue::Blueprint', { Description: RESET, Tags: RESET }],
  [
    'AWS::Glue::Classifier',
    {
      CsvClassifier: refused(
        'a classifier must declare one of its four classifier blocks (registry schema oneOf); Cloud Control and CloudFormation both reject the update',
        'keep CsvClassifier, or replace the classifier to change its type',
        { onlyWhileUndeclared: ['GrokClassifier', 'JsonClassifier', 'XMLClassifier'] }
      ),
      GrokClassifier: refused(
        'a classifier must declare one of its four classifier blocks (registry schema oneOf); Cloud Control and CloudFormation both reject the update',
        'keep GrokClassifier, or replace the classifier to change its type',
        { onlyWhileUndeclared: ['CsvClassifier', 'JsonClassifier', 'XMLClassifier'] }
      ),
      JsonClassifier: refused(
        'a classifier must declare one of its four classifier blocks (registry schema oneOf); Cloud Control and CloudFormation both reject the update',
        'keep JsonClassifier, or replace the classifier to change its type',
        { onlyWhileUndeclared: ['CsvClassifier', 'GrokClassifier', 'XMLClassifier'] }
      ),
      XMLClassifier: refused(
        'a classifier must declare one of its four classifier blocks (registry schema oneOf); Cloud Control and CloudFormation both reject the update',
        'keep XMLClassifier, or replace the classifier to change its type',
        { onlyWhileUndeclared: ['CsvClassifier', 'GrokClassifier', 'JsonClassifier'] }
      ),
    },
  ],
  ['AWS::Glue::ConnectionType', { Tags: RESET }],
  [
    'AWS::Glue::CustomEntityType',
    {
      ContextWords: RESET,
      RegexString: refused(
        'the handler re-creates the entity on update and Glue requires a regex ("Member must not be null"), so the update fails after the old entity is deleted: under both Cloud Control and CloudFormation the entity is left gone from AWS',
        'keep RegexString, changing its value instead'
      ),
    },
  ],
  [
    'AWS::Glue::IntegrationResourceProperty',
    {
      Tags: RESET,
      TargetProcessingProperties: refused(
        'Glue requires source or target processing properties on every update ("Either source processing properties or target processing properties must be provided"); Cloud Control and CloudFormation both fail this update',
        'keep TargetProcessingProperties, or declare SourceProcessingProperties in the same deploy',
        { onlyWhileUndeclared: ['SourceProcessingProperties'] }
      ),
    },
  ],
  [
    'AWS::Glue::MLTransform',
    {
      Description: KEPT,
      GlueVersion: KEPT,
      MaxCapacity: KEPT,
      MaxRetries: KEPT,
      Name: KEPT,
      NumberOfWorkers: KEPT,
      Timeout: KEPT,
      WorkerType: KEPT,
    },
  ],
  [
    'AWS::Glue::Registry',
    {
      Description: refused(
        'Glue rejects the absent description the removal sends ("The resource name contains too many or too few characters"); Cloud Control and CloudFormation both fail this update',
        'keep a non-empty Description in the template'
      ),
      Tags: RESET,
    },
  ],
  ['AWS::Glue::Schema', { Tags: RESET }],
  ['AWS::Glue::Session', { Tags: RESET }],
  [
    'AWS::Glue::UsageProfile',
    {
      Configuration: refused(
        'Glue rejects a usage profile with no configuration ("Configuration cannot be empty"); Cloud Control and CloudFormation both fail this update',
        'keep Configuration in the template'
      ),
      Description: RESET,
      Tags: RESET,
    },
  ],
  [
    'AWS::Glue::UserDefinedFunction',
    {
      ClassName: RESET,
      OwnerName: RESET,
      OwnerType: refused(
        'Glue requires an owner type on every function update ("Owner type for function can not be null"), also with OwnerName removed; Cloud Control and CloudFormation both fail this update',
        'keep OwnerType in the template'
      ),
      ResourceUris: RESET,
    },
  ],
  ['AWS::IAM::ServerCertificate', { Path: KEPT, Tags: RESET }],
  ['AWS::IAM::ServiceLinkedRole', { Description: KEPT }],
  ['AWS::Kinesis::Channel', { LoggingConfiguration: KEPT, Tags: RESET }],
  ['AWS::Kinesis::Queue', { QueueAttributes: KEPT, Tags: RESET }],
  [
    'AWS::Lambda::CapacityProvider',
    {
      CapacityProviderScalingConfig: RESET,
      PropagateTags: KEPT,
      Tags: RESET,
      TelemetryConfig: RESET,
    },
  ],
  ['AWS::Lambda::Layer', { Description: RESET, Tags: RESET }],
  [
    'AWS::Lambda::Runtime',
    {
      Description: RESET,
      LicenseInfo: RESET,
      ReleaseLifecycle: RESET,
      Tags: RESET,
    },
  ],
  ['AWS::Lambda::RuntimeAlias', { Description: RESET, ReleaseLifecycle: RESET }],
  ['AWS::Lambda::RuntimeVersion', { ReleaseNotes: RESET }],
  ['AWS::Lambda::WebFunction', { Tags: RESET }],
  [
    'AWS::Logs::LogAnomalyDetector',
    {
      AnomalyVisibilityTime: KEPT,
      DetectorName: KEPT,
      EvaluationFrequency: KEPT,
      FilterPattern: KEPT,
      KmsKeyId: KEPT,
      LogGroupArnList: KEPT,
    },
  ],
  [
    'AWS::Logs::ScheduledQuery',
    {
      Description: RESET,
      DestinationConfiguration: RESET,
      ScheduleEndTime: RESET,
      ScheduleStartTime: RESET,
      StartTimeOffset: refused(
        'the service requires StartTimeOffset although the registry schema marks it optional ("StartTimeOffset is required field"); Cloud Control and CloudFormation both fail this update',
        'keep StartTimeOffset in the template'
      ),
      State: RESET,
      Tags: RESET,
      Timezone: RESET,
    },
  ],
  ['AWS::RAM::Permission', { Tags: RESET }],
  [
    'AWS::RAM::ResourceShare',
    {
      AllowExternalPrincipals: KEPT,
      Tags: RESET,
    },
  ],
  ['AWS::RDS::ClusterSnapshot', { Tags: RESET }],
  [
    'AWS::RDS::DBClusterEndpoint',
    {
      // Swapping one member list for the other completes on both engines.
      // cfn-verdict: cc-top-level-removal-refusals-batch-3 (CloudFormation A/B in #8040)
      ExcludedMembers: refused(
        "RDS cannot remove a custom endpoint's member list in place; Cloud Control fails this update, and CloudFormation fails it as a replacement of a custom-named endpoint",
        'declare StaticMembers in the same deploy, keep ExcludedMembers, or rename DBClusterEndpointIdentifier',
        { onlyWhileUndeclared: ['StaticMembers'] }
      ),
      StaticMembers: refused(
        "RDS cannot remove a custom endpoint's member list in place; Cloud Control fails this update, and CloudFormation fails it as a replacement of a custom-named endpoint",
        'declare ExcludedMembers in the same deploy, keep StaticMembers, or rename DBClusterEndpointIdentifier',
        { onlyWhileUndeclared: ['ExcludedMembers'] }
      ),
      Tags: RESET,
    },
  ],
  ['AWS::RDS::DBSnapshot', { Tags: RESET }],
  ['AWS::RDS::Deployment', { Tags: RESET }],
  [
    'AWS::RDS::EventSubscription',
    {
      Enabled: RESET,
      EventCategories: RESET,
      SourceIds: RESET,
      SourceType: refused(
        'RDS requires the event categories to be cleared with the source type ("If SourceType is null, Categories must also be null"); Cloud Control and CloudFormation both fail this update',
        'remove EventCategories in the same deploy (AWS then keeps both values), or keep SourceType',
        { onlyWhileDeclared: ['EventCategories'] }
      ),
      Tags: RESET,
    },
  ],
  [
    'AWS::RDS::GlobalCluster',
    {
      DeletionProtection: KEPT,
      EngineLifecycleSupport: refused(
        'RDS does not allow changing a global cluster\'s engine lifecycle support ("EngineLifecycleSupport cannot be modified"); Cloud Control and CloudFormation both fail this update',
        'keep EngineLifecycleSupport; to change it, replace the global cluster'
      ),
      EngineVersion: KEPT,
      Tags: RESET,
    },
  ],
  [
    'AWS::RDS::Integration',
    {
      DataFilter: KEPT,
      Description: KEPT,
      IntegrationName: KEPT,
      Tags: RESET,
    },
  ],
  ['AWS::SES::ContactList', { Description: RESET, Tags: RESET, Topics: RESET }],
  [
    'AWS::SES::DedicatedIpPool',
    {
      ScalingMode: refused(
        'the removal sends the STANDARD default, and SES will not switch a pool from MANAGED back to STANDARD; Cloud Control and CloudFormation both fail this update',
        'keep ScalingMode, or create a new pool'
      ),
      Tags: RESET,
    },
  ],
  ['AWS::SES::MailManagerAddressList', { Tags: RESET }],
  ['AWS::SES::MailManagerArchive', { ArchiveName: KEPT, Retention: KEPT, Tags: RESET }],
  [
    'AWS::SES::MailManagerIngressPoint',
    {
      IngressPointName: KEPT,
      StatusToUpdate: KEPT,
      Tags: RESET,
      TlsPolicy: KEPT,
    },
  ],
  ['AWS::SES::MailManagerRelay', { RelayName: KEPT, Tags: RESET }],
  ['AWS::SES::MailManagerRuleSet', { RuleSetName: KEPT, Tags: RESET }],
  [
    'AWS::SES::MailManagerTrafficPolicy',
    {
      MaxMessageSizeBytes: KEPT,
      Tags: RESET,
      TrafficPolicyName: KEPT,
    },
  ],
  ['AWS::SES::MultiRegionEndpoint', { Tags: RESET }],
  [
    'AWS::SES::Template',
    {
      Tags: RESET,
      Template: refused(
        'the SES handler dereferences Template.TemplateName, so an update without the Template block fails; Cloud Control and CloudFormation both fail this update',
        'keep Template in the template'
      ),
    },
  ],
  [
    'AWS::SES::Tenant',
    {
      ReputationEntity: RESET,
      ResourceAssociations: RESET,
      SuppressionAttributes: RESET,
      Tags: RESET,
    },
  ],
  [
    'AWS::SSM::Association',
    {
      ApplyOnlyAtCronInterval: KEPT,
      AssociationDispatchAssumeRole: KEPT,
      AssociationName: RESET,
      AutomationTargetParameterName: KEPT,
      CalendarNames: RESET,
      ComplianceSeverity: KEPT,
      DocumentVersion: RESET,
      MaxConcurrency: KEPT,
      MaxErrors: KEPT,
      OutputLocation: RESET,
      ScheduleOffset: KEPT,
      SyncCompliance: RESET,
      Tags: RESET,
      Targets: KEPT,
    },
  ],
  [
    'AWS::SSM::MaintenanceWindow',
    {
      Description: RESET,
      EndDate: RESET,
      ScheduleOffset: RESET,
      ScheduleTimezone: RESET,
      StartDate: RESET,
      Tags: RESET,
    },
  ],
  [
    'AWS::SSM::MaintenanceWindowTarget',
    {
      Description: RESET,
      Name: RESET,
      OwnerInformation: RESET,
    },
  ],
  [
    'AWS::SSM::MaintenanceWindowTask',
    {
      CutoffBehavior: RESET,
      Description: RESET,
      LoggingInfo: RESET,
      Name: RESET,
      ServiceRoleArn: RESET,
      Targets: RESET,
      TaskInvocationParameters: RESET,
    },
  ],
  ['AWS::SSM::OpsItem', { Category: KEPT, Priority: KEPT, Severity: KEPT, Tags: RESET }],
  [
    'AWS::SSM::PatchBaseline',
    {
      ApprovalRules: RESET,
      ApprovedPatches: RESET,
      ApprovedPatchesComplianceLevel: RESET,
      ApprovedPatchesEnableNonSecurity: RESET,
      AvailableSecurityUpdatesComplianceStatus: RESET,
      Description: RESET,
      GlobalFilters: RESET,
      PatchGroups: RESET,
      RejectedPatches: RESET,
      RejectedPatchesAction: RESET,
      Sources: RESET,
      Tags: RESET,
    },
  ],
  [
    'AWS::SSM::ResourceDataSync',
    {
      SyncSource: refused(
        'a SyncFromSource data sync needs a sync source ("Member must not be null"); Cloud Control and CloudFormation both fail this update',
        'keep SyncSource, or recreate the sync under a new name'
      ),
    },
  ],
  [
    'AWS::ServiceCatalog::CloudFormationProvisionedProduct',
    {
      // Fail-opens before these rows: cdkd exited 0 and AWS kept the product and version.
      // cfn-verdict: cc-top-level-removal-refusals-batch-3 (CloudFormation A/B in #8040)
      ProductId: refused(
        'a provisioned product update must name its product by ProductId or ProductName; Cloud Control would report success while AWS kept the product, and CloudFormation fails this update',
        'declare ProductName in the same deploy, or keep ProductId',
        { onlyWhileUndeclared: ['ProductName'] }
      ),
      ProductName: refused(
        'a provisioned product update must name its product by ProductId or ProductName; Cloud Control would report success while AWS kept the product, and CloudFormation fails this update',
        'declare ProductId in the same deploy, or keep ProductName',
        { onlyWhileUndeclared: ['ProductId'] }
      ),
      ProvisioningArtifactId: refused(
        'a provisioned product update must name its version by ProvisioningArtifactId or ProvisioningArtifactName; Cloud Control would report success while AWS kept the version, and CloudFormation fails this update',
        'declare ProvisioningArtifactName in the same deploy, or keep ProvisioningArtifactId',
        { onlyWhileUndeclared: ['ProvisioningArtifactName'] }
      ),
      ProvisioningArtifactName: refused(
        'a provisioned product update must name its version by ProvisioningArtifactId or ProvisioningArtifactName; Cloud Control would report success while AWS kept the version, and CloudFormation fails this update',
        'declare ProvisioningArtifactId in the same deploy, or keep ProvisioningArtifactName',
        { onlyWhileUndeclared: ['ProvisioningArtifactId'] }
      ),
      ProvisioningParameters: RESET,
    },
  ],
  ['AWS::ServiceCatalog::ServiceAction', { Description: KEPT }],
  ['AWS::VpcLattice::AccessLogSubscription', { ServiceNetworkLogType: KEPT, Tags: RESET }],
  ['AWS::VpcLattice::DomainVerification', { Tags: RESET }],
  [
    'AWS::VpcLattice::ResourceConfiguration',
    {
      AllowAssociationToSharableServiceNetwork: KEPT,
      PortRanges: KEPT,
      ResourceConfigurationDefinition: KEPT,
      Tags: RESET,
    },
  ],
  [
    'AWS::VpcLattice::ResourceGateway',
    {
      Ipv4AddressesPerEni: KEPT,
      ResourceConfigDnsResolution: RESET,
      SecurityGroupIds: refused(
        'a resource gateway always needs at least one security group ("modify request must contain at least 1 security group"); Cloud Control and CloudFormation both fail this update',
        'keep SecurityGroupIds, changing its value instead'
      ),
      Tags: RESET,
    },
  ],
  ['AWS::VpcLattice::ServiceNetwork', { AuthType: KEPT, Tags: RESET }],
  ['AWS::VpcLattice::ServiceNetworkResourceAssociation', { Tags: RESET }],
  ['AWS::VpcLattice::ServiceNetworkServiceAssociation', { Tags: RESET }],
];
