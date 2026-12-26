import type { ResourceState, SupersededResourceRecord } from '../../types/state.js';
import { namesSameResource, supersededHolderOf } from '../superseded-resources.js';

/**
 * The logical ids whose copy listed in `supersededResources` records a dependency on `targetId`
 * and stays listed for the next deploy to delete, which may need the target. Skipped: a copy a
 * record holds, an old copy this replay takes back (`restored`), and a kept credential row, which
 * no deploy deletes and `heldKeysOf` covers.
 */
export function listedCopyReaders(
  targetId: string,
  listed: readonly SupersededResourceRecord[],
  stateResources: Record<string, ResourceState>,
  restored: ReadonlyMap<string, ResourceState>
): string[] {
  const readers = listed.filter((row) => {
    if (row.logicalId === targetId || row.heldForCredentialReaders !== undefined) return false;
    if (!Array.isArray(row.state.dependencies) || !row.state.dependencies.includes(targetId)) {
      return false;
    }
    const old = restored.get(row.logicalId);
    if (old !== undefined && namesSameResource(old, row.state)) return false;
    return supersededHolderOf(row, stateResources) === undefined;
  });
  return [...new Set(readers.map((row) => row.logicalId))].sort();
}
