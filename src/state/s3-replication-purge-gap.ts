import { GetBucketReplicationCommand, type S3Client } from '@aws-sdk/client-s3';
import { getLogger } from '../utils/logger.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { displaySafe } from '../utils/display-safe.js';
import { withPasteableAwsProfile } from '../utils/pasteable-aws-profile.js';
import { injectiveKey } from './record-keys.js';

/**
 * S3 never replicates version-id deletes, so replicas keep purged bodies. This module never
 * throws.
 */

export const DEFAULT_PURGED_OBJECT_DESCRIPTION =
  'the body of an object cdkd has just reported as removed';

export interface ReplicationTarget {
  prefix: string;
  destination: string;
  enabled: boolean;
}

type ProbeResult =
  | { kind: 'rules'; rules: ReplicationTarget[] }
  | { kind: 'none' }
  | { kind: 'unknown'; reason: string; retry: boolean };

/**
 * Keyed on the asserted owner too: a mismatched-owner 403 must not silence callers that assert a
 * different owner or none.
 */
const replicationProbeCache = new Map<string, Promise<ProbeResult>>();

/**
 * Added only after a successful emit; the key needs description and destinations so one warning
 * cannot silence another.
 */
const warnedWarnings = new Set<string>();

export function clearReplicationProbeCache(): void {
  replicationProbeCache.clear();
  warnedWarnings.clear();
}

const MAX_NAMED_DESTINATIONS = 3;

const UNNAMED_DESTINATION = '<destination not named by the replication rule>';

/** Cached like a real answer: these do not clear within the process. */
const PERMANENT_DENIALS = new Set([
  'AccessDenied',
  'AccessDeniedException',
  'AllAccessDisabled',
  'MethodNotAllowed',
  'NotImplemented',
]);

/** Arrive as 403 but are transient; must be checked before the 403 rule. */
const TRANSIENT_CREDENTIAL_CODES = new Set([
  'InvalidAccessKeyId',
  'ExpiredToken',
  'ExpiredTokenException',
  'InvalidToken',
  'TokenRefreshRequired',
  'RequestTimeTooSkewed',
  'RequestExpired',
]);

const describe = (error: unknown): string => describeAwsFailure(error).detail;

/**
 * Check both `name` and `Code` with no precedence. Must stay null-safe: no rejection may reach the
 * probe cache.
 */
const errorCodes = (error: unknown): string[] => {
  if (error === null || (typeof error !== 'object' && typeof error !== 'function')) return [];
  const e = error as { name?: unknown; Code?: unknown };
  const codes: string[] = [];
  if (typeof e.name === 'string' && e.name.length > 0) codes.push(e.name);
  if (typeof e.Code === 'string' && e.Code.length > 0) codes.push(e.Code);
  return codes;
};

const hasCode = (error: unknown, set: ReadonlySet<string>): boolean =>
  errorCodes(error).some((code) => set.has(code));

const httpStatus = (error: unknown): number | undefined => {
  if (error === null || (typeof error !== 'object' && typeof error !== 'function'))
    return undefined;
  const meta = (error as { $metadata?: { httpStatusCode?: unknown } }).$metadata;
  return typeof meta?.httpStatusCode === 'number' ? meta.httpStatusCode : undefined;
};

function destinationName(bucketArn: string | undefined, account: string | undefined): string {
  if (bucketArn === undefined || bucketArn === '') return UNNAMED_DESTINATION;
  const name = bucketArn.replace(/^arn:[^:]*:s3:::/, '');
  return account !== undefined && account !== '' ? `${name} (account ${account})` : name;
}

/**
 * Over-approximates toward warning: tag filters cover all keys; disabled rules stay, as
 * already-replicated copies remain.
 */
export function normalizeReplicationRules(config: {
  Rules?: {
    Status?: string;
    Prefix?: string;
    Filter?: { Prefix?: string; And?: { Prefix?: string } };
    Destination?: { Bucket?: string; Account?: string };
  }[];
}): ReplicationTarget[] {
  const targets: ReplicationTarget[] = [];
  for (const rule of config.Rules ?? []) {
    // A present but empty `Filter` covers the whole bucket, so it must not fall through to
    // `rule.Prefix`.
    const prefix =
      rule.Filter !== undefined
        ? (rule.Filter.Prefix ?? rule.Filter.And?.Prefix ?? '')
        : (rule.Prefix ?? '');
    targets.push({
      prefix,
      destination: destinationName(rule.Destination?.Bucket, rule.Destination?.Account),
      enabled: rule.Status !== 'Disabled',
    });
  }
  return targets;
}

async function runProbe(
  s3Client: Pick<S3Client, 'send'>,
  bucket: string,
  requestFields: { ExpectedBucketOwner?: string }
): Promise<ProbeResult> {
  try {
    const response = (await s3Client.send(
      new GetBucketReplicationCommand({ Bucket: bucket, ...requestFields })
    )) as { ReplicationConfiguration?: Parameters<typeof normalizeReplicationRules>[0] };
    const config = response.ReplicationConfiguration;
    if (config === undefined) return { kind: 'none' };
    const rules = normalizeReplicationRules(config);
    return rules.length === 0 ? { kind: 'none' } : { kind: 'rules', rules };
  } catch (error) {
    if (errorCodes(error).includes('ReplicationConfigurationNotFoundError')) {
      return { kind: 'none' };
    }
    if (hasCode(error, TRANSIENT_CREDENTIAL_CODES)) {
      return { kind: 'unknown', reason: describe(error), retry: true };
    }
    const permanent = hasCode(error, PERMANENT_DENIALS) || httpStatus(error) === 403;
    return { kind: 'unknown', reason: describe(error), retry: !permanent };
  }
}

function probe(
  s3Client: Pick<S3Client, 'send'>,
  bucket: string,
  requestFields: { ExpectedBucketOwner?: string }
): Promise<ProbeResult> {
  const key = injectiveKey(bucket, requestFields.ExpectedBucketOwner ?? '');
  const cached = replicationProbeCache.get(key);
  if (cached) return cached;
  // Evict in `.then`/`.catch`, after the `set`; a cached rejection silently kills the detector for
  // the process.
  const pending: Promise<ProbeResult> = runProbe(s3Client, bucket, requestFields).then(
    (result) => {
      if (result.kind === 'unknown' && result.retry) evictIfOwn(key, pending);
      return result;
    },
    (error: unknown) => {
      evictIfOwn(key, pending);
      return { kind: 'unknown', reason: describe(error), retry: true } as const;
    }
  );
  replicationProbeCache.set(key, pending);
  return pending;
}

function evictIfOwn(key: string, own: Promise<ProbeResult>): void {
  if (replicationProbeCache.get(key) === own) replicationProbeCache.delete(key);
}

export interface ReplicationGapWarningOptions {
  requestFields?: { ExpectedBucketOwner?: string };
  logger?: { warn: (m: string) => void; debug?: (m: string) => void };
  objectDescription?: string;
}

/**
 * `keys` are only those whose bodies were removed or unsettled, not all requested. Never throws:
 * it runs on cleanup paths that must not abort.
 */
export async function warnIfPurgeIsReplicated(
  s3Client: Pick<S3Client, 'send'>,
  bucket: string,
  keys: readonly string[],
  options: ReplicationGapWarningOptions = {}
): Promise<void> {
  if (keys.length === 0) return;
  const emitDebug = (message: string): void => {
    const sink = options.logger;
    if (sink?.debug) sink.debug(message);
    else getLogger().child('s3-replication-check').debug(message);
  };
  try {
    const safeBucket = displaySafe(bucket, { asciiOnly: true });
    const result = await probe(s3Client, bucket, options.requestFields ?? {});
    if (result.kind === 'none') return;
    if (result.kind === 'unknown') {
      emitDebug(
        `Could not determine whether s3://${safeBucket} is replicated ` +
          `(grant s3:GetReplicationConfiguration to enable the check): ` +
          `${displaySafe(result.reason)}`
      );
      return;
    }

    const covered = result.rules.filter((rule) => keys.some((key) => key.startsWith(rule.prefix)));
    if (covered.length === 0) return;

    const destinations = [
      ...new Set(
        covered.map((rule) =>
          rule.enabled
            ? rule.destination
            : `${rule.destination} (rule currently Disabled -- it stops FUTURE replication, not what it already copied)`
        )
      ),
    ].sort();

    // Raw `bucket`, not the sanitized one: sanitizing could collapse two buckets into one dedupe
    // slot.
    const warnKey = injectiveKey(bucket, options.objectDescription ?? '', ...destinations);
    if (warnedWarnings.has(warnKey)) {
      emitDebug(
        `S3 replication on s3://${safeBucket} still covers purged keys ` +
          `(${options.objectDescription ?? DEFAULT_PURGED_OBJECT_DESCRIPTION}); ` +
          `already reported once this run for ` +
          `${destinations.map((d) => displaySafe(d, { asciiOnly: true })).join(', ')}.`
      );
      return;
    }

    const named = destinations
      .slice(0, MAX_NAMED_DESTINATIONS)
      .map((d) => displaySafe(d, { asciiOnly: true }));
    const elided = destinations.length - named.length;
    const logger = options.logger ?? getLogger().child('s3-replication-check');
    logger.warn(
      `S3 replication is enabled on s3://${safeBucket} and covers the key(s) cdkd just purged. ` +
        `S3 NEVER replicates a version-id delete, so the purge removed those versions from ` +
        `THIS bucket only — the copies in the destination bucket survive and remain readable ` +
        `there via GetObject with a VersionId ` +
        `(${options.objectDescription ?? DEFAULT_PURGED_OBJECT_DESCRIPTION}). ` +
        `cdkd cannot delete them. Remove them in the destination bucket yourself ` +
        `(aws s3api list-object-versions, then delete-object --version-id), or narrow the ` +
        `replication rule so it excludes the prefixes cdkd purges under. ` +
        `Destination(s): ${named.join(', ')}` +
        (elided > 0
          ? ` (and ${elided} more; ${withPasteableAwsProfile('aws s3api get-bucket-replication')} ` +
            `--bucket ${safeBucket} lists them all)`
          : '')
    );
    warnedWarnings.add(warnKey);
  } catch {
    // Deliberately empty: must not abort the caller.
  }
}
