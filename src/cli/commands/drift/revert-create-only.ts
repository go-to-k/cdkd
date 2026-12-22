/**
 * Cloud Control refuses any patch touching a create-only path, and a revert never replaces; SDK
 * providers refuse their own.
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
 * A container change counts only if values at the create-only path provably differ; unwalkable or
 * masked paths are left to the update.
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
 * Excludes spec-replacement rows: the schema leaves them mutable and Cloud Control updates them in
 * place, though a deploy replaces.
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
