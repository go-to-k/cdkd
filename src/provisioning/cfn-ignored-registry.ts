/**
 * The top-level keys this process CONFIRMED CloudFormation ignores (issue
 * [#7587](https://github.com/go-to-k/cdkd/issues/7587)): a key on a
 * `CFN_IGNORED_UNDECLARED_TYPES` type that neither the schema snapshot nor the
 * type's live registry schema lists. Written by the deploy pre-flight
 * (`cfn-ignored-properties.ts`) and the Cloud Control send path
 * (`cloud-control/cfn-ignored-keys.ts`, #7594), read by the routing predicate
 * (`findRoutableUnrecognizedProperties`) and the SDK-route warn, so every
 * surface that describes or decides a route agrees.
 *
 * Imports only the stack-scope reader: `property-coverage.ts` reads this
 * module, and the resolver imports `property-coverage.ts`. Process-wide and
 * never retracted, keyed by REGION and type: `DescribeType` reads the
 * stack's own region, whose registry may lag another's (a property published
 * in one region first must not be dropped in that region because another
 * stack of the same run confirmed it absent elsewhere).
 */
import { ambientRegion } from '../utils/stack-aws-scope.js';

const confirmed = new Map<string, Set<string>>();

/** The registry key of `resourceType` in the current stack's region. */
function scopedKey(resourceType: string): string {
  return `${ambientRegion() ?? ''}|${resourceType}`;
}

/**
 * True when `property` on `resourceType` is a confirmed CloudFormation-ignored
 * key in the current stack's region.
 */
export function isCfnIgnoredProperty(resourceType: string, property: string): boolean {
  return confirmed.get(scopedKey(resourceType))?.has(property) === true;
}

/**
 * Record keys the live registry schema (read in the current stack's region)
 * confirmed the type does not have.
 */
export function recordCfnIgnoredProperties(
  resourceType: string,
  properties: Iterable<string>
): void {
  const key = scopedKey(resourceType);
  let keys = confirmed.get(key);
  if (keys === undefined) {
    keys = new Set();
    confirmed.set(key, keys);
  }
  for (const property of properties) keys.add(property);
}

const present = new Map<string, Set<string>>();

/**
 * True when the live registry schema of `resourceType` in the current stack's
 * region already answered that it HAS `property` (a key AWS published since
 * the snapshot), so the Cloud Control path asks no more (#7594).
 */
export function isLiveSchemaProperty(resourceType: string, property: string): boolean {
  return present.get(scopedKey(resourceType))?.has(property) === true;
}

/** Record keys the live registry schema confirmed the type HAS. */
export function recordLiveSchemaProperties(
  resourceType: string,
  properties: Iterable<string>
): void {
  const key = scopedKey(resourceType);
  let keys = present.get(key);
  if (keys === undefined) {
    keys = new Set();
    present.set(key, keys);
  }
  for (const property of properties) keys.add(property);
}

/** Test seam: forget every confirmed key. */
export function resetCfnIgnoredPropertiesForTest(): void {
  confirmed.clear();
  present.clear();
}
