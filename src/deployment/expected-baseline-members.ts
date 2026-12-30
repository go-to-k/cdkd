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
import { coerceCfnBoolean } from '../provisioning/config-shape.js';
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

function sameMembers(a: Bag, b: Bag): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => hasOwnKey(b, key));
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

/** The declared container at `path`'s parent, or an empty one. */
function declaredAt(record: Pick<ResourceState, 'properties'>, path: readonly string[]): Bag {
  return containerAt(record.properties ?? {}, path.slice(0, -1)) ?? {};
}

/** A recorded secret under `key` whose container AWS no longer returns there may have moved. */
function movedCoordinate(record: ResourceState, key: string, read: Bag): boolean {
  return [record.noEchoLeaves, record.derivedSecretLeaves, record.observedMaskedLeaves].some(
    (leaves) =>
      Array.isArray(leaves) &&
      leaves.some(
        (leaf) =>
          Array.isArray(leaf) && leaf[0] === key && nodeAt(read, leaf.slice(0, -1)) === undefined
      )
  );
}

/** The object or list at `segments` in `bag`, through objects and lists. */
function nodeAt(bag: Bag, segments: readonly unknown[]): object | undefined {
  let node: unknown = bag;
  for (const segment of segments) {
    if (node === null || typeof node !== 'object') return undefined;
    const container = node as Record<string, unknown>;
    if (!(typeof segment === 'string' || typeof segment === 'number')) return undefined;
    if (!Object.hasOwn(container, segment)) return undefined;
    node = container[segment];
  }
  return node !== null && typeof node === 'object' ? node : undefined;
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

/** Tags hold secrets by value, so only a true/false member of a tag keeps the recorded one. */
function seedTagFlags(baseline: Bag, source: Bag, declared: Bag): boolean {
  const tagOf = (bag: Bag, key: unknown): Bag => {
    const tags: unknown = bag['Tags'];
    const found: unknown = Array.isArray(tags)
      ? tags.find((tag) => isPlainRecord(tag) && tag['Key'] === key)
      : undefined;
    return isPlainRecord(found) ? found : {};
  };
  let wrote = false;
  const tags: unknown = baseline['Tags'];
  for (const tag of Array.isArray(tags) ? (tags as unknown[]) : []) {
    if (!isPlainRecord(tag) || typeof tag['Key'] !== 'string') continue;
    for (const [member, live] of Object.entries(tag)) {
      if (typeof live !== 'boolean') continue;
      const [held, wanted] = [source, declared].map((bag) => tagOf(bag, tag['Key'])[member]);
      const recorded = coerceCfnBoolean(held ?? wanted);
      if (recorded === undefined || recorded === live) continue;
      tag[member] = recorded;
      wrote = true;
    }
  }
  return wrote;
}

/**
 * Seeds the members under `key` the changes name from `source` (the earlier baseline, else the
 * declared properties); answers whether any member was written and how many changes were not.
 */
export function seedPlainMembers(
  baseline: Bag,
  record: ResourceState,
  read: Bag,
  source: Bag,
  key: string,
  changes: readonly PropertyDrift[]
): { wrote: boolean; skipped: number } {
  const none = { wrote: false, skipped: changes.length };
  const verbatim = verbatimEchoDriftKeys(record.resourceType).map((path) => path.split('.')[0]);
  if (key === 'Tags') {
    return { ...none, wrote: seedTagFlags(baseline, source, record.properties ?? {}) };
  }
  if (verbatim.includes(key)) return none;
  for (const fingerprints of [
    record.maskedPropertyFingerprints,
    record.maskedPropertyInputFingerprints,
  ]) {
    if (isPlainRecord(fingerprints) && hasOwnKey(fingerprints, key)) return none;
  }
  if (movedCoordinate(record, key, read)) return none;
  let wrote = false;
  let skipped = 0;
  for (const change of changes) {
    const segments = change.keys ?? revertPathSegments(change.path);
    if (segments.length < 2 || segments[0] !== key) {
      skipped++;
      continue;
    }
    if (!segments.every((segment): segment is string => typeof segment === 'string')) {
      skipped++;
      continue;
    }
    const parents = [baseline, source, read].map((bag) => containerAt(bag, segments.slice(0, -1)));
    const [held, from, live] = parents;
    const member = segments.at(-1) as string;
    if (held === undefined || from === undefined || live === undefined) {
      skipped++;
      continue;
    }
    // A member set that changed may hide a secret moved onto another member: keep the read there.
    if (!sameMembers(from, live) || !hasOwnKey(from, member)) {
      skipped++;
      continue;
    }
    if (
      !plainMember(from, member) ||
      !plainMember(live, member) ||
      !plainMember(declaredAt(record, segments), member)
    ) {
      skipped++;
      continue;
    }
    if (underCoordinate(record, segments as string[])) {
      skipped++;
      continue;
    }
    held[member] = from[member];
    wrote = true;
  }
  return { wrote, skipped };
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
