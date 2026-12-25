import type { LockInfo } from '../../types/state.js';
import { displayIdent, displaySafe, STACK_REF_MAX_CODE_POINTS } from '../../utils/display-safe.js';
import { UNRENDERABLE } from '../lock-contention-message.js';

const MAX_RENEWAL_INTERVAL_MS = 2 * 60 * 1000;

const RENEWAL_TTL_FRACTION = 4;

const MIN_RENEWAL_INTERVAL_MS = 1000;

export function renewalIntervalFor(ttlMs: number): number {
  return Math.max(
    MIN_RENEWAL_INTERVAL_MS,
    Math.min(MAX_RENEWAL_INTERVAL_MS, Math.floor(ttlMs / RENEWAL_TTL_FRACTION))
  );
}

/**
 * Latest time (epoch ms) the abandoned run can have been alive while its lock was renewed:
 * LastModified plus one renewal interval.
 */
export function abandonedRunHorizon(record: {
  info: { expiresAt?: unknown };
  lastModified?: number;
}): number | undefined {
  if (record.lastModified === undefined) return undefined;
  const expiresAt = Number(record.info.expiresAt);
  const ttlMs = expiresAt - record.lastModified;
  const interval =
    Number.isFinite(ttlMs) && ttlMs > 0 ? renewalIntervalFor(ttlMs) : MAX_RENEWAL_INTERVAL_MS;
  return record.lastModified + interval;
}

/**
 * Bounds immediate re-acquires: a flapping lock or non-object lock.json would otherwise loop
 * forever.
 */
export const RELEASED_LOCK_REACQUIRE_LIMIT = 3;

export type LockPurgePath = 'release' | 'reap';

export const LOCK_OBJECT_DESCRIPTION =
  'a stack lock heartbeat, which records the lock owner, its acquisition ' +
  'timestamp, its deadline and the operation name — no secret, but one row ' +
  'per renewal';

export interface HeldLock {
  stackName: string;
  region: string;
  key: string;
  info: LockInfo;
  etag: string | undefined;
  timer: NodeJS.Timeout | undefined;
  renewing: Promise<void> | undefined;
  lost: boolean;
  /** Claimed synchronously; a promise, not a boolean, so a second caller gets the real outcome. */
  releasing: Promise<void> | undefined;
  etagUncertain: boolean;
  warnedPastExpiry: boolean;
}

export function safeSegment(value: string | undefined): string {
  // Output carries its own quoting when needed: add no quotes around it.
  return displayIdent(value, { maxCodePoints: STACK_REF_MAX_CODE_POINTS });
}

export function stackRef(stackName: string, region: string | undefined): string {
  return region === undefined
    ? safeSegment(stackName)
    : `${safeSegment(stackName)} (${safeSegment(region)})`;
}

/** S3 error text echoes the key, including the stack name, so sanitize it too. */
export function errorDetail(error: unknown): string {
  return (
    displaySafe(error instanceof Error ? error.message : error, { asciiOnly: true }) || UNRENDERABLE
  );
}

/** A non-finite expiresAt counts as expired; otherwise the stack stays locked forever. */
export function isLockInfoExpired(lockInfo: LockInfo): boolean {
  if (!Number.isFinite(lockInfo.expiresAt)) return true;
  return Date.now() >= lockInfo.expiresAt;
}

/** A `retiringExports` cdkd did not write, a list holding a non-string included, lists every name. */
export function lockRetiresExport(lockInfo: LockInfo, exportName: string): boolean {
  const listed: unknown = lockInfo.retiringExports;
  if (listed === undefined) return false;
  if (!Array.isArray(listed) || listed.some((name) => typeof name !== 'string')) return true;
  return listed.includes(exportName);
}
