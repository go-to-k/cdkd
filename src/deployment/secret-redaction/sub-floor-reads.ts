import { crossStackSourceKey } from './cross-stack.js';
import { MIN_NEEDLE_LENGTH } from './rules.js';

/**
 * Reads that served a NoEcho value no needle can find (go-to-k/cdkd#9447), keyed by
 * `crossStackSourceKey`: every leaf embedding one is positioned, whatever its length.
 */
// `false`: nothing can position the read, so its value must not be served.
export function noteSubFloorNoEchoRead(
  reads: Set<string> | undefined,
  key: string | undefined
): boolean {
  if (reads === undefined || key === undefined) return false;
  reads.add(key);
  return true;
}

/** Leaves of a NoEcho value no needle can find: text below the floor, and every number. */
export function subFloorLeavesOf(value: unknown, publicTokens: ReadonlySet<string>): string[] {
  const leaves = new Set<string>();
  const ancestors = new Set<object>();
  const walk = (node: unknown): void => {
    if (typeof node === 'number' || typeof node === 'boolean') {
      leaves.add(String(node));
      return;
    }
    if (typeof node === 'string') {
      if (node !== '' && node.length < MIN_NEEDLE_LENGTH && !publicTokens.has(node)) {
        leaves.add(node);
      }
      return;
    }
    if (node === null || typeof node !== 'object' || ancestors.has(node)) return;
    ancestors.add(node);
    for (const child of Object.values(node)) walk(child);
    ancestors.delete(node);
  };
  walk(value);
  return [...leaves];
}

export function readsSubFloorNoEchoRead(
  source: Record<string, unknown>,
  reads: ReadonlySet<string> | undefined
): boolean {
  if (reads === undefined || reads.size === 0) return false;
  const key = crossStackSourceKey(source);
  return key !== undefined && reads.has(key);
}
