/**
 * `drift --revert` never replaces a resource: an `update()` that would delete and re-create it
 * must refuse before any AWS call.
 */
import { ResourceUpdateNotSupportedError } from '../utils/error-handler.js';
import type { UpdateContext } from '../types/resource.js';

export const REVERT_RECREATE_REMEDY =
  're-create it by deploying the stack without it and then with it again (anything that references it ' +
  'has to come out with it), or by destroying and re-deploying the stack (which deletes every resource in ' +
  'the stack, with its data)';

export function isDriftRevert(context: Pick<UpdateContext, 'desiredFromAwsReadback'> | undefined) {
  return context?.desiredFromAwsReadback === true;
}

/**
 * `reason` names property KEYS only: values and physical ids may be secret-derived, and the
 * message is printed.
 */
export function revertReplacementRefusal(
  resourceType: string,
  logicalId: string,
  reason: string
): ResourceUpdateNotSupportedError {
  const refusal = new ResourceUpdateNotSupportedError(
    resourceType,
    logicalId,
    `${reason}, so reverting it would replace it, and a drift revert never replaces a ` +
      `resource. Nothing was changed; ${REVERT_RECREATE_REMEDY}`
  );
  return markRevertOwnedRefusal(refusal);
}

const revertOwnedRefusals = new WeakSet<Error>();

/**
 * A revert prints only marked refusals as written; other refusal text is replaced by
 * `REVERT_RECREATE_REMEDY`.
 */
export function markRevertOwnedRefusal<E extends Error>(error: E): E {
  revertOwnedRefusals.add(error);
  return error;
}

export function isRevertOwnedRefusal(error: unknown): boolean {
  return error instanceof Error && revertOwnedRefusals.has(error);
}
