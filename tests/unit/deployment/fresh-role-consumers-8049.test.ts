import { createRequire } from 'node:module';
import { describe, it, expect, vi } from 'vite-plus/test';
import { withRetry } from '../../../src/deployment/retry.js';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FRESH_PRINCIPAL_OPAQUE_WINDOW_MS } from '../../../src/deployment/retryable-errors/fresh-principal-provenance.js';
import {
  IAM_PROPAGATION_ERROR_MESSAGE_PATTERNS,
  RETRYABLE_ERROR_MESSAGE_PATTERNS,
  isFreshRoleRefusalError,
  isIamPropagationError,
  isRetryableTransientError,
} from '../../../src/deployment/retryable-errors.js';
import { isNonProvisionable } from '../../../src/provisioning/unsupported-types.js';

/**
 * The fresh-role consumer ledger (go-to-k/cdkd#8049).
 *
 * The class: a create that validates a same-stack IAM role by acting through
 * it (assuming it, or delivering a test message as it) is refused while the
 * role propagates. CloudFormation's own latency hides the window; cdkd issues
 * the create about a second after the role's, so every such consumer needs its
 * refusal wording in the retry table or the first deploy fails.
 *
 * The population is every provisionable type with a role-valued string
 * property at any depth: one whose name says so (`ROLE_KEY`), read from the
 * registry snapshot the generators use and from `@aws-cdk/aws-service-spec`,
 * or one the spec marks as a role whatever its name (`relationshipRefs`,
 * documentation; go-to-k/cdkd#8241). Each type is either a MEASURED row
 * below -- created live against a seconds-old role, its refusal wordings (if
 * any) in the retry table -- or a line of {@link BASELINE_FILE}, which names
 * its role paths for whoever measures it. A schema refresh adding a
 * role-bearing type, or a role path to a measured type, fails here, naming
 * it. A row may also name a type outside the population (a role reached
 * indirectly), so long as the registry knows the type.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../../..');
const REGISTRY = resolve(REPO, 'tests/fixtures/cfn-registry-scalar-types.json');
const BASELINE_FILE = 'scripts/fresh-role-consumer-unmeasured-baseline.txt';
const BASELINE_CEILING = 186;

interface MeasuredConsumer {
  readonly type: string;
  /**
   * The type's role paths exactly as the population walk prints them (`''`
   * for a type outside the population), as the registry gave them when the
   * type was measured: a role property the schema adds later fails the ledger
   * instead of riding on the old row. A measurement exercises one path (the
   * common one); a row says in a comment when a listed path stayed unmeasured.
   */
  readonly paths: string;
  /**
   * Each refusal wording's anchor, verbatim from the retry table. Absent for a
   * type measured to create against a seconds-old role without a refusal.
   */
  readonly anchors?: readonly string[];
  /**
   * `iam` when the anchor is in the IAM-propagation table (the dense retry
   * grid); `generic` when it sits in the ordinary transient table.
   */
  readonly cadence?: 'iam' | 'generic';
  /**
   * A refusal no table entry matched when it was measured (issue #8059),
   * verbatim from cdkd's log with the account and the request id replaced:
   * the fresh-role refusal shapes must retry it on the dense grid.
   */
  readonly refusals?: readonly string[];
  /**
   * go-to-k/cdkd#8106: a Cloud Control handler failure whose text names
   * nothing (its `ErrorCode` and `StatusMessage`, verbatim). No wording can
   * be retried; the create is retried on PROVENANCE: it references a
   * principal this deploy wrote seconds earlier.
   */
  readonly opaque?: { readonly code: string; readonly text: string };
}

const ARN = 'arn:aws:iam::111122223333:role/Stack-Role-1A2B3C4D';

const MEASURED: readonly MeasuredConsumer[] = [
  // #8049: test notification published as RoleARN, both routes.
  {
    type: 'AWS::AutoScaling::LifecycleHook',
    paths: 'RoleARN',
    anchors: ['Unable to publish test message to notification target'],
    cadence: 'iam',
  },
  {
    type: 'AWS::AutoScaling::AutoScalingGroup',
    paths: 'LifecycleHookSpecificationList[].RoleARN ServiceLinkedRoleARN',
    anchors: ['Unable to publish test message to notification target'],
    cadence: 'iam',
  },
  {
    type: 'AWS::Lambda::Function',
    paths: 'Role',
    anchors: ['cannot be assumed', 'role defined for the function'],
    cadence: 'iam',
  },
  // #7918 for the second wording.
  // #8241 (reached through the spec): the 9 `...Processors[].Parameters[].ParameterValue` paths unmeasured.
  {
    type: 'AWS::KinesisFirehose::DeliveryStream',
    paths: 'AmazonOpenSearchServerlessDestinationConfiguration.ProcessingConfiguration.Processors[].Parameters[].ParameterValue AmazonOpenSearchServerlessDestinationConfiguration.RoleARN AmazonOpenSearchServerlessDestinationConfiguration.S3Configuration.RoleARN AmazonOpenSearchServerlessDestinationConfiguration.VpcConfiguration.RoleARN AmazonopensearchserviceDestinationConfiguration.ProcessingConfiguration.Processors[].Parameters[].ParameterValue AmazonopensearchserviceDestinationConfiguration.RoleARN AmazonopensearchserviceDestinationConfiguration.S3Configuration.RoleARN AmazonopensearchserviceDestinationConfiguration.VpcConfiguration.RoleARN DatabaseSourceConfiguration.DatabaseSourceAuthenticationConfiguration.SecretsManagerConfiguration.RoleARN ElasticsearchDestinationConfiguration.ProcessingConfiguration.Processors[].Parameters[].ParameterValue ElasticsearchDestinationConfiguration.RoleARN ElasticsearchDestinationConfiguration.S3Configuration.RoleARN ElasticsearchDestinationConfiguration.VpcConfiguration.RoleARN ExtendedS3DestinationConfiguration.DataFormatConversionConfiguration.SchemaConfiguration.RoleARN ExtendedS3DestinationConfiguration.ProcessingConfiguration.Processors[].Parameters[].ParameterValue ExtendedS3DestinationConfiguration.RoleARN ExtendedS3DestinationConfiguration.S3BackupConfiguration.RoleARN HttpEndpointDestinationConfiguration.ProcessingConfiguration.Processors[].Parameters[].ParameterValue HttpEndpointDestinationConfiguration.RoleARN HttpEndpointDestinationConfiguration.S3Configuration.RoleARN HttpEndpointDestinationConfiguration.SecretsManagerConfiguration.RoleARN IcebergDestinationConfiguration.ProcessingConfiguration.Processors[].Parameters[].ParameterValue IcebergDestinationConfiguration.RoleARN IcebergDestinationConfiguration.S3Configuration.RoleARN KinesisStreamSourceConfiguration.RoleARN MSKSourceConfiguration.AuthenticationConfiguration.RoleARN RedshiftDestinationConfiguration.ProcessingConfiguration.Processors[].Parameters[].ParameterValue RedshiftDestinationConfiguration.RoleARN RedshiftDestinationConfiguration.S3BackupConfiguration.RoleARN RedshiftDestinationConfiguration.S3Configuration.RoleARN RedshiftDestinationConfiguration.SecretsManagerConfiguration.RoleARN S3DestinationConfiguration.RoleARN SnowflakeDestinationConfiguration.ProcessingConfiguration.Processors[].Parameters[].ParameterValue SnowflakeDestinationConfiguration.RoleARN SnowflakeDestinationConfiguration.S3Configuration.RoleARN SnowflakeDestinationConfiguration.SecretsManagerConfiguration.RoleARN SnowflakeDestinationConfiguration.SnowflakeRoleConfiguration.SnowflakeRole SplunkDestinationConfiguration.ProcessingConfiguration.Processors[].Parameters[].ParameterValue SplunkDestinationConfiguration.S3Configuration.RoleARN SplunkDestinationConfiguration.SecretsManagerConfiguration.RoleARN',
    anchors: [
      'Firehose is unable to assume role',
      'Ensure that the provided IAM role associated with firehose is not deleted',
    ],
    cadence: 'iam',
  },
  // #6559
  {
    type: 'AWS::IoT::TopicRule',
    paths: 'TopicRulePayload.Actions[].CloudwatchAlarm.RoleArn TopicRulePayload.Actions[].CloudwatchLogs.RoleArn TopicRulePayload.Actions[].CloudwatchMetric.RoleArn TopicRulePayload.Actions[].DynamoDB.RoleArn TopicRulePayload.Actions[].DynamoDBv2.RoleArn TopicRulePayload.Actions[].Elasticsearch.RoleArn TopicRulePayload.Actions[].Firehose.RoleArn TopicRulePayload.Actions[].Http.Auth.Sigv4.RoleArn TopicRulePayload.Actions[].InfluxDB.RoleArn TopicRulePayload.Actions[].IotAnalytics.RoleArn TopicRulePayload.Actions[].IotEvents.RoleArn TopicRulePayload.Actions[].IotSiteWise.RoleArn TopicRulePayload.Actions[].Kinesis.RoleArn TopicRulePayload.Actions[].Location.RoleArn TopicRulePayload.Actions[].OpenSearch.RoleArn TopicRulePayload.Actions[].Republish.RoleArn TopicRulePayload.Actions[].S3.RoleArn TopicRulePayload.Actions[].Sns.RoleArn TopicRulePayload.Actions[].Sqs.RoleArn TopicRulePayload.Actions[].StepFunctions.RoleArn TopicRulePayload.Actions[].Timestream.RoleArn TopicRulePayload.ErrorAction.CloudwatchAlarm.RoleArn TopicRulePayload.ErrorAction.CloudwatchLogs.RoleArn TopicRulePayload.ErrorAction.CloudwatchMetric.RoleArn TopicRulePayload.ErrorAction.DynamoDB.RoleArn TopicRulePayload.ErrorAction.DynamoDBv2.RoleArn TopicRulePayload.ErrorAction.Elasticsearch.RoleArn TopicRulePayload.ErrorAction.Firehose.RoleArn TopicRulePayload.ErrorAction.Http.Auth.Sigv4.RoleArn TopicRulePayload.ErrorAction.InfluxDB.RoleArn TopicRulePayload.ErrorAction.IotAnalytics.RoleArn TopicRulePayload.ErrorAction.IotEvents.RoleArn TopicRulePayload.ErrorAction.IotSiteWise.RoleArn TopicRulePayload.ErrorAction.Kinesis.RoleArn TopicRulePayload.ErrorAction.Location.RoleArn TopicRulePayload.ErrorAction.OpenSearch.RoleArn TopicRulePayload.ErrorAction.Republish.RoleArn TopicRulePayload.ErrorAction.S3.RoleArn TopicRulePayload.ErrorAction.Sns.RoleArn TopicRulePayload.ErrorAction.Sqs.RoleArn TopicRulePayload.ErrorAction.StepFunctions.RoleArn TopicRulePayload.ErrorAction.Timestream.RoleArn',
    anchors: ['AWS IoT (iot.amazonaws.com) is unable to assume role'],
    cadence: 'iam',
  },
  // #6573
  {
    type: 'AWS::DataSync::LocationS3',
    paths: 'S3Config.BucketAccessRoleArn',
    anchors: [
      'DataSync service was unable to perform sts:AssumeRole',
      'DataSync location access test failed',
    ],
    cadence: 'iam',
  },
  // #6845
  {
    type: 'AWS::Budgets::BudgetsAction',
    paths: 'Definition.IamActionDefinition.Roles[] ExecutionRoleArn',
    anchors: ['Budgets permission required to assume [ExecutionRole'],
    cadence: 'iam',
  },
  // #7808
  {
    type: 'AWS::DLM::LifecyclePolicy',
    paths: 'ExecutionRoleArn',
    anchors: [
      'The selected IAM role does not have permission to perform one or more of the requested actions',
    ],
    cadence: 'iam',
  },
  {
    type: 'AWS::Glue::Crawler',
    paths: 'Role',
    anchors: [
      'is unable to assume provided role',
      'is unable to assume the role',
      'security token included in the request is invalid. (Service:',
    ],
    cadence: 'iam',
  },
  {
    type: 'AWS::CloudTrail::Trail',
    paths: 'CloudWatchLogsRoleArn',
    anchors: ['Verify in IAM that the role has adequate trust relationships'],
    cadence: 'iam',
  },
  // #794
  // #8241 (reached through the spec): `DomainIAMRoleName` unmeasured.
  {
    // `CustomIAMInstanceProfile` (RDS Custom, #8059's instance-profile
    // widening) is unmeasured: it needs a custom engine version.
    type: 'AWS::RDS::DBInstance',
    paths: 'AssociatedRoles[].RoleArn CustomIAMInstanceProfile DomainIAMRoleName MonitoringRoleArn',
    anchors: ['required permissions for: ENHANCED_MONITORING'],
    cadence: 'iam',
  },
  // #805
  {
    // #8059: the instance-profile path, measured clean.
    type: 'AWS::ECS::CapacityProvider',
    paths: 'ManagedInstancesProvider.InfrastructureRoleArn ManagedInstancesProvider.InstanceLaunchTemplate.Ec2InstanceProfileArn',
    anchors: ['Caught ServiceAccessDeniedException'],
    cadence: 'iam',
  },
  // #3174, #3227
  {
    type: 'AWS::Lambda::CapacityProvider',
    paths: 'PermissionsConfig.CapacityProviderOperatorRoleArn',
    anchors: [
      "The operator role is invalid or doesn't have sufficient permissions",
      "doesn't have permission to perform ec2:DescribeSecurityGroups",
    ],
    cadence: 'iam',
  },
  // #6775
  {
    type: 'AWS::Lambda::NetworkConnector',
    paths: 'OperatorRole',
    anchors: [
      "The operator role is invalid or doesn't have sufficient permissions",
      'due to invalid ConnectorOperatorRole permissions',
    ],
    cadence: 'iam',
  },
  {
    type: 'AWS::CodeDeploy::DeploymentGroup',
    paths: 'ServiceRoleArn',
    anchors: ['permissions required to assume the role'],
    cadence: 'iam',
  },
  // #2901, #5809 (`SmsConfiguration.SnsCallerArn`).
  {
    type: 'AWS::Cognito::UserPool',
    paths: 'SmsConfiguration.EumsSms.CallerArn SmsConfiguration.SnsCallerArn',
    anchors: ['does not have a trust relationship allowing', 'does not have permission to publish with SNS'],
    cadence: 'iam',
  },
  // #6081 for the managed-rule wording.
  {
    type: 'AWS::StepFunctions::StateMachine',
    paths: 'RoleArn',
    anchors: [
      'authorized to assume the provided role',
      'not authorized to access the Log Destination',
      'is not authorized to create managed-rule',
    ],
    cadence: 'iam',
  },
  {
    type: 'AWS::Glue::Job',
    paths: 'Role',
    anchors: ['is unable to assume provided role'],
    cadence: 'iam',
  },
  {
    type: 'AWS::CodeBuild::Project',
    paths: 'BuildBatchConfig.ServiceRole ResourceAccessRole ServiceRole Triggers.PullRequestBuildPolicy.ApproverRoles[]',
    anchors: ['Trusted Entity'],
    cadence: 'iam',
    // #8534: a `VpcConfig` project, its EC2 policy written seconds after the role.
    refusals: ['Not authorized to perform DescribeSecurityGroups'],
  },
  // The instance profile of `JobFlowRole`, propagating to EMR.
  {
    type: 'AWS::EMR::Cluster',
    paths: 'AutoScalingRole JobFlowRole PlacementGroupConfigs[].InstanceRole ServiceRole',
    anchors: ['Invalid InstanceProfile', 'Failed to authorize instance profile'],
    cadence: 'iam',
  },
  // The test delivery CloudWatch Logs sends through `RoleArn`.
  {
    type: 'AWS::Logs::SubscriptionFilter',
    paths: 'RoleArn',
    anchors: ['Could not deliver test message'],
    cadence: 'generic',
  },
  // #1160: the delivery-status feedback roles.
  {
    type: 'AWS::SNS::Topic',
    paths: 'DeliveryStatusLogging[].FailureFeedbackRoleArn DeliveryStatusLogging[].SuccessFeedbackRoleArn',
    anchors: ['is not a valid role to allow SNS'],
    cadence: 'iam',
  },
  // #5661
  {
    type: 'AWS::ECS::Gateway',
    paths: 'InfrastructureRoleArn',
    anchors: [
      'Could not assume the infrastructure role',
      'AWS was not able to validate the provided access credentials (Service: Ecs,',
    ],
    cadence: 'iam',
  },

  // The #8059 audit (us-east-1, 2026-12-11/12): each type created by cdkd in
  // the same deploy as a brand-new role (or instance profile) it references.
  // A row with `refusals` failed its first deploy on that refusal (2 of 2
  // fresh deploys or more) and succeeded against a role about a minute old; a
  // row with `anchors` was retried by the table and deployed; a bare row
  // deployed first time with no role refusal in its `--verbose` log.
  { type: 'AWS::AIOps::InvestigationGroup', paths: 'CrossAccountConfigurations[].SourceRoleArn RoleArn', anchors: ["does not exist"], cadence: 'generic' },
  // #8241 (reached through the spec): the three `{}`-item `CrossAccountRole` paths unmeasured.
  { type: 'AWS::ARCRegionSwitch::Plan', paths: 'AssociatedAlarms{}.CrossAccountRole ExecutionRole Workflows[].Steps[].ExecutionBlockConfiguration.ArcRoutingControlConfig.CrossAccountRole Workflows[].Steps[].ExecutionBlockConfiguration.AuroraProvisionedScalingConfig.CrossAccountRole Workflows[].Steps[].ExecutionBlockConfiguration.AuroraServerlessScalingConfig.CrossAccountRole Workflows[].Steps[].ExecutionBlockConfiguration.CustomActionLambdaConfig.Lambdas[].CrossAccountRole Workflows[].Steps[].ExecutionBlockConfiguration.DocumentDbConfig.CrossAccountRole Workflows[].Steps[].ExecutionBlockConfiguration.Ec2AsgCapacityIncreaseConfig.Asgs[].CrossAccountRole Workflows[].Steps[].ExecutionBlockConfiguration.EcsCapacityIncreaseConfig.Services[].CrossAccountRole Workflows[].Steps[].ExecutionBlockConfiguration.EksResourceScalingConfig.EksClusters[].CrossAccountRole Workflows[].Steps[].ExecutionBlockConfiguration.ExecutionApprovalConfig.ApprovalRole Workflows[].Steps[].ExecutionBlockConfiguration.GlobalAuroraConfig.CrossAccountRole Workflows[].Steps[].ExecutionBlockConfiguration.LambdaEventSourceMappingConfig.RegionEventSourceMappings{}.CrossAccountRole Workflows[].Steps[].ExecutionBlockConfiguration.NeptuneGlobalDatabaseConfig.CrossAccountRole Workflows[].Steps[].ExecutionBlockConfiguration.RdsCreateCrossRegionReadReplicaConfig.CrossAccountRole Workflows[].Steps[].ExecutionBlockConfiguration.RdsPromoteReadReplicaConfig.CrossAccountRole Workflows[].Steps[].ExecutionBlockConfiguration.RdsSwitchoverReadReplicaConfig.CrossAccountRole Workflows[].Steps[].ExecutionBlockConfiguration.RegionSwitchPlanConfig.CrossAccountRole Workflows[].Steps[].ExecutionBlockConfiguration.Route53HealthCheckConfig.CrossAccountRole Workflows[].Steps[].ExecutionBlockConfiguration.SsmSendCommandConfig.RegionDocuments{}.CrossAccountRole' },
  { type: 'AWS::Amplify::App', paths: 'ComputeRoleArn IAMServiceRole', anchors: ["cannot be assumed"], cadence: 'iam' },
  { type: 'AWS::Amplify::Branch', paths: 'ComputeRoleArn', anchors: ["cannot be assumed"], cadence: 'iam' },
  { type: 'AWS::AmplifyGen3::App', paths: 'PreviewEnvironment.EnvironmentRoleArn ProductionEnvironment.EnvironmentRoleArn' },
  { type: 'AWS::ApiGateway::Authorizer', paths: 'AuthorizerCredentials' },
  { type: 'AWS::ApiGateway::Method', paths: 'Integration.Credentials' },
  { type: 'AWS::ApiGatewayV2::Api', paths: 'CredentialsArn' },
  { type: 'AWS::ApiGatewayV2::Authorizer', paths: 'AuthorizerCredentialsArn' },
  { type: 'AWS::ApiGatewayV2::Integration', paths: 'CredentialsArn' },
  { type: 'AWS::AppConfig::ConfigurationProfile', paths: 'RetrievalRoleArn', refusals: [`Error trying to assume role ${ARN} (Service: AppConfig, Status Code: 400)`] },
  { type: 'AWS::AppConfig::Environment', paths: 'Monitors[].AlarmRoleArn' },
  { type: 'AWS::AppFlow::Flow', paths: 'MetadataCatalogConfig.GlueDataCatalog.RoleArn' },
  { type: 'AWS::AppSync::Api', paths: 'EventConfig.LogConfig.CloudWatchLogsRoleArn' },
  { type: 'AWS::AppSync::DataSource', paths: 'ServiceRoleArn' },
  { type: 'AWS::AppSync::GraphQLApi', paths: 'LogConfig.CloudWatchLogsRoleArn MergedApiExecutionRoleArn' },
  { type: 'AWS::ApplicationAutoScaling::ScalableTarget', paths: 'RoleARN' },
  { type: 'AWS::Assurance::Environment', paths: 'IdentityStore.IdentityCenterRole OperatorRole ServiceRole' },
  { type: 'AWS::Athena::WorkGroup', paths: 'WorkGroupConfiguration.ExecutionRole WorkGroupConfigurationUpdates.ExecutionRole' },
  { type: 'AWS::AutoScaling::LaunchConfiguration', paths: 'IamInstanceProfile', anchors: ["Invalid IamInstanceProfile"], cadence: 'iam' },
  { type: 'AWS::BCM::ScheduledReport', paths: 'ScheduledReportExecutionRoleArn', anchors: ["execution role"], cadence: 'iam' },
  { type: 'AWS::Backup::BackupPlan', paths: 'BackupPlan.ScanSettings[].ScannerRoleArn' },
  { type: 'AWS::Backup::BackupSelection', paths: 'BackupSelection.IamRoleArn', anchors: ["cannot be assumed"], cadence: 'iam' },
  { type: 'AWS::Backup::RestoreTestingSelection', paths: 'IamRoleArn' },
  { type: 'AWS::Batch::ComputeEnvironment', paths: 'ComputeResources.InstanceRole ComputeResources.ManagedInstancesProvider.InfrastructureRoleArn ComputeResources.ManagedInstancesProvider.InstanceLaunchTemplate.Ec2InstanceProfileArn ComputeResources.SpotIamFleetRole ServiceRole' },
  { type: 'AWS::Batch::JobDefinition', paths: 'ContainerProperties.ExecutionRoleArn ContainerProperties.JobRoleArn EcsProperties.TaskProperties[].ExecutionRoleArn EcsProperties.TaskProperties[].TaskRoleArn NodeProperties.NodeRangeProperties[].Container.ExecutionRoleArn NodeProperties.NodeRangeProperties[].Container.JobRoleArn NodeProperties.NodeRangeProperties[].EcsProperties.TaskProperties[].ExecutionRoleArn NodeProperties.NodeRangeProperties[].EcsProperties.TaskProperties[].TaskRoleArn' },
  { type: 'AWS::Bedrock::Flow', paths: 'ExecutionRoleArn' },
  { type: 'AWS::Bedrock::FlowVersion', paths: 'ExecutionRoleArn' },
  { type: 'AWS::Bedrock::KnowledgeBase', paths: 'RoleArn', refusals: [`Bedrock Knowledge Base was unable to assume the given role. Provide the proper permissions and retry the request. (Service: BedrockAgent, Status Code: 400)`] },
  { type: 'AWS::BedrockAgentCore::BrowserCustom', paths: 'ExecutionRoleArn', anchors: ["trust policy"], cadence: 'iam' },
  { type: 'AWS::BedrockAgentCore::CapacityProvider', paths: 'ComputeConfiguration.Ec2Configuration.LaunchTemplateSource.LaunchParameters.InstanceProfileArn PermissionsConfiguration.CapacityProviderOperatorRoleArn', anchors: ["trust policy", "Role validation failed"], cadence: 'iam' },
  { type: 'AWS::BedrockAgentCore::CodeInterpreterCustom', paths: 'ExecutionRoleArn', anchors: ["trust policy"], cadence: 'iam' },
  { type: 'AWS::BedrockAgentCore::Gateway', paths: 'RoleArn' },
  { type: 'AWS::BedrockAgentCore::Harness', paths: 'ExecutionRoleArn', anchors: ["trust policy", "Role validation failed"], cadence: 'iam' },
  { type: 'AWS::BedrockAgentCore::Memory', paths: 'MemoryExecutionRoleArn', anchors: ["trust policy"], cadence: 'iam' },
  { type: 'AWS::BedrockAgentCore::OnlineEvaluationConfig', paths: 'EvaluationExecutionRoleArn', anchors: ["cannot be assumed", "execution role", "trust policy"], cadence: 'iam' },
  { type: 'AWS::BedrockAgentCore::PaymentManager', paths: 'RoleArn' },
  { type: 'AWS::BedrockAgentCore::Runtime', paths: 'RoleArn', anchors: ["trust policy", "Role validation failed"], cadence: 'iam' },
  { type: 'AWS::Chime::MediaInsightsPipelineConfiguration', paths: 'Elements[].AmazonTranscribeCallAnalyticsProcessorConfiguration.PostCallAnalyticsSettings.DataAccessRoleArn ResourceAccessRoleArn', refusals: [`Service does not have permission to invoke role: ${ARN} (Service: ChimeSDKMediaPipelines, Status Code: 403)`] },
  { type: 'AWS::CleanRoomsML::ConfiguredModelAlgorithm', paths: 'RoleArn', anchors: ["trust policy"], cadence: 'iam' },
  { type: 'AWS::CleanRoomsML::TrainingDataset', paths: 'RoleArn', refusals: [`Service was not able to assume role ${ARN} (Service: CleanRoomsMl, Status Code: 403)`] },
  { type: 'AWS::CloudExtensions::Profile', paths: 'ExtensionDefaults.ExecutionRole' },
  { type: 'AWS::CloudFormation::ChangeSet', paths: 'RoleARN', anchors: ["cannot be assumed"], cadence: 'iam' },
  // #8241 (reached through the spec): `StackFilters.StackRoles.Exclude[]`, `StackFilters.StackRoles.Include[]` unmeasured.
  { type: 'AWS::CloudFormation::GuardHook', paths: 'ExecutionRole StackFilters.StackRoles.Exclude[] StackFilters.StackRoles.Include[]' },
  // #8241 (reached through the spec): `StackFilters.StackRoles.Exclude[]`, `StackFilters.StackRoles.Include[]` unmeasured.
  { type: 'AWS::CloudFormation::LambdaHook', paths: 'ExecutionRole LoggingConfig.LogRoleArn StackFilters.StackRoles.Exclude[] StackFilters.StackRoles.Include[]' },
  // #8241 (reached through the spec): `ExecutionRoleName` unmeasured.
  { type: 'AWS::CloudFormation::StackSet', paths: 'AdministrationRoleARN ExecutionRoleName' },
  { type: 'AWS::CloudFront::RealtimeLogConfig', paths: 'EndPoints[].KinesisStreamConfig.RoleArn' },
  { type: 'AWS::CloudWatch::Integration', paths: 'RoleArn', anchors: ["trust policy"], cadence: 'iam' },
  { type: 'AWS::CloudWatch::LogAlarm', paths: 'ActionLogLineRoleArn ScheduledQueryConfiguration.ScheduledQueryRoleARN' },
  { type: 'AWS::CloudWatch::MetricStream', paths: 'RoleArn' },
  { type: 'AWS::CodeBuild::Fleet', paths: 'FleetServiceRole' },
  { type: 'AWS::CodePipeline::Pipeline', paths: 'RoleArn Stages[].Actions[].RoleArn Stages[].BeforeEntry.Conditions[].Rules[].RoleArn Stages[].OnFailure.Conditions[].Rules[].RoleArn Stages[].OnSuccess.Conditions[].Rules[].RoleArn', anchors: ["not authorized to perform"], cadence: 'iam' },
  // #8241 (reached through the spec): `RoleMappings{}.RulesConfiguration.Rules[].RoleARN` unmeasured.
  { type: 'AWS::Cognito::IdentityPoolRoleAttachment', paths: 'RoleMappings{}.RulesConfiguration.Rules[].RoleARN Roles{}' },
  { type: 'AWS::Cognito::UserPoolClient', paths: 'AnalyticsConfiguration.RoleArn' },
  { type: 'AWS::Cognito::UserPoolGroup', paths: 'RoleArn' },
  { type: 'AWS::Comprehend::DocumentClassifier', paths: 'DataAccessRoleArn', refusals: [`reached an IN_ERROR state while attempting to create: NO_READ_ACCESS_TO_INPUT: The provided data access role does not have proper access to the input data.`] },
  { type: 'AWS::Comprehend::EntityRecognizer', paths: 'DataAccessRoleArn', refusals: [`Entity recognizer training failed with status IN_ERROR: NO_READ_ACCESS_TO_INPUT: The provided data access role does not have proper access to the input data.`] },
  { type: 'AWS::Comprehend::Flywheel', paths: 'DataAccessRoleArn' },
  { type: 'AWS::DAX::Cluster', paths: 'IAMRoleARN', refusals: [`No permission to assume role: ${ARN} (Service: Dax, Status Code: 400)`] },
  { type: 'AWS::DMS::DataProvider', paths: 'Settings.MicrosoftSqlServerSettings.S3AccessRoleArn Settings.OracleSettings.S3AccessRoleArn Settings.OracleSettings.SecretsManagerOracleAsmAccessRoleArn Settings.OracleSettings.SecretsManagerSecurityDbEncryptionAccessRoleArn' },
  { type: 'AWS::DMS::Endpoint', paths: 'DocDbSettings.SecretsManagerAccessRoleArn DynamoDbSettings.ServiceAccessRoleArn ElasticsearchSettings.ServiceAccessRoleArn GcpMySQLSettings.SecretsManagerAccessRoleArn IbmDb2Settings.SecretsManagerAccessRoleArn KinesisSettings.ServiceAccessRoleArn MicrosoftSqlServerSettings.SecretsManagerAccessRoleArn MongoDbSettings.SecretsManagerAccessRoleArn MySqlSettings.SecretsManagerAccessRoleArn NeptuneSettings.ServiceAccessRoleArn OracleSettings.SecretsManagerAccessRoleArn OracleSettings.SecretsManagerOracleAsmAccessRoleArn PostgreSqlSettings.SecretsManagerAccessRoleArn RedshiftSettings.SecretsManagerAccessRoleArn RedshiftSettings.ServiceAccessRoleArn S3Settings.ServiceAccessRoleArn SybaseSettings.SecretsManagerAccessRoleArn', refusals: [`The IAM Role ${ARN} is not configured properly.AccessDenied`] },
  { type: 'AWS::DSQL::Stream', paths: 'TargetDefinition.Kinesis.RoleArn', anchors: ["trust policy"], cadence: 'iam' },
  { type: 'AWS::DataBrew::Job', paths: 'RoleArn' },
  { type: 'AWS::DataBrew::Project', paths: 'RoleArn' },
  { type: 'AWS::DataSync::Task', paths: 'ManifestConfig.Source.S3.BucketAccessRoleArn TaskReportConfig.Destination.S3.BucketAccessRoleArn', anchors: ["DataSync service was unable to perform sts:AssumeRole"], cadence: 'iam' },
  { type: 'AWS::DataZone::Domain', paths: 'DomainExecutionRole ServiceRole', refusals: [`Unable to assume role '${ARN}' (Service: DataZone, Status Code: 403)`] },
  { type: 'AWS::DataZone::Project', paths: 'ProjectExecutionRole' },
  { type: 'AWS::Deadline::Fleet', paths: 'RoleArn', anchors: ["trust policy"], cadence: 'iam' },
  { type: 'AWS::Deadline::Queue', paths: 'RoleArn', anchors: ["trust policy"], cadence: 'iam' },
  { type: 'AWS::DevOpsAgent::AgentSpace', paths: 'OperatorApp.Iam.OperatorAppRoleArn OperatorApp.Idc.OperatorAppRoleArn OperatorApp.Idp.OperatorAppRoleArn' },
  { type: 'AWS::EC2::EC2Fleet', paths: 'LaunchTemplateConfigs[].Overrides[].IamInstanceProfile.Arn LaunchTemplateConfigs[].Overrides[].IamInstanceProfile.Name' },
  { type: 'AWS::EC2::Instance', paths: 'IamInstanceProfile', anchors: ["Invalid IAM Instance Profile"], cadence: 'iam' },
  { type: 'AWS::EC2::LaunchTemplate', paths: 'LaunchTemplateData.IamInstanceProfile.Arn LaunchTemplateData.IamInstanceProfile.Name' },
  { type: 'AWS::EC2::SpotFleet', paths: 'SpotFleetRequestConfigData.IamFleetRole SpotFleetRequestConfigData.LaunchSpecifications[].IamInstanceProfile.Arn', refusals: [`Parameter: SpotFleetRequestConfig.IamFleetRole is invalid.`] },
  { type: 'AWS::ECR::RepositoryCreationTemplate', paths: 'CustomRoleArn' },
  { type: 'AWS::ECS::DaemonTaskDefinition', paths: 'ExecutionRoleArn TaskRoleArn' },
  { type: 'AWS::ECS::ExpressGatewayService', paths: 'ActiveConfigurations[].ExecutionRoleArn ActiveConfigurations[].TaskRoleArn ExecutionRoleArn InfrastructureRoleArn TaskRoleArn', refusals: [`Access denied: Cannot assume role: ${ARN} (Service: Ecs, Status Code: 400)`] },
  { type: 'AWS::ECS::Service', paths: 'DeploymentConfiguration.LifecycleHooks[].RoleArn LoadBalancers[].AdvancedConfiguration.RoleArn Role ServiceConnectConfiguration.Services[].Tls.RoleArn VolumeConfigurations[].ManagedEBSVolume.RoleArn VpcLatticeConfigurations[].RoleArn', refusals: [`ECS was unable to assume the configured ECS Infrastructure Role '${ARN}'. Please verify that the role being passed has the proper trust relationship with Amazon ECS.`] },
  { type: 'AWS::ECS::TaskDefinition', paths: 'ExecutionRoleArn TaskRoleArn' },
  { type: 'AWS::EFS::FileSystem', paths: 'ReplicationConfiguration.Destinations[].RoleArn' },
  { type: 'AWS::EKS::Addon', paths: 'PodIdentityAssociations[].RoleArn ServiceAccountRoleArn' },
  { type: 'AWS::EKS::Cluster', paths: 'ComputeConfig.NodeRoleArn RoleArn' },
  { type: 'AWS::EKS::FargateProfile', paths: 'PodExecutionRoleArn', refusals: [`Misconfigured PodExecutionRole Trust Policy; Please add the eks-fargate-pods.amazonaws.com Service Principal`] },
  { type: 'AWS::EKS::Nodegroup', paths: 'NodeRole' },
  { type: 'AWS::EKS::PodIdentityAssociation', paths: 'RoleArn TargetRoleArn' },
  { type: 'AWS::EMR::Studio', paths: 'ServiceRole UserRole', refusals: [`This entity does not have permissions to assume role '${ARN}' (Service: AWSEditors, Status Code: 400)`] },
  { type: 'AWS::EMRContainers::JobTemplate', paths: 'JobTemplateData.ExecutionRoleArn' },
  { type: 'AWS::ElasticBeanstalk::Application', paths: 'ResourceLifecycleConfig.ServiceRole' },
  { type: 'AWS::ElasticBeanstalk::Environment', paths: 'OperationsRole', refusals: [`Operations role ARN '${ARN}' isn't valid. Specify an existing IAM role.`] },
  { type: 'AWS::ElasticLoadBalancingProxy::Proxy', paths: 'RoleArn', anchors: ["not authorized to perform"], cadence: 'iam' },
  { type: 'AWS::Elasticsearch::Domain', paths: 'CognitoOptions.RoleArn' },
  { type: 'AWS::ElementalInference::Feed', paths: 'AccessRoleArn' },
  { type: 'AWS::EntityResolution::IdMappingWorkflow', paths: 'RoleArn' },
  { type: 'AWS::EntityResolution::IdNamespace', paths: 'RoleArn' },
  { type: 'AWS::EntityResolution::MatchingWorkflow', paths: 'RoleArn', refusals: [`Exception in assuming the passed role: ${ARN} (Service: EntityResolution, Status Code: 403)`] },
  { type: 'AWS::Events::Endpoint', paths: 'RoleArn' },
  { type: 'AWS::Events::Rule', paths: 'RoleArn Targets[].RoleArn', anchors: ["cannot be assumed"], cadence: 'iam' },
  { type: 'AWS::EventsV2::EventSource', paths: 'Configuration.WebhookEventsConfiguration.RoleArn' },
  { type: 'AWS::EventsV2::Subscriber', paths: 'InvokeConfiguration.RoleArn' },
  { type: 'AWS::FIS::ExperimentTemplate', paths: 'RoleArn' },
  { type: 'AWS::FIS::TargetAccountConfiguration', paths: 'RoleArn' },
  { type: 'AWS::GameLift::Build', paths: 'StorageLocation.RoleArn', refusals: [`GameLift cannot assume the role, access denied (Service: GameLift, Status Code: 400)`] },
  { type: 'AWS::GameLift::Fleet', paths: 'InstanceRoleARN', anchors: ["not authorized to perform"], cadence: 'iam' },
  { type: 'AWS::GameLift::GameServerGroup', paths: 'RoleArn' },
  { type: 'AWS::GameLift::Script', paths: 'StorageLocation.RoleArn', refusals: [`GameLift cannot assume the role, access denied (Service: GameLift, Status Code: 400)`] },
  { type: 'AWS::Glue::IntegrationResourceProperty', paths: 'SourceProcessingProperties.RoleArn TargetProcessingProperties.RoleArn' },
  { type: 'AWS::Glue::MLTransform', paths: 'Role', refusals: [`Unable to assume role for arn: ${ARN} (Service: Glue, Status Code: 400)`] },
  { type: 'AWS::Glue::Session', paths: 'Role', refusals: [`Role ${ARN} should be given assume role permissions for Glue Service. (Service: AWSGlueJobExecutor, Status Code: 400)`] },
  { type: 'AWS::Glue::TableOptimizer', paths: 'TableOptimizerConfiguration.RoleArn', refusals: [`The provided IAM role: ${ARN} does not have the correct trust policies and is unable to be assumed by our service (Service: glue, Status Code: 403)`] },
  // #8241 (reached through the spec): `OrganizationRoleName` unmeasured.
  { type: 'AWS::Grafana::Workspace', paths: 'OrganizationRoleName RoleArn SamlConfiguration.AssertionAttributes.Role' },
  // #8803: the TelemetrySinkConfig path, measured after the S3RecordingConfig one.
  { type: 'AWS::GroundStation::Config', paths: 'ConfigData.S3RecordingConfig.RoleArn ConfigData.TelemetrySinkConfig.TelemetrySinkData.KinesisDataStreamData.KinesisRoleArn', refusals: [`Unable to create new S3 endpoint config - unable to get location of bucket. Ensure that Ground Station has s3:GetBucketLocation permissions on the bucket. (Service: GroundStation, Status Code: 431)`, `Unable to validate provided Kinesis Data Stream. (Service: GroundStation, Status Code: 431)`] },
  { type: 'AWS::GroundStation::DataflowEndpointGroup', paths: 'EndpointDetails[].SecurityDetails.RoleArn' },
  { type: 'AWS::GroundStation::MissionProfile', paths: 'StreamsKmsRole', refusals: [`Unable to access provided IAM Role. Ensure that Ground Station has sts:AssumeRole permissions in the Trust Policy for the given role. (Service: GroundStation, Status Code: 431)`] },
  { type: 'AWS::IAM::InstanceProfile', paths: 'Roles[]' },
  { type: 'AWS::IAM::ManagedPolicy', paths: 'Roles[]' },
  { type: 'AWS::IAM::Policy', paths: 'Roles[]' },
  { type: 'AWS::ImageBuilder::ImagePipeline', paths: 'ExecutionRole' },
  { type: 'AWS::ImageBuilder::InfrastructureConfiguration', paths: 'InstanceProfileName', anchors: ["does not exist"], cadence: 'generic' },
  { type: 'AWS::IoT::CACertificate', paths: 'RegistrationConfig.RoleArn', anchors: ["cannot be assumed"], cadence: 'iam' },
  { type: 'AWS::IoT::Job', paths: 'PresignedUrlConfig.RoleArn' },
  { type: 'AWS::IoT::JobTemplate', paths: 'PresignedUrlConfig.RoleArn', refusals: [`Permission denied when attempting to assume role ${ARN}. (Service: Iot, Status Code: 400)`] },
  // #8241 (reached through the spec): `ActionParams.EnableIoTLoggingParams.RoleArnForLogging` unmeasured.
  { type: 'AWS::IoT::MitigationAction', paths: 'ActionParams.EnableIoTLoggingParams.RoleArnForLogging RoleArn' },
  { type: 'AWS::IoT::ProvisioningTemplate', paths: 'ProvisioningRoleArn', anchors: ["cannot be assumed"], cadence: 'iam' },
  // #8241: `RoleAliasArn` is the alias's own ARN, no longer walked.
  { type: 'AWS::IoT::RoleAlias', paths: 'RoleArn' },
  { type: 'AWS::IoT::Stream', paths: 'RoleArn', refusals: [`Permission denied when attempting to assume role ${ARN}. (Service: Iot, Status Code: 400)`] },
  { type: 'AWS::IoT::TopicRuleDestination', paths: 'VpcProperties.RoleArn', anchors: ["AWS IoT (iot.amazonaws.com) is unable to assume role"], cadence: 'iam' },
  { type: 'AWS::IoTCoreDeviceAdvisor::SuiteDefinition', paths: 'SuiteDefinitionConfiguration.DevicePermissionRoleArn' },
  { type: 'AWS::IoTTwinMaker::SyncJob', paths: 'SyncRole' },
  { type: 'AWS::IoTTwinMaker::Workspace', paths: 'Role', refusals: [`Could not assume the role provided, verify permissions (Service: IoTTwinMaker, Status Code: 400)`] },
  { type: 'AWS::IoTWireless::Destination', paths: 'RoleArn' },
  { type: 'AWS::IoTWireless::FuotaTask', paths: 'FirmwareUpdateRole' },
  { type: 'AWS::IoTWireless::TaskDefinition', paths: 'Update.UpdateDataRole' },
  { type: 'AWS::IoTWireless::WirelessDeviceImportTask', paths: 'Sidewalk.Role' },
  { type: 'AWS::Kinesis::Channel', paths: 'ServiceExecutionRoleARN', anchors: ["execution role"], cadence: 'iam' },
  { type: 'AWS::KinesisAnalyticsV2::Application', paths: 'ServiceExecutionRole', refusals: [`Kinesis Analytics service doesn't have sufficient privileges to assume the role: ${ARN}. Please check the role provided.`] },
  { type: 'AWS::LakeFormation::Resource', paths: 'RoleArn' },
  { type: 'AWS::Lambda::WebFunctionRevision', paths: 'ServiceConfig.ExecutionRoleArn', anchors: ["cannot be assumed", "execution role", "trust policy"], cadence: 'iam' },
  { type: 'AWS::Lex::Bot', paths: 'RoleArn' },
  { type: 'AWS::Logs::Destination', paths: 'RoleArn', anchors: ["Could not deliver test message"], cadence: 'generic' },
  // #8241 (reached through the spec): `ResourceConfig.OpenSearchResourceConfig.DashboardViewerPrincipals[]` unmeasured.
  { type: 'AWS::Logs::Integration', paths: 'ResourceConfig.OpenSearchResourceConfig.DashboardViewerPrincipals[] ResourceConfig.OpenSearchResourceConfig.DataSourceRoleArn' },
  { type: 'AWS::Logs::ScheduledQuery', paths: 'DestinationConfiguration.S3Configuration.RoleArn ExecutionRoleArn' },
  { type: 'AWS::MWAAServerless::Workflow', paths: 'RoleArn' },
  { type: 'AWS::MediaConnect::Flow', paths: 'Source.Decryption.RoleArn Source.RouterIntegrationTransitDecryption.EncryptionKeyConfiguration.SecretsManager.RoleArn VpcInterfaces[].RoleArn', refusals: [`Bad request: Unable to assume role: ${ARN} Add mediaconnect.amazonaws.com as a trusted entity and try again.`] },
  { type: 'AWS::MediaConnect::FlowEntitlement', paths: 'Encryption.RoleArn' },
  { type: 'AWS::MediaConnect::FlowOutput', paths: 'Encryption.RoleArn RouterIntegrationTransitEncryption.EncryptionKeyConfiguration.SecretsManager.RoleArn' },
  { type: 'AWS::MediaConnect::FlowSource', paths: 'Decryption.RoleArn' },
  { type: 'AWS::MediaConnect::RouterInput', paths: 'Configuration.Failover.ProtocolConfigurations[].SrtCaller.DecryptionConfiguration.EncryptionKey.RoleArn Configuration.Failover.ProtocolConfigurations[].SrtListener.DecryptionConfiguration.EncryptionKey.RoleArn Configuration.MediaConnectFlow.SourceTransitDecryption.EncryptionKeyConfiguration.SecretsManager.RoleArn Configuration.MediaLiveChannel.SourceTransitDecryption.EncryptionKeyConfiguration.SecretsManager.RoleArn Configuration.Merge.ProtocolConfigurations[].SrtCaller.DecryptionConfiguration.EncryptionKey.RoleArn Configuration.Merge.ProtocolConfigurations[].SrtListener.DecryptionConfiguration.EncryptionKey.RoleArn Configuration.Standard.ProtocolConfiguration.SrtCaller.DecryptionConfiguration.EncryptionKey.RoleArn Configuration.Standard.ProtocolConfiguration.SrtListener.DecryptionConfiguration.EncryptionKey.RoleArn TransitEncryption.EncryptionKeyConfiguration.SecretsManager.RoleArn' },
  { type: 'AWS::MediaConnect::RouterOutput', paths: 'Configuration.MediaConnectFlow.DestinationTransitEncryption.EncryptionKeyConfiguration.SecretsManager.RoleArn Configuration.MediaLiveInput.DestinationTransitEncryption.EncryptionKeyConfiguration.SecretsManager.RoleArn Configuration.Standard.ProtocolConfiguration.SrtCaller.EncryptionConfiguration.EncryptionKey.RoleArn Configuration.Standard.ProtocolConfiguration.SrtListener.EncryptionConfiguration.EncryptionKey.RoleArn' },
  { type: 'AWS::MediaLive::Cluster', paths: 'InstanceRoleArn' },
  { type: 'AWS::MediaLive::Input', paths: 'RoleArn' },
  { type: 'AWS::MediaPackage::OriginEndpoint', paths: 'Authorization.SecretsRoleArn CmafPackage.Encryption.SpekeKeyProvider.RoleArn DashPackage.Encryption.SpekeKeyProvider.RoleArn HlsPackage.Encryption.SpekeKeyProvider.RoleArn MssPackage.Encryption.SpekeKeyProvider.RoleArn', refusals: [`authorization.secretsRoleArn The secret could not be accessed using the given role (Service: MediaPackage, Status Code: 422)`] },
  // #8106 (us-east-1, 2026-12-12, fixed build): each failed its fresh create once, opaque, and deployed after one 5 s provenance retry.
  { type: 'AWS::MediaPackage::PackagingConfiguration', paths: 'CmafPackage.Encryption.SpekeKeyProvider.RoleArn DashPackage.Encryption.SpekeKeyProvider.RoleArn HlsPackage.Encryption.SpekeKeyProvider.RoleArn MssPackage.Encryption.SpekeKeyProvider.RoleArn', opaque: { code: 'GeneralServiceException', text: `Error occurred during operation 'AWS::MediaPackage::PackagingConfiguration'.` } },
  { type: 'AWS::MediaPackage::PackagingGroup', paths: 'Authorization.SecretsRoleArn', opaque: { code: 'GeneralServiceException', text: `Error occurred during operation 'AWS::MediaPackage::PackagingGroup'.` } },
  { type: 'AWS::MediaPackageV2::OriginEndpoint', paths: 'Segment.Encryption.SpekeKeyProvider.RoleArn' },
  { type: 'AWS::MediaPackageV2::OriginEndpointPolicy', paths: 'CdnAuthConfiguration.SecretsRoleArn' },
  { type: 'AWS::Neptune::DBCluster', paths: 'AssociatedRoles[].RoleArn' },
  { type: 'AWS::NeptuneGraph::Graph', paths: 'ImportTask.RoleArn', refusals: [`The S3 arn s3://bucket/graph/ is inaccessible or your role does not have access to it. (Service: NeptuneGraph, Status Code: 400)`] },
  { type: 'AWS::OSIS::Pipeline', paths: 'PipelineRoleArn' },
  { type: 'AWS::ObservabilityAdmin::S3TableIntegration', paths: 'RoleArn' },
  { type: 'AWS::OpenSearch::DataSource', paths: 'DataSourceType.S3GlueDataCatalog.RoleArn' },
  // #8241 (reached through the spec): `AdvancedSecurityOptions.MasterUserOptions.MasterUserARN` unmeasured.
  { type: 'AWS::OpenSearchService::Domain', paths: 'AdvancedSecurityOptions.MasterUserOptions.MasterUserARN AdvancedSecurityOptions.SAMLOptions.MasterBackendRole CognitoOptions.RoleArn', refusals: [`Invalid request provided: Amazon OpenSearch Service must be allowed to use the passed role (Service: OpenSearch, Status Code: 400)`] },
  { type: 'AWS::Personalize::Dataset', paths: 'DatasetImportJob.RoleArn', refusals: [`Insufficient privileges for accessing data in S3. Please look at https://docs.aws.amazon.com/personalize/latest/dg/granting-personalize-s3-access.html and ensure your role is configured correctly. (Service: Personalize, Status Code: 400)`] },
  { type: 'AWS::Personalize::DatasetGroup', paths: 'RoleArn' },
  { type: 'AWS::Personalize::MetricAttribution', paths: 'MetricsOutputConfig.RoleArn', refusals: [`Insufficient privileges for put metric to cloudwatch. Please ensure that the supplied role is configured correctly. (Service: Personalize, Status Code: 400)`] },
  { type: 'AWS::Pipes::Pipe', paths: 'RoleArn TargetParameters.EcsTaskParameters.Overrides.ExecutionRoleArn TargetParameters.EcsTaskParameters.Overrides.TaskRoleArn' },
  { type: 'AWS::QBusiness::Application', paths: 'RoleArn' },
  { type: 'AWS::QBusiness::DataSource', paths: 'DocumentEnrichmentConfiguration.PostExtractionHookConfiguration.RoleArn DocumentEnrichmentConfiguration.PreExtractionHookConfiguration.RoleArn RoleArn' },
  { type: 'AWS::QBusiness::Plugin', paths: 'AuthConfiguration.BasicAuthConfiguration.RoleArn AuthConfiguration.OAuth2ClientCredentialConfiguration.RoleArn' },
  { type: 'AWS::QBusiness::Retriever', paths: 'RoleArn' },
  { type: 'AWS::QBusiness::WebExperience', paths: 'IdentityProviderConfiguration.OpenIDConnectConfiguration.SecretsRole RoleArn' },
  // #8732: `DomainIAMRoleName` on a Cloud Control create, twice; a later attempt passed.
  { type: 'AWS::RDS::DBCluster', paths: 'AssociatedRoles[].RoleArn DomainIAMRoleName MonitoringRoleArn', refusals: ['IAM role provided is not valid, please check that the role exists and has the correct policies (Service: Rds, Status Code: 400)'] },
  { type: 'AWS::RDS::DBProxy', paths: 'RoleArn' },
  { type: 'AWS::RUM::AppMonitor', paths: 'AppMonitorConfiguration.GuestRoleArn AppMonitorConfiguration.MetricDestinations[].IamRoleArn' },
  { type: 'AWS::Redshift::Cluster', paths: 'IamRoles[]' },
  { type: 'AWS::Redshift::ScheduledAction', paths: 'IamRole', refusals: [`The IAM role ${ARN} is not valid. The IAM role must delegate access to Amazon Redshift scheduler. (Service: Redshift, Status Code: 400)`] },
  { type: 'AWS::RedshiftServerless::Namespace', paths: 'DefaultIamRoleArn IamRoles[] Namespace.DefaultIamRoleArn Namespace.IamRoles[]' },
  // #8241 (reached through the spec): `PermissionModel.InvokerRoleName` unmeasured.
  { type: 'AWS::ResilienceHub::App', paths: 'PermissionModel.CrossAccountRoleArns[] PermissionModel.InvokerRoleName' },
  { type: 'AWS::RolesAnywhere::Profile', paths: 'RoleArns[]' },
  { type: 'AWS::S3::Bucket', paths: 'MetadataConfiguration.AnnotationTableConfiguration.Role ReplicationConfiguration.Role' },
  { type: 'AWS::S3Files::FileSystem', paths: 'RoleArn' },
  { type: 'AWS::S3Tables::TableBucket', paths: 'ReplicationConfiguration.Role' },
  { type: 'AWS::SES::ConfigurationSetEventDestination', paths: 'EventDestination.KinesisFirehoseDestination.IAMRoleARN', refusals: [`Could not assume IAM role ${ARN}. (Service: SesV2, Status Code: 400)`] },
  // #8460 (a schema refresh added the Reply action): `Rules[].Actions[].Reply.RoleArn` unmeasured.
  { type: 'AWS::SES::MailManagerRuleSet', paths: 'Rules[].Actions[].Bounce.RoleArn Rules[].Actions[].DeliverToMailbox.RoleArn Rules[].Actions[].DeliverToQBusiness.RoleArn Rules[].Actions[].InvokeLambda.RoleArn Rules[].Actions[].PublishToSns.RoleArn Rules[].Actions[].Reply.RoleArn Rules[].Actions[].Send.RoleArn Rules[].Actions[].WriteToS3.RoleArn' },
  { type: 'AWS::SES::ReceiptRule', paths: 'Rule.Actions[].ConnectAction.IAMRoleARN Rule.Actions[].S3Action.IamRoleArn', refusals: [`Could not assume the provided IAM Role. (Service: Ses, Status Code: 400)`] },
  { type: 'AWS::SMSVOICE::ConfigurationSet', paths: 'EventDestinations[].CloudWatchLogsDestination.IamRoleArn EventDestinations[].KinesisFirehoseDestination.IamRoleArn' },
  { type: 'AWS::SNS::Subscription', paths: 'SubscriptionRoleArn', anchors: ["not authorized to perform"], cadence: 'iam' },
  { type: 'AWS::SSM::Association', paths: 'AssociationDispatchAssumeRole' },
  { type: 'AWS::SSM::MaintenanceWindowTask', paths: 'ServiceRoleArn TaskInvocationParameters.MaintenanceWindowRunCommandParameters.ServiceRoleArn' },
  { type: 'AWS::SageMaker::Domain', paths: 'DefaultSpaceSettings.ExecutionRole DefaultUserSettings.ExecutionRole DomainSettings.RStudioServerProDomainSettings.DomainExecutionRoleArn' },
  { type: 'AWS::SageMaker::EndpointConfig', paths: 'ExecutionRoleArn' },
  { type: 'AWS::SageMaker::FeatureGroup', paths: 'RoleArn' },
  { type: 'AWS::SageMaker::MlflowApp', paths: 'RoleArn', refusals: [`SageMaker is unable to perform: sts:AssumeRole on the role. Check if you have a trust relationship for 'sagemaker.amazonaws.com' to assume the role. (Service: SageMaker, Status Code: 400)`] },
  { type: 'AWS::SageMaker::Image', paths: 'ImageRoleArn', opaque: { code: 'GeneralServiceException', text: `Error occurred during operation 'AWS::SageMaker::Image [arn:aws:sagemaker:us-east-1:111122223333:image/l8106b-img] failed to create.'.` } },
  { type: 'AWS::SageMaker::ProcessingJob', paths: 'ProcessingInputs[].DatasetDefinition.RedshiftDatasetDefinition.ClusterRoleArn RoleArn', opaque: { code: 'InvalidRequest', text: 'Invalid request provided: CREATE' } },
  { type: 'AWS::SageMaker::MlflowTrackingServer', paths: 'RoleArn' },
  { type: 'AWS::SageMaker::Model', paths: 'ExecutionRoleArn' },
  { type: 'AWS::SageMaker::ModelPackage', paths: 'ValidationSpecification.ValidationRole' },
  { type: 'AWS::SageMaker::NotebookInstance', paths: 'RoleArn' },
  { type: 'AWS::SageMaker::Pipeline', paths: 'RoleArn' },
  { type: 'AWS::SageMaker::Project', paths: 'TemplateProviderDetails[].CfnTemplateProviderDetail.RoleARN' },
  { type: 'AWS::SageMaker::UserProfile', paths: 'UserSettings.ExecutionRole UserSettings.JupyterLabAppSettings.EmrSettings.AssumableRoleArns[] UserSettings.JupyterLabAppSettings.EmrSettings.ExecutionRoleArns[]' },
  { type: 'AWS::Scheduler::Schedule', paths: 'Target.RoleArn', anchors: ["execution role"], cadence: 'iam' },
  { type: 'AWS::SecurityAgent::AgentSpace', paths: 'AwsResources.IamRoles[]' },
  { type: 'AWS::SecurityAgent::Application', paths: 'RoleArn' },
  // #8241 (reached through the spec): `LocalRoleName` unmeasured.
  { type: 'AWS::ServiceCatalog::LaunchRoleConstraint', paths: 'LocalRoleName RoleArn' },
  { type: 'AWS::ServiceCatalog::StackSetConstraint', paths: 'AdminRole ExecutionRole' },
  { type: 'AWS::Synthetics::Canary', paths: 'ExecutionRoleArn' },
  { type: 'AWS::Transcribe::Vocabulary', paths: 'DataAccessRoleArn', refusals: [`The S3 URI that you provided can't be accessed. Make sure that you have read permission and try your request again. (Service: Transcribe, Status Code: 400)`] },
  { type: 'AWS::Transcribe::VocabularyFilter', paths: 'DataAccessRoleArn', refusals: [`The S3 URI that you provided can't be accessed. Make sure that you have read permission and try your request again. (Service: Transcribe, Status Code: 400)`] },
  { type: 'AWS::Transfer::Agreement', paths: 'AccessRole' },
  { type: 'AWS::Transfer::Connector', paths: 'AccessRole LoggingRole' },
  { type: 'AWS::Transfer::Server', paths: 'IdentityProviderDetails.InvocationRole LoggingRole WorkflowDetails.OnPartialUpload[].ExecutionRole WorkflowDetails.OnUpload[].ExecutionRole' },
  { type: 'AWS::Transfer::User', paths: 'Role' },
];

/**
 * Paths the walks reach that are not an IAM role at all, read from the
 * registry schema's descriptions and enums by the #8059 audit and from the
 * spec's documentation by #8241: nothing to create against a seconds-old role.
 * The population drops them; each must still be a walked path, and a type's
 * other role paths stay in the ledger.
 */
const NOT_A_ROLE: Readonly<Record<string, { readonly paths: string; readonly is: string }>> = {
  'AWS::AmazonMQ::Broker': { paths: 'LdapServerMetadata.RoleName LdapServerMetadata.UserRoleName', is: 'an LDAP role or group name' },
  'AWS::Bedrock::Prompt': { paths: 'Variants[].TemplateConfiguration.Chat.Messages[].Role', is: 'a chat message role (user / assistant)' },
  'AWS::Bedrock::PromptVersion': { paths: 'Variants[].TemplateConfiguration.Chat.Messages[].Role', is: 'a chat message role (user / assistant)' },
  'AWS::Cognito::IdentityPoolRoleAttachment': { paths: 'RoleMappings{}.Type', is: 'the role-mapping type enum (Token / Rules)' },
  'AWS::Connect::EvaluationForm': { paths: 'TargetConfiguration.AutomatedParticipantRole', is: 'an automated participant enum (LEX_BOT / AI_AGENT / SYSTEM): the live DescribeType schema, us-east-1, 2026-12-16, definitions.EvaluationFormTargetConfiguration.properties.AutomatedParticipantRole' },
  'AWS::DataZone::Connection': { paths: 'Props.GlueProperties.GlueConnectionInput.AuthenticationConfiguration.CustomAuthenticationCredentials{}', is: 'custom authentication credential values' },
  'AWS::DynamoDB::GlobalTable': { paths: 'GlobalSecondaryIndexes[].KeySchema[].KeyType KeySchema[].KeyType LocalSecondaryIndexes[].KeySchema[].KeyType', is: 'a key type enum (HASH / RANGE)' },
  'AWS::DynamoDB::Table': { paths: 'GlobalSecondaryIndexes[].KeySchema[].KeyType KeySchema[].KeyType LocalSecondaryIndexes[].KeySchema[].KeyType VectorIndexes[].SearchSchema[].SearchSchemaElementType', is: 'a key or search-schema element type enum (HASH / RANGE)' },
  'AWS::EC2::SqlHaStandbyDetectedInstance': { paths: 'SqlServerCredentials', is: 'a Secrets Manager secret ARN' },
  'AWS::EMR::InstanceGroupConfig': { paths: 'InstanceRole', is: 'the group role enum (MASTER / CORE / TASK)' },
  'AWS::ElastiCache::GlobalReplicationGroup': { paths: 'Members[].Role', is: 'a replication role enum (PRIMARY / SECONDARY)' },
  'AWS::IAM::ServiceLinkedRole': { paths: 'RoleName', is: "the service-linked role's own name, an output" },
  'AWS::IdentityStore::User': { paths: 'Roles[].Value', is: "a user's job role, free text" },
  'AWS::Kendra::DataSource': { paths: 'CustomDocumentEnrichmentConfiguration.PostExtractionHookConfiguration.LambdaArn CustomDocumentEnrichmentConfiguration.PreExtractionHookConfiguration.LambdaArn DataSourceConfiguration.WebCrawlerConfiguration.AuthenticationConfiguration.BasicAuthentication[].Credentials DataSourceConfiguration.WebCrawlerConfiguration.ProxyConfiguration.Credentials', is: 'a Secrets Manager secret ARN, and a Lambda function ARN its documentation calls a role' },
  'AWS::Lambda::Permission': { paths: 'SourceArn', is: "the invoking resource's ARN, a condition matched as a string" },
  'AWS::MediaLive::Node': { paths: 'Role', is: 'a node role enum (ACTIVE / BACKUP)' },
  'AWS::Organizations::Account': { paths: 'RoleName', is: 'the name of a role Organizations creates in the new account, not one it reads' },
  'AWS::QuickSight::Analysis': { paths: 'Definition.ColumnConfigurations[].Role Definition.Sheets[].Visuals[].PivotTableVisual.ConditionalFormatting.ConditionalFormattingOptions[].Cell.Scope.Role Definition.Sheets[].Visuals[].PivotTableVisual.ConditionalFormatting.ConditionalFormattingOptions[].Cell.Scopes[].Role', is: 'a column role enum (DIMENSION / MEASURE) and a cell scope role' },
  'AWS::QuickSight::Dashboard': { paths: 'Definition.ColumnConfigurations[].Role Definition.Sheets[].Visuals[].PivotTableVisual.ConditionalFormatting.ConditionalFormattingOptions[].Cell.Scope.Role Definition.Sheets[].Visuals[].PivotTableVisual.ConditionalFormatting.ConditionalFormattingOptions[].Cell.Scopes[].Role', is: 'a column role enum (DIMENSION / MEASURE) and a cell scope role' },
  'AWS::QuickSight::DataSet': { paths: 'LogicalTableMap{}.DataTransforms[].TagColumnOperation.Tags[].ColumnGeographicRole SemanticModelConfiguration.TableMap{}.SemanticMetadata.ColumnMetadata[].ColumnProperties[].SemanticType.GeographicalRole', is: 'a geographic role enum' },
  'AWS::QuickSight::Template': { paths: 'Definition.ColumnConfigurations[].Role Definition.DataSetConfigurations[].DataSetSchema.ColumnSchemaList[].GeographicRole Definition.Sheets[].Visuals[].PivotTableVisual.ConditionalFormatting.ConditionalFormattingOptions[].Cell.Scope.Role Definition.Sheets[].Visuals[].PivotTableVisual.ConditionalFormatting.ConditionalFormattingOptions[].Cell.Scopes[].Role Definition.TopicConfigurations[].DataSetSchema.ColumnSchemaList[].GeographicRole Version.DataSetConfigurations[].DataSetSchema.ColumnSchemaList[].GeographicRole', is: 'a column, geographic or cell scope role enum' },
  'AWS::QuickSight::Topic': { paths: 'DataSets[].CalculatedFields[].ColumnDataRole DataSets[].Columns[].ColumnDataRole DataSets[].NamedEntities[].Definition[].PropertyRole', is: 'a column data role or property role enum' },
  'AWS::RDS::DBProxyEndpoint': { paths: 'TargetRole', is: 'a target role enum (READ_WRITE / READ_ONLY)' },
  'AWS::Transcribe::CallAnalyticsCategory': { paths: 'Rules[].InterruptionFilter.ParticipantRole Rules[].SentimentFilter.ParticipantRole Rules[].TranscriptFilter.ParticipantRole', is: 'a participant role enum (AGENT / CUSTOMER)' },
};

type ScalarTree = { readonly [key: string]: ScalarTree | string };

function registryTypes(): Record<string, ScalarTree> {
  const parsed = JSON.parse(readFileSync(REGISTRY, 'utf8')) as { types?: Record<string, ScalarTree> };
  if (!parsed.types || Object.keys(parsed.types).length === 0) {
    throw new Error(`${REGISTRY} has no "types" map`);
  }
  return parsed.types;
}

/**
 * A key naming a role, or a list of roles (`Role`, `RoleArn`, `RoleName`,
 * `IamRoles`, `RoleArns`, `ExecutionRoleARN`,
 * `IamRoleForIdentityCenterApplicationArn`),
 * or a property that takes a role under
 * another name (API Gateway's `Credentials` / `CredentialsArn`, Cognito's
 * `SnsCallerArn`).
 *
 * A role property named otherwise, or one the snapshot does not type as a
 * single string scalar (`'s'`), is reached by {@link specRolePaths}.
 */
const ROLE_KEY = /(roles?(arns?|names?)?|role\w*arns?|credentials(arn)?|callerarn)$/i;

/**
 * A consumer reached through an instance profile rather than a role property
 * (`AWS::EC2::Instance` `IamInstanceProfile`, ImageBuilder's
 * `InstanceProfileName`, Batch's `Ec2InstanceProfileArn`), and the `Arn` /
 * `Name` members of an `IamInstanceProfile` struct (`AWS::EC2::LaunchTemplate`).
 * The profile wraps a role, so the service checks the role's propagation
 * through it (EMR's `Invalid InstanceProfile` row).
 *
 * Not matched: a type's own name (`AWS::IAM::InstanceProfile`'s
 * `InstanceProfileName`), and the `AWS::DMS::` namespace, whose "instance
 * profile" is a DMS resource (`AWS::DMS::InstanceProfile`), not an IAM one.
 */
const INSTANCE_PROFILE_KEY = /instanceprofile(arn|name)?$/i;

/** Whether a string-typed leaf names a role or an instance profile. */
function namesRole(type: string, key: string, parentKey: string, topLevel: boolean): boolean {
  if (topLevel && isOwnName(type, key)) return false;
  if (ROLE_KEY.test(key)) return true;
  if (type.startsWith('AWS::DMS::')) return false;
  return INSTANCE_PROFILE_KEY.test(key) || (/^(arn|name)$/i.test(key) && INSTANCE_PROFILE_KEY.test(parentKey));
}

/** A type's own name or ARN property (`AWS::IAM::Role` `RoleName`), never a consumer's. */
function isOwnName(type: string, key: string): boolean {
  const own = type.split('::')[2]!;
  return key === own || key === `${own}Name` || key === `${own}Arn`;
}

/**
 * The spec's own signals for a role-valued property, whatever its name
 * (go-to-k/cdkd#8241): a `relationshipRefs` entry naming an IAM role or
 * instance profile, or documentation that OPENS by describing the value as a
 * role ("The ARN of the IAM role ...", "The name of the IAM role ...",
 * "Existing AWS IAM role name ..."). Anchored at the start so a property that
 * merely mentions a role in passing ("the role must have permission to ...")
 * stays out; a description that opens on a role and is not one (DynamoDB's
 * `KeyType`, "the role that this key attribute will assume") is a
 * {@link NOT_A_ROLE} path.
 */
const ROLE_REF = /^AWS::IAM::(Role|InstanceProfile)$/;
const PRINCIPAL_KEY = /principals?(arns?|ids?)?$/i;
const ROLE_DOC = new RegExp(
  String.raw`^\W*(specifies |identifies |contains |provides )?` +
    String.raw`(the |an? |one or more |a list of |list of |array of )?` +
    String.raw`((Amazon Resource Names?|ARNs?|names?|identifiers?)( \(ARNs?\))?( of| for| that identif\w+)? (the |an? )?)?` +
    String.raw`(existing )?` +
    String.raw`(((AWS )?(IAM|Identity and Access Management( \(IAM\))?)|service|execution|service-linked|access|data access|delivery|invocation|operator|instance) )*` +
    String.raw`roles?\b`,
  'i'
);

interface SpecProperty {
  readonly type: SpecType;
  readonly documentation?: string;
  readonly relationshipRefs?: ReadonlyArray<{ readonly cloudFormationType: string }>;
}
type SpecType =
  | { readonly type: 'array' | 'map'; readonly element: SpecType }
  | { readonly type: 'union'; readonly types: readonly SpecType[] }
  | { readonly type: 'ref'; readonly reference: { readonly $ref: string } }
  | { readonly type: string };
interface SpecDb {
  all(kind: 'resource'): ReadonlyArray<{
    readonly cloudFormationType: string;
    readonly properties: Record<string, SpecProperty>;
  }>;
  get(kind: 'typeDefinition', id: string): { readonly properties: Record<string, SpecProperty> };
}

function loadSpec(): SpecDb {
  const require = createRequire(import.meta.url);
  const { loadAwsServiceSpecSync } = require('@aws-cdk/aws-service-spec') as {
    loadAwsServiceSpecSync: () => SpecDb;
  };
  return loadAwsServiceSpecSync();
}

/**
 * Every string-valued property path of every spec resource type that the
 * spec marks as a role ({@link ROLE_REF}, {@link ROLE_DOC}) or whose name
 * {@link namesRole} matches, in the snapshot's path notation. This reaches
 * the role properties the snapshot walk cannot: one whose name the patterns
 * miss (`AWS::EC2::FlowLog` `DeliverLogsPermissionArn`), and one of a type
 * the snapshot lacks (a type whose registry schema leaves properties untyped).
 */
function specRolePaths(spec: SpecDb): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const resource of spec.all('resource')) {
    const type = resource.cloudFormationType;
    // A SAM type is expanded by its transform (cdkd's macro expansion) into
    // the types it stands for, which are what a deploy creates.
    if (type.startsWith('AWS::Serverless::')) continue;
    const found: string[] = [];
    const visit = (
      props: Record<string, SpecProperty>,
      prefix: string,
      parentKey: string,
      seen: ReadonlySet<string>
    ): void => {
      for (const [key, prop] of Object.entries(props)) {
        const base = prefix ? `${prefix}.${key}` : key;
        const marked =
          !(prefix === '' && isOwnName(type, key)) &&
          ((prop.relationshipRefs ?? []).some((ref) => ROLE_REF.test(ref.cloudFormationType)) ||
            ROLE_DOC.test(prop.documentation ?? ''));
        // A principal the documentation says may be an IAM role: a resource
        // policy or grant naming a role (EKS `PrincipalArn`, Lambda `Principal`).
        const principal = PRINCIPAL_KEY.test(key) && /\bIAM\b[^.]*\broles?\b/i.test(prop.documentation ?? '');
        const named = principal || namesRole(type, key, parentKey, prefix === '');
        const leaf = (t: SpecType, path: string): void => {
          if ('element' in t) leaf(t.element, `${path}${t.type === 'array' ? '[]' : '{}'}`);
          else if ('types' in t) for (const member of t.types) leaf(member, path);
          else if ('reference' in t) {
            if (seen.has(t.reference.$ref)) return;
            visit(spec.get('typeDefinition', t.reference.$ref).properties, path, key, new Set([...seen, t.reference.$ref]));
          } else if (t.type === 'string' && (marked || named)) found.push(path);
        };
        leaf(prop.type, base);
      }
    };
    visit(resource.properties, '', '', new Set());
    if (found.length > 0) out.set(type, found);
  }
  return out;
}

/**
 * Every string-typed property path whose key names a role or an instance
 * profile, `[]` / `{}` for an array or map item (a list of role ARNs is
 * `Key[]`).
 */
function rolePaths(type: string, node: ScalarTree): string[] {
  const out: string[] = [];
  const walk = (n: ScalarTree, prefix: string, parentKey: string, grandKey: string): void => {
    for (const [key, value] of Object.entries(n)) {
      const isItem = key === '[]' || key === '{}';
      const path = isItem ? `${prefix}${key}` : prefix ? `${prefix}.${key}` : key;
      // An item takes the name of the property holding it.
      const named = isItem ? parentKey : key;
      const holder = isItem ? grandKey : parentKey;
      if (typeof value !== 'string') walk(value, path, named, holder);
      else if (value === 's' && namesRole(type, named, holder, prefix === '')) out.push(path);
    }
  };
  walk(node, '', '', '');
  return out.sort();
}

function readBaseline(): Map<string, string> {
  const rows = new Map<string, string>();
  for (const line of readFileSync(resolve(REPO, BASELINE_FILE), 'utf8').split('\n')) {
    if (line.trim() === '' || line.startsWith('#')) continue;
    const [type, ...paths] = line.trim().split(/\s+/);
    if (rows.has(type!)) throw new Error(`${BASELINE_FILE} lists ${type} twice`);
    rows.set(type!, paths.join(' '));
  }
  return rows;
}

/**
 * The ledger's population: each provisionable type's role paths from the
 * snapshot walk and the spec walk together, minus its {@link NOT_A_ROLE} paths. `raw` keeps
 * those, for the check that each NOT_A_ROLE path is still a candidate.
 */
function derivePopulation(
  types: Record<string, ScalarTree>,
  spec: Map<string, string[]>
): { raw: Map<string, string[]>; population: Map<string, string> } {
  const raw = new Map<string, string[]>();
  for (const type of [...new Set([...Object.keys(types), ...spec.keys()])].sort()) {
    // cdkd refuses a non-provisionable type before any create.
    if (isNonProvisionable(type)) continue;
    const paths = new Set([...(types[type] ? rolePaths(type, types[type]) : []), ...(spec.get(type) ?? [])]);
    if (paths.size > 0) raw.set(type, [...paths].sort());
  }
  const population = new Map<string, string>();
  for (const [type, paths] of raw) {
    const not = new Set(NOT_A_ROLE[type]?.paths.split(' ') ?? []);
    const kept = paths.filter((path) => !not.has(path));
    if (kept.length > 0) population.set(type, kept.join(' '));
  }
  return { raw, population };
}

describe('fresh-role consumer ledger (#8049)', () => {
  const types = registryTypes();
  const specPaths = specRolePaths(loadSpec());
  const { raw, population } = derivePopulation(types, specPaths);
  const nameOnly = new Map(
    Object.keys(types)
      .map((type) => [type, rolePaths(type, types[type]!)] as const)
      .filter(([, paths]) => paths.length > 0)
  );

  it('derives a population that holds the known role consumers', () => {
    // A vacuity guard on the walk: these three carry a role at the top level,
    // inside an array, and inside a nested struct.
    expect(population.get('AWS::AutoScaling::LifecycleHook')).toBe('RoleARN');
    expect(population.get('AWS::AutoScaling::AutoScalingGroup')).toContain(
      'LifecycleHookSpecificationList[].RoleARN'
    );
    expect(population.get('AWS::DataSync::LocationS3')).toBe('S3Config.BucketAccessRoleArn');
    // A list of role ARNs, and a role under another name.
    expect(population.get('AWS::Redshift::Cluster')).toContain('IamRoles[]');
    expect(population.get('AWS::Cognito::UserPool')).toContain('SmsConfiguration.SnsCallerArn');
    // Instance-profile consumers: a bare key, and an `IamInstanceProfile` struct.
    expect(population.get('AWS::EC2::Instance')).toBe('IamInstanceProfile');
    expect(population.get('AWS::EC2::LaunchTemplate')).toBe(
      'LaunchTemplateData.IamInstanceProfile.Arn LaunchTemplateData.IamInstanceProfile.Name'
    );
    expect(population.get('AWS::ImageBuilder::InfrastructureConfiguration')).toBe('InstanceProfileName');
    // Not a consumer: the profile's own name, and a DMS (not IAM) profile.
    expect(population.get('AWS::IAM::InstanceProfile')).toBe('Roles[]');
    expect(population.get('AWS::DMS::MigrationProject')).not.toContain('InstanceProfile');
    // A role path off the snapshot (an untyped map of role ARNs), reached
    // through the spec.
    expect(nameOnly.has('AWS::Cognito::IdentityPoolRoleAttachment')).toBe(false);
    expect(population.get('AWS::Cognito::IdentityPoolRoleAttachment')).toContain('Roles{}');
    expect(population.size).toBeGreaterThan(100);
  });

  it('reaches, through the spec, role paths the name patterns and the snapshot miss (#8241)', () => {
    // A `relationshipRefs` entry naming `AWS::IAM::Role`, under a name no
    // pattern matches.
    expect(population.get('AWS::EC2::FlowLog')).toContain('DeliverLogsPermissionArn');
    expect(population.get('AWS::OpenSearchService::Domain')).toContain(
      'AdvancedSecurityOptions.MasterUserOptions.MasterUserARN'
    );
    // Documentation that opens on a role: a role name, and a role ARN whose
    // name ends past the pattern.
    expect(population.get('AWS::RDS::DBInstance')).toContain('DomainIAMRoleName');
    expect(population.get('AWS::IoT::MitigationAction')).toContain(
      'ActionParams.EnableIoTLoggingParams.RoleArnForLogging'
    );
    // A type the registry snapshot lacks (its schema leaves properties
    // untyped), and a snapshot type whose role path the snapshot does not type.
    expect(Object.keys(types)).not.toContain('AWS::IoTEvents::DetectorModel');
    expect(population.get('AWS::IoTEvents::DetectorModel')).toBe('RoleArn');
    expect(nameOnly.get('AWS::AppConfig::Extension')).toBeUndefined();
    expect(population.get('AWS::AppConfig::Extension')).toBe('Actions{}[].RoleArn');
    // A principal documented as possibly an IAM role.
    expect(population.get('AWS::EKS::AccessEntry')).toContain('PrincipalArn');
    // An `Id` principal key, and a doc naming roles among other IAM principals.
    expect(population.get('AWS::CloudWatch::DomainAccessGrantForOrganization')).toBe('Principal.PrincipalId');
    expect(population.get('AWS::ServiceCatalog::PortfolioPrincipalAssociation')).toBe('PrincipalARN');
    // A type cdkd refuses as non-provisionable creates nothing.
    expect(specPaths.get('AWS::MediaLive::Channel')).toContain('RoleArn');
    expect(population.has('AWS::MediaLive::Channel')).toBe(false);
    // The type's own name, and a SAM type the transform expands before a create.
    expect(raw.get('AWS::IAM::Role') ?? []).not.toContain('RoleName');
    expect([...raw.keys()].filter((type) => type.startsWith('AWS::Serverless::'))).toEqual([]);
    // The widening, as floors: every path the name walk finds is still found,
    // and the spec adds paths beyond it.
    const lost = [...nameOnly].flatMap(([type, paths]) =>
      paths.filter((path) => !(raw.get(type) ?? []).includes(path)).map((path) => `${type} ${path}`)
    );
    expect(lost).toEqual([]);
    const count = (m: ReadonlyMap<string, readonly string[]>): number =>
      [...m.values()].reduce((n, paths) => n + paths.length, 0);
    expect(count(raw) - count(nameOnly)).toBeGreaterThanOrEqual(60);
  });

  it('names each measured type once, and only types the registry knows', () => {
    const seen = MEASURED.map((row) => row.type);
    expect(new Set(seen).size).toBe(seen.length);
    // A type the snapshot lacks is measurable too, once the spec knows it.
    for (const type of seen) expect(type in types || specPaths.has(type)).toBe(true);
  });

  it('records, for each measured type, exactly the role paths the registry gives it', () => {
    const drift = MEASURED.filter((row) => row.paths !== (population.get(row.type) ?? '')).map(
      (row) => `${row.type}: recorded "${row.paths}", registry "${population.get(row.type) ?? ''}"`
    );
    expect(drift, 'measure the new role paths, then record them on the row').toEqual([]);
  });

  it('gives a cadence to every row with anchors, and only to those', () => {
    const bad = MEASURED.filter((row) => (row.anchors !== undefined) !== (row.cadence !== undefined));
    expect(bad.map((row) => row.type)).toEqual([]);
  });

  const refusals = MEASURED.flatMap((row) => (row.refusals ?? []).map((refusal) => [row.type, refusal] as const));

  it('carries the #8059 refusals', () => {
    // A vacuity floor on the rows the shapes were written for.
    expect(refusals.length).toBeGreaterThanOrEqual(39);
  });

  it.each(refusals)('%s: the measured refusal "%s" is retried on the dense grid', (_type, refusal) => {
    const message = `CREATE failed for R: ${refusal}`;
    expect(isRetryableTransientError(new Error(message), message)).toBe(true);
    expect(isIamPropagationError(message) || isFreshRoleRefusalError(message)).toBe(true);
  });

  // The entry point the deploy engine takes: `withRetry` retries the refusal on
  // the dense IAM-propagation grid (its debug line carries the propagation
  // budget), then lets the create through.
  it.each(refusals)('%s: withRetry retries "%s" until the create succeeds', async (_type, refusal) => {
    const logger = { debug: vi.fn(), warn: vi.fn() };
    let calls = 0;
    const op = vi.fn().mockImplementation(async () => {
      calls++;
      if (calls < 3) throw new Error(`CREATE failed for R: ${refusal}`);
      return 'created';
    });
    await expect(withRetry(op, 'R', { logger, sleep: () => Promise.resolve() })).resolves.toBe('created');
    expect(op).toHaveBeenCalledTimes(3);
    expect(String(logger.debug.mock.calls[0]?.[0])).toContain('0.25s backoff through this attempt');
  });

  const opaque = MEASURED.flatMap((row) => (row.opaque === undefined ? [] : [[row.type, row.opaque] as const]));

  it('carries the #8106 opaque rows', () => {
    expect(opaque.length).toBeGreaterThanOrEqual(4);
  });

  // go-to-k/cdkd#8106: retried on provenance alone. A fresh principal retries
  // the measured failure until the create succeeds; an older one, or none,
  // fails on the first attempt.
  const ccFailure = (code: string, text: string): Error =>
    Object.assign(new Error(`CREATE failed for R: ${text}`), {
      name: 'CloudControlOperationFailedError',
      ccOperation: 'CREATE',
      ccErrorCode: code,
      physicalId: 'r-remnant',
    });
  it.each(opaque)('%s: an opaque failure is retried only against a fresh principal', async (_type, row) => {
    const attempt = async (writtenAtMs: number | undefined): Promise<number> => {
      let calls = 0;
      const op = vi.fn().mockImplementation(async () => {
        calls++;
        if (calls < 2) throw ccFailure(row.code, row.text);
        return 'created';
      });
      await withRetry(op, 'R', {
        ...(writtenAtMs !== undefined && { freshPrincipalWrittenAtMs: writtenAtMs }),
        now: () => 1_000_000,
        sleep: () => Promise.resolve(),
      }).catch(() => undefined);
      return calls;
    };
    expect(isRetryableTransientError(ccFailure(row.code, row.text), `CREATE failed for R: ${row.text}`)).toBe(false);
    expect(await attempt(999_000)).toBe(2);
    expect(await attempt(1_000_000 - FRESH_PRINCIPAL_OPAQUE_WINDOW_MS)).toBe(1);
    expect(await attempt(undefined)).toBe(1);
  });

  it('drops only walked paths as not a role', () => {
    const stale = Object.entries(NOT_A_ROLE).flatMap(([type, row]) =>
      row.paths
        .split(' ')
        .filter((path) => !(raw.get(type) ?? []).includes(path))
        .map((path) => `${type} ${path}`)
    );
    expect(stale, 'a path the walks no longer reach: drop it from NOT_A_ROLE').toEqual([]);
  });

  it.each(MEASURED.flatMap((row) => (row.anchors ?? []).map((anchor) => [row.type, anchor, row.cadence] as const)))(
    '%s: "%s" is retried (%s cadence)',
    (_type, anchor, cadence) => {
      expect(RETRYABLE_ERROR_MESSAGE_PATTERNS).toContain(anchor);
      // The anchor inside a service-shaped sentence, as AWS relays it.
      const message = `CREATE failed for R: ${anchor} arn:aws:iam::111122223333:role/R. (Service: X, Status Code: 400)`;
      expect(isRetryableTransientError(new Error(message), message)).toBe(true);
      expect(IAM_PROPAGATION_ERROR_MESSAGE_PATTERNS.includes(anchor)).toBe(cadence === 'iam');
      if (cadence === 'iam') expect(isIamPropagationError(message)).toBe(true);
    }
  );

  it(`lists every other role-bearing type, and only those, in ${BASELINE_FILE}`, () => {
    const measured = new Set(MEASURED.map((row) => row.type));
    const expected = [...population].filter(([type]) => !measured.has(type));
    const baseline = readBaseline();
    const missing = expected
      .filter(([type, paths]) => baseline.get(type) !== paths)
      .map(([type, paths]) => `${type} ${paths}`);
    const stale = [...baseline.keys()].filter((type) => measured.has(type) || !population.has(type));
    expect(
      { missing, stale },
      `measure each MISSING type against a seconds-old role and add its MEASURED row (its ` +
        `refusal wordings, which join the retry table, or none when the create succeeded), or ` +
        `add its line to ${BASELINE_FILE} as printed; drop each STALE line (measured, or no ` +
        `longer role-bearing).`
    ).toEqual({ missing: [], stale: [] });
  });

  it('only shrinks the baseline', () => {
    // The ratchet's ceiling: a literal, lowered when a line leaves. A type a
    // registry or spec refresh adds is measured or recorded in NOT_A_ROLE;
    // raising the ceiling instead is a decision its PR body states, for a type
    // no one can create here (go-to-k/cdkd#8241).
    // Equal, not at most: a measurement lowers the literal in the same PR, so
    // the slot it frees cannot be reused silently.
    expect(readBaseline().size, `set BASELINE_CEILING to ${readBaseline().size}`).toBe(BASELINE_CEILING);
  });
});
