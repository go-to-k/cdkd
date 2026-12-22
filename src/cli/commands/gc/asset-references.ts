import type { BootstrapMarker } from '../../../assets/asset-storage.js';
import { PARTITION_TABLE } from '../../../utils/aws-partition.js';
import { ecrRegistryHostPattern } from '../../../utils/ecr-uri.js';
import { escapeRegExp } from '../../../utils/regexp.js';

export interface AssetReferences {
  s3Keys: Set<string>;
  imageTags: Set<string>;
  imageDigests: Set<string>;
}

const KEY_TERMINATORS = '[^\\s"\'?]';

/**
 * A suffix removed from PARTITION_TABLE must be added here, or gc deletes assets that state still
 * references.
 */
const GC_EXTRA_URL_SUFFIXES: readonly string[] = [];

/**
 * Match every partition's suffix, not the caller's: state files span regions, and a miss deletes
 * live assets.
 */
const AWS_URL_SUFFIXES = [
  ...new Set([...PARTITION_TABLE.map((row) => row.urlSuffix), ...GC_EXTRA_URL_SUFFIXES]),
];

function caseFoldLiteral(literal: string): string {
  return escapeRegExp(literal).replace(
    /[A-Za-z]/g,
    (ch) => `[${ch.toLowerCase()}${ch.toUpperCase()}]`
  );
}

/** Must stay non-capturing: the matchers read results by group index. */
function buildUrlSuffixAlternation(spellSuffix: (suffix: string) => string): string {
  return `(?:${[...AWS_URL_SUFFIXES]
    .sort((a, b) => b.length - a.length)
    .map(spellSuffix)
    .join('|')})`;
}

const URL_SUFFIX_ALTERNATION = buildUrlSuffixAlternation(escapeRegExp);

const URL_SUFFIX_ALTERNATION_CASE_FOLDED = buildUrlSuffixAlternation(caseFoldLiteral);

const S3_SEGMENT_CASE_FOLDED = caseFoldLiteral('s3');

const HTTPS_SCHEME_CASE_FOLDED = caseFoldLiteral('https');

/**
 * A missing registry form deletes live images. `on.aws` is ECR-only: keep it out of the S3
 * suffixes.
 */
const ECR_REGISTRY_HOST = ecrRegistryHostPattern({
  accountId: '\\d{12}',
  region: '[a-z0-9-]+',
  partitionUrlSuffix: URL_SUFFIX_ALTERNATION,
});

/**
 * Name-independent pass: URL captures can run together (e.g. comma-joined URIs) and miss both
 * keys.
 */
const CONTENT_HASH_KEY_RE = /\b[0-9a-f]{64}\.[A-Za-z0-9]+\b/g;

/** Fn::Base64 UserData in state can hold long-lived asset references. */
function tryDecodeBase64Text(value: string): string | null {
  if (value.length < 24 || value.length % 4 !== 0) return null;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return null;
  try {
    const decoded = Buffer.from(value, 'base64').toString('utf8');
    // eslint-disable-next-line no-control-regex
    if (/[\x00-\x08\x0e-\x1f\ufffd]/.test(decoded)) return null;
    return decoded;
  } catch {
    return null;
  }
}

function buildReferenceExtractors(marker: BootstrapMarker): {
  extractFromString: (value: string, refs: AssetReferences) => void;
} {
  const bucketExact = escapeRegExp(marker.assetBucket);
  const bucketFolded = caseFoldLiteral(marker.assetBucket);
  const repo = escapeRegExp(marker.containerRepo);
  // No `i` flag: keys and s3:// or path-style buckets are case-sensitive; schemes and hosts are
  // not.
  const s3UriRe = new RegExp(
    `${S3_SEGMENT_CASE_FOLDED}://${bucketExact}/(${KEY_TERMINATORS}+)`,
    'g'
  );
  const virtualHostedRe = new RegExp(
    `${HTTPS_SCHEME_CASE_FOLDED}://${bucketFolded}\\.${S3_SEGMENT_CASE_FOLDED}[^/\\s]*\\.` +
      `${URL_SUFFIX_ALTERNATION_CASE_FOLDED}/(${KEY_TERMINATORS}+)`,
    'g'
  );
  const pathStyleRe = new RegExp(
    `${HTTPS_SCHEME_CASE_FOLDED}://${S3_SEGMENT_CASE_FOLDED}[^/\\s]*\\.` +
      `${URL_SUFFIX_ALTERNATION_CASE_FOLDED}/${bucketExact}/(${KEY_TERMINATORS}+)`,
    'g'
  );
  // `i` because hosts are case-insensitive; a missed reference deletes a live image.
  const ecrRe = new RegExp(
    `${ECR_REGISTRY_HOST}/${repo}` +
      `(?::([A-Za-z0-9_][A-Za-z0-9._-]{0,127}))?(?:@(sha256:[0-9a-f]{64}))?`,
    'gi'
  );

  const extractOnce = (value: string, refs: AssetReferences): void => {
    for (const re of [s3UriRe, virtualHostedRe, pathStyleRe]) {
      for (const match of value.matchAll(re)) {
        if (match[1]) refs.s3Keys.add(match[1]);
      }
    }
    for (const match of value.matchAll(ecrRe)) {
      // Lower-case the digest (ECR reports lower-case); keep the tag verbatim (tags are
      // case-sensitive).
      if (match[1]) refs.imageTags.add(match[1]);
      if (match[2]) refs.imageDigests.add(match[2].toLowerCase());
    }
    for (const match of value.matchAll(CONTENT_HASH_KEY_RE)) {
      refs.s3Keys.add(match[0]);
    }
  };

  return {
    extractFromString(value: string, refs: AssetReferences): void {
      extractOnce(value, refs);
      const decoded = tryDecodeBase64Text(value);
      if (decoded !== null) {
        extractOnce(decoded, refs);
      }
    },
  };
}

/**
 * Whether a state-bucket object names any of `names`, in any case and inside a base64 string too,
 * as gc's matchers read them. Over-matching only refuses a teardown `--force` can still run.
 */
export function mentionsAssetStorage(body: string, names: string[]): boolean {
  const needles = names.map((n) => n.toLowerCase());
  const hit = (text: string): boolean => {
    const lower = text.toLowerCase();
    return needles.some((n) => lower.includes(n));
  };
  if (hit(body)) return true;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return false;
  }
  const walk = (value: unknown): boolean => {
    if (typeof value === 'string') {
      const decoded = tryDecodeBase64Text(value);
      return decoded !== null && hit(decoded);
    }
    if (value !== null && typeof value === 'object') {
      return Object.values(value as Record<string, unknown>).some(walk);
    }
    return false;
  };
  return walk(parsed);
}

/** Walk the whole state document: over-collecting only keeps more. */
export function collectAssetReferences(
  stateDocument: unknown,
  marker: BootstrapMarker,
  refs: AssetReferences
): void {
  const { extractFromString } = buildReferenceExtractors(marker);

  const walk = (value: unknown): void => {
    if (typeof value === 'string') {
      extractFromString(value, refs);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    if (value !== null && typeof value === 'object') {
      const record = value as Record<string, unknown>;
      // Collect every sibling of the bucket name: an extra key is harmless, a missed one deletes a
      // live asset.
      const values = Object.values(record);
      if (values.some((v) => v === marker.assetBucket)) {
        for (const v of values) {
          if (typeof v === 'string' && v !== marker.assetBucket) {
            refs.s3Keys.add(v);
          }
        }
      }
      for (const item of values) walk(item);
    }
  };

  walk(stateDocument);
}
