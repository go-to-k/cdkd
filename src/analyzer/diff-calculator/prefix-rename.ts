import type { ResourceChange, ResourceState } from '../../types/state.js';

/** Why the row's update re-creates the resource, shown by `cdkd diff` and the deploy plan. */
export const PREFIX_RENAME_REASON =
  'its name drops the stack-name prefix an earlier --prefix-user-supplied-names deploy gave it, and the provider re-creates it under the new name';

/**
 * go-to-k/cdkd#7316: a resource an earlier `--prefix-user-supplied-names`
 * deploy named `<stack>-<name>` is renamed to `<name>` by its provider's
 * `update()` once the run drops the prefix: the provider creates the new
 * resource and deletes the old one. The template-vs-state compare cannot see
 * it (the declared name did not change), so each such row this diff plans as
 * an UPDATE is marked `providerReplacement`, which `cdkd diff`, its
 * `--fail-on destructive` and the deploy's `--require-approval destructive`
 * read as a replacement, and its id seeds the replacement pass, so its
 * readers are promoted as a replaced resource's are.
 *
 * `renameIds` comes from records alone (`prefixRenameIdsForPlan`); only a row
 * the deploy hands to the provider is marked: an UPDATE with a property change
 * that is not only a `NoEcho` promotion (the engine settles that one with the
 * value in hand and may send nothing). A `NO_CHANGE` row, an attribute-only
 * one, a record of another type, or one on Cloud Control (whose update never
 * renames) is left as diffed. Called again after each promotion round with the
 * ids marked so far in `marked`, since a promoted reader is updated too.
 * Returns the ids newly marked.
 */
export function markPrefixRenames(
  changes: Map<string, ResourceChange>,
  currentResources: Readonly<Record<string, ResourceState>>,
  renameIds: ReadonlySet<string> | undefined,
  marked: Set<string>
): string[] {
  const added: string[] = [];
  for (const logicalId of renameIds ?? []) {
    if (marked.has(logicalId)) continue;
    const change = changes.get(logicalId);
    const record = Object.hasOwn(currentResources, logicalId)
      ? currentResources[logicalId]
      : undefined;
    if (change?.changeType !== 'UPDATE' || record === undefined) continue;
    if (record.resourceType !== change.resourceType || record.provisionedBy === 'cc-api') continue;
    const propertyChanges = change.propertyChanges ?? [];
    if (!propertyChanges.some((pc) => pc.noEchoPromoted !== true)) continue;
    change.providerReplacement ??= PREFIX_RENAME_REASON;
    marked.add(logicalId);
    added.push(logicalId);
  }
  return added;
}
