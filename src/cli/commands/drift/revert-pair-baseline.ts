import { isDeepStrictEqual } from 'node:util';

/**
 * A key the canonicalizer dropped whole is left out: deleting it would read as unset at capture,
 * which is unproven.
 */
export function pairRewrittenKeys(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  storedBaseline: Record<string, unknown> | undefined,
  driftedPaths: readonly string[]
): Record<string, unknown> {
  if (storedBaseline === undefined) return {};
  const drifted = new Set(driftedPaths.map((path) => path.split(/[.[]/, 1)[0] ?? ''));
  const out: Record<string, unknown> = {};
  for (const key of drifted) {
    if (!Object.hasOwn(storedBaseline, key)) continue;
    if (!Object.hasOwn(after, key) || after[key] === undefined) continue;
    if (!isDeepStrictEqual(before[key], after[key])) out[key] = after[key];
  }
  return out;
}
