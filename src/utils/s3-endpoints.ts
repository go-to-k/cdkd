import { canonicalizeRegion, derivePartitionAndUrlSuffix } from './aws-partition.js';

/**
 * Closed per-region list from aws-cdk-lib's region-info; all other regions, including unknown
 * ones, use the dot form.
 */
export const S3_WEBSITE_ENDPOINT_LEGACY_DASH_REGIONS: ReadonlySet<string> = new Set([
  'ap-northeast-1',
  'ap-southeast-1',
  'ap-southeast-2',
  'eu-west-1',
  'sa-east-1',
  'us-east-1',
  'us-gov-west-1',
  'us-west-1',
  'us-west-2',
]);

export function s3BucketArn(bucketName: string, region: string): string {
  return `arn:${derivePartitionAndUrlSuffix(region).partition}:s3:::${bucketName}`;
}

/**
 * Does not resolve outside the `aws` partition, but matches CloudFormation's value; do not
 * substitute the regional form.
 */
export function s3BucketDomainName(bucketName: string, region: string): string {
  return `${bucketName}.s3.${derivePartitionAndUrlSuffix(region).urlSuffix}`;
}

export function s3BucketRegionalDomainName(bucketName: string, region: string): string {
  const folded = canonicalizeRegion(region);
  return `${bucketName}.s3.${folded}.${derivePartitionAndUrlSuffix(folded).urlSuffix}`;
}

export function s3BucketDualStackDomainName(bucketName: string, region: string): string {
  const folded = canonicalizeRegion(region);
  return `${bucketName}.s3.dualstack.${folded}.${derivePartitionAndUrlSuffix(folded).urlSuffix}`;
}

export function s3BucketWebsiteUrl(bucketName: string, region: string): string {
  const folded = canonicalizeRegion(region);
  const { urlSuffix } = derivePartitionAndUrlSuffix(folded);
  const separator = S3_WEBSITE_ENDPOINT_LEGACY_DASH_REGIONS.has(folded) ? '-' : '.';
  return `http://${bucketName}.s3-website${separator}${folded}.${urlSuffix}`;
}
