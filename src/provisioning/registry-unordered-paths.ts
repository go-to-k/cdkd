import {
  LEAF_ONLY_PATH_SUFFIX,
  matchesPathPrefix,
  orderSignificantIdArrayPaths,
} from '../analyzer/drift-normalize.js';
import {
  POSITIONAL_LIST_CLASSIFICATION,
  UNMARKED_UNORDERED_LISTS,
  measuredUnorderedPathsOf,
} from './positional-list-classification.js';
import { UNORDERED_PATHS_SNAPSHOT } from './unordered-paths-snapshot.generated.js';

/**
 * The drift comparison's unordered arrays of a registry type, from its schema
 * (go-to-k/cdkd#7271): every array property marked `insertionOrder: false`,
 * which CloudFormation drift detection also compares as a set. A list marked
 * `insertionOrder: true`, or with no `insertionOrder` (the registry default
 * is `true`), stays positional: an out-of-band reorder of it is drift.
 *
 * Read from a committed snapshot (`unordered-paths-snapshot.generated.ts`), so
 * drift makes no `DescribeType` call for it. Each path is leaf-only (`[]`):
 * an array nested in an unordered list's elements keeps its own answer. A
 * type the snapshot lacks has none.
 *
 * `calculateResourceDrift` applies these to EVERY record that names its
 * type, whichever provider reads it (go-to-k/cdkd#7274), on top of the
 * provider's own `getDriftUnorderedPaths`. A list cdkd must keep positional
 * although its schema says unordered (AWS acts on its order) is kept out by an
 * entry in `ORDER_SIGNIFICANT_ID_ARRAY_PATHS` (`src/analyzer/drift-normalize.ts`),
 * which also keeps it out of the id/ARN sort: one table for "this list's order
 * is configuration".
 *
 * The `measured-unordered` rows of `POSITIONAL_LIST_CLASSIFICATION`
 * (`positional-list-classification.ts`) add the lists whose schema leaves
 * `insertionOrder` unset although AWS returns them in its own order
 * (go-to-k/cdkd#7412, #7414), and `UNMARKED_UNORDERED_LISTS` the measured
 * lists the schema marks neither way (Classic ELB `Listeners`, go-to-k/cdkd#8144).
 */
export function registryDriftUnorderedPaths(resourceType: string): readonly string[] {
  const schema = UNORDERED_PATHS_SNAPSHOT.get(resourceType);
  const measured = measuredUnorderedPathsOf(resourceType);
  if (schema === undefined && measured.length === 0) return [];
  const paths = [...(schema ?? []), ...measured.filter((p) => !schema?.includes(p))];
  return withoutOrderSignificant(paths, orderSignificantIdArrayPaths(resourceType));
}

/** Every type's `measured-unordered` paths, for tests. */
export function measuredUnorderedPaths(): Readonly<Record<string, readonly string[]>> {
  const out: Record<string, readonly string[]> = {};
  const types = new Set([
    ...Object.keys(POSITIONAL_LIST_CLASSIFICATION),
    ...Object.keys(UNMARKED_UNORDERED_LISTS),
  ]);
  for (const type of types) {
    const paths = measuredUnorderedPathsOf(type);
    if (paths.length > 0) out[type] = paths;
  }
  return out;
}

/** `paths` (leaf-only) minus every one an order-significant entry matches. Exported for tests. */
export function withoutOrderSignificant(
  paths: readonly string[],
  ordered: readonly string[]
): readonly string[] {
  if (ordered.length === 0) return paths;
  return paths.filter(
    (path) => !matchesPathPrefix(path.slice(0, -LEAF_ONLY_PATH_SUFFIX.length), ordered)
  );
}
