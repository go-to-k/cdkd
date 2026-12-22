import type { PrefixRenameDirection, ResourceChange, ResourceState } from '../../types/state.js';

export const PREFIX_RENAME_REASON =
  'its name drops the stack-name prefix an earlier --prefix-user-supplied-names deploy gave it';

export const PREFIX_ADD_REASON =
  'its name gains the stack-name prefix --prefix-user-supplied-names gives it';

export function prefixRenameReason(direction: PrefixRenameDirection): string {
  return direction === 'adds-prefix' ? PREFIX_ADD_REASON : PREFIX_RENAME_REASON;
}

/**
 * The engine must do the rename (create first): provider `update()` deletes the old copy before
 * the deploy succeeds and ignores `Retain`.
 */
export function markPrefixRenames(
  changes: Map<string, ResourceChange>,
  currentResources: Readonly<Record<string, ResourceState>>,
  renames: ReadonlyMap<string, PrefixRenameDirection> | undefined,
  marked: Set<string>
): string[] {
  const added: string[] = [];
  for (const [logicalId, direction] of renames ?? []) {
    if (marked.has(logicalId)) continue;
    const change = changes.get(logicalId);
    const record = Object.hasOwn(currentResources, logicalId)
      ? currentResources[logicalId]
      : undefined;
    if (change?.changeType !== 'UPDATE' || record === undefined) continue;
    if (record.resourceType !== change.resourceType || record.provisionedBy === 'cc-api') continue;
    const propertyChanges = change.propertyChanges ?? [];
    if (!propertyChanges.some((pc) => pc.noEchoPromoted !== true)) continue;
    change.propertyChanges = propertyChanges.map((pc) =>
      pc.noEchoPromoted === true ? pc : { ...pc, requiresReplacement: true }
    );
    change.prefixRename = direction;
    marked.add(logicalId);
    added.push(logicalId);
  }
  return added;
}
