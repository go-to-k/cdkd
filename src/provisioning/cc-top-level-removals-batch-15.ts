/** cfn-verdict: cc-top-level-removal-refusals-batch-15 (dated in scripts/cfn-verdicts.ts) */
import { KEPT_16, refused16, TAGS_RESET_9081 } from './cc-top-level-removals-batch-16.js';
import type { CcRemovalMeasurement } from './cc-top-level-removals.js';

type Condition = Pick<
  CcRemovalMeasurement,
  'onlyWhileDeclared' | 'onlyWhileUndeclared' | 'onlyWhileSiblingValue' | 'keptWhenAllowed'
>;
const BATCH_15 = { measuredOn: '2026-12-23', evidence: '#8040' } as const;
export const RESET_15: CcRemovalMeasurement = { ...BATCH_15, verdict: 'reset' };
export const KEPT_15: CcRemovalMeasurement = { ...BATCH_15, verdict: 'kept-cfn-parity' };
export function refused15(cause: string, nextStep: string, when?: Condition): CcRemovalMeasurement {
  return { ...BATCH_15, verdict: 'refuse-cfn-fails', cause, nextStep, ...when };
}
export function refusedViaCc15(
  cause: string,
  nextStep: string,
  when?: Condition
): CcRemovalMeasurement {
  return { ...refused15(cause, nextStep, when), onlyViaCloudControl: true };
}

export const CC_TOP_LEVEL_REMOVALS_BATCH_15: ReadonlyArray<
  readonly [string, Readonly<Record<string, CcRemovalMeasurement>>]
> = [
  [
    'AWS::AIOps::InvestigationGroup',
    {
      ChatbotNotificationChannels: KEPT_15,
      EncryptionConfig: KEPT_15,
      InvestigationGroupPolicy: KEPT_15,
      IsCloudTrailEventHistoryEnabled: RESET_15,
      RoleArn: KEPT_15,
      TagKeyBoundaries: RESET_15,
      Tags: RESET_15,
    },
  ],
  ['AWS::AppFlow::Connector', { Description: KEPT_15 }],
  ['AWS::AppStream::DirectoryConfig', { CertificateBasedAuthProperties: KEPT_15 }],
  ['AWS::Backup::Framework', { FrameworkDescription: KEPT_15, FrameworkTags: RESET_15 }],
  ['AWS::BcmPricingCalculator::BillEstimate', { ExpiresAt: KEPT_15, Tags: RESET_15 }],
  ['AWS::BedrockAgentCore::CapacityProvider', { Description: RESET_15, Tags: RESET_15 }],
  ['AWS::BedrockAgentCore::ConsentPortal', { Description: KEPT_15, Tags: RESET_15 }],
  [
    'AWS::BedrockAgentCore::PaymentConnector',
    { CredentialProviderConfigurations: KEPT_15, Description: KEPT_15 },
  ],
  ['AWS::BedrockAgentCore::PaymentCredentialProvider', { Tags: RESET_15 }],
  ['AWS::Chime::MediaPipelineKinesisVideoStreamPool', { Tags: RESET_15 }],
  ['AWS::CleanRooms::IdMappingTable', { Description: KEPT_15, KmsKeyArn: KEPT_15, Tags: RESET_15 }],
  [
    'AWS::CleanRooms::IdNamespaceAssociation',
    {
      Description: KEPT_15,
      IdMappingConfig: refused15(
        'the Clean Rooms handler rejects an update without IdMappingConfig',
        'keep IdMappingConfig in the template'
      ),
      Tags: RESET_15,
    },
  ],
  [
    'AWS::CleanRooms::IntermediateTable',
    { AnalysisRules: RESET_15, Description: KEPT_15, KmsKeyArn: KEPT_15, Tags: RESET_15 },
  ],
  ['AWS::CleanRooms::PrivacyBudgetTemplate', { Tags: RESET_15 }],
  ['AWS::CleanRoomsML::ConfiguredModelAlgorithmAssociation', { Tags: RESET_15 }],
  ['AWS::CloudHSM::Cluster', { BackupRetentionPolicy: KEPT_15, Tags: RESET_15 }],
  [
    'AWS::CloudWatch::OTelEnrichment',
    { EnableTagEnrichment: KEPT_15, ExcludeFilters: RESET_15, IncludeFilters: RESET_15 },
  ],
  [
    'AWS::Cognito::UserPoolRegionalConfigurationAttachment',
    {
      EmailConfiguration: RESET_15,
      LambdaConfig: RESET_15,
      SmsConfiguration: KEPT_15,
      Status: RESET_15,
      UserPoolTags: RESET_15,
    },
  ],
  [
    'AWS::Config::ConfigRule',
    {
      Description: RESET_15,
      EvaluationModes: RESET_15,
      InputParameters: RESET_15,
      MaximumExecutionFrequency: RESET_15,
      Scope: RESET_15,
    },
  ],
  ['AWS::Config::ConfigurationRecorder', { RecordingGroup: RESET_15, RecordingMode: RESET_15 }],
  [
    'AWS::Config::ConformancePack',
    {
      ConformancePackInputParameters: RESET_15,
      DeliveryS3Bucket: refused15(
        'a delivery S3 key prefix needs a delivery S3 bucket',
        'keep DeliveryS3Bucket, or remove DeliveryS3KeyPrefix with it',
        { onlyWhileDeclared: ['DeliveryS3KeyPrefix'] }
      ),
      DeliveryS3KeyPrefix: RESET_15,
      Scope: RESET_15,
      Tags: RESET_15,
    },
  ],
  [
    'AWS::Config::DeliveryChannel',
    {
      ConfigSnapshotDeliveryProperties: RESET_15,
      S3KeyPrefix: RESET_15,
      S3KmsKeyArn: RESET_15,
      SnsTopicARN: RESET_15,
    },
  ],
  [
    'AWS::Config::RemediationConfiguration',
    {
      MaximumAutomaticAttempts: refused16(
        'Config requires MaximumAutomaticAttempts while Automatic is true',
        'keep MaximumAutomaticAttempts, or remove Automatic in the same deploy',
        { onlyWhileSiblingValue: { property: 'Automatic', values: [true] } }
      ),
      RetryAttemptSeconds: refused16(
        'Config requires RetryAttemptSeconds while Automatic is true',
        'keep RetryAttemptSeconds, or remove Automatic in the same deploy',
        { onlyWhileSiblingValue: { property: 'Automatic', values: [true] } }
      ),
      Automatic: RESET_15,
      ExecutionControls: RESET_15,
      ResourceType: RESET_15,
      TargetVersion: RESET_15,
    },
  ],
  ['AWS::Connect::IntegrationAssociation', { Tags: RESET_15 }],
  [
    'AWS::CustomerProfiles::DomainObjectType',
    {
      Description: RESET_15,
      EncryptionKey: refused15(
        'Customer Profiles cannot change the encryption key of an existing domain object type',
        'keep EncryptionKey in the template'
      ),
      Tags: RESET_15,
    },
  ],
  ['AWS::CustomerProfiles::RecommenderFilter', { Tags: RESET_15 }],
  ['AWS::CustomerProfiles::RecommenderSchema', { Tags: RESET_15 }],
  [
    'AWS::DRS::LaunchConfigurationTemplate',
    {
      CopyPrivateIp: KEPT_15,
      CopyTags: KEPT_15,
      ExportBucketArn: KEPT_15,
      LaunchDisposition: KEPT_15,
      LaunchIntoSourceInstance: KEPT_15,
      Licensing: KEPT_15,
      PostLaunchEnabled: KEPT_15,
      RecoveryMode: KEPT_15,
      TargetInstanceTypeRightSizingMethod: KEPT_15,
    },
  ],
  ['AWS::DRS::RecoveryPlan', { Description: KEPT_15, Tags: RESET_15 }],
  [
    'AWS::DRS::ReplicationConfigurationTemplate',
    {
      AssociateDefaultSecurityGroup: KEPT_15,
      AutoReplicateNewDisks: KEPT_15,
      CreatePublicIP: KEPT_15,
      DataPlaneRouting: KEPT_15,
      DefaultLargeStagingDiskType: KEPT_15,
      EbsEncryptionKeyArn: KEPT_15,
      InternetProtocol: KEPT_15,
      ReplicationServerInstanceType: KEPT_15,
      Tags: RESET_15,
      UseDedicatedReplicationServer: KEPT_15,
    },
  ],
  ['AWS::DRS::SourceNetwork', { Tags: RESET_15 }],
  [
    'AWS::DataSync::LocationEFS',
    {
      AccessPointArn: KEPT_15,
      FileSystemAccessRoleArn: KEPT_15,
      InTransitEncryption: KEPT_15,
      Tags: RESET_15,
    },
  ],
  [
    'AWS::EntityResolution::IdMappingWorkflow',
    {
      Description: KEPT_15,
      IdMappingIncrementalRunConfig: KEPT_15,
      OutputSourceConfig: KEPT_15,
      Tags: RESET_15,
    },
  ],
  ['AWS::Events::Endpoint', { Description: KEPT_15, ReplicationConfig: KEPT_15, RoleArn: KEPT_15 }],
  ['AWS::FraudDetector::EventType', { Description: RESET_15, Tags: RESET_15 }],
  [
    'AWS::GameLift::ContainerFleet',
    {
      Description: KEPT_15,
      GameServerContainerGroupsPerInstance: KEPT_15,
      GameSessionCreationLimitPolicy: KEPT_15,
      InstanceConnectionPortRange: KEPT_15,
      InstanceInboundPermissions: RESET_15,
      Locations: RESET_15,
      LogConfiguration: KEPT_15,
      MetricGroups: KEPT_15,
      NewGameSessionProtectionPolicy: KEPT_15,
      ScalingPolicies: RESET_15,
      Tags: RESET_15,
    },
  ],
  [
    'AWS::GameLiftStreams::Application',
    {
      ApplicationLogOutputUri: KEPT_15,
      ApplicationLogPaths: KEPT_15,
      Description: refused15(
        'CloudFormation requires Description on update',
        'keep Description in the template'
      ),
      Tags: RESET_15,
    },
  ],
  [
    'AWS::GameLiftStreams::StreamGroup',
    {
      Description: refused15(
        'CloudFormation requires Description on update',
        'keep Description in the template'
      ),
      LocationConfigurations: refused15(
        'CloudFormation requires LocationConfigurations on update',
        'keep LocationConfigurations in the template'
      ),
      Tags: RESET_15,
    },
  ],
  ['AWS::GroundStation::DataflowEndpointGroupV2', { Tags: RESET_15 }],
  [
    'AWS::GuardDuty::Detector',
    {
      DataSources: KEPT_15,
      Features: KEPT_15,
      FindingPublishingFrequency: KEPT_15,
      Tags: RESET_15,
    },
  ],
  [
    'AWS::GuardDuty::Filter',
    { Action: KEPT_15, Description: KEPT_15, Rank: KEPT_15, Tags: RESET_15 },
  ],
  ['AWS::GuardDuty::IPSet', { ExpectedBucketOwner: KEPT_15, Name: KEPT_15, Tags: RESET_15 }],
  ['AWS::GuardDuty::MalwareProtectionPlan', { Actions: KEPT_15, Tags: RESET_15 }],
  ['AWS::GuardDuty::PublishingDestination', { Tags: RESET_15 }],
  [
    'AWS::GuardDuty::ThreatEntitySet',
    { ExpectedBucketOwner: KEPT_15, Name: KEPT_15, Tags: RESET_15 },
  ],
  [
    'AWS::GuardDuty::ThreatIntelSet',
    { ExpectedBucketOwner: KEPT_15, Name: KEPT_15, Tags: RESET_15 },
  ],
  [
    'AWS::GuardDuty::TrustedEntitySet',
    { ExpectedBucketOwner: KEPT_15, Name: KEPT_15, Tags: RESET_15 },
  ],
  ['AWS::HealthLake::DataTransformationProfile', { Tags: RESET_15 }],
  [
    'AWS::HealthLake::FHIRDatastore',
    {
      AnalyticsConfiguration: KEPT_15,
      DatastoreName: KEPT_15,
      IdentityProviderConfiguration: KEPT_15,
      NlpConfiguration: KEPT_15,
      ProfileConfiguration: KEPT_15,
      Tags: RESET_15,
    },
  ],
  ['AWS::IVS::AdConfiguration', { PostRollConfiguration: RESET_15, Tags: RESET_15 }],
  ['AWS::InspectorV2::CisScanConfiguration', { Tags: RESET_15 }],
  ['AWS::IoT::CertificateProvider', { Tags: RESET_15 }],
  [
    'AWS::IoT::EncryptionConfiguration',
    {
      KmsAccessRoleArn: refused15(
        'encryption with a customer managed key needs KmsKeyArn or KmsAccessRoleArn',
        'keep KmsAccessRoleArn or KmsKeyArn, or change EncryptionType in the same deploy',
        {
          keptWhenAllowed: true,
          onlyWhileUndeclared: ['KmsKeyArn'],
          onlyWhileSiblingValue: {
            property: 'EncryptionType',
            values: ['CUSTOMER_MANAGED_KMS_KEY'],
          },
        }
      ),
      KmsKeyArn: refused15(
        'encryption with a customer managed key needs KmsKeyArn or KmsAccessRoleArn',
        'keep KmsKeyArn or KmsAccessRoleArn, or change EncryptionType in the same deploy',
        {
          keptWhenAllowed: true,
          onlyWhileUndeclared: ['KmsAccessRoleArn'],
          onlyWhileSiblingValue: {
            property: 'EncryptionType',
            values: ['CUSTOMER_MANAGED_KMS_KEY'],
          },
        }
      ),
    },
  ],
  [
    'AWS::IoT::FleetMetric',
    {
      AggregationField: KEPT_15,
      AggregationType: KEPT_15,
      Description: KEPT_15,
      IndexName: refused15(
        'IoT requires IndexName on every fleet metric update',
        'keep IndexName in the template'
      ),
      Period: KEPT_15,
      QueryString: KEPT_15,
      Tags: RESET_15,
      Unit: KEPT_15,
    },
  ],
  ['AWS::IoT::Logging', { EventConfigurations: KEPT_15 }],
  [
    'AWS::IoT::ScheduledAudit',
    {
      DayOfMonth: refused15(
        'a MONTHLY audit requires DayOfMonth',
        'keep DayOfMonth, or change Frequency in the same deploy',
        { onlyWhileSiblingValue: { property: 'Frequency', values: ['MONTHLY'] } }
      ),
      DayOfWeek: refused15(
        'a WEEKLY or BIWEEKLY audit requires DayOfWeek',
        'keep DayOfWeek, or change Frequency to DAILY or MONTHLY in the same deploy',
        { onlyWhileSiblingValue: { property: 'Frequency', values: ['WEEKLY', 'BIWEEKLY'] } }
      ),
      Tags: RESET_15,
    },
  ],
  ['AWS::IoT::SoftwarePackage', { Description: KEPT_15, Tags: RESET_15 }],
  [
    'AWS::IoT::SoftwarePackageVersion',
    {
      Artifact: RESET_15,
      Attributes: KEPT_15,
      Description: KEPT_15,
      Recipe: RESET_15,
      Sbom: RESET_15,
      Tags: RESET_15,
    },
  ],
  [
    'AWS::IoTManagedIntegrations::AccountAssociation',
    { Description: KEPT_15, Name: KEPT_15, Tags: RESET_15 },
  ],
  [
    'AWS::IoTManagedIntegrations::CloudConnector',
    {
      Description: KEPT_15,
      Name: refused15('CloudFormation requires Name on update', 'keep Name in the template'),
    },
  ],
  ['AWS::IoTWireless::PartnerAccount', { Tags: RESET_15 }],
  ['AWS::IoTWireless::WirelessDeviceImportTask', { Tags: RESET_15 }],
  ['AWS::KMS::ReplicaKey', { Description: RESET_15, Enabled: RESET_15, Tags: RESET_15 }],
  [
    'AWS::KendraRanking::ExecutionPlan',
    { CapacityUnits: RESET_15, Description: RESET_15, Tags: RESET_15 },
  ],
  ['AWS::KinesisAnalyticsV2::Snapshot', { Tags: RESET_15 }],
  ['AWS::Logs::AccountPolicy', { SelectionCriteria: RESET_15 }],
  ['AWS::MGN::Application', { Description: KEPT_15, Tags: RESET_15 }],
  ['AWS::MGN::Connector', { SsmCommandConfig: KEPT_15, Tags: RESET_15 }],
  [
    'AWS::MGN::LaunchConfigurationTemplate',
    { LargeVolumeConf: RESET_15, PostLaunchActions: RESET_15, SmallVolumeConf: RESET_15 },
  ],
  [
    'AWS::MGN::NetworkMigrationDefinition',
    {
      CidrMappings: RESET_15,
      Description: KEPT_15,
      ScopeTags: KEPT_15,
      Tags: RESET_15,
      TargetDeployment: KEPT_15,
      VpcProvisioningStrategy: refused15(
        'CIDR mappings need the USE_EXISTING provisioning strategy',
        'keep VpcProvisioningStrategy, or remove CidrMappings with it',
        { onlyWhileDeclared: ['CidrMappings'] }
      ),
    },
  ],
  [
    'AWS::MGN::ReplicationConfigurationTemplate',
    { EbsEncryptionKeyArn: KEPT_15, InternetProtocol: KEPT_15, Tags: RESET_15 },
  ],
  ['AWS::MGN::Wave', { Description: KEPT_15, Tags: RESET_15 }],
  ['AWS::Macie::AllowList', { Description: RESET_15, Tags: RESET_15 }],
  ['AWS::Macie::CustomDataIdentifier', { Tags: RESET_15 }],
  [
    'AWS::Macie::FindingsFilter',
    {
      Action: KEPT_15,
      Description: KEPT_15,
      FindingCriteria: refused15(
        'CloudFormation requires FindingCriteria on update',
        'keep FindingCriteria in the template'
      ),
      Name: refused15('CloudFormation requires Name on update', 'keep Name in the template'),
      Position: KEPT_15,
    },
  ],
  ['AWS::Macie::Session', { FindingPublishingFrequency: KEPT_15, Status: KEPT_15 }],
  [
    'AWS::MediaConnect::Bridge',
    {
      EgressGatewayBridge: KEPT_15,
      IngressGatewayBridge: KEPT_15,
      Outputs: KEPT_15,
      SourceFailoverConfig: KEPT_15,
    },
  ],
  [
    'AWS::MediaConnect::BridgeSource',
    {
      FlowSource: refused15(
        'a bridge source needs either NetworkSource or FlowSource',
        'keep FlowSource in the template',
        { onlyWhileUndeclared: ['NetworkSource'] }
      ),
      NetworkSource: refused15(
        'a bridge source needs either NetworkSource or FlowSource',
        'keep NetworkSource in the template',
        { onlyWhileUndeclared: ['FlowSource'] }
      ),
    },
  ],
  ['AWS::NetworkFlowMonitor::Monitor', { RemoteResources: RESET_15, Tags: RESET_15 }],
  ['AWS::NetworkFlowMonitor::Scope', { Tags: RESET_15 }],
  [
    'AWS::Oam::Sink',
    {
      Policy: refused15(
        'the Observability Access Manager handler rejects an update without Policy',
        'keep Policy in the template'
      ),
      Tags: RESET_15,
    },
  ],
  ['AWS::ObservabilityAdmin::TelemetryPipelines', { Tags: RESET_15 }],
  ['AWS::PCAConnectorAD::Connector', { Tags: RESET_15 }],
  ['AWS::PCAConnectorAD::DirectoryRegistration', { Tags: RESET_15 }],
  ['AWS::PCAConnectorAD::Template', { Tags: RESET_15 }],
  ['AWS::PCAConnectorSCEP::Challenge', { Tags: RESET_15 }],
  ['AWS::PCAConnectorSCEP::Connector', { Tags: RESET_15 }],
  ['AWS::PCS::Cluster', { SlurmConfiguration: RESET_15, Tags: RESET_15 }],
  ['AWS::Personalize::Recommender', { Tags: RESET_15 }],
  [
    'AWS::RTBFabric::Link',
    {
      LinkAttributes: refused15(
        'RTB Fabric can update only the tags, log settings and modules of a link',
        'keep LinkAttributes in the template'
      ),
      Tags: RESET_15,
    },
  ],
  [
    'AWS::RTBFabric::OutboundExternalLink',
    {
      LinkAttributes: refused16(
        'RTB Fabric cannot update this setting after creation',
        'keep LinkAttributes in the template'
      ),
      Tags: RESET_15,
    },
  ],
  [
    'AWS::RTBFabric::RequesterGateway',
    {
      Description: refused16(
        'RTB Fabric cannot update this setting after creation',
        'keep Description in the template'
      ),
      Tags: RESET_15,
    },
  ],
  [
    'AWS::RTBFabric::ResponderGateway',
    {
      Description: refused16(
        'RTB Fabric cannot update this setting after creation',
        'keep Description in the template'
      ),
      DomainName: refused16(
        'RTB Fabric cannot update this setting after creation',
        'keep DomainName in the template'
      ),
      TrustStoreConfiguration: refused16(
        'RTB Fabric cannot update this setting after creation',
        'keep TrustStoreConfiguration in the template'
      ),
      Tags: RESET_15,
    },
  ],
  ['AWS::ResourceExplorer2::Index', { Tags: RESET_15 }],
  [
    'AWS::Route53GlobalResolver::AccessSource',
    { Cidr: KEPT_15, IpAddressType: KEPT_15, Name: KEPT_15, Tags: RESET_15 },
  ],
  ['AWS::Route53GlobalResolver::CoreNetworkEndpoint', { Name: KEPT_15, Tags: RESET_15 }],
  [
    'AWS::Route53GlobalResolver::FirewallRule',
    {
      BlockOverrideDnsType: KEPT_15,
      BlockOverrideDomain: KEPT_15,
      BlockOverrideTtl: KEPT_15,
      BlockResponse: KEPT_15,
      ConfidenceThreshold: KEPT_15,
      Description: KEPT_15,
      DnsAdvancedProtection: KEPT_15,
      Priority: KEPT_15,
    },
  ],
  ['AWS::Route53RecoveryControl::Cluster', { NetworkType: KEPT_15 }],
  [
    'AWS::Route53RecoveryControl::SafetyRule',
    {
      AssertionRule: refused15(
        'a safety rule needs either AssertionRule or GatingRule',
        'keep AssertionRule in the template',
        { onlyWhileUndeclared: ['GatingRule'] }
      ),
      ControlPanelArn: refused15(
        'CloudFormation requires ControlPanelArn on update',
        'keep ControlPanelArn in the template'
      ),
      GatingRule: refused15(
        'a safety rule needs either AssertionRule or GatingRule',
        'keep GatingRule in the template',
        { onlyWhileUndeclared: ['AssertionRule'] }
      ),
      Name: refused15('CloudFormation requires Name on update', 'keep Name in the template'),
      RuleConfig: refused15(
        'CloudFormation requires RuleConfig on update',
        'keep RuleConfig in the template'
      ),
      Tags: RESET_15,
    },
  ],
  [
    'AWS::S3::AccessGrant',
    {
      ApplicationArn: refused16(
        'S3 refuses every access grant update except Tags',
        'keep ApplicationArn in the template'
      ),
      AccessGrantsLocationConfiguration: refused15(
        'S3 supports no update of an access grant other than its tags',
        'keep AccessGrantsLocationConfiguration in the template'
      ),
      Tags: TAGS_RESET_9081,
    },
  ],
  ['AWS::S3::AccessGrantsLocation', { Tags: TAGS_RESET_9081 }],
  ['AWS::SageMaker::Project', { Tags: TAGS_RESET_9081 }],
  ['AWS::Route53RecoveryControl::ControlPanel', { Tags: TAGS_RESET_9081 }],
  [
    'AWS::SSM::DefaultHostManagementConfiguration',
    {
      CustomerManagedRoleArn: refused15(
        'the SELF_MANAGED permission model requires the ARN of a role',
        'keep CustomerManagedRoleArn, or change PermissionModel in the same deploy',
        { onlyWhileSiblingValue: { property: 'PermissionModel', values: ['SELF_MANAGED'] } }
      ),
    },
  ],
  [
    'AWS::SSMQuickSetup::ConfigurationManager',
    { Description: KEPT_15, Name: KEPT_15, Tags: RESET_15 },
  ],
  [
    'AWS::SageMaker::ClusterSchedulerConfig',
    {
      Description: refused16(
        'AWS drops the removal of Description, and SageMaker rejects an update with nothing else to change',
        'keep Description in the template (beside a change to SchedulerConfig the removal deploys, but AWS keeps the value)',
        { unlessSiblingChanges: ['SchedulerConfig'], keptWhenAllowed: true }
      ),
      Tags: RESET_15,
    },
  ],
  [
    'AWS::SageMaker::ComputeQuota',
    {
      Description: refused16(
        'AWS drops the removal of Description, and SageMaker rejects an update with nothing else to change',
        'keep Description in the template (beside a change to ActivationState, ComputeQuotaConfig or ComputeQuotaTarget the removal deploys, but AWS keeps the value)',
        {
          unlessSiblingChanges: ['ActivationState', 'ComputeQuotaConfig', 'ComputeQuotaTarget'],
          keptWhenAllowed: true,
        }
      ),
      ActivationState: RESET_15,
      Tags: RESET_15,
    },
  ],
  ['AWS::SecurityHub::AggregatorV2', { Tags: RESET_15 }],
  [
    'AWS::SecurityHub::AutomationRule',
    { IsTerminal: KEPT_15, RuleStatus: KEPT_15, Tags: RESET_15 },
  ],
  ['AWS::SecurityHub::AutomationRuleV2', { RuleStatus: KEPT_15, Tags: RESET_15 }],
  ['AWS::SecurityHub::ConnectorV2', { Description: KEPT_15, Tags: RESET_15 }],
  [
    'AWS::SecurityHub::FindingAggregator',
    {
      Regions: refused15(
        'a Region linking mode that names Regions rejects an empty list',
        'keep Regions, or change RegionLinkingMode to one that takes no Region list in the same deploy',
        {
          onlyWhileSiblingValue: {
            property: 'RegionLinkingMode',
            values: ['ALL_REGIONS_EXCEPT_SPECIFIED', 'SPECIFIED_REGIONS'],
          },
        }
      ),
    },
  ],
  [
    'AWS::SecurityHub::Hub',
    { AutoEnableControls: KEPT_15, ControlFindingGenerator: KEPT_15, Tags: RESET_15 },
  ],
  [
    'AWS::SecurityHub::HubV2',
    { NetworkScanning: RESET_15, SecurityHubPlan: KEPT_15, Tags: RESET_15 },
  ],
  ['AWS::SecurityHub::SecurityControl', { LastUpdateReason: RESET_15 }],
  ['AWS::SecurityHub::Standard', { DisabledStandardsControls: RESET_15 }],
  ['AWS::StorageGateway::Tape', { Tags: RESET_15 }],
  ['AWS::StorageGateway::Volume', { Tags: RESET_15 }],
  [
    'AWS::WorkSpaces::Directory',
    {
      SamlProperties: KEPT_16,
      CertificateBasedAuthProperties: KEPT_15,
      EndpointEncryptionMode: KEPT_15,
      StreamingProperties: KEPT_15,
      Tags: RESET_15,
      WorkspaceAccessProperties: KEPT_15,
      WorkspaceCreationProperties: KEPT_15,
    },
  ],
  [
    'AWS::WorkSpaces::Workspace',
    {
      RootVolumeEncryptionEnabled: KEPT_15,
      Tags: RESET_15,
      UserVolumeEncryptionEnabled: KEPT_15,
      VolumeEncryptionKey: KEPT_15,
      WorkspaceProperties: RESET_15,
    },
  ],
  ['AWS::WorkspacesInstances::WorkspaceInstance', { Tags: RESET_15 }],
  ['AWS::XRay::TransactionSearchConfig', { IndexingPercentage: KEPT_15 }],
];
