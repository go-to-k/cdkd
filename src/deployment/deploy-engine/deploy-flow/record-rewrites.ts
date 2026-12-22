import type { StackState } from '../../../types/state.js';
import { stateBodyText } from '../../../state/state-body-text.js';

/** Snapshot as text, never a reference or clone, so no in-place edit of the record can reach it. */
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
    return undefined;
  }
}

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
