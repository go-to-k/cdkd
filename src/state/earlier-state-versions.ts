import { GetObjectCommand, ListObjectVersionsCommand, type S3Client } from '@aws-sdk/client-s3';
import { LISTING_ENCODING_TYPE, decodeListingKey } from '../utils/s3-listing-keys.js';

export interface EarlierStateRecord {
  resources: Record<string, unknown>;
  writtenAt?: number;
}

export async function readEarlierStateResources(
  s3: S3Client,
  bucket: string,
  owner: { ExpectedBucketOwner?: string },
  key: string,
  max: number
): Promise<EarlierStateRecord[]> {
  const listed = await s3.send(
    new ListObjectVersionsCommand({
      Bucket: bucket,
      ...owner,
      Prefix: key,
      EncodingType: LISTING_ENCODING_TYPE,
      MaxKeys: max + 1,
    })
  );
  const versions = (listed.Versions ?? [])
    .filter((v) => decodeListingKey(v.Key) === key && typeof v.VersionId === 'string')
    .sort((a, b) => (b.LastModified?.getTime() ?? 0) - (a.LastModified?.getTime() ?? 0))
    .slice(0, max);
  const read = await Promise.all(
    versions.map(async (v): Promise<EarlierStateRecord | undefined> => {
      const got = await s3.send(
        new GetObjectCommand({ Bucket: bucket, ...owner, Key: key, VersionId: v.VersionId })
      );
      const body = await got.Body?.transformToString();
      if (body === undefined) return undefined;
      try {
        const parsed = JSON.parse(body) as { resources?: unknown } | null;
        if (parsed === null || typeof parsed.resources !== 'object' || parsed.resources === null) {
          return undefined;
        }
        return {
          resources: parsed.resources as Record<string, unknown>,
          ...(v.LastModified instanceof Date && { writtenAt: v.LastModified.getTime() }),
        };
      } catch {
        return undefined;
      }
    })
  );
  return read.filter((r): r is EarlierStateRecord => r !== undefined);
}

/** Versions and bytes one walk reads at most. A deploy writes about one version per resource. */
export const STATE_VERSION_WALK_MAX = 200;
export const STATE_VERSION_WALK_MAX_BYTES = 64 * 1024 * 1024;
const STATE_VERSION_WALK_BATCH = 8;
/** The deploy waits for the walk before its last save, and the S3 client has no read timeout. */
export const STATE_VERSION_WALK_MAX_MS = 60_000;

/** Rejects at the abort: the SDK drops its signal once the headers are in, so a body can stall. */
async function textOf(
  body: { transformToString(): Promise<string>; destroy?: unknown } | undefined,
  signal: AbortSignal
): Promise<string> {
  let onAbort = (): void => undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = (): void => {
      reject(signal.reason as Error);
      if (typeof body?.destroy === 'function') body.destroy();
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort);
  });
  try {
    return (await Promise.race([body?.transformToString(), aborted])) ?? '';
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/** The parser's own message quotes the text, which can hold a secret. */
function parseVersion(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('an earlier version of the state is not valid JSON');
  }
}

/**
 * The bodies written before the one with `etag`, newest first, with none left out: it ends at a
 * deletion, at a write S3 kept no version of, and at the caps, and rejects on an unreadable one
 * or once `STATE_VERSION_WALK_MAX_MS` have passed.
 */
export async function* stateVersionsBefore(
  s3: S3Client,
  bucket: string,
  owner: { ExpectedBucketOwner?: string },
  key: string,
  etag: string
): AsyncGenerator<unknown, void, undefined> {
  const abortSignal = AbortSignal.timeout(STATE_VERSION_WALK_MAX_MS);
  const listed = await s3.send(
    new ListObjectVersionsCommand({
      Bucket: bucket,
      ...owner,
      Prefix: key,
      EncodingType: LISTING_ENCODING_TYPE,
    }),
    { abortSignal }
  );
  // S3 lists newest first; `LastModified` has whole seconds only, so sorting by it loses the order.
  const written = (listed.Versions ?? []).filter((v) => decodeListingKey(v.Key) === key);
  const deletedAt = Math.max(
    -Infinity,
    ...(listed.DeleteMarkers ?? [])
      .filter((m) => decodeListingKey(m.Key) === key)
      .map((m) => m.LastModified?.getTime() ?? Infinity)
  );
  const from = written.findIndex((v) => v.ETag === etag);
  // A suspended bucket overwrites its `null` version, so what was before it is not all there.
  const isKept = (id: string | undefined): boolean => id !== undefined && id !== 'null';
  if (from < 0 || !isKept(written[from]!.VersionId)) return;
  const versions: string[] = [];
  let bytes = 0;
  for (const v of written.slice(from + 1, from + 1 + STATE_VERSION_WALK_MAX)) {
    bytes += v.Size ?? 0;
    if (
      !isKept(v.VersionId) ||
      (v.LastModified?.getTime() ?? -Infinity) <= deletedAt ||
      bytes > STATE_VERSION_WALK_MAX_BYTES
    ) {
      break;
    }
    versions.push(v.VersionId!);
  }
  for (let at = 0; at < versions.length; at += STATE_VERSION_WALK_BATCH) {
    const batch = versions
      .slice(at, at + STATE_VERSION_WALK_BATCH)
      .map(async (VersionId): Promise<unknown> => {
        const got = await s3.send(
          new GetObjectCommand({ Bucket: bucket, ...owner, Key: key, VersionId }),
          { abortSignal }
        );
        return parseVersion(await textOf(got.Body, abortSignal));
      });
    // One that fails must not take the newer ones with it, and may do so before its turn.
    for (const read of batch) read.catch(() => undefined);
    for (const read of batch) yield await read;
  }
}

/** A failed listing answers true, so a denial never suppresses the kept-versions warning. */
export async function keyMayHaveVersions(
  s3: S3Client,
  bucket: string,
  owner: () => Promise<{ ExpectedBucketOwner?: string }>,
  key: string
): Promise<boolean> {
  // Resolve `owner` inside the try: the caller runs after a finished delete and must not see a
  // rejection.
  try {
    const listed = await s3.send(
      new ListObjectVersionsCommand({
        Bucket: bucket,
        ...(await owner()),
        Prefix: key,
        EncodingType: LISTING_ENCODING_TYPE,
        MaxKeys: 1,
      })
    );
    const rows = (listed.Versions ?? []).length + (listed.DeleteMarkers ?? []).length;
    return rows > 0 || listed.IsTruncated === true;
  } catch {
    return true;
  }
}

/**
 * ListObjectVersions, not ListObjectsV2: the latter misses directories whose keys are all behind
 * delete markers.
 */
export async function listVersionedSubdirectories(
  s3: S3Client,
  bucket: string,
  owner: () => Promise<{ ExpectedBucketOwner?: string }>,
  prefix: string
): Promise<string[]> {
  const out: string[] = [];
  let keyMarker: string | undefined;
  let versionIdMarker: string | undefined;
  for (;;) {
    const listed = await s3.send(
      new ListObjectVersionsCommand({
        Bucket: bucket,
        ...(await owner()),
        Prefix: prefix,
        Delimiter: '/',
        EncodingType: LISTING_ENCODING_TYPE,
        ...(keyMarker !== undefined && { KeyMarker: keyMarker }),
        ...(versionIdMarker !== undefined && { VersionIdMarker: versionIdMarker }),
      })
    );
    for (const cp of listed.CommonPrefixes ?? []) {
      const decoded = decodeListingKey(cp.Prefix);
      if (decoded === undefined || !decoded.startsWith(prefix)) continue;
      const segment = decoded.slice(prefix.length).replace(/\/$/, '');
      if (segment !== '') out.push(segment);
    }
    if (listed.IsTruncated !== true) return out;
    if (listed.NextKeyMarker === undefined) {
      throw new Error('a truncated version listing returned no NextKeyMarker');
    }
    keyMarker = decodeListingKey(listed.NextKeyMarker);
    versionIdMarker = listed.NextVersionIdMarker;
  }
}
