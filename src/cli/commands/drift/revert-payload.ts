import { holdsMaskLeaf } from '../../../deployment/secret-redaction/recorded-secrecy.js';
import { getLogger } from '../../../utils/logger.js';
import type { PropertyDrift } from '../../../analyzer/drift-calculator.js';
import { hasOwnKey, ownValue, defineOwnKey, hasPlainPrototype } from '../../../utils/own-keys.js';
import { safeMsg } from '../../../utils/display-safe.js';
import type { ResourceProvider } from '../../../types/resource.js';
import {
  respelledKeysOf,
  respelledRevertSpelling,
} from '../../../provisioning/cc-read-back-respelled-strings.js';
import {
  mergeUntemplatedValue,
  nestedVerbatimPaths,
  withNestedVerbatim,
  isCfnTagList,
  isTagListKey,
  mergeTagListForRevert,
  mergeTagMapForRevert,
  isPlainRecord,
} from './revert-merge.js';

/**
 * Overlay drifted keys on the AWS-current bag: some providers' update() removes any key missing
 * from a partial bag.
 */
export function buildRevertNewProperties(
  drifts: readonly PropertyDrift[],
  desiredProperties: Record<string, unknown>,
  awsProperties: Record<string, unknown>,
  options: {
    /** `true`: every key. A set: map members only, as a comparison reports an added list entry. */
    preserveUntemplated?: boolean | ReadonlySet<string>;
    absentMeansDefault?: readonly string[];
    verbatimKeys?: readonly string[];
  } = {}
): Record<string, unknown> {
  const preserved = options.preserveUntemplated;
  const preservesUntemplated = (key: string): boolean =>
    preserved === true ||
    (preserved instanceof Set && preserved.has(key) && isPlainRecord(desiredProperties[key]));
  const absentMeansDefault = options.absentMeansDefault ?? [];
  const verbatimKeys = options.verbatimKeys ?? [];
  // defineOwnKey below: assigning a top-level `__proto__` key would set the prototype and drop it
  // from the payload.
  const result: Record<string, unknown> = { ...awsProperties };
  for (const d of drifts) {
    const topLevelKey = d.path.split('.', 1)[0];
    if (!topLevelKey) continue;
    if (hasOwnKey(desiredProperties, topLevelKey)) {
      const desiredValue = desiredProperties[topLevelKey];
      const awsValue = ownValue(awsProperties, topLevelKey);
      // An EMPTY baseline list counts as a tag list too, or AWS-service tags such as
      // AmazonECSManaged get stripped.
      if (preservesUntemplated(topLevelKey) && !verbatimKeys.includes(topLevelKey)) {
        defineOwnKey(
          result,
          topLevelKey,
          withNestedVerbatim(
            mergeUntemplatedValue(awsValue, desiredValue, preserved === true),
            desiredValue,
            nestedVerbatimPaths(verbatimKeys, topLevelKey)
          )
        );
      } else {
        const baselineIsTagList =
          isCfnTagList(desiredValue) || (Array.isArray(desiredValue) && desiredValue.length === 0);
        defineOwnKey(
          result,
          topLevelKey,
          isTagListKey(topLevelKey) && baselineIsTagList && isCfnTagList(awsValue)
            ? mergeTagListForRevert(desiredValue as Array<Record<string, unknown>>, awsValue)
            : isTagListKey(topLevelKey) && isPlainRecord(desiredValue) && isPlainRecord(awsValue)
              ? mergeTagMapForRevert(desiredValue, awsValue)
              : desiredValue
        );
      }
    } else if (absentMeansDefault.includes(topLevelKey)) {
      delete result[topLevelKey];
    } else {
      // State changed since the drift read: keep the AWS value.
    }
  }
  return result;
}

/**
 * The service refuses some read-model spellings (Amplify CustomHeaders): respell a drifted key; an
 * undrifted one must leave the bag so AWS keeps it.
 */
export function withRespelledDocumentsDeclared(
  resourceType: string,
  properties: Record<string, unknown>,
  declared: Record<string, unknown>,
  drifts: readonly PropertyDrift[]
): Record<string, unknown> {
  const drifted = new Set(drifts.map((d) => d.path.split('.', 1)[0]));
  let out = properties;
  for (const key of respelledKeysOf(resourceType)) {
    if (!hasOwnKey(properties, key)) continue;
    if (!drifted.has(key)) {
      if (out === properties) out = { ...properties };
      delete out[key];
      continue;
    }
    const spelled = respelledRevertSpelling(
      resourceType,
      key,
      ownValue(declared, key),
      properties[key]
    );
    if (spelled === undefined || spelled === properties[key]) continue;
    if (out === properties) out = { ...properties };
    defineOwnKey(out, key, spelled);
  }
  return out;
}

/**
 * A non-plain-object `properties` names no key: `{}` would read as a default template and license
 * resetting the live value.
 */
export function driftAbsentMeansDefaultKeys(
  provider: Pick<ResourceProvider, 'getDriftAbsentMeansDefaultKeys'>,
  resourceType: string,
  properties: unknown
): readonly string[] {
  if (provider.getDriftAbsentMeansDefaultKeys === undefined || !isPlainRecord(properties)) {
    return [];
  }
  const keys = provider.getDriftAbsentMeansDefaultKeys(resourceType, properties);
  const dotted = keys.filter((key) => key.includes('.'));
  if (dotted.length === 0) return keys;
  getLogger().debug(
    safeMsg`${resourceType}: getDriftAbsentMeansDefaultKeys returned non-top-level name(s) ` +
      safeMsg`${dotted.join(', ')}; ignored (top-level property names only).`
  );
  return keys.filter((key) => !key.includes('.'));
}

export function withAbsentDefaultKeys(
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>,
  keys: readonly string[]
): Record<string, unknown> {
  const missing = keys.filter((key) => !hasOwnKey(baseline, key) && hasOwnKey(aws, key));
  if (missing.length === 0) return baseline;
  const out: Record<string, unknown> = { ...baseline };
  for (const key of missing) defineOwnKey(out, key, undefined);
  return out;
}

/**
 * Return only keys the provider changed; writing the whole sent bag to state turns --revert into
 * --accept. `undefined` marks a drop.
 */
export function collectNarrowedTopLevelKeys(
  sent: Record<string, unknown>,
  effective: Record<string, unknown>
): Record<string, unknown> {
  // Null prototype: assigning an own `__proto__` key onto `{}` would set the prototype and drop
  // the narrowing.
  const delta: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of new Set([...Object.keys(sent), ...Object.keys(effective)])) {
    const inSent = hasOwnKey(sent, key);
    const inEffective = hasOwnKey(effective, key);
    if (inSent && inEffective && deepEqualUnordered(sent[key], effective[key])) continue;
    if (!inSent && !inEffective) continue;
    delta[key] = inEffective ? effective[key] : undefined;
  }
  return delta;
}

/**
 * Non-plain objects (Date, Map, class instance) are unequal unless identical: Object.keys would
 * make any two Dates equal.
 */
export function deepEqualUnordered(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a == null || b == null) return a === b;
  if (typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((v, i) => deepEqualUnordered(v, b[i]));
  }
  if (!hasPlainPrototype(a) || !hasPlainPrototype(b)) return false;
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  const ak = Object.keys(ao);
  if (ak.length !== Object.keys(bo).length) return false;
  return ak.every(
    (k) => Object.prototype.hasOwnProperty.call(bo, k) && deepEqualUnordered(ao[k], bo[k])
  );
}

/**
 * The secrets map holds over-broad mask-only needles, so unchanged recorded values are unmasked;
 * changed ones stay masked.
 */
export function keepRecordedAttributesOverMask(
  redacted: Record<string, unknown>,
  plaintext: Record<string, unknown>,
  recorded: Record<string, unknown> | undefined,
  noEchoDeclared: true | Set<string> | undefined
): Record<string, unknown> {
  if (recorded === undefined || noEchoDeclared === true) return redacted;
  const out: Record<string, unknown> = { ...redacted };
  for (const key of Object.keys(redacted)) {
    if (noEchoDeclared?.has(key)) continue;
    if (!hasOwnKey(recorded, key) || !holdsMaskLeaf(redacted[key])) continue;
    if (holdsMaskLeaf(recorded[key])) continue;
    if (sameRecordedJson(plaintext[key], recorded[key])) {
      defineOwnKey(out, key, recorded[key]);
    }
  }
  return out;
}

export function sameRecordedJson(candidate: unknown, recorded: unknown): boolean {
  const persisted: unknown =
    candidate === undefined ? undefined : JSON.parse(JSON.stringify(candidate));
  return deepEqualUnordered(persisted, recorded);
}
