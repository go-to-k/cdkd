/**
 * `AbacStatus`, `DefaultStorageClass` and `MetadataConfiguration` stay out: stamping them would
 * report phantom drift.
 */
export const S3_BUCKET_READBACK_KEYS = [
  'AccelerateConfiguration',
  'AnalyticsConfigurations',
  'BucketEncryption',
  'CorsConfiguration',
  'IntelligentTieringConfigurations',
  'InventoryConfigurations',
  'LifecycleConfiguration',
  'LoggingConfiguration',
  'MetricsConfigurations',
  'NotificationConfiguration',
  'ObjectLockConfiguration',
  'OwnershipControls',
  'PublicAccessBlockConfiguration',
  'ReplicationConfiguration',
  'Tags',
  'VersioningConfiguration',
  'WebsiteConfiguration',
] as const;
