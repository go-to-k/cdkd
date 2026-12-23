import type { UpdateContext } from '../types/resource.js';

type Bag = Readonly<Record<string, unknown>>;
type Unsettled = Pick<UpdateContext, 'unsettledProperties' | 'unsettledRecordedValues'> | undefined;

function has(bag: Bag | undefined, key: string): boolean {
  return bag !== undefined && Object.hasOwn(bag, key) && bag[key] != null;
}

/**
 * After a failed update the previous side is AWS's read-back, which never holds a write-only key:
 * ask these, never `previous` alone, whether an update step has such a key to remove.
 */
export function wasRecorded(key: string, previous: Bag, context: Unsettled): boolean {
  return has(previous, key) || has(context?.unsettledRecordedValues, key);
}

/** Also true when only a failed update sent the key, so AWS may hold it. */
export function mayBeHeld(key: string, previous: Bag, context: Unsettled): boolean {
  return has(previous, key) || context?.unsettledProperties?.has(key) === true;
}
