import {
  BUCKET_LIST_IDENTITY_ATTEMPTS,
  BUCKET_LIST_IDENTITY_BUDGET_MS,
  BUCKET_LIST_IDENTITY_DELAY_MS,
  isPlainBucketName,
} from './create-identity.js';
import type { SurvivorIdentityRead } from '../../../types/resource.js';
import type { S3BucketProvider } from '../s3-bucket-provider.js';
import { canonicalizeRegion } from '../../../utils/aws-partition.js';
import { deadlineSleep } from '../../../deployment/resource-deadline.js';

const UNKNOWN: SurvivorIdentityRead = { kind: 'unknown' };

/**
 * A bucket that exists (location answer or AccessDenied) but is absent from this account's
 * ListBuckets is foreign. CreationDate can move on writes.
 */
export async function replacedSurvivorIdentity(
  this: S3BucketProvider,
  physicalId: string,
  resourceType: string,
  context: { expectedRegion: string }
): Promise<SurvivorIdentityRead> {
  try {
    if (resourceType !== 'AWS::S3::Bucket' || !isPlainBucketName(physicalId)) return UNKNOWN;
    const want = canonicalizeRegion(context.expectedRegion);
    if (canonicalizeRegion(await this.getRegion()) !== want) return UNKNOWN;
    const probe = await this.probeBucketRegion(physicalId);
    if (probe.kind === 'absent') return { kind: 'gone' };
    const started = Date.now();
    for (let attempt = 0; attempt < BUCKET_LIST_IDENTITY_ATTEMPTS; attempt++) {
      if (attempt > 0) {
        if (Date.now() - started > BUCKET_LIST_IDENTITY_BUDGET_MS) break;
        await deadlineSleep(BUCKET_LIST_IDENTITY_DELAY_MS);
      }
      const listed = await this.listOwnedBucket(physicalId);
      if ('unknown' in listed) return UNKNOWN;
      if (listed.bucket === undefined) continue;
      if (probe.kind !== 'region') return { kind: 'owned', identity: undefined };
      if (probe.region !== want) return { kind: 'foreign', seen: 'other-region' };
      const created = listed.bucket.CreationDate;
      return {
        kind: 'owned',
        identity:
          created instanceof Date && !Number.isNaN(created.getTime())
            ? `${want}|${created.toISOString()}`
            : undefined,
      };
    }
    const exists =
      probe.kind === 'region' ||
      (probe.kind === 'indeterminate' && probe.errorName === 'AccessDenied');
    return exists ? { kind: 'foreign', seen: 'other-account' } : UNKNOWN;
  } catch {
    return UNKNOWN;
  }
}
