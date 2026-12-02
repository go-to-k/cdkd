/**
 * The top-level keys this process CONFIRMED CloudFormation ignores (issue
 * [#7587](https://github.com/go-to-k/cdkd/issues/7587)): a key on a
 * `CFN_IGNORED_UNDECLARED_TYPES` type that neither the schema snapshot nor the
 * type's live registry schema lists. Written only by the deploy pre-flight
 * (`cfn-ignored-properties.ts`), read by the routing predicate
 * (`findRoutableUnrecognizedProperties`) and the SDK-route warn, so every
 * surface that describes or decides a route agrees.
 *
 * Kept free of imports: `property-coverage.ts` reads it, and the resolver
 * imports `property-coverage.ts`. Process-wide on purpose: the fact is about
 * the TYPE, not a stack, and is never retracted.
 */
const confirmed = new Map<string, Set<string>>();

/** True when `property` on `resourceType` is a confirmed CloudFormation-ignored key. */
export function isCfnIgnoredProperty(resourceType: string, property: string): boolean {
  return confirmed.get(resourceType)?.has(property) === true;
}

/** Record keys the live registry schema confirmed the type does not have. */
export function recordCfnIgnoredProperties(
  resourceType: string,
  properties: Iterable<string>
): void {
  let keys = confirmed.get(resourceType);
  if (keys === undefined) {
    keys = new Set();
    confirmed.set(resourceType, keys);
  }
  for (const property of properties) keys.add(property);
}

/** Test seam: forget every confirmed key. */
export function resetCfnIgnoredPropertiesForTest(): void {
  confirmed.clear();
}
