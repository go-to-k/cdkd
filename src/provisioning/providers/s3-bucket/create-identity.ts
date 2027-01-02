/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return */
import {
  AMBIGUOUS_LATCH_TTL_MS,
  AmbiguousCreateLatch,
  type AmbiguousCreateWindow,
  createAttemptKey,
  setBounded,
} from '../ambiguous-create.js';
import { canonicalizeRegion } from '../../../utils/aws-partition.js';
import { describeAwsFailure, verbosePointerSentence } from '../../../utils/aws-failure-text.js';

/**
 * S3 errors carry x-amz-bucket-region in either header bag; look up per key, as one bag may be
 * present but empty.
 */
export function readBucketRegionHeader(error: unknown): string | undefined {
  const candidate = error as {
    $response?: { headers?: Record<string, unknown> };
    $metadata?: { httpHeaders?: Record<string, unknown> };
  };
  const value =
    candidate?.$response?.headers?.['x-amz-bucket-region'] ??
    candidate?.$metadata?.httpHeaders?.['x-amz-bucket-region'];
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

/**
 * GetBucketLocation returns empty/null for us-east-1 (never "unknown") and the legacy `EU` for
 * eu-west-1.
 */
export function bucketLocationToRegion(constraint: string | null | undefined): string {
  const value = canonicalizeRegion((constraint ?? '').trim());
  if (value === '') return 'us-east-1';
  if (value === 'eu') return 'eu-west-1';
  return value;
}

/** Must not contain the already-deleted phrases that the delete path matches. */
export const FAILED_CREATE_ORPHAN_NOT_EMPTY_SKIP_REASON =
  'the bucket a failed create left behind is not empty, and cdkd never empties such a bucket: ' +
  'something wrote to it after that create, so it may hold data or have been adopted by ' +
  'another deployment. Empty and delete it yourself if it is not in use';

export class BucketNotEmptyRefusal extends Error {
  override name = 'BucketNotEmptyRefusal';
}

export function isPlainBucketName(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(value);
}

/** ListBuckets can lag a new bucket; total budget must stay inside RESOURCE_IDENTITY_TIMEOUT_MS. */
export const BUCKET_LIST_IDENTITY_ATTEMPTS = 3;
export const BUCKET_LIST_IDENTITY_DELAY_MS = 1_500;
export const BUCKET_LIST_IDENTITY_BUDGET_MS = 6_000;

/**
 * HeadBucket can 404 just after CreateBucket; a 404 on the post-write capture would discard the
 * drift baseline.
 */
export const OWN_WRITE_HEAD_ATTEMPTS = 5;
export const OWN_WRITE_HEAD_DELAY_MS = 500;

/**
 * Do not accept a bare HTTP 404 (proxy, custom endpoint): "absent" licenses DeleteBucket in
 * partial-create cleanup.
 */
export function isNoSuchBucketError(error: unknown): boolean {
  return (error as { name?: unknown } | null)?.name === 'NoSuchBucket';
}

export function regionFromErrorHeader(error: unknown): string | undefined {
  const fromHeader = readBucketRegionHeader(error);
  return fromHeader ? canonicalizeRegion(fromHeader) : undefined;
}

/**
 * Trust the region header only on these error codes, not on status: other errors report the
 * endpoint asked, not the bucket.
 */
export function carriesBucketRegionHeader(error: unknown): boolean {
  const candidate = error as { name?: unknown } | null;
  if (candidate?.name === 'PermanentRedirect') return true;
  return candidate?.name === 'AuthorizationHeaderMalformed';
}

/** `indeterminate` must never be treated as `absent`: that re-authorizes destructive branches. */
export type BucketRegionProbe =
  | { readonly kind: 'absent' }
  | { readonly kind: 'region'; readonly region: string }
  | {
      readonly kind: 'indeterminate';
      /** AWS's message: debug level only, it can leak account, role and session names. */
      readonly reason: string;
      readonly errorName: string;
    };

export interface UnverifiedIdentityCause {
  readonly why: string;
  readonly remedy: string;
}

export function probeFailedCause(errorName: string): UnverifiedIdentityCause {
  return {
    // Error class only, never AWS's message: it can leak account id, role and session names.
    why: `the GetBucketLocation identity check failed (${errorName})`,
    remedy:
      `${verbosePointerSentence()}Re-run the destroy once the check can ` +
      `succeed, or grant s3:GetBucketLocation on the bucket (a bucket policy can Deny it), to ` +
      `have the guard verify the target first.`,
  };
}

/** Warn only: refusing would strand every destroy of a legacy record with no IAM remedy. */
export function noRecordedRegionCause(): UnverifiedIdentityCause {
  return {
    why: `this state record carries no region, so there was nothing to check the bucket's location against`,
    remedy:
      `This record predates cdkd's region-keyed state layout. Re-deploy the stack to write a ` +
      `record that carries its region, or confirm the bucket's location yourself, to have the ` +
      `guard run on the next destroy.`,
  };
}

export const createBucketLatch = new AmbiguousCreateLatch('CreateBucket');

/**
 * The latch re-arms only when CreateBucket itself fails ambiguously or is throttled, so an attempt
 * ending without a CreateBucket verdict must hold its window here.
 */
export const heldCreateBucketWindows = new Map<
  string,
  { window: AmbiguousCreateWindow; heldAtMs: number }
>();

export function takeCreateBucketWindow(logicalId: string): AmbiguousCreateWindow | undefined {
  const latched = createBucketLatch.take(logicalId);
  const key = createAttemptKey('CreateBucket', logicalId);
  const held = heldCreateBucketWindows.get(key);
  heldCreateBucketWindows.delete(key);
  const kept =
    held !== undefined && Date.now() - held.heldAtMs <= AMBIGUOUS_LATCH_TTL_MS
      ? held.window
      : undefined;
  if (latched === undefined) return kept;
  if (kept === undefined) return latched;
  return {
    floorMs: Math.min(latched.floorMs, kept.floorMs),
    ceilingMs: Math.max(latched.ceilingMs, kept.ceilingMs),
  };
}

export function holdCreateBucketWindow(logicalId: string, window: AmbiguousCreateWindow): void {
  setBounded(heldCreateBucketWindows, createAttemptKey('CreateBucket', logicalId), {
    window,
    heldAtMs: Date.now(),
  });
}

/**
 * Read identity after the failed attempt's last write: S3 moves CreationDate on config writes
 * outside us-east-1.
 */
export const ownLeftoverBuckets = new Map<string, { identity: string; heldAtMs: number }>();

export function holdOwnLeftoverBucket(logicalId: string, identity: string): void {
  setBounded(ownLeftoverBuckets, createAttemptKey('CreateBucket', logicalId), {
    identity,
    heldAtMs: Date.now(),
  });
}

export const OWN_LEFTOVER_IDENTITY_TIMEOUT_MS = 10_000;

export function tokenDate(token: string): string {
  return token.slice(token.lastIndexOf('|') + 1);
}

export function takeOwnLeftoverBucket(logicalId: string): string | undefined {
  const key = createAttemptKey('CreateBucket', logicalId);
  const held = ownLeftoverBuckets.get(key);
  ownLeftoverBuckets.delete(key);
  return held !== undefined && Date.now() - held.heldAtMs <= AMBIGUOUS_LATCH_TTL_MS
    ? held.identity
    : undefined;
}

export function resetS3BucketCreateRetryStateForTests(): void {
  createBucketLatch.resetForTests();
  heldCreateBucketWindows.clear();
  ownLeftoverBuckets.clear();
}

/** Must read the RAW SDK error, before any wrap redacts it. */
export function isCreateTagResourceDenial(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.name === 'AccessDenied' &&
    describeAwsFailure(error).detail.includes('s3:TagResource')
  );
}

/**
 * InvalidTag is excluded on purpose: the untagged path's PutBucketTagging would refuse the same
 * tag.
 */
export function isCreateTagsShapeRefusal(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === 'MalformedXML' || error.name === 'NotImplemented') return true;
  return (
    (error.name === 'InvalidArgument' || error.name === 'InvalidRequest') &&
    /\btags?\b/i.test(describeAwsFailure(error).detail)
  );
}

export const untaggedExplicitDeny = new WeakMap<object, string | null>();
