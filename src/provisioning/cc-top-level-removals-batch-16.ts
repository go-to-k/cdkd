/** cfn-verdict: cc-top-level-removal-refusals-batch-16 (dated in scripts/cfn-verdicts.ts) */
import type { CcRemovalMeasurement } from './cc-top-level-removals.js';

type Condition = Omit<
  CcRemovalMeasurement,
  'verdict' | 'measuredOn' | 'evidence' | 'cause' | 'nextStep' | 'onlyViaCloudControl'
>;
const BATCH_16 = { measuredOn: '2026-12-24', evidence: '#8040' } as const;
export const RESET_16: CcRemovalMeasurement = { ...BATCH_16, verdict: 'reset' };
export const KEPT_16: CcRemovalMeasurement = { ...BATCH_16, verdict: 'kept-cfn-parity' };
const BATCH_9153 = { measuredOn: '2026-12-24', evidence: '#9153' } as const;
export const KEPT_9153: CcRemovalMeasurement = { ...BATCH_9153, verdict: 'kept-cfn-parity' };
export function refused9153(
  cause: string,
  nextStep: string,
  when?: Condition
): CcRemovalMeasurement {
  return { ...BATCH_9153, verdict: 'refuse-cfn-fails', cause, nextStep, ...when };
}
const BATCH_9489 = { measuredOn: '2026-12-27', evidence: '#9489' } as const;
const RESET_9489: CcRemovalMeasurement = { ...BATCH_9489, verdict: 'reset' };
function required9489(property: string): CcRemovalMeasurement {
  return {
    ...BATCH_9489,
    verdict: 'refuse-cfn-fails',
    cause: `${property} is a required property, so CloudFormation and Cloud Control both reject the update`,
    nextStep: `keep ${property} in the template`,
  };
}
export const RESET_9678: CcRemovalMeasurement = {
  measuredOn: '2026-12-29',
  verdict: 'reset',
  evidence: '#9678',
};
export const TAGS_RESET_9081: CcRemovalMeasurement = {
  measuredOn: '2026-12-24',
  verdict: 'reset',
  evidence: '#9081',
};
export function refused16(cause: string, nextStep: string, when?: Condition): CcRemovalMeasurement {
  return { ...BATCH_16, verdict: 'refuse-cfn-fails', cause, nextStep, ...when };
}
export function refusedViaCc16(
  cause: string,
  nextStep: string,
  when?: Condition
): CcRemovalMeasurement {
  return { ...refused16(cause, nextStep, when), onlyViaCloudControl: true };
}

/** Rows of batch 3's types, here to keep that file short. */
export const IN_BATCH_3_16 = {
  contactList: {
    AttributesSchema: RESET_9678,
    Description: { measuredOn: '2026-12-12', evidence: '#8040', verdict: 'reset' },
  },
  fleet: {
    ComputeConfiguration: refused16(
      'CodeBuild requires ComputeConfiguration while ComputeType is ATTRIBUTE_BASED_COMPUTE',
      'keep ComputeConfiguration, or set ComputeType to a value other than ATTRIBUTE_BASED_COMPUTE in the same deploy',
      { onlyWhileSiblingValue: { property: 'ComputeType', values: ['ATTRIBUTE_BASED_COMPUTE'] } }
    ),
  },
  repositoryCreationTemplate: {
    ImageTagMutabilityExclusionFilters: refused16(
      'ECR requires ImageTagMutabilityExclusionFilters while ImageTagMutability is IMMUTABLE_WITH_EXCLUSION or MUTABLE_WITH_EXCLUSION',
      'keep ImageTagMutabilityExclusionFilters, or set ImageTagMutability to a value other than IMMUTABLE_WITH_EXCLUSION or MUTABLE_WITH_EXCLUSION in the same deploy',
      {
        onlyWhileSiblingValue: {
          property: 'ImageTagMutability',
          values: ['IMMUTABLE_WITH_EXCLUSION', 'MUTABLE_WITH_EXCLUSION'],
        },
      }
    ),
  },
  schema: {
    CheckpointVersion: refused16(
      'without CheckpointVersion Glue has nothing to change, or no checkpoint for a Compatibility change',
      'keep CheckpointVersion, or change Description and leave Compatibility as it is in the same deploy',
      { unlessSiblingChanges: ['Description'], liftNeedsUnchanged: 'Compatibility' }
    ),
    Description: refused16(
      'AWS drops the removal of Description, and Glue rejects an update with nothing else to change',
      'keep Description in the template (beside a change to CheckpointVersion, or to Compatibility with CheckpointVersion declared, the removal deploys, but AWS keeps the value)',
      { unlessSiblingChanges: ['CheckpointVersion', 'Compatibility'], keptWhenAllowed: true }
    ),
  },
} as const;

export const CC_TOP_LEVEL_REMOVALS_BATCH_16: ReadonlyArray<
  readonly [string, Readonly<Record<string, CcRemovalMeasurement>>]
> = [
  [
    'AWS::APIPortal::DiscoveryConfiguration',
    { DiscoveryFeatures: RESET_16, ExcludedResources: RESET_16, Tags: RESET_16 },
  ],
  ['AWS::ApiGateway::Account', { CloudWatchRoleArn: RESET_16 }],
  ['AWS::BackupExternal::Appliance', { Tags: RESET_16 }],
  [
    'AWS::Bedrock::EnforcedGuardrailConfiguration',
    { ModelEnforcement: RESET_16, SelectiveContentGuarding: RESET_16 },
  ],
  [
    'AWS::CloudFormation::HookDefaultVersion',
    {
      TypeName: refused16(
        'CloudFormation requires TypeName and VersionId together, or TypeVersionArn alone',
        'keep TypeName in the template',
        { onlyWhileUndeclared: ['TypeVersionArn'] }
      ),
      TypeVersionArn: refused16(
        'CloudFormation requires TypeName and VersionId together, or TypeVersionArn alone',
        'keep TypeVersionArn in the template',
        { onlyWhileUndeclared: ['VersionId'] }
      ),
      VersionId: refused16(
        'CloudFormation requires TypeName and VersionId together, or TypeVersionArn alone',
        'keep VersionId in the template',
        { onlyWhileUndeclared: ['TypeVersionArn'] }
      ),
    },
  ],
  [
    'AWS::CloudFormation::ResourceDefaultVersion',
    {
      TypeName: refused16(
        'CloudFormation requires TypeName and VersionId together, or TypeVersionArn alone',
        'keep TypeName in the template',
        { onlyWhileUndeclared: ['TypeVersionArn'] }
      ),
      TypeVersionArn: refused16(
        'CloudFormation requires TypeName and VersionId together, or TypeVersionArn alone',
        'keep TypeVersionArn in the template',
        { onlyWhileUndeclared: ['VersionId'] }
      ),
      VersionId: refused16(
        'CloudFormation requires TypeName and VersionId together, or TypeVersionArn alone',
        'keep VersionId in the template',
        { onlyWhileUndeclared: ['TypeVersionArn'] }
      ),
    },
  ],
  [
    'AWS::CloudWatch::Alert',
    {
      Description: RESET_16,
      NotificationRules: RESET_16,
      NotificationsEnabled: RESET_16,
      Tags: RESET_16,
    },
  ],
  [
    'AWS::Connect::AnalyticsDashboard',
    {
      DataSegments: required9489('DataSegments'),
      Description: RESET_9489,
      FilterOptions: RESET_9489,
      Filters: RESET_9489,
      Name: required9489('Name'),
      OwnerId: RESET_9489,
      Status: required9489('Status'),
      Tags: RESET_9489,
      Widgets: required9489('Widgets'),
    },
  ],
  [
    'AWS::Connect::AnalyticsWidget',
    {
      Description: RESET_9489,
      MetricConfiguration: required9489('MetricConfiguration'),
      Name: required9489('Name'),
      Presentation: required9489('Presentation'),
      Status: required9489('Status'),
      Tags: RESET_9489,
    },
  ],
  [
    'AWS::Connect::EmailAddress',
    { AliasConfigurations: RESET_16, Description: KEPT_16, DisplayName: KEPT_16, Tags: RESET_16 },
  ],
  [
    'AWS::Connect::InstanceStorageConfig',
    {
      KinesisFirehoseConfig: refused16(
        'Connect requires KinesisFirehoseConfig while StorageType is KINESIS_FIREHOSE',
        'keep KinesisFirehoseConfig, or set StorageType to a value other than KINESIS_FIREHOSE in the same deploy',
        { onlyWhileSiblingValue: { property: 'StorageType', values: ['KINESIS_FIREHOSE'] } }
      ),
      KinesisStreamConfig: refused16(
        'Connect requires KinesisStreamConfig while StorageType is KINESIS_STREAM',
        'keep KinesisStreamConfig, or set StorageType to a value other than KINESIS_STREAM in the same deploy',
        { onlyWhileSiblingValue: { property: 'StorageType', values: ['KINESIS_STREAM'] } }
      ),
      KinesisVideoStreamConfig: refused16(
        'Connect requires KinesisVideoStreamConfig while StorageType is KINESIS_VIDEO_STREAM',
        'keep KinesisVideoStreamConfig in the template',
        { onlyWhileSiblingValue: { property: 'StorageType', values: ['KINESIS_VIDEO_STREAM'] } }
      ),
      S3Config: refused16(
        'Connect requires S3Config while StorageType is S3',
        'keep S3Config in the template',
        { onlyWhileSiblingValue: { property: 'StorageType', values: ['S3'] } }
      ),
    },
  ],
  [
    'AWS::Connect::Metric',
    { Description: KEPT_16, PositiveTrendIndicator: KEPT_16, Tags: RESET_16 },
  ],
  ['AWS::Connect::Rule', { PreEvaluationFilters: RESET_16, Tags: RESET_16 }],
  [
    'AWS::Connect::ViewVersion',
    {
      VersionDescription: refused16(
        'Connect refuses every update of a view version',
        'keep VersionDescription in the template'
      ),
    },
  ],
  [
    'AWS::Connect::ContactFlowAlias',
    {
      ContactFlowVersion: refused9153(
        'Connect requires ContactFlowVersion on every contact flow alias',
        'keep ContactFlowVersion in the template'
      ),
      Description: KEPT_9153,
      Name: refused9153(
        'Connect requires Name on every contact flow alias',
        'keep Name in the template'
      ),
    },
  ],
  [
    'AWS::CustomerProfiles::IntentDefinition',
    {
      Intents: refused16(
        'Intents is a required property, so CloudFormation and Cloud Control both reject the update',
        'keep Intents in the template'
      ),
      Tags: RESET_16,
    },
  ],
  ['AWS::Deadline::Monitor', { Tags: RESET_16 }],
  ['AWS::Detective::Graph', { Tags: RESET_16 }],
  [
    'AWS::DevOpsAgent::Asset',
    {
      Metadata: refused16(
        'the DevOps Agent handler refuses to clear Metadata',
        'keep Metadata in the template'
      ),
    },
  ],
  ['AWS::DevOpsAgent::Trigger', { Status: RESET_16 }],
  [
    'AWS::Glue::IdentityCenterConfiguration',
    { Scopes: KEPT_16, UserBackgroundSessionsEnabled: KEPT_16 },
  ],
  ['AWS::Glue::Integration', { Description: KEPT_16, Tags: RESET_16 }],
  ['AWS::IdentityStore::Group', { Description: RESET_16 }],
  [
    'AWS::IdentityStore::User',
    {
      Birthdate: RESET_16,
      DisplayName: refused16(
        'the Identity Store requires DisplayName on every user',
        'keep DisplayName in the template'
      ),
      Locale: RESET_16,
      Name: RESET_16,
      NickName: RESET_16,
      PreferredLanguage: RESET_16,
      ProfileUrl: RESET_16,
      Timezone: RESET_16,
      Title: RESET_16,
      UserType: RESET_16,
      Website: RESET_16,
    },
  ],
  ['AWS::InspectorV2::CodeSecurityIntegration', { Name: KEPT_16, Tags: RESET_16, Type: KEPT_16 }],
  ['AWS::ObservabilityAdmin::DatasetIntegration', { Tags: RESET_16 }],
  ['AWS::ObservabilityAdmin::S3TableIntegration', { Tags: RESET_16 }],
  ['AWS::ObservabilityAdmin::TelemetryRule', { Tags: RESET_16 }],
  [
    'AWS::RTBFabric::InboundExternalLink',
    {
      LinkAttributes: refused16(
        'RTB Fabric cannot update this setting after creation',
        'keep LinkAttributes in the template'
      ),
      Tags: RESET_16,
    },
  ],
  ['AWS::Redshift::QEV2IdcApplication', { Tags: RESET_16 }],
  [
    'AWS::Redshift::RedshiftIdcApplication',
    { AuthorizedTokenIssuerList: KEPT_16, IdentityNamespace: KEPT_16, Tags: RESET_16 },
  ],
  [
    'AWS::ResilienceHubV2::Service',
    {
      Assertions: RESET_16,
      AssociatedSystems: KEPT_16,
      DependencyDiscovery: KEPT_16,
      Description: KEPT_16,
      DevOpsAgentConfiguration: KEPT_16,
      InputSources: RESET_16,
      PermissionModel: KEPT_16,
      PolicyArn: KEPT_16,
      ReportConfiguration: KEPT_16,
      Tags: RESET_16,
    },
  ],
  ['AWS::ResilienceHubV2::ServiceFunction', { Description: KEPT_16 }],
  [
    'AWS::ResilienceHubV2::TestTemplate',
    {
      Actions: refused16(
        'Actions is a required property, so CloudFormation and Cloud Control both reject the update',
        'keep Actions in the template'
      ),
      Description: RESET_16,
      EvaluationCriteria: refused16(
        'EvaluationCriteria is a required property, so CloudFormation and Cloud Control both reject the update',
        'keep EvaluationCriteria in the template'
      ),
      Tags: RESET_16,
      VersionDescription: refused16(
        'the description of a template version cannot be removed on its own',
        'keep VersionDescription, or change EvaluationCriteria or Actions in the same deploy',
        { unlessSiblingChanges: ['Actions', 'EvaluationCriteria'] }
      ),
    },
  ],
  ['AWS::S3::AccessGrantsInstance', { IdentityCenterArn: KEPT_16, Tags: TAGS_RESET_9081 }],
  ['AWS::SES::VdmAttributes', { DashboardAttributes: RESET_16, GuardianAttributes: RESET_16 }],
  [
    'AWS::SSO::Application',
    { Description: KEPT_16, PortalOptions: KEPT_16, Status: KEPT_16, Tags: RESET_16 },
  ],
  ['AWS::SSO::Instance', { Name: KEPT_16, Tags: RESET_16 }],
  [
    'AWS::SageMaker::ImageVersion',
    {
      Horovod: refused16(
        'the SageMaker handler fails every image version update that removes Horovod',
        'keep Horovod in the template'
      ),
      JobType: refused16(
        'the SageMaker handler fails every image version update that removes JobType',
        'keep JobType in the template'
      ),
      MLFramework: refused16(
        'the SageMaker handler fails every image version update that removes MLFramework',
        'keep MLFramework in the template'
      ),
      Processor: refused16(
        'the SageMaker handler fails every image version update that removes Processor',
        'keep Processor in the template'
      ),
      ProgrammingLang: refused16(
        'the SageMaker handler fails every image version update that removes ProgrammingLang',
        'keep ProgrammingLang in the template'
      ),
      ReleaseNotes: refused16(
        'the SageMaker handler fails every image version update that removes ReleaseNotes',
        'keep ReleaseNotes in the template'
      ),
      VendorGuidance: refused16(
        'the SageMaker handler fails every image version update that removes VendorGuidance',
        'keep VendorGuidance in the template'
      ),
    },
  ],
  [
    'AWS::SecurityAgent::Application',
    { DefaultKmsKeyId: KEPT_16, RoleArn: KEPT_16, Tags: RESET_16 },
  ],
  [
    'AWS::SecurityLake::DataLake',
    {
      EncryptionConfiguration: KEPT_16,
      LifecycleConfiguration: KEPT_16,
      ReplicationConfiguration: KEPT_16,
      Tags: RESET_16,
    },
  ],
  ['AWS::SecurityLake::Subscriber', { SubscriberDescription: KEPT_16, Tags: RESET_16 }],
  [
    'AWS::Transfer::WebApp',
    { AccessEndpoint: KEPT_16, Tags: RESET_16, WebAppCustomization: KEPT_16, WebAppUnits: KEPT_16 },
  ],
];
