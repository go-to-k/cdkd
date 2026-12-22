/**
 * A change or re-send of a sibling re-adds the row key. `everyKeyBut` lists the exceptions: add a
 * key there only if measured beside the omission.
 */
export type TravelsWith = readonly string[] | { readonly everyKeyBut: readonly string[] };

export function everyKeyBut(...keys: string[]): TravelsWith {
  return { everyKeyBut: keys };
}

export function exceptedSiblings(travelsWith: TravelsWith): readonly string[] {
  return Array.isArray(travelsWith)
    ? []
    : (travelsWith as { everyKeyBut: readonly string[] }).everyKeyBut;
}

export function siblingsOf(
  travelsWith: TravelsWith,
  key: string,
  bags: ReadonlyArray<Record<string, unknown>>
): readonly string[] {
  if (Array.isArray(travelsWith)) return travelsWith as readonly string[];
  const except = new Set([key, ...(travelsWith as { everyKeyBut: readonly string[] }).everyKeyBut]);
  return [...new Set(bags.flatMap((bag) => Object.keys(bag)))].filter((k) => !except.has(k));
}

export const NESTED_MEMBER_ROWS: ReadonlyArray<[string, ReadonlyMap<string, TravelsWith>]> = [
  ['AWS::Backup::BackupVault', new Map([['LockConfiguration', everyKeyBut('BackupVaultTags')]])],
  ['AWS::Cassandra::Keyspace', new Map([['ReplicationSpecification', []]])],
  ['AWS::DSQL::Cluster', new Map([['MultiRegionProperties', everyKeyBut('Tags')]])],
  ['AWS::OpenSearchService::Domain', new Map([['AdvancedSecurityOptions', everyKeyBut('Tags')]])],
  ['AWS::Elasticsearch::Domain', new Map([['AdvancedSecurityOptions', everyKeyBut('Tags')]])],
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
  ['AWS::SES::EmailIdentity', new Map([['DkimSigningAttributes', everyKeyBut('Tags')]])],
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
  [
    'AWS::DynamoDB::GlobalTable',
    new Map([
      ['WriteProvisionedThroughputSettings', everyKeyBut('Replicas', 'StreamSpecification')],
      ['GlobalSecondaryIndexes', everyKeyBut('Replicas', 'StreamSpecification')],
      ['Replicas', everyKeyBut('StreamSpecification')],
    ]),
  ],
  ['AWS::EC2::SecurityGroup', new Map([['SecurityGroupIngress', everyKeyBut('Tags')]])],
  ['AWS::Connect::Workspace', new Map([['Media', everyKeyBut('Tags')]])],
  ['AWS::OpenSearchServerless::Index', new Map([['Settings', everyKeyBut('Mappings')]])],
  [
    'AWS::SageMaker::InferenceComponent',
    new Map([
      ['RuntimeConfig', everyKeyBut('Tags', 'Specifications')],
      ['Specifications', everyKeyBut('Tags', 'RuntimeConfig')],
    ]),
  ],
  ['AWS::DataSync::LocationFSxONTAP', new Map([['Protocol', everyKeyBut('Tags', 'Subdirectory')]])],
  [
    'AWS::MediaLive::Input',
    new Map([['Destinations', everyKeyBut('Tags', 'Name', 'InputSecurityGroups')]]),
  ],
  [
    'AWS::RedshiftServerless::ExpressConfiguration',
    new Map([['LoggingConfiguration', everyKeyBut('ConfigParameters')]]),
  ],
];

export const NESTED_MEMBER_MEASURED_BESIDE: ReadonlyArray<[string, ReadonlySet<string>]> = [
  ['AWS::Cassandra::Keyspace', new Set(['ClientSideTimestampsEnabled'])],
  ['AWS::EFS::FileSystem', new Set(['BypassPolicyLockoutSafetyCheck'])],
  ['AWS::DataSync::LocationFSxONTAP', new Set(['Subdirectory'])],
  ['AWS::MediaLive::Input', new Set(['InputSecurityGroups'])],
];

export const NESTED_MEMBER_MEASURED_APART: ReadonlyArray<[string, ReadonlySet<string>]> = [
  [
    'AWS::DynamoDB::GlobalTable',
    new Set(['WriteProvisionedThroughputSettings', 'GlobalSecondaryIndexes']),
  ],
  ['AWS::SageMaker::InferenceComponent', new Set(['RuntimeConfig', 'Specifications'])],
  ['AWS::AmazonMQ::Broker', new Set(['LdapServerMetadata'])],
  ['AWS::S3::Bucket', new Set(['MetadataConfiguration'])],
];

/**
 * A singular `Specification` voids the row: these rows are measured on heterogeneous components
 * only.
 */
const ROW_VOID_WHEN_DECLARED: ReadonlyMap<string, readonly string[]> = new Map([
  ['AWS::SageMaker::InferenceComponent', ['Specification']],
]);

export function rowVoidedByDeclared(
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>
): boolean {
  return (ROW_VOID_WHEN_DECLARED.get(resourceType) ?? []).some(
    (k) => properties[k] !== undefined || previousProperties[k] !== undefined
  );
}
