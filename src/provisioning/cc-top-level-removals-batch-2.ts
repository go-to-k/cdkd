/**
 * The second batch of go-to-k/cdkd#8040's Cloud Control top-level removal
 * measurements, merged into `CC_TOP_LEVEL_REMOVALS`
 * (`./cc-top-level-removals.ts`, which documents the verdicts). A module of
 * its own so neither file nears the 1000-line source cap.
 *
 * Each row is a one-property removal from a non-default value: the same
 * `cdk synth` template through cdkd (Cloud Control) and through
 * CloudFormation, read back from the service API (us-east-1, 2026-12-11 UTC).
 * The rows left unmeasured stay in
 * `scripts/cc-top-level-removal-unmeasured-baseline.txt`; why each was left
 * is in the #8040 comments.
 *
 * cfn-verdict: cc-top-level-removal-refusals-batch-2 (dated in scripts/cfn-verdicts.ts, #8006)
 */
import type { CcRemovalMeasurement } from './cc-top-level-removals.js';

/** The live A/Bs of go-to-k/cdkd#8040's second batch. */
const BATCH_2 = { measuredOn: '2026-12-11', evidence: '#8040' } as const;
const RESET: CcRemovalMeasurement = { ...BATCH_2, verdict: 'reset' };
const KEPT: CcRemovalMeasurement = { ...BATCH_2, verdict: 'kept-cfn-parity' };

/**
 * A required property of the registry schema, removed: CloudFormation rejects
 * the template in early validation ("Required property [X] not found"), and
 * Cloud Control rejects the update ("Model validation failed (#: required key
 * [X] not found)"), measured per row.
 */
function requiredProperty(property: string): CcRemovalMeasurement {
  return {
    ...BATCH_2,
    verdict: 'refuse-cfn-fails',
    cause:
      `${property} is a required property, so CloudFormation and Cloud Control both reject ` +
      `the update`,
    nextStep: `keep ${property} in the template`,
  };
}

/** A measured refusal that is not a schema-required property. */
function refused(
  cause: string,
  nextStep: string,
  condition: Pick<CcRemovalMeasurement, 'onlyWhileDeclared' | 'onlyWhileUndeclared'> = {}
): CcRemovalMeasurement {
  return { ...BATCH_2, verdict: 'refuse-cfn-fails', cause, nextStep, ...condition };
}

/** The measured rows, by resource type then top-level property. */
export const CC_TOP_LEVEL_REMOVALS_BATCH_2: ReadonlyArray<
  readonly [string, Readonly<Record<string, CcRemovalMeasurement>>]
> = [
  ['AWS::ApiGateway::VpcLink', { Description: KEPT, Name: requiredProperty('Name'), Tags: RESET }],
  ['AWS::ApiGatewayV2::VpcLink', { Name: requiredProperty('Name') }],
  [
    'AWS::AppConfig::Application',
    { Description: KEPT, Name: requiredProperty('Name'), Tags: RESET },
  ],
  [
    'AWS::AppConfig::ConfigurationProfile',
    {
      Description: KEPT,
      KmsKeyIdentifier: KEPT,
      Name: requiredProperty('Name'),
      RetrievalRoleArn: KEPT,
      Tags: RESET,
      Validators: RESET,
    },
  ],
  [
    'AWS::AppConfig::DeploymentStrategy',
    {
      DeploymentDurationInMinutes: requiredProperty('DeploymentDurationInMinutes'),
      Description: KEPT,
      FinalBakeTimeInMinutes: KEPT,
      GrowthFactor: requiredProperty('GrowthFactor'),
      GrowthType: KEPT,
      Tags: RESET,
    },
  ],
  [
    'AWS::AppConfig::Extension',
    { Actions: requiredProperty('Actions'), Description: KEPT, Tags: RESET },
  ],
  ['AWS::AppConfig::ExtensionAssociation', { Tags: RESET }],
  [
    'AWS::AppSync::Api',
    {
      EventConfig: refused(
        'the AppSync API requires an event configuration on every Event API update ("Member must not be null"); Cloud Control and CloudFormation both fail this update',
        'keep EventConfig in the template'
      ),
      Name: requiredProperty('Name'),
      OwnerContact: RESET,
      Tags: RESET,
    },
  ],
  [
    'AWS::AppSync::ChannelNamespace',
    {
      CodeHandlers: RESET,
      HandlerConfigs: RESET,
      PublishAuthModes: RESET,
      SubscribeAuthModes: RESET,
      Tags: RESET,
    },
  ],
  [
    'AWS::AppSync::FunctionConfiguration',
    {
      DataSourceName: requiredProperty('DataSourceName'),
      Description: RESET,
      MaxBatchSize: RESET,
      Name: requiredProperty('Name'),
      SyncConfig: RESET,
    },
  ],
  [
    'AWS::AppSync::SourceApiAssociation',
    {
      Description: RESET,
      SourceApiAssociationConfig: refused(
        'the AppSync handler fails on an association update without SourceApiAssociationConfig; Cloud Control and CloudFormation both fail this update, also with Description removed',
        'keep SourceApiAssociationConfig in the template'
      ),
    },
  ],
  ['AWS::Backup::BackupPlan', { BackupPlan: requiredProperty('BackupPlan') }],
  ['AWS::Backup::BackupVault', { Notifications: RESET }],
  [
    'AWS::Batch::ComputeEnvironment',
    {
      ComputeResources: refused(
        'the Batch API needs at least one of State, ComputeResources, ServiceRole, UnmanagedvCpus or EcsSettings in an update ("One of [state | compute-resources | service-role | unmanaged-vcpus | ecs-settings] is required."); Cloud Control and CloudFormation both fail this update',
        'keep ComputeResources in the template',
        { onlyWhileUndeclared: ['State', 'ServiceRole', 'UnmanagedvCpus', 'EcsSettings'] }
      ),
      EcsSettings: RESET,
      ServiceRole: KEPT,
      State: KEPT,
      UnmanagedvCpus: KEPT,
    },
  ],
  ['AWS::Batch::ConsumableResource', { TotalQuantity: requiredProperty('TotalQuantity') }],
  [
    'AWS::Batch::JobDefinition',
    {
      ConsumableResourceProperties: RESET,
      ContainerProperties: refused(
        'a container job definition needs a container image ("ECS Container Image must be provided."); Cloud Control and CloudFormation both fail this update',
        'declare EcsProperties, EksProperties or NodeProperties in its place, or keep ContainerProperties',
        { onlyWhileUndeclared: ['EcsProperties', 'EksProperties', 'NodeProperties'] }
      ),
      EcsProperties: refused(
        'a container job definition needs a container image ("ECS Container Image must be provided."); Cloud Control and CloudFormation both fail this update',
        'declare ContainerProperties, EksProperties or NodeProperties in its place, or keep EcsProperties',
        { onlyWhileUndeclared: ['ContainerProperties', 'EksProperties', 'NodeProperties'] }
      ),
      EksProperties: refused(
        'a container job definition needs a container image ("ECS Container Image must be provided."); Cloud Control and CloudFormation both fail this update',
        'declare ContainerProperties, EcsProperties or NodeProperties in its place, or keep EksProperties',
        { onlyWhileUndeclared: ['ContainerProperties', 'EcsProperties', 'NodeProperties'] }
      ),
      PropagateTags: RESET,
      RetryStrategy: RESET,
      SchedulingPriority: RESET,
      Timeout: RESET,
      Type: requiredProperty('Type'),
    },
  ],
  [
    'AWS::Batch::JobQueue',
    {
      ComputeEnvironmentOrder: refused(
        'a job queue needs ComputeEnvironmentOrder or ServiceEnvironmentOrder; without either, Cloud Control and CloudFormation both refuse the update ("Required property [ComputeEnvironmentOrder] not found")',
        'keep ComputeEnvironmentOrder in the template',
        { onlyWhileUndeclared: ['ServiceEnvironmentOrder'] }
      ),
      JobStateTimeLimitActions: RESET,
      Priority: requiredProperty('Priority'),
      SchedulingPolicyArn: KEPT,
      State: KEPT,
    },
  ],
  ['AWS::Batch::SchedulingPolicy', { FairsharePolicy: KEPT, QuotaSharePolicy: KEPT }],
  [
    'AWS::Cassandra::Table',
    {
      AutoScalingSpecifications: KEPT,
      CdcSpecification: RESET,
      DefaultTimeToLive: RESET,
      EncryptionSpecification: RESET,
      PointInTimeRecoveryEnabled: RESET,
      RegularColumns: refused(
        'Amazon Keyspaces cannot drop columns ("Drop column is not supported in Amazon Keyspaces yet"); Cloud Control and CloudFormation both fail this update',
        'keep RegularColumns in the template'
      ),
      Tags: RESET,
      WarmThroughput: KEPT,
    },
  ],
  [
    'AWS::CloudWatch::AlarmMuteRule',
    {
      Description: RESET,
      ExpireDate: RESET,
      MuteTargets: refused(
        'the CloudWatch handler fails on a mute rule update without MuteTargets; Cloud Control and CloudFormation both fail this update',
        'keep MuteTargets in the template'
      ),
      Rule: requiredProperty('Rule'),
      StartDate: RESET,
      Tags: RESET,
    },
  ],
  ['AWS::CodeArtifact::Domain', { Tags: RESET }],
  [
    'AWS::CodeArtifact::Repository',
    { Description: KEPT, ExternalConnections: RESET, Tags: RESET, Upstreams: RESET },
  ],
  ['AWS::CodeBuild::ReportGroup', { ExportConfig: requiredProperty('ExportConfig'), Tags: RESET }],
  ['AWS::CodeDeploy::Application', { Tags: RESET }],
  [
    'AWS::CodeDeploy::DeploymentGroup',
    {
      AlarmConfiguration: KEPT,
      AutoRollbackConfiguration: KEPT,
      AutoScalingGroups: refused(
        'CodeDeploy refuses Ec2DeploymentOptions that suspend Auto Scaling processes on a deployment group with no Auto Scaling group; Cloud Control and CloudFormation both fail this update',
        'remove Ec2DeploymentOptions together with AutoScalingGroups, or keep a group',
        { onlyWhileDeclared: ['Ec2DeploymentOptions'] }
      ),
      BlueGreenDeploymentConfiguration: KEPT,
      DeploymentConfigName: KEPT,
      DeploymentStyle: KEPT,
      ECSServices: refused(
        'CodeDeploy refuses LoadBalancerInfo on a deployment group with no ECS service ("Property LoadBalancerInfo cannot be specified."); Cloud Control and CloudFormation both fail this update',
        'remove LoadBalancerInfo together with ECSServices, or keep the services',
        { onlyWhileDeclared: ['LoadBalancerInfo'] }
      ),
      Ec2DeploymentOptions: RESET,
      Ec2TagFilters: RESET,
      Ec2TagSet: RESET,
      LoadBalancerInfo: KEPT,
      OnPremisesInstanceTagFilters: RESET,
      OnPremisesTagSet: RESET,
      OutdatedInstancesStrategy: KEPT,
      ServiceRoleArn: requiredProperty('ServiceRoleArn'),
      Tags: RESET,
      TerminationHookEnabled: KEPT,
      TriggerConfigurations: RESET,
    },
  ],
  [
    'AWS::CodeGuruProfiler::ProfilingGroup',
    { AgentPermissions: RESET, AnomalyDetectionNotificationConfiguration: KEPT, Tags: RESET },
  ],
  ['AWS::CodePipeline::CustomActionType', { Tags: RESET }],
  [
    'AWS::CodePipeline::Pipeline',
    {
      ArtifactStore: refused(
        'a pipeline needs ArtifactStore or ArtifactStores; CloudFormation (whose handler fails on the missing ArtifactStores) and Cloud Control both fail this update',
        'declare ArtifactStores in its place, or keep ArtifactStore',
        { onlyWhileUndeclared: ['ArtifactStores'] }
      ),
      ArtifactStores: refused(
        'a pipeline needs ArtifactStore or ArtifactStores; Cloud Control and CloudFormation both fail this update (the handler fails on the missing ArtifactStores)',
        'declare ArtifactStore in its place, or keep ArtifactStores',
        { onlyWhileUndeclared: ['ArtifactStore'] }
      ),
      DisableInboundStageTransitions: RESET,
      RoleArn: requiredProperty('RoleArn'),
      Stages: requiredProperty('Stages'),
      Tags: RESET,
      Triggers: KEPT,
    },
  ],
  [
    'AWS::CodeStarNotifications::NotificationRule',
    {
      CreatedBy: KEPT,
      DetailType: requiredProperty('DetailType'),
      EventTypeIds: requiredProperty('EventTypeIds'),
      Name: requiredProperty('Name'),
      Status: KEPT,
      Targets: requiredProperty('Targets'),
    },
  ],
  ['AWS::Cognito::UserPoolIdentityProvider', { AcrMapping: RESET, IdpIdentifiers: KEPT }],
  [
    'AWS::DSQL::Cluster',
    {
      DeletionProtectionEnabled: KEPT,
      KmsEncryptionKey: KEPT,
      MetricGroups: RESET,
      PolicyDocument: RESET,
      Tags: RESET,
    },
  ],
  [
    'AWS::DataBrew::Job',
    {
      DataCatalogOutputs: RESET,
      DatabaseOutputs: RESET,
      DatasetName: KEPT,
      EncryptionMode: RESET,
      JobSample: RESET,
      LogSubscription: KEPT,
      MaxCapacity: RESET,
      MaxRetries: RESET,
      Outputs: RESET,
      ProfileConfiguration: KEPT,
      ProjectName: KEPT,
      Recipe: KEPT,
      RoleArn: requiredProperty('RoleArn'),
      Tags: RESET,
      Timeout: RESET,
      ValidationConfigurations: RESET,
    },
  ],
  [
    'AWS::DataBrew::Project',
    {
      DatasetName: requiredProperty('DatasetName'),
      RecipeName: requiredProperty('RecipeName'),
      RoleArn: requiredProperty('RoleArn'),
      Sample: RESET,
      Tags: RESET,
    },
  ],
  [
    'AWS::DataBrew::Schedule',
    { CronExpression: requiredProperty('CronExpression'), JobNames: RESET, Tags: RESET },
  ],
  ['AWS::DocDB::DBClusterParameterGroup', { Tags: RESET }],
  [
    'AWS::EC2::VPCEndpointService',
    {
      AcceptanceRequired: KEPT,
      GatewayLoadBalancerArns: RESET,
      NetworkLoadBalancerArns: RESET,
      PrivateDnsName: RESET,
      SupportedIpAddressTypes: KEPT,
      SupportedRegions: KEPT,
      Tags: RESET,
    },
  ],
  [
    'AWS::EC2::VPCEndpointServicePermissions',
    { AllowedPrincipals: RESET, TransitGatewayAttachmentAllowedPrincipals: RESET },
  ],
  [
    'AWS::EC2::VPNConnection',
    {
      CustomerGatewayId: requiredProperty('CustomerGatewayId'),
      Tags: RESET,
      TransitGatewayId: KEPT,
      VpnGatewayId: KEPT,
      VpnTunnelOptionsSpecifications: KEPT,
    },
  ],
  [
    'AWS::EC2::Volume',
    {
      AutoEnableIO: KEPT,
      AvailabilityZone: refused(
        'EBS cannot move a volume: without AvailabilityZoneId, CloudFormation early validation refuses the update ("Required property [AvailabilityZone] not found"), and with it declared the switch fails in CloudFormation ("Volume properties other than AutoEnableIO, type, size, and IOPS cannot be updated")',
        'keep AvailabilityZone in the template, or replace the volume'
      ),
      AvailabilityZoneId: refused(
        'EBS cannot move a volume: without AvailabilityZone, CloudFormation early validation refuses the update ("Required property [AvailabilityZoneId] not found"), and with it declared the switch fails in CloudFormation ("Volume properties other than AutoEnableIO, type, size, and IOPS cannot be updated")',
        'keep AvailabilityZoneId in the template, or replace the volume'
      ),
      Encrypted: refused(
        'EBS cannot change this on an existing volume ("Volume properties other than AutoEnableIO, type, size, and IOPS cannot be updated"); Cloud Control and CloudFormation both fail this update',
        'keep Encrypted in the template, or replace the volume'
      ),
      Iops: KEPT,
      KmsKeyId: refused(
        'EBS cannot change this on an existing volume ("Volume properties other than AutoEnableIO, type, size, and IOPS cannot be updated"); Cloud Control and CloudFormation both fail this update',
        'keep KmsKeyId in the template, or replace the volume'
      ),
      MultiAttachEnabled: refused(
        'EBS cannot change this on an existing volume ("Volume properties other than AutoEnableIO, type, size, and IOPS cannot be updated"); Cloud Control and CloudFormation both fail this update',
        'keep MultiAttachEnabled in the template, or replace the volume'
      ),
      Size: refused(
        'a volume needs Size unless it is created from a snapshot or another volume; without SnapshotId or SourceVolumeId, Cloud Control and CloudFormation both refuse the update ("Required property [Size] not found")',
        'keep Size in the template',
        { onlyWhileUndeclared: ['SnapshotId', 'SourceVolumeId'] }
      ),
      SnapshotId: refused(
        'EBS cannot change this on an existing volume ("Volume properties other than AutoEnableIO, type, size, and IOPS cannot be updated"); Cloud Control and CloudFormation both fail this update',
        'keep SnapshotId in the template, or replace the volume'
      ),
      SourceVolumeId: refused(
        'AWS refuses AvailabilityZone beside SourceVolumeId on a copied volume, so removing SourceVolumeId leaves no placement: CloudFormation early validation stops the update ("Required property [AvailabilityZone] not found"), while through Cloud Control it would report success and AWS keeps the volume unchanged',
        'keep SourceVolumeId in the template'
      ),
      Tags: RESET,
      Throughput: KEPT,
      TrimOnAttach: KEPT,
      VolumeInitializationRate: KEPT,
      VolumeType: KEPT,
    },
  ],
  [
    'AWS::ECS::CapacityProvider',
    {
      AutoScalingGroupProvider: refused(
        'a capacity provider needs AutoScalingGroupProvider or ManagedInstancesProvider; without either, CloudFormation replaces it and the create fails ("The Auto Scaling group provider details are required"), and so does Cloud Control',
        'keep AutoScalingGroupProvider in the template',
        { onlyWhileUndeclared: ['ManagedInstancesProvider'] }
      ),
      ManagedInstancesProvider: refused(
        'a capacity provider needs AutoScalingGroupProvider or ManagedInstancesProvider ("One of autoScalingGroupProvider or managedInstancesProvider must be specified."); Cloud Control and CloudFormation both fail this update',
        'keep ManagedInstancesProvider in the template',
        { onlyWhileUndeclared: ['AutoScalingGroupProvider'] }
      ),
      Tags: RESET,
    },
  ],
  [
    'AWS::ECS::ClusterCapacityProviderAssociations',
    {
      CapacityProviders: RESET,
      DefaultCapacityProviderStrategy: requiredProperty('DefaultCapacityProviderStrategy'),
    },
  ],
  [
    'AWS::ElastiCache::User',
    {
      AccessString: KEPT,
      AuthenticationMode: KEPT,
      Engine: requiredProperty('Engine'),
      NoPasswordRequired: KEPT,
      Passwords: KEPT,
      Tags: RESET,
    },
  ],
  [
    'AWS::ElasticLoadBalancing::LoadBalancer',
    {
      AccessLoggingPolicy: KEPT,
      AppCookieStickinessPolicy: RESET,
      AvailabilityZones: refused(
        'a Classic Load Balancer needs AvailabilityZones or Subnets: without either, Cloud Control and CloudFormation both fail this update ("Either AvailabilityZones or SubnetIds must be specified")',
        'declare Subnets in its place, or keep AvailabilityZones',
        { onlyWhileUndeclared: ['Subnets'] }
      ),
      ConnectionDrainingPolicy: RESET,
      ConnectionSettings: RESET,
      CrossZone: RESET,
      Instances: RESET,
      LBCookieStickinessPolicy: RESET,
      Listeners: requiredProperty('Listeners'),
      SecurityGroups: RESET,
      Subnets: refused(
        'a Classic Load Balancer needs AvailabilityZones or Subnets: without either, Cloud Control and CloudFormation both fail this update ("Either AvailabilityZones or SubnetIds must be specified")',
        'declare AvailabilityZones in its place, or keep Subnets',
        { onlyWhileUndeclared: ['AvailabilityZones'] }
      ),
      Tags: RESET,
    },
  ],
  [
    'AWS::ElasticLoadBalancingV2::ListenerRule',
    {
      Actions: requiredProperty('Actions'),
      Conditions: requiredProperty('Conditions'),
      Priority: requiredProperty('Priority'),
      Tags: RESET,
      Transforms: RESET,
    },
  ],
  [
    'AWS::ElasticLoadBalancingV2::TrustStore',
    {
      CaCertificatesBundleS3Bucket: refused(
        'the Elastic Load Balancing API requires the CA bundle bucket on every trust store update ("Member must not be null"); Cloud Control and CloudFormation both fail this update',
        'keep CaCertificatesBundleS3Bucket in the template'
      ),
      CaCertificatesBundleS3Key: refused(
        'the Elastic Load Balancing API requires the CA bundle key on every trust store update ("Member must not be null"); Cloud Control and CloudFormation both fail this update',
        'keep CaCertificatesBundleS3Key in the template'
      ),
      Tags: RESET,
    },
  ],
  [
    'AWS::GlobalAccelerator::Accelerator',
    {
      Enabled: KEPT,
      FlowLogsEnabled: RESET,
      IpAddressType: KEPT,
      Name: requiredProperty('Name'),
      Tags: RESET,
    },
  ],
  [
    'AWS::GlobalAccelerator::EndpointGroup',
    {
      EndpointConfigurations: KEPT,
      HealthCheckIntervalSeconds: RESET,
      HealthCheckPath: KEPT,
      HealthCheckPort: KEPT,
      HealthCheckProtocol: KEPT,
      PortOverrides: RESET,
      ThresholdCount: KEPT,
      TrafficDialPercentage: RESET,
    },
  ],
  [
    'AWS::GlobalAccelerator::Listener',
    {
      ClientAffinity: KEPT,
      PortRanges: requiredProperty('PortRanges'),
      Protocol: requiredProperty('Protocol'),
    },
  ],
  ['AWS::Glue::DataQualityRuleset', { Description: KEPT, Ruleset: KEPT, TargetTable: KEPT }],
  ['AWS::IVS::PublicKey', { Tags: RESET }],
  ['AWS::IVS::Stage', { AutoParticipantRecordingConfiguration: KEPT, Name: KEPT, Tags: RESET }],
  [
    'AWS::IoT::Authorizer',
    {
      AuthorizerFunctionArn: requiredProperty('AuthorizerFunctionArn'),
      EnableCachingForHttp: KEPT,
      Status: KEPT,
      Tags: RESET,
      TokenKeyName: KEPT,
    },
  ],
  ['AWS::IoT::Certificate', { Status: requiredProperty('Status') }],
  [
    'AWS::IoT::Job',
    {
      AbortConfig: KEPT,
      Description: KEPT,
      JobExecutionsRolloutConfig: KEPT,
      PresignedUrlConfig: KEPT,
      Tags: RESET,
      TimeoutConfig: KEPT,
    },
  ],
  ['AWS::IoT::Policy', { Tags: RESET }],
  [
    'AWS::IoT::Stream',
    {
      Description: KEPT,
      Files: requiredProperty('Files'),
      RoleArn: requiredProperty('RoleArn'),
      Tags: RESET,
    },
  ],
  [
    'AWS::KinesisAnalyticsV2::Application',
    {
      ApplicationConfiguration: KEPT,
      ApplicationDescription: KEPT,
      ApplicationMaintenanceConfiguration: KEPT,
      RuntimeEnvironment: requiredProperty('RuntimeEnvironment'),
      ServiceExecutionRole: requiredProperty('ServiceExecutionRole'),
      Tags: RESET,
    },
  ],
  [
    'AWS::KinesisVideo::Stream',
    {
      DataRetentionInHours: refused(
        'the Kinesis Video Streams handler fails on a stream update without DataRetentionInHours; Cloud Control and CloudFormation both fail this update',
        'keep DataRetentionInHours in the template'
      ),
      DeviceName: KEPT,
      KmsKeyId: KEPT,
      MediaType: KEPT,
      StreamStorageConfiguration: KEPT,
      Tags: RESET,
    },
  ],
  [
    'AWS::MediaConvert::Queue',
    { ConcurrentJobs: KEPT, Description: RESET, MaximumConcurrentFeeds: KEPT, Status: RESET },
  ],
  ['AWS::MemoryDB::User', { AccessString: KEPT }],
  ['AWS::Neptune::DBClusterParameterGroup', { Tags: RESET }],
  ['AWS::Neptune::DBParameterGroup', { Tags: RESET }],
  ['AWS::RDS::DBClusterParameterGroup', { Tags: RESET }],
  ['AWS::RDS::DBParameterGroup', { Tags: RESET }],
  ['AWS::RDS::OptionGroup', { OptionConfigurations: RESET, Tags: RESET }],
  [
    'AWS::Rbin::Rule',
    {
      Description: RESET,
      ExcludeResourceTags: RESET,
      ResourceTags: RESET,
      RetentionPeriod: requiredProperty('RetentionPeriod'),
      Tags: RESET,
    },
  ],
  [
    'AWS::ResourceGroups::Group',
    {
      Configuration: refused(
        'the Resource Groups API refuses removing a group\'s configuration ("The updated properties can\'t be updated for the target group"); Cloud Control and CloudFormation both fail this update',
        'keep Configuration, or replace the group by changing its Name'
      ),
      Description: RESET,
      ResourceQuery: refused(
        "the Resource Groups API fails removing a group's resource query (an internal server error under CloudFormation, a refusal under Cloud Control)",
        'keep ResourceQuery, or replace the group by changing its Name'
      ),
      Tags: RESET,
    },
  ],
  [
    'AWS::SES::ConfigurationSet',
    {
      ArchivingOptions: RESET,
      DeliveryOptions: RESET,
      ReputationOptions: RESET,
      SendingOptions: RESET,
      SuppressionOptions: RESET,
      Tags: RESET,
      VdmOptions: RESET,
    },
  ],
  [
    'AWS::SES::ConfigurationSetEventDestination',
    { EventDestination: requiredProperty('EventDestination') },
  ],
  [
    'AWS::SES::EmailIdentity',
    {
      ConfigurationSetAttributes: RESET,
      DkimAttributes: RESET,
      FeedbackAttributes: RESET,
      MailFromAttributes: RESET,
      Tags: RESET,
    },
  ],
  ['AWS::SES::ReceiptRule', { Rule: requiredProperty('Rule') }],
  ['AWS::SecretsManager::RotationSchedule', { RotationLambdaARN: KEPT, RotationRules: KEPT }],
  [
    'AWS::SecretsManager::SecretTargetAttachment',
    { TargetId: requiredProperty('TargetId'), TargetType: requiredProperty('TargetType') },
  ],
  [
    'AWS::ServiceCatalog::CloudFormationProduct',
    {
      Description: KEPT,
      Distributor: KEPT,
      Name: requiredProperty('Name'),
      Owner: requiredProperty('Owner'),
      ProvisioningArtifactParameters: refused(
        'Service Catalog needs the provisioning artifacts on every product update; CloudFormation and its handler both fail it ("The property {/ProvisioningArtifactParameters} is required"), and through Cloud Control the update would report success while AWS keeps the old artifacts',
        'keep ProvisioningArtifactParameters in the template'
      ),
      SupportDescription: KEPT,
      SupportEmail: KEPT,
      SupportUrl: KEPT,
      Tags: RESET,
    },
  ],
  [
    'AWS::ServiceCatalog::LaunchNotificationConstraint',
    { Description: KEPT, NotificationArns: requiredProperty('NotificationArns') },
  ],
  [
    'AWS::ServiceCatalog::LaunchRoleConstraint',
    {
      Description: KEPT,
      LocalRoleName: refused(
        'a launch role constraint needs RoleArn or LocalRoleName: without either, Cloud Control and CloudFormation both refuse the update ("Required property [RoleArn] not found")',
        'declare RoleArn in its place, or keep LocalRoleName',
        { onlyWhileUndeclared: ['RoleArn'] }
      ),
      RoleArn: refused(
        'a launch role constraint needs RoleArn or LocalRoleName: without either, Cloud Control and CloudFormation both refuse the update ("Required property [LocalRoleName] not found")',
        'declare LocalRoleName in its place, or keep RoleArn',
        { onlyWhileUndeclared: ['LocalRoleName'] }
      ),
    },
  ],
  [
    'AWS::ServiceCatalog::LaunchTemplateConstraint',
    { Description: KEPT, Rules: requiredProperty('Rules') },
  ],
  [
    'AWS::ServiceCatalog::Portfolio',
    {
      Description: KEPT,
      DisplayName: requiredProperty('DisplayName'),
      ProviderName: requiredProperty('ProviderName'),
      Tags: RESET,
    },
  ],
  ['AWS::ServiceCatalog::PortfolioShare', { ShareTagOptions: RESET }],
  [
    'AWS::ServiceCatalog::ResourceUpdateConstraint',
    {
      Description: KEPT,
      TagUpdateOnProvisionedProduct: requiredProperty('TagUpdateOnProvisionedProduct'),
    },
  ],
  [
    'AWS::ServiceCatalog::StackSetConstraint',
    {
      AccountList: requiredProperty('AccountList'),
      AdminRole: requiredProperty('AdminRole'),
      Description: requiredProperty('Description'),
      ExecutionRole: requiredProperty('ExecutionRole'),
      RegionList: requiredProperty('RegionList'),
      StackInstanceControl: requiredProperty('StackInstanceControl'),
    },
  ],
  [
    'AWS::ServiceCatalog::TagOption',
    {
      Active: refused(
        'the Service Catalog API refuses a tag option update without Active ("Active and new value cannot both be null"); Cloud Control and CloudFormation both fail this update',
        'keep Active in the template'
      ),
    },
  ],
  ['AWS::Signer::SigningProfile', { Tags: RESET }],
  [
    'AWS::Synthetics::Canary',
    {
      ArtifactConfig: RESET,
      ArtifactS3Location: requiredProperty('ArtifactS3Location'),
      BrowserConfigs: KEPT,
      Code: requiredProperty('Code'),
      ExecutionRoleArn: requiredProperty('ExecutionRoleArn'),
      FailureRetentionPeriod: KEPT,
      KmsKeyArn: KEPT,
      ProvisionedResourceCleanup: KEPT,
      RunConfig: KEPT,
      RuntimeVersion: requiredProperty('RuntimeVersion'),
      Schedule: requiredProperty('Schedule'),
      // StartCanaryAfterCreation is write-only: decided in cc-write-only-removals.ts (#8081).
      SuccessRetentionPeriod: KEPT,
      Tags: RESET,
      VPCConfig: RESET,
    },
  ],
  [
    'AWS::Transfer::Certificate',
    {
      ActiveDate: KEPT,
      Description: KEPT,
      InactiveDate: KEPT,
      Tags: RESET,
      Usage: requiredProperty('Usage'),
    },
  ],
  ['AWS::Transfer::Workflow', { Tags: RESET }],
  ['AWS::VpcLattice::Listener', { DefaultAction: requiredProperty('DefaultAction'), Tags: RESET }],
  [
    'AWS::VpcLattice::Rule',
    {
      Action: requiredProperty('Action'),
      Match: requiredProperty('Match'),
      Priority: requiredProperty('Priority'),
      Tags: RESET,
    },
  ],
  ['AWS::VpcLattice::Service', { AuthType: KEPT, IdleTimeoutSeconds: KEPT, Tags: RESET }],
  ['AWS::VpcLattice::TargetGroup', { Tags: RESET, Targets: RESET }],
  [
    'AWS::XRay::Group',
    {
      FilterExpression: refused(
        'the X-Ray API refuses a group update without a filter expression; Cloud Control and CloudFormation both fail this update, also with InsightsConfiguration removed',
        'keep FilterExpression in the template'
      ),
      GroupName: requiredProperty('GroupName'),
      InsightsConfiguration: KEPT,
      Tags: RESET,
    },
  ],
  ['AWS::XRay::ResourcePolicy', { PolicyDocument: requiredProperty('PolicyDocument') }],
];
