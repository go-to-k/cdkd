/**
 * go-to-k/cdkd#8171: what cdkd's own create / update SENT, for the proof that
 * a Cloud Control read model omits a key (`ResourceState.ccReadModelOmittedKeys`,
 * written by `observed-capture.ts`'s drain, read by
 * `provisioning/cc-readback-omitted-removals.ts`). A key counts as sent only
 * when the PROVIDER reports it wrote it (`sentTopLevelKeys`: the Cloud Control
 * create's DesiredState, the update's add / replace paths, after the keys it
 * drops: null values, CloudFormation-ignored keys, renames), so a key AWS lost
 * out of band and the update never resent is never "proven" omitted.
 */
import type { ResourceState } from '../../types/state.js';

/**
 * go-to-k/cdkd#8171: what an own create / update SENT, for the read-back
 * omission proof, and the record's earlier proven omissions, carried for keys
 * this write did not resend.
 */
export interface OwnWriteSent {
  readonly sent: readonly string[];
  readonly previousOmitted?: readonly string[] | undefined;
  /** An in-place update of the recorded resource (not a create or replacement), go-to-k/cdkd#8255. */
  readonly inPlace?: true;
}

/**
 * The recorded keys an own write proves Cloud Control's read model omits: each
 * key it sent, or an earlier proof carried, that the read right after lacks.
 * Limited to keys the new record still holds; sorted.
 */
export function readModelOmittedKeys(
  own: OwnWriteSent,
  observed: Record<string, unknown>,
  properties: Record<string, unknown> | undefined
): string[] {
  const keys = new Set([...own.sent, ...(own.previousOmitted ?? [])]);
  return [...keys]
    .filter((key) => !Object.hasOwn(observed, key) && Object.hasOwn(properties ?? {}, key))
    .sort();
}

/**
 * What an own write sent, from the provider's result: a create (no `record`)
 * or a replacement inside `update()` proves only what it sent; an in-place
 * update also carries the record's earlier proof. A provider that does not
 * report what it wrote proves nothing new (an in-place update still carries
 * the earlier proof, which the read must still confirm); a create of such a
 * provider writes no proof at all.
 */
export function ownWriteSentOf(
  result: { readonly sentTopLevelKeys?: readonly string[]; readonly wasReplaced?: boolean },
  record?: Pick<ResourceState, 'ccReadModelOmittedKeys'>
): OwnWriteSent | undefined {
  const fresh = record === undefined || result.wasReplaced === true;
  if (fresh) {
    return result.sentTopLevelKeys === undefined ? undefined : { sent: result.sentTopLevelKeys };
  }
  return {
    sent: result.sentTopLevelKeys ?? [],
    previousOmitted: record.ccReadModelOmittedKeys,
    inPlace: true,
  };
}
