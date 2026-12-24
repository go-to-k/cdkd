/** cfn-verdict: cc-top-level-removal-refusals-batch-13 (dated in scripts/cfn-verdicts.ts) */
import { KEPT_16, RESET_16, refused16 } from './cc-top-level-removals-batch-16.js';
import { KEPT_15, RESET_15, refused15, refusedViaCc15 } from './cc-top-level-removals-batch-15.js';
import { KEPT_8874, keptWithReadOnly8874, unlessChanged8874 } from './cc-lifted-removal-rows.js';
import { KEPT_14, RESET_14, RESET_8876, refused14 } from './cc-top-level-removals-batch-14.js';
import type { CcRemovalMeasurement } from './cc-top-level-removals.js';

const BATCH_13 = { measuredOn: '2026-12-21', evidence: '#8040' } as const;
export const RESET_13: CcRemovalMeasurement = { ...BATCH_13, verdict: 'reset' };
export const KEPT_13: CcRemovalMeasurement = { ...BATCH_13, verdict: 'kept-cfn-parity' };

const MEASURED_8797 = { measuredOn: '2026-12-21', evidence: '#8797' } as const;
export const RESET_8797: CcRemovalMeasurement = { ...MEASURED_8797, verdict: 'reset' };

export function kept8797(omitRemoval: string): CcRemovalMeasurement {
  return { ...MEASURED_8797, verdict: 'kept-cfn-parity', omitRemoval };
}

const OMICS_OMIT =
  'Cloud Control refuses any patch of a workflow whose read model holds an empty parameter ' +
  'description, while CloudFormation keeps the value';
const OMICS_KEPT: CcRemovalMeasurement = { ...KEPT_13, omitRemoval: OMICS_OMIT };
const OMICS_KEPT_8798: CcRemovalMeasurement = {
  measuredOn: '2026-12-21',
  evidence: '#8798',
  verdict: 'kept-cfn-parity',
  omitRemoval: OMICS_OMIT,
};

export function refused13(
  cause: string,
  nextStep: string,
  when?: Pick<CcRemovalMeasurement, 'onlyWhileDeclared' | 'onlyWhileUndeclared'>
): CcRemovalMeasurement {
  return { ...BATCH_13, verdict: 'refuse-cfn-fails', cause, nextStep, ...when };
}

export function refusedViaCc13(
  cause: string,
  nextStep: string,
  when?: Pick<CcRemovalMeasurement, 'onlyWhileDeclared' | 'onlyWhileUndeclared'>
): CcRemovalMeasurement {
  return { ...refused13(cause, nextStep, when), onlyViaCloudControl: true };
}

function lastGuardrailPolicy13(policy: string, others: string[]): CcRemovalMeasurement {
  return refused13(
    'Amazon Q in Connect refuses an AI guardrail update that removes its last policy',
    `keep ${policy}, or keep another policy configuration in the template`,
    { onlyWhileUndeclared: others }
  );
}

/** cfn-verdict: cc-top-level-removal-refusals-batch-13 (dated in scripts/cfn-verdicts.ts) */
function lastEncryptionSpelling13(other: string): CcRemovalMeasurement {
  return refused13(
    'Storage Gateway keeps SSE-KMS while KMSKey is declared, and CloudFormation fails the update (KMSKey is set, but EncryptionType is set to SseS3)',
    'keep EncryptionType or KMSEncrypted, or remove KMSKey in the same deploy to return to SSE-S3',
    { onlyWhileDeclared: ['KMSKey'], onlyWhileUndeclared: [other] }
  );
}
const SGW_ENCRYPTION_13 = {
  EncryptionType: lastEncryptionSpelling13('KMSEncrypted'),
  KMSEncrypted: lastEncryptionSpelling13('EncryptionType'),
  KMSKey: { ...RESET_13, removeReadBack: ['EncryptionType', 'KMSEncrypted'] },
} as const satisfies Record<string, CcRemovalMeasurement>;

export const CC_TOP_LEVEL_REMOVALS_BATCH_13: ReadonlyArray<
  readonly [string, Readonly<Record<string, CcRemovalMeasurement>>]
> = [
  [
    'AWS::AppStream::AppBlockBuilder',
    {
      AccessEndpoints: RESET_13,
      Description: KEPT_13,
      DisableIMDSV1: KEPT_13,
      DisplayName: KEPT_13,
      EnableDefaultInternetAccess: KEPT_13,
      IamRoleArn: RESET_13,
      Tags: RESET_13,
    },
  ],
  [
    'AWS::AppStream::Application',
    {
      Tags: RESET_15,
      Description: KEPT_13,
      DisplayName: KEPT_13,
      LaunchParameters: KEPT_13,
      WorkingDirectory: KEPT_13,
    },
  ],
  ['AWS::AppStream::Entitlement', { Description: KEPT_13 }],
  [
    'AWS::AppStream::Fleet',
    {
      ComputeCapacity: KEPT_15,
      DomainJoinInfo: KEPT_15,
      ImageArn: KEPT_15,
      ImageName: KEPT_15,
      MaxConcurrentSessions: KEPT_15,
      MaxSessionsPerInstance: KEPT_15,
      Platform: KEPT_15,
      RootVolumeConfig: KEPT_15,
      SessionScriptS3Location: KEPT_15,
      UsbDeviceFilterStrings: KEPT_15,
      Description: KEPT_13,
      DisableIMDSV1: KEPT_13,
      DisconnectTimeoutInSeconds: KEPT_13,
      DisplayName: KEPT_13,
      EnableDefaultInternetAccess: KEPT_13,
      IamRoleArn: KEPT_13,
      IdleDisconnectTimeoutInSeconds: KEPT_13,
      MaxUserDurationInSeconds: KEPT_13,
      StreamView: KEPT_13,
      Tags: RESET_13,
      VpcConfig: KEPT_13,
    },
  ],
  [
    'AWS::AppStream::ImageBuilder',
    { AgentAccessConfig: RESET_15, Description: RESET_13, DisplayName: RESET_13, Tags: RESET_13 },
  ],
  [
    'AWS::Bedrock::DataSource',
    {
      DataDeletionPolicy: KEPT_13,
      Description: RESET_13,
      ServerSideEncryptionConfiguration: RESET_13,
    },
  ],
  [
    'AWS::Bedrock::Flow',
    {
      CustomerEncryptionKeyArn: RESET_13,
      Definition: refused13(
        'Amazon Bedrock requires one of Definition, DefinitionString or DefinitionS3Location',
        'keep Definition, or declare DefinitionString or DefinitionS3Location',
        { onlyWhileUndeclared: ['DefinitionString', 'DefinitionS3Location'] }
      ),
      Description: RESET_13,
      ExecutionRoleArn: refused13(
        'CloudFormation requires ExecutionRoleArn on update',
        'keep ExecutionRoleArn in the template'
      ),
      Name: refused13('CloudFormation requires Name on update', 'keep Name in the template'),
      Tags: RESET_13,
      TestAliasTags: RESET_13,
    },
  ],
  [
    'AWS::Bedrock::FlowAlias',
    { ConcurrencyConfiguration: RESET_13, Description: RESET_13, Tags: RESET_13 },
  ],
  ['AWS::Bedrock::KnowledgeBase', { Description: RESET_13, Tags: RESET_13 }],
  [
    'AWS::BedrockAgentCore::Evaluator',
    { Description: KEPT_13, KmsKeyArn: KEPT_13, Tags: RESET_13 },
  ],
  ['AWS::BedrockAgentCore::GatewayRateLimit', { Description: RESET_13 }],
  ['AWS::BedrockAgentCore::GatewayRule', { Conditions: KEPT_13, Description: KEPT_13 }],
  [
    'AWS::BedrockAgentCore::Harness',
    {
      EnvironmentArtifact: RESET_15,
      Memory: keptWithReadOnly8874('Memory.ManagedMemoryConfiguration.Arn'),
      Hooks: KEPT_14,
      Skills: KEPT_14,
      AllowedTools: KEPT_13,
      AuthorizerConfiguration: RESET_13,
      Environment: kept8797(
        'a Cloud Control remove drags the read-only runtime ARN, ID and name, while ' +
          'CloudFormation keeps the environment'
      ),
      EnvironmentVariables: KEPT_13,
      MaxIterations: KEPT_13,
      MaxTokens: KEPT_13,
      SystemPrompt: KEPT_13,
      Tags: RESET_13,
      TimeoutSeconds: KEPT_13,
      Tools: KEPT_13,
      Truncation: KEPT_13,
    },
  ],
  ['AWS::BedrockAgentCore::HarnessEndpoint', { Description: KEPT_13, Tags: RESET_13 }],
  ['AWS::BedrockAgentCore::PaymentManager', { Description: KEPT_13, Tags: RESET_13 }],
  [
    'AWS::BedrockAgentCore::Runtime',
    {
      CapacityProviderConfiguration: refusedViaCc15(
        'AgentCore cannot add or remove the capacity provider configuration of an existing runtime',
        'keep CapacityProviderConfiguration in the template'
      ),
      PlatformVersion: KEPT_15,
      ProtocolConfiguration: RESET_15,
      FilesystemConfigurations: RESET_14,
      HooksConfiguration: RESET_14,
      ResourceConfigurations: RESET_14,
      AuthorizerConfiguration: RESET_13,
      Description: RESET_13,
      EnvironmentVariables: RESET_13,
      LifecycleConfiguration: RESET_13,
      NetworkConfiguration: refusedViaCc13(
        'CloudFormation requires NetworkConfiguration on update',
        'keep NetworkConfiguration in the template'
      ),
      RequestHeaderConfiguration: RESET_13,
      Tags: RESET_13,
    },
  ],
  ['AWS::Chatbot::CustomAction', { AliasName: KEPT_13, Attachments: RESET_13, Tags: RESET_13 }],
  [
    'AWS::CleanRooms::ConfiguredTableAssociation',
    { ConfiguredTableAssociationAnalysisRules: RESET_13, Description: KEPT_13, Tags: RESET_13 },
  ],
  [
    'AWS::Connect::ContactFlowModule',
    { Description: KEPT_13, ExternalInvocationConfiguration: KEPT_13, Tags: RESET_13 },
  ],
  ['AWS::Connect::ContactFlowModuleAlias', { Description: KEPT_13 }],
  [
    'AWS::Connect::EvaluationForm',
    {
      AIVersion: KEPT_16,
      AutoEvaluationConfiguration: RESET_14,
      ReviewConfiguration: RESET_14,
      TargetConfiguration: RESET_14,
      Description: KEPT_13,
      Items: refused13('CloudFormation requires Items on update', 'keep Items in the template'),
      LanguageConfiguration: RESET_13,
      Status: refused13('CloudFormation requires Status on update', 'keep Status in the template'),
      Tags: RESET_13,
      Title: refused13('CloudFormation requires Title on update', 'keep Title in the template'),
    },
  ],
  ['AWS::Connect::Notification', { Tags: RESET_13 }],
  ['AWS::Connect::PhoneNumber', { Description: RESET_13, Tags: RESET_13 }],
  ['AWS::Connect::Prompt', { Description: KEPT_13, Tags: RESET_13 }],
  [
    'AWS::Connect::TaskTemplate',
    {
      Constraints: refused13(
        'Amazon Connect requires Constraints on a task template update',
        'keep Constraints in the template'
      ),
      ContactHooks: RESET_13,
      Description: RESET_13,
      Fields: refused13(
        'The Connect task template handler fails when Fields is absent',
        'keep Fields in the template'
      ),
      Name: refused13(
        'Amazon Connect requires Name on a task template update',
        'keep Name in the template'
      ),
      Status: refused13(
        'Amazon Connect requires Status on a task template update',
        'keep Status in the template'
      ),
      Tags: RESET_13,
    },
  ],
  ['AWS::Connect::UseCase', { Tags: RESET_13 }],
  [
    'AWS::Connect::User',
    {
      DirectoryUserId: KEPT_16,
      AfterContactWorkConfigs: KEPT_13,
      AutoAcceptConfigs: KEPT_13,
      HierarchyGroupArn: RESET_13,
      IdentityInfo: refused13(
        'Amazon Connect rejects a user identity update without IdentityInfo',
        'keep IdentityInfo in the template'
      ),
      PersistentConnectionConfigs: KEPT_13,
      PhoneConfig: RESET_8876,
      PhoneNumberConfigs: KEPT_13,
      Tags: RESET_13,
      UserProficiencies: RESET_13,
      VoiceEnhancementConfigs: KEPT_13,
    },
  ],
  ['AWS::Connect::UserHierarchyGroup', { Tags: RESET_13 }],
  ['AWS::Connect::View', { Description: KEPT_13, Tags: RESET_13 }],
  ['AWS::Connect::Vocabulary', { Tags: RESET_13 }],
  ['AWS::CustomerProfiles::EventStream', { Tags: RESET_13 }],
  [
    'AWS::CustomerProfiles::EventTrigger',
    {
      IntentFilterDefinition: KEPT_14,
      Description: KEPT_13,
      EventTriggerLimits: KEPT_13,
      SegmentFilter: KEPT_13,
      Tags: RESET_13,
    },
  ],
  [
    'AWS::DataZone::Domain',
    {
      SingleSignOn: refused16(
        'DataZone cannot change single sign-on once it is enabled',
        'keep SingleSignOn in the template',
        { onlyWhileRecordedMember: { property: 'SingleSignOn', member: 'Type', value: 'IAM_IDC' } }
      ),
      Description: KEPT_13,
      DomainExecutionRole: KEPT_13,
      Tags: RESET_13,
    },
  ],
  ['AWS::DataZone::DomainUnit', { Description: RESET_13 }],
  ['AWS::DataZone::FormType', { Description: RESET_13, Status: KEPT_13 }],
  [
    'AWS::DataZone::ProjectProfile',
    {
      EnvironmentConfigurations: KEPT_14,
      AllowCustomProjectResourceTags: KEPT_13,
      Description: KEPT_13,
      ProjectResourceTags: KEPT_13,
      ProjectResourceTagsDescription: KEPT_13,
      Status: KEPT_13,
    },
  ],
  ['AWS::DirectConnect::DirectConnectGateway', { Tags: RESET_13 }],
  [
    'AWS::DirectConnect::DirectConnectGatewayAssociation',
    {
      AllowedPrefixesToDirectConnectGateway: refused13(
        'The allowed prefixes of a Direct Connect gateway association cannot become empty',
        'keep AllowedPrefixesToDirectConnectGateway in the template'
      ),
    },
  ],
  [
    'AWS::EC2::EC2Fleet',
    {
      // With a capacity change beside it, EC2 judges the Context itself, which needs a real one.
      Context: refused13(
        'EC2 rejects the fleet update with nothing to modify',
        'keep Context in the template'
      ),
      ExcessCapacityTerminationPolicy: unlessChanged8874(
        refused13(
          'EC2 rejects the fleet update with nothing to modify',
          'keep ExcessCapacityTerminationPolicy in the template'
        ),
        'TargetCapacitySpecification'
      ),
    },
  ],
  [
    'AWS::EC2::Host',
    { AutoPlacement: RESET_13, HostMaintenance: RESET_13, HostRecovery: RESET_13, Tags: RESET_13 },
  ],
  ['AWS::EC2::VPNConcentrator', { Tags: RESET_13 }],
  [
    'AWS::EMR::Cluster',
    {
      AutoTerminationPolicy: RESET_13,
      ManagedScalingPolicy: RESET_13,
      StepConcurrencyLevel: KEPT_13,
      Tags: RESET_13,
    },
  ],
  ['AWS::GameLift::Build', { Name: KEPT_13, Tags: RESET_13, Version: KEPT_13 }],
  [
    'AWS::GameLift::ContainerGroupDefinition',
    {
      GameServerContainerDefinition: KEPT_13,
      SupportContainerDefinitions: KEPT_13,
      Tags: RESET_13,
      VersionDescription: RESET_13,
    },
  ],
  [
    'AWS::GameLift::Fleet',
    {
      EC2InboundPermissions: RESET_16,
      DesiredEC2Instances: KEPT_15,
      Locations: RESET_15,
      MaxSize: KEPT_15,
      MinSize: KEPT_15,
      NewGameSessionProtectionPolicy: KEPT_15,
      ResourceCreationLimitPolicy: KEPT_15,
      RuntimeConfiguration: refused15(
        'the GameLift handler rejects an update without RuntimeConfiguration',
        'keep RuntimeConfiguration in the template'
      ),
      ScalingPolicies: RESET_15,
      Tags: RESET_15,
      AnywhereConfiguration: KEPT_13,
      Description: KEPT_13,
      MetricGroups: KEPT_13,
    },
  ],
  ['AWS::GameLift::Script', { Name: KEPT_13, Tags: RESET_13, Version: KEPT_13 }],
  [
    'AWS::GroundStation::Config',
    {
      ConfigData: refused13(
        'CloudFormation requires ConfigData on update',
        'keep ConfigData in the template'
      ),
      Name: refused13('CloudFormation requires Name on update', 'keep Name in the template'),
      Tags: RESET_13,
    },
  ],
  ['AWS::GroundStation::DataflowEndpointGroup', { Tags: RESET_13 }],
  [
    'AWS::GroundStation::MissionProfile',
    {
      Name: refused15('CloudFormation requires Name on update', 'keep Name in the template'),
      ContactPostPassDurationSeconds: KEPT_13,
      ContactPrePassDurationSeconds: KEPT_13,
      DataflowEdges: refused13(
        'CloudFormation requires DataflowEdges on update',
        'keep DataflowEdges in the template'
      ),
      MinimumViableContactDurationSeconds: refused13(
        'CloudFormation requires MinimumViableContactDurationSeconds on update',
        'keep MinimumViableContactDurationSeconds in the template'
      ),
      StreamsKmsKey: KEPT_13,
      StreamsKmsRole: KEPT_13,
      Tags: RESET_13,
      TelemetrySinkConfigArn: KEPT_13,
      TrackingConfigArn: refused13(
        'CloudFormation requires TrackingConfigArn on update',
        'keep TrackingConfigArn in the template'
      ),
    },
  ],
  [
    'AWS::IoT::CACertificate',
    { AutoRegistrationStatus: KEPT_13, RegistrationConfig: KEPT_13, Tags: RESET_13 },
  ],
  ['AWS::IoT::MitigationAction', { Tags: RESET_13 }],
  [
    'AWS::IoTSiteWise::ComputationModel',
    {
      ComputationModelConfiguration: refused13(
        'CloudFormation requires ComputationModelConfiguration on update',
        'keep ComputationModelConfiguration in the template'
      ),
      ComputationModelDataBinding: refused13(
        'CloudFormation requires ComputationModelDataBinding on update',
        'keep ComputationModelDataBinding in the template'
      ),
      ComputationModelDescription: RESET_13,
      ComputationModelName: refused13(
        'CloudFormation requires ComputationModelName on update',
        'keep ComputationModelName in the template'
      ),
      Tags: RESET_13,
    },
  ],
  ['AWS::IoTWireless::TaskDefinition', { Name: KEPT_13, Tags: RESET_13, Update: KEPT_13 }],
  [
    'AWS::IoTWireless::WirelessDevice',
    { Description: KEPT_13, LoRaWAN: KEPT_13, Name: KEPT_13, Positioning: KEPT_13, Tags: RESET_13 },
  ],
  ['AWS::LicenseManager::ReportGenerator', { Description: RESET_13, Tags: RESET_13 }],
  [
    'AWS::Lightsail::Alarm',
    {
      DatapointsToAlarm: KEPT_13,
      NotificationEnabled: KEPT_13,
      NotificationTriggers: KEPT_13,
      TreatMissingData: RESET_13,
    },
  ],
  [
    'AWS::Lightsail::Bucket',
    {
      AccessRules: RESET_13,
      ObjectVersioning: RESET_13,
      ReadOnlyAccessAccounts: RESET_13,
      ResourcesReceivingAccess: RESET_13,
      Tags: RESET_13,
    },
  ],
  ['AWS::Lightsail::Certificate', { Tags: RESET_13 }],
  [
    'AWS::Lightsail::Container',
    {
      ContainerServiceDeployment: KEPT_13,
      IsDisabled: RESET_13,
      PrivateRegistryAccess: RESET_8797,
      Tags: RESET_13,
    },
  ],
  [
    'AWS::Lightsail::Database',
    {
      BackupRetention: KEPT_14,
      CaCertificateIdentifier: KEPT_13,
      PreferredBackupWindow: KEPT_13,
      PreferredMaintenanceWindow: KEPT_13,
      PubliclyAccessible: KEPT_13,
      Tags: RESET_13,
    },
  ],
  ['AWS::Lightsail::DatabaseSnapshot', { Tags: RESET_13 }],
  ['AWS::Lightsail::Disk', { AddOns: RESET_13, Tags: RESET_13 }],
  ['AWS::Lightsail::DiskSnapshot', { Tags: RESET_13 }],
  [
    'AWS::Lightsail::Distribution',
    {
      CacheBehaviorSettings: RESET_13,
      CacheBehaviors: RESET_13,
      IsEnabled: KEPT_13,
      Tags: RESET_13,
    },
  ],
  ['AWS::Lightsail::Domain', { DomainEntries: RESET_13, Tags: RESET_13 }],
  [
    'AWS::Lightsail::Instance',
    {
      AddOns: RESET_13,
      Hardware: RESET_8797,
      KeyPairName: KEPT_13,
      Networking: kept8797(
        'a Cloud Control remove drags the read-only monthly transfer allowance and a ' +
          'replace must re-send Ports, while CloudFormation keeps the open ports'
      ),
      Tags: RESET_13,
    },
  ],
  ['AWS::Lightsail::InstanceSnapshot', { Tags: RESET_13 }],
  ['AWS::Lightsail::KeyPair', { Tags: RESET_13 }],
  [
    'AWS::Lightsail::LoadBalancer',
    {
      AttachedInstances: RESET_13,
      HealthCheckPath: KEPT_13,
      SessionStickinessEnabled: RESET_13,
      SessionStickinessLBCookieDurationSeconds: KEPT_13,
      Tags: RESET_13,
      TlsPolicyName: KEPT_13,
    },
  ],
  ['AWS::Lightsail::StaticIp', { AttachedTo: RESET_13 }],
  [
    'AWS::MediaConnect::FlowEntitlement',
    { Encryption: RESET_13, EntitlementStatus: KEPT_13, Tags: RESET_13 },
  ],
  [
    'AWS::MediaConnect::FlowSource',
    {
      GatewayBridgeSource: KEPT_15,
      RtmpPushSettings: KEPT_14,
      VpcInterfaceName: KEPT_14,
      Decryption: RESET_13,
      IngestPort: KEPT_13,
      MaxBitrate: KEPT_13,
      MaxLatency: KEPT_13,
      MinLatency: KEPT_13,
      SourceListenerAddress: KEPT_13,
      SourceListenerPort: KEPT_13,
      StreamId: KEPT_13,
      Tags: RESET_13,
      WhitelistCidr: KEPT_13,
    },
  ],
  ['AWS::MediaLive::ChannelPlacementGroup', { Name: KEPT_13, Tags: RESET_13 }],
  [
    'AWS::MediaLive::Cluster',
    {
      Name: KEPT_13,
      NetworkSettings: refused13(
        'An on-premises MediaLive cluster must have at least one interface network mapping',
        'keep NetworkSettings in the template'
      ),
      Tags: RESET_13,
    },
  ],
  [
    'AWS::MediaLive::Multiplexprogram',
    {
      MultiplexProgramSettings: refused13(
        'The MediaLive multiplex program handler fails when MultiplexProgramSettings is absent',
        'keep MultiplexProgramSettings in the template'
      ),
    },
  ],
  [
    'AWS::MediaLive::Node',
    { SdiSourceMappings: KEPT_14, Name: KEPT_13, Role: KEPT_13, Tags: RESET_13 },
  ],
  ['AWS::MediaLive::SignalMap', { Description: KEPT_13 }],
  ['AWS::MediaTailor::PrefetchSchedule', { Tags: RESET_13 }],
  ['AWS::MediaTailor::Program', { AdBreaks: KEPT_13, AudienceMedia: RESET_13 }],
  [
    'AWS::NetworkFirewall::Firewall',
    {
      ProxySettings: RESET_15,
      VpcEndpoint: refused15(
        'a firewall needs at least one subnet mapping, and Cloud Control reports success without removing it',
        'keep VpcEndpoint in the template',
        { onlyWhileUndeclared: ['SubnetMappings', 'AvailabilityZoneMappings'] }
      ),
      AvailabilityZoneChangeProtection: RESET_14,
      AvailabilityZoneMappings: refused14(
        'a transit gateway-attached firewall needs its Availability Zones',
        'keep AvailabilityZoneMappings in the template',
        { onlyWhileDeclared: ['TransitGatewayId'] }
      ),
      SubnetMappings: refused14(
        'a VPC firewall needs at least one subnet mapping',
        'keep SubnetMappings in the template',
        { onlyWhileDeclared: ['VpcId'] }
      ),
      TransitGatewayId: KEPT_14,
      DeleteProtection: RESET_13,
      Description: RESET_13,
      EnabledAnalysisTypes: RESET_13,
      FirewallPolicyChangeProtection: RESET_13,
      SubnetChangeProtection: RESET_13,
      Tags: RESET_13,
    },
  ],
  ['AWS::NetworkFirewall::LoggingConfiguration', { EnableMonitoringDashboard: KEPT_13 }],
  ['AWS::NetworkFirewall::VpcEndpointAssociation', { Tags: RESET_13 }],
  [
    'AWS::NetworkManager::CoreNetwork',
    { Description: KEPT_13, PolicyDocument: KEPT_13, Tags: RESET_13 },
  ],
  [
    'AWS::Omics::Workflow',
    { Description: OMICS_KEPT, Name: OMICS_KEPT, StorageType: OMICS_KEPT_8798, Tags: RESET_13 },
  ],
  [
    'AWS::Omics::WorkflowVersion',
    {
      Description: OMICS_KEPT,
      StorageCapacity: OMICS_KEPT,
      StorageType: OMICS_KEPT,
      Tags: RESET_13,
    },
  ],
  [
    'AWS::QBusiness::DataSource',
    {
      VpcConfiguration: RESET_14,
      Description: KEPT_13,
      DocumentEnrichmentConfiguration: KEPT_13,
      MediaExtractionConfiguration: KEPT_13,
      SyncSchedule: RESET_13,
      Tags: RESET_13,
    },
  ],
  [
    'AWS::QBusiness::Index',
    {
      CapacityConfiguration: KEPT_13,
      Description: KEPT_13,
      DocumentAttributeConfigurations: KEPT_13,
      Tags: RESET_13,
    },
  ],
  [
    'AWS::QBusiness::Plugin',
    { CustomPluginConfiguration: KEPT_13, State: KEPT_13, Tags: RESET_13 },
  ],
  ['AWS::QBusiness::Retriever', { RoleArn: KEPT_16, Tags: RESET_13 }],
  [
    'AWS::QBusiness::WebExperience',
    {
      CustomizationConfiguration: KEPT_14,
      BrowserExtensionConfiguration: KEPT_13,
      IdentityProviderConfiguration: KEPT_13,
      Origins: KEPT_13,
      RoleArn: KEPT_13,
      SamplePromptsControlMode: KEPT_13,
      Subtitle: KEPT_13,
      Tags: RESET_13,
      Title: KEPT_13,
      WelcomeMessage: KEPT_13,
    },
  ],
  [
    'AWS::Redshift::Cluster',
    {
      ClusterParameterGroupName: refused16(
        'Redshift rejects this update ("Cluster Parameter Group Membership already exists") and a Cloud Control update never completes',
        'keep ClusterParameterGroupName in the template'
      ),
      AvailabilityZoneRelocationStatus: KEPT_15,
      DeferMaintenanceEndTime: KEPT_15,
      DeferMaintenanceStartTime: KEPT_15,
      DestinationRegion: RESET_15,
      SnapshotCopyGrantName: KEPT_15,
      SnapshotCopyRetentionPeriod: KEPT_15,
      AvailabilityZone: KEPT_14,
      AvailabilityZoneRelocation: KEPT_8874,
      ElasticIp: KEPT_14,
      KmsKeyId: KEPT_14,
      LoggingProperties: RESET_14,
      MaintenanceTrackName: RESET_14,
      MasterPasswordSecretKmsKeyId: RESET_14,
      MultiAZ: KEPT_14,
      NamespaceResourcePolicy: KEPT_14,
      NumberOfNodes: KEPT_14,
      PubliclyAccessible: KEPT_14,
      VpcSecurityGroupIds: KEPT_14,
      AllowVersionUpgrade: KEPT_13,
      AutomatedSnapshotRetentionPeriod: KEPT_13,
      EnhancedVpcRouting: KEPT_13,
      IamRoles: RESET_13,
      ManualSnapshotRetentionPeriod: KEPT_13,
      Port: KEPT_13,
      PreferredMaintenanceWindow: KEPT_13,
      Tags: RESET_13,
    },
  ],
  [
    'AWS::RolesAnywhere::CRL',
    { AliasName: RESET_13, Enabled: KEPT_13, Tags: RESET_13, TrustAnchorArn: KEPT_13 },
  ],
  [
    'AWS::RolesAnywhere::Profile',
    {
      AcceptRoleSessionName: KEPT_13,
      AliasName: RESET_13,
      AttributeMappings: KEPT_13,
      DurationSeconds: KEPT_13,
      Enabled: KEPT_13,
      ManagedPolicyArns: KEPT_13,
      SessionPolicy: KEPT_13,
      Tags: RESET_13,
    },
  ],
  [
    'AWS::RolesAnywhere::TrustAnchor',
    {
      Enabled: KEPT_14,
      AliasName: RESET_13,
      CrlDpRevocationEnabled: KEPT_13,
      NotificationSettings: KEPT_13,
      Tags: RESET_13,
    },
  ],
  [
    'AWS::Route53GlobalResolver::AccessToken',
    {
      Name: refused13(
        'Route 53 Global Resolver requires a name on an access token update',
        'keep Name in the template'
      ),
      Tags: RESET_13,
    },
  ],
  [
    'AWS::Route53GlobalResolver::DnsView',
    {
      DnssecValidation: KEPT_15,
      Description: KEPT_13,
      EdnsClientSubnet: KEPT_13,
      FirewallRulesFailOpen: KEPT_13,
      Tags: RESET_13,
    },
  ],
  ['AWS::Route53GlobalResolver::FirewallDomainList', { Tags: RESET_13 }],
  [
    'AWS::Route53GlobalResolver::GlobalResolver',
    {
      PublicIpStatus: KEPT_15,
      Description: KEPT_13,
      IpAddressType: KEPT_13,
      ObservabilityRegion: KEPT_13,
      Tags: RESET_13,
    },
  ],
  [
    'AWS::Route53Resolver::ResolverEndpoint',
    {
      Dns64Enabled: KEPT_14,
      Ipv6InternetAccessEnabled: KEPT_14,
      ResolverEndpointType: KEPT_14,
      Name: KEPT_13,
      Protocols: KEPT_13,
      RniEnhancedMetricsEnabled: KEPT_13,
      Tags: RESET_13,
      TargetNameServerMetricsEnabled: KEPT_13,
    },
  ],
  [
    'AWS::SMSVOICE::NotifyConfiguration',
    {
      DefaultTemplateId: RESET_13,
      DeletionProtectionEnabled: RESET_13,
      EnabledCountries: RESET_13,
      Tags: RESET_13,
    },
  ],
  [
    'AWS::SMSVOICE::RcsAgent',
    {
      TwoWayChannelArn: refused16(
        'the two-way channel cannot be removed while TwoWayEnabled is true',
        'keep TwoWayChannelArn, or set TwoWayEnabled to false in the same deploy',
        { onlyWhileSiblingValue: { property: 'TwoWayEnabled', values: [true] } }
      ),
      TwoWayEnabled: RESET_15,
      DeletionProtectionEnabled: RESET_13,
      OptOutListName: refused13(
        'An RCS agent cannot be disassociated from its opt-out list',
        'keep OptOutListName in the template'
      ),
      SelfManagedOptOutsEnabled: RESET_13,
      Tags: RESET_13,
      TwoWayChannelRole: RESET_13,
      TwoWayMediaS3BucketName: refused13(
        'TwoWayMediaS3BucketName must accompany TwoWayMediaS3Role and TwoWayMediaS3KeyPrefix',
        'keep TwoWayMediaS3BucketName, or remove TwoWayMediaS3Role and TwoWayMediaS3KeyPrefix with it',
        { onlyWhileDeclared: ['TwoWayMediaS3Role', 'TwoWayMediaS3KeyPrefix'] }
      ),
      TwoWayMediaS3KeyPrefix: refused13(
        'TwoWayMediaS3KeyPrefix cannot be removed while the inbound media configuration remains',
        'keep TwoWayMediaS3KeyPrefix, or remove TwoWayMediaS3BucketName and TwoWayMediaS3Role with it',
        { onlyWhileDeclared: ['TwoWayMediaS3BucketName', 'TwoWayMediaS3Role'] }
      ),
      TwoWayMediaS3Role: refused13(
        'TwoWayMediaS3BucketName and TwoWayMediaS3Role must be specified together',
        'keep TwoWayMediaS3Role, or remove TwoWayMediaS3BucketName and TwoWayMediaS3KeyPrefix with it',
        { onlyWhileDeclared: ['TwoWayMediaS3BucketName', 'TwoWayMediaS3KeyPrefix'] }
      ),
      TwoWayRcsEventsEnabled: RESET_13,
    },
  ],
  ['AWS::SMSVOICE::Registration', { Tags: RESET_13 }],
  ['AWS::SMSVOICE::SenderId', { DeletionProtectionEnabled: KEPT_13, Tags: RESET_13 }],
  ['AWS::SageMaker::Algorithm', { Tags: RESET_13 }],
  [
    'AWS::SageMaker::Domain',
    {
      AppNetworkAccessType: KEPT_13,
      AppSecurityGroupManagement: KEPT_13,
      DefaultSpaceSettings: KEPT_13,
      DomainSettings: KEPT_13,
      HomeEfsFileSystemCreation: KEPT_13,
      SubnetIds: KEPT_13,
      TagPropagation: KEPT_13,
      Tags: RESET_13,
    },
  ],
  ['AWS::SageMaker::Endpoint', { DeploymentConfig: KEPT_13, Tags: RESET_13 }],
  ['AWS::SageMaker::EndpointConfig', { Tags: RESET_13 }],
  ['AWS::SageMaker::FeatureGroup', { ThroughputConfig: RESET_13 }],
  [
    'AWS::SageMaker::MlflowApp',
    { ModelRegistrationMode: KEPT_13, Tags: RESET_13, WeeklyMaintenanceWindowStart: KEPT_13 },
  ],
  [
    'AWS::SageMaker::MlflowTrackingServer',
    {
      AutomaticModelRegistration: KEPT_13,
      MlflowVersion: KEPT_13,
      Tags: RESET_13,
      TrackingServerSize: KEPT_13,
      WeeklyMaintenanceWindowStart: KEPT_13,
    },
  ],
  ['AWS::SageMaker::Model', { Tags: RESET_13 }],
  [
    'AWS::SageMaker::NotebookInstance',
    {
      AdditionalCodeRepositories: RESET_13,
      DefaultCodeRepository: RESET_13,
      InstanceMetadataServiceConfiguration: KEPT_13,
      LifecycleConfigName: RESET_13,
      RootAccess: KEPT_13,
      Tags: RESET_13,
      VolumeSizeInGB: KEPT_13,
    },
  ],
  ['AWS::SageMaker::Space', { SpaceDisplayName: KEPT_13, Tags: RESET_13 }],
  ['AWS::SageMaker::UserProfile', { Tags: RESET_13, UserSettings: KEPT_13 }],
  [
    'AWS::StorageGateway::NFSFileShare',
    {
      AuditDestinationARN: RESET_14,
      CacheAttributes: KEPT_13,
      ClientList: KEPT_13,
      DefaultStorageClass: RESET_13,
      ...SGW_ENCRYPTION_13,
      FileShareName: KEPT_13,
      GuessMIMETypeEnabled: KEPT_13,
      NFSFileShareDefaults: KEPT_13,
      NotificationPolicy: RESET_13,
      ObjectACL: RESET_13,
      ReadOnly: RESET_13,
      RequesterPays: RESET_13,
      Squash: RESET_13,
      Tags: RESET_13,
    },
  ],
  [
    'AWS::StorageGateway::SMBFileShare',
    {
      SMBACLEnabled: RESET_16,
      AdminUserList: RESET_15,
      InvalidUserList: RESET_15,
      ValidUserList: RESET_15,
      AuditDestinationARN: RESET_14,
      AccessBasedEnumeration: RESET_13,
      CacheAttributes: KEPT_13,
      CaseSensitivity: RESET_13,
      DefaultStorageClass: RESET_13,
      ...SGW_ENCRYPTION_13,
      FileShareName: KEPT_13,
      GuessMIMETypeEnabled: KEPT_13,
      NotificationPolicy: RESET_13,
      ObjectACL: RESET_13,
      OplocksEnabled: KEPT_13,
      ReadOnly: RESET_13,
      RequesterPays: RESET_13,
      Tags: RESET_13,
    },
  ],
  ['AWS::StorageGateway::TapePool', { Tags: RESET_13 }],
  ['AWS::Wisdom::AIAgent', { Description: KEPT_13 }],
  [
    'AWS::Wisdom::AIGuardrail',
    {
      ContentPolicyConfig: lastGuardrailPolicy13('ContentPolicyConfig', [
        'ContextualGroundingPolicyConfig',
        'SensitiveInformationPolicyConfig',
        'TopicPolicyConfig',
        'WordPolicyConfig',
      ]),
      ContextualGroundingPolicyConfig: lastGuardrailPolicy13('ContextualGroundingPolicyConfig', [
        'ContentPolicyConfig',
        'SensitiveInformationPolicyConfig',
        'TopicPolicyConfig',
        'WordPolicyConfig',
      ]),
      Description: KEPT_13,
      SensitiveInformationPolicyConfig: lastGuardrailPolicy13('SensitiveInformationPolicyConfig', [
        'ContentPolicyConfig',
        'ContextualGroundingPolicyConfig',
        'TopicPolicyConfig',
        'WordPolicyConfig',
      ]),
      TopicPolicyConfig: lastGuardrailPolicy13('TopicPolicyConfig', [
        'ContentPolicyConfig',
        'ContextualGroundingPolicyConfig',
        'SensitiveInformationPolicyConfig',
        'WordPolicyConfig',
      ]),
      WordPolicyConfig: lastGuardrailPolicy13('WordPolicyConfig', [
        'ContentPolicyConfig',
        'ContextualGroundingPolicyConfig',
        'SensitiveInformationPolicyConfig',
        'TopicPolicyConfig',
      ]),
    },
  ],
  [
    'AWS::Wisdom::AIPrompt',
    { Description: KEPT_13, InferenceConfiguration: KEPT_13, Tags: RESET_13 },
  ],
  [
    'AWS::Wisdom::Content',
    { Metadata: KEPT_13, OverrideLinkOutUri: KEPT_13, Tags: RESET_13, Title: KEPT_13 },
  ],
  ['AWS::WorkSpaces::WorkspaceIpGroup', { Tags: RESET_13, UserRules: KEPT_13 }],
];

export const IN_BATCH_3 = {
  gateway: { ProtocolType: RESET_13, Tags: RESET_13 },
  runtimeEndpoint: { Tags: RESET_13 },
  stackSet: {
    AdministrationRoleARN: refused13(
      'A self-managed stack set needs an administration role ARN',
      'keep AdministrationRoleARN in the template'
    ),
  },
  globalCluster: {
    EngineLifecycleSupport: refused13(
      'RDS cannot modify EngineLifecycleSupport on a global cluster',
      'keep EngineLifecycleSupport in the template'
    ),
  },
} as const satisfies Record<string, Record<string, CcRemovalMeasurement>>;
