import { ListObjectVersionsCommand, type S3Client } from '@aws-sdk/client-s3';
import { CdkdError, normalizeAwsError } from '../../utils/error-handler.js';
import { LISTING_ENCODING_TYPE, decodeListingKey } from '../../utils/s3-listing-keys.js';
import { mergeBucketTag, readBucketTags, type TagWrite } from '../../utils/bucket-tags.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import { displayIdent } from '../../utils/display-safe.js';
import { REGISTRY_ROOT } from '../../state/s3-state-backend/shared.js';
import { GC_MARKER_ROOT } from '../../state/gc-marker.js';
import {
  CUSTOM_RESOURCE_RESPONSE_PREFIX,
  DEFAULT_STATE_PREFIX,
  WAIT_CONDITION_SIGNAL_PREFIX,
} from '../../state/state-prefix.js';
import { BOOTSTRAP_MARKER_PREFIX } from '../../assets/asset-storage/names.js';
import { MIGRATE_TMP_PREFIX } from '../upload-cfn-template.js';
import {
  REGION_SEGMENT,
  STACK_OBJECT_ASSET_SOURCES,
  listKeysForRefusal,
} from './state-file-keys.js';

export const ADOPT_EXISTING_STATE_BUCKET_FLAG = '--adopt-existing-state-bucket';
export const STATE_BUCKET_OWNERSHIP_TAG = { Key: 'cdkd:state-bucket', Value: 'true' } as const;

/** Top-level namespaces cdkd writes whatever `--state-prefix` is. */
const ROOT_NAMESPACES = new Set([
  REGISTRY_ROOT,
  GC_MARKER_ROOT,
  BOOTSTRAP_MARKER_PREFIX.replace(/\/$/, ''),
  CUSTOM_RESOURCE_RESPONSE_PREFIX,
  WAIT_CONDITION_SIGNAL_PREFIX,
  MIGRATE_TMP_PREFIX,
]);

/** The per-stack files cdkd writes: `<prefix>/<stack>/[<region>/]<file>`. */
const STACK_FILES = new Set(
  Object.keys(STACK_OBJECT_ASSET_SOURCES).filter((name) => !name.endsWith('/'))
);

/** The legacy layout without a region segment: `<prefix>/<stack>/state.json` and its lock. */
const LEGACY_STACK_FILES = new Set(['state.json', 'lock.json']);

/**
 * The state prefix a key proves cdkd uses: only the regional layout `<prefix>/<stack>/<region>/
 * <file>` proves one (a nested prefix is kept whole). `''` is an empty `--state-prefix`.
 */
function provenPrefix(segments: string[]): string | undefined {
  const n = segments.length;
  if (n < 3 || segments.some((s) => s === '')) return undefined;
  if (!STACK_FILES.has(segments[n - 1]!) || !REGION_SEGMENT.test(segments[n - 2]!))
    return undefined;
  return segments.slice(0, n - 3).join('/');
}

/** A legacy stack file is cdkd's by itself, but too generic a shape to vouch for its prefix. */
function isLegacyStackFile(segments: string[]): boolean {
  const n = segments.length;
  return n >= 3 && !segments.some((s) => s === '') && LEGACY_STACK_FILES.has(segments[n - 1]!);
}

/**
 * The keys cdkd did not write. A key is cdkd's when it lies in a top-level namespace cdkd owns, or
 * under a state prefix: `cdkd`, or any prefix a stack file in the same listing proves. Everything
 * under a proven prefix counts, so layouts earlier releases wrote there stay cdkd's.
 */
export function foreignStateBucketKeys(keys: readonly string[]): string[] {
  return new StateBucketKeyClassifier(keys).foreign(keys);
}

class StateBucketKeyClassifier {
  private readonly prefixes = new Set<string>([DEFAULT_STATE_PREFIX]);

  constructor(keys: readonly string[]) {
    this.learn(keys);
  }

  learn(keys: readonly string[]): void {
    for (const key of keys) {
      const prefix = provenPrefix(key.split('/'));
      if (prefix !== undefined && prefix !== '') this.prefixes.add(prefix);
    }
  }

  foreign(keys: readonly string[]): string[] {
    return [...new Set(keys)].filter((key) => !this.owned(key));
  }

  private owned(key: string): boolean {
    const segments = key.split('/');
    if (segments.length >= 2 && ROOT_NAMESPACES.has(segments[0]!)) return true;
    for (const prefix of this.prefixes) if (key.startsWith(`${prefix}/`)) return true;
    // An empty `--state-prefix` puts stack files at the root: only the files themselves count.
    return provenPrefix(segments) === '' || isLegacyStackFile(segments);
  }
}

/**
 * Every stored version's key (works on an unversioned bucket too): a noncurrent version is data a
 * teardown deletes, and the only trace of a prefix whose stacks were destroyed. Delete markers
 * hold no data.
 */
export async function listStateBucketKeys(
  s3: Pick<S3Client, 'send'>,
  bucket: string,
  accountId: string
): Promise<string[]> {
  const keys: string[] = [];
  let keyMarker: string | undefined;
  let versionIdMarker: string | undefined;
  try {
    do {
      const page = await s3.send(
        new ListObjectVersionsCommand({
          EncodingType: LISTING_ENCODING_TYPE,
          Bucket: bucket,
          ExpectedBucketOwner: accountId,
          ...(keyMarker && { KeyMarker: keyMarker }),
          ...(versionIdMarker && { VersionIdMarker: versionIdMarker }),
        })
      );
      for (const v of page.Versions ?? []) {
        const key = decodeListingKey(v.Key);
        if (key) keys.push(key);
      }
      keyMarker = page.IsTruncated ? decodeListingKey(page.NextKeyMarker) : undefined;
      versionIdMarker = page.IsTruncated ? page.NextVersionIdMarker : undefined;
    } while (keyMarker || versionIdMarker);
  } catch (error) {
    throw normalizeAwsError(error, { bucket, operation: 'ListObjectVersions' });
  }
  return keys;
}

export function isDefaultStateBucketName(name: string, accountId: string): boolean {
  return (
    name === `cdkd-state-${accountId}` ||
    (name.startsWith(`cdkd-state-${accountId}-`) &&
      REGION_SEGMENT.test(name.slice(`cdkd-state-${accountId}-`.length)))
  );
}

function bucketSubject(bucket: string): string {
  return `State bucket ${displayIdent(bucket)}`;
}

/**
 * A teardown deletes every version in the bucket; refuse when any of them is not cdkd's. The
 * returned predicate re-checks each page while the bucket is emptied.
 */
export async function assertStateBucketHoldsOnlyCdkdObjects(args: {
  s3: Pick<S3Client, 'send'>;
  bucket: string;
  accountId: string;
  /** What the refusal stops, e.g. `--include-state-bucket`. */
  action: string;
  remedy: string;
}): Promise<(keys: readonly string[]) => void> {
  const keys = await listStateBucketKeys(args.s3, args.bucket, args.accountId);
  const classifier = new StateBucketKeyClassifier(keys);
  const foreign = classifier.foreign(keys);
  const refuse = (found: string[]): CdkdError =>
    new CdkdError(
      `${bucketSubject(args.bucket)} holds ${found.length} object(s) cdkd did not write ` +
        `(current or earlier versions):\n${listKeysForRefusal(found)}\n` +
        `Refusing ${args.action}: it deletes every object and version in the bucket. ` +
        args.remedy,
      'STATE_BUCKET_HOLDS_FOREIGN_OBJECTS'
    );
  if (foreign.length > 0) throw refuse(foreign);
  return (page: readonly string[]) => {
    classifier.learn(page);
    const late = classifier.foreign(page);
    if (late.length > 0) throw refuse(late);
  };
}

export type StateBucketAdoption = 'default-name' | 'tagged' | 'cdkd-objects-only' | 'flag';

/**
 * Before `cdkd bootstrap` reconfigures an EXISTING state bucket (`--force` replaces its policy;
 * `--state-kms-key-id` changes its default encryption). One that holds objects cdkd did not write
 * is refused unless cdkd tagged it or the flag adopts it.
 */
export async function stateBucketAdoptionBasis(args: {
  s3: Pick<S3Client, 'send'>;
  bucket: string;
  accountId: string;
  adopt: boolean;
  /** The flag that asked for the change, for the message. */
  change: string;
}): Promise<StateBucketAdoption> {
  if (isDefaultStateBucketName(args.bucket, args.accountId)) return 'default-name';
  let tags: Awaited<ReturnType<typeof readBucketTags>>;
  try {
    tags = await readBucketTags(args.s3, args.bucket, args.accountId);
  } catch {
    // An unreadable tag set only removes one way to prove ownership; the content check decides.
    tags = [];
  }
  if (
    tags !== 'absent' &&
    tags.some(
      (t) =>
        t.Key === STATE_BUCKET_OWNERSHIP_TAG.Key && t.Value === STATE_BUCKET_OWNERSHIP_TAG.Value
    )
  ) {
    return 'tagged';
  }
  // Every version: a prefix whose stacks were all destroyed is proven only by noncurrent ones.
  const foreign = foreignStateBucketKeys(
    await listStateBucketKeys(args.s3, args.bucket, args.accountId)
  );
  if (foreign.length === 0) return 'cdkd-objects-only';
  if (args.adopt) return 'flag';
  throw new CdkdError(
    `${bucketSubject(args.bucket)} already exists and holds ${foreign.length} object(s) cdkd ` +
      `did not write:\n${listKeysForRefusal(foreign)}\n` +
      `Refusing ${args.change} on it: that replaces the bucket's policy, versioning or ` +
      `encryption for every object in it. Use a bucket of its own for cdkd state, or, if this ` +
      `bucket is meant to be cdkd's, re-run with ${ADOPT_EXISTING_STATE_BUCKET_FLAG} ` +
      `(cdkd then tags it as its own).`,
    'STATE_BUCKET_NOT_OWNED'
  );
}

export function writeStateBucketOwnershipTag(
  s3: Pick<S3Client, 'send'>,
  bucket: string,
  accountId: string
): Promise<TagWrite> {
  return mergeBucketTag(s3, bucket, accountId, { ...STATE_BUCKET_OWNERSHIP_TAG });
}

export function stateBucketTagWarning(bucket: string, reason: string): string {
  return (
    `Could not tag the state bucket ${displayIdent(bucket)} with ` +
    `${STATE_BUCKET_OWNERSHIP_TAG.Key}=${STATE_BUCKET_OWNERSHIP_TAG.Value} (${reason}). ` +
    `Re-run ${proseQuoted(cdkdRemedy('cdkd bootstrap'))} with s3:GetBucketTagging and ` +
    `s3:PutBucketTagging to add it.`
  );
}
