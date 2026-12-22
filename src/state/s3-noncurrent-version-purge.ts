import { ListObjectVersionsCommand, DeleteObjectsCommand, type S3Client } from '@aws-sdk/client-s3';
import { getLogger } from '../utils/logger.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { displaySafe, safeMsg } from '../utils/display-safe.js';
import { LISTING_ENCODING_TYPE, decodeListingKey } from '../utils/s3-listing-keys.js';
import {
  warnIfPurgeIsReplicated,
  DEFAULT_PURGED_OBJECT_DESCRIPTION,
} from './s3-replication-purge-gap.js';

/**
 * Must never throw or delete a current version: callers cannot abort, and shared prefixes hold
 * other stacks' live objects.
 */
export interface NoncurrentVersionPurgeOptions {
  requestFields?: { ExpectedBucketOwner?: string };
  listPrefix?: string;
  logger?: { warn: (m: string) => void; debug?: (m: string) => void };
  objectDescription?: string;
}

export const CUSTOM_RESOURCE_RESPONSE_OBJECT_DESCRIPTION =
  "a custom-resource response object, which is the handler's full cfn-response body including `Data`";

const DELETE_BATCH_SIZE = 1000;

const MAX_NAMED_FAILURES = 5;

const UNKNOWN_KEY_PREFIX = '<unknown key #';

const TRUNCATED_NO_MARKER =
  'listing reported IsTruncated with no NextKeyMarker; the walk stopped early ' +
  'and versions may remain';

interface VersionEntry {
  Key?: string | undefined;
  VersionId?: string | undefined;
  IsLatest?: boolean | undefined;
}

function recordFailure(failed: Map<string, string[]>, key: string, reason: string): void {
  const existing = failed.get(key);
  if (existing) existing.push(reason);
  else failed.set(key, [reason]);
}

// Use `.detail`: this runs inside catches, and a throwing stringification would break the
// never-throws contract.
const describe = (error: unknown): string => describeAwsFailure(error).detail;

interface PurgeScope {
  covers(key: string): boolean;
  unsettledUnder(prefix: string): string[];
  readonly ownsEveryListedKey: boolean;
}

const PREFIX_HANDLE_SUFFIX = '* (every key under this prefix)';

export interface PrefixPurgeResult {
  deletedBodies: number;
  complete: boolean;
}

export async function purgeNoncurrentVersionsUnderPrefix(
  s3Client: Pick<S3Client, 'send'>,
  bucket: string,
  prefix: string,
  options: Omit<NoncurrentVersionPurgeOptions, 'listPrefix'> = {}
): Promise<PrefixPurgeResult> {
  const logger = options.logger ?? getLogger().child('s3-version-purge');
  if (!prefix.endsWith('/') || prefix.replace(/\/+/g, '') === '') {
    logger.warn(
      safeMsg`Refused to purge noncurrent versions under ${JSON.stringify(prefix)}: ` +
        `a prefix-wide purge needs a non-empty prefix ending in '/'. Nothing was purged.`
    );
    return { deletedBodies: 0, complete: false };
  }
  const handle = `${prefix}${PREFIX_HANDLE_SUFFIX}`;
  return purgeWalk(s3Client, bucket, [prefix], {
    scope: {
      covers: (key) => key.startsWith(prefix),
      unsettledUnder: () => [handle],
      ownsEveryListedKey: true,
    },
    listingFailureHandles: () => [handle],
    options: { ...options, logger },
  });
}

export async function purgeNoncurrentKeyVersions(
  s3Client: Pick<S3Client, 'send'>,
  bucket: string,
  keys: readonly string[],
  options: NoncurrentVersionPurgeOptions = {}
): Promise<void> {
  if (keys.length === 0) return;
  const wanted = new Set(keys);
  const prefixes = options.listPrefix !== undefined ? [options.listPrefix] : keys;
  await purgeWalk(s3Client, bucket, prefixes, {
    scope: {
      covers: (key) => wanted.has(key),
      unsettledUnder: (prefix) => [...wanted].filter((key) => key.startsWith(prefix)),
      ownsEveryListedKey: false,
    },
    listingFailureHandles: (prefix) => (options.listPrefix !== undefined ? [...keys] : [prefix]),
    options,
  });
}

async function purgeWalk(
  s3Client: Pick<S3Client, 'send'>,
  bucket: string,
  prefixes: readonly string[],
  params: {
    scope: PurgeScope;
    listingFailureHandles: (prefix: string) => string[];
    options: NoncurrentVersionPurgeOptions;
  }
): Promise<PrefixPurgeResult> {
  const { scope, listingFailureHandles, options } = params;
  const logger = options.logger ?? getLogger().child('s3-version-purge');
  const requestFields = options.requestFields ?? {};

  const failed = new Map<string, string[]>();
  // Shared across prefixes: a per-walk counter would merge keyless failures and under-count them.
  const unknown = { n: 0 };
  const purged = new Set<string>();
  const unsettledBodies = new Set<string>();
  const removed = { n: 0 };
  for (const prefix of prefixes) {
    try {
      await purgeUnderPrefix(
        s3Client,
        bucket,
        prefix,
        scope,
        requestFields,
        failed,
        unknown,
        purged,
        unsettledBodies,
        removed
      );
    } catch (error) {
      for (const key of listingFailureHandles(prefix)) {
        recordFailure(failed, key, describe(error));
        unsettledBodies.add(key);
      }
    }
  }

  if (failed.size > 0) {
    const named = [...failed.entries()]
      .slice(0, MAX_NAMED_FAILURES)
      .map(([key, reasons]) => displaySafe(`${key} (${reasons.join('; ')})`));
    const elided = failed.size - named.length;
    const prefixCount = [...failed.keys()].filter((k) => k.endsWith(PREFIX_HANDLE_SUFFIX)).length;
    const keyCount = failed.size - prefixCount;
    const subject = [
      keyCount > 0 ? `${keyCount} key(s)` : '',
      prefixCount > 0 ? `every key under ${prefixCount} prefix(es)` : '',
    ]
      .filter((part) => part !== '')
      .join(' and ');
    logger.warn(
      `Could not purge noncurrent versions of ${subject} in ` +
        `s3://${displaySafe(bucket, { asciiOnly: true })}. ` +
        `Their previous versions survive and remain readable via GetObject with a VersionId ` +
        `(${options.objectDescription ?? DEFAULT_PURGED_OBJECT_DESCRIPTION}). ` +
        `Grant s3:ListBucketVersions and s3:DeleteObjectVersion on the ` +
        `state bucket, or purge the key(s) by hand. Failures: ${named.join(', ')}` +
        (elided > 0 ? ` (and ${elided} more)` : '')
    );
  }

  // Probe replication only for keys that had, or may have had, a body; otherwise routine deploys
  // warn about objects that never existed.
  const replicationKeys = [...new Set([...purged, ...unsettledBodies])];
  await warnIfPurgeIsReplicated(s3Client, bucket, replicationKeys, {
    requestFields,
    logger,
    ...(options.objectDescription !== undefined && {
      objectDescription: options.objectDescription,
    }),
  });
  return { deletedBodies: removed.n, complete: failed.size === 0 };
}

/**
 * Do not filter out `VersionId: 'null'` itself: a versioning-suspended bucket can hold a
 * noncurrent `'null'` version with a body.
 */
async function purgeUnderPrefix(
  s3Client: Pick<S3Client, 'send'>,
  bucket: string,
  prefix: string,
  scope: PurgeScope,
  requestFields: { ExpectedBucketOwner?: string },
  failed: Map<string, string[]>,
  unknown: { n: number },
  purged: Set<string>,
  unsettledBodies: Set<string>,
  removed: { n: number }
): Promise<void> {
  let keyMarker: string | undefined;
  let versionIdMarker: string | undefined;

  do {
    const resp = await s3Client.send(
      new ListObjectVersionsCommand({
        Bucket: bucket,
        ...requestFields,
        Prefix: prefix,
        // Without URL encoding, XML turns a CR in a key into LF, and the version is silently
        // skipped.
        EncodingType: LISTING_ENCODING_TYPE,
        ...(keyMarker !== undefined && { KeyMarker: keyMarker }),
        ...(versionIdMarker !== undefined && { VersionIdMarker: versionIdMarker }),
      })
    );

    const stale: { Key: string; VersionId: string }[] = [];
    const staleBodies = new Map<string, Set<string>>();
    const isStaleBody = (key: string | undefined, versionId: string | undefined): boolean =>
      key !== undefined && versionId !== undefined && staleBodies.get(key)?.has(versionId) === true;
    // Delete markers hold no body and must not count as one: every rollback-journal delete writes
    // one, even with no journal.
    const entries: { entry: VersionEntry; hasBody: boolean }[] = [
      ...(resp.Versions ?? []).map((entry) => ({ entry, hasBody: true })),
      ...(resp.DeleteMarkers ?? []).map((entry) => ({ entry, hasBody: false })),
    ];
    for (const { entry, hasBody } of entries) {
      // Decode per entry: `Prefix` also matches neighbours, and one undecodable neighbour must not
      // abort the whole walk.
      let decodedKey: string | undefined;
      try {
        decodedKey = decodeListingKey(entry.Key);
      } catch {
        // Fail closed: an undecodable key cannot be matched against `scope`, so record it; the raw
        // key only names it.
        if (hasBody && entry.Key !== undefined) {
          unsettledBodies.add(`${entry.Key} [key not decodable; shown as S3 returned it]`);
        }
        if (scope.ownsEveryListedKey && entry.Key !== undefined && entry.IsLatest !== true) {
          recordFailure(
            failed,
            `${entry.Key} [key not decodable; shown as S3 returned it]`,
            `version ${entry.VersionId ?? '<unknown>'}: listing key could not be decoded, so the entry was left alone`
          );
        }
        continue;
      }
      if (decodedKey === undefined || !scope.covers(decodedKey)) continue;
      // An absent `IsLatest` may be the current version: leave it, but record the non-removal.
      if (entry.IsLatest === undefined) {
        recordFailure(
          failed,
          decodedKey,
          `version ${entry.VersionId ?? '<unknown>'}: listing omitted IsLatest, so the entry was ` +
            `left alone rather than risk deleting a current version`
        );
        if (hasBody) unsettledBodies.add(decodedKey);
      }
      if (entry.IsLatest !== false) continue;
      if (!entry.VersionId) {
        recordFailure(
          failed,
          decodedKey,
          `listing returned a noncurrent entry with no VersionId, so it could not be deleted`
        );
        if (hasBody) unsettledBodies.add(decodedKey);
        continue;
      }
      stale.push({ Key: decodedKey, VersionId: entry.VersionId });
      if (hasBody) {
        const ids = staleBodies.get(decodedKey) ?? new Set<string>();
        ids.add(entry.VersionId);
        staleBodies.set(decodedKey, ids);
      }
      if (hasBody) purged.add(decodedKey);
    }

    for (let i = 0; i < stale.length; i += DELETE_BATCH_SIZE) {
      const batch = stale.slice(i, i + DELETE_BATCH_SIZE);
      try {
        const deleted = await s3Client.send(
          new DeleteObjectsCommand({
            Bucket: bucket,
            ...requestFields,
            Delete: { Objects: batch, Quiet: true },
          })
        );
        let bodiesRemoved = batch.filter((o) => isStaleBody(o.Key, o.VersionId)).length;
        for (const err of deleted.Errors ?? []) {
          if (
            err.Key === undefined ||
            err.VersionId === undefined ||
            isStaleBody(err.Key, err.VersionId)
          ) {
            bodiesRemoved -= 1;
          }
        }
        removed.n += Math.max(0, bodiesRemoved);
        for (const err of deleted.Errors ?? []) {
          // `NoSuchVersion` means already gone (concurrent purges of a lock key are legitimate),
          // so it is not a failure.
          if (err.Code === 'NoSuchVersion') continue;
          const reason =
            `version ${err.VersionId ?? '<unknown>'}: ${err.Code ?? 'Error'}` +
            (err.Message ? ` - ${err.Message}` : '');
          // A keyless error must still count, or a failed delete reports as a clean run.
          if (err.Key !== undefined) {
            recordFailure(failed, err.Key, reason);
          } else {
            unknown.n += 1;
            recordFailure(failed, `${UNKNOWN_KEY_PREFIX}${unknown.n}>`, reason);
          }
        }
      } catch (error) {
        for (const object of batch) recordFailure(failed, object.Key, describe(error));
      }
    }

    // Stop on a missing `NextKeyMarker`: S3 ignores a lone `VersionIdMarker` and returns the same
    // page forever.
    if (resp.IsTruncated === true && resp.NextKeyMarker === undefined) {
      for (const key of scope.unsettledUnder(prefix)) {
        recordFailure(failed, key, TRUNCATED_NO_MARKER);
        unsettledBodies.add(key);
      }
    }
    // The listing is URL-encoded, so decode the marker before sending it back.
    keyMarker = resp.IsTruncated === true ? decodeListingKey(resp.NextKeyMarker) : undefined;
    versionIdMarker = keyMarker !== undefined ? resp.NextVersionIdMarker : undefined;
  } while (keyMarker !== undefined);
}
