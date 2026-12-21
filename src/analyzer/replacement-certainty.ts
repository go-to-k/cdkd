import type { PropertyChange, ResourceChange } from '../types/state.js';

/**
 * Whether this property change replaces the resource for certain, rather than
 * as a CEILING the deploy settles: a propagated change (`inPlacePropagated` /
 * `replacementPropagated`) is replaced only if its resolved value moves, and a
 * `NoEcho` promotion never is (go-to-k/cdkd#4043).
 *
 * The one reading of "certain" shared by the destructive impact
 * (`WILL_REPLACE` vs `MAY_REPLACE`) and by every pass that drops a weaker
 * verdict because a stronger one covers it: a ceiling proves nothing, so it
 * must never stand in for a certain replacement (go-to-k/cdkd#7851).
 */
export function isCertainReplacement(pc: PropertyChange): boolean {
  return (
    pc.requiresReplacement &&
    pc.noEchoPromoted !== true &&
    pc.inPlacePropagated !== true &&
    pc.replacementPropagated !== true
  );
}

/**
 * Whether the change carries a replacement CEILING the deploy settles: a
 * propagated `requiresReplacement` (never a `NoEcho` promotion, which is never
 * replaced on). Beside a provider-replacement mark it means the deploy may
 * replace the resource itself, create-first, instead of the provider's
 * delete-then-create (go-to-k/cdkd#7851).
 */
export function hasReplacementCeiling(change: ResourceChange): boolean {
  return (change.propertyChanges ?? []).some(
    (pc) => pc.requiresReplacement && pc.noEchoPromoted !== true && !isCertainReplacement(pc)
  );
}

/**
 * Whether the deploy replaces this row for certain before it resolves any
 * value: an `UPDATE` with a certain replacing row ({@link isCertainReplacement}),
 * whose recorded type differs from the template's (issue #3036), or that a
 * prefix rename moves (`prefixRename`, replaced whatever its rows' flags say:
 * `provision-update.ts`'s `propertyDrivenReplacement`). The ONE
 * test behind the deploy's live label (`deploy-engine/provision.ts`) and
 * `cdkd diff`'s routing annotation (`diff-recursive/routes.ts`), and of the
 * plan-time Cloud Control removal checks, which skip a replaced row
 * (go-to-k/cdkd#8790). A `--recreate-via-*` target is the label's own
 * half: `cdkd diff` takes no such flag.
 */
export function updateReplacesForCertain(
  change:
    | Pick<ResourceChange, 'changeType' | 'resourceType' | 'propertyChanges' | 'prefixRename'>
    | undefined,
  recordedType: string | undefined
): boolean {
  if (change?.changeType !== 'UPDATE') return false;
  if (recordedType !== undefined && recordedType !== change.resourceType) return true;
  if (change.prefixRename !== undefined) return true;
  return (change.propertyChanges ?? []).some(isCertainReplacement);
}
