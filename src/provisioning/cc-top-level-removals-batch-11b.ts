/** cfn-verdict: cc-top-level-removal-refusals-batch-11b (dated in scripts/cfn-verdicts.ts) */
import { refused16 } from './cc-top-level-removals-batch-16.js';
import { KEPT_15, RESET_15, refusedViaCc15 } from './cc-top-level-removals-batch-15.js';
import { KEPT_14, RESET_14, refused14, refusedViaCc14 } from './cc-top-level-removals-batch-14.js';
import { KEPT_13 } from './cc-top-level-removals-batch-13.js';
import type { CcRemovalMeasurement } from './cc-top-level-removals.js';
import {
  KEPT_11,
  MASTER_USER_SECRET_11,
  RESET_11,
  omitted11,
  recordSetRouting11,
  refused11,
  refusedViaCc11,
} from './cc-top-level-removals-batch-11.js';

export const CC_TOP_LEVEL_REMOVALS_BATCH_11B: ReadonlyArray<
  readonly [string, Readonly<Record<string, CcRemovalMeasurement>>]
> = [
  [
    'AWS::ElastiCache::CacheCluster',
    {
      IpDiscovery: KEPT_14,
      LogDeliveryConfigurations: RESET_14,
      NotificationTopicArn: KEPT_13,
      AutoMinorVersionUpgrade: KEPT_11,
      CacheParameterGroupName: KEPT_11,
      EngineVersion: KEPT_11,
      PreferredMaintenanceWindow: KEPT_11,
      SnapshotRetentionLimit: KEPT_11,
      SnapshotWindow: KEPT_11,
      Tags: RESET_11,
      TransitEncryptionEnabled: KEPT_11,
      VpcSecurityGroupIds: KEPT_11,
    },
  ],
  [
    'AWS::ElastiCache::ReplicationGroup',
    {
      ClusterMode: KEPT_15,
      Durability: KEPT_14,
      IpDiscovery: KEPT_14,
      LogDeliveryConfigurations: KEPT_14,
      ReplicasPerNodeGroup: KEPT_13,
      AutoMinorVersionUpgrade: KEPT_11,
      AutomaticFailoverEnabled: KEPT_11,
      CacheNodeType: KEPT_11,
      Engine: KEPT_11,
      MultiAZEnabled: RESET_11,
      SnapshotRetentionLimit: KEPT_11,
      SnapshotWindow: KEPT_11,
      SnapshottingClusterId: KEPT_11,
      Tags: RESET_11,
      TransitEncryptionEnabled: KEPT_11,
      TransitEncryptionMode: KEPT_11,
      UserGroupIds: RESET_11,
    },
  ],
  [
    'AWS::Glue::Catalog',
    {
      TargetRedshiftCatalog: refused16(
        'Glue refuses every TargetRedshiftCatalog update',
        'keep TargetRedshiftCatalog in the template'
      ),
      AllowFullTableExternalDataAccess: RESET_11,
      CreateDatabaseDefaultPermissions: refused11(
        'Glue requires CreateDatabaseDefaultPermissions to stay an empty list or IAM_ALLOWED_PRINCIPALS',
        'keep CreateDatabaseDefaultPermissions in the template'
      ),
      CreateTableDefaultPermissions: refused11(
        'Glue requires CreateTableDefaultPermissions to stay an empty list or IAM_ALLOWED_PRINCIPALS',
        'keep CreateTableDefaultPermissions in the template'
      ),
      Description: RESET_11,
      FederatedCatalog: refused11(
        'Glue cannot change FederatedCatalog after the catalog is created',
        'keep FederatedCatalog in the template, or replace the catalog'
      ),
      Parameters: RESET_11,
      Tags: RESET_11,
    },
  ],
  ['AWS::Lambda::MicrovmImage', { Tags: RESET_11 }],
  ['AWS::Lambda::NetworkConnector', { OperatorRole: KEPT_11, Tags: RESET_11 }],
  ['AWS::Lambda::Version', { FunctionScalingConfig: RESET_11 }],
  [
    'AWS::Lambda::WebFunctionEndpoint',
    {
      Description: KEPT_14,
      RevisionWeights: KEPT_11,
      ScalingConfig: RESET_11,
      ThrottleConfig: RESET_11,
    },
  ],
  [
    'AWS::MemoryDB::Cluster',
    {
      IpDiscovery: KEPT_14,
      SnsTopicStatus: KEPT_14,
      AutoMinorVersionUpgrade: KEPT_11,
      Description: KEPT_11,
      Engine: KEPT_11,
      EngineVersion: KEPT_11,
      MaintenanceWindow: KEPT_11,
      NumReplicasPerShard: KEPT_11,
      NumShards: KEPT_11,
      ParameterGroupName: KEPT_11,
      SecurityGroupIds: KEPT_11,
      SnapshotRetentionLimit: KEPT_11,
      SnapshotWindow: KEPT_11,
      SnsTopicArn: KEPT_11,
      Tags: RESET_11,
    },
  ],
  ['AWS::MemoryDB::Snapshot', { Tags: RESET_11 }],
  [
    'AWS::Neptune::DBCluster',
    {
      AssociatedRoles: RESET_11,
      BackupRetentionPeriod: KEPT_11,
      CopyTagsToSnapshot: KEPT_11,
      DBClusterParameterGroupName: KEPT_11,
      DBPort: KEPT_11,
      DeletionProtection: KEPT_11,
      EnableCloudwatchLogsExports: RESET_11,
      EngineVersion: KEPT_11,
      IamAuthEnabled: KEPT_11,
      NetworkType: KEPT_11,
      PreferredBackupWindow: KEPT_11,
      PreferredMaintenanceWindow: KEPT_11,
      ServerlessScalingConfiguration: KEPT_11,
      Tags: RESET_11,
      VpcSecurityGroupIds: RESET_11,
    },
  ],
  [
    'AWS::Neptune::DBInstance',
    {
      AutoMinorVersionUpgrade: KEPT_11,
      DBParameterGroupName: KEPT_11,
      PreferredMaintenanceWindow: KEPT_11,
      PubliclyAccessible: KEPT_11,
      Tags: RESET_11,
    },
  ],
  ['AWS::Neptune::DBSubnetGroup', { Tags: RESET_11 }],
  [
    'AWS::Neptune::EventSubscription',
    {
      Enabled: RESET_11,
      EventCategories: RESET_11,
      SourceIds: {
        ...refused14(
          'the Neptune handler fails to remove the source ids, under CloudFormation too ("The security token included in the request is invalid")',
          'keep SourceIds in the template, or replace the subscription: change SubscriptionName in the same deploy and pass --force-stateful-recreation',
          { onlyWhileDeclared: ['SourceType'], onlyWhileSetUnchanged: 'SourceType' }
        ),
        measuredOn: '2026-12-23',
      },
      SourceType: refused11(
        'Neptune needs SourceType while EventCategories is declared ("If SourceType is null, Categories must also be null")',
        'remove EventCategories as well, or keep SourceType',
        { onlyWhileDeclared: ['EventCategories'] }
      ),
      Tags: RESET_11,
    },
  ],
  [
    'AWS::Neptune::GlobalCluster',
    { DeletionProtection: KEPT_11, EngineVersion: KEPT_11, Tags: RESET_11 },
  ],
  [
    'AWS::OpenSearchServerless::AccessPolicy',
    {
      Description: refused11(
        'OpenSearch Serverless rejects a policy update that changes nothing ("No changes detected in policy or policy description")',
        'keep Description, or change Policy in the same deploy',
        { onlyWhileSetUnchanged: 'Policy' }
      ),
    },
  ],
  [
    'AWS::OpenSearchServerless::Collection',
    { DeletionProtection: KEPT_11, Description: RESET_11, Tags: RESET_11, VectorOptions: KEPT_11 },
  ],
  [
    'AWS::OpenSearchServerless::CollectionGroup',
    { CapacityLimits: KEPT_11, Description: KEPT_11, Tags: RESET_11 },
  ],
  [
    'AWS::OpenSearchServerless::CollectionIndex',
    {
      IndexSchema: refused11(
        'OpenSearch Serverless requires an index schema ("Invalid index schema format")',
        'keep IndexSchema in the template'
      ),
    },
  ],
  ['AWS::OpenSearchServerless::Index', { Mappings: KEPT_11 }],
  [
    'AWS::OpenSearchServerless::LifecyclePolicy',
    {
      Description: refused11(
        'OpenSearch Serverless rejects a policy update that changes nothing ("No changes detected in policy or policy description")',
        'keep Description, or change Policy in the same deploy',
        { onlyWhileSetUnchanged: 'Policy' }
      ),
    },
  ],
  [
    'AWS::OpenSearchServerless::SecurityPolicy',
    {
      Description: refused11(
        'OpenSearch Serverless rejects a policy update that changes nothing ("No changes detected in policy or policy description")',
        'keep Description, or change Policy in the same deploy',
        { onlyWhileSetUnchanged: 'Policy' }
      ),
    },
  ],
  [
    'AWS::OpenSearchServerless::VpcEndpoint',
    {
      SecurityGroupIds: refused11(
        'OpenSearch Serverless cannot remove every security group from a VPC endpoint',
        'keep SecurityGroupIds in the template'
      ),
    },
  ],
  [
    'AWS::OpenSearchService::Domain',
    {
      DomainEndpointOptions: KEPT_14,
      AIMLOptions: KEPT_11,
      AccessPolicies: KEPT_11,
      AdvancedOptions: KEPT_11,
      AutomatedSnapshotPauseOptions: KEPT_11,
      ClusterConfig: KEPT_11,
      CognitoOptions: KEPT_11,
      DeploymentStrategyOptions: KEPT_11,
      EBSOptions: KEPT_11,
      EngineVersion: KEPT_11,
      IPAddressType: KEPT_11,
      LogPublishingOptions: KEPT_11,
      OffPeakWindowOptions: KEPT_11,
      SnapshotOptions: KEPT_11,
      SoftwareUpdateOptions: KEPT_11,
      Tags: RESET_11,
      UseCase: KEPT_11,
    },
  ],
  [
    'AWS::RDS::DBCluster',
    {
      EnableGlobalWriteForwarding: KEPT_14,
      GlobalClusterIdentifier: RESET_14,
      NetworkType: KEPT_14,
      BacktrackWindow: KEPT_13,
      AllocatedStorage: refusedViaCc11(
        'RDS needs AllocatedStorage and Iops together to modify Provisioned IOPS storage',
        'remove Iops as well, or keep AllocatedStorage',
        { onlyWhileDeclared: ['Iops'] }
      ),
      AssociatedRoles: RESET_11,
      AutoMinorVersionUpgrade: KEPT_11,
      BackupRetentionPeriod: RESET_11,
      CopyTagsToSnapshot: KEPT_11,
      DBClusterInstanceClass: KEPT_11,
      DBClusterParameterGroupName: KEPT_11,
      DatabaseInsightsMode: KEPT_11,
      DeletionProtection: KEPT_11,
      Domain: KEPT_11,
      DomainIAMRoleName: refusedViaCc11(
        'RDS rejects a cluster joined to a directory without its IAM role ("IAM role provided is not valid")',
        'remove Domain as well, or keep DomainIAMRoleName',
        { onlyWhileDeclared: ['Domain'] }
      ),
      EnableCloudwatchLogsExports: RESET_11,
      EnableHttpEndpoint: RESET_11,
      EnableIAMDatabaseAuthentication: KEPT_11,
      EnableLocalWriteForwarding: RESET_11,
      Engine: refusedViaCc11(
        'Engine is a required property, so CloudFormation and Cloud Control both reject the update',
        'keep Engine in the template'
      ),
      EngineLifecycleSupport: refusedViaCc11(
        'RDS cannot modify EngineLifecycleSupport after the cluster is created',
        'keep EngineLifecycleSupport in the template'
      ),
      EngineVersion: KEPT_11,
      Iops: refusedViaCc11(
        'RDS needs AllocatedStorage and Iops together to modify Provisioned IOPS storage',
        'remove AllocatedStorage as well, or keep Iops',
        { onlyWhileDeclared: ['AllocatedStorage'] }
      ),
      ManageMasterUserPassword: refusedViaCc11(
        'RDS needs MasterUserPassword, or MasterUserAuthenticationType iam-db-auth, once ManageMasterUserPassword is removed',
        'keep ManageMasterUserPassword, or declare MasterUserPassword in the same deploy',
        { onlyWhileUndeclared: ['MasterUserAuthenticationType', 'MasterUserPassword'] }
      ),
      MasterUserSecret: MASTER_USER_SECRET_11,
      MasterUsername: KEPT_11,
      MonitoringInterval: KEPT_11,
      MonitoringRoleArn: KEPT_11,
      PerformanceInsightsEnabled: KEPT_11,
      PerformanceInsightsKmsKeyId: KEPT_11,
      PerformanceInsightsRetentionPeriod: KEPT_11,
      Port: RESET_11,
      PreferredBackupWindow: KEPT_11,
      PreferredMaintenanceWindow: KEPT_11,
      ReplicationSourceIdentifier: KEPT_11,
      ServerlessV2ScalingConfiguration: KEPT_11,
      StorageType: omitted11(
        'the Cloud Control update fails ("Storage modifications weren\'t needed") where CloudFormation completes and AWS keeps the storage type',
        ['AllocatedStorage', 'Iops']
      ),
      Tags: RESET_11,
      VpcSecurityGroupIds: RESET_11,
    },
  ],
  [
    'AWS::RDS::DBInstance',
    {
      AdditionalStorageVolumes: RESET_15,
      AutomaticBackupReplicationRegion: refusedViaCc15(
        'a replication retention period needs the replication Region',
        'keep AutomaticBackupReplicationRegion, or remove AutomaticBackupReplicationRetentionPeriod with it',
        { onlyWhileDeclared: ['AutomaticBackupReplicationRetentionPeriod'] }
      ),
      AutomaticBackupReplicationRetentionPeriod: RESET_15,
      DomainAuthSecretArn: refusedViaCc15(
        'RDS takes the self-managed Active Directory settings only together',
        'keep DomainAuthSecretArn, or remove all of DomainOu, DomainDnsIps, DomainAuthSecretArn, DomainFqdn',
        { onlyWhileDeclared: ['DomainOu', 'DomainDnsIps', 'DomainFqdn'] }
      ),
      DomainDnsIps: refusedViaCc15(
        'RDS takes the self-managed Active Directory settings only together',
        'keep DomainDnsIps, or remove all of DomainOu, DomainDnsIps, DomainAuthSecretArn, DomainFqdn',
        { onlyWhileDeclared: ['DomainOu', 'DomainAuthSecretArn', 'DomainFqdn'] }
      ),
      DomainFqdn: refusedViaCc15(
        'RDS takes the self-managed Active Directory settings only together',
        'keep DomainFqdn, or remove all of DomainOu, DomainDnsIps, DomainAuthSecretArn, DomainFqdn',
        { onlyWhileDeclared: ['DomainOu', 'DomainDnsIps', 'DomainAuthSecretArn'] }
      ),
      DomainOu: refusedViaCc15(
        'RDS takes the self-managed Active Directory settings only together',
        'keep DomainOu, or remove all of DomainOu, DomainDnsIps, DomainAuthSecretArn, DomainFqdn',
        { onlyWhileDeclared: ['DomainDnsIps', 'DomainAuthSecretArn', 'DomainFqdn'] }
      ),
      ProcessorFeatures: KEPT_15,
      PubliclyAccessible: KEPT_13,
      AllocatedStorage: KEPT_11,
      AssociatedRoles: RESET_11,
      AutoMinorVersionUpgrade: KEPT_11,
      BackupRetentionPeriod: KEPT_11,
      CACertificateIdentifier: KEPT_11,
      CopyTagsToSnapshot: KEPT_11,
      DBClusterSnapshotIdentifier: omitted11(
        "Cloud Control's model never holds the restore-time DBClusterSnapshotIdentifier, so its removal reaches nothing; CloudFormation completes the update and the restored instance is unchanged"
      ),
      DBInstanceClass: KEPT_11,
      DBParameterGroupName: KEPT_11,
      DatabaseInsightsMode: KEPT_11,
      DedicatedLogVolume: KEPT_11,
      DeletionProtection: KEPT_11,
      DomainIAMRoleName: KEPT_11,
      EnableCloudwatchLogsExports: RESET_11,
      EnableIAMDatabaseAuthentication: KEPT_11,
      EnablePerformanceInsights: KEPT_11,
      Engine: refusedViaCc11(
        'Engine is a required property, so CloudFormation and Cloud Control both reject the update',
        'keep Engine in the template'
      ),
      EngineLifecycleSupport: refusedViaCc11(
        'RDS cannot modify EngineLifecycleSupport after the DB instance is created',
        'keep EngineLifecycleSupport in the template'
      ),
      EngineVersion: KEPT_11,
      Iops: KEPT_11,
      ManageMasterUserPassword: refusedViaCc11(
        'RDS needs MasterUserPassword, or MasterUserAuthenticationType iam-db-auth, once ManageMasterUserPassword is removed',
        'keep ManageMasterUserPassword, or declare MasterUserPassword in the same deploy',
        { onlyWhileUndeclared: ['MasterUserAuthenticationType', 'MasterUserPassword'] }
      ),
      MasterUserSecret: MASTER_USER_SECRET_11,
      MaxAllocatedStorage: RESET_11,
      MonitoringInterval: KEPT_11,
      MonitoringRoleArn: KEPT_11,
      MultiAZ: KEPT_11,
      NetworkType: KEPT_11,
      OptionGroupName: KEPT_11,
      PerformanceInsightsKMSKeyId: KEPT_11,
      PerformanceInsightsRetentionPeriod: KEPT_11,
      Port: KEPT_11,
      PreferredBackupWindow: KEPT_11,
      PreferredMaintenanceWindow: KEPT_11,
      PromotionTier: KEPT_11,
      SourceDBClusterIdentifier: RESET_11,
      StorageThroughput: KEPT_11,
      StorageType: KEPT_11,
      Tags: RESET_11,
      VPCSecurityGroups: RESET_11,
    },
  ],
  [
    'AWS::RDS::DBProxy',
    {
      Auth: refusedViaCc11(
        'RDS Proxy requires Auth unless DefaultAuthScheme is declared',
        'keep Auth, or declare DefaultAuthScheme in the same deploy',
        { onlyWhileUndeclared: ['DefaultAuthScheme'] }
      ),
      DebugLogging: KEPT_11,
      DefaultAuthScheme: KEPT_11,
      IdleClientTimeout: KEPT_11,
      RequireTLS: KEPT_11,
      RoleArn: refusedViaCc11(
        'RoleArn is a required property, so CloudFormation and Cloud Control both reject the update',
        'keep RoleArn in the template'
      ),
      Tags: RESET_11,
      VpcSecurityGroupIds: KEPT_11,
    },
  ],
  [
    'AWS::RDS::DBProxyEndpoint',
    { Tags: RESET_11, TargetRole: KEPT_11, VpcSecurityGroupIds: KEPT_11 },
  ],
  ['AWS::RDS::DBShardGroup', { ComputeRedundancy: KEPT_11, Tags: RESET_11 }],
  ['AWS::RDS::DBSubnetGroup', { Tags: RESET_11 }],
  [
    'AWS::Redshift::ScheduledAction',
    {
      Schedule: KEPT_14,
      TargetAction: KEPT_14,
      Enable: KEPT_11,
      EndTime: KEPT_11,
      IamRole: KEPT_11,
      ScheduledActionDescription: KEPT_11,
      StartTime: KEPT_11,
    },
  ],
  [
    'AWS::Redshift::Snapshot',
    {
      ManualSnapshotRetentionPeriod: refused11(
        'Redshift rejects a snapshot update with nothing to modify ("No modifications were requested")',
        'keep ManualSnapshotRetentionPeriod in the template'
      ),
      Tags: RESET_11,
    },
  ],
  ['AWS::Redshift::SnapshotCopyGrant', { Tags: RESET_11 }],
  ['AWS::Redshift::UsageLimit', { BreachAction: KEPT_11, Tags: RESET_11 }],
  [
    'AWS::RedshiftServerless::ExpressConfiguration',
    {
      ConfigParameters: KEPT_11,
      MaxCapacity: {
        measuredOn: '2026-12-24',
        evidence: '#9102',
        verdict: 'kept-cfn-parity',
        omitRemoval:
          'Redshift Serverless refuses an update without MaxCapacity, while CloudFormation keeps the value',
      },
    },
  ],
  [
    'AWS::RedshiftServerless::Namespace',
    {
      NamespaceResourcePolicy: KEPT_14,
      AdminPasswordSecretKmsKeyId: RESET_11,
      AdminUsername: refused11(
        'Redshift Serverless needs the admin user name and password together ("Specify both the user name and password, or neither")',
        'keep AdminUsername in the template',
        { onlyWhileDeclared: ['AdminUserPassword'] }
      ),
      DbName: KEPT_11,
      DefaultIamRoleArn: KEPT_11,
      IamRoles: KEPT_11,
      KmsKeyId: KEPT_11,
      LogExports: KEPT_11,
      SnapshotCopyConfigurations: RESET_11,
      Tags: RESET_11,
    },
  ],
  [
    'AWS::RedshiftServerless::Snapshot',
    {
      RetentionPeriod: refused11(
        'Redshift Serverless requires a snapshot retention period',
        'keep RetentionPeriod in the template'
      ),
    },
  ],
  [
    'AWS::RedshiftServerless::Workgroup',
    {
      BaseCapacity: KEPT_11,
      EnhancedVpcRouting: KEPT_11,
      MaxCapacity: KEPT_11,
      Port: KEPT_11,
      PricePerformanceTarget: KEPT_11,
      PubliclyAccessible: KEPT_11,
      Tags: RESET_11,
      TrackName: KEPT_11,
    },
  ],
  ['AWS::Route53::HealthCheckSource', { Tags: RESET_11 }],
  [
    'AWS::Route53::HostedZone',
    {
      QueryLoggingConfig: RESET_14,
      HostedZoneConfig: RESET_11,
      HostedZoneFeatures: RESET_11,
      HostedZoneTags: RESET_11,
      VPCs: KEPT_11,
    },
  ],
  [
    'AWS::Route53::RecordSet',
    {
      HealthCheckId: RESET_14,
      SetIdentifier: refusedViaCc14(
        'Route 53 requires SetIdentifier on a record with a routing policy',
        'remove the routing policy together with SetIdentifier, or keep it',
        { onlyWhileDeclared: ['CidrRoutingConfig', 'Failover', 'GeoLocation', 'Region', 'Weight'] }
      ),
      AZAffinity: recordSetRouting11('AZAffinity'),
      AliasTarget: refusedViaCc11(
        'Route 53 needs AliasTarget, or TTL and ResourceRecords, on a record',
        'keep AliasTarget in the template',
        { onlyWhileUndeclared: ['ResourceRecords', 'TTL'] }
      ),
      CidrRoutingConfig: recordSetRouting11('CidrRoutingConfig'),
      Failover: recordSetRouting11('Failover'),
      GeoLocation: recordSetRouting11('GeoLocation'),
      MultiValueAnswer: recordSetRouting11('MultiValueAnswer'),
      Region: recordSetRouting11('Region'),
      ResourceRecords: refusedViaCc11(
        'Route 53 needs TTL and ResourceRecords together on a record without AliasTarget',
        'keep ResourceRecords in the template',
        { onlyWhileDeclared: ['TTL'], onlyWhileUndeclared: ['AliasTarget'] }
      ),
      TTL: refusedViaCc11(
        'Route 53 needs TTL and ResourceRecords together on a record without AliasTarget',
        'keep TTL in the template',
        { onlyWhileDeclared: ['ResourceRecords'], onlyWhileUndeclared: ['AliasTarget'] }
      ),
      Weight: recordSetRouting11('Weight'),
    },
  ],
  [
    'AWS::Transfer::Agreement',
    {
      BaseDirectory: KEPT_11,
      CustomDirectories: KEPT_11,
      Description: KEPT_11,
      EnforceMessageSigning: KEPT_11,
      PreserveFilename: KEPT_11,
      Status: KEPT_11,
      Tags: RESET_11,
    },
  ],
  [
    'AWS::Transfer::Connector',
    {
      EgressConfig: KEPT_14,
      EgressType: KEPT_14,
      As2Config: KEPT_11,
      IpAddressType: KEPT_11,
      LoggingRole: KEPT_11,
      SecurityPolicyName: KEPT_11,
      SftpConfig: KEPT_11,
      Tags: RESET_11,
      Url: KEPT_11,
    },
  ],
  ['AWS::Transfer::HostKey', { StorageType: KEPT_14, Description: KEPT_11, Tags: RESET_11 }],
  [
    'AWS::Transfer::Server',
    {
      EndpointType: refused16(
        'without EndpointType the server is PUBLIC, which cannot have EndpointDetails',
        'keep EndpointType, or remove EndpointDetails as well while the server is OFFLINE',
        { onlyWhileDeclared: ['EndpointDetails'] }
      ),
      Certificate: KEPT_14,
      Protocols: RESET_14,
      EndpointDetails: refused16(
        'Transfer Family requires EndpointDetails while EndpointType is VPC or VPC_ENDPOINT',
        'keep EndpointDetails, or remove EndpointType as well while the server is OFFLINE',
        { onlyWhileSiblingValue: { property: 'EndpointType', values: ['VPC', 'VPC_ENDPOINT'] } }
      ),
      IdentityProviderDetails: refused11(
        'Transfer Family requires IdentityProviderDetails for the declared IdentityProviderType',
        'keep IdentityProviderDetails, or remove IdentityProviderType as well',
        { onlyWhileSetUnchanged: 'IdentityProviderType' }
      ),
      IdentityProviderType: refused11(
        'Transfer Family rejects IdentityProviderDetails once IdentityProviderType falls back to SERVICE_MANAGED',
        'remove IdentityProviderDetails as well, or keep IdentityProviderType',
        { onlyWhileDeclared: ['IdentityProviderDetails'] }
      ),
      IpAddressType: KEPT_11,
      LoggingRole: RESET_11,
      PostAuthenticationLoginBanner: RESET_11,
      PreAuthenticationLoginBanner: RESET_11,
      ProtocolDetails: KEPT_11,
      S3StorageOptions: KEPT_11,
      SecurityPolicyName: KEPT_11,
      StructuredLogDestinations: RESET_11,
      Tags: RESET_11,
      WorkflowDetails: RESET_11,
    },
  ],
  [
    'AWS::Transfer::User',
    {
      PosixProfile: KEPT_14,
      HomeDirectory: KEPT_11,
      HomeDirectoryMappings: KEPT_11,
      HomeDirectoryType: RESET_11,
      Policy: KEPT_11,
      SshPublicKeys: KEPT_11,
      Tags: RESET_11,
    },
  ],
];
