import type { UpdateContext } from '../types/resource.js';

type Bag = Readonly<Record<string, unknown>>;
type Unsettled =
  | Pick<UpdateContext, 'unsettledProperties' | 'unsettledRecordedValues' | 'previousIsAttempted'>
  | undefined;

export function has(bag: Bag | undefined, key: string): boolean {
  return bag !== undefined && Object.hasOwn(bag, key) && bag[key] != null;
}

/**
 * Whether a successful write declared the key. After a failed update `previous` holds AWS's
 * read-back of an unsettled key; a failed update's revert has the attempted values on both sides.
 */
export function wasRecorded(key: string, previous: Bag, context: Unsettled): boolean {
  if (context?.previousIsAttempted !== undefined) return false;
  return context?.unsettledProperties?.has(key) === true
    ? has(context.unsettledRecordedValues, key)
    : has(previous, key);
}

/** Also true when only a failed update sent the key, so AWS may hold it. */
export function mayBeHeld(key: string, previous: Bag, context: Unsettled): boolean {
  return has(previous, key) || context?.unsettledProperties?.has(key) === true;
}
