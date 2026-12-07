import type { PropertyChange } from '../types/state.js';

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
