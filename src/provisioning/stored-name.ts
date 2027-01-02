/** RDS, DocumentDB, Neptune and ElastiCache store these names in lower case, as CloudFormation's Ref. */
export const LOWER_CASE_NAME_TYPES: ReadonlySet<string> = new Set([
  'AWS::DocDB::DBCluster',
  'AWS::DocDB::DBInstance',
  'AWS::DocDB::DBSubnetGroup',
  'AWS::ElastiCache::CacheCluster',
  'AWS::ElastiCache::SubnetGroup',
  'AWS::Neptune::DBCluster',
  'AWS::Neptune::DBInstance',
  'AWS::Neptune::DBSubnetGroup',
  'AWS::RDS::DBCluster',
  'AWS::RDS::DBInstance',
  'AWS::RDS::DBProxy',
  'AWS::RDS::DBProxyEndpoint',
  'AWS::RDS::DBSubnetGroup',
]);

/** The physical id a create records for a declared name. Older records keep the declared case. */
export function storedName(resourceType: string, declared: string): string {
  return LOWER_CASE_NAME_TYPES.has(resourceType) && typeof declared === 'string'
    ? declared.toLowerCase()
    : declared;
}
