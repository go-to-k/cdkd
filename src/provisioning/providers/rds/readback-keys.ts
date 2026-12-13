/**
 * go-to-k/cdkd#8234: the top-level keys `RDSProvider.readCurrentState` reports
 * whenever AWS has the setting (see `ResourceProvider.getDriftReadbackKeys`).
 * `AutomaticBackupReplicationRetentionPeriod` is left out: it comes from a
 * second call that can come back empty.
 */

// Left out (go-to-k/cdkd#8234 review): `Port`, assigned with the endpoint, which a
// `--no-wait` capture can precede; an Aurora member instance's monitoring and
// Performance Insights keys, which its cluster writes.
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

/** go-to-k/cdkd#8234: the keys readCurrentState reports whenever set (see ResourceProvider.getDriftReadbackKeys). */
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
