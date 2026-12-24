/** cfn-verdict: cc-top-level-removal-refusals-batch-14 (dated in scripts/cfn-verdicts.ts) */
import { KEPT_16, RESET_16, refused16, refusedViaCc16 } from './cc-top-level-removals-batch-16.js';
import { KEPT_15, RESET_15, refusedViaCc15 } from './cc-top-level-removals-batch-15.js';
import { keptWithReadOnly8874 } from './cc-lifted-removal-rows.js';
import type { CcRemovalMeasurement } from './cc-top-level-removals.js';

type Condition = Pick<
  CcRemovalMeasurement,
  'onlyWhileDeclared' | 'onlyWhileUndeclared' | 'onlyWhileSetUnchanged' | 'onlyWhileRecordedMember'
>;
const BATCH_14 = { measuredOn: '2026-12-22', evidence: '#8040' } as const;
export const RESET_14: CcRemovalMeasurement = { ...BATCH_14, verdict: 'reset' };
export const KEPT_14: CcRemovalMeasurement = { ...BATCH_14, verdict: 'kept-cfn-parity' };
const MEASURED_8876 = { measuredOn: '2026-12-22', evidence: '#8876' } as const;
export const RESET_8876: CcRemovalMeasurement = { ...MEASURED_8876, verdict: 'reset' };
export function kept8876(omitRemoval: string): CcRemovalMeasurement {
  return { ...MEASURED_8876, verdict: 'kept-cfn-parity', omitRemoval };
}
export function refusedViaCc8876(
  cause: string,
  nextStep: string,
  when?: Condition
): CcRemovalMeasurement {
  return { ...refusedViaCc14(cause, nextStep, when), ...MEASURED_8876 };
}
export function refused14(cause: string, nextStep: string, when?: Condition): CcRemovalMeasurement {
  return { ...BATCH_14, verdict: 'refuse-cfn-fails', cause, nextStep, ...when };
}
export function refusedViaCc14(
  cause: string,
  nextStep: string,
  when?: Condition
): CcRemovalMeasurement {
  return { ...refused14(cause, nextStep, when), onlyViaCloudControl: true };
}

export const CC_TOP_LEVEL_REMOVALS_BATCH_14: ReadonlyArray<
  readonly [string, Readonly<Record<string, CcRemovalMeasurement>>]
> = [
  ['AWS::ACMPCA::CertificateAuthorityActivation', { Status: RESET_14 }],
  [
    'AWS::APIPortal::Portal',
    { IncludedProductArns: KEPT_14, RumAppMonitorName: KEPT_14, Tags: RESET_14 },
  ],
  ['AWS::APIPortal::ProductSharingPolicy', { Tags: RESET_14 }],
  [
    'AWS::APS::AnomalyDetector',
    {
      EvaluationIntervalInSeconds: RESET_14,
      Labels: RESET_14,
      MissingDataAction: KEPT_14,
      Tags: RESET_14,
    },
  ],
  ['AWS::APS::RuleGroupsNamespace', { Tags: RESET_14 }],
  [
    'AWS::APS::Scraper',
    {
      RoleConfiguration: KEPT_15,
      Alias: KEPT_14,
      ScraperLoggingConfiguration: RESET_14,
      Tags: RESET_14,
    },
  ],
  [
    'AWS::ARCRegionSwitch::Plan',
    {
      ServiceQuotaChecksEnabled: KEPT_15,
      AssociatedAlarms: RESET_14,
      Description: RESET_14,
      ExecutionRole: refused14(
        'CloudFormation requires ExecutionRole on update',
        'keep ExecutionRole in the template'
      ),
      RecoveryTimeObjectiveMinutes: RESET_14,
      ReportConfiguration: RESET_14,
      Tags: RESET_14,
      Triggers: RESET_14,
      Workflows: refused14(
        'CloudFormation requires Workflows on update',
        'keep Workflows in the template'
      ),
    },
  ],
  [
    'AWS::ARCZonalShift::ZonalAutoshiftConfiguration',
    {
      PracticeRunConfiguration: refused16(
        'a practice run configuration cannot be deleted while zonal autoshift is enabled',
        'keep PracticeRunConfiguration in the template',
        { onlyWhileDeclared: ['ZonalAutoshiftStatus'] }
      ),
      ZonalAutoshiftStatus: RESET_14,
    },
  ],
  [
    'AWS::AccessAnalyzer::Analyzer',
    {
      AnalyzerConfiguration: refused16(
        'an internal access analyzer needs its analysis rules',
        'keep AnalyzerConfiguration in the template',
        {
          onlyWhileSiblingValue: {
            property: 'Type',
            values: ['ACCOUNT_INTERNAL_ACCESS', 'ORGANIZATION_INTERNAL_ACCESS'],
          },
        }
      ),
      ArchiveRules: RESET_14,
      Tags: RESET_14,
    },
  ],
  [
    'AWS::AgentRegistry::Registry',
    {
      ApprovalConfiguration: KEPT_14,
      CustomMetadataSchemaConfiguration: KEPT_14,
      Description: RESET_14,
      DiscoveryConfiguration: KEPT_14,
      Tags: RESET_14,
    },
  ],
  [
    'AWS::AgentRegistry::RegistryRecord',
    {
      CustomMetadata: KEPT_14,
      Description: RESET_14,
      DisplayName: KEPT_14,
      RecordVersion: KEPT_14,
      Tags: RESET_14,
    },
  ],
  [
    'AWS::AmazonMQ::Broker',
    {
      DataReplicationMode: KEPT_15,
      ResourceShareArns: KEPT_15,
      StorageSize: KEPT_15,
      Logs: RESET_14,
      MaintenanceWindowStartTime: KEPT_14,
      SecurityGroups: KEPT_14,
      Tags: RESET_14,
    },
  ],
  ['AWS::AmplifyGen3::App', { Backend: RESET_14, Tags: RESET_14, Web: RESET_14 }],
  [
    'AWS::AmplifyGen3::IntegrationConfiguration',
    { ResourceConfiguration: KEPT_14, Tags: RESET_14 },
  ],
  ['AWS::ApiGatewayV2::ApiMapping', { ApiMappingKey: KEPT_14 }],
  [
    'AWS::ApiGatewayV2::DomainName',
    {
      DomainNameConfigurations: refused14(
        'API Gateway requires one domain name configuration',
        'keep DomainNameConfigurations in the template'
      ),
      RoutingMode: RESET_14,
      Tags: RESET_14,
    },
  ],
  ['AWS::AppFabric::AppAuthorization', { Tags: RESET_14 }],
  ['AWS::AppFabric::AppBundle', { Tags: RESET_14 }],
  [
    'AWS::AppFlow::Flow',
    { Description: RESET_14, FlowStatus: KEPT_14, MetadataCatalogConfig: RESET_14, Tags: RESET_14 },
  ],
  ['AWS::AppIntegrations::DataIntegration', { Description: KEPT_14, Tags: RESET_14 }],
  ['AWS::ApplicationInsights::Application', { CWEMonitorEnabled: KEPT_14, Tags: RESET_14 }],
  ['AWS::ApplicationSignals::InstrumentationConfig', { Tags: RESET_14 }],
  [
    'AWS::Assurance::Environment',
    {
      Description: { ...KEPT_14, evidence: '#8908' },
      KmsKeyArn: { ...RESET_14, evidence: '#8908' },
      OperatorRole: { ...KEPT_14, evidence: '#8908' },
      Regions: { ...KEPT_14, evidence: '#8908' },
      Tags: { ...RESET_14, evidence: '#8908' },
    },
  ],
  [
    'AWS::B2BI::Capability',
    {
      InstructionsDocuments: refused14(
        'the B2BI handler rejects an update without InstructionsDocuments',
        'keep InstructionsDocuments in the template'
      ),
      Tags: RESET_14,
    },
  ],
  ['AWS::B2BI::Partnership', { Tags: RESET_15, CapabilityOptions: KEPT_14 }],
  ['AWS::B2BI::Profile', { Email: KEPT_14, Tags: RESET_14 }],
  [
    'AWS::BCM::ScheduledReport',
    {
      Description: KEPT_14,
      Tags: RESET_14,
      WidgetDateRangeOverride: RESET_14,
      WidgetIds: RESET_14,
    },
  ],
  ['AWS::BCMDataExports::Export', { Tags: RESET_14 }],
  ['AWS::Backup::TieringConfiguration', { TieringConfigurationTags: RESET_14 }],
  ['AWS::BackupGateway::Hypervisor', { Host: KEPT_14 }],
  [
    'AWS::Batch::ConsumableResource',
    {
      Tags: refused14(
        'CloudFormation and Cloud Control both answer the removal of Tags with "Access denied"',
        'keep Tags in the template'
      ),
    },
  ],
  ['AWS::Batch::QuotaShare', { State: KEPT_14, Tags: RESET_14 }],
  ['AWS::Batch::ServiceEnvironment', { State: KEPT_15, Tags: RESET_14 }],
  [
    'AWS::BcmPricingCalculator::BillScenario',
    {
      CostCategoryGroupSharingPreferenceArn: KEPT_14,
      ExpiresAt: KEPT_14,
      GroupSharingPreference: KEPT_14,
      Name: KEPT_14,
      Tags: RESET_14,
    },
  ],
  ['AWS::BcmPricingCalculator::WorkloadEstimate', { ExpiresAt: KEPT_14, Tags: RESET_14 }],
  ['AWS::BedrockMantle::Project', { Tags: RESET_14 }],
  ['AWS::Budgets::Budget', { ResourceTags: RESET_14 }],
  ['AWS::Budgets::BudgetsAction', { ResourceTags: RESET_14 }],
  ['AWS::CE::AnomalySubscription', { Threshold: KEPT_14, ThresholdExpression: KEPT_14 }],
  ['AWS::CE::CostCategory', { DefaultValue: RESET_14, SplitChargeRules: RESET_14, Tags: RESET_14 }],
  ['AWS::CUR::ReportDefinition', { AdditionalArtifacts: RESET_14, Tags: RESET_14 }],
  ['AWS::Cases::Case', { Tags: RESET_14 }],
  ['AWS::Cases::RelatedItem', { Tags: RESET_14 }],
  [
    'AWS::CertificateManager::AcmeEndpoint',
    { Contact: { ...KEPT_14, evidence: '#8934' }, Tags: { ...RESET_14, evidence: '#8934' } },
  ],
  ['AWS::CertificateManager::AcmeExternalAccountBinding', { Tags: RESET_14 }],
  ['AWS::Chime::AppInstanceBot', { Metadata: RESET_14, Name: RESET_14, Tags: RESET_14 }],
  ['AWS::Chime::ChannelFlow', { Tags: RESET_14 }],
  [
    'AWS::Chime::MediaInsightsPipelineConfiguration',
    { RealTimeAlertConfiguration: RESET_14, Tags: RESET_14 },
  ],
  ['AWS::Chime::VoiceConnector', { Tags: RESET_14 }],
  ['AWS::CleanRoomsML::ConfiguredModelAlgorithm', { Tags: RESET_14 }],
  ['AWS::CleanRoomsML::TrainingDataset', { Tags: RESET_14 }],
  ['AWS::Cloud9::EnvironmentEC2', { Description: RESET_14, Name: KEPT_14, Tags: RESET_14 }],
  ['AWS::CloudExtensions::Profile', { Description: RESET_14, Tags: RESET_14 }],
  [
    'AWS::CloudExtensions::ProfileEntry',
    {
      Description: RESET_14,
      ExecutionRole: RESET_14,
      Name: KEPT_14,
      Tags: RESET_14,
      VersionPolicy: KEPT_14,
    },
  ],
  ['AWS::CloudFront::Distribution', { Tags: RESET_14 }],
  ['AWS::CloudWatch::ResourceMetricsConfiguration', { MetricSelections: RESET_14 }],
  ['AWS::CodeConnections::Connection', { Tags: RESET_14 }],
  ['AWS::CodeConnections::Host', { VpcConfiguration: KEPT_16, Tags: RESET_14 }],
  ['AWS::CodeStarConnections::Connection', { Tags: RESET_14 }],
  ['AWS::Comprehend::DocumentClassifier', { ModelPolicy: RESET_14, Tags: RESET_14 }],
  ['AWS::Comprehend::DocumentClassifierEndpoint', { Tags: RESET_14 }],
  ['AWS::Comprehend::EntityRecognizer', { Tags: RESET_14 }],
  [
    'AWS::Comprehend::EntityRecognizerEndpoint',
    {
      DataAccessRoleArn: KEPT_14,
      ModelArn: refused14(
        'an entity recognizer endpoint needs exactly one of ModelArn or FlywheelArn',
        'keep ModelArn in the template',
        { onlyWhileUndeclared: ['FlywheelArn'] }
      ),
      Tags: RESET_14,
    },
  ],
  [
    'AWS::Comprehend::Flywheel',
    { ActiveModelArn: KEPT_14, DataSecurityConfig: KEPT_14, Tags: RESET_14 },
  ],
  [
    'AWS::Connect::TestCase',
    {
      Description: KEPT_14,
      EntryPoint: KEPT_14,
      InitializationData: KEPT_14,
      Status: KEPT_14,
      Tags: RESET_14,
    },
  ],
  ['AWS::Connect::UserHierarchyStructure', { UserHierarchyStructure: RESET_14 }],
  ['AWS::ConnectCampaigns::Campaign', { Tags: RESET_14 }],
  [
    'AWS::ConnectCampaignsV2::Campaign',
    {
      ChannelSubtypeConfig: refused16(
        'the campaign service requires ChannelSubtypeConfig while Type is MANAGED',
        'keep ChannelSubtypeConfig in the template',
        { onlyWhileSiblingValue: { property: 'Type', values: ['MANAGED'] } }
      ),
      ConnectCampaignFlowArn: refused16(
        'the campaign service requires ConnectCampaignFlowArn while Type is JOURNEY',
        'keep ConnectCampaignFlowArn in the template',
        {
          onlyWhileSiblingValue: { property: 'Type', values: ['JOURNEY'], orUndeclared: true },
          onlyWhileUndeclared: ['ChannelSubtypeConfig'],
        }
      ),
      Source: refused16(
        'the campaign service rejects an update that removes the source',
        'keep Source in the template'
      ),
      Type: KEPT_16,
      EntryLimitsConfig: RESET_15,
      CommunicationLimitsOverride: RESET_14,
      CommunicationTimeConfig: RESET_8876,
      Schedule: refused14(
        'the campaign service rejects an update that removes the schedule',
        'keep Schedule in the template'
      ),
      Tags: RESET_14,
    },
  ],
  [
    'AWS::ConnectCampaignsV2::InstanceIntegration',
    {
      ObjectTypeNames: refused14(
        'Connect Campaigns requires object type names on update',
        'keep ObjectTypeNames in the template'
      ),
    },
  ],
  ['AWS::CredentialBroker::CredentialProvider', { Tags: { ...RESET_14, evidence: '#8934' } }],
  [
    'AWS::CredentialBroker::CredentialProviderPool',
    { IdentityCenterConfiguration: RESET_16, EncryptionConfiguration: KEPT_14, Tags: RESET_14 },
  ],
  [
    'AWS::CustomerProfiles::CalculatedAttributeDefinition',
    { Conditions: KEPT_14, Description: KEPT_14, DisplayName: KEPT_14, Tags: RESET_14 },
  ],
  [
    'AWS::CustomerProfiles::Integration',
    {
      ObjectTypeName: refused14(
        'an integration needs ObjectTypeName or ObjectTypeNames',
        'keep ObjectTypeName in the template',
        { onlyWhileUndeclared: ['ObjectTypeNames'] }
      ),
      Tags: RESET_14,
    },
  ],
  [
    'AWS::DAX::Cluster',
    {
      Description: refused16(
        'AWS drops the removal of Description, and DAX rejects an update with nothing else to change',
        'keep Description in the template (beside a change to AvailabilityZones, NotificationTopicARN, ParameterGroupName, PreferredMaintenanceWindow, ReplicationFactor or SecurityGroupIds the removal deploys, but AWS keeps the value)',
        {
          unlessSiblingChanges: [
            'AvailabilityZones',
            'NotificationTopicARN',
            'ParameterGroupName',
            'PreferredMaintenanceWindow',
            'ReplicationFactor',
            'SecurityGroupIds',
          ],
          keptWhenAllowed: true,
        }
      ),
      NotificationTopicARN: refused16(
        'AWS drops the removal of NotificationTopicARN, and DAX rejects an update with nothing else to change',
        'keep NotificationTopicARN in the template (beside a change to AvailabilityZones, Description, ParameterGroupName, PreferredMaintenanceWindow, ReplicationFactor or SecurityGroupIds the removal deploys, but AWS keeps the value)',
        {
          unlessSiblingChanges: [
            'AvailabilityZones',
            'Description',
            'ParameterGroupName',
            'PreferredMaintenanceWindow',
            'ReplicationFactor',
            'SecurityGroupIds',
          ],
          keptWhenAllowed: true,
        }
      ),
      ParameterGroupName: refused16(
        'AWS drops the removal of ParameterGroupName, and DAX rejects an update with nothing else to change',
        'keep ParameterGroupName in the template (beside a change to AvailabilityZones, Description, NotificationTopicARN, PreferredMaintenanceWindow, ReplicationFactor or SecurityGroupIds the removal deploys, but AWS keeps the value)',
        {
          unlessSiblingChanges: [
            'AvailabilityZones',
            'Description',
            'NotificationTopicARN',
            'PreferredMaintenanceWindow',
            'ReplicationFactor',
            'SecurityGroupIds',
          ],
          keptWhenAllowed: true,
        }
      ),
      PreferredMaintenanceWindow: refused16(
        'AWS drops the removal of PreferredMaintenanceWindow, and DAX rejects an update with nothing else to change',
        'keep PreferredMaintenanceWindow in the template (beside a change to AvailabilityZones, Description, NotificationTopicARN, ParameterGroupName, ReplicationFactor or SecurityGroupIds the removal deploys, but AWS keeps the value)',
        {
          unlessSiblingChanges: [
            'AvailabilityZones',
            'Description',
            'NotificationTopicARN',
            'ParameterGroupName',
            'ReplicationFactor',
            'SecurityGroupIds',
          ],
          keptWhenAllowed: true,
        }
      ),
      SecurityGroupIds: refused16(
        'AWS drops the removal of SecurityGroupIds, and DAX rejects an update with nothing else to change',
        'keep SecurityGroupIds in the template (beside a change to AvailabilityZones, Description, NotificationTopicARN, ParameterGroupName, PreferredMaintenanceWindow or ReplicationFactor the removal deploys, but AWS keeps the value)',
        {
          unlessSiblingChanges: [
            'AvailabilityZones',
            'Description',
            'NotificationTopicARN',
            'ParameterGroupName',
            'PreferredMaintenanceWindow',
            'ReplicationFactor',
          ],
          keptWhenAllowed: true,
        }
      ),
      AvailabilityZones: KEPT_14,
      Tags: RESET_14,
    },
  ],
  [
    'AWS::DAX::SubnetGroup',
    {
      Description: refused14(
        'DAX rejects a subnet group update with nothing to modify ("No modifications were requested")',
        'keep Description, or change SubnetIds in the same deploy',
        { onlyWhileSetUnchanged: 'SubnetIds' }
      ),
    },
  ],
  [
    'AWS::DLM::LifecyclePolicy',
    {
      CopyTags: KEPT_15,
      CreateInterval: KEPT_15,
      CrossRegionCopyConfiguration: KEPT_15,
      CrossRegionCopyTargets: KEPT_15,
      DefaultPolicy: KEPT_15,
      Exclusions: KEPT_15,
      ExtendDeletion: KEPT_15,
      RetainInterval: KEPT_15,
      Description: KEPT_14,
      ExecutionRoleArn: KEPT_14,
      PolicyDetails: keptWithReadOnly8874('PolicyDetails.CrossRegionCopyConfiguration'),
      State: KEPT_14,
      Tags: RESET_14,
    },
  ],
  [
    'AWS::DMS::DataMigration',
    {
      DataMigrationName: KEPT_14,
      DataMigrationSettings: KEPT_14,
      SourceDataSettings: RESET_14,
      Tags: RESET_14,
    },
  ],
  [
    'AWS::DMS::InstanceProfile',
    {
      PubliclyAccessible: KEPT_16,
      AvailabilityZone: KEPT_14,
      Description: KEPT_14,
      InstanceProfileName: KEPT_14,
      KmsKeyArn: KEPT_14,
      NetworkType: KEPT_14,
      SubnetGroupIdentifier: KEPT_14,
      Tags: RESET_14,
      VpcSecurityGroups: KEPT_14,
    },
  ],
  [
    'AWS::DMS::MigrationProject',
    {
      Description: KEPT_14,
      MigrationProjectName: KEPT_14,
      SchemaConversionApplicationAttributes: KEPT_14,
      Tags: RESET_14,
      TransformationRules: KEPT_14,
    },
  ],
  [
    'AWS::DMS::ReplicationConfig',
    { ReplicationSettings: RESET_14, SupplementalSettings: KEPT_14, Tags: RESET_14 },
  ],
  [
    'AWS::DMS::ReplicationInstance',
    {
      AllocatedStorage: KEPT_14,
      AutoMinorVersionUpgrade: KEPT_14,
      AvailabilityZone: KEPT_14,
      EngineVersion: KEPT_14,
      MultiAZ: KEPT_14,
      NetworkType: KEPT_14,
      PreferredMaintenanceWindow: KEPT_14,
      ReplicationInstanceIdentifier: KEPT_14,
      Tags: RESET_14,
      VpcSecurityGroupIds: KEPT_14,
    },
  ],
  ['AWS::DMS::ReplicationSubnetGroup', { Tags: RESET_14 }],
  [
    'AWS::DMS::ReplicationTask',
    {
      CdcStartPosition: KEPT_14,
      CdcStopPosition: KEPT_14,
      ReplicationTaskIdentifier: KEPT_14,
      ReplicationTaskSettings: KEPT_14,
      Tags: RESET_14,
      TaskData: KEPT_14,
    },
  ],
  ['AWS::DSQL::Stream', { Tags: RESET_14 }],
  ['AWS::DataExchange::DataSet', { Tags: RESET_14 }],
  ['AWS::DataSync::LocationFSxLustre', { Tags: RESET_14 }],
  ['AWS::DataSync::LocationFSxONTAP', { Tags: RESET_14 }],
  ['AWS::DataSync::LocationFSxOpenZFS', { Tags: RESET_14 }],
  [
    'AWS::DataZone::EnvironmentActions',
    {
      Description: KEPT_14,
      Parameters: refused14(
        'the DataZone handler rejects an update without Parameters',
        'keep Parameters in the template'
      ),
    },
  ],
  ['AWS::Deadline::Budget', { Description: KEPT_14, Tags: RESET_14 }],
  [
    'AWS::Deadline::Fleet',
    { Description: KEPT_14, HostConfiguration: KEPT_14, MinWorkerCount: KEPT_14, Tags: RESET_14 },
  ],
  ['AWS::Deadline::LicenseEndpoint', { Tags: RESET_14 }],
  ['AWS::Deadline::Worker', { Tags: RESET_14 }],
  ['AWS::DevOpsAgent::PrivateConnection', { Tags: RESET_14 }],
  ['AWS::DevOpsAgent::Service', { Name: KEPT_14, Tags: RESET_14 }],
  ['AWS::DirectoryService::MicrosoftAD', { EnableSso: RESET_14 }],
  [
    'AWS::DocDB::DBInstance',
    {
      AutoMinorVersionUpgrade: KEPT_14,
      CACertificateIdentifier: KEPT_14,
      EnablePerformanceInsights: KEPT_14,
      PreferredMaintenanceWindow: KEPT_14,
      Tags: RESET_14,
    },
  ],
  ['AWS::DocDB::DBSubnetGroup', { Tags: RESET_14 }],
  [
    'AWS::DocDBElastic::Cluster',
    {
      BackupRetentionPeriod: refused16(
        'AWS drops the removal of BackupRetentionPeriod, and DocumentDB Elastic rejects an update with nothing else to change',
        'keep BackupRetentionPeriod in the template (beside a change to AdminUserPassword, PreferredBackupWindow, PreferredMaintenanceWindow, ShardCapacity, ShardCount, ShardInstanceCount, SubnetIds or VpcSecurityGroupIds the removal deploys, but AWS keeps the value)',
        {
          unlessSiblingChanges: [
            'AdminUserPassword',
            'PreferredBackupWindow',
            'PreferredMaintenanceWindow',
            'ShardCapacity',
            'ShardCount',
            'ShardInstanceCount',
            'SubnetIds',
            'VpcSecurityGroupIds',
          ],
          keptWhenAllowed: true,
        }
      ),
      PreferredBackupWindow: refused16(
        'AWS drops the removal of PreferredBackupWindow, and DocumentDB Elastic rejects an update with nothing else to change',
        'keep PreferredBackupWindow in the template (beside a change to AdminUserPassword, BackupRetentionPeriod, PreferredMaintenanceWindow, ShardCapacity, ShardCount, ShardInstanceCount, SubnetIds or VpcSecurityGroupIds the removal deploys, but AWS keeps the value)',
        {
          unlessSiblingChanges: [
            'AdminUserPassword',
            'BackupRetentionPeriod',
            'PreferredMaintenanceWindow',
            'ShardCapacity',
            'ShardCount',
            'ShardInstanceCount',
            'SubnetIds',
            'VpcSecurityGroupIds',
          ],
          keptWhenAllowed: true,
        }
      ),
      PreferredMaintenanceWindow: refused16(
        'AWS drops the removal of PreferredMaintenanceWindow, and DocumentDB Elastic rejects an update with nothing else to change',
        'keep PreferredMaintenanceWindow in the template (beside a change to AdminUserPassword, BackupRetentionPeriod, PreferredBackupWindow, ShardCapacity, ShardCount, ShardInstanceCount, SubnetIds or VpcSecurityGroupIds the removal deploys, but AWS keeps the value)',
        {
          unlessSiblingChanges: [
            'AdminUserPassword',
            'BackupRetentionPeriod',
            'PreferredBackupWindow',
            'ShardCapacity',
            'ShardCount',
            'ShardInstanceCount',
            'SubnetIds',
            'VpcSecurityGroupIds',
          ],
          keptWhenAllowed: true,
        }
      ),
      ShardInstanceCount: refused16(
        'AWS drops the removal of ShardInstanceCount, and DocumentDB Elastic rejects an update with nothing else to change',
        'keep ShardInstanceCount in the template (beside a change to AdminUserPassword, BackupRetentionPeriod, PreferredBackupWindow, PreferredMaintenanceWindow, ShardCapacity, ShardCount, SubnetIds or VpcSecurityGroupIds the removal deploys, but AWS keeps the value)',
        {
          unlessSiblingChanges: [
            'AdminUserPassword',
            'BackupRetentionPeriod',
            'PreferredBackupWindow',
            'PreferredMaintenanceWindow',
            'ShardCapacity',
            'ShardCount',
            'SubnetIds',
            'VpcSecurityGroupIds',
          ],
          keptWhenAllowed: true,
        }
      ),
      SubnetIds: refused16(
        'AWS drops the removal of SubnetIds, and DocumentDB Elastic rejects an update with nothing else to change',
        'keep SubnetIds in the template (beside a change to AdminUserPassword, BackupRetentionPeriod, PreferredBackupWindow, PreferredMaintenanceWindow, ShardCapacity, ShardCount, ShardInstanceCount or VpcSecurityGroupIds the removal deploys, but AWS keeps the value)',
        {
          unlessSiblingChanges: [
            'AdminUserPassword',
            'BackupRetentionPeriod',
            'PreferredBackupWindow',
            'PreferredMaintenanceWindow',
            'ShardCapacity',
            'ShardCount',
            'ShardInstanceCount',
            'VpcSecurityGroupIds',
          ],
          keptWhenAllowed: true,
        }
      ),
      VpcSecurityGroupIds: refused16(
        'AWS drops the removal of VpcSecurityGroupIds, and DocumentDB Elastic rejects an update with nothing else to change',
        'keep VpcSecurityGroupIds in the template (beside a change to AdminUserPassword, BackupRetentionPeriod, PreferredBackupWindow, PreferredMaintenanceWindow, ShardCapacity, ShardCount, ShardInstanceCount or SubnetIds the removal deploys, but AWS keeps the value)',
        {
          unlessSiblingChanges: [
            'AdminUserPassword',
            'BackupRetentionPeriod',
            'PreferredBackupWindow',
            'PreferredMaintenanceWindow',
            'ShardCapacity',
            'ShardCount',
            'ShardInstanceCount',
            'SubnetIds',
          ],
          keptWhenAllowed: true,
        }
      ),
      Tags: RESET_14,
    },
  ],
  ['AWS::DocDBElastic::ClusterSnapshot', { Tags: RESET_14 }],
  [
    'AWS::DynamoDB::GlobalTable',
    {
      BillingMode: refusedViaCc16(
        'without BillingMode the table is PROVISIONED, which needs its write capacity settings',
        'keep BillingMode, or declare WriteProvisionedThroughputSettings and the replica read capacity settings in the same deploy',
        { onlyWhileUndeclared: ['WriteProvisionedThroughputSettings'] }
      ),
      GlobalTableWitnesses: refusedViaCc15(
        'DynamoDB cannot change the witnesses of an existing global table',
        'keep GlobalTableWitnesses in the template'
      ),
      VectorIndexes: RESET_15,
      AttributeDefinitions: refusedViaCc14(
        'DynamoDB requires the attribute definitions of the declared key schema',
        'keep AttributeDefinitions in the template',
        { onlyWhileDeclared: ['KeySchema', 'GlobalSecondaryIndexes', 'LocalSecondaryIndexes'] }
      ),
      KeySchema: refusedViaCc14('DynamoDB requires a key schema', 'keep KeySchema in the template'),
      ReadOnDemandThroughputSettings: RESET_14,
      SSESpecification: RESET_14,
      TimeToLiveSpecification: RESET_14,
      WarmThroughput: KEPT_14,
      WriteOnDemandThroughputSettings: RESET_14,
    },
  ],
  ['AWS::EC2::CarrierGateway', { Tags: RESET_14 }],
  [
    'AWS::EC2::ClientVpnEndpoint',
    {
      AuthorizationPolicy: RESET_14,
      ClientConnectOptions: KEPT_14,
      ClientLoginBannerOptions: KEPT_14,
      ClientRouteEnforcementOptions: KEPT_14,
      Description: KEPT_14,
      DisconnectOnSessionTimeout: KEPT_14,
      DnsServers: RESET_14,
      SecurityGroupIds: KEPT_14,
      SelfServicePortal: KEPT_14,
      SessionTimeoutHours: KEPT_14,
      SplitTunnel: KEPT_14,
      VpcId: KEPT_14,
      VpnPort: KEPT_14,
    },
  ],
  ['AWS::EMR::InstanceGroupConfig', { AutoScalingPolicy: RESET_14 }],
  [
    'AWS::EMR::Studio',
    {
      Description: KEPT_14,
      IdpAuthUrl: KEPT_14,
      IdpRelayStateParameterName: KEPT_14,
      Tags: RESET_14,
    },
  ],
  ['AWS::EMR::WALWorkspace', { Tags: RESET_14 }],
  ['AWS::EMRContainers::SecurityConfiguration', { Tags: RESET_14 }],
  ['AWS::EMRContainers::VirtualCluster', { Tags: RESET_14 }],
  [
    'AWS::ElastiCache::GlobalReplicationGroup',
    { GlobalReplicationGroupDescription: KEPT_14, Tags: RESET_14 },
  ],
  [
    'AWS::ElastiCache::ServerlessCache',
    {
      CacheUsageLimits: RESET_14,
      DailySnapshotTime: KEPT_14,
      Description: KEPT_14,
      MajorEngineVersion: KEPT_14,
      SecurityGroupIds: KEPT_14,
      SnapshotRetentionLimit: refused14(
        'the ElastiCache handler fails an update that removes SnapshotRetentionLimit (InternalFailure)',
        'keep SnapshotRetentionLimit in the template'
      ),
      Tags: RESET_14,
      UserGroupId: RESET_14,
    },
  ],
  ['AWS::ElastiCache::ServerlessCacheSnapshot', { Tags: RESET_14 }],
  ['AWS::ElastiCache::Snapshot', { Tags: RESET_14 }],
  [
    'AWS::ElasticLoadBalancingProxy::Proxy',
    { Attributes: RESET_15, CustomerKmsKeyArn: RESET_14, Tags: RESET_14 },
  ],
  [
    'AWS::Elasticsearch::Domain',
    {
      AccessPolicies: KEPT_14,
      AdvancedOptions: KEPT_14,
      CognitoOptions: KEPT_14,
      DomainEndpointOptions: KEPT_14,
      EBSOptions: KEPT_14,
      ElasticsearchClusterConfig: KEPT_14,
      LogPublishingOptions: KEPT_14,
      SnapshotOptions: KEPT_14,
      Tags: RESET_14,
    },
  ],
  ['AWS::ElementalInference::Dictionary', { Tags: RESET_14 }],
  ['AWS::ElementalInference::Feed', { AccessRoleArn: RESET_14, Tags: RESET_14 }],
  [
    'AWS::EntityResolution::PolicyStatement',
    {
      Action: refused14(
        'Entity Resolution requires Action, and the CloudFormation rollback of this failure leaves the statement deleted',
        'keep Action in the template'
      ),
      Condition: RESET_14,
      Effect: refused14(
        'Entity Resolution requires Effect, and the CloudFormation rollback of this failure leaves the statement deleted',
        'keep Effect in the template'
      ),
      Principal: refused14(
        'Entity Resolution requires Principal, and the CloudFormation rollback of this failure leaves the statement deleted',
        'keep Principal in the template'
      ),
    },
  ],
  [
    'AWS::EventSchemas::RegistryPolicy',
    {
      Policy: refused14('CloudFormation requires Policy on update', 'keep Policy in the template'),
      RegistryName: refused14(
        'CloudFormation requires RegistryName on update',
        'keep RegistryName in the template'
      ),
    },
  ],
  ['AWS::EventsV2::EventSource', { Description: RESET_14, Tags: RESET_14 }],
  [
    'AWS::EventsV2::Subscriber',
    {
      BatchConfiguration: RESET_14,
      Description: RESET_14,
      FilterConfiguration: RESET_14,
      LogConfiguration: RESET_14,
      OnFailureConfiguration: KEPT_14,
      RetryPolicy: RESET_14,
      State: KEPT_14,
      Tags: RESET_14,
      Transformer: RESET_14,
    },
  ],
  [
    'AWS::FIS::ExperimentTemplate',
    {
      Actions: KEPT_14,
      ExperimentReportConfiguration: RESET_14,
      LogConfiguration: RESET_14,
      Tags: RESET_14,
    },
  ],
  ['AWS::FIS::TargetAccountConfiguration', { Description: RESET_14 }],
  ['AWS::FSx::ClusterPeer', { PeerClusterName: KEPT_14, Tags: RESET_14 }],
  [
    'AWS::FSx::SnapmirrorRelationship',
    { Tags: RESET_15, PolicyId: KEPT_14, ThrottleInKbps: RESET_14, TransferSchedule: KEPT_14 },
  ],
  [
    'AWS::GlobalAccelerator::CrossAccountAttachment',
    {
      Name: refused14('CloudFormation requires Name on update', 'keep Name in the template'),
      Tags: RESET_8876,
    },
  ],
  [
    'AWS::Grafana::Workspace',
    {
      RoleArn: refused16(
        'Grafana requires RoleArn while AccountAccessType is CURRENT_ACCOUNT',
        'keep RoleArn in the template',
        { onlyWhileSiblingValue: { property: 'AccountAccessType', values: ['CURRENT_ACCOUNT'] } }
      ),
      DataSources: KEPT_14,
      Description: KEPT_14,
      GrafanaVersion: KEPT_14,
      Name: KEPT_14,
      NetworkAccessControl: RESET_14,
      NotificationDestinations: KEPT_14,
      OrganizationRoleName: KEPT_14,
      PluginAdminEnabled: KEPT_14,
      SamlConfiguration: KEPT_14,
      StackSetName: KEPT_14,
      Tags: RESET_14,
      VpcConfiguration: RESET_14,
    },
  ],
  ['AWS::GreengrassV2::Deployment', { Tags: RESET_14 }],
  ['AWS::HealthAgent::Domain', { Tags: RESET_14 }],
];
