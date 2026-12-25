/** cfn-verdict: cc-top-level-removal-refusals-batch-7 (dated in scripts/cfn-verdicts.ts) */
import { KEPT_16, RESET_16, refused16 } from './cc-top-level-removals-batch-16.js';
import { RESET_15 } from './cc-top-level-removals-batch-15.js';
import { RESET_8874 } from './cc-lifted-removal-rows.js';
import { KEPT_14, RESET_14, kept8876, refused14 } from './cc-top-level-removals-batch-14.js';
import { KEPT_13, RESET_13, kept8797, refused13 } from './cc-top-level-removals-batch-13.js';
import { KEPT_12, RESET_12, refused12 } from './cc-top-level-removals-batch-12.js';
import { KEPT_9, RESET_9 } from './cc-top-level-removals-batch-9.js';
import { requiredInBatch8 } from './cc-top-level-removals-batch-8.js';
import type { CcRemovalMeasurement } from './cc-top-level-removals.js';

const BATCH_7 = { measuredOn: '2026-12-13', evidence: '#8040' } as const;
const RESET: CcRemovalMeasurement = { ...BATCH_7, verdict: 'reset' };
const KEPT: CcRemovalMeasurement = { ...BATCH_7, verdict: 'kept-cfn-parity' };
const RESET_9269: CcRemovalMeasurement = {
  measuredOn: '2026-12-25',
  evidence: '#9269',
  verdict: 'reset',
};

const SEGMENT: CcRemovalMeasurement = {
  ...KEPT,
  omitRemoval: 'Cloud Control can reject the unchanged SegmentGroups dimensions during update',
};

function refused(cause: string, nextStep: string): CcRemovalMeasurement {
  return { ...BATCH_7, verdict: 'refuse-cfn-fails', cause, nextStep };
}

export const CC_TOP_LEVEL_REMOVALS_BATCH_7: ReadonlyArray<
  readonly [string, Readonly<Record<string, CcRemovalMeasurement>>]
> = [
  ['AWS::AmazonMQ::Configuration', { Description: RESET, Tags: RESET }],
  [
    'AWS::AmplifyUIBuilder::Component',
    {
      CollectionProperties: RESET_14,
      ComponentType: RESET_14,
      Name: refused14(
        'Amplify requires a component name on update ("Entity name cannot be empty")',
        'keep Name in the template'
      ),
      BindingProperties: RESET,
      Children: RESET,
      Overrides: RESET,
      Properties: RESET,
      SchemaVersion: RESET,
      SourceId: RESET,
      Tags: RESET,
      Events: RESET_9,
      Variants: RESET_9,
    },
  ],
  [
    'AWS::AmplifyUIBuilder::Theme',
    {
      Name: refused(
        'Amplify UI Builder requires a nonempty theme name on update',
        'keep Name in the theme template'
      ),
      Overrides: RESET,
      Tags: RESET,
      Values: RESET,
    },
  ],
  [
    'AWS::AppIntegrations::Application',
    {
      ApplicationType: KEPT_14,
      IsService: KEPT_14,
      ApplicationConfig: KEPT,
      Description: KEPT,
      IframeConfig: KEPT,
      InitializationTimeout: KEPT,
      Tags: RESET,
      AuthConfig: KEPT_9,
      Permissions: KEPT_9,
    },
  ],
  ['AWS::AppIntegrations::EventIntegration', { Description: KEPT, Tags: RESET }],
  [
    'AWS::AppStream::Stack',
    {
      AccessEndpoints: KEPT_13,
      ApplicationSettings: KEPT_13,
      StorageConnectors: KEPT_13,
      ContentRedirection: KEPT,
      Description: KEPT,
      DisplayName: KEPT,
      EmbedHostDomains: KEPT,
      FeedbackURL: KEPT,
      RedirectURL: KEPT,
      StorageConnectorAuthentication: KEPT,
      StreamingExperienceSettings: KEPT,
      Tags: RESET,
      UserSettings: KEPT,
      AgentAccessConfig: KEPT_9,
    },
  ],
  ['AWS::Bedrock::ApplicationInferenceProfile', { Tags: RESET }],
  ['AWS::Bedrock::AutomatedReasoningPolicy', { Description: KEPT, Tags: RESET }],
  [
    'AWS::Bedrock::DataAutomationLibrary',
    {
      Tags: RESET_13,
      LibraryDescription: refused(
        'Bedrock Data Automation rejects an update without a library description even when tags remain',
        'keep LibraryDescription in the template with a nonempty description'
      ),
    },
  ],
  [
    'AWS::Bedrock::DataAutomationProject',
    {
      KmsEncryptionContext: RESET_13,
      KmsKeyId: RESET_13,
      CustomOutputConfiguration: RESET_12,
      OverrideConfiguration: RESET,
      ProjectDescription: RESET,
      StandardOutputConfiguration: refused(
        'Bedrock Data Automation requires a non-null standard output configuration on update',
        'keep StandardOutputConfiguration in the project template'
      ),
      Tags: RESET,
    },
  ],
  [
    'AWS::Bedrock::Guardrail',
    {
      AutomatedReasoningPolicyConfig: RESET_13,
      KmsKeyArn: RESET_13,
      CrossRegionConfig: RESET_12,
      ContentPolicyConfig: RESET,
      ContextualGroundingPolicyConfig: RESET,
      Description: RESET,
      SensitiveInformationPolicyConfig: RESET,
      Tags: RESET,
      TopicPolicyConfig: RESET,
      WordPolicyConfig: RESET,
    },
  ],
  [
    'AWS::Bedrock::Prompt',
    {
      CustomerEncryptionKeyArn: RESET_13,
      Description: RESET,
      Tags: RESET,
      DefaultVariant: RESET_9,
    },
  ],
  ['AWS::Bedrock::Session', { SessionMetadata: RESET, Tags: RESET }],
  ['AWS::BedrockAgentCore::BrowserProfile', { Tags: RESET }],
  ['AWS::BedrockAgentCore::CodeInterpreterCustom', { Tags: RESET }],
  [
    'AWS::BedrockAgentCore::ConfigurationBundle',
    { KmsKeyArn: KEPT_13, Description: KEPT, Tags: RESET },
  ],
  ['AWS::BedrockAgentCore::Dataset', { Description: KEPT, Tags: RESET }],
  ['AWS::Cases::CaseRule', { Description: RESET, Tags: RESET }],
  ['AWS::Cases::Domain', { Tags: RESET }],
  ['AWS::Cases::Field', { Attributes: RESET, Description: RESET, Tags: RESET }],
  ['AWS::Cases::Layout', { Tags: RESET }],
  [
    'AWS::Cases::Template',
    {
      Description: RESET,
      LayoutConfiguration: RESET,
      RequiredFields: RESET,
      Rules: RESET,
      Status: RESET,
      Tags: RESET,
    },
  ],
  [
    'AWS::CodeArtifact::PackageGroup',
    { OriginConfiguration: RESET_14, ContactInfo: KEPT, Description: KEPT, Tags: RESET },
  ],
  ['AWS::Config::StoredQuery', { QueryDescription: KEPT, Tags: RESET }],
  [
    'AWS::CustomerProfiles::Domain',
    {
      DataStore: kept8797('a Cloud Control remove drags the read-only Readiness'),
      DeadLetterQueueUrl: KEPT_13,
      DefaultEncryptionKey: KEPT_13,
      Matching: KEPT_13,
      RuleBasedMatching: kept8797('a Cloud Control remove drags the read-only Status'),
      Tags: RESET,
    },
  ],
  [
    'AWS::CustomerProfiles::ObjectType',
    {
      TemplateId: refused16(
        'an object type needs a template or its own fields and keys ("Missing fields")',
        'keep TemplateId, or declare Fields and Keys in the same deploy',
        { onlyWhileUndeclared: ['Fields', 'Keys'] }
      ),
      Fields: refused14(
        'the keys of an object type refer to its fields ("Missing fields")',
        'keep Fields in the template',
        { onlyWhileDeclared: ['Keys'], onlyWhileUndeclared: ['TemplateId'] }
      ),
      EncryptionKey: RESET_13,
      Keys: refused13(
        'Customer Profiles rejects an object type update without Keys',
        'keep Keys in the template'
      ),
      SourceLastUpdatedTimestampFormat: RESET_13,
      AllowProfileCreation: RESET,
      ExpirationDays: RESET,
      MaxProfileObjectCount: RESET,
      SourcePriority: RESET,
      Tags: RESET,
    },
  ],
  [
    'AWS::CustomerProfiles::SegmentDefinition',
    { Tags: RESET_13, Description: SEGMENT, SegmentSort: SEGMENT },
  ],
  [
    'AWS::DataBrew::Dataset',
    { Format: KEPT, FormatOptions: KEPT, PathOptions: RESET, Tags: RESET },
  ],
  ['AWS::DataBrew::Ruleset', { Tags: RESET_14, Description: RESET }],
  ['AWS::Deadline::Farm', { CostScaleFactor: KEPT, Description: KEPT, Tags: RESET }],
  ['AWS::Deadline::Limit', { Description: KEPT }],
  [
    'AWS::Deadline::Queue',
    {
      JobAttachmentSettings: KEPT_14,
      JobRunAsUser: KEPT_14,
      RoleArn: KEPT_14,
      AllowedStorageProfileIds: RESET,
      DefaultBudgetAction: KEPT,
      Description: KEPT,
      RequiredFileSystemLocationNames: RESET,
      SchedulingConfiguration: KEPT,
      Tags: RESET,
    },
  ],
  ['AWS::Deadline::StorageProfile', { FileSystemLocations: RESET }],
  [
    'AWS::EMRServerless::Application',
    {
      IdentityCenterConfiguration: KEPT_16,
      AutoStartConfiguration: KEPT_14,
      ImageConfiguration: kept8876(
        'Cloud Control would clear a custom image that CloudFormation keeps'
      ),
      InitialCapacity: RESET_14,
      InteractiveConfiguration: KEPT_14,
      MaximumCapacity: KEPT_14,
      MonitoringConfiguration: KEPT_14,
      NetworkConfiguration: KEPT_14,
      ReleaseLabel: refused14(
        'CloudFormation requires ReleaseLabel on update',
        'keep ReleaseLabel in the template'
      ),
      WorkerTypeSpecifications: KEPT_14,
      Architecture: KEPT,
      AutoStopConfiguration: KEPT,
      RuntimeConfiguration: KEPT,
      SchedulerConfiguration: KEPT,
      Tags: RESET,
    },
  ],
  ['AWS::ElastiCache::ParameterGroup', { Properties: KEPT, Tags: RESET }],
  ['AWS::EntityResolution::SchemaMapping', { Description: KEPT, Tags: RESET }],
  [
    'AWS::GameLift::MatchmakingConfiguration',
    {
      GameSessionData: KEPT_13,
      GameSessionQueueArns: KEPT_13,
      NotificationTarget: KEPT_13,
      RuleSetArn: KEPT_13,
      AdditionalPlayerCount: KEPT,
      BackfillMode: KEPT,
      FlexMatchMode: KEPT,
      GameProperties: KEPT,
      AcceptanceTimeoutSeconds: KEPT,
      CustomEventData: KEPT,
      Description: KEPT,
      Tags: RESET,
    },
  ],
  ['AWS::GreengrassV2::ComponentVersion', { Tags: RESET }],
  [
    'AWS::IoTSiteWise::Gateway',
    {
      GatewayName: refused13(
        'CloudFormation requires GatewayName on update',
        'keep GatewayName in the template'
      ),
      GatewayCapabilitySummaries: KEPT,
      Tags: RESET,
    },
  ],
  ['AWS::IoTWireless::DeviceProfile', { Tags: RESET }],
  [
    'AWS::IoTWireless::MulticastGroup',
    { AssociateWirelessDevice: KEPT_13, Description: KEPT, Name: KEPT, Tags: RESET },
  ],
  [
    'AWS::IoTWireless::NetworkAnalyzerConfiguration',
    {
      WirelessDevices: refused13(
        'AWS IoT Wireless rejects the update with the devices in both its add and remove lists',
        'keep WirelessDevices in the template'
      ),
      WirelessGateways: refused13(
        'AWS IoT Wireless rejects the update with the gateways in both its add and remove lists',
        'keep WirelessGateways in the template'
      ),
      Description: KEPT,
      Tags: RESET,
      TraceContent: KEPT,
    },
  ],
  ['AWS::IoTWireless::ServiceProfile', { Tags: RESET }],
  ['AWS::IoTWireless::WirelessGateway', { Description: KEPT, Name: KEPT, Tags: RESET }],
  [
    'AWS::LicenseManager::LicenseConfiguration',
    {
      DisassociateWhenNotFound: KEPT_13,
      LicenseCountHardLimit: KEPT_13,
      LicenseExpiry: RESET_13,
      ProductInformationList: KEPT_13,
      Description: KEPT,
      LicenseCount: KEPT,
      Tags: RESET,
    },
  ],
  ['AWS::MSK::Configuration', { Description: RESET_9269 }],
  [
    'AWS::MediaPackageV2::OriginEndpoint',
    {
      DashManifests: refused14(
        'an origin endpoint needs at least one manifest ("NUM_MANIFESTS_LOW")',
        'keep DashManifests, or declare another manifest in the same deploy',
        { onlyWhileUndeclared: ['HlsManifests', 'LowLatencyHlsManifests', 'MssManifests'] }
      ),
      HlsManifests: RESET_14,
      LowLatencyHlsManifests: RESET_14,
      MssManifests: refused14(
        'an origin endpoint needs at least one manifest ("NUM_MANIFESTS_LOW")',
        'keep MssManifests in the template',
        { onlyWhileUndeclared: ['DashManifests', 'HlsManifests', 'LowLatencyHlsManifests'] }
      ),
      ForceEndpointErrorConfiguration: RESET_12,
      Description: RESET,
      Segment: RESET,
      StartoverWindowSeconds: RESET,
      StreamNameOutputMode: refused(
        'MediaPackage V2 makes the stream name output mode immutable after endpoint creation',
        'keep the original StreamNameOutputMode in the template'
      ),
      Tags: RESET,
      UriSeparator: KEPT,
    },
  ],
  [
    'AWS::MediaTailor::PlaybackConfiguration',
    {
      FunctionMapping: RESET_13,
      AdConditioningConfiguration: RESET_12,
      AdsPersonalizationTimeouts: RESET_12,
      Bumper: RESET_12,
      ConfigurationAliases: RESET_12,
      LogConfiguration: refused12(
        'MediaTailor rejects removal of LogConfiguration with “PlaybackConfigurationName must be provided” even with Name unchanged',
        'keep LogConfiguration and update its settings explicitly'
      ),
      SlateAdUrl: RESET_12,
      AdDecisionServerConfiguration: RESET,
      AdsPersonalizationConcurrency: RESET,
      AvailSuppression: RESET,
      BeaconingConfiguration: RESET,
      CdnConfiguration: RESET,
      DashConfiguration: RESET,
      HlsConfiguration: KEPT,
      InsertionMode: RESET,
      LivePreRollConfiguration: RESET,
      ManifestProcessingRules: KEPT,
      PersonalizationThresholdSeconds: RESET,
      Tags: RESET,
    },
  ],
  ['AWS::MemoryDB::ParameterGroup', { Tags: RESET }],
  [
    'AWS::NetworkManager::Connection',
    { ConnectedLinkId: RESET_14, LinkId: RESET_14, Description: RESET, Tags: RESET },
  ],
  [
    'AWS::NetworkManager::Device',
    {
      AWSLocation: KEPT,
      Description: KEPT,
      Location: KEPT,
      Model: KEPT,
      SerialNumber: KEPT,
      SiteId: KEPT,
      Tags: RESET,
      Type: KEPT,
      Vendor: KEPT,
    },
  ],
  ['AWS::NetworkManager::GlobalNetwork', { Description: KEPT, Tags: RESET }],
  [
    'AWS::NetworkManager::Link',
    {
      Bandwidth: requiredInBatch8('Bandwidth'),
      Description: KEPT,
      Provider: KEPT,
      Tags: RESET,
      Type: KEPT,
    },
  ],
  ['AWS::NetworkManager::Site', { Description: KEPT, Location: KEPT, Tags: RESET }],
  [
    'AWS::Omics::RunGroup',
    { MaxCpus: KEPT, MaxDuration: KEPT, MaxGpus: KEPT, MaxRuns: KEPT, Name: KEPT, Tags: RESET },
  ],
  ['AWS::Redshift::ClusterParameterGroup', { Parameters: RESET, Tags: RESET }],
  [
    'AWS::ResilienceHub::ResiliencyPolicy',
    { DataLocationConstraint: KEPT, PolicyDescription: KEPT, Tags: RESET },
  ],
  [
    'AWS::ResilienceHubV2::Policy',
    {
      AvailabilitySlo: KEPT,
      DataRecovery: KEPT,
      Description: KEPT,
      MultiAz: KEPT,
      MultiRegion: KEPT,
      Tags: RESET,
    },
  ],
  ['AWS::ResilienceHubV2::System', { Description: KEPT, Tags: RESET }],
  ['AWS::ResilienceHubV2::UserJourney', { Description: KEPT, PolicyArn: KEPT }],
  ['AWS::SageMaker::ModelCard', { Tags: RESET }],
  [
    'AWS::SageMaker::ModelPackage',
    {
      Tags: RESET_15,
      AdditionalInferenceSpecifications: KEPT_13,
      ApprovalDescription: RESET_8874,
      ModelApprovalStatus: KEPT_12,
      SkipModelValidation: KEPT_12,
      CustomerMetadataProperties: RESET,
    },
  ],
  ['AWS::Wisdom::KnowledgeBase', { RenderingConfiguration: RESET_16, Tags: RESET }],
  [
    'AWS::Wisdom::MessageTemplate',
    {
      GroupingConfiguration: KEPT_16,
      DefaultAttributes: KEPT,
      Description: KEPT,
      Language: KEPT,
      Tags: RESET,
    },
  ],
  [
    'AWS::Wisdom::QuickResponse',
    {
      GroupingConfiguration: RESET_14,
      Channels: KEPT_13,
      ContentType: KEPT,
      Description: RESET,
      IsActive: KEPT,
      Language: KEPT,
      ShortcutKey: RESET,
      Tags: RESET,
    },
  ],
];
