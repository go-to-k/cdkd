/**
 * go-to-k/cdkd#8171: what cdkd's own create / update SENT, for the proof that
 * a Cloud Control read model omits a key (`ResourceState.ccReadModelOmittedKeys`,
 * written by `observed-capture.ts`'s drain, read by
 * `provisioning/cc-readback-omitted-removals.ts`). A key counts as sent only
 * when the write's own patch carried it, so a key AWS lost out of band and the
 * update never resent is never "proven" omitted.
 */
import { isDeepStrictEqual } from 'node:util';
import type { ResourceState } from '../../types/state.js';

/**
 * go-to-k/cdkd#8171: what an own create / update SENT, for the read-back
 * omission proof: the top-level keys it wrote (a create every declared key; an
 * in-place update only the keys whose value changed, as its patch does) and
 * the record's earlier proven omissions, carried for keys this write did not
 * resend.
 */
export interface OwnWriteSent {
  readonly sent: readonly string[];
  readonly previousOmitted?: readonly string[] | undefined;
}

/**
 * The top-level keys of `desired` an own write sent: every key of a create
 * (`previous` undefined), else those whose value differs from `previous`. An
 * update passes the SAME pair its provider diffed, so a key that pair leaves
 * equal (a NoEcho-held one, #3729) is never counted.
 */
export function ownWriteSentKeys(
  desired: Record<string, unknown>,
  previous?: Record<string, unknown>
): string[] {
  return Object.keys(desired).filter(
    (key) => previous === undefined || !isDeepStrictEqual(previous[key], desired[key])
  );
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
 * What an in-place update sent (`update-in-place.ts`): a replacement inside
 * `update()` is a create; otherwise the keys its provider's pair differs at,
 * plus the record's earlier proof.
 */
export function ownWriteSentOf(
  replaced: boolean,
  desired: Record<string, unknown>,
  previous: Record<string, unknown>,
  record: Pick<ResourceState, 'ccReadModelOmittedKeys'>
): OwnWriteSent {
  return replaced
    ? { sent: ownWriteSentKeys(desired) }
    : { sent: ownWriteSentKeys(desired, previous), previousOmitted: record.ccReadModelOmittedKeys };
}
