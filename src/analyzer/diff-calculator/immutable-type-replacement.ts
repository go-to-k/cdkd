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
    if (remarkImmutableTypeReplacement(change, record)) added.push(logicalId);
  }
  return added;
}

/**
 * Decides the mark from the rows the change holds now, since a certain replacement or a removed row
 * may have dropped it. Returns whether the change is newly marked.
 */
export function remarkImmutableTypeReplacement(
  change: ResourceChange,
  record: ResourceState | undefined
): boolean {
  if (record?.provisionedBy !== 'cc-api' || record.resourceType !== change.resourceType) {
    return false;
  }
  if (!hasNoUpdateHandler(change.resourceType)) return false;
  const verdict = refusedUpdateVerdict(change);
  const marked = change.updateUnsupported !== undefined;
  if (verdict === undefined) {
    if (marked) {
      delete change.providerReplacement;
      delete change.updateUnsupported;
    }
    return false;
  }
  change.providerReplacement = NO_UPDATE_HANDLER_REASON;
  change.updateUnsupported = verdict;
  return !marked;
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
