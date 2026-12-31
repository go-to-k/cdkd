import type { ResourceState } from '../types/state.js';
import { hasOwnKey } from '../utils/own-keys.js';
import { acceptedRemovalsOf } from './cc-unset-at-capture.js';
import { unreadAtCaptureOf, unreadKeyOf } from './unread-keys.js';

type ReadonlyBag = Readonly<Record<string, unknown>>;

/**
 * The declared keys `read` returns and the baseline lacks: the cdkd that captured it did not read
 * them yet. A removal `drift --accept` took lacks its key too, but is listed.
 */
export function declaredKeysNotCaptured(
  record: Pick<
    ResourceState,
    'properties' | 'observedProperties' | 'acceptedRemovedKeys' | 'unreadKeysAtCapture'
  >,
  read: ReadonlyBag,
  observed: ReadonlyBag | undefined = record.observedProperties
): string[] {
  if (observed === undefined) return [];
  const known = new Set([
    ...acceptedRemovalsOf(record),
    ...unreadAtCaptureOf(record).map(unreadKeyOf),
  ]);
  return Object.keys(record.properties ?? {}).filter(
    (key) =>
      !hasOwnKey(observed, key) &&
      hasOwnKey(read, key) &&
      read[key] !== undefined &&
      !known.has(key)
  );
}

/** For a comparison only: state must not keep the note. */
export function withUncapturedKeysUnread(record: ResourceState, read: ReadonlyBag): ResourceState {
  const keys = declaredKeysNotCaptured(record, read);
  return keys.length === 0
    ? record
    : { ...record, unreadKeysAtCapture: [...unreadAtCaptureOf(record), ...keys] };
}
