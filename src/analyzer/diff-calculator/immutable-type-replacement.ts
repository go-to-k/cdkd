import { hasNoUpdateHandler } from '../../provisioning/create-only-properties.js';
import type { ResourceChange, ResourceState } from '../../types/state.js';
import {
  hasReplacementCeiling,
  isCertainReplacement,
  isPlainTemplateDiffRow,
} from '../replacement-certainty.js';

export const NO_UPDATE_HANDLER_REASON = 'AWS cannot update this resource type in place';

/**
 * Marks each update Cloud Control is certain to refuse, which the deploy answers with a
 * replacement. Returns the newly marked ids: their readers may move too.
 */
export function markImmutableTypeReplacements(
  changes: ReadonlyMap<string, ResourceChange>,
  currentResources: Readonly<Record<string, ResourceState>>
): string[] {
  const added: string[] = [];
  for (const [logicalId, change] of changes) {
    if (change.changeType !== 'UPDATE') continue;
    const record = Object.hasOwn(currentResources, logicalId)
      ? currentResources[logicalId]
      : undefined;
    if (record?.provisionedBy !== 'cc-api' || record.resourceType !== change.resourceType) continue;
    if (!hasNoUpdateHandler(change.resourceType)) continue;
    const verdict = refusedUpdateVerdict(change);
    if (verdict === undefined || verdict === change.updateUnsupported) continue;
    if (change.updateUnsupported === undefined) added.push(logicalId);
    change.providerReplacement = NO_UPDATE_HANDLER_REASON;
    change.updateUnsupported = verdict;
  }
  return added;
}

/** `may` when only the deploy can tell whether anything is left to update. */
export function refusedUpdateVerdict(
  change: Pick<ResourceChange, 'propertyChanges'>
): 'will' | 'may' | undefined {
  const rows = (change.propertyChanges ?? []).filter((pc) => pc.noEchoPromoted !== true);
  if (rows.length === 0 || rows.some(isCertainReplacement)) return undefined;
  if (rows.some((pc) => !pc.requiresReplacement && isPlainTemplateDiffRow(pc))) return 'will';
  return hasReplacementCeiling({ propertyChanges: rows } as ResourceChange) ? undefined : 'may';
}
