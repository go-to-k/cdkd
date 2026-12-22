import { getStackRecords } from '../deployment/stack-records-scope.js';

export function isS3BucketName(value: string): boolean {
  if (value.length < 3 || value.length > 63) return false;
  if (!/^[a-z0-9][a-z0-9.-]*[a-z0-9]$/.test(value)) return false;
  if (value.includes('..')) return false;
  if (value.startsWith('xn--')) return false;
  if (value.endsWith('-s3alias') || value.endsWith('--ol-s3')) return false;
  return true;
}

export function ownPolicyHolder(logicalId: string, bucketName: string): string | undefined {
  for (const [otherId, record] of getStackRecords()?.live() ?? []) {
    if (
      otherId !== logicalId &&
      record.resourceType === 'AWS::S3::BucketPolicy' &&
      record.physicalId === bucketName
    ) {
      return otherId;
    }
  }
  return undefined;
}
