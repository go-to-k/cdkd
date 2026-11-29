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
 */
export function registryDriftUnorderedPaths(resourceType: string): readonly string[] {
  return UNORDERED_PATHS_SNAPSHOT.get(resourceType) ?? [];
}
