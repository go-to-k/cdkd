/**
 * Which failed reader updates of a rotated create-only credential may hold the new copy's value
 * in AWS (an update can land and still report failure). Equal MACs are `landed`; every doubt is
 * `unconfirmed`. Both keep the new copy. The plaintext read never outlives its MAC.
 */
import { createOnlyCredentialAttributesOf } from '../../provisioning/create-only-credential-attributes.js';
import { journaledCredentialReads, type CredentialRead } from '../credential-reads.js';
import { credentialHolding } from '../credential-holder-read.js';
import { isReplacementOp } from './plan/classify.js';
import type { CompletedOperation, FailedOperation, RollbackExecutorContext } from './types.js';
import { shownLogicalId } from './messages.js';
import { safeMsg } from '../../utils/display-safe.js';

export { setCredentialRereadDelayMs } from '../credential-holder-read.js';

export type LandedReaderVerdict = 'landed' | 'unconfirmed';

/** rotated producer logical id -> reader logical id -> verdict */
export type LandedCredentialReaders = Map<string, Map<string, LandedReaderVerdict>>;

async function verdictOf(
  reader: FailedOperation,
  read: CredentialRead | undefined,
  key: CompletedOperation,
  ctx: RollbackExecutorContext,
  unsettled: boolean
): Promise<LandedReaderVerdict | undefined> {
  if (unsettled || read === undefined || typeof key.physicalId !== 'string') return 'unconfirmed';
  const holding = await credentialHolding(
    {
      logicalId: reader.logicalId,
      resourceType: reader.resourceType,
      physicalId: reader.physicalId ?? reader.previousState?.physicalId,
      provisionedBy: reader.provisionedBy ?? reader.previousState?.provisionedBy,
      properties: reader.previousState?.properties,
      attribute: read.attribute,
      path: read.path,
    },
    { ...key, physicalId: key.physicalId },
    ctx
  );
  return holding === 'holds' ? 'landed' : holding === 'unknown' ? 'unconfirmed' : undefined;
}

function rotatedOps(operations: readonly CompletedOperation[]): CompletedOperation[] {
  return operations.filter(
    (op) =>
      isReplacementOp(op) &&
      createOnlyCredentialAttributesOf(op.resourceType).length > 0 &&
      typeof op.physicalId === 'string'
  );
}

/** A failed UPDATE that sent something; one journaled without its attempted bag was refused. */
function sentUpdate(op: FailedOperation): boolean {
  return op.changeType === 'UPDATE' && op.attemptedProperties !== undefined;
}

/** The reads of `key` by `reader`; an older journal without positions counts one unknown read. */
function readsOf(
  reader: FailedOperation,
  key: CompletedOperation
): Array<CredentialRead | undefined> {
  if (key.logicalId === reader.logicalId) return [];
  const reads = journaledCredentialReads(reader);
  return reads === undefined ? [undefined] : reads.filter((r) => r.producer === key.logicalId);
}

/**
 * Whether `op` reads a rotated credential among `operations`: its journal entry must outlive its
 * own replay until the rotation's step has run.
 */
export function readsRotatedCredential(
  op: FailedOperation,
  operations: readonly CompletedOperation[]
): boolean {
  return sentUpdate(op) && rotatedOps(operations).some((key) => readsOf(op, key).length > 0);
}

/**
 * The failed readers of each rotated credential among `operations` that may hold its new copy.
 * Makes no AWS call unless a failed UPDATE that sent something reads one.
 */
export async function landedCredentialReaders(
  operations: readonly CompletedOperation[],
  failedOperations: readonly FailedOperation[] | undefined,
  ctx: RollbackExecutorContext,
  failedUpdateUnsettled: (logicalId: string) => boolean = () => false
): Promise<LandedCredentialReaders> {
  const verdicts: LandedCredentialReaders = new Map();
  const note = (keyId: string, readerId: string, verdict: LandedReaderVerdict): void => {
    const forKey = verdicts.get(keyId) ?? new Map<string, LandedReaderVerdict>();
    if (forKey.get(readerId) !== 'unconfirmed') forKey.set(readerId, verdict);
    verdicts.set(keyId, forKey);
  };
  const rotated = rotatedOps(operations);
  if (rotated.length === 0) return verdicts;
  // A parent stack's reader of this child's Output is outside this replay: it cannot be read.
  if (ctx.nestedChildRevert === true) {
    for (const key of rotated) {
      for (const name of key.newCredentialOutputReads ?? [])
        note(key.logicalId, `Outputs.${name}`, 'unconfirmed');
    }
  }
  const checks: Array<Promise<void>> = [];
  for (const reader of failedOperations ?? []) {
    if (!sentUpdate(reader)) continue;
    const unsettled = failedUpdateUnsettled(reader.logicalId);
    for (const key of rotated) {
      for (const read of readsOf(reader, key)) {
        checks.push(
          verdictOf(reader, read, key, ctx, unsettled).then((verdict) => {
            if (verdict !== undefined) note(key.logicalId, reader.logicalId, verdict);
            else {
              ctx.logger.info(
                safeMsg`  Rollback: ${shownLogicalId(reader.logicalId)} does not hold the new credential of ${shownLogicalId(key.logicalId)} (checked against its keyed MAC)`
              );
            }
          })
        );
      }
    }
  }
  await Promise.all(checks);
  return verdicts;
}
