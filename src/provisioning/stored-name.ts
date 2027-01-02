/**
 * AWS stores these names in lower case and CloudFormation's Ref returns them so. Cloud Control's
 * create event echoes the declared case. EventSubscription names keep the declared case.
 */
export const LOWER_CASE_NAME_TYPES: ReadonlySet<string> = new Set([
  'AWS::DAX::Cluster',
  'AWS::DAX::ParameterGroup',
  'AWS::DAX::SubnetGroup',
  'AWS::DocDB::DBCluster',
  'AWS::DocDB::DBClusterParameterGroup',
  'AWS::DocDB::DBInstance',
  'AWS::DocDB::DBSubnetGroup',
  'AWS::DocDB::GlobalCluster',
  'AWS::ElastiCache::CacheCluster',
  'AWS::ElastiCache::ReplicationGroup',
  'AWS::ElastiCache::ServerlessCache',
  'AWS::ElastiCache::SubnetGroup',
  'AWS::Neptune::DBCluster',
  'AWS::Neptune::DBClusterParameterGroup',
  'AWS::Neptune::DBInstance',
  'AWS::Neptune::DBParameterGroup',
  'AWS::Neptune::DBSubnetGroup',
  'AWS::RDS::DBCluster',
  'AWS::RDS::DBClusterParameterGroup',
  'AWS::RDS::DBInstance',
  'AWS::RDS::DBParameterGroup',
  'AWS::RDS::DBProxy',
  'AWS::RDS::DBProxyEndpoint',
  'AWS::RDS::DBSubnetGroup',
  'AWS::RDS::GlobalCluster',
  'AWS::RDS::OptionGroup',
  'AWS::Redshift::ClusterParameterGroup',
]);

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
