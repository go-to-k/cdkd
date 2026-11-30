/**
 * `cdkd drift --revert` never replaces a resource (go-to-k/cdkd#6638).
 *
 * The revert hands a provider's `update()` the recorded baseline as the
 * desired bag (`UpdateContext.desiredFromAwsReadback`). A provider whose
 * `update()` would DELETE AND RE-CREATE the resource itself to reach that bag
 * (a new SNS subscription ARN, certificate, `sgr-` id, statement, API Gateway
 * resource or route) refuses instead, before any AWS call, with this error.
 * `revert-apply.ts` counts it as update-not-supported: the resource is reported
 * as not reverted, the run exits non-zero, and the line names
 * {@link REVERT_RECREATE_REMEDY}. A deploy never sets the flag, so its
 * replacement arms are unchanged.
 *
 * Re-creating a CHILD the revert exists to restore (a security group's inline
 * rule, an IAM policy version) is not a replacement of the resource and does
 * not go through here.
 */
import { ResourceUpdateNotSupportedError } from '../utils/error-handler.js';
import type { UpdateContext } from '../types/resource.js';

/**
 * How to re-create a resource a drift revert could not put back in place
 * (go-to-k/cdkd#7360).
 *
 * No single deploy flag does it. After a drift the template still matches
 * state, so `cdkd deploy` plans NO_CHANGE for the resource and never
 * dispatches it; `--replace` only acts inside an UPDATE that a provider
 * rejects (`deploy-engine/update-in-place.ts`). `--recreate-via-sdk-provider`
 * refuses a record not on Cloud Control and `--recreate-via-cc-api` would move
 * an SDK record onto Cloud Control (`recreate-targets/validate.ts`), so neither
 * re-creates it on its own route. The one-resource remedy comes first: a
 * stack destroy deletes every resource in the stack, data included.
 */
export const REVERT_RECREATE_REMEDY =
  're-create it by deploying the stack without it and then with it again (anything that references it ' +
  'has to come out with it), or by destroying and re-deploying the stack (which deletes every resource in ' +
  'the stack, with its data)';

/** Whether this `update()` call is a `cdkd drift --revert`. */
export function isDriftRevert(context: Pick<UpdateContext, 'desiredFromAwsReadback'> | undefined) {
  return context?.desiredFromAwsReadback === true;
}

/**
 * The refusal a provider throws when a revert would replace the resource.
 *
 * `reason` says what forces the replacement in cdkd-authored words, naming
 * property KEYS only: a value or physical id may be secret-derived, and the
 * message is printed on the revert's per-resource line.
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
  revertReplacementRefusals.add(refusal);
  return refusal;
}

/** The refusals {@link revertReplacementRefusal} built; their text already names the revert's remedy. */
const revertReplacementRefusals = new WeakSet<Error>();

/**
 * Whether `error` came from {@link revertReplacementRefusal} (go-to-k/cdkd#7362).
 * Any other `ResourceUpdateNotSupportedError` words a DEPLOY-path remedy
 * (`--replace`, a new resource version), which a drift revert cannot use.
 */
export function isRevertReplacementRefusal(error: unknown): boolean {
  return error instanceof Error && revertReplacementRefusals.has(error);
}
