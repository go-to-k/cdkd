import type { StackState } from '../../../types/state.js';
import { stateBodyText } from '../../../state/state-body-text.js';

/**
 * go-to-k/cdkd#7687: the record as the deploy LOADED it, before anything
 * rewrites it in memory (a heal, a backfill, an adoption, a stamp).
 *
 * The no-change path saves when the record it is about to leave differs from
 * this, so a rewrite made before the diff reaches `state.json` without its
 * author adding a save trigger: a hand-written trigger list lost the first heal
 * that was not added to it (go-to-k/cdkd#7303), and every later deploy diffed
 * NO_CHANGE over the old value.
 *
 * Text, never a reference or a clone: an in-place edit of any record, at any
 * depth, cannot reach it. Normally the S3 body the record was parsed from
 * (`body`), which the load already holds, so a deploy pays nothing here and
 * only the no-change path serializes. Without one (no record yet, a legacy
 * key, a test double) the record is serialized now (`serialized`).
 */
export type LoadedRecordSnapshot =
  | { readonly body: string }
  | { readonly serialized: string }
  | undefined;

export function snapshotLoadedRecord(
  state: StackState,
  bodyText: string | undefined
): LoadedRecordSnapshot {
  if (bodyText !== undefined) return { body: bodyText };
  try {
    return { serialized: stateBodyText(state) };
  } catch {
    // Not JSON-shaped (no record a state load returns): see below.
    return undefined;
  }
}

/**
 * Whether the record was rewritten since {@link snapshotLoadedRecord}. Read on
 * the no-change path before it changes the record itself. Serialized as the
 * save serializes, so an `undefined` member over an absent one is no rewrite.
 * A body cdkd wrote round-trips byte-identical; one that does not (written by
 * hand, or another serializer) is re-parsed and compared as cdkd would write
 * it, so its formatting alone is no rewrite. A snapshot or record that cannot
 * be serialized answers `true`: the cost of that doubt is one save, where the
 * other answer could lose a rewrite.
 */
export function recordRewrittenSinceLoad(
  snapshot: LoadedRecordSnapshot,
  state: StackState
): boolean {
  if (snapshot === undefined) return true;
  try {
    const now = stateBodyText(state);
    if ('serialized' in snapshot) return now !== snapshot.serialized;
    if (now === snapshot.body) return false;
    return stateBodyText(JSON.parse(snapshot.body)) !== now;
  } catch {
    return true;
  }
}
