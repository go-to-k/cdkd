/**
 * #8040 batch 12, us-east-1. Each pair removes one top-level key on an
 * in-place update through Cloud Control and through CloudFormation, with
 * service reads before and after. S3 Tables used
 * `--recreate-via-cc-api` followed by `--pin-cc-api`. Earlier batches import
 * these measurements for types they already list.
 *
 * cfn-verdict: cc-top-level-removal-refusals-batch-12 (dated in scripts/cfn-verdicts.ts)
 */
import { KEPT_13, RESET_13, refused13 } from './cc-top-level-removals-batch-13.js';
import type { CcRemovalMeasurement } from './cc-top-level-removals.js';

const BATCH_12 = { measuredOn: '2026-12-21', evidence: '#8040' } as const;
export const RESET_12: CcRemovalMeasurement = { ...BATCH_12, verdict: 'reset' };
export const KEPT_12: CcRemovalMeasurement = { ...BATCH_12, verdict: 'kept-cfn-parity' };

export function refused12(cause: string, nextStep: string): CcRemovalMeasurement {
  return { ...BATCH_12, verdict: 'refuse-cfn-fails', cause, nextStep };
}

export const CC_TOP_LEVEL_REMOVALS_BATCH_12: ReadonlyArray<
  readonly [string, Readonly<Record<string, CcRemovalMeasurement>>]
> = [
  ['AWS::APIPortal::Product', { Description: KEPT_12, Tags: RESET_12 }],
  [
    'AWS::APIPortal::ProductDisplayOrder',
    { Contents: KEPT_12, OverviewPageArn: KEPT_12, ProductPageArns: KEPT_12 },
  ],
  ['AWS::APIPortal::ProductPage', { Tags: RESET_12 }],
  [
    'AWS::APS::Workspace',
    {
      AlertManagerDefinition: RESET_12,
      Alias: RESET_12,
      Tags: RESET_12,
      WorkspaceConfiguration: KEPT_12,
    },
  ],
  [
    'AWS::AmplifyUIBuilder::Form',
    {
      Cta: RESET_12,
      DataType: RESET_12,
      Fields: RESET_12,
      FormActionType: RESET_12,
      LabelDecorator: RESET_12,
      Name: refused12(
        'CloudFormation and Cloud Control both require Name on update',
        'keep Name in the template'
      ),
      SchemaVersion: RESET_12,
      SectionalElements: RESET_12,
      Style: RESET_12,
      Tags: RESET_12,
    },
  ],
  ['AWS::AppStream::AppBlock', { Tags: RESET_12 }],
  [
    'AWS::BCM::Dashboard',
    {
      Description: RESET_12,
      Name: refused12(
        'CloudFormation and Cloud Control both require Name on update',
        'keep Name in the template'
      ),
      Tags: RESET_12,
    },
  ],
  [
    'AWS::Bedrock::Blueprint',
    { KmsEncryptionContext: RESET_13, KmsKeyId: RESET_13, Tags: RESET_12 },
  ],
  ['AWS::Bedrock::IntelligentPromptRouter', { Tags: RESET_12 }],
  ['AWS::BedrockAgentCore::BrowserCustom', { Tags: RESET_12 }],
  ['AWS::CleanRooms::AnalysisTemplate', { Description: KEPT_12, Tags: RESET_12 }],
  [
    'AWS::CleanRooms::Collaboration',
    { AnalyticsEngine: KEPT_13, IsMetricsEnabled: KEPT_12, Tags: RESET_12 },
  ],
  [
    'AWS::CleanRooms::Membership',
    { DefaultJobResultConfiguration: KEPT_13, DefaultResultConfiguration: KEPT_13, Tags: RESET_12 },
  ],
  ['AWS::Connect::AgentStatus', { Description: KEPT_12, DisplayOrder: KEPT_12, Tags: RESET_12 }],
  ['AWS::Connect::ContactFlow', { Description: KEPT_12, Tags: RESET_12 }],
  ['AWS::Connect::DataTable', { Description: RESET_12, Tags: RESET_12 }],
  [
    'AWS::Connect::DataTableAttribute',
    { Primary: RESET_13, Description: RESET_12, Validation: RESET_12 },
  ],
  [
    'AWS::Connect::HoursOfOperation',
    {
      HoursOfOperationOverrides: KEPT_13,
      ParentHoursOfOperations: RESET_13,
      Description: RESET_12,
      Tags: RESET_12,
    },
  ],
  [
    'AWS::Connect::PredefinedAttribute',
    {
      AttributeConfiguration: RESET_13,
      Values: refused12(
        'Amazon Connect requires Values on a predefined attribute update',
        'keep Values and specify the desired list'
      ),
    },
  ],
  [
    'AWS::Connect::Queue',
    {
      OutboundCallerConfig: RESET_13,
      QuickConnectArns: RESET_13,
      Status: KEPT_13,
      Description: KEPT_12,
      MaxContacts: RESET_12,
      Tags: RESET_12,
    },
  ],
  ['AWS::Connect::QuickConnect', { Description: KEPT_12, Tags: RESET_12 }],
  [
    'AWS::Connect::RoutingProfile',
    {
      AgentAvailabilityTimer: refused12(
        'Amazon Connect requires AgentAvailabilityTimer or AgentAvailabilityTimerResetCriteria and the resource schema only offers the former',
        'keep AgentAvailabilityTimer on the routing profile'
      ),
      ManualAssignmentQueueConfigs: RESET_12,
      QueueConfigs: RESET_12,
      Tags: RESET_12,
    },
  ],
  [
    'AWS::Connect::SecurityProfile',
    {
      HierarchyRestrictedResources: KEPT_13,
      TagRestrictedResources: KEPT_13,
      Description: KEPT_12,
      Permissions: KEPT_12,
      Tags: RESET_12,
    },
  ],
  [
    'AWS::Connect::Workspace',
    {
      Associations: RESET_13,
      Theme: refused13(
        'Amazon Connect rejects a workspace theme update without a theme',
        'keep Theme in the template'
      ),
      Visibility: refused13(
        'Amazon Connect rejects a workspace update without Visibility',
        'keep Visibility in the template'
      ),
      Description: KEPT_12,
      Tags: RESET_12,
      Title: KEPT_12,
    },
  ],
  [
    'AWS::DMS::Endpoint',
    {
      CertificateArn: RESET_13,
      DynamoDbSettings: KEPT_13,
      IbmDb2Settings: KEPT_13,
      KinesisSettings: KEPT_13,
      SybaseSettings: KEPT_13,
      DatabaseName: KEPT_12,
      EndpointIdentifier: KEPT_12,
      MySqlSettings: KEPT_12,
      Port: KEPT_12,
      PostgreSqlSettings: KEPT_12,
      ServerName: KEPT_12,
      SslMode: KEPT_12,
      Tags: RESET_12,
      Username: KEPT_12,
    },
  ],
  ['AWS::DevOpsAgent::AgentSpace', { Description: KEPT_12, Locale: KEPT_12, Tags: RESET_12 }],
  ['AWS::EntityResolution::IdNamespace', { Description: KEPT_12, Tags: RESET_12 }],
  ['AWS::EntityResolution::MatchingWorkflow', { Description: KEPT_12, Tags: RESET_12 }],
  [
    'AWS::EventsV2::EventBus',
    { Description: RESET_12, StorageConfiguration: RESET_12, Tags: RESET_12 },
  ],
  [
    'AWS::ImageBuilder::ImagePipeline',
    {
      Description: RESET_12,
      DistributionConfigurationArn: RESET_12,
      EnhancedImageMetadataEnabled: RESET_12,
      ExecutionRole: RESET_12,
      ImageTags: RESET_12,
      ImageTestsConfiguration: RESET_12,
      LoggingConfiguration: RESET_12,
      Schedule: RESET_12,
      Status: RESET_12,
      Tags: RESET_12,
    },
  ],
  ['AWS::ImageBuilder::ImageRecipe', { Tags: RESET_12 }],
  [
    'AWS::ImageBuilder::LifecyclePolicy',
    { Description: RESET_12, Status: RESET_12, Tags: RESET_12 },
  ],
  [
    'AWS::IoT::Command',
    {
      Deprecated: KEPT_13,
      Description: KEPT_12,
      DisplayName: KEPT_12,
      Payload: KEPT_12,
      Tags: RESET_12,
    },
  ],
  [
    'AWS::IoT::DomainConfiguration',
    {
      AuthenticationType: KEPT_13,
      TlsConfig: KEPT_13,
      DomainConfigurationStatus: KEPT_12,
      Tags: RESET_12,
    },
  ],
  [
    'AWS::IoT::ProvisioningTemplate',
    {
      Enabled: KEPT_13,
      PreProvisioningHook: KEPT_13,
      Description: KEPT_12,
      ProvisioningRoleArn: refused12(
        'CloudFormation and Cloud Control both require ProvisioningRoleArn on update',
        'keep ProvisioningRoleArn in the template'
      ),
      Tags: RESET_12,
      TemplateBody: refused12(
        'CloudFormation and Cloud Control both require TemplateBody on update',
        'keep TemplateBody in the template'
      ),
    },
  ],
  ['AWS::IoT::RoleAlias', { CredentialDurationSeconds: KEPT_12, Tags: RESET_12 }],
  ['AWS::IoT::ThingType', { DeprecateThingType: RESET_13, Tags: RESET_12 }],
  ['AWS::IoT::TopicRule', { Tags: RESET_12 }],
  [
    'AWS::IoTTwinMaker::ComponentType',
    { Description: RESET_12, IsSingleton: RESET_12, PropertyDefinitions: RESET_12, Tags: RESET_12 },
  ],
  ['AWS::IoTTwinMaker::Entity', { Description: KEPT_12, Tags: RESET_12 }],
  ['AWS::IoTTwinMaker::Scene', { Description: KEPT_12, Tags: RESET_12 }],
  ['AWS::IoTTwinMaker::Workspace', { Description: KEPT_12, Tags: RESET_12 }],
  ['AWS::IoTWireless::Destination', { Description: KEPT_12, RoleArn: KEPT_12, Tags: RESET_12 }],
  ['AWS::MediaConnect::DestinationEndpoint', { Description: KEPT_12, Tags: RESET_12 }],
  [
    'AWS::MediaConnect::Flow',
    {
      EncodingConfig: KEPT_13,
      FlowSize: refused13(
        'MediaConnect cannot change the FlowSize of an existing flow',
        'keep FlowSize in the template'
      ),
      NdiConfig: refused13(
        'MediaConnect cannot remove the NdiConfig of an existing flow',
        'keep NdiConfig in the template'
      ),
      Maintenance: refused12(
        'MediaConnect does not allow removal of a flow maintenance window set by the template',
        'keep Maintenance or specify a different maintenance window'
      ),
      SourceFailoverConfig: KEPT_12,
      SourceMonitoringConfig: RESET_12,
      Tags: RESET_12,
    },
  ],
  [
    'AWS::MediaConnect::FlowOutput',
    {
      CidrAllowList: KEPT_13,
      Destination: KEPT_13,
      Encryption: RESET_13,
      MaxLatency: KEPT_13,
      NdiAudioReferenceLevel: KEPT_13,
      NdiOutputTimecodeSource: KEPT_13,
      NdiProgramName: refused13(
        'MediaConnect cannot remove an NdiProgramName set on an existing output',
        'keep NdiProgramName in the template'
      ),
      Port: KEPT_13,
      Protocol: KEPT_13,
      RemoteId: KEPT_13,
      Description: KEPT_12,
      MinLatency: KEPT_12,
      OutputStatus: KEPT_12,
      SmoothingLatency: KEPT_12,
      StreamId: KEPT_12,
      Tags: RESET_12,
    },
  ],
  [
    'AWS::MediaConnect::RouterInput',
    {
      ContentQualityAnalysisConfiguration: KEPT_12,
      MaintenanceConfiguration: KEPT_12,
      Tags: RESET_12,
    },
  ],
  ['AWS::MediaConnect::RouterNetworkInterface', { Tags: RESET_12 }],
  [
    'AWS::MediaConnect::RouterOutput',
    { FabricConfiguration: KEPT_12, MaintenanceConfiguration: KEPT_12, Tags: RESET_12 },
  ],
  ['AWS::MediaConnect::SourceEndpoint', { Description: KEPT_12, Tags: RESET_12 }],
  [
    'AWS::MediaLive::Input',
    {
      MediaConnectFlows: KEPT_13,
      MulticastSettings: KEPT_13,
      RoleArn: KEPT_13,
      SdiSources: KEPT_13,
      Smpte2110ReceiverGroupSettings: RESET_13,
      SrtSettings: KEPT_13,
      Name: KEPT_12,
      Sources: KEPT_12,
      Tags: RESET_12,
    },
  ],
  ['AWS::MediaLive::Multiplex', { Tags: RESET_12 }],
  [
    'AWS::MediaPackage::Channel',
    { Description: RESET_12, EgressAccessLogs: RESET_12, IngressAccessLogs: RESET_12 },
  ],
  [
    'AWS::MediaPackage::OriginEndpoint',
    {
      Authorization: RESET_13,
      ChannelId: refused13(
        'CloudFormation requires ChannelId on update',
        'keep ChannelId in the template'
      ),
      DashPackage: refused12(
        'MediaPackage requires exactly one packaging type and rejects switching types in place',
        'keep DashPackage or create a new origin endpoint for a different packaging type'
      ),
      Description: RESET_12,
      HlsPackage: refused12(
        'MediaPackage requires exactly one packaging type and rejects switching types in place',
        'keep HlsPackage or create a new origin endpoint for a different packaging type'
      ),
      ManifestName: RESET_12,
      MssPackage: refused12(
        'MediaPackage requires exactly one packaging type and rejects switching types in place',
        'keep MssPackage or create a new origin endpoint for a different packaging type'
      ),
      Origination: RESET_12,
      StartoverWindowSeconds: RESET_12,
      Tags: RESET_12,
      TimeDelaySeconds: RESET_12,
      Whitelist: RESET_12,
    },
  ],
  ['AWS::MediaPackage::PackagingGroup', { Authorization: RESET_13, EgressAccessLogs: RESET_12 }],
  [
    'AWS::MediaTailor::Channel',
    {
      Audiences: RESET_13,
      FillerSlate: refused13(
        'MediaTailor requires a filler slate on a linear channel',
        'keep FillerSlate in the template'
      ),
      TimeShiftConfiguration: RESET_13,
      LogConfiguration: RESET_12,
      Tags: RESET_12,
    },
  ],
  [
    'AWS::MediaTailor::Function',
    {
      Description: RESET_12,
      Tags: RESET_12,
    },
  ],
  [
    'AWS::QBusiness::Application',
    {
      AttachmentsConfiguration: KEPT_13,
      AutoSubscriptionConfiguration: KEPT_13,
      PersonalizationConfiguration: KEPT_13,
      QAppsConfiguration: KEPT_13,
      RoleArn: KEPT_13,
      Description: KEPT_12,
      Tags: RESET_12,
    },
  ],
  ['AWS::S3Tables::Table', { Compaction: KEPT_12, SnapshotManagement: KEPT_12, Tags: RESET_12 }],
  [
    'AWS::SMSVOICE::ConfigurationSet',
    {
      EventDestinations: RESET_13,
      ProtectConfigurationId: RESET_13,
      DefaultSenderId: RESET_12,
      MessageFeedbackEnabled: refused12(
        'AWS End User Messaging SMS rejects a missing messageFeedbackEnabled on a configuration set update',
        'set MessageFeedbackEnabled to false to disable message feedback'
      ),
      Tags: RESET_12,
    },
  ],
  ['AWS::SMSVOICE::OptOutList', { Tags: RESET_12 }],
  [
    'AWS::SMSVOICE::ProtectConfiguration',
    { CountryRuleSet: RESET_13, DeletionProtectionEnabled: KEPT_13, Tags: RESET_12 },
  ],
  ['AWS::SageMaker::AIWorkloadConfig', { Tags: RESET_12 }],
];
