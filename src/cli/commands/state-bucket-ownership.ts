import { ListObjectVersionsCommand, type S3Client } from '@aws-sdk/client-s3';
import { CdkdError, normalizeAwsError } from '../../utils/error-handler.js';
import { LISTING_ENCODING_TYPE, decodeListingKey } from '../../utils/s3-listing-keys.js';
import { mergeBucketTag, readBucketTags, type TagWrite } from '../../utils/bucket-tags.js';
import { cdkdRemedy, pasteableCommand, proseQuoted } from '../../utils/pasteable-command.js';
import { displayIdent, safeMsg } from '../../utils/display-safe.js';
import { getLogger } from '../../utils/logger.js';
import {
  createTokenLedgerKey,
  deploymentEventsIndexKey,
  deploymentEventsKey,
  exportIndexKey,
  gcMarkerKey,
  legacyStateKey,
  lockKey,
  migrateTmpKey,
  refactorMarkerKey,
  registryMarkerKey,
  retainedKey,
  rollbackJournalKey,
  stackInstanceKey,
  stateKey,
} from '../../state/state-key-layout.js';
import { CUSTOM_RESOURCE_RESPONSE_PREFIX, DEFAULT_STATE_PREFIX } from '../../state/state-prefix.js';
import { getBootstrapMarkerKey } from '../../assets/asset-storage/marker.js';
import { getResponseKey } from '../../provisioning/providers/custom-resource/response.js';
import { isSignalKey } from '../../provisioning/wait-condition-signal-store.js';
import { listKeysForRefusal } from './state-file-keys.js';

export const ADOPT_EXISTING_STATE_BUCKET_FLAG = '--adopt-existing-state-bucket';
export const INCLUDE_FOREIGN_OBJECTS_FLAG = '--include-foreign-objects';
export const STATE_BUCKET_OWNERSHIP_TAG = { Key: 'cdkd:state-bucket', Value: 'true' } as const;

/** Placeholders the key builders are called with; each becomes a capture in the shape's pattern. */
const T = { prefix: 'x0prefix0x', stack: 'x0stack0x', region: 'x0region0x', name: 'x0name0x' };

/**
 * `stack`: `<prefix>/<stack>/…`, proving that stack. `prefix`: a file of the prefix itself.
 * `root`: a namespace cdkd writes whatever the prefix. A `legacy` shape is too generic to prove
 * anything: it is cdkd's only under the default prefix or one another key proves.
 */
interface KeyShape {
  readonly name: string;
  readonly scope: 'stack' | 'prefix' | 'root';
  readonly legacy?: boolean;
  readonly template?: string;
  readonly test?: (key: string) => boolean;
}

/** Every key shape cdkd writes into a state bucket, from the writers' own key builders. */
export const STATE_BUCKET_KEY_SHAPES: readonly KeyShape[] = [
  { name: 'state', scope: 'stack', template: stateKey(T.prefix, T.stack, T.region) },
  {
    name: 'legacy state',
    scope: 'stack',
    legacy: true,
    template: legacyStateKey(T.prefix, T.stack),
  },
  {
    name: 'rollback journal',
    scope: 'stack',
    template: rollbackJournalKey(T.prefix, T.stack, T.region),
  },
  {
    name: 'stack instance',
    scope: 'stack',
    template: stackInstanceKey(T.prefix, T.stack, T.region),
  },
  {
    name: 'create tokens',
    scope: 'stack',
    template: createTokenLedgerKey(T.prefix, T.stack, T.region),
  },
  { name: 'retained', scope: 'stack', template: retainedKey(T.prefix, T.stack, T.region) },
  { name: 'lock', scope: 'stack', template: lockKey(T.prefix, T.stack, T.region) },
  {
    name: 'legacy lock',
    scope: 'stack',
    legacy: true,
    template: lockKey(T.prefix, T.stack, undefined),
  },
  {
    name: 'deployment events',
    scope: 'stack',
    template: deploymentEventsKey(T.prefix, T.stack, T.region, T.name),
  },
  {
    name: 'deployment events index',
    scope: 'stack',
    template: deploymentEventsIndexKey(T.prefix, T.stack, T.region),
  },
  { name: 'refactor marker', scope: 'prefix', template: refactorMarkerKey(T.prefix) },
  { name: 'exports index', scope: 'prefix', template: exportIndexKey(T.prefix, T.region) },
  { name: 'registry marker', scope: 'root', template: registryMarkerKey(T.stack, T.region) },
  { name: 'gc marker', scope: 'root', template: gcMarkerKey(T.region) },
  { name: 'bootstrap marker', scope: 'root', template: getBootstrapMarkerKey(T.region) },
  {
    name: 'custom-resource response',
    scope: 'root',
    template: getResponseKey.call(
      { responsePrefix: CUSTOM_RESOURCE_RESPONSE_PREFIX } as never,
      T.name
    ),
  },
  { name: 'migrate template', scope: 'root', template: migrateTmpKey(T.stack, T.name, T.name) },
  { name: 'wait condition signal', scope: 'root', test: isSignalKey },
];

/** Raw region spellings reach some keys: compare case-insensitively. */
const REGION_PATTERN = '(?:[A-Za-z]{2}|[Ee][Uu][Ss][Cc])(?:-[A-Za-z]+)+-\\d+';

interface CompiledShape {
  readonly shape: KeyShape;
  readonly match: (key: string) => { prefix?: string; stack?: string } | undefined;
}

function compile(shape: KeyShape): CompiledShape {
  if (shape.test !== undefined) {
    const test = shape.test;
    return { shape, match: (key) => (test(key) ? {} : undefined) };
  }
  let source = shape.template!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // The prefix may be empty or nested, so it ends at the last match the rest of the key allows.
  source = source
    .replace(T.prefix, '(?<prefix>.*)')
    .replace(T.stack, '(?<stack>[^/]+)')
    .replaceAll(T.region, REGION_PATTERN)
    .replaceAll(T.name, '[^/]+');
  const re = new RegExp(`^${source}$`);
  return {
    shape,
    match: (key) => {
      const m = re.exec(key);
      if (!m) return undefined;
      return {
        ...(m.groups?.['prefix'] !== undefined && { prefix: m.groups['prefix'] }),
        ...(m.groups?.['stack'] !== undefined && { stack: m.groups['stack'] }),
      };
    },
  };
}

const COMPILED = STATE_BUCKET_KEY_SHAPES.map(compile);
const LEGACY_SHAPE_NAMES = new Set(
  STATE_BUCKET_KEY_SHAPES.filter((s) => s.legacy === true).map((s) => s.name)
);

/** The shape a key has, if any (exported for the writer ratchet). */
export function stateBucketKeyShape(
  key: string
): { name: string; prefix?: string; stack?: string } | undefined {
  for (const c of COMPILED) {
    const m = c.match(key);
    if (m) return { name: c.shape.name, ...m };
  }
  return undefined;
}

/**
 * Which keys are cdkd's, given the whole listing. A key is cdkd's when it has a cdkd key shape,
 * or lies under `<prefix>/<stack>/` for a stack another key proves (layouts earlier releases
 * wrote for that stack). A legacy shape counts only under a proven prefix: the default, the one
 * the command was given (`--state-prefix`), or one another key proves.
 */
class StateBucketKeyClassifier {
  private readonly prefixes = new Set<string>([DEFAULT_STATE_PREFIX]);
  private readonly stacks = new Set<string>();

  constructor(keys: readonly string[], statePrefix?: string) {
    if (statePrefix !== undefined) this.prefixes.add(statePrefix);
    const legacy: { prefix: string; stack: string }[] = [];
    for (const key of keys) {
      for (const c of COMPILED) {
        const m = c.match(key);
        if (!m || c.shape.scope === 'root' || m.prefix === undefined) continue;
        if (c.shape.legacy) {
          if (m.stack !== undefined) legacy.push({ prefix: m.prefix, stack: m.stack });
          continue;
        }
        this.prefixes.add(m.prefix);
        if (m.stack !== undefined) this.stacks.add(`${m.prefix}/${m.stack}/`);
      }
    }
    for (const l of legacy) {
      if (this.prefixes.has(l.prefix)) this.stacks.add(`${l.prefix}/${l.stack}/`);
    }
  }

  foreign(keys: readonly string[]): string[] {
    return keys.filter((key) => !this.owned(key));
  }

  private owned(key: string): boolean {
    for (const c of COMPILED) {
      const m = c.match(key);
      if (!m) continue;
      if (!c.shape.legacy) return true;
      if (m.prefix !== undefined && this.prefixes.has(m.prefix)) return true;
    }
    for (const stack of this.stacks) if (key.startsWith(stack)) return true;
    return false;
  }
}

/** The versions (one entry each) cdkd did not write. */
export function foreignStateBucketKeys(keys: readonly string[], statePrefix?: string): string[] {
  return new StateBucketKeyClassifier(keys, statePrefix).foreign(keys);
}

/**
 * Every stored version's key, one entry per version (works on an unversioned bucket too): a
 * noncurrent version is data a teardown deletes, and may be the only trace of a stack. Delete
 * markers hold no data and are left out.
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
  const base = `cdkd-state-${accountId}`;
  return (
    name === base ||
    (name.startsWith(`${base}-`) &&
      new RegExp(`^${REGION_PATTERN}$`).test(name.slice(base.length + 1)))
  );
}

const MAX_PREFIX_LINES = 10;

/**
 * What a refusal shows before an operator passes an override: the totals, a count per top-level
 * prefix, the first keys, and the `aws` commands that list all of them. The commands come last,
 * so nothing is pasted along with them.
 */
function describeForeign(
  bucket: string,
  foreign: readonly string[]
): { head: string; tail: string } {
  const byTop = new Map<string, number>();
  for (const key of foreign) {
    const slash = key.indexOf('/');
    const top = slash === -1 ? '' : key.slice(0, slash + 1);
    byTop.set(top, (byTop.get(top) ?? 0) + 1);
  }
  const tops = [...byTop.entries()].sort((a, b) => b[1] - a[1]);
  const shown = tops.slice(0, MAX_PREFIX_LINES);
  const perPrefix = shown
    .map(([top, n]) => `  ${top === '' ? '(bucket root)' : displayIdent(top)} ${n}`)
    .join('\n');
  const more =
    tops.length > shown.length ? `\n  (and ${tops.length - shown.length} more prefixes)` : '';
  const uniqueKeys = new Set(foreign).size;
  const head =
    `${foreign.length} version(s) of ${uniqueKeys} object(s) cdkd did not write, by top-level ` +
    `prefix:\n${perPrefix}${more}\nThe first of them:\n${listKeysForRefusal([...new Set(foreign)])}`;
  const listAll =
    shown.some(([top]) => top === '') || tops.length > shown.length
      ? [
          pasteableCommand('aws s3api list-object-versions', [
            { flag: '--bucket', value: bucket, hole: 'bucket' },
            { literal: '--query' },
            { literal: "'Versions[].[Key,VersionId]'" },
            { literal: '--output' },
            { literal: 'text' },
          ]).command,
        ]
      : shown.map(
          ([top]) =>
            pasteableCommand('aws s3api list-object-versions', [
              { flag: '--bucket', value: bucket, hole: 'bucket' },
              { flag: '--prefix', value: top, hole: 'prefix' },
              { literal: '--query' },
              { literal: "'Versions[].[Key,VersionId]'" },
              { literal: '--output' },
              { literal: 'text' },
            ]).command
        );
  return {
    head,
    tail: `\nList every version under them with:\n${listAll.map((c) => `  ${c}`).join('\n')}`,
  };
}

/**
 * A legacy-shaped key is cdkd's once its prefix is given, and the only other override deletes it:
 * name each such prefix with the flag that proves it.
 */
function legacyPrefixHint(foreign: readonly string[]): string {
  const prefixes = new Set<string>();
  for (const key of foreign) {
    const shape = stateBucketKeyShape(key);
    if (shape?.prefix !== undefined && LEGACY_SHAPE_NAMES.has(shape.name)) {
      prefixes.add(shape.prefix);
    }
  }
  if (prefixes.size === 0) return '';
  const all = [...prefixes].sort();
  const shown = all.slice(0, MAX_PREFIX_LINES);
  const lines = shown.map(
    (p) =>
      `  if ${p === '' ? 'the empty prefix' : displayIdent(p)} is your state prefix, re-run with ` +
      // `''` is a real key space; any other value the paste gate withholds becomes a hole.
      (p === ''
        ? "--state-prefix ''"
        : pasteableCommand('--state-prefix', [{ value: p, hole: 'prefix' }]).command)
  );
  if (all.length > shown.length) lines.push(`  (and ${all.length - shown.length} more prefixes)`);
  return `\nSome of them have the layout of an older cdkd state file:\n${lines.join('\n')}`;
}

/**
 * A teardown deletes every version in the bucket; refuse when any of them is not cdkd's, unless
 * the operator asked to delete those too. The returned predicate re-checks each page while the
 * bucket is emptied, against what this listing proved (a key that appears later proves nothing).
 */
export async function assertStateBucketHoldsOnlyCdkdObjects(args: {
  s3: Pick<S3Client, 'send'>;
  bucket: string;
  accountId: string;
  /** What the refusal stops, e.g. `--include-state-bucket`. */
  action: string;
  remedy: string;
  /** `--include-foreign-objects`: delete them too. */
  includeForeign?: boolean;
  /** The `--state-prefix` the command was given: legacy files under it are cdkd's. */
  statePrefix?: string;
}): Promise<(keys: readonly string[]) => void> {
  const keys = await listStateBucketKeys(args.s3, args.bucket, args.accountId);
  const classifier = new StateBucketKeyClassifier(keys, args.statePrefix);
  const foreign = classifier.foreign(keys);
  const refuse = (found: readonly string[]): CdkdError => {
    const { head, tail } = describeForeign(args.bucket, found);
    return new CdkdError(
      `State bucket ${displayIdent(args.bucket)} holds ${head}\n` +
        `Refusing ${args.action}: it deletes every object and version in the bucket. ` +
        `${args.remedy} To delete them as well, re-run with ${INCLUDE_FOREIGN_OBJECTS_FLAG}.` +
        legacyPrefixHint(found) +
        tail,
      'STATE_BUCKET_HOLDS_FOREIGN_OBJECTS'
    );
  };
  const warnDeleting = (found: readonly string[], when: string): void => {
    const lines = `${INCLUDE_FOREIGN_OBJECTS_FLAG}: deleting${when} ${describeForeign(args.bucket, found).head}`;
    for (const line of lines.split('\n')) getLogger().warn(safeMsg`${line}`);
  };
  if (args.includeForeign === true) {
    if (foreign.length > 0) warnDeleting(foreign, '');
    // Still deleted, as asked, but never unshown: objects that appear while emptying are named.
    const known = new Set(foreign);
    return (page: readonly string[]) => {
      const late = classifier.foreign(page).filter((k) => !known.has(k));
      if (late.length > 0) warnDeleting(late, ' (appeared while emptying)');
    };
  }
  if (foreign.length > 0) throw refuse(foreign);
  return (page: readonly string[]) => {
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
  /** The `--state-prefix` the command was given: legacy files under it are cdkd's. */
  statePrefix?: string;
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
  // Every version: a stack whose state was destroyed may be proven only by noncurrent ones.
  const foreign = foreignStateBucketKeys(
    await listStateBucketKeys(args.s3, args.bucket, args.accountId),
    args.statePrefix
  );
  if (foreign.length === 0) return 'cdkd-objects-only';
  if (args.adopt) return 'flag';
  const { head, tail } = describeForeign(args.bucket, foreign);
  throw new CdkdError(
    `State bucket ${displayIdent(args.bucket)} already exists and holds ${head}\n` +
      `Refusing ${args.change} on it: that replaces the bucket's policy, versioning or ` +
      `encryption for every object in it. Use a bucket of its own for cdkd state, or, if this ` +
      `bucket is meant to be cdkd's, re-run with ${ADOPT_EXISTING_STATE_BUCKET_FLAG} ` +
      `(cdkd then tags it as its own).` +
      legacyPrefixHint(foreign) +
      tail,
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

/** `--force` or `--state-kms-key-id` tags an existing bucket; a plain re-run does not. */
export function stateBucketTagWarning(bucket: string, reason: string): string {
  return (
    `Could not tag the state bucket ${displayIdent(bucket)} with ` +
    `${STATE_BUCKET_OWNERSHIP_TAG.Key}=${STATE_BUCKET_OWNERSHIP_TAG.Value} (${reason}). ` +
    `Re-run ${proseQuoted(cdkdRemedy('cdkd bootstrap', '--force'))} with s3:GetBucketTagging and ` +
    `s3:PutBucketTagging to add it.`
  );
}
