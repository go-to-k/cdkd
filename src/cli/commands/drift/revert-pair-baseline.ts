/**
 * go-to-k/cdkd#8533: the drift baseline keys a provider's
 * `canonicalizeDriftPair` rewrites, to persist after a revert lands.
 *
 * Detection compares, and `drift --revert` sends, the pair-canonicalized
 * baseline (`compare-changes.ts`, `revert-outcome.ts`). When the canonicalizer
 * rewrites a drifted key on the baseline side (a security group's `::/0`
 * default its template's egress replaces, recorded by an earlier cdkd), AWS
 * holds the rewritten value once the revert lands, but the stored baseline
 * still holds the old one: drift reads clean through the canonicalizer, while
 * anything reading the stored baseline (the deploy-time advisory) never
 * learns the revert happened. Taken from the revert's own canonicalization (no
 * second call) and persisted through the narrowing write in `revert.ts`, which
 * redacts it as a narrowing and records a key only where the baseline holds it.
 */
import { isDeepStrictEqual } from 'node:util';

/**
 * Per drifted top-level key the stored baseline holds, the canonicalized
 * value where the canonicalizer changed it in the sent bag. A key it dropped
 * whole is left out: deleting it would read as unset at capture, which nothing
 * here proved. Empty without a stored observed baseline.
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
