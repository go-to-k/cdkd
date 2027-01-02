import { noteFailedCall } from '../utils/accepted-writes.js';
import { isTransientReadFailure } from './status-read-again.js';

interface Found<T> {
  value: T;
  failure?: unknown;
}

export type SharedLookups<T> = Map<string, Promise<Found<T>>>;

/**
 * One AWS lookup for every reader of `key`. A passing failure is not remembered, so a read sent
 * again looks it up again, and each reader that waited on the failed call is told.
 */
export async function sharedLookup<T>(
  lookups: SharedLookups<T>,
  key: string,
  look: () => Promise<T>,
  onFailure: (error: unknown) => T
): Promise<T> {
  const shared = lookups.get(key);
  if (shared !== undefined) {
    const { value, failure } = await shared;
    if (failure !== undefined) noteFailedCall(failure);
    return value;
  }
  const lookup = (async (): Promise<Found<T>> => {
    try {
      return { value: await look() };
    } catch (failure) {
      if (isTransientReadFailure(failure)) lookups.delete(key);
      return { value: onFailure(failure), failure };
    }
  })();
  lookups.set(key, lookup);
  return (await lookup).value;
}
