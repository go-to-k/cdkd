/**
 * The ONE parse of a registry schema's `readOnlyProperties` JSON pointers
 * (go-to-k/cdkd#8009).
 *
 * Shared by the live resolver (`read-only-properties.ts`, parsing a
 * `DescribeType` schema) and the capture producer
 * (`scripts/refresh-cfn-schemas.mjs`, whose every-type output is shipped as
 * the offline fallback `read-only-snapshot.generated.ts`). Both sides go
 * through {@link readOnlyPathsFromSegments} too, so the snapshot cannot answer
 * a type differently from the live lookup of the same schema. An import-free
 * LEAF, so the `.mjs` producer can load it under Node's type stripping.
 */

/** A type's read-only properties, read two ways from one parse. */
export interface ReadOnlyPathSets {
  /** The containing top-level property of every pointer (`Endpoint` for `Endpoint/Address`). */
  readonly topLevel: ReadonlySet<string>;
  /**
   * The exact positions as dotted drift paths (`Endpoint.Address`). A pointer
   * through an array (`*`), or with a segment a dotted path cannot spell (a
   * `.`, a `[]` suffix, an empty segment), is left out.
   */
  readonly paths: readonly string[];
  /**
   * The pointers {@link paths} leaves out for passing through an array, as
   * segment arrays with `*` for "every element" (`['FirewallRules', '*',
   * 'Status']`, go-to-k/cdkd#8077). A pointer ending at `*` (the element
   * itself) or with a segment no dotted path can spell is left out here too.
   */
  readonly elementPaths: ReadonlyArray<readonly string[]>;
}

/**
 * Parse `readOnlyProperties` into segment arrays after `/properties/`, in
 * schema order, escapes decoded. A non-array input, a non-string entry, or an
 * entry not under `/properties/<name>` is skipped. Unlike the create-only
 * parse, empty segments are KEPT: {@link readOnlyPathsFromSegments} reads one
 * as "no dotted path", which a dropped segment would turn into a shorter,
 * wider path.
 */
export function parseReadOnlyPropertyPointers(readOnly: unknown): string[][] {
  const result: string[][] = [];
  if (!Array.isArray(readOnly)) return result;
  for (const path of readOnly) {
    if (typeof path !== 'string') continue;
    if (!/^\/properties\/[^/]+/.test(path)) continue;
    result.push(path.slice('/properties/'.length).split('/').map(unescapeJsonPointerSegment));
  }
  return result;
}

/** The two readings of a type's parsed read-only segment arrays. */
export function readOnlyPathsFromSegments(
  segmentsList: ReadonlyArray<readonly string[]>
): ReadOnlyPathSets {
  const topLevel = new Set<string>();
  const paths: string[] = [];
  const elementPaths: (readonly string[])[] = [];
  for (const segments of segmentsList) {
    const head = segments[0];
    if (head === undefined || head === '') continue;
    topLevel.add(head);
    // A `[]` suffix is the drift matcher's leaf-only marker, so a key spelled
    // with one is left out too.
    const spellable = segments.every(
      (segment) => segment !== '' && !segment.includes('.') && !segment.endsWith('[]')
    );
    if (!spellable) continue;
    if (!segments.includes('*')) {
      paths.push(segments.join('.'));
    } else if (segments[segments.length - 1] !== '*') {
      elementPaths.push([...segments]);
    }
  }
  return { topLevel, paths, elementPaths };
}

/** Unescape an RFC 6901 JSON Pointer segment (`~1` -> `/`, `~0` -> `~`). */
function unescapeJsonPointerSegment(segment: string): string {
  return segment.replace(/~1/g, '/').replace(/~0/g, '~');
}
