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
