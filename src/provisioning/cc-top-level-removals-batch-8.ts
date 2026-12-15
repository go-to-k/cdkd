/**
 * #8040 batch 8, us-east-1 and us-west-2 (Device Farm). Each comparison
 * removed one property through Cloud Control and a CloudFormation change
 * set. Existing types keep their new measurements in their original batch.
 *
 * cfn-verdict: cc-top-level-removal-refusals-batch-8 (dated in scripts/cfn-verdicts.ts)
 */
import { KEPT_9, RESET_9 } from './cc-top-level-removals-batch-9.js';
import type { CcRemovalMeasurement } from './cc-top-level-removals.js';

const BATCH_8 = { measuredOn: '2026-12-13', evidence: '#8040' } as const;
const RESET: CcRemovalMeasurement = { ...BATCH_8, verdict: 'reset' };
const KEPT: CcRemovalMeasurement = { ...BATCH_8, verdict: 'kept-cfn-parity' };
const MESSAGE_RESET: CcRemovalMeasurement = {
  verdict: 'reset',
  measuredOn: '2026-12-15',
  evidence: '#8325',
};

export function requiredInBatch8(property: string): CcRemovalMeasurement {
  return {
    ...BATCH_8,
    verdict: 'refuse-cfn-fails',
    cause: `CloudFormation requires ${property} on update`,
    nextStep: `keep ${property} in the template`,
  };
}

// All six single-sibling controls succeeded and kept the removed value.
// The SDK provider already skips an empty UpdateArchive request (#7538).
const archiveSettings = ['Description', 'EventPattern', 'RetentionDays'] as const;
function archiveSetting(property: (typeof archiveSettings)[number]): CcRemovalMeasurement {
  return {
    ...BATCH_8,
    verdict: 'refuse-cfn-fails',
    onlyViaCloudControl: true,
    onlyWhileUndeclared: archiveSettings.filter((key) => key !== property),
    cause: 'CloudFormation cannot update an archive without any mutable settings',
    nextStep: 'keep Description, EventPattern or RetentionDays in the template',
  };
}

export const CC_TOP_LEVEL_REMOVALS_BATCH_8: ReadonlyArray<
  readonly [string, Readonly<Record<string, CcRemovalMeasurement>>]
> = [
  [
    'AWS::ApiGateway::RestApi',
    {
      ApiKeySourceType: KEPT,
      BinaryMediaTypes: RESET,
      Description: KEPT,
      DisableExecuteApiEndpoint: KEPT,
      MinimumCompressionSize: KEPT,
      Name: KEPT_9,
      Tags: RESET_9,
      Version: KEPT_9,
    },
  ],
  [
    'AWS::ApiGatewayV2::Api',
    {
      CorsConfiguration: RESET,
      Description: KEPT,
      DisableExecuteApiEndpoint: KEPT,
      IpAddressType: KEPT,
      Tags: RESET,
      Version: KEPT,
      ApiKeySelectionExpression: KEPT_9,
      Name: KEPT_9,
      RouteSelectionExpression: KEPT_9,
    },
  ],
  [
    'AWS::ApiGatewayV2::Stage',
    {
      DefaultRouteSettings: KEPT,
      Description: KEPT,
      StageVariables: KEPT,
      Tags: RESET,
      AutoDeploy: RESET_9,
      RouteSettings: RESET_9,
    },
  ],
  [
    'AWS::AppSync::GraphQLApi',
    {
      EnvironmentVariables: RESET,
      AdditionalAuthenticationProviders: RESET_9,
      EnhancedMetricsConfig: RESET_9,
      IntrospectionConfig: RESET_9,
      OwnerContact: RESET_9,
      QueryDepthLimit: RESET_9,
      ResolverCountLimit: RESET_9,
      Tags: RESET_9,
      XrayEnabled: RESET_9,
    },
  ],
  [
    'AWS::ApplicationSignals::ServiceLevelObjective',
    {
      BurnRateConfigurations: RESET,
      Description: RESET,
      Goal: RESET,
      RequestBasedSli: KEPT,
      Sli: KEPT,
      Tags: RESET,
    },
  ],
  ['AWS::Backup::BackupPlan', { BackupPlanTags: RESET }],
  ['AWS::Cassandra::Keyspace', { Tags: RESET }],
  ['AWS::Chime::AppInstance', { Metadata: RESET, Tags: RESET }],
  ['AWS::Chime::AppInstanceUser', { ExpirationSettings: RESET, Metadata: RESET, Tags: RESET }],
  ['AWS::Chime::Channel', { ExpirationSettings: RESET, Metadata: RESET, Mode: KEPT, Tags: RESET }],
  ['AWS::CleanRooms::ConfiguredTable', { AnalysisRules: RESET, Description: KEPT, Tags: RESET }],
  [
    'AWS::CloudWatch::Alarm',
    {
      ActionsEnabled: RESET,
      AlarmDescription: RESET,
      DatapointsToAlarm: RESET,
      Dimensions: RESET,
      EvaluateLowSampleCountPercentile: RESET,
      Tags: RESET,
      TreatMissingData: RESET,
      Unit: RESET,
      ActionConfiguration: RESET_9,
      AlarmActions: RESET_9,
      EvaluationWindow: RESET_9,
      InsufficientDataActions: RESET_9,
      OKActions: RESET_9,
      WarmUpConfiguration: RESET_9,
    },
  ],
  [
    'AWS::CodeBuild::Project',
    {
      AutoRetryLimit: KEPT,
      Cache: KEPT,
      ConcurrentBuildLimit: KEPT,
      Description: KEPT,
      LogsConfig: KEPT,
      QueuedTimeoutInMinutes: KEPT,
      BuildBatchConfig: RESET_9,
      SecondaryArtifacts: KEPT_9,
      Tags: RESET_9,
      TimeoutInMinutes: KEPT_9,
    },
  ],
  ['AWS::CodeCommit::Repository', { RepositoryDescription: RESET, Tags: RESET, Triggers: RESET }],
  [
    'AWS::Cognito::UserPool',
    {
      UserPoolName: KEPT,
      AccountRecoverySetting: KEPT_9,
      AdminCreateUserConfig: RESET_9,
      DeviceConfiguration: RESET_9,
      EmailVerificationMessage: MESSAGE_RESET,
      EmailVerificationSubject: MESSAGE_RESET,
      Policies: KEPT_9,
      SmsAuthenticationMessage: RESET_9,
      SmsVerificationMessage: MESSAGE_RESET,
      UserAttributeUpdateSettings: KEPT_9,
      UserPoolTags: RESET_9,
      VerificationMessageTemplate: MESSAGE_RESET,
      WebAuthnFactorConfiguration: RESET_9,
      WebAuthnUserVerification: {
        verdict: 'kept-cfn-parity',
        measuredOn: '2026-12-15',
        evidence: '#8326',
        onlyWhileUndeclared: [
          'EnabledMfas',
          'WebAuthnRelyingPartyID',
          'WebAuthnFactorConfiguration',
        ],
        omitRemoval:
          'Cloud Control clears the verification setting when CloudFormation leaves the last WebAuthn setting in place.',
      },
    },
  ],
  ['AWS::DAX::ParameterGroup', { ParameterNameValues: KEPT }],
  ['AWS::DMS::EventSubscription', { EventCategories: RESET, SourceType: KEPT }],
  [
    'AWS::DeviceFarm::DevicePool',
    {
      Description: KEPT,
      MaxDevices: RESET,
      Name: requiredInBatch8('Name'),
      Rules: requiredInBatch8('Rules'),
      Tags: RESET,
    },
  ],
  [
    'AWS::DeviceFarm::InstanceProfile',
    {
      Description: RESET,
      ExcludeAppPackagesFromCleanup: RESET,
      Name: requiredInBatch8('Name'),
      PackageCleanup: RESET,
      RebootAfterUse: RESET,
      Tags: RESET,
    },
  ],
  [
    'AWS::DeviceFarm::NetworkProfile',
    {
      Description: RESET,
      DownlinkBandwidthBits: RESET,
      DownlinkDelayMs: RESET,
      DownlinkJitterMs: RESET,
      DownlinkLossPercent: RESET,
      Name: requiredInBatch8('Name'),
      Tags: RESET,
      UplinkBandwidthBits: RESET,
      UplinkDelayMs: RESET,
      UplinkJitterMs: RESET,
      UplinkLossPercent: RESET,
    },
  ],
  [
    'AWS::DeviceFarm::Project',
    {
      DefaultJobTimeoutMinutes: KEPT,
      EnvironmentVariables: RESET,
      Name: requiredInBatch8('Name'),
      Tags: RESET,
    },
  ],
  [
    'AWS::DeviceFarm::TestGridProject',
    { Description: KEPT, Name: requiredInBatch8('Name'), Tags: RESET },
  ],
  [
    'AWS::EC2::ApplicationStatusCheck',
    {
      Aggregation: KEPT,
      DeviceIndex: KEPT,
      FailureThreshold: KEPT,
      InitializationGracePeriodSeconds: KEPT,
      IpVersion: KEPT,
      Path: KEPT,
      StatusCodeMatcher: KEPT,
      SuccessThreshold: KEPT,
      Tags: RESET,
      Timeout: KEPT,
    },
  ],
  [
    'AWS::EC2::TransitGateway',
    {
      // Tags or an unchanged CIDR list alone still left the modify request
      // empty. Do not extrapolate to explicit, stack-specific route table IDs.
      DefaultRouteTableAssociation: {
        ...BATCH_8,
        verdict: 'refuse-cfn-fails',
        onlyWhileSetUnchanged: 'TransitGatewayCidrBlocks',
        onlyWhileUndeclared: [
          'AssociationDefaultRouteTableId',
          'AutoAcceptSharedAttachments',
          'DefaultRouteTablePropagation',
          'Description',
          'DnsSupport',
          'EncryptionSupport',
          'PropagationDefaultRouteTableId',
          'SecurityGroupReferencingSupport',
          'VpnEcmpSupport',
        ],
        cause: 'CloudFormation sends an empty transit gateway modification that EC2 rejects',
        nextStep: 'keep DefaultRouteTableAssociation or declare a Description',
      },
    },
  ],
  ['AWS::EC2::VerifiedAccessInstance', { Description: KEPT, FipsEnabled: KEPT, Tags: RESET }],
  ['AWS::ElastiCache::UserGroup', { Tags: RESET }],
  ['AWS::EventSchemas::Discoverer', { Description: KEPT, Tags: RESET }],
  ['AWS::EventSchemas::Schema', { Tags: RESET }],
  [
    'AWS::Events::Archive',
    {
      Description: archiveSetting('Description'),
      EventPattern: archiveSetting('EventPattern'),
      RetentionDays: archiveSetting('RetentionDays'),
    },
  ],
  ['AWS::Events::EventBus', { Description: RESET, Tags: RESET }],
  [
    'AWS::Events::Rule',
    {
      Description: RESET,
      State: RESET,
      EventPattern: RESET_9,
      ScheduleExpression: RESET_9,
      Tags: RESET_9,
      Targets: RESET_9,
    },
  ],
  ['AWS::FraudDetector::EntityType', { Description: RESET, Tags: RESET }],
  ['AWS::FraudDetector::Label', { Description: RESET, Tags: RESET }],
  [
    'AWS::FraudDetector::List',
    { Description: KEPT, Elements: RESET, Tags: RESET, VariableType: KEPT },
  ],
  ['AWS::FraudDetector::Outcome', { Description: RESET, Tags: RESET }],
  ['AWS::FraudDetector::Variable', { Description: KEPT, Tags: RESET, VariableType: KEPT }],
  [
    'AWS::ImageBuilder::InfrastructureConfiguration',
    { Description: RESET, InstanceTypes: RESET, ResourceTags: RESET, Tags: RESET },
  ],
  ['AWS::Lambda::Function', { Architectures: RESET, Description: RESET }],
  ['AWS::Lex::Bot', { BotTags: RESET, Description: RESET }],
  [
    'AWS::Lex::BotAlias',
    { BotAliasLocaleSettings: RESET, BotAliasTags: RESET, Description: RESET },
  ],
  [
    'AWS::Logs::LogGroup',
    {
      FieldIndexPolicies: RESET,
      RetentionInDays: RESET,
      Tags: RESET,
      DataProtectionPolicy: RESET_9,
    },
  ],
  ['AWS::MediaLive::Network', { Routes: KEPT, Tags: RESET }],
  ['AWS::MediaLive::SdiSource', { Mode: KEPT, Tags: RESET }],
  ['AWS::MemoryDB::ACL', { Tags: RESET }],
  ['AWS::NetworkMonitor::Monitor', { Tags: RESET }],
  ['AWS::Omics::RunCache', { Description: KEPT, Name: KEPT }],
  ['AWS::Omics::SequenceStore', { Description: KEPT, PropagatedSetLevelTags: RESET, Tags: RESET }],
  [
    'AWS::Redshift::EventSubscription',
    { EventCategories: KEPT, Severity: KEPT, SnsTopicArn: KEPT, SourceType: KEPT, Tags: RESET },
  ],
  ['AWS::Redshift::SnapshotSchedule', { Tags: RESET }],
  ['AWS::Rekognition::Collection', { Tags: RESET }],
  ['AWS::Rekognition::Project', { Tags: RESET }],
  ['AWS::ResilienceHub::App', { Description: KEPT, ResiliencyPolicyArn: KEPT, Tags: RESET }],
  ['AWS::Route53::CidrCollection', { Locations: RESET }],
  ['AWS::Route53::TrafficPolicy', { Comment: RESET }],
  ['AWS::Route53Resolver::ResolverRule', { Name: KEPT, Tags: RESET }],
  ['AWS::S3::StorageLensGroup', { Tags: RESET }],
  ['AWS::S3Vectors::Index', { Tags: RESET }],
  [
    'AWS::SNS::Topic',
    {
      DisplayName: RESET,
      SignatureVersion: RESET,
      Tags: RESET,
      MaximumMessageSize: RESET_9,
      TracingConfig: RESET_9,
    },
  ],
  [
    'AWS::SQS::Queue',
    {
      DelaySeconds: RESET,
      MaximumMessageSize: RESET_9,
      MessageRetentionPeriod: RESET_9,
      ReceiveMessageWaitTimeSeconds: RESET_9,
      RedriveAllowPolicy: RESET_9,
      RedrivePolicy: RESET_9,
      SqsManagedSseEnabled: KEPT_9,
      Tags: RESET_9,
      VisibilityTimeout: RESET_9,
    },
  ],
  ['AWS::SSM::Document', { Tags: RESET }],
  ['AWS::SageMaker::Image', { ImageDescription: RESET, ImageDisplayName: RESET, Tags: RESET }],
  [
    'AWS::SageMaker::Pipeline',
    {
      ParallelismConfiguration: KEPT,
      PipelineDescription: KEPT,
      PipelineDisplayName: KEPT,
      Tags: RESET,
    },
  ],
  ['AWS::StepFunctions::StateMachine', { Tags: RESET, TracingConfiguration: KEPT }],
  ['AWS::StepFunctions::StateMachineAlias', { Description: KEPT }],
  ['AWS::Transcribe::VocabularyFilter', { Tags: RESET }],
  ['AWS::Transfer::Profile', { Tags: RESET }],
  ['AWS::VerifiedPermissions::PolicyStore', { Description: RESET, Schema: KEPT, Tags: RESET }],
  ['AWS::VerifiedPermissions::PolicyTemplate', { Description: RESET }],
];
