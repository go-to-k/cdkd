/**
 * `sentUnshownKeys`: top-level keys whose read right after the last write did not show the value
 * cdkd sent, so the drift baseline may be the value that write replaced. Key names only.
 */
import type { ResourceState } from '../types/state.js';

export function sentUnshownKeysOf(record: unknown): ReadonlySet<string> {
  if (record === null || typeof record !== 'object') return new Set();
  const value = (record as { sentUnshownKeys?: unknown }).sentUnshownKeys;
  if (!Array.isArray(value)) return new Set();
  return new Set(value.filter((entry): entry is string => typeof entry === 'string'));
}

export function setSentUnshownKeys(record: ResourceState, keys: Iterable<string>): void {
  const sorted = [...new Set(keys)].sort();
  if (sorted.length > 0) record.sentUnshownKeys = sorted;
  else delete record.sentUnshownKeys;
}
