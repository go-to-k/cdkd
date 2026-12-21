/**
 * #8040 batch 3; verdicts in `./cc-top-level-removals.ts`. `measuredTable`
 * rejects duplicate types, so later rows join a type here (or `IN_BATCH_3`).
 * Each row removes one non-default property through cdkd (Cloud Control) and
 * CloudFormation, read back from the service (us-east-1, 2026-12-12 UTC unless
 * dated separately). Unmeasured rows stay in the removal baseline (scripts/).
 *
 * cfn-verdict: cc-top-level-removal-refusals-batch-3 (dated in scripts/cfn-verdicts.ts, #8006)
 */
import { IN_BATCH_3 } from './cc-top-level-removals-batch-13.js';
import { KEPT_11 } from './cc-top-level-removals-batch-11.js';
import {
  MAINTENANCE_TASK_10,
  MANAGED_LOGIN_SETTINGS_10,
  RESET_10,
  neverHeld8672,
} from './cc-top-level-removals-batch-10.js';
import { KEPT_9 } from './cc-top-level-removals-batch-9.js';
import type { CcRemovalMeasurement } from './cc-top-level-removals.js';

/** The live A/Bs of go-to-k/cdkd#8040's third batch. */
const BATCH_3 = { measuredOn: '2026-12-12', evidence: '#8040' } as const;
const RESET: CcRemovalMeasurement = { ...BATCH_3, verdict: 'reset' };
const KEPT: CcRemovalMeasurement = { ...BATCH_3, verdict: 'kept-cfn-parity' };

/**
 * CloudFormation completes the removal and AWS keeps the value, while Cloud
 * Control's handler cannot apply the `remove` (go-to-k/cdkd#8169): the update
 * leaves the key out of its patch. EKS rows: lane L13 of #8040's third batch.
 */
function omitted(reason: string): CcRemovalMeasurement {
  return { ...BATCH_3, verdict: 'kept-cfn-parity', omitRemoval: reason };
}

/** The EKS nodegroup handler's reading of a removed config block (#8040 L13, CloudTrail). */
const EMPTY_NODEGROUP_UPDATE =
  'the handler sends an UpdateNodegroupConfig carrying only the nodegroup name, which EKS ' +
  'refuses ("You cannot specify an empty request")';

/**
 * A required property of the registry schema, removed: CloudFormation fails
 * the update, and Cloud Control rejects it ("Model validation failed (#:
 * required key [X] not found)"), measured per row. Only for a property the
 * top-level required pre-flight does not enforce: CloudFormation's
 * `Properties: {}` change set named no required property of these types
 * (`tests/fixtures/cfn-top-level-required-measured.json`), so the pre-flight
 * does not check them (see the batch-1 helper in `./cc-top-level-removals.ts`,
 * go-to-k/cdkd#8100). `ECS::PrimaryTaskSet` `TaskSetId` has its own row
 * below: Cloud Control ACCEPTED that removal (cdkd exited 0 and the primary
 * task set stayed unchanged) while CloudFormation failed it. Not every
 * required property fails: CloudFormation keeps SSM Association `Name`
 * (an `omitRemoval` row, go-to-k/cdkd#8169), so each is measured.
 *
 * cfn-verdict: cc-top-level-removal-refusals-batch-3 (CloudFormation A/B in #8040)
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
      // CloudFormation's request omits the key too (#8182's A/B).
      CustomHeaders: { measuredOn: '2026-12-13', evidence: '#8182', verdict: 'kept-cfn-parity' },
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
        "once the Route and Integration overrides are both cleared the handler cannot read the overrides back (NotFound); Cloud Control and CloudFormation both fail this update, and CloudFormation's rollback fails too",
        'keep a Route override, declare an Integration override in the same deploy, or remove the whole ApiGatewayManagedOverrides resource',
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
      ResponseParameters: KEPT_9,
      ResponseTemplates: KEPT_9,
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
      ...IN_BATCH_3.gateway,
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
      Tags: { ...RESET, measuredOn: '2026-12-13' }, // Batch 7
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
  [
    'AWS::BedrockAgentCore::RuntimeEndpoint',
    { ...IN_BATCH_3.runtimeEndpoint, AgentRuntimeVersion: RESET, Description: KEPT },
  ],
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
      ...IN_BATCH_3.stackSet,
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
  ['AWS::CloudWatch::Integration', { RoleArn: KEPT, Tags: RESET, IntegrationAttributes: KEPT_11 }],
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
      // The read model holds Tags, but the handler sends UpdateFleet `tags:
      // null` for `remove /Tags` and `add /Tags []` alike, so the fleet keeps
      // its tags; CloudFormation removes them. A non-empty list is applied.
      Tags: {
        measuredOn: '2026-12-12',
        evidence: '#8171',
        verdict: 'refuse-cc-cannot',
        refusedWhenEmptied: true,
        cause:
          'CloudFormation removes the tags, but the Cloud Control handler sends no tags for an ' +
          'empty or removed list, so the fleet would keep them while the record drops them',
        nextStep: 'keep at least one tag, or replace the fleet to create it without tags',
      },
    },
  ],
  ['AWS::CodePipeline::Webhook', { Tags: RESET }],
  ['AWS::Cognito::CIMDPolicy', { CacheDuration: RESET }],
  ['AWS::Cognito::IdentityPoolPrincipalTag', { UseDefaults: KEPT, PrincipalTags: RESET_10 }],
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
      Settings: MANAGED_LOGIN_SETTINGS_10,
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
  [
    'AWS::ECS::PrimaryTaskSet',
    {
      // cfn-verdict: cc-top-level-removal-refusals-batch-3 (CloudFormation A/B in #8040)
      TaskSetId: refused(
        'TaskSetId is a required property: CloudFormation fails the update, and Cloud Control accepts it while leaving the primary task set unchanged',
        'keep TaskSetId in the template'
      ),
    },
  ],
  ['AWS::ECS::TaskSet', { Scale: RESET, Tags: RESET }],
  [
    'AWS::EKS::AccessEntry',
    { AccessPolicies: RESET, KubernetesGroups: RESET, Tags: RESET, Username: RESET },
  ],
  [
    'AWS::EKS::Addon',
    { AddonVersion: KEPT, ConfigurationValues: RESET, ServiceAccountRoleArn: RESET, Tags: RESET },
  ],
  // An ARGOCD capability's removal changes create-only Configuration.ArgoCd
  // members, so both engines plan a replacement (CloudFormation's create then
  // fails, cdkd's stateful guard refuses it): outside this in-place row (#8040 batch 11).
  ['AWS::EKS::Capability', { Configuration: KEPT, Tags: RESET }],
  [
    'AWS::EKS::Cluster',
    {
      // cfn-verdict: cc-top-level-removal-refusals-batch-3 (CloudFormation A/B in #8040)
      ComputeConfig: refused(
        'the EKS handler requires every property of the previous template to stay declared ("property ComputeConfig missing"); Cloud Control and CloudFormation both fail this update',
        'declare ComputeConfig with Enabled false (and the matching StorageConfig and load balancing disabled) instead of removing it'
      ),
      DeletionProtection: KEPT,
      KubeApiServerConfig: KEPT,
      KubernetesNetworkConfig: omitted(
        'the remove patch drags the create-only IpFamily and ServiceIpv4Cidr, which Cloud Control refuses'
      ),
      Logging: refused(
        'the EKS handler requires every property of the previous template to stay declared ("property Logging missing"); Cloud Control and CloudFormation both fail this update',
        'declare Logging with every log type disabled instead of removing it'
      ),
      RemoteNetworkConfig: RESET,
      StorageConfig: refused(
        'the EKS handler requires every property of the previous template to stay declared ("property StorageConfig missing"); Cloud Control and CloudFormation both fail this update',
        'declare StorageConfig with BlockStorage.Enabled false instead of removing it'
      ),
      Tags: RESET,
      UpgradePolicy: KEPT,
      Version: KEPT,
      ZonalShiftConfig: refused(
        'the EKS handler requires every property of the previous template to stay declared ("property ZonalShiftConfig missing"); Cloud Control and CloudFormation both fail this update',
        'declare ZonalShiftConfig with Enabled false instead of removing it'
      ),
    },
  ],
  ['AWS::EKS::FargateProfile', { Tags: RESET }],
  ['AWS::EKS::IdentityProviderConfig', { Tags: RESET }],
  [
    'AWS::EKS::Nodegroup',
    {
      LaunchTemplate: refused(
        'EKS cannot remove a launch template from an existing nodegroup; Cloud Control and CloudFormation both fail this update',
        'replace the nodegroup (a new NodegroupName) without the launch template'
      ),
      NodeRepairConfig: KEPT,
      ReleaseVersion: omitted(
        'the handler sends the removal with the other updates, which EKS refuses ("Version and release version updates cannot be combined with other updates")'
      ),
      ScalingConfig: omitted(EMPTY_NODEGROUP_UPDATE),
      Taints: RESET,
      UpdateConfig: omitted(EMPTY_NODEGROUP_UPDATE),
      WarmPoolConfig: omitted(EMPTY_NODEGROUP_UPDATE),
    },
  ],
  [
    'AWS::EKS::PodIdentityAssociation',
    { DisableSessionTags: KEPT, Policy: RESET, Tags: RESET, TargetRoleArn: RESET },
  ],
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
      // Measured on a classifier declaring its block's create-only Name, where
      // cdkd REPLACES on the removal and findCcTopLevelRemovalRefusals skips
      // the row; it fires only when that Name is not declared.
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
        'the handler re-creates the entity on update and Glue requires a regex ("Member must not be null"), so the update fails after the old entity is deleted: cdkd then read the entity as no longer existing, and CloudFormation\'s rollback failed',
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
      Tags: RESET_10,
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
      // Measured under the default governance mode only (IAM_ONLY, undeclared).
      ArtifactLocation: neverHeld8672({
        property: 'GovernanceMode',
        values: [],
        orUndeclared: true,
      }),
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
  ['AWS::RAM::ResourceShare', { AllowExternalPrincipals: KEPT, Tags: RESET }],
  ['AWS::RDS::ClusterSnapshot', { Tags: RESET }],
  ['AWS::RDS::DBClusterEndpoint', { Tags: RESET }],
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
    { ...IN_BATCH_3.globalCluster, DeletionProtection: KEPT, EngineVersion: KEPT, Tags: RESET },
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
  ['AWS::SES::DedicatedIpPool', { Tags: RESET }],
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
      // Measured with the create-only Template.TemplateName declared, where
      // cdkd REPLACES and the row is skipped; it fires only without that name.
      // That in-place shape is unmeasured: its failure is inferred from the
      // handler's NPE on the measured replacement's create, on both engines.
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
      // Schema-required: CloudFormation's change set passes, execution warns
      // "required key [Name] not found" and the handler's UpdateAssociation
      // omits `name` (CloudTrail), so SSM keeps the document; a Cloud Control
      // `remove /Name` fails model validation. Re-measured in #8169.
      Name: {
        measuredOn: '2026-12-12',
        evidence: '#8169',
        verdict: 'kept-cfn-parity',
        schemaRequired: true,
        omitRemoval: 'Cloud Control model validation rejects removing a required key',
      },
      OutputLocation: RESET,
      ScheduleOffset: KEPT,
      SyncCompliance: RESET,
      Tags: RESET,
      Targets: KEPT,
      Parameters: RESET_10,
      ScheduleExpression: RESET_10,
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
      ...MAINTENANCE_TASK_10,
      TaskParameters: RESET_10,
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
