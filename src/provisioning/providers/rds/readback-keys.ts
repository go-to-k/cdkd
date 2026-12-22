// Left out: Port (a --no-wait capture can precede it) and Aurora members' monitoring / Performance
// Insights keys (the cluster writes them).
const DB_CLUSTER_KEYS = [
  'AllocatedStorage',
  'AssociatedRoles',
  'AutoMinorVersionUpgrade',
  'BackupRetentionPeriod',
  'BacktrackWindow',
  'CopyTagsToSnapshot',
  'DBClusterIdentifier',
  'DBClusterInstanceClass',
  'DBClusterParameterGroupName',
  'DBSubnetGroupName',
  'DatabaseInsightsMode',
  'DatabaseName',
  'DeletionProtection',
  'EnableCloudwatchLogsExports',
  'EnableHttpEndpoint',
  'EnableIAMDatabaseAuthentication',
  'EnableLocalWriteForwarding',
  'Engine',
  'EngineLifecycleSupport',
  'EngineVersion',
  'Iops',
  'KmsKeyId',
  'MasterUserSecret',
  'MasterUsername',
  'MonitoringInterval',
  'MonitoringRoleArn',
  'NetworkType',
  'PerformanceInsightsEnabled',
  'PerformanceInsightsKmsKeyId',
  'PerformanceInsightsRetentionPeriod',
  'PreferredBackupWindow',
  'PreferredMaintenanceWindow',
  'PubliclyAccessible',
  'ServerlessV2ScalingConfiguration',
  'StorageEncrypted',
  'StorageType',
  'Tags',
  'VpcSecurityGroupIds',
] as const;

// AutomaticBackupReplicationRetentionPeriod is left out: it comes from a second call that can
// return empty.
const DB_INSTANCE_KEYS = [
  'AllocatedStorage',
  'AssociatedRoles',
  'AutoMinorVersionUpgrade',
  'AutomaticBackupReplicationRegion',
  'AvailabilityZone',
  'BackupRetentionPeriod',
  'CACertificateIdentifier',
  'CharacterSetName',
  'CopyTagsToSnapshot',
  'DBClusterIdentifier',
  'DBInstanceClass',
  'DBInstanceIdentifier',
  'DBName',
  'DBParameterGroupName',
  'DBSubnetGroupName',
  'DatabaseInsightsMode',
  'DedicatedLogVolume',
  'DeletionProtection',
  'EnableCloudwatchLogsExports',
  'EnableIAMDatabaseAuthentication',
  'EnablePerformanceInsights',
  'Engine',
  'EngineLifecycleSupport',
  'EngineVersion',
  'Iops',
  'KmsKeyId',
  'LicenseModel',
  'MasterUserSecret',
  'MasterUsername',
  'MaxAllocatedStorage',
  'MonitoringInterval',
  'MultiAZ',
  'NcharCharacterSetName',
  'NetworkType',
  'OptionGroupName',
  'PreferredBackupWindow',
  'PreferredMaintenanceWindow',
  'PromotionTier',
  'PubliclyAccessible',
  'SourceDBClusterIdentifier',
  'StorageEncrypted',
  'StorageThroughput',
  'StorageType',
  'Tags',
  'Timezone',
  'VPCSecurityGroups',
] as const;

const DB_SUBNET_GROUP_KEYS = [
  'DBSubnetGroupDescription',
  'DBSubnetGroupName',
  'SubnetIds',
  'Tags',
] as const;

export function rdsReadbackKeys(resourceType: string): readonly string[] {
  switch (resourceType) {
    case 'AWS::RDS::DBCluster':
      return DB_CLUSTER_KEYS;
    case 'AWS::RDS::DBInstance':
      return DB_INSTANCE_KEYS;
    case 'AWS::RDS::DBSubnetGroup':
      return DB_SUBNET_GROUP_KEYS;
    default:
      return [];
  }
}
