/**
 * Create-only credentials are stored only as ***: refuse a reader revert if the rollback discards
 * the producer's new copy, as the old value is unrecoverable.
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

/** Create-only credential types only; counting custom-resource NoEcho refuses unrelated readers. */
function declaresNoEchoAttribute(record: ResourceState | undefined): boolean {
  return record !== undefined && createOnlyCredentialAttributesOf(record.resourceType).length > 0;
}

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

export function unrestorableCredentialProducers(
  op: CompletedOperation,
  stateResources: Record<string, ResourceState>,
  producers: ReadonlySet<string>
): string[] {
  if (producers.size === 0 || op.changeType !== 'UPDATE' || isReplacementOp(op)) return [];
  const baseline = op.previousState;
  if (baseline === undefined) return [];
  // Any mask counts, not only noEchoLeaves coordinates: a parameter-chosen attribute name records
  // none. Fails closed.
  const maskedMarked =
    (noEchoLeavesOf(baseline) ?? []).some((coordinate) =>
      holdsMaskLeaf(valueAtCoordinate(baseline.properties, coordinate))
    ) || holdsMaskLeaf(baseline.properties);
  if (!maskedMarked) return [];
  return [...revertReferences(op, stateResources)]
    .filter((id) => id !== op.logicalId && producers.has(id))
    .sort();
}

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

export function isUnrestorableCredentialRefusal(error: unknown): boolean {
  return (
    error instanceof CdkdError &&
    (error as { code?: unknown }).code === ROLLBACK_CREDENTIAL_UNRESTORABLE
  );
}
