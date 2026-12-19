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
  // `MultiRegionEnabled` of a multi-Region cluster: re-send called UpdateCluster
  // with the multi-Region properties again; omitted, TagResource only, the
  // witness Region and clusters kept. CloudFormation's Tags-only update made no
  // UpdateCluster either.
  ['AWS::DSQL::Cluster', new Map([['MultiRegionProperties', everyKeyBut('Tags')]])],
  // `MasterUserOptions`: re-send called UpdateDomainConfig.
  ['AWS::OpenSearchService::Domain', new Map([['AdvancedSecurityOptions', everyKeyBut('Tags')]])],
  // `MasterUserOptions`: the handler calls UpdateElasticsearchDomainConfig on
  // every update, and a re-send put the master user's name and password into
  // it again; omitted, the call carried none and the domain kept the user.
  ['AWS::Elasticsearch::Domain', new Map([['AdvancedSecurityOptions', everyKeyBut('Tags')]])],
  // A lifecycle rule's `ExpiredObjectDeleteMarker` /
  // `NoncurrentVersionExpirationInDays`: re-send called PutBucketLifecycle. A
  // replication rule's legacy `Prefix`: re-send called PutBucketReplication.
  // A metadata table's `EncryptionConfiguration`: re-send FAILED ("Changing the
  // encryption configuration once the table is created isn't supported"), so
  // every update failed; omitted beside each sibling named here, kept. (The SDK
  // route sends it only when changed.)
  [
    'AWS::S3::Bucket',
    new Map([
      ['LifecycleConfiguration', everyKeyBut('Tags')],
      ['ReplicationConfiguration', everyKeyBut('Tags')],
      [
        'MetadataConfiguration',
        everyKeyBut(
          'Tags',
          'VersioningConfiguration',
          'LifecycleConfiguration',
          'PublicAccessBlockConfiguration',
          'BucketEncryption'
        ),
      ],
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
  // A workspace logo's `Source`: re-send called ImportWorkspaceMedia again.
  ['AWS::Connect::Workspace', new Map([['Media', everyKeyBut('Tags')]])],
  // An index's `RefreshInterval`: re-send FAILED ("Update to setting
  // [index.refresh_interval] is not supported"), so every update failed;
  // omitted beside a Mappings change (the only in-place sibling key), kept.
  // A changed Settings is still sent whole.
  ['AWS::OpenSearchServerless::Index', new Map([['Settings', everyKeyBut('Mappings')]])],
  // A heterogeneous component (`Specifications`): re-send of either key called
  // UpdateInferenceComponent and redeployed (about 5 min); omitted, tags only.
  // Each was omitted beside the other one changing: succeeded, kept. The
  // singular `Specification` redeploys on any update either way; a declared
  // one (any shape) omits nothing (ROW_VOID_WHEN_DECLARED).
  [
    'AWS::SageMaker::InferenceComponent',
    new Map([
      ['RuntimeConfig', everyKeyBut('Tags', 'Specifications')],
      ['Specifications', everyKeyBut('Tags', 'RuntimeConfig')],
    ]),
  ],
  // An SMB `Password`: re-send wrote a new version of the location's managed
  // secret (Secrets Manager UpdateSecret); omitted beside a Subdirectory
  // change, succeeded, password kept.
  ['AWS::DataSync::LocationFSxONTAP', new Map([['Protocol', everyKeyBut('Tags', 'Subdirectory')]])],
  // An on-premises input's `StaticIpAddress`: re-send called UpdateInput;
  // omitted beside a Name or an InputSecurityGroups change, succeeded, kept.
  [
    'AWS::MediaLive::Input',
    new Map([['Destinations', everyKeyBut('Tags', 'Name', 'InputSecurityGroups')]]),
  ],
  // S3-table logging: re-send called UpdateExpressConfiguration with the
  // logging again and re-ran the table setup (s3tables calls); omitted beside
  // a ConfigParameters change, kept (a MaxCapacity change was measured only
  // together with one). The type has no Tags.
  [
    'AWS::RedshiftServerless::ExpressConfiguration',
    new Map([['LoggingConfiguration', everyKeyBut('ConfigParameters')]]),
  ],
];

/** #8485 keys measured re-sent beside a row's omitted keys, by type. */
export const NESTED_MEMBER_MEASURED_BESIDE: ReadonlyArray<[string, ReadonlySet<string>]> = [
  // Re-sent (enabled) beside an omitted multi-region `ReplicationSpecification`:
  // succeeded, regions kept (us-east-1, go-to-k/cdkd#8485).
  ['AWS::Cassandra::Keyspace', new Set(['ClientSideTimestampsEnabled'])],
  // Re-sent (true) beside an omitted One Zone `ReplicationConfiguration`, with a
  // FileSystemPolicy change: succeeded, replica kept (us-east-1, #8485).
  ['AWS::EFS::FileSystem', new Set(['BypassPolicyLockoutSafetyCheck'])],
  // Changed beside an omitted SMB `Protocol`: succeeded, the managed secret's
  // versions unchanged (us-east-1, #8485).
  ['AWS::DataSync::LocationFSxONTAP', new Set(['Subdirectory'])],
  // Changed (a group added) beside an omitted on-premises `Destinations`:
  // succeeded, static IP kept (us-east-1, #8485).
  ['AWS::MediaLive::Input', new Set(['InputSecurityGroups'])],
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
  // Each left out beside the other one changing (CopyCount 1 to 2;
  // MinMemoryRequiredInMb 512 to 640): succeeded, kept (us-east-1, #8485).
  ['AWS::SageMaker::InferenceComponent', new Set(['RuntimeConfig', 'Specifications'])],
  // An LDAP broker's `LdapServerMetadata` left out beside a changed
  // Configuration or EngineVersion: succeeded, kept (us-east-1, #8485).
  ['AWS::AmazonMQ::Broker', new Set(['LdapServerMetadata'])],
  // `MetadataConfiguration` left out beside a changed LifecycleConfiguration:
  // succeeded, metadata configuration kept (us-east-1, #8485).
  ['AWS::S3::Bucket', new Set(['MetadataConfiguration'])],
];

/**
 * Types whose row omits nothing while either side declares one of these keys,
 * whatever its value holds (go-to-k/cdkd#8485). A singular inference component
 * `Specification` without a write-only member reads as unchanged and is not
 * re-sent, and its rows were measured on a heterogeneous component only.
 */
const ROW_VOID_WHEN_DECLARED: ReadonlyMap<string, readonly string[]> = new Map([
  ['AWS::SageMaker::InferenceComponent', ['Specification']],
]);

/** Whether either side declares a key that makes the type's row omit nothing. */
export function rowVoidedByDeclared(
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>
): boolean {
  return (ROW_VOID_WHEN_DECLARED.get(resourceType) ?? []).some(
    (k) => properties[k] !== undefined || previousProperties[k] !== undefined
  );
}
