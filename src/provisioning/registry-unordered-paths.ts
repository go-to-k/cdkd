import {
  LEAF_ONLY_PATH_SUFFIX,
  matchesPathPrefix,
  orderSignificantIdArrayPaths,
} from '../analyzer/drift-normalize.js';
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
 * {@link MEASURED_UNORDERED_PATHS} adds the lists whose schema leaves
 * `insertionOrder` unset although AWS returns them in its own order
 * (go-to-k/cdkd#7412).
 */
export function registryDriftUnorderedPaths(resourceType: string): readonly string[] {
  const schema = UNORDERED_PATHS_SNAPSHOT.get(resourceType);
  const measured = Object.hasOwn(MEASURED_UNORDERED_PATHS, resourceType)
    ? MEASURED_UNORDERED_PATHS[resourceType]!
    : undefined;
  if (schema === undefined && measured === undefined) return [];
  const paths = [...(schema ?? []), ...(measured ?? []).filter((p) => !schema?.includes(p))];
  return withoutOrderSignificant(paths, orderSignificantIdArrayPaths(resourceType));
}

/**
 * Lists the registry schema leaves positional (no `insertionOrder`, the
 * registry default `true`) whose order AWS does not keep, MEASURED live:
 * a read returns them in an order other than the one sent, so a positional
 * compare reports drift on an untouched resource. Leaf-only paths, in the
 * normalizer's spelling. Add a path only with a live read showing the
 * reorder, never from the schema alone: `uniqueItems: true` is no evidence,
 * since `AWS::Lambda::Function` `ImageConfig.Command` carries it and its order
 * is the command line.
 */
const MEASURED_UNORDERED_PATHS: Readonly<Record<string, readonly string[]>> = {
  // go-to-k/cdkd#7412: GetDeploymentGroup returns `Events` in a different
  // order on each read, and `Alarms` in a fixed order other than the one sent.
  // CloudFormation drift detection reports the group IN_SYNC.
  'AWS::CodeDeploy::DeploymentGroup': [
    'AutoRollbackConfiguration.Events[]',
    'AlarmConfiguration.Alarms[]',
  ],
};

/** The measured table, for tests. */
export function measuredUnorderedPaths(): Readonly<Record<string, readonly string[]>> {
  return MEASURED_UNORDERED_PATHS;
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
