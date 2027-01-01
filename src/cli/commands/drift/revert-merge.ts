import { mentionsDynamicReference } from '../../../deployment/secret-redaction/recorded-secrecy.js';
import type { PropertyDrift } from '../../../analyzer/drift-calculator.js';
import { hasOwnKey, ownValue, hasPlainPrototype } from '../../../utils/own-keys.js';
import {
  type RecordedSecretValues,
  isSingleDynamicReferenceToken as isWholeDynamicReference,
  liveMatchesUnresolvedTokenFrame,
  statusCodeKeyedListAt,
} from '../../../deployment/secret-redaction.js';
import { isTagListKey } from '../../../utils/tag-list-key.js';
import { pairedLiveItems, isTokenOrMaskLeaf, carriesTokenOrMask } from './revert-live-values.js';

export { isTagListKey };

export function isCfnTagList(value: unknown): value is Array<Record<string, unknown>> {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((t) => isPlainRecord(t) && typeof (t as { Key?: unknown }).Key === 'string')
  );
}

function tagKeys(tags: ReadonlyArray<Record<string, unknown>>): string[] {
  return tags.map((t) => t['Key'] as string);
}

/** ECS managed scaling breaks without `AmazonECSManaged`; AWS rejects writes of `aws:` keys. */
const SERVICE_MANAGED_TAG_KEYS: ReadonlySet<string> = new Set(['AmazonECSManaged']);

export function isServiceManagedTagKey(key: string): boolean {
  return SERVICE_MANAGED_TAG_KEYS.has(key) || key.startsWith('aws:');
}

export function mergeTagListForRevert(
  baselineTags: ReadonlyArray<Record<string, unknown>>,
  awsTags: ReadonlyArray<Record<string, unknown>>
): Array<Record<string, unknown>> {
  const baselineKeys = new Set(tagKeys(baselineTags));
  const seen = new Set<string>();
  const preserved = awsTags.filter((t) => {
    const key = t['Key'] as string;
    if (baselineKeys.has(key) || !isServiceManagedTagKey(key) || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return [...baselineTags, ...preserved];
}

/** Reserved keys only: a `*Tags` map can also hold what is no tag, such as claim mappings. */
export function mergeTagMapForRevert(
  baselineTags: Readonly<Record<string, unknown>>,
  awsTags: Readonly<Record<string, unknown>>
): Record<string, unknown> {
  const preserved = Object.entries(awsTags).filter(
    ([key]) => key.startsWith('aws:') && !hasOwnKey(baselineTags, key)
  );
  return { ...baselineTags, ...Object.fromEntries(preserved) };
}

export function findRevertPreservedTagKeys(
  drifts: readonly PropertyDrift[],
  desiredProperties: Record<string, unknown>,
  awsProperties: Record<string, unknown>
): string[] {
  const preserved = new Set<string>();
  const driftedTopLevelKeys = new Set<string>();
  for (const d of drifts) {
    const topLevelKey = d.path.split('.', 1)[0];
    if (topLevelKey) driftedTopLevelKeys.add(topLevelKey);
  }

  for (const key of driftedTopLevelKeys) {
    if (!hasOwnKey(desiredProperties, key)) continue;
    if (!isTagListKey(key)) continue;
    const desiredValue = desiredProperties[key];
    const awsValue = ownValue(awsProperties, key);
    if (isPlainRecord(desiredValue) && isPlainRecord(awsValue)) {
      const merged = mergeTagMapForRevert(desiredValue, awsValue);
      for (const tagKey of Object.keys(merged)) {
        if (!hasOwnKey(desiredValue, tagKey)) preserved.add(`${key}.${tagKey}`);
      }
      continue;
    }
    const baselineIsTagList =
      isCfnTagList(desiredValue) || (Array.isArray(desiredValue) && desiredValue.length === 0);
    if (!baselineIsTagList || !isCfnTagList(awsValue)) continue;
    const baselineKeys = new Set(tagKeys(desiredValue as Array<Record<string, unknown>>));
    for (const tagKey of tagKeys(awsValue)) {
      if (!baselineKeys.has(tagKey) && isServiceManagedTagKey(tagKey)) {
        preserved.add(`${key}.${tagKey}`);
      }
    }
  }

  return [...preserved].sort();
}

export function findRevertUnbaselinedAwsKeys(
  drifts: readonly PropertyDrift[],
  desiredProperties: Record<string, unknown>,
  awsProperties: Record<string, unknown>,
  verbatimKeys: readonly string[] = [],
  keepsListEntries = true
): string[] {
  const missing = new Set<string>();
  const driftedTopLevelKeys = new Set<string>();
  for (const d of drifts) {
    const topLevelKey = d.path.split('.', 1)[0];
    if (topLevelKey) driftedTopLevelKeys.add(topLevelKey);
  }

  for (const key of driftedTopLevelKeys) {
    if (!hasOwnKey(desiredProperties, key)) continue;
    if (verbatimKeys.includes(key)) continue;
    collectMissingPaths(
      ownValue(awsProperties, key),
      desiredProperties[key],
      key,
      missing,
      isTagListKey(key) ? isServiceManagedTagKey : undefined,
      keepsListEntries
    );
  }

  return [...missing]
    .filter((path) => !verbatimKeys.some((key) => path.startsWith(`${key}.`)))
    .sort();
}

function collectMissingPaths(
  awsValue: unknown,
  desiredValue: unknown,
  path: string,
  out: Set<string>,
  isPreservedKey?: (key: string) => boolean,
  keepsListEntries = true
): void {
  if (!keepsListEntries && Array.isArray(desiredValue)) return;
  if (isKeyedList(awsValue)) {
    const desiredIsEmptyArray = Array.isArray(desiredValue) && desiredValue.length === 0;
    if (!isKeyedList(desiredValue) && !desiredIsEmptyArray) {
      if (desiredValue === undefined) out.add(path);
      return;
    }
    const desiredKeys = new Set(isKeyedList(desiredValue) ? desiredValue.map((e) => e.Key) : []);
    for (const entry of awsValue) {
      if (desiredKeys.has(entry.Key)) continue;
      if (isPreservedKey?.(entry.Key)) continue;
      out.add(`${path}[${entry.Key}]`);
    }
    return;
  }
  if (!isPlainRecord(awsValue)) return;
  if (!isPlainRecord(desiredValue)) {
    if (desiredValue === undefined) out.add(path);
    return;
  }
  for (const [key, value] of Object.entries(awsValue)) {
    const childPath = `${path}.${key}`;
    if (!hasOwnKey(desiredValue, key)) {
      // `mergeTagMapForRevert` keeps it.
      if (isPreservedKey !== undefined && key.startsWith('aws:')) continue;
      out.add(childPath);
      continue;
    }
    collectMissingPaths(value, desiredValue[key], childPath, out, undefined, keepsListEntries);
  }
}

function isKeyedList(value: unknown): value is Array<{ Key: string }> {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every(
      (e) => typeof e === 'object' && e !== null && typeof (e as { Key?: unknown }).Key === 'string'
    )
  );
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The paths below `topLevelKey` of the documents nested in it. */
export function nestedVerbatimPaths(
  verbatimKeys: readonly string[],
  topLevelKey: string
): string[][] {
  return verbatimKeys
    .filter((key) => key.startsWith(`${topLevelKey}.`))
    .map((key) => key.split('.').slice(1));
}

/** `merged` with each document at `paths` as `desired` holds it, so no added key survives. */
export function withNestedVerbatim(
  merged: unknown,
  desired: unknown,
  paths: readonly string[][]
): unknown {
  let out = merged;
  for (const [segment, ...rest] of paths) {
    if (segment === undefined || !isPlainRecord(out) || !isPlainRecord(desired)) continue;
    if (!hasOwnKey(desired, segment)) continue;
    const value =
      rest.length === 0
        ? desired[segment]
        : withNestedVerbatim(out[segment], desired[segment], [rest]);
    out = { ...out, [segment]: value };
  }
  return out;
}

/**
 * Merge into the SENT bag, only without `observedProperties`: wholesale-replace providers (`Put*`)
 * never read the previous side.
 */
export function mergeUntemplatedValue(
  awsValue: unknown,
  desiredValue: unknown,
  keepsListEntries = true
): unknown {
  if (!keepsListEntries && Array.isArray(desiredValue)) return desiredValue;
  // `[]` must merge too: taking it wholesale would strip every tag, including `AmazonECSManaged`.
  const desiredIsEmptyArray = Array.isArray(desiredValue) && desiredValue.length === 0;
  if (isKeyedList(awsValue) && (isKeyedList(desiredValue) || desiredIsEmptyArray)) {
    const desiredEntries: ReadonlyArray<{ Key: string }> = isKeyedList(desiredValue)
      ? desiredValue
      : [];
    const desiredByKey = new Map(desiredEntries.map((e) => [e.Key, e]));
    const merged: Array<{ Key: string }> = [];
    // First duplicate `Key` wins: AWS rejects duplicates on write.
    const emitted = new Set<string>();
    for (const entry of awsValue) {
      if (emitted.has(entry.Key)) continue;
      emitted.add(entry.Key);
      merged.push(desiredByKey.get(entry.Key) ?? entry);
    }
    for (const entry of desiredEntries) {
      if (emitted.has(entry.Key)) continue;
      emitted.add(entry.Key);
      merged.push(entry);
    }
    return merged;
  }
  if (!isPlainRecord(awsValue) || !isPlainRecord(desiredValue)) {
    return desiredValue;
  }
  if (!hasPlainPrototype(awsValue) || !hasPlainPrototype(desiredValue)) {
    // Both sides checked: a non-plain desired side has no own keys and would return the AWS side
    // wholesale.
    return desiredValue;
  }
  const merged: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  // Own-key check: `in` would match `constructor` / `toString` via the prototype chain.
  for (const [key, value] of Object.entries(awsValue)) {
    merged[key] = hasOwnKey(desiredValue, key)
      ? mergeUntemplatedValue(value, desiredValue[key], keepsListEntries)
      : value;
  }
  for (const [key, value] of Object.entries(desiredValue)) {
    if (!hasOwnKey(awsValue, key)) merged[key] = value;
  }
  return merged;
}

export function preserveLiveValuesAtUnresolvedTokens(
  send: Record<string, unknown>,
  awsProperties: Record<string, unknown>,
  unresolvedTokens: ReadonlySet<string>,
  secrets: RecordedSecretValues,
  resourceType?: string
): Record<string, unknown> {
  const walk = (value: unknown, live: unknown, path: (string | number)[] = []): unknown => {
    if (typeof value === 'string' && mentionsDynamicReference(value)) {
      if (!isWholeDynamicReference(value)) {
        return typeof live === 'string' &&
          liveMatchesUnresolvedTokenFrame(value, live, unresolvedTokens, secrets)
          ? live
          : value;
      }
      if (live === undefined) return value;
      // Never register this value in `secrets`: it is ordinary data, and a needle would rewrite
      // equal delta leaves into the token.
      return typeof live === 'string' ? live : value;
    }
    if (Array.isArray(value)) {
      const liveItems = pairedLiveItems(
        value,
        live,
        isTokenOrMaskLeaf,
        carriesTokenOrMask,
        true,
        statusCodeKeyedListAt(resourceType, path)
      );
      return value.map((item, i) => walk(item, liveItems?.[i], [...path, i]));
    }
    if (value !== null && typeof value === 'object') {
      // Non-plain objects are returned as is: rebuilding a raw SDK `Date`/`Uint8Array` would send
      // `{}` to AWS.
      if (!hasPlainPrototype(value)) return value;
      const liveObject = isPlainRecord(live) ? live : undefined;
      const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        out[k] = walk(v, liveObject === undefined ? undefined : ownValue(liveObject, k), [
          ...path,
          k,
        ]);
      }
      return out;
    }
    return value;
  };
  return walk(send, awsProperties) as Record<string, unknown>;
}

/**
 * Pass the baseline, not the merged send bag: key-merge can fuse a single-key intrinsic into a
 * multi-key object that no longer matches.
 */
export function collectUnresolvedIntrinsicObjectPaths(
  bag: Record<string, unknown>,
  topLevelKeys: ReadonlySet<string>
): string[] {
  return [...collectUnresolvedIntrinsicObjects(bag, topLevelKeys).keys()].sort();
}

export function collectUnresolvedIntrinsicObjects(
  bag: Record<string, unknown>,
  topLevelKeys: ReadonlySet<string>
): Map<string, unknown> {
  const found = new Map<string, unknown>();
  const visit = (value: unknown, path: string): void => {
    if (Array.isArray(value)) {
      value.forEach((item, i) => visit(item, `${path}[${i}]`));
      return;
    }
    if (value !== null && typeof value === 'object') {
      if (!hasPlainPrototype(value)) return;
      const record = value as Record<string, unknown>;
      const keys = Object.keys(record);
      const key = keys[0];
      if (keys.length === 1 && key !== undefined && (key === 'Ref' || key.startsWith('Fn::'))) {
        found.set(path, value);
        return;
      }
      for (const [k, v] of Object.entries(record)) {
        visit(v, `${path}.${k}`);
      }
    }
  };
  for (const key of topLevelKeys) {
    if (Object.hasOwn(bag, key)) visit(bag[key], key);
  }
  return found;
}
