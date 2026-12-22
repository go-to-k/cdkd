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

export function registryDriftUnorderedPaths(resourceType: string): readonly string[] {
  const schema = UNORDERED_PATHS_SNAPSHOT.get(resourceType);
  const measured = measuredUnorderedPathsOf(resourceType);
  if (schema === undefined && measured.length === 0) return [];
  const paths = [...(schema ?? []), ...measured.filter((p) => !schema?.includes(p))];
  return withoutOrderSignificant(paths, orderSignificantIdArrayPaths(resourceType));
}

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

export function withoutOrderSignificant(
  paths: readonly string[],
  ordered: readonly string[]
): readonly string[] {
  if (ordered.length === 0) return paths;
  return paths.filter(
    (path) => !matchesPathPrefix(path.slice(0, -LEAF_ONLY_PATH_SUFFIX.length), ordered)
  );
}
