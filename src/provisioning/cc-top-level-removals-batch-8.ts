/** cfn-verdict: cc-top-level-removal-refusals-batch-8 (dated in scripts/cfn-verdicts.ts) */
import { RESET_16, refusedViaCc16 } from './cc-top-level-removals-batch-16.js';
import { RESET_15 } from './cc-top-level-removals-batch-15.js';
import {
  KEPT_14,
  RESET_14,
  kept8876,
  refused14,
  refusedViaCc14,
} from './cc-top-level-removals-batch-14.js';
import { KEPT_13, RESET_13 } from './cc-top-level-removals-batch-13.js';
import { KEPT_12, RESET_12 } from './cc-top-level-removals-batch-12.js';
import { KEPT_11, RESET_11, refused11, refusedViaCc11 } from './cc-top-level-removals-batch-11.js';
import {
  ALARM_10,
  KEPT_10,
  RESET_10,
  TRANSIT_GATEWAY_SG_REFERENCING_10,
  omitted10,
  refused10,
  refusedViaCc10,
} from './cc-top-level-removals-batch-10.js';
import { KEPT_9, RESET_9 } from './cc-top-level-removals-batch-9.js';
import type { CcRemovalMeasurement } from './cc-top-level-removals.js';

const BATCH_8 = { measuredOn: '2026-12-13', evidence: '#8040' } as const;
const RESET: CcRemovalMeasurement = { ...BATCH_8, verdict: 'reset' };
const KEPT: CcRemovalMeasurement = { ...BATCH_8, verdict: 'kept-cfn-parity' };
export const VERIFICATION_COMPANIONS = [
  'EnabledMfas',
  'WebAuthnRelyingPartyID',
  'WebAuthnFactorConfiguration',
] as const;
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

const archiveSettings = ['Description', 'EventPattern', 'RetentionDays'] as const;
function archiveSetting(property: (typeof archiveSettings)[number]): CcRemovalMeasurement {
  return {
    ...BATCH_8,
    measuredOn: '2026-12-22',
    evidence: '#8874',
    verdict: 'refuse-cfn-fails',
    onlyViaCloudControl: true,
    // A declared key, changed or not, is a setting the update still carries.
    onlyWhileUndeclared: [...archiveSettings.filter((key) => key !== property), 'KmsKeyIdentifier'],
    cause: 'CloudFormation cannot update an archive without any mutable settings',
    nextStep: 'keep Description, EventPattern, RetentionDays or KmsKeyIdentifier in the template',
  };
}

export const CC_TOP_LEVEL_REMOVALS_BATCH_8: ReadonlyArray<
  readonly [string, Readonly<Record<string, CcRemovalMeasurement>>]
> = [
  [
    'AWS::ApiGateway::RestApi',
    {
      EndpointAccessMode: refusedViaCc14(
        'an enhanced security policy needs an endpoint access mode',
        'keep EndpointAccessMode, or remove SecurityPolicy with it',
        { onlyWhileDeclared: ['SecurityPolicy'], onlyWhileSetUnchanged: 'SecurityPolicy' }
      ),
      ApiKeySourceType: KEPT,
      BinaryMediaTypes: RESET,
      Description: KEPT,
      DisableExecuteApiEndpoint: KEPT,
      MinimumCompressionSize: KEPT,
      Name: KEPT_9,
      Tags: RESET_9,
      Version: KEPT_9,
      EndpointConfiguration: RESET_10,
      Policy: KEPT_10,
      SecurityPolicy: refusedViaCc10(
        'API Gateway does not reset the security policy while an endpoint access mode is set',
        'remove EndpointAccessMode as well, or keep SecurityPolicy',
        { onlyWhileDeclared: ['EndpointAccessMode'] }
      ),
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
      AccessLogSettings: RESET_10,
      ClientCertificateId: KEPT_10,
      DeploymentId: KEPT_10,
    },
  ],
  [
    'AWS::AppSync::GraphQLApi',
    {
      LambdaAuthorizerConfig: refusedViaCc16(
        'AppSync requires LambdaAuthorizerConfig while AuthenticationType is AWS_LAMBDA',
        'keep LambdaAuthorizerConfig, or set AuthenticationType to a value other than AWS_LAMBDA in the same deploy',
        { onlyWhileSiblingValue: { property: 'AuthenticationType', values: ['AWS_LAMBDA'] } }
      ),
      OpenIDConnectConfig: refusedViaCc16(
        'AppSync requires OpenIDConnectConfig while AuthenticationType is OPENID_CONNECT',
        'keep OpenIDConnectConfig, or set AuthenticationType to a value other than OPENID_CONNECT in the same deploy',
        { onlyWhileSiblingValue: { property: 'AuthenticationType', values: ['OPENID_CONNECT'] } }
      ),
      UserPoolConfig: refusedViaCc16(
        'AppSync requires UserPoolConfig while AuthenticationType is AMAZON_COGNITO_USER_POOLS',
        'keep UserPoolConfig, or set AuthenticationType to a value other than AMAZON_COGNITO_USER_POOLS in the same deploy',
        {
          onlyWhileSiblingValue: {
            property: 'AuthenticationType',
            values: ['AMAZON_COGNITO_USER_POOLS'],
          },
        }
      ),
      EnvironmentVariables: RESET,
      AdditionalAuthenticationProviders: RESET_9,
      EnhancedMetricsConfig: RESET_9,
      IntrospectionConfig: RESET_9,
      OwnerContact: RESET_9,
      QueryDepthLimit: RESET_9,
      ResolverCountLimit: RESET_9,
      Tags: RESET_9,
      XrayEnabled: RESET_9,
      LogConfig: RESET_10,
      MergedApiExecutionRoleArn: omitted10(
        'AppSync refuses the Cloud Control update of a merged API ("Merged API resources are read-only")'
      ),
    },
  ],
  [
    'AWS::ApplicationSignals::ServiceLevelObjective',
    {
      ExclusionWindows: RESET_14,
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
  [
    'AWS::Chime::AppInstanceUser',
    {
      Name: refused14(
        'Chime requires Name on every app instance user update',
        'keep Name in the template'
      ),
      ExpirationSettings: RESET,
      Metadata: RESET,
      Tags: RESET,
    },
  ],
  ['AWS::Chime::Channel', { ExpirationSettings: RESET, Metadata: RESET, Mode: KEPT, Tags: RESET }],
  [
    'AWS::CleanRooms::ConfiguredTable',
    { SelectedAnalysisMethods: KEPT_13, AnalysisRules: RESET, Description: KEPT, Tags: RESET },
  ],
  [
    'AWS::CloudWatch::Alarm',
    {
      ThresholdMetricId: refusedViaCc16(
        'an alarm that compares against a range needs ThresholdMetricId',
        'keep ThresholdMetricId, or set ComparisonOperator to a value other than LessThanLowerOrGreaterThanUpperThreshold, LessThanLowerThreshold or GreaterThanUpperThreshold in the same deploy',
        {
          onlyWhileSiblingValue: {
            property: 'ComparisonOperator',
            values: [
              'LessThanLowerOrGreaterThanUpperThreshold',
              'LessThanLowerThreshold',
              'GreaterThanUpperThreshold',
            ],
          },
        }
      ),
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
      ...ALARM_10,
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
      BadgeEnabled: KEPT_10,
      EncryptionKey: RESET_10,
      FileSystemLocations: KEPT_10,
      ResourceAccessRole: RESET_10,
      SecondarySourceVersions: KEPT_10,
      SecondarySources: KEPT_10,
      SourceVersion: KEPT_10,
      Visibility: RESET_10,
      VpcConfig: KEPT_10,
    },
  ],
  [
    'AWS::CodeCommit::Repository',
    {
      KmsKeyId: RESET_14,
      RepositoryName: refusedViaCc14(
        'CloudFormation requires RepositoryName on update',
        'keep RepositoryName in the template'
      ),
      RepositoryDescription: RESET,
      Tags: RESET,
      Triggers: RESET,
    },
  ],
  [
    'AWS::Cognito::UserPool',
    {
      UsernameConfiguration: refusedViaCc16(
        'Cognito refuses every UsernameConfiguration update',
        'keep UsernameConfiguration in the template'
      ),
      UserPoolTier: KEPT_14,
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
        onlyWhileUndeclared: VERIFICATION_COMPANIONS,
        omitRemoval: 'Cloud Control would clear a verification setting that CloudFormation keeps',
      },
      AcrConfiguration: RESET_10,
      AliasAttributes: refusedViaCc10(
        'Cognito cannot change AliasAttributes after the user pool is created',
        'keep AliasAttributes in the template, or replace the user pool'
      ),
      AutoVerifiedAttributes: RESET_10,
      DcrConfiguration: RESET_10,
      DeletionProtection: KEPT_10,
      EmailConfiguration: RESET_10,
      IssuerConfiguration: KEPT_10,
      KeyConfiguration: RESET_10,
      LambdaConfig: RESET_10,
      // With EnabledMfas never declared, both engines keep MFA ON / OPTIONAL, so the plain removal
      // is sent.
      MfaConfiguration: refusedViaCc10(
        'Cognito cannot turn MFA off while EnabledMfas configures a factor',
        'remove EnabledMfas as well, or keep MfaConfiguration',
        { onlyWhileDeclared: ['EnabledMfas'] }
      ),
      Schema: refusedViaCc10(
        'Cognito cannot modify or delete existing schema attributes',
        'keep Schema in the template, or replace the user pool'
      ),
      SmsConfiguration: KEPT_10,
      UserPoolAddOns: RESET_10,
      UsernameAttributes: refusedViaCc10(
        'Cognito cannot change UsernameAttributes after the user pool is created',
        'keep UsernameAttributes in the template, or replace the user pool'
      ),
      WebAuthnRelyingPartyID: omitted10(
        'Cloud Control would clear a relying party id that CloudFormation keeps',
        ['EnabledMfas', 'WebAuthnFactorConfiguration', 'WebAuthnUserVerification']
      ),
    },
  ],
  ['AWS::DAX::ParameterGroup', { ParameterNameValues: KEPT }],
  [
    'AWS::DMS::EventSubscription',
    { Enabled: KEPT_12, Tags: RESET_12, EventCategories: RESET, SourceType: KEPT },
  ],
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
      ExecutionRoleArn: RESET_15,
      VpcConfig: RESET_15,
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
      HealthCheckPaths: KEPT_13,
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
      // Do not extrapolate this measurement to explicit, stack-specific route table IDs.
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
      AssociationDefaultRouteTableId: KEPT_10,
      AutoAcceptSharedAttachments: KEPT_10,
      DefaultRouteTablePropagation: KEPT_10,
      Description: KEPT_10,
      DnsSupport: KEPT_10,
      PropagationDefaultRouteTableId: KEPT_10,
      SecurityGroupReferencingSupport: TRANSIT_GATEWAY_SG_REFERENCING_10,
      Tags: RESET_10,
      TransitGatewayCidrBlocks: RESET_10,
      VpnEcmpSupport: KEPT_10,
    },
  ],
  [
    'AWS::EC2::VerifiedAccessInstance',
    {
      VerifiedAccessTrustProviders: KEPT_13,
      Description: KEPT,
      FipsEnabled: KEPT,
      Tags: RESET,
      CidrEndpointsCustomSubDomain: KEPT_11,
      LoggingConfigurations: RESET_11,
      VerifiedAccessTrustProviderIds: RESET_11,
    },
  ],
  ['AWS::ElastiCache::UserGroup', { Tags: RESET }],
  ['AWS::EventSchemas::Discoverer', { CrossAccount: KEPT_14, Description: KEPT, Tags: RESET }],
  [
    'AWS::EventSchemas::Schema',
    {
      Description: refused14(
        'EventBridge Schemas rejects an update with no change to the schema',
        'keep Description, or declare its new text beside a Content change (removing it beside one deploys, but AWS keeps the old text)',
        { onlyWhileSetUnchanged: 'Content' }
      ),
      Tags: RESET,
    },
  ],
  [
    'AWS::Events::Archive',
    {
      Description: archiveSetting('Description'),
      EventPattern: archiveSetting('EventPattern'),
      RetentionDays: archiveSetting('RetentionDays'),
      KmsKeyIdentifier: refusedViaCc10(
        'CloudFormation cannot update an archive without any mutable settings, and Cloud Control reports success while the archive keeps its key',
        'keep KmsKeyIdentifier, or keep Description, EventPattern or RetentionDays in the template',
        { onlyWhileUndeclared: ['Description', 'EventPattern', 'RetentionDays'] }
      ),
    },
  ],
  [
    'AWS::Events::EventBus',
    {
      Description: RESET,
      Tags: RESET,
      DeadLetterConfig: RESET_10,
      KmsKeyIdentifier: RESET_10,
      LogConfig: RESET_10,
      Policy: KEPT_10,
    },
  ],
  [
    'AWS::Events::Rule',
    {
      Description: RESET,
      State: RESET,
      EventPattern: RESET_9,
      ScheduleExpression: RESET_9,
      Tags: RESET_9,
      Targets: RESET_9,
      RoleArn: RESET_10,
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
    {
      InstanceProfileName: refused14(
        'CloudFormation requires InstanceProfileName on update',
        'keep InstanceProfileName in the template'
      ),
      KeyPair: RESET_14,
      ParentInstance: RESET_14,
      InstanceMetadataOptions: RESET_12,
      Logging: RESET_12,
      Placement: RESET_12,
      SecurityGroupIds: RESET_12,
      SnsTopicArn: RESET_12,
      SubnetId: RESET_12,
      TerminateInstanceOnCompletion: RESET_12,
      TerminateInstanceOnFailure: RESET_12,
      Description: RESET,
      InstanceTypes: RESET,
      ResourceTags: RESET,
      Tags: RESET,
    },
  ],
  [
    'AWS::Lambda::Function',
    {
      Architectures: RESET,
      Description: RESET,
      CodeSigningConfigArn: RESET_10,
      DeadLetterConfig: RESET_10,
      Environment: RESET_10,
      EphemeralStorage: RESET_10,
      FileSystemConfigs: RESET_10,
      Handler: KEPT_10,
      KmsKeyArn: RESET_10,
      Layers: RESET_10,
      LoggingConfig: RESET_10,
      MemorySize: RESET_10,
      RecursiveLoop: RESET_10,
      ReservedConcurrentExecutions: RESET_10,
      // With S3 code both engines keep the runtime, so only the ZipFile shape is refused.
      // cfn-verdict: cc-top-level-removal-refusals-batch-8
      Runtime: {
        ...refusedViaCc10(
          'CloudFormation fails this update ("Using the ZipFile attribute requires a runtime to be specified"), and Cloud Control reports success while Lambda keeps the old runtime',
          'keep Runtime in the template while Code declares ZipFile',
          { onlyWhileMemberDeclared: { property: 'Code', member: 'ZipFile' } }
        ),
        evidence: '#8673',
      },
      RuntimeManagementConfig: RESET_10,
      Tags: RESET_10,
      Timeout: RESET_10,
      TracingConfig: RESET_10,
      VpcConfig: RESET_10,
      CapacityProviderConfig: refusedViaCc11(
        'Lambda cannot remove CapacityProviderConfig from a function',
        'keep CapacityProviderConfig in the template, or replace the function'
      ),
      FunctionScalingConfig: RESET_11,
      ImageConfig: RESET_11,
      RuntimeConfig: KEPT_11,
    },
  ],
  [
    'AWS::Lex::Bot',
    {
      DataPrivacy: refused14(
        'CloudFormation requires DataPrivacy on update',
        'keep DataPrivacy in the template'
      ),
      ErrorLogSettings: RESET_14,
      IdleSessionTTLInSeconds: refused14(
        'CloudFormation requires IdleSessionTTLInSeconds on update',
        'keep IdleSessionTTLInSeconds in the template'
      ),
      Name: refused14('CloudFormation requires Name on update', 'keep Name in the template'),
      RoleArn: refused14(
        'CloudFormation requires RoleArn on update',
        'keep RoleArn in the template'
      ),
      BotTags: RESET,
      Description: RESET,
    },
  ],
  [
    'AWS::Lex::BotAlias',
    {
      BotVersion: RESET_14,
      ConversationLogSettings: RESET_14,
      SentimentAnalysisSettings: RESET_14,
      BotAliasLocaleSettings: RESET,
      BotAliasTags: RESET,
      Description: RESET,
    },
  ],
  [
    'AWS::Logs::LogGroup',
    {
      FieldIndexPolicies: RESET,
      RetentionInDays: RESET,
      Tags: RESET,
      DataProtectionPolicy: RESET_9,
      BearerTokenAuthenticationEnabled: RESET_10,
      DeletionProtectionEnabled: RESET_10,
      KmsKeyId: RESET_10,
      ResourcePolicyDocument: RESET_10,
    },
  ],
  ['AWS::MediaLive::Network', { Routes: KEPT, Tags: RESET }],
  ['AWS::MediaLive::SdiSource', { Mode: KEPT, Tags: RESET }],
  [
    'AWS::MemoryDB::ACL',
    {
      Tags: RESET,
      UserNames: refused11(
        'MemoryDB rejects an ACL update without user names ("Please specify the list of user names to be added or removed")',
        'keep UserNames in the template'
      ),
    },
  ],
  [
    'AWS::NetworkMonitor::Monitor',
    {
      AggregationPeriod: refused14(
        'Network Monitor rejects an update that sends no aggregation period',
        'keep AggregationPeriod in the template'
      ),
      Tags: RESET,
    },
  ],
  [
    'AWS::Omics::RunCache',
    { CacheBehavior: KEPT_13, Tags: RESET_13, Description: KEPT, Name: KEPT },
  ],
  [
    'AWS::Omics::SequenceStore',
    {
      S3AccessPolicy: RESET_16,
      AccessLogLocation: KEPT_13,
      FallbackLocation: KEPT_13,
      Description: KEPT,
      PropagatedSetLevelTags: RESET,
      Tags: RESET,
    },
  ],
  [
    'AWS::Redshift::EventSubscription',
    {
      EventCategories: KEPT,
      Severity: KEPT,
      SnsTopicArn: KEPT,
      SourceType: KEPT,
      Tags: RESET,
      Enabled: KEPT_11,
      SourceIds: KEPT_11,
    },
  ],
  ['AWS::Redshift::SnapshotSchedule', { Tags: RESET }],
  ['AWS::Rekognition::Collection', { Tags: RESET }],
  ['AWS::Rekognition::Project', { Tags: RESET }],
  [
    'AWS::ResilienceHub::App',
    {
      AppAssessmentSchedule: KEPT_14,
      EventSubscriptions: KEPT_14,
      PermissionModel: KEPT_14,
      Description: KEPT,
      ResiliencyPolicyArn: KEPT,
      Tags: RESET,
    },
  ],
  ['AWS::Route53::CidrCollection', { Locations: RESET }],
  ['AWS::Route53::TrafficPolicy', { Comment: RESET }],
  [
    'AWS::Route53Resolver::ResolverRule',
    {
      DelegationRecord: KEPT_14,
      ResolverEndpointId: KEPT_14,
      TargetIps: KEPT_13,
      Name: KEPT,
      Tags: RESET,
    },
  ],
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
      ArchivePolicy: RESET_10,
      ContentBasedDeduplication: RESET_10,
      DeliveryStatusLogging: RESET_10,
      FifoThroughputScope: refusedViaCc10(
        'SNS rejects a null FIFO throughput scope',
        'keep FifoThroughputScope in the template'
      ),
      KmsMasterKeyId: RESET_10,
      Subscription: RESET_10,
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
      ContentBasedDeduplication: RESET_10,
      DeduplicationScope: KEPT_10,
      FifoThroughputLimit: KEPT_10,
      KmsDataKeyReusePeriodSeconds: RESET_10,
      KmsMasterKeyId: RESET_10,
    },
  ],
  [
    'AWS::SSM::Document',
    {
      Tags: RESET,
      VersionName: kept8876(
        'Cloud Control would publish a new default version, without the name, of a YAML document CloudFormation leaves as it is'
      ),
    },
  ],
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
  [
    'AWS::StepFunctions::StateMachine',
    {
      DefinitionString: KEPT_14,
      Tags: RESET,
      TracingConfiguration: KEPT,
      EncryptionConfiguration: KEPT_10,
      LoggingConfiguration: KEPT_10,
    },
  ],
  [
    'AWS::StepFunctions::StateMachineAlias',
    {
      Description: KEPT,
      RoutingConfiguration: refused10(
        'Step Functions requires RoutingConfiguration or DeploymentPreference on an alias',
        'declare DeploymentPreference in the same deploy, or keep RoutingConfiguration',
        { onlyWhileUndeclared: ['DeploymentPreference'] }
      ),
      StateMachineArn: KEPT_10,
    },
  ],
  ['AWS::Transcribe::VocabularyFilter', { Tags: RESET }],
  ['AWS::Transfer::Profile', { Tags: RESET, CertificateIds: KEPT_11 }],
  [
    'AWS::VerifiedPermissions::PolicyStore',
    { DeletionProtection: RESET_14, Description: RESET, Schema: KEPT, Tags: RESET },
  ],
  ['AWS::VerifiedPermissions::PolicyTemplate', { Name: KEPT_14, Description: RESET }],
];
