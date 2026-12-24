/** cfn-verdict: cc-top-level-removal-refusals-batch-14b (dated in scripts/cfn-verdicts.ts) */
import { RESET_16, refused16 } from './cc-top-level-removals-batch-16.js';
import { KEPT_15, RESET_15, refused15 } from './cc-top-level-removals-batch-15.js';
import { KEPT_8874, RESET_8874, keptWithReadOnly8874 } from './cc-lifted-removal-rows.js';
import type { CcRemovalMeasurement } from './cc-top-level-removals.js';
import { KEPT_14, RESET_14, RESET_8876, refused14 } from './cc-top-level-removals-batch-14.js';

export const CC_TOP_LEVEL_REMOVALS_BATCH_14B: ReadonlyArray<
  readonly [string, Readonly<Record<string, CcRemovalMeasurement>>]
> = [
  [
    'AWS::EC2::TransitGatewayMeteringPolicy',
    {
      MiddleboxAttachmentIds: {
        ...refused14(
          "CloudFormation's handler empties the list, then fails the update with a null pointer error",
          'declare MiddleboxAttachmentIds as an empty list'
        ),
        onlyViaCloudControl: true,
      },
      Tags: RESET_14,
    },
  ],
  ['AWS::IAM::WorkloadIdentityProvider', { Tags: RESET_14 }],
  ['AWS::IAM::WorkloadIdentityTemplate', { AttestationPolicy: RESET_14, Tags: RESET_14 }],
  ['AWS::IVS::IngestConfiguration', { StageArn: KEPT_14, Tags: RESET_14 }],
  ['AWS::IVS::PlaybackKeyPair', { Tags: RESET_14 }],
  ['AWS::IVS::RecordingConfiguration', { Tags: RESET_14 }],
  ['AWS::IVS::StorageConfiguration', { Tags: RESET_14 }],
  ['AWS::IVS::StreamKey', { Tags: RESET_14 }],
  ['AWS::IVSChat::LoggingConfiguration', { Name: KEPT_14, Tags: RESET_14 }],
  ['AWS::ImageBuilder::ContainerRecipe', { Tags: RESET_14 }],
  [
    'AWS::ImageBuilder::Image',
    { ExecutionRole: KEPT_14, LoggingConfiguration: KEPT_14, Tags: RESET_14 },
  ],
  ['AWS::ImageBuilder::Workflow', { Tags: RESET_14 }],
  [
    'AWS::InspectorV2::CodeSecurityScanConfiguration',
    {
      Configuration: refused14(
        'Inspector requires rule set categories on update',
        'keep Configuration in the template'
      ),
      Tags: RESET_14,
    },
  ],
  ['AWS::InspectorV2::Filter', { Description: KEPT_14, Tags: RESET_14 }],
  ['AWS::IoT::OTAUpdate', { Tags: RESET_14 }],
  [
    'AWS::IoT::TopicRuleDestination',
    {
      Status: refused14(
        'IoT requires Status on every destination update',
        'keep Status in the template'
      ),
    },
  ],
  ['AWS::IoTCoreDeviceAdvisor::SuiteDefinition', { Tags: RESET_14 }],
  ['AWS::IoTSecureTunneling::Tunnel', { Tags: RESET_14 }],
  ['AWS::IoTWireless::FuotaTask', { Description: KEPT_14, Name: KEPT_14, Tags: RESET_14 }],
  ['AWS::KafkaConnect::Connector', { Tags: RESET_14, WorkerConfiguration: RESET_14 }],
  ['AWS::KafkaConnect::CustomPlugin', { Tags: RESET_14 }],
  ['AWS::KafkaConnect::WorkerConfiguration', { Tags: RESET_14 }],
  [
    'AWS::KinesisFirehose::DeliveryStream',
    { DeliveryStreamEncryptionConfigurationInput: RESET_14, Tags: RESET_14 },
  ],
  [
    'AWS::LakeFormation::Resource',
    {
      RoleArn: refused16(
        'Lake Formation requires RoleArn while UseServiceLinkedRole is false',
        'keep RoleArn, or set UseServiceLinkedRole to true in the same deploy',
        { onlyWhileSiblingValue: { property: 'UseServiceLinkedRole', values: [false] } }
      ),
      WithFederation: KEPT_15,
      HybridAccessEnabled: RESET_14,
    },
  ],
  [
    'AWS::LicenseManager::License',
    {
      LicenseMetadata: KEPT_14,
      Status: refused14(
        'License Manager requires Status on every license update',
        'keep Status in the template'
      ),
      Tags: RESET_14,
    },
  ],
  [
    'AWS::LicenseManager::LicenseAssetGroup',
    { Description: RESET_14, Properties: RESET_14, Tags: RESET_14 },
  ],
  ['AWS::LicenseManager::LicenseAssetRuleSet', { Description: KEPT_14, Tags: RESET_14 }],
  ['AWS::Location::APIKey', { Description: KEPT_14, ExpireTime: KEPT_14, Tags: RESET_14 }],
  [
    'AWS::MSK::BatchScramSecret',
    {
      SecretArnList: refused14(
        'the MSK handler rejects an update without SecretArnList',
        'keep SecretArnList in the template'
      ),
    },
  ],
  ['AWS::MSK::Channel', { Tags: RESET_14 }],
  [
    'AWS::MSK::Cluster',
    {
      StorageMode: refused16(
        'MSK rejects an update that removes StorageMode',
        'keep StorageMode in the template'
      ),
      ConfigurationInfo: KEPT_14,
      EncryptionInfo: RESET_8876,
      EnhancedMonitoring: RESET_14,
      LoggingInfo: RESET_14,
      OpenMonitoring: RESET_14,
      Rebalancing: KEPT_14,
      Tags: RESET_14,
    },
  ],
  ['AWS::MSK::Replicator', { LogDelivery: KEPT_14, Tags: RESET_14 }],
  ['AWS::MSK::VpcConnection', { Tags: RESET_14 }],
  [
    'AWS::MWAA::Environment',
    {
      IdentityCenterConfiguration: refused16(
        'MWAA refuses to remove IdentityCenterConfiguration from an existing environment',
        'keep IdentityCenterConfiguration in the template'
      ),
      Teams: RESET_16,
      AirflowConfigurationOptions: KEPT_14,
      AirflowVersion: KEPT_14,
      EnvironmentClass: KEPT_14,
      LoggingConfiguration: keptWithReadOnly8874('CloudWatchLogGroupArn of each log'),
      MaxWebservers: KEPT_14,
      MaxWorkers: KEPT_14,
      MinWebservers: KEPT_14,
      MinWorkers: KEPT_14,
      PluginsS3ObjectVersion: RESET_14,
      PluginsS3Path: KEPT_14,
      RequirementsS3ObjectVersion: RESET_14,
      RequirementsS3Path: KEPT_14,
      Schedulers: KEPT_14,
      StartupScriptS3ObjectVersion: RESET_14,
      StartupScriptS3Path: KEPT_14,
      Tags: RESET_14,
      WebserverAccessMode: KEPT_14,
      WeeklyMaintenanceWindowStart: KEPT_14,
    },
  ],
  [
    'AWS::MWAAServerless::Workflow',
    {
      Code: RESET_14,
      Description: RESET_14,
      Environment: RESET_14,
      LoggingConfiguration: RESET_14,
      NetworkConfiguration: RESET_14,
      Tags: RESET_14,
      TriggerMode: RESET_14,
    },
  ],
  [
    'AWS::MediaConnect::FlowMediaStream',
    {
      Attributes: KEPT_14,
      ClockRate: KEPT_14,
      Description: KEPT_14,
      Tags: RESET_14,
      VideoFormat: KEPT_14,
    },
  ],
  ['AWS::MediaConnect::FlowVpcInterface', { Tags: RESET_14 }],
  [
    'AWS::MemoryDB::MultiRegionCluster',
    { Description: KEPT_14, NumShards: KEPT_14, Tags: RESET_14 },
  ],
  [
    'AWS::NeptuneGraph::Graph',
    { DeletionProtection: KEPT_14, PublicConnectivity: KEPT_14, Tags: RESET_14 },
  ],
  ['AWS::NeptuneGraph::GraphSnapshot', { Tags: RESET_14 }],
  ['AWS::NetworkFirewall::ContainerAssociation', { Description: RESET_14, Tags: RESET_14 }],
  ['AWS::NetworkFirewall::TLSInspectionConfiguration', { Description: RESET_14, Tags: RESET_14 }],
  ['AWS::NetworkFlowMonitor::PerformanceMonitor', { Tags: RESET_14 }],
  [
    'AWS::NetworkManager::ConnectAttachment',
    {
      NatGatewaySupport: refused15(
        'a network attachment with NAT gateway rules must declare NatGatewaySupport',
        'keep NatGatewaySupport in the template',
        { onlyWhileDeclared: ['NatGatewayRules'] }
      ),
      Tags: RESET_14,
    },
  ],
  ['AWS::NetworkManager::ConnectPeer', { Tags: RESET_14 }],
  [
    'AWS::NetworkManager::DirectConnectGatewayAttachment',
    {
      NatGatewaySupport: refused15(
        'a network attachment with NAT gateway rules must declare NatGatewaySupport',
        'keep NatGatewaySupport in the template',
        { onlyWhileDeclared: ['NatGatewayRules'] }
      ),
      NatSystemRouteSupport: KEPT_14,
      Tags: RESET_14,
    },
  ],
  [
    'AWS::NetworkManager::SiteToSiteVpnAttachment',
    {
      NatGatewaySupport: refused15(
        'a network attachment with NAT gateway rules must declare NatGatewaySupport',
        'keep NatGatewaySupport in the template',
        { onlyWhileDeclared: ['NatGatewayRules'] }
      ),
      NatSystemRouteSupport: KEPT_14,
      Tags: RESET_14,
    },
  ],
  ['AWS::NetworkManager::TransitGatewayPeering', { Tags: RESET_14 }],
  ['AWS::NetworkManager::TransitGatewayRouteTableAttachment', { Tags: RESET_14 }],
  ['AWS::NetworkManager::VpcAttachment', { Tags: RESET_14 }],
  ['AWS::NetworkMonitor::Probe', { DestinationPort: KEPT_14, PacketSize: KEPT_14, Tags: RESET_14 }],
  [
    'AWS::NetworkSecurityManager::Deployment',
    {
      AssociatedPolicyList: KEPT_14,
      AssociatedScopeList: KEPT_14,
      DeploymentDescription: KEPT_14,
      Tags: RESET_14,
    },
  ],
  [
    'AWS::NetworkSecurityManager::Policy',
    { AssociatedTemplateAndRuleList: KEPT_14, PolicyDescription: KEPT_14, Tags: RESET_14 },
  ],
  [
    'AWS::NetworkSecurityManager::Rule',
    {
      Configuration: refused16(
        'Network Security Manager requires Configuration on every rule update',
        'keep Configuration in the template'
      ),
      RuleDescription: KEPT_14,
      Tags: RESET_14,
    },
  ],
  [
    'AWS::NetworkSecurityManager::Scope',
    { ScopeConfiguration: KEPT_14, ScopeDescription: KEPT_14, Tags: RESET_14 },
  ],
  [
    'AWS::NetworkSecurityManager::Template',
    { AssociatedRuleList: KEPT_14, Tags: RESET_14, TemplateDescription: KEPT_14 },
  ],
  ['AWS::Notifications::EventRule', { EventPattern: KEPT_14 }],
  ['AWS::Notifications::NotificationConfiguration', { AggregationDuration: KEPT_14 }],
  [
    'AWS::OSIS::Pipeline',
    {
      EncryptionAtRestOptions: KEPT_15,
      ResourcePolicy: RESET_15,
      BufferOptions: KEPT_14,
      LogPublishingOptions: KEPT_14,
      Tags: RESET_14,
    },
  ],
  ['AWS::OpenSearch::DataSource', { Description: KEPT_14 }],
  [
    'AWS::OpenSearchMemory::Space',
    {
      EventExpiryDays: KEPT_14,
      ExtractionModelId: KEPT_14,
      MemoryExpiryDays: KEPT_14,
      MemoryStrategies: KEPT_14,
      Tags: RESET_14,
    },
  ],
  [
    'AWS::OpenSearchServerless::SecurityConfig',
    {
      Description: refused14(
        'OpenSearch Serverless rejects an update with no change to the security config ("No changes detected in policy or policy description")',
        'keep Description, or change SamlOptions in the same deploy',
        { onlyWhileDeclared: ['SamlOptions'], onlyWhileSetUnchanged: 'SamlOptions' }
      ),
      IamFederationOptions: refused14(
        'OpenSearch Serverless rejects an update with no change to the security config ("No changes detected in policy or policy description")',
        'keep IamFederationOptions, or change Description in the same deploy',
        { onlyWhileSetUnchanged: 'Description' }
      ),
      SamlOptions: refused14(
        'OpenSearch Serverless rejects an update with no change to the security config ("No changes detected in policy or policy description")',
        'keep SamlOptions, or change Description in the same deploy',
        { onlyWhileSetUnchanged: 'Description' }
      ),
    },
  ],
  [
    'AWS::OpenSearchService::Application',
    {
      AppConfigs: refused14(
        'OpenSearch rejects an application update with an empty AppConfigs',
        'keep AppConfigs in the template'
      ),
      DataSources: refused14(
        'the OpenSearch handler rejects an update without DataSources',
        'keep DataSources in the template'
      ),
      Tags: RESET_14,
    },
  ],
  [
    'AWS::PCS::ComputeNodeGroup',
    {
      CustomLaunchTemplate: refused16(
        'PCS requires CustomLaunchTemplate while LaunchTemplateMode is CUSTOM',
        'keep CustomLaunchTemplate, or set LaunchTemplateMode to MANAGED with SecurityGroupIds and AmiId in the same deploy',
        {
          onlyWhileSiblingValue: {
            property: 'LaunchTemplateMode',
            values: ['CUSTOM'],
            orUndeclared: true,
          },
        }
      ),
      SpotOptions: refused16(
        'PCS requires SpotOptions while PurchaseOption is SPOT',
        'keep SpotOptions, or set PurchaseOption to a value other than SPOT in the same deploy',
        { onlyWhileSiblingValue: { property: 'PurchaseOption', values: ['SPOT'] } }
      ),
      Tags: RESET_15,
      InstanceHealthChecks: RESET_14,
      NodeLifecycleActions: RESET_14,
      PurchaseOption: refused14(
        'without PurchaseOption the node group is On-Demand, which takes no SpotOptions',
        'keep PurchaseOption in the template',
        { onlyWhileDeclared: ['SpotOptions'] }
      ),
      SlurmConfiguration: RESET_14,
      SshKeyName: RESET_14,
    },
  ],
  [
    'AWS::PCS::Queue',
    { Tags: RESET_15, ComputeNodeGroupConfigurations: RESET_14, SlurmConfiguration: RESET_14 },
  ],
  ['AWS::PaymentCryptography::Alias', { KeyArn: RESET_14 }],
  [
    'AWS::PaymentCryptography::Key',
    {
      DeriveKeyUsage: KEPT_8874,
      Enabled: refused14(
        'the Payment Cryptography handler rejects an update without Enabled',
        'keep Enabled in the template'
      ),
      Policy: RESET_14,
      Tags: RESET_14,
    },
  ],
  [
    'AWS::Personalize::Campaign',
    { CampaignConfig: KEPT_14, MinProvisionedTPS: KEPT_14, Tags: RESET_14 },
  ],
  ['AWS::Personalize::Dataset', { DatasetImportJob: KEPT_14 }],
  ['AWS::Personalize::EventTracker', { Tags: RESET_14 }],
  ['AWS::Personalize::Filter', { Tags: RESET_14 }],
  ['AWS::Redshift::Integration', { IntegrationName: KEPT_14, Tags: RESET_14 }],
  [
    'AWS::ResourceExplorer2::View',
    { Filters: RESET_14, IncludedProperties: RESET_14, Tags: RESET_14 },
  ],
  ['AWS::Route53Profiles::Profile', { Tags: RESET_14 }],
  ['AWS::Route53Profiles::ProfileAssociation', { Priority: RESET_14, Tags: RESET_14 }],
  ['AWS::Route53Profiles::ProfileResourceAssociation', { ResourceProperties: KEPT_14 }],
  ['AWS::S3Express::AccessPoint', { Policy: RESET_14, Scope: RESET_14, Tags: RESET_14 }],
  [
    'AWS::S3Express::DirectoryBucket',
    {
      BucketEncryption: RESET_14,
      InventoryConfigurations: RESET_14,
      LifecycleConfiguration: RESET_14,
      MetricsConfigurations: RESET_14,
      Tags: RESET_14,
    },
  ],
  ['AWS::S3Files::AccessPoint', { Tags: RESET_14 }],
  ['AWS::S3Files::FileSystem', { SynchronizationConfiguration: RESET_8874, Tags: RESET_14 }],
  [
    'AWS::S3Files::MountTarget',
    {
      SecurityGroups: refused14(
        'S3 Files requires SecurityGroups on every mount target update',
        'keep SecurityGroups in the template'
      ),
    },
  ],
  [
    'AWS::S3Tables::StorageLens',
    { DataExport: RESET_14, Exclude: RESET_14, Include: RESET_14, Tags: RESET_14 },
  ],
  ['AWS::SCN::DataIntegrationFlow', { Tags: RESET_14 }],
  [
    'AWS::SCN::Dataset',
    {
      Description: {
        ...refused14(
          'CloudFormation sends no description, and Supply Chain rejects an update without one',
          'keep Description in the template, with another text'
        ),
        evidence: '#8934',
      },
      Tags: { ...RESET_14, evidence: '#8934' },
    },
  ],
  ['AWS::SCN::Instance', { Tags: RESET_15, InstanceDescription: KEPT_14, InstanceName: KEPT_14 }],
  [
    'AWS::SCN::Namespace',
    {
      Description: refused14(
        'Supply Chain rejects a namespace update without a description ("No update contents specified")',
        'keep Description in the template'
      ),
      Tags: RESET_14,
    },
  ],
  ['AWS::SMSVOICE::RegistrationAttachment', { Tags: RESET_14 }],
  ['AWS::SSMQuickSetup::LifecycleAutomation', { Tags: RESET_14 }],
  [
    'AWS::SageMaker::Cluster',
    {
      AutoScaling: RESET_15,
      ClusterRole: KEPT_15,
      TieredStorageConfig: RESET_15,
      NodeRecovery: KEPT_14,
      Tags: RESET_14,
    },
  ],
  [
    'AWS::SageMaker::Extension',
    { ConfigurationValues: KEPT_14, ExtensionVersion: KEPT_14, Tags: RESET_14 },
  ],
  ['AWS::SageMaker::InferenceComponent', { InferenceComponentName: KEPT_14, Tags: RESET_14 }],
  [
    'AWS::SageMaker::InferenceExperiment',
    { DataStorageConfig: KEPT_14, Description: KEPT_14, ShadowModeConfig: KEPT_14, Tags: RESET_14 },
  ],
  ['AWS::SageMaker::InferenceRouter', { Tags: RESET_14 }],
  [
    'AWS::SecurityAgent::AgentSpace',
    {
      CodeReviewSettings: RESET_15,
      AwsResources: RESET_14,
      Description: RESET_14,
      Tags: RESET_14,
      TargetDomainIds: KEPT_14,
    },
  ],
  [
    'AWS::SecurityAgent::Pentest',
    {
      CleanUpStrategy: RESET_14,
      CodeRemediationStrategy: RESET_14,
      DisableManagedSkills: RESET_14,
      ExcludeRiskTypes: RESET_14,
      LogConfig: RESET_14,
      MaxTaskHours: RESET_14,
      NetworkTrafficConfig: RESET_14,
      TestScope: KEPT_14,
      Title: KEPT_14,
      VpcConfig: RESET_14,
    },
  ],
  ['AWS::SecurityAgent::PrivateConnection', { Tags: RESET_14 }],
  [
    'AWS::SecurityAgent::SecurityRequirementPack',
    { Description: KEPT_14, SecurityRequirements: RESET_14, Status: KEPT_14, Tags: RESET_14 },
  ],
  ['AWS::SecurityAgent::TargetDomain', { Tags: RESET_14 }],
  ['AWS::ServerlessRepo::Application', { HomePageUrl: KEPT_14, Labels: RESET_14 }],
  [
    'AWS::ServiceDiscovery::PrivateDnsNamespace',
    { Description: RESET_14, Properties: RESET_14, Tags: RESET_14 },
  ],
  [
    'AWS::ServiceDiscovery::PublicDnsNamespace',
    { Description: RESET_14, Properties: RESET_14, Tags: RESET_14 },
  ],
  ['AWS::Textract::Adapter', { AutoUpdate: KEPT_14, Description: KEPT_14, Tags: RESET_14 }],
  ['AWS::Timestream::InfluxDBBackup', { Tags: RESET_14 }],
  [
    'AWS::Timestream::InfluxDBCluster',
    {
      DbInstanceType: refused16(
        'AWS drops the removal of DbInstanceType, and Timestream for InfluxDB rejects an update with nothing else to change',
        'keep DbInstanceType in the template (beside a change to DbParameterGroupIdentifier, DeploymentConfiguration, FailoverMode, LogDeliveryConfiguration, MaintenanceSchedule or Port the removal deploys, but AWS keeps the value)',
        {
          unlessSiblingChanges: [
            'DbParameterGroupIdentifier',
            'DeploymentConfiguration',
            'FailoverMode',
            'LogDeliveryConfiguration',
            'MaintenanceSchedule',
            'Port',
          ],
          keptWhenAllowed: true,
        }
      ),
      DbParameterGroupIdentifier: refused16(
        'AWS drops the removal of DbParameterGroupIdentifier, and Timestream for InfluxDB rejects an update with nothing else to change',
        'keep DbParameterGroupIdentifier in the template (beside a change to DbInstanceType, DeploymentConfiguration, FailoverMode, LogDeliveryConfiguration, MaintenanceSchedule or Port the removal deploys, but AWS keeps the value)',
        {
          unlessSiblingChanges: [
            'DbInstanceType',
            'DeploymentConfiguration',
            'FailoverMode',
            'LogDeliveryConfiguration',
            'MaintenanceSchedule',
            'Port',
          ],
          keptWhenAllowed: true,
        }
      ),
      LogDeliveryConfiguration: refused16(
        'AWS drops the removal of LogDeliveryConfiguration, and Timestream for InfluxDB rejects an update with nothing else to change',
        'keep LogDeliveryConfiguration in the template (beside a change to DbInstanceType, DbParameterGroupIdentifier, DeploymentConfiguration, FailoverMode, MaintenanceSchedule or Port the removal deploys, but AWS keeps the value)',
        {
          unlessSiblingChanges: [
            'DbInstanceType',
            'DbParameterGroupIdentifier',
            'DeploymentConfiguration',
            'FailoverMode',
            'MaintenanceSchedule',
            'Port',
          ],
          keptWhenAllowed: true,
        }
      ),
      MaintenanceSchedule: refused16(
        'AWS drops the removal of MaintenanceSchedule, and Timestream for InfluxDB rejects an update with nothing else to change',
        'keep MaintenanceSchedule in the template (beside a change to DbInstanceType, DbParameterGroupIdentifier, DeploymentConfiguration, FailoverMode, LogDeliveryConfiguration or Port the removal deploys, but AWS keeps the value)',
        {
          unlessSiblingChanges: [
            'DbInstanceType',
            'DbParameterGroupIdentifier',
            'DeploymentConfiguration',
            'FailoverMode',
            'LogDeliveryConfiguration',
            'Port',
          ],
          keptWhenAllowed: true,
        }
      ),
      Port: refused16(
        'AWS drops the removal of Port, and Timestream for InfluxDB rejects an update with nothing else to change',
        'keep Port in the template (beside a change to DbInstanceType, DbParameterGroupIdentifier, DeploymentConfiguration, FailoverMode, LogDeliveryConfiguration or MaintenanceSchedule the removal deploys, but AWS keeps the value)',
        {
          unlessSiblingChanges: [
            'DbInstanceType',
            'DbParameterGroupIdentifier',
            'DeploymentConfiguration',
            'FailoverMode',
            'LogDeliveryConfiguration',
            'MaintenanceSchedule',
          ],
          keptWhenAllowed: true,
        }
      ),
      Tags: RESET_14,
    },
  ],
  [
    'AWS::Timestream::InfluxDBInstance',
    {
      AllocatedStorage: refused16(
        'AWS drops the removal of AllocatedStorage, and Timestream for InfluxDB rejects an update with nothing else to change',
        'keep AllocatedStorage in the template (beside a change to DbInstanceType, DbParameterGroupIdentifier, DbStorageType, DeploymentType, LogDeliveryConfiguration, MaintenanceSchedule or Port the removal deploys, but AWS keeps the value)',
        {
          unlessSiblingChanges: [
            'DbInstanceType',
            'DbParameterGroupIdentifier',
            'DbStorageType',
            'DeploymentType',
            'LogDeliveryConfiguration',
            'MaintenanceSchedule',
            'Port',
          ],
          keptWhenAllowed: true,
        }
      ),
      DbInstanceType: refused16(
        'AWS drops the removal of DbInstanceType, and Timestream for InfluxDB rejects an update with nothing else to change',
        'keep DbInstanceType in the template (beside a change to AllocatedStorage, DbParameterGroupIdentifier, DbStorageType, DeploymentType, LogDeliveryConfiguration, MaintenanceSchedule or Port the removal deploys, but AWS keeps the value)',
        {
          unlessSiblingChanges: [
            'AllocatedStorage',
            'DbParameterGroupIdentifier',
            'DbStorageType',
            'DeploymentType',
            'LogDeliveryConfiguration',
            'MaintenanceSchedule',
            'Port',
          ],
          keptWhenAllowed: true,
        }
      ),
      DbStorageType: refused16(
        'AWS drops the removal of DbStorageType, and Timestream for InfluxDB rejects an update with nothing else to change',
        'keep DbStorageType in the template (beside a change to AllocatedStorage, DbInstanceType, DbParameterGroupIdentifier, DeploymentType, LogDeliveryConfiguration, MaintenanceSchedule or Port the removal deploys, but AWS keeps the value)',
        {
          unlessSiblingChanges: [
            'AllocatedStorage',
            'DbInstanceType',
            'DbParameterGroupIdentifier',
            'DeploymentType',
            'LogDeliveryConfiguration',
            'MaintenanceSchedule',
            'Port',
          ],
          keptWhenAllowed: true,
        }
      ),
      DeploymentType: refused16(
        'AWS drops the removal of DeploymentType, and Timestream for InfluxDB rejects an update with nothing else to change',
        'keep DeploymentType in the template (beside a change to AllocatedStorage, DbInstanceType, DbParameterGroupIdentifier, DbStorageType, LogDeliveryConfiguration, MaintenanceSchedule or Port the removal deploys, but AWS keeps the value)',
        {
          unlessSiblingChanges: [
            'AllocatedStorage',
            'DbInstanceType',
            'DbParameterGroupIdentifier',
            'DbStorageType',
            'LogDeliveryConfiguration',
            'MaintenanceSchedule',
            'Port',
          ],
          keptWhenAllowed: true,
        }
      ),
      LogDeliveryConfiguration: refused16(
        'AWS drops the removal of LogDeliveryConfiguration, and Timestream for InfluxDB rejects an update with nothing else to change',
        'keep LogDeliveryConfiguration in the template (beside a change to AllocatedStorage, DbInstanceType, DbParameterGroupIdentifier, DbStorageType, DeploymentType, MaintenanceSchedule or Port the removal deploys, but AWS keeps the value)',
        {
          unlessSiblingChanges: [
            'AllocatedStorage',
            'DbInstanceType',
            'DbParameterGroupIdentifier',
            'DbStorageType',
            'DeploymentType',
            'MaintenanceSchedule',
            'Port',
          ],
          keptWhenAllowed: true,
        }
      ),
      MaintenanceSchedule: refused16(
        'AWS drops the removal of MaintenanceSchedule, and Timestream for InfluxDB rejects an update with nothing else to change',
        'keep MaintenanceSchedule in the template (beside a change to AllocatedStorage, DbInstanceType, DbParameterGroupIdentifier, DbStorageType, DeploymentType, LogDeliveryConfiguration or Port the removal deploys, but AWS keeps the value)',
        {
          unlessSiblingChanges: [
            'AllocatedStorage',
            'DbInstanceType',
            'DbParameterGroupIdentifier',
            'DbStorageType',
            'DeploymentType',
            'LogDeliveryConfiguration',
            'Port',
          ],
          keptWhenAllowed: true,
        }
      ),
      Port: refused16(
        'AWS drops the removal of Port, and Timestream for InfluxDB rejects an update with nothing else to change',
        'keep Port in the template (beside a change to AllocatedStorage, DbInstanceType, DbParameterGroupIdentifier, DbStorageType, DeploymentType, LogDeliveryConfiguration or MaintenanceSchedule the removal deploys, but AWS keeps the value)',
        {
          unlessSiblingChanges: [
            'AllocatedStorage',
            'DbInstanceType',
            'DbParameterGroupIdentifier',
            'DbStorageType',
            'DeploymentType',
            'LogDeliveryConfiguration',
            'MaintenanceSchedule',
          ],
          keptWhenAllowed: true,
        }
      ),
      Tags: RESET_14,
    },
  ],
  ['AWS::Transcribe::MedicalVocabulary', { Tags: RESET_14 }],
  ['AWS::Translate::ParallelData', { Tags: RESET_14 }],
  ['AWS::Translate::Terminology', { Description: RESET_14, Tags: RESET_14 }],
  ['AWS::VerifiedPermissions::IdentitySource', { PrincipalEntityType: RESET_14 }],
  ['AWS::VerifiedPermissions::Policy', { Name: KEPT_14 }],
  ['AWS::WAFv2::LoggingConfiguration', { LoggingFilter: RESET_14, RedactedFields: RESET_14 }],
  ['AWS::WellArchitected::Lens', { Tags: RESET_14 }],
  ['AWS::WellArchitected::Profile', { Tags: RESET_14 }],
];
