import type { PrefixRenameDirection, ResourceChange, ResourceState } from '../../types/state.js';

/** Why the row's update re-creates the resource, shown by `cdkd diff` and the deploy plan. */
export const PREFIX_RENAME_REASON =
  'its name drops the stack-name prefix an earlier --prefix-user-supplied-names deploy gave it';

/** The same for a run that keeps the prefix (go-to-k/cdkd#7324). */
export const PREFIX_ADD_REASON =
  'its name gains the stack-name prefix --prefix-user-supplied-names gives it';

/** The reason {@link markPrefixRenames} shows for a direction. */
export function prefixRenameReason(direction: PrefixRenameDirection): string {
  return direction === 'adds-prefix' ? PREFIX_ADD_REASON : PREFIX_RENAME_REASON;
}

/**
 * go-to-k/cdkd#7316 / #7324: a role or managed policy whose declared name this
 * run derives in the other stack-name prefix form than the one it is recorded
 * under is renamed by its next update: a role or policy cannot be renamed in
 * place. The template-vs-state compare cannot see it (the declared name did
 * not change), so each such row this diff plans as an UPDATE is marked
 * `prefixRename`, and the ENGINE replaces it as it replaces a create-only
 * change (create first, the old copy deleted in the cleanup phase or kept under
 * `UpdateReplacePolicy: Retain`), never the provider's `update()`, which
 * deleted the old copy before the deploy succeeded and ignored Retain.
 *
 * Each template property change of the row is marked `requiresReplacement`,
 * as `planReplaceResourceTargets` marks a `--replace-resource` target, so every
 * reader of the replacement verdict (`cdkd diff`, `--fail-on destructive`,
 * `--require-approval destructive`, the plan's export and deferral checks)
 * sees one; a propagated change keeps its ceiling mark, so it stays "may be
 * replaced" until the deploy reads the value. A `NoEcho` promotion is left as
 * it is, and a row with only those is not marked: such a promotion recurs on
 * every deploy that passes the value, and the engine settles it with the value
 * in hand, so the decision is made there (`routeUnplannedPrefixRename`: a
 * late question and a create-first replacement when it sends an update), not
 * a "may be replaced" row every plan would carry. Its id seeds the replacement
 * pass, so its readers are promoted.
 *
 * `renames` comes from records alone (`prefixRenameIdsForPlan`). A `NO_CHANGE`
 * row, an attribute-only one, a record of another type, or one on Cloud
 * Control (whose update never renames) is left as diffed. Called again after
 * each promotion round with the ids marked so far in `marked`, since a
 * promoted reader is updated too. Returns the ids newly marked.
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
