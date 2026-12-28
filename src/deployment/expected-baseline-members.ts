/**
 * Member-level seeding inside a property that holds a secret: only a plain object's members whose
 * own value is secret-free and list-free on every side keep the recorded value; every secret
 * position keeps AWS's read, which the caller's redaction then masks.
 */
import type { PropertyDrift } from '../analyzer/drift-calculator.js';
import { verbatimEchoDriftKeys } from '../analyzer/drift-verbatim-paths.js';
import { revertPathSegments } from '../cli/commands/drift/redaction.js';
import type { ResourceState } from '../types/state.js';
import { hasOwnKey } from '../utils/own-keys.js';
import { recordedSecrecyOf } from './secret-redaction/recorded-secrecy.js';

type Bag = Record<string, unknown>;

const isPlainRecord = (value: unknown): value is Bag =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Whether `key`'s value in `bag` cannot hold a secret or a list. */
function plainMember(bag: Bag, member: string): boolean {
  if (!hasOwnKey(bag, member)) return true;
  const value = bag[member];
  if (value !== null && typeof value === 'object') return false;
  return recordedSecrecyOf({ properties: bag }, { field: 'properties', key: member }) === 'clear';
}

/** The plain object at `segments` in `bag`, through plain objects only. */
function containerAt(bag: Bag, segments: readonly string[]): Bag | undefined {
  let node: unknown = bag;
  for (const segment of segments) {
    if (!isPlainRecord(node) || !hasOwnKey(node, segment)) return undefined;
    node = node[segment];
  }
  return isPlainRecord(node) ? node : undefined;
}

/** Whether a recorded secret coordinate lies on or under `path`, or above it. */
function underCoordinate(
  record: Pick<ResourceState, 'noEchoLeaves' | 'derivedSecretLeaves' | 'observedMaskedLeaves'>,
  path: readonly string[]
): boolean {
  return [record.noEchoLeaves, record.derivedSecretLeaves, record.observedMaskedLeaves].some(
    (leaves) =>
      Array.isArray(leaves) &&
      leaves.some(
        (leaf) =>
          Array.isArray(leaf) &&
          leaf.slice(0, path.length).every((segment, i) => segment === path[i])
      )
  );
}

/**
 * Seeds the members under `key` the changes name from `source` (the earlier baseline, else the
 * declared properties); answers whether any member was written.
 */
export function seedPlainMembers(
  baseline: Bag,
  record: ResourceState,
  read: Bag,
  source: Bag,
  key: string,
  changes: readonly PropertyDrift[]
): boolean {
  if (key === 'Tags' || verbatimEchoDriftKeys(record.resourceType).includes(key)) return false;
  for (const fingerprints of [
    record.maskedPropertyFingerprints,
    record.maskedPropertyInputFingerprints,
  ]) {
    if (isPlainRecord(fingerprints) && hasOwnKey(fingerprints, key)) return false;
  }
  let wrote = false;
  for (const change of changes) {
    const segments = revertPathSegments(change.path);
    if (segments.length < 2 || segments[0] !== key) continue;
    if (!segments.every((segment): segment is string => typeof segment === 'string')) continue;
    const parents = [baseline, source, read].map((bag) => containerAt(bag, segments.slice(0, -1)));
    const [held, from, live] = parents;
    const member = segments.at(-1) as string;
    if (held === undefined || from === undefined || live === undefined) continue;
    if (!hasOwnKey(from, member) && !hasOwnKey(live, member)) continue;
    if (!plainMember(from, member) || !plainMember(live, member)) continue;
    if (underCoordinate(record, segments as string[])) continue;
    if (hasOwnKey(from, member)) held[member] = from[member];
    else delete held[member];
    wrote = true;
  }
  return wrote;
}

/** AWS returned the object without the member, so it holds no secret there. */
export function isMemberLacking(read: unknown, leaf: unknown): boolean {
  if (!Array.isArray(leaf) || leaf.length < 2) return false;
  let at = read;
  for (const [i, segment] of (leaf as unknown[]).entries()) {
    if (typeof segment !== 'string' || !isPlainRecord(at)) return false;
    if (!hasOwnKey(at, segment)) return i === leaf.length - 1;
    at = at[segment];
  }
  return false;
}
