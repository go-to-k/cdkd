import { CdkdError } from '../../utils/error-handler.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { markRedactedCause } from '../../deployment/retryable-errors.js';
import { safeMsg } from '../../utils/display-safe.js';
import { deadlineSleep } from '../../deployment/resource-deadline.js';

export type InfoLogger = { info(message: string): void; debug(message: string): void };

function sanitizeSnapshotBase(physicalId: string): string {
  let base = physicalId
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!/^[a-z]/.test(base)) base = `r${base}`;
  return base;
}

const FINAL_SNAPSHOT_TS_LENGTH = 15;

export function finalSnapshotNamePrefix(physicalId: string, resourceType?: string): string {
  return finalSnapshotNameCut(physicalId, resourceType).prefix;
}

/**
 * `kept < sanitized.length` means the id was cut, leaving a fragment in the snapshot name that no
 * literal masker matches.
 */
export function finalSnapshotNameCut(
  physicalId: string,
  resourceType?: string
): { prefix: string; sanitized: string; kept: number } {
  // ElastiCache snapshot names are limited to about 50 chars; RDS-family allows 255.
  const maxLength =
    resourceType === 'AWS::ElastiCache::CacheCluster' ||
    resourceType === 'AWS::ElastiCache::ReplicationGroup'
      ? 50
      : 255;
  const sanitized = sanitizeSnapshotBase(physicalId);
  const base = sanitized
    .slice(0, maxLength - ('-final-'.length + FINAL_SNAPSHOT_TS_LENGTH))
    .replace(/-+$/, '');
  return { prefix: `${base}-final-`, sanitized, kept: base.length };
}

/**
 * Snapshot ids must start with a letter, use only letters, digits and hyphens, with no consecutive
 * or trailing hyphen.
 */
export function buildFinalSnapshotIdentifier(
  physicalId: string,
  resourceType?: string,
  now: Date = new Date()
): string {
  const ts = now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\..*$/, '')
    .replace('T', '-')
    .toLowerCase();
  return `${finalSnapshotNamePrefix(physicalId, resourceType)}${ts}`;
}

export const EBS_FINAL_SNAPSHOT_TAG_KEY = 'cdkd:final-snapshot-of';

export const finalSnapshotDelays = {
  sleep: (ms: number) => deadlineSleep(ms),
};

export const PRE_DELETE_SNAPSHOT_POLL_INTERVAL_MS = 5_000;
export const PRE_DELETE_SNAPSHOT_TIMEOUT_MS = 60 * 60 * 1_000;
export const REDSHIFT_CLUSTER_SETTLE_TIMEOUT_MS = 20 * 60 * 1_000;

export function errMsg(error: unknown): string {
  // Must not throw (String() can, on a null-prototype object), or a TypeError replaces the
  // snapshot failure.
  return describeAwsFailure(error).detail;
}

/**
 * Thrown messages are persisted and AWS errors can name the role ARN: give only the class there,
 * AWS's text to debug.
 */
export function failureSentence(logger: InfoLogger, head: string, error: unknown): string {
  const failure = describeAwsFailure(error);
  if (!failure.redacted) return `${failure.detail}.`;
  logger.debug(safeMsg`${head}: ${failure.detail}`);
  return failure.summary;
}

export function finalSnapshotFailure(message: string, error: unknown): CdkdError {
  const cause = error instanceof Error ? error : undefined;
  const thrown = new CdkdError(message, 'FINAL_SNAPSHOT_FAILED', cause);
  return cause !== undefined && describeAwsFailure(cause).redacted
    ? markRedactedCause(thrown)
    : thrown;
}

export interface PreDeleteSnapshotOptions {
  refuseUnsnapshottableState?: boolean;
  /** Unix ms. Reuse only a snapshot started at or after this; wins over `attemptStartedAt`. */
  reuseStartedAtOrAfter?: number;
  /**
   * Unix ms. Without `reuseStartedAtOrAfter`, a completed EBS snapshot is reused only if started
   * at or after this plus a skew margin; in-flight ones at any age.
   */
  attemptStartedAt?: number;
  stop?: () => boolean;
}

/** Under a reuse bound, a snapshot with no reported start time is not reused. */
export function startedAtOrAfter(
  started: Date | string | undefined,
  bound: number | undefined
): boolean {
  if (bound === undefined) return true;
  return started !== undefined && new Date(started).getTime() >= bound;
}

export function finalSnapshotWaitStopped(
  snapshotId: string,
  logicalId: string,
  sourceId: string,
  noun: string
): CdkdError {
  return new CdkdError(
    safeMsg`Stopped waiting for final snapshot ${snapshotId} of ${logicalId} (${sourceId}): ` +
      `the run was interrupted. The ${noun} was NOT deleted; the snapshot continues in AWS ` +
      `and the next attempt resumes it while it is in progress.`,
    'FINAL_SNAPSHOT_FAILED'
  );
}
