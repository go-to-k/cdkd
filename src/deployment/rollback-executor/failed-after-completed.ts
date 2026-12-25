import type { ResourceState } from '../../types/state.js';
import { isCustomResourceType } from '../../provisioning/custom-resource-secure-references.js';
import { attemptUsesCompletedCreate, readsRegeneratingSecret } from './regenerated-secrets.js';
import type { CompletedOperation, FailedOperation } from './types.js';

/** Whether this segment changed what the resource's record depends on, at any distance. */
function changedUpstream(
  logicalId: string,
  stateResources: Record<string, ResourceState>,
  completedOps: readonly CompletedOperation[]
): boolean {
  const changed = new Set(
    completedOps.filter((op) => op.changeType !== 'CREATE').map((op) => op.logicalId)
  );
  if (changed.size === 0) return false;
  const seen = new Set([logicalId]);
  for (const id of seen) {
    const record = Object.hasOwn(stateResources, id) ? stateResources[id] : undefined;
    for (const dependency of record?.dependencies ?? []) {
      if (changed.has(dependency)) return true;
      seen.add(dependency);
    }
  }
  return false;
}

/**
 * Whether a failed UPDATE is reverted only after the completed operations: it reads a secret they
 * regenerate, or it is a custom resource whose handler they restore.
 */
export function revertsAfterCompleted(
  op: FailedOperation,
  stateResources: Record<string, ResourceState>,
  completedOps: readonly CompletedOperation[]
): boolean {
  if (op.changeType !== 'UPDATE') return false;
  if (
    isCustomResourceType(op.resourceType) &&
    changedUpstream(op.logicalId, stateResources, completedOps)
  ) {
    return true;
  }
  return (
    readsRegeneratingSecret(op.logicalId, stateResources, completedOps) &&
    !attemptUsesCompletedCreate(op.attemptedProperties, completedOps)
  );
}
