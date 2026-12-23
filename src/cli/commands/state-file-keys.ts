import type { S3StateBackend } from '../../state/s3-state-backend.js';
import { STACK_REF_MAX_CODE_POINTS, displayIdent } from '../../utils/display-safe.js';
import { pasteableCommand } from '../../utils/pasteable-command.js';

export const STATE_FILE_SUFFIX = '/state.json';

import { DEFAULT_STATE_PREFIX } from '../../state/state-prefix.js';

export { DEFAULT_STATE_PREFIX };

export { CUSTOM_RESOURCE_RESPONSE_PREFIX } from '../../state/state-prefix.js';

/**
 * Must equal S3StateBackend's LEGACY_KEY_DEPTH - 1; a value import from that module breaks suites
 * that mock it.
 */
const LEGACY_SEGMENTS_UNDER_PREFIX = 1;

export const LOCK_FILE_SUFFIX = '/lock.json';

/**
 * `eusc` is the EU Sovereign Cloud prefix. Do not widen to {2,4}: stack names like `demo-app-1`
 * would read as regions.
 */
export const REGION_SEGMENT = /^(?:[a-z]{2}|eusc)(-[a-z]+)+-\d+$/;

/**
 * Scan the whole bucket: `--state-prefix` puts live state under any prefix, and a narrower scan
 * can lead to deleting live data.
 */
export async function listAllStateKeys(
  stateBackend: Pick<S3StateBackend, 'listRawKeys'>
): Promise<string[]> {
  const keys = await stateBackend.listRawKeys('');
  return keys.filter((k) => k.endsWith(STATE_FILE_SUFFIX));
}

/**
 * Objects cdkd keeps under a stack's prefix, by path below it (`deployments/` covers that
 * directory): true when it names assets a stack still needs. One a later replay reads properties
 * from (a rollback) must be true.
 */
export const STACK_OBJECT_ASSET_SOURCES: Readonly<Record<string, boolean>> = {
  'state.json': true,
  'rollback-journal.json': true,
  'retained.json': false,
  'stack-instance.json': false,
  'create-tokens.json': false,
  'lock.json': false,
  'deployments/': false,
};

/** The matching file-name suffix, or undefined when the key is not an asset-reference source. */
export function assetSourceSuffixOf(key: string): string | undefined {
  for (const [name, source] of Object.entries(STACK_OBJECT_ASSET_SOURCES)) {
    if (source && key.endsWith(`/${name}`)) return `/${name}`;
  }
  return undefined;
}

export interface ListedStateObject {
  key: string;
  etag?: string;
}

/**
 * What moved between two whole-bucket listings taken around a scan: asset-reference sources
 * added, removed or rewritten (ETag; an absent one counts as changed), and every lock held at
 * either end. A deploy or rollback can move an asset between a stack's state.json and its journal
 * only while locked, and only by rewriting state.json.
 */
export function unsettledDuringScan(
  before: ListedStateObject[],
  after: ListedStateObject[]
): { changed: string[]; locked: string[] } {
  const tags = (objects: ListedStateObject[]): Map<string, string | undefined> =>
    new Map(
      objects.filter((o) => assetSourceSuffixOf(o.key) !== undefined).map((o) => [o.key, o.etag])
    );
  const a = tags(before);
  const b = tags(after);
  const changed = new Set<string>();
  for (const [key, etag] of a) {
    if (!b.has(key) || etag === undefined || b.get(key) !== etag) changed.add(key);
  }
  for (const key of b.keys()) if (!a.has(key)) changed.add(key);
  const locked = new Set(
    [...before, ...after].map((o) => o.key).filter((k) => k.endsWith(LOCK_FILE_SUFFIX))
  );
  return { changed: [...changed], locked: [...locked] };
}

/** Up to `max` keys, one per line, then how many were left out. */
export function listKeysForRefusal(keys: string[], max = 10): string {
  const shown = keys
    .slice(0, max)
    .map((k) => `  - ${displayIdent(k, { maxCodePoints: STATE_KEY_MAX_CODE_POINTS })}`);
  if (keys.length > max) shown.push(`  (and ${keys.length - max} more)`);
  return shown.join('\n');
}

/** The `cdkd force-unlock` command for these lock keys, and what it cannot reach for a legacy key. */
export function forceUnlockHint(lockKeys: string[]): string {
  const regional = pasteableCommand('cdkd force-unlock', [
    { hole: 'stack' },
    { flag: '--stack-region', hole: 'region' },
  ]).command;
  const legacy = lockKeys.some(
    (k) => parseStateKey(k, LOCK_FILE_SUFFIX, DEFAULT_STATE_PREFIX).region === undefined
  );
  if (!legacy) return regional;
  return (
    `${regional}. A lock key with no region segment comes from an old cdkd layout: ` +
    `--stack-region does not reach it. Without the flag, force-unlock reaches it only while ` +
    `that stack's old-layout state.json exists, and then also releases the stack's lock in ` +
    `every region holding its state, so run it only once no deploy of the stack runs anywhere`
  );
}

export async function listAllLockKeys(
  stateBackend: Pick<S3StateBackend, 'listRawKeys'>
): Promise<string[]> {
  const keys = await stateBackend.listRawKeys('');
  return keys.filter((k) => k.endsWith(LOCK_FILE_SUFFIX));
}

export interface StateKeyParts {
  /** Raw; sanitise before rendering. */
  stack: string;
  region?: string;
}

export function parseStateKey(
  key: string,
  suffix: string = STATE_FILE_SUFFIX,
  knownPrefix?: string
): StateKeyParts {
  const body = key.slice(0, -suffix.length);

  const prefix = knownPrefix?.replace(/\/+$/, '');

  if (prefix !== undefined && prefix !== '' && key.startsWith(`${prefix}/`)) {
    const rest = body.slice(prefix.length + 1).split('/');
    if (rest.length === LEGACY_SEGMENTS_UNDER_PREFIX && rest[0]) return { stack: rest[0] };
    // Two segments may be a legacy key under a nested prefix, so `knownPrefix` cannot settle them.
  }

  const segments = body.split('/');
  const last = segments[segments.length - 1] ?? key;
  const secondLast = segments[segments.length - 2];
  // Also require non-empty: a double slash would otherwise yield an empty stack name.
  if (secondLast !== undefined && secondLast !== '' && REGION_SEGMENT.test(last)) {
    return { stack: secondLast, region: last };
  }
  return { stack: last };
}

/**
 * S3 keys are untrusted. Output is for display only; check isPasteableIdent before putting a value
 * in a command.
 */
export function describeStateKey(
  key: string,
  suffix: string = STATE_FILE_SUFFIX,
  knownPrefix?: string
): string {
  const { stack, region } = parseStateKey(key, suffix, knownPrefix);
  const name = displayIdent(stack, { maxCodePoints: STACK_REF_MAX_CODE_POINTS });
  return region === undefined ? name : `${name} (${displayIdent(region)})`;
}

export { isPasteableIdent } from '../../utils/display-safe.js';

export const STATE_KEY_MAX_CODE_POINTS = STACK_REF_MAX_CODE_POINTS + 64;
