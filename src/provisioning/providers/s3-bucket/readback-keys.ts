/**
 * go-to-k/cdkd#8234: the top-level keys `readCurrentState` reports whenever
 * the bucket has them set (see ResourceProvider.getDriftReadbackKeys).
 *
 * Left out: `AbacStatus`, `DefaultStorageClass` and `MetadataConfiguration`
 * (reported only while away from their default or declared; an empty
 * read-back of each reports drift once declared, so stamping it would phantom-report).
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
