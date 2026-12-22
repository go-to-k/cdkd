import type { PropertyChange, ResourceChange } from '../types/state.js';

/**
 * A propagated ceiling or `NoEcho` promotion is not certain and must never stand in for a certain
 * replacement.
 */
export function isCertainReplacement(pc: PropertyChange): boolean {
  return (
    pc.requiresReplacement &&
    pc.noEchoPromoted !== true &&
    pc.inPlacePropagated !== true &&
    pc.replacementPropagated !== true &&
    pc.provisionalReplacement !== true
  );
}

export function hasReplacementCeiling(change: ResourceChange): boolean {
  return (change.propertyChanges ?? []).some(
    (pc) => pc.requiresReplacement && pc.noEchoPromoted !== true && !isCertainReplacement(pc)
  );
}

/** A `prefixRename` row whose rows are all ceilings is NOT certain. */
export function updateReplacesForCertain(
  change: Pick<ResourceChange, 'changeType' | 'resourceType' | 'propertyChanges'> | undefined,
  recordedType: string | undefined
): boolean {
  if (change?.changeType !== 'UPDATE') return false;
  if (recordedType !== undefined && recordedType !== change.resourceType) return true;
  return (change.propertyChanges ?? []).some(isCertainReplacement);
}

/** By the row's flags alone: its values may still hold a mask, a reference or an intrinsic. */
export function isPlainTemplateDiffRow(pc: PropertyChange): boolean {
  return (
    pc.replacementPropagated !== true &&
    pc.inPlacePropagated !== true &&
    pc.provisionalReplacement !== true &&
    pc.noEchoPromoted !== true &&
    pc.maskedExpressionChanged !== true &&
    pc.unsettled !== true &&
    pc.readProvenancePromoted !== true &&
    pc.updatePolicyReplacement !== true &&
    pc.newValueKnownAfterDeploy !== true
  );
}
