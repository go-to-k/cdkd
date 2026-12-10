/**
 * `cdkd drift --revert`: a drifted CREATE-ONLY property (go-to-k/cdkd#7989).
 *
 * Putting a create-only value back is a replacement, and a drift revert never
 * replaces a resource (#6638). A provider that refuses such a change itself
 * already reaches `revertReplacementRefusal`; one that does not (a Cloud
 * Control type with an update handler) sent the update, AWS refused it, and
 * the revert counted a retryable AWS failure whose "re-run --revert" remedy
 * could never succeed. Cloud Control refuses ANY patch touching a create-only
 * path, so on that route this decides it for every type, before the plan is
 * printed and before any AWS call. An SDK provider decides its own (`runRevert`
 * asks only for Cloud Control routed outcomes).
 */
import type { PropertyDrift } from '../../../analyzer/drift-calculator.js';
import {
  cachedCreateOnlyPropertyPaths,
  getCreateOnlyPropertyPaths,
} from '../../../provisioning/create-only-properties.js';
import { revertReplacementRefusal } from '../../../provisioning/revert-no-replace.js';
import { SPEC_REPLACEMENT_PATHS } from '../../../analyzer/replacement-rules/spec-replacement-properties.generated.js';
import type { ResourceUpdateNotSupportedError } from '../../../utils/error-handler.js';
import { revertPathSegments } from './redaction.js';

/**
 * The create-only paths (`/`-joined, schema spelling) a revert of `changes`
 * would change. A change AT or UNDER a create-only path changes it. A change
 * to a CONTAINER of one changes it only when the values at that path PROVABLY
 * differ: a path this cannot walk (a `*` segment, an array or scalar where an
 * object is expected) or a masked value is left to the update, as before.
 * Pure.
 */
export function driftedCreateOnlyPaths(
  changes: readonly PropertyDrift[],
  createOnlyPaths: ReadonlyArray<readonly string[]>
): string[] {
  const found = new Set<string>();
  for (const change of changes) {
    const changePath = revertPathSegments(change.path);
    for (const path of createOnlyPaths) {
      if (path.length === 0) continue;
      if (isPrefix(path, changePath)) {
        found.add(path.join('/'));
        continue;
      }
      if (!isPrefix(changePath, path)) continue;
      const rest = path.slice(changePath.length);
      const state = valueAt(change.stateValue, rest);
      const aws = valueAt(change.awsValue, rest);
      if (!state.resolved || !aws.resolved) continue;
      if (JSON.stringify(state.value) !== JSON.stringify(aws.value)) found.add(path.join('/'));
    }
  }
  return [...found];
}

/** Whether `prefix` is a leading part of `path`; a `*` segment matches an index. */
function isPrefix(
  prefix: ReadonlyArray<string | number>,
  path: ReadonlyArray<string | number>
): boolean {
  if (prefix.length > path.length) return false;
  return prefix.every((segment, i) => {
    const other = path[i];
    if (segment === '*') return typeof other === 'number';
    if (other === '*') return typeof segment === 'number';
    return segment === other;
  });
}

function valueAt(
  value: unknown,
  segments: readonly string[]
): { resolved: boolean; value?: unknown } {
  let current = value;
  for (const segment of segments) {
    if (segment === '*') return { resolved: false };
    if (current === undefined || current === null) return { resolved: true, value: undefined };
    if (typeof current !== 'object' || Array.isArray(current)) return { resolved: false };
    current = (current as Record<string, unknown>)[segment];
  }
  return { resolved: true, value: current };
}

/**
 * {@link driftedCreateOnlyPaths} for `resourceType`, with no AWS call when it
 * can be avoided: the committed snapshot answers first, and the live schema
 * (`DescribeType`, cached per type) is asked only when the snapshot lacks the
 * type or names a drifted path, so a path AWS has since made updatable is not
 * refused. Call it inside the stack's AWS client scope.
 */
export async function lookupDriftedCreateOnlyPaths(
  resourceType: string,
  changes: readonly PropertyDrift[]
): Promise<string[]> {
  if (changes.length === 0) return [];
  const snapshot = await cachedCreateOnlyPropertyPaths(resourceType);
  if (
    snapshot !== undefined &&
    driftedCreateOnlyPaths(changes, schemaCreateOnly(resourceType, snapshot)).length === 0
  ) {
    return [];
  }
  const live = await getCreateOnlyPropertyPaths(resourceType);
  return driftedCreateOnlyPaths(changes, schemaCreateOnly(resourceType, live));
}

/**
 * The schema's own create-only paths: both lookups also answer the measured
 * spec-replacement rows (#7070), properties the schema leaves MUTABLE that a
 * DEPLOY replaces. Cloud Control updates those in place, so a revert of one is
 * sent, as before.
 */
function schemaCreateOnly(
  resourceType: string,
  paths: ReadonlyArray<readonly string[]>
): ReadonlyArray<readonly string[]> {
  const spec = SPEC_REPLACEMENT_PATHS.get(resourceType);
  if (spec === undefined) return paths;
  const specKeys = new Set(spec.map((path) => JSON.stringify(path)));
  return paths.filter((path) => !specKeys.has(JSON.stringify(path)));
}

/** The refusal the plan prints and the revert counts as update-not-supported. */
export function createOnlyRevertRefusal(
  resourceType: string,
  logicalId: string,
  paths: readonly string[]
): ResourceUpdateNotSupportedError {
  const word = paths.length === 1 ? 'property' : 'properties';
  return revertReplacementRefusal(
    resourceType,
    logicalId,
    `its create-only ${word} ${paths.join(', ')} drifted`
  );
}
