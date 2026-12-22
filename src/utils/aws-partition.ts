/**
 * No prefix may nest in another; `eusc-` is deliberately broader than upstream. A new partition
 * also goes in AWS_REGION_ID (ecr-uri.ts).
 */
export const PARTITION_TABLE: ReadonlyArray<{
  readonly prefix: string;
  readonly partition: string;
  readonly urlSuffix: string;
}> = [
  { prefix: 'cn-', partition: 'aws-cn', urlSuffix: 'amazonaws.com.cn' },
  { prefix: 'us-gov-', partition: 'aws-us-gov', urlSuffix: 'amazonaws.com' },
  { prefix: 'us-iso-', partition: 'aws-iso', urlSuffix: 'c2s.ic.gov' },
  { prefix: 'us-isob-', partition: 'aws-iso-b', urlSuffix: 'sc2s.sgov.gov' },
  { prefix: 'us-isof-', partition: 'aws-iso-f', urlSuffix: 'csp.hci.ic.gov' },
  { prefix: 'eu-isoe-', partition: 'aws-iso-e', urlSuffix: 'cloud.adc-e.uk' },
  { prefix: 'eusc-', partition: 'aws-eusc', urlSuffix: 'amazonaws.eu' },
];

/**
 * Partition matching and AWS SDK endpoint resolution are case-sensitive: a raw `CN-NORTH-1`
 * resolves as commercial.
 */
export function canonicalizeRegion<T extends string | undefined>(region: T): T {
  return (typeof region === 'string' ? region.toLowerCase() : region) as T;
}

/**
 * Fold only at comparison: the resolver's raw region keys getState/saveState, so changing it there
 * would move the state key.
 */
export function sameRegion(a: string | undefined, b: string | undefined): boolean {
  return canonicalizeRegion(a) === canonicalizeRegion(b);
}

/** Unknown regions deliberately resolve to commercial, so a new commercial region keeps working. */
export function derivePartitionAndUrlSuffix(region: string): {
  partition: string;
  urlSuffix: string;
} {
  const canonical = canonicalizeRegion(region);
  for (const { prefix, partition, urlSuffix } of PARTITION_TABLE) {
    if (canonical.startsWith(prefix)) return { partition, urlSuffix };
  }
  return { partition: 'aws', urlSuffix: 'amazonaws.com' };
}
