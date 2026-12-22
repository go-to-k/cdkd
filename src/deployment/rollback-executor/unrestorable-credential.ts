/**
 * go-to-k/cdkd#8832: a revert that cannot give a reader back a credential
 * the rollback is about to discard.
 *
 * A record holds a create-only credential (an `AWS::IAM::AccessKey`'s
 * `SecretAccessKey`) only as `***`, in
 * its own `attributes` and at every reader's `noEchoLeaves` coordinate. A
 * reader revert fills such a leaf from an AWS readback
 * (`substituteMarkedNoEchoLeaves`), and AWS holds what the failed deploy
 * wrote: the value minted by the producer's NEW copy. When the same rollback
 * discards that copy (reverses its replacement, or deletes what it created),
 * the readback hands the reader a credential that no longer exists, and the
 * old value is nowhere: cdkd never stored it. The classifier would also read
 * `***` against `***` as already reverted.
 *
 * Such a revert is refused before anything is sent, as a failure: the
 * replay's new-copy guard (`readersOnNewCopy`) then keeps the producer's new
 * copy, recorded, for the reader that still uses it. A re-run refuses the same
 * way, so the refusal names the way forward, never a re-run.
 */
import { holdsMaskLeaf } from '../secret-redaction/recorded-secrecy.js';
import { noEchoLeavesOf, valueAtCoordinate } from '../secret-redaction.js';
import { markNonRetryable } from '../retryable-errors.js';
import { CdkdError } from '../../utils/error-handler.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import { safeMsg } from '../../utils/display-safe.js';
import type { ResourceState } from '../../types/state.js';
import { createOnlyCredentialAttributesOf } from '../../provisioning/create-only-credential-attributes.js';
import { isReplacementOp } from './plan/classify.js';
import { revertReferences } from './plan.js';
import { shownLogicalId, rerunRollbackPhrase } from './messages.js';
import type { CompletedOperation, RollbackExecutorContext } from './types.js';

export const ROLLBACK_CREDENTIAL_UNRESTORABLE = 'ROLLBACK_CREDENTIAL_UNRESTORABLE';

/**
 * A create-only credential producer only (by type: in process the forward's
 * record carries `noEchoAttributeNames` only once a save positioned it). A
 * custom resource's `NoEcho` response is NOT counted: its copy being
 * discarded does not void a value a reader holds, and counting it refused
 * unrelated readers whose masked leaf came from a `NoEcho` parameter.
 */
function declaresNoEchoAttribute(record: ResourceState | undefined): boolean {
  return record !== undefined && createOnlyCredentialAttributesOf(record.resourceType).length > 0;
}

/**
 * The producers among `operations` whose current copy the rollback discards
 * (a replacement it reverses, a resource it created) and whose record
 * declares a `NoEcho` attribute: that copy minted a value its readers may
 * now hold.
 */
export function discardedNoEchoProducers(
  operations: readonly CompletedOperation[],
  stateResources: Record<string, ResourceState>
): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const op of operations) {
    if (op.changeType !== 'CREATE' && !isReplacementOp(op)) continue;
    const current = Object.hasOwn(stateResources, op.logicalId)
      ? stateResources[op.logicalId]
      : undefined;
    if (declaresNoEchoAttribute(current) || declaresNoEchoAttribute(op.previousState)) {
      ids.add(op.logicalId);
    }
  }
  return ids;
}

/**
 * The producers of `producers` whose discarded copy `op`'s in-place revert
 * cannot undo: `op` reads one (its records' dependencies) and its baseline
 * holds a marked `NoEcho` leaf only as the mask. Empty when the revert can
 * proceed.
 */
export function unrestorableCredentialProducers(
  op: CompletedOperation,
  stateResources: Record<string, ResourceState>,
  producers: ReadonlySet<string>
): string[] {
  if (producers.size === 0 || op.changeType !== 'UPDATE' || isReplacementOp(op)) return [];
  const baseline = op.previousState;
  if (baseline === undefined) return [];
  // Any mask in the baseline, not only at a `noEchoLeaves` coordinate: a
  // read whose attribute name a parameter chooses is masked with no
  // coordinate recorded, and a mask-to-mask match there would pass the revert
  // and leave the reader on a key the rollback deletes. Fails closed: a
  // reader holding an unrelated mask beside a discarded producer is refused
  // too.
  const maskedMarked =
    (noEchoLeavesOf(baseline) ?? []).some((coordinate) =>
      holdsMaskLeaf(valueAtCoordinate(baseline.properties, coordinate))
    ) || holdsMaskLeaf(baseline.properties);
  if (!maskedMarked) return [];
  return [...revertReferences(op, stateResources)]
    .filter((id) => id !== op.logicalId && producers.has(id))
    .sort();
}

/** The refusal for {@link unrestorableCredentialProducers}' non-empty answer. */
export function unrestorableCredentialRefusal(
  logicalId: string,
  producerIds: readonly string[],
  ctx: Pick<RollbackExecutorContext, 'nestedChildRevert' | 'nestedChildStack'>
): CdkdError {
  const named = producerIds.map(shownLogicalId).join(', ');
  const tail =
    ctx.nestedChildRevert === true
      ? ` Fix forward with ${proseQuoted(cdkdRemedy('cdkd deploy'), '`')} of the top-level stack, which finishes the rotation.`
      : ` Fix forward with ${proseQuoted(cdkdRemedy('cdkd deploy'), '`')}, which finishes the rotation, or leave ` +
        `${shownLogicalId(logicalId)} as the deploy made it with --orphan on ` +
        `${rerunRollbackPhrase(ctx, proseQuoted(cdkdRemedy('cdkd rollback'), '`'))}.`;
  return markNonRetryable(
    new CdkdError(
      safeMsg`Cannot roll ${shownLogicalId(logicalId)} back: it may now hold a secret minted by the new copy of ` +
        safeMsg`${named}, which this rollback would discard, and its previous value was a secret cdkd ` +
        `never stores (state keeps '***'), so cdkd cannot restore it. cdkd sent nothing and keeps the ` +
        safeMsg`new copy of ${named} for it; a re-run refuses the same way.` +
        tail,
      ROLLBACK_CREDENTIAL_UNRESTORABLE
    )
  );
}

/** Whether `error` is {@link unrestorableCredentialRefusal}'s. */
export function isUnrestorableCredentialRefusal(error: unknown): boolean {
  return (
    error instanceof CdkdError &&
    (error as { code?: unknown }).code === ROLLBACK_CREDENTIAL_UNRESTORABLE
  );
}
