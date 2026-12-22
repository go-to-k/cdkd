/**
 * Keep import-free. JSON-encode, never separator-join: both halves can be attacker-chosen and
 * collide.
 */

function injectivePairKey(first: string, second: string): string {
  return JSON.stringify([first, second]);
}

/** `NaN` and `±Infinity` all encode as `null` and collide: never pass a computed number unchecked. */
export function injectiveKey(...parts: ReadonlyArray<string | number>): string {
  return JSON.stringify(parts);
}

/** Derived from the same encoder so it cannot drift; matches only keys of two or more parts. */
export function injectiveKeyPrefix(first: string): string {
  return JSON.stringify([first]).slice(0, -1) + ',';
}

export function producerRecordKey(stackName: string, region: string): string {
  return injectivePairKey(stackName, region);
}

export function producerCoordinateKey(stackName: string, exportOrOutputName: string): string {
  return injectivePairKey(stackName, exportOrOutputName);
}
