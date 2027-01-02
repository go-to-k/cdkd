/**
 * AWS stores these names in lower case and CloudFormation's Ref returns them so. Cloud Control's
 * create event echoes the declared case. EventSubscription names keep the declared case.
 */
export const LOWER_CASE_NAME_PROPERTIES: Readonly<Record<string, string>> = {
  'AWS::DAX::Cluster': 'ClusterName',
  'AWS::DAX::ParameterGroup': 'ParameterGroupName',
  'AWS::DAX::SubnetGroup': 'SubnetGroupName',
  'AWS::DocDB::DBCluster': 'DBClusterIdentifier',
  'AWS::DocDB::DBClusterParameterGroup': 'Name',
  'AWS::DocDB::DBInstance': 'DBInstanceIdentifier',
  'AWS::DocDB::DBSubnetGroup': 'DBSubnetGroupName',
  'AWS::DocDB::GlobalCluster': 'GlobalClusterIdentifier',
  'AWS::ElastiCache::CacheCluster': 'ClusterName',
  'AWS::ElastiCache::ReplicationGroup': 'ReplicationGroupId',
  'AWS::ElastiCache::ServerlessCache': 'ServerlessCacheName',
  'AWS::ElastiCache::SubnetGroup': 'CacheSubnetGroupName',
  'AWS::Neptune::DBCluster': 'DBClusterIdentifier',
  'AWS::Neptune::DBClusterParameterGroup': 'Name',
  'AWS::Neptune::DBInstance': 'DBInstanceIdentifier',
  'AWS::Neptune::DBParameterGroup': 'Name',
  'AWS::Neptune::DBSubnetGroup': 'DBSubnetGroupName',
  'AWS::RDS::DBCluster': 'DBClusterIdentifier',
  'AWS::RDS::DBClusterParameterGroup': 'DBClusterParameterGroupName',
  'AWS::RDS::DBInstance': 'DBInstanceIdentifier',
  'AWS::RDS::DBParameterGroup': 'DBParameterGroupName',
  'AWS::RDS::DBProxy': 'DBProxyName',
  'AWS::RDS::DBProxyEndpoint': 'DBProxyEndpointName',
  'AWS::RDS::DBSubnetGroup': 'DBSubnetGroupName',
  'AWS::RDS::GlobalCluster': 'GlobalClusterIdentifier',
  'AWS::RDS::OptionGroup': 'OptionGroupName',
  'AWS::Redshift::ClusterParameterGroup': 'ParameterGroupName',
};

export const LOWER_CASE_NAME_TYPES: ReadonlySet<string> = new Set(
  Object.keys(LOWER_CASE_NAME_PROPERTIES)
);

/** The physical id a create records for a declared name. Older records keep the declared case. */
export function storedName(resourceType: string, declared: string): string {
  return LOWER_CASE_NAME_TYPES.has(resourceType) && typeof declared === 'string'
    ? declared.toLowerCase()
    : declared;
}

/** One name as AWS stores it. Unlike `samePhysicalId`, a name AWS keeps as declared is compared exactly. */
export function sameStoredName(
  resourceType: string,
  a: string | undefined,
  b: string | undefined
): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return a === b;
  return storedName(resourceType, a) === storedName(resourceType, b);
}

/** `desired` with its name as `recorded` spells it, where AWS stores both as one: no rename. */
export function withRecordedNameCase(
  resourceType: string,
  recorded: Readonly<Record<string, unknown>> | undefined,
  desired: Record<string, unknown>
): Record<string, unknown> {
  if (!LOWER_CASE_NAME_TYPES.has(resourceType)) return desired;
  const property = LOWER_CASE_NAME_PROPERTIES[resourceType]!;
  const before = recorded?.[property];
  const now = desired[property];
  if (typeof before !== 'string' || typeof now !== 'string' || before === now) return desired;
  // A reference names a secret and a key, whose case counts.
  if (before.includes('{{resolve:') || now.includes('{{resolve:')) return desired;
  return sameStoredName(resourceType, before, now) ? { ...desired, [property]: before } : desired;
}

export interface RecordedId {
  readonly resourceType?: string | undefined;
  readonly physicalId?: string | undefined;
}

/** `sameStoredName` of two records' ids; across types only an equal id counts. */
export function sameStoredId(a: RecordedId, b: RecordedId): boolean {
  return a.resourceType !== undefined && a.resourceType === b.resourceType
    ? sameStoredName(a.resourceType, a.physicalId, b.physicalId)
    : a.physicalId === b.physicalId;
}

/**
 * The subnet group a cluster create sends. Those creates find no group in another case than the
 * stored one, which a `Ref` to an older record can give.
 */
export function sentSubnetGroupName(
  groupType:
    | 'AWS::DocDB::DBSubnetGroup'
    | 'AWS::Neptune::DBSubnetGroup'
    | 'AWS::RDS::DBSubnetGroup',
  name: unknown
): string | undefined {
  return storedName(groupType, name as string) as string | undefined;
}
