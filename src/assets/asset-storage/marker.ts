import { getLogger } from '../../utils/logger.js';
import { CdkdError } from '../../utils/error-handler.js';
import {
  parseFailureDebugDetail,
  jsonParseFailureStandIn,
  utf8ByteLength,
} from '../../utils/json-parse-failure.js';
import type { S3StateBackend } from '../../state/s3-state-backend.js';
import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { displayIdent, safeMsg, STACK_REF_MAX_CODE_POINTS } from '../../utils/display-safe.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import { ASSET_SUPPORT_VERSION, BOOTSTRAP_MARKER_PREFIX } from './names.js';

export function getBootstrapMarkerKey(region: string): string {
  return `${BOOTSTRAP_MARKER_PREFIX}${region}.json`;
}

export interface BootstrapMarkerRead {
  body: string | null;
  /**
   * Use this key, not a re-derived one: deleting the canonical key when the body came from the raw
   * one orphans the marker.
   */
  resolvedKey: string;
}

/**
 * The write side keeps the region's raw spelling, so probe both keys; errors are left to the
 * caller.
 */
export async function readBootstrapMarkerBody(
  stateBackend: Pick<S3StateBackend, 'getRawObject'>,
  rawRegion: string,
  opts: { logPrefix?: string } = {}
): Promise<BootstrapMarkerRead> {
  const canonicalKey = getBootstrapMarkerKey(canonicalizeRegion(rawRegion));
  const rawKey = getBootstrapMarkerKey(rawRegion);

  const body = await stateBackend.getRawObject(canonicalKey);
  if (body !== null || rawKey === canonicalKey) {
    return { body, resolvedKey: canonicalKey };
  }

  const rawBody = await stateBackend.getRawObject(rawKey);
  if (rawBody === null) {
    return { body: null, resolvedKey: canonicalKey };
  }

  const subject = opts.logPrefix ? `${opts.logPrefix}: bootstrap marker` : 'Bootstrap marker';
  getLogger().debug(
    `${subject} found at the un-folded key '${rawKey}' (none at '${canonicalKey}') — ` +
      `an upper-cased region was used at 'cdkd bootstrap' time.`
  );
  return { body: rawBody, resolvedKey: rawKey };
}

const ASSET_BUCKET_NAME_PATTERN = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;

const CONTAINER_REPO_NAME_PATTERN = /^[a-z0-9]+(?:[._\-/][a-z0-9]+)*$/;

export function validateAssetBucketName(name: string): void {
  if (!ASSET_BUCKET_NAME_PATTERN.test(name)) {
    throw new CdkdError(
      `--asset-bucket '${name}' is not a valid S3 bucket name. Bucket names must be ` +
        `3-63 characters of lowercase letters, digits, dots, and hyphens, and must ` +
        `start and end with a letter or digit.`,
      'INVALID_ASSET_STORAGE_NAME'
    );
  }
}

function isValidContainerRepoName(name: string): boolean {
  return name.length >= 2 && name.length <= 256 && CONTAINER_REPO_NAME_PATTERN.test(name);
}

export function validateContainerRepoName(name: string): void {
  if (!isValidContainerRepoName(name)) {
    throw new CdkdError(
      `--container-repo '${name}' is not a valid ECR repository name. Repository names ` +
        `must be 2-256 characters of lowercase letters and digits, optionally separated ` +
        `by single '.', '_', '-', or '/' characters (no leading, trailing, or doubled ` +
        `separators).`,
      'INVALID_ASSET_STORAGE_NAME'
    );
  }
}

export interface BootstrapMarker {
  assetBucket: string;
  containerRepo: string;
  assetSupportVersion: number;
  createdAt: string;
  /** Additive field: older binaries ignore it. */
  noEchoMacKeyChecked?: true;
  /**
   * Set when this bucket / repo carries cdkd's ownership tag because cdkd created it or was told to
   * adopt it: gc and destroy then read the tag. Absent = a record bootstrap made, trusted as is.
   */
  assetBucketTagged?: true;
  containerRepoTagged?: true;
}

export type AssetMode =
  | { mode: 'legacy' }
  | {
      mode: 'cdkd-assets';
      marker: BootstrapMarker;
      markerKey?: string;
    };

/**
 * Marker values are attacker-writable and may be pasted into a shell: show only if displayIdent
 * leaves them unchanged, else describe.
 */
export function quotedIfPlain(value: string, description: string): string {
  return isPlainName(value) ? `'${value}'` : description;
}

/** Refuse whitespace so displayIdent's own truncated output never counts as plain. */
export function isPlainName(value: string): boolean {
  return (
    !/\s/.test(value) && displayIdent(value, { maxCodePoints: STACK_REF_MAX_CODE_POINTS }) === value
  );
}

export function shownName(value: string): string {
  return displayIdent(value, { maxCodePoints: STACK_REF_MAX_CODE_POINTS });
}

export function droppedMarkerNames(
  body: string,
  assetBucket: string,
  containerRepo: string
): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return '';
  }
  const fields = (parsed ?? {}) as { assetBucket?: unknown; containerRepo?: unknown };
  const dropped = (value: unknown, kept: string): value is string =>
    typeof value === 'string' && value !== '' && value !== kept;
  const named = [
    dropped(fields.assetBucket, assetBucket)
      ? `asset bucket ${shownName(fields.assetBucket)}`
      : undefined,
    dropped(fields.containerRepo, containerRepo)
      ? `container repository ${shownName(fields.containerRepo)}`
      : undefined,
  ].filter((n): n is string => n !== undefined);
  return named.length === 0
    ? ''
    : ` It recorded ${named.join(' and ')}; storage under those names is no longer tracked by cdkd.`;
}

export function bucketNameSubject(bucketName: string): string {
  return isPlainName(bucketName)
    ? `Asset bucket name '${bucketName}'`
    : 'An asset bucket name that is not a plain identifier';
}

export function markerSubject(markerKey: string): string {
  return isPlainName(markerKey)
    ? `Bootstrap marker '${markerKey}'`
    : 'A bootstrap marker whose key is not a plain identifier';
}

export function parseBootstrapMarker(body: string, markerKey: string): BootstrapMarker {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch (error) {
    // V8's SyntaxError quotes the marker body: use a snippet-free cause, V8 text to debug only.
    getLogger().debug(
      safeMsg`${markerSubject(markerKey)} failed to parse: ${parseFailureDebugDetail(error)}`
    );
    throw new CdkdError(
      `${markerSubject(markerKey)} in the state bucket is not valid JSON. ` +
        `Re-run ${proseQuoted(cdkdRemedy('cdkd bootstrap'))} for this region to rewrite it.`,
      'INVALID_BOOTSTRAP_MARKER',
      jsonParseFailureStandIn(error, utf8ByteLength(body))
    );
  }
  const marker = parsed as Partial<BootstrapMarker>;
  // Check the version first, or a future marker reads as malformed and gets clobbered by the
  // rewrite.
  if (
    typeof marker.assetSupportVersion === 'number' &&
    marker.assetSupportVersion > ASSET_SUPPORT_VERSION
  ) {
    throw new CdkdError(
      `${markerSubject(markerKey)} has assetSupportVersion ` +
        `${marker.assetSupportVersion}, but this cdkd only understands up to ` +
        `${ASSET_SUPPORT_VERSION}. Upgrade cdkd to deploy in this region.`,
      'UNSUPPORTED_BOOTSTRAP_MARKER_VERSION'
    );
  }
  if (
    typeof marker.assetBucket !== 'string' ||
    marker.assetBucket.length === 0 ||
    typeof marker.containerRepo !== 'string' ||
    marker.containerRepo.length === 0 ||
    typeof marker.assetSupportVersion !== 'number'
  ) {
    throw new CdkdError(
      `${markerSubject(markerKey)} in the state bucket is malformed ` +
        `(missing assetBucket / containerRepo / assetSupportVersion). ` +
        `Re-run ${proseQuoted(cdkdRemedy('cdkd bootstrap'))} for this region to rewrite it.`,
      'INVALID_BOOTSTRAP_MARKER'
    );
  }
  // The marker body is attacker-writable and these names are used to delete: enforce the name
  // rules.
  if (
    !ASSET_BUCKET_NAME_PATTERN.test(marker.assetBucket) ||
    !isValidContainerRepoName(marker.containerRepo)
  ) {
    throw new CdkdError(
      `${markerSubject(markerKey)} in the state bucket is malformed ` +
        `(its asset bucket or container repository name is not a valid name). ` +
        `Re-run ${proseQuoted(cdkdRemedy('cdkd bootstrap'))} for this region to rewrite it.`,
      'INVALID_BOOTSTRAP_MARKER'
    );
  }
  return {
    assetBucket: marker.assetBucket,
    containerRepo: marker.containerRepo,
    assetSupportVersion: marker.assetSupportVersion,
    createdAt: typeof marker.createdAt === 'string' ? marker.createdAt : '',
    ...(marker.noEchoMacKeyChecked === true && { noEchoMacKeyChecked: true }),
    ...(marker.assetBucketTagged === true && { assetBucketTagged: true }),
    ...(marker.containerRepoTagged === true && { containerRepoTagged: true }),
  };
}
