/**
 * The siblings a kept-when-omitted row key travels with
 * (`WRITE_ONLY_KEYS_KEPT_WHEN_OMITTED` in `write-only-properties.ts`): a change
 * or re-send of one re-adds the key. Either the named keys, or every other
 * top-level key of either side but the listed (measured) ones
 * (go-to-k/cdkd#8485). A LEAF.
 *
 * Also the #8485 rows themselves: keys write-only only through a NESTED member,
 * measured (us-east-1, raw Cloud Control A/B plus CloudTrail) on a value that
 * sets that member. The comment above each names the member and what its
 * re-send did; every key travels with the siblings measured beside its
 * omission only.
 */
export type TravelsWith = readonly string[] | { readonly everyKeyBut: readonly string[] };

/** Travel with every other top-level key but `keys`, the ones measured beside the omission. */
export function everyKeyBut(...keys: string[]): TravelsWith {
  return { everyKeyBut: keys };
}

/** The siblings an `everyKeyBut` rule excepts (measured beside the omission). */
export function exceptedSiblings(travelsWith: TravelsWith): readonly string[] {
  return Array.isArray(travelsWith)
    ? []
    : (travelsWith as { everyKeyBut: readonly string[] }).everyKeyBut;
}

/** The sibling keys of `key` under `travelsWith`, over the top-level keys of `bags`. */
export function siblingsOf(
  travelsWith: TravelsWith,
  key: string,
  bags: ReadonlyArray<Record<string, unknown>>
): readonly string[] {
  if (Array.isArray(travelsWith)) return travelsWith as readonly string[];
  const except = new Set([key, ...(travelsWith as { everyKeyBut: readonly string[] }).everyKeyBut]);
  return [...new Set(bags.flatMap((bag) => Object.keys(bag)))].filter((k) => !except.has(k));
}

/** #8485 rows of `WRITE_ONLY_KEYS_KEPT_WHEN_OMITTED`, by type. */
export const NESTED_MEMBER_ROWS: ReadonlyArray<[string, ReadonlyMap<string, TravelsWith>]> = [
  // `ChangeableForDays`: re-send called PutBackupVaultLockConfiguration,
  // moving the LockDate out again.
  ['AWS::Backup::BackupVault', new Map([['LockConfiguration', everyKeyBut('BackupVaultTags')]])],
  // `RegionList` of a multi-region keyspace: re-send FAILED ("No new
  // replication region provided."), every update.
  ['AWS::Cassandra::Keyspace', new Map([['ReplicationSpecification', []]])],
  // `MasterUserOptions`: re-send called UpdateDomainConfig.
  ['AWS::OpenSearchService::Domain', new Map([['AdvancedSecurityOptions', everyKeyBut('Tags')]])],
  // `MasterUserOptions`: the handler calls UpdateElasticsearchDomainConfig on
  // every update, and a re-send put the master user's name and password into
  // it again; omitted, the call carried none and the domain kept the user.
  ['AWS::Elasticsearch::Domain', new Map([['AdvancedSecurityOptions', everyKeyBut('Tags')]])],
  // A lifecycle rule's `ExpiredObjectDeleteMarker` /
  // `NoncurrentVersionExpirationInDays`: re-send called PutBucketLifecycle. A
  // replication rule's legacy `Prefix`: re-send called PutBucketReplication.
  [
    'AWS::S3::Bucket',
    new Map([
      ['LifecycleConfiguration', everyKeyBut('Tags')],
      ['ReplicationConfiguration', everyKeyBut('Tags')],
    ]),
  ],
  // A BYODKIM key: re-send called PutEmailIdentityDkimSigningAttributes.
  ['AWS::SES::EmailIdentity', new Map([['DkimSigningAttributes', everyKeyBut('Tags')]])],
  // A One Zone destination's `AvailabilityZoneName`: re-send
  // FAILED ("... can only be created or deleted not modified"), every update.
  // Omitted beside each sibling named here: succeeded, replica kept
  // (BypassPolicyLockoutSafetyCheck re-sent unchanged beside a FileSystemPolicy
  // change, and changed alone, true to false).
  [
    'AWS::EFS::FileSystem',
    new Map([
      [
        'ReplicationConfiguration',
        everyKeyBut(
          'FileSystemTags',
          'LifecyclePolicies',
          'BackupPolicy',
          'ThroughputMode',
          'FileSystemPolicy',
          'FileSystemProtection',
          'BypassPolicyLockoutSafetyCheck'
        ),
      ],
    ]),
  ],
  // Auto-scaling `SeedCapacity`: re-send re-applied the declared scaling
  // targets over an out-of-band change; omitted beside a StreamSpecification
  // change (all three) or a changed Replicas (the other two), kept.
  [
    'AWS::DynamoDB::GlobalTable',
    new Map([
      ['WriteProvisionedThroughputSettings', everyKeyBut('Replicas', 'StreamSpecification')],
      ['GlobalSecondaryIndexes', everyKeyBut('Replicas', 'StreamSpecification')],
      ['Replicas', everyKeyBut('StreamSpecification')],
    ]),
  ],
  // `SourceSecurityGroupName`: re-send revoked and re-authorized the rule.
  ['AWS::EC2::SecurityGroup', new Map([['SecurityGroupIngress', everyKeyBut('Tags')]])],
];

/** #8485 keys measured re-sent beside a row's omitted keys, by type. */
export const NESTED_MEMBER_MEASURED_BESIDE: ReadonlyArray<[string, ReadonlySet<string>]> = [
  // Re-sent (enabled) beside an omitted multi-region `ReplicationSpecification`:
  // succeeded, regions kept (us-east-1, go-to-k/cdkd#8485).
  ['AWS::Cassandra::Keyspace', new Set(['ClientSideTimestampsEnabled'])],
  // Re-sent (true) beside an omitted One Zone `ReplicationConfiguration`, with a
  // FileSystemPolicy change: succeeded, replica kept (us-east-1, #8485).
  ['AWS::EFS::FileSystem', new Set(['BypassPolicyLockoutSafetyCheck'])],
];

/** #8485 row keys measured left out beside a changed row key, by type. */
export const NESTED_MEMBER_MEASURED_APART: ReadonlyArray<[string, ReadonlySet<string>]> = [
  // Both left out beside a changed `Replicas` (a replica's tags): succeeded,
  // the table's out-of-band scaling target kept (us-east-1, #8485). Measured on
  // a tag change only. It holds for any Replicas change: `SeedCapacity` is
  // used only on an on-demand to provisioned BillingMode switch, which changes
  // BillingMode and so re-adds both keys anyway, and an added replica takes its
  // write scaling from the readable min / max / target in the read model.
  [
    'AWS::DynamoDB::GlobalTable',
    new Set(['WriteProvisionedThroughputSettings', 'GlobalSecondaryIndexes']),
  ],
];
