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
 * learns the revert happened. Persisted through the narrowing write in
 * `revert.ts`, which records a key only where the baseline already holds it.
 */
import { isDeepStrictEqual } from 'node:util';
import type { ResourceProvider } from '../../../types/resource.js';
import type { ResourceState } from '../../../types/state.js';

/**
 * Per drifted top-level key the canonicalizer changed (never dropped) on the
 * baseline side, its canonicalized value. Empty when
 * the provider has no pair canonicalizer, the record no observed baseline, or
 * nothing changed. Computed from the STORED baseline, so a value comes from
 * the record itself unless the canonicalizer copies one from the read; the
 * caller redacts it as it redacts a narrowing.
 */
export async function pairRewrittenBaselineKeys(
  provider: Pick<ResourceProvider, 'canonicalizeDriftPair'>,
  resourceType: string,
  stateResource: Pick<ResourceState, 'observedProperties' | 'properties'>,
  awsProperties: Record<string, unknown>,
  driftedPaths: readonly string[]
): Promise<Record<string, unknown>> {
  const baseline = stateResource.observedProperties;
  if (!provider.canonicalizeDriftPair || baseline === undefined) return {};
  const pair = await provider.canonicalizeDriftPair(
    resourceType,
    baseline,
    awsProperties,
    stateResource.properties ?? {}
  );
  const drifted = new Set(driftedPaths.map((path) => path.split(/[.[]/, 1)[0] ?? ''));
  const out: Record<string, unknown> = {};
  for (const key of drifted) {
    if (!Object.hasOwn(baseline, key)) continue;
    // A key the canonicalizer dropped whole is left as recorded: deleting it
    // would read as unset at capture, which nothing here proved.
    if (!Object.hasOwn(pair.baseline, key) || pair.baseline[key] === undefined) continue;
    const next = pair.baseline[key];
    if (!isDeepStrictEqual(baseline[key], next)) out[key] = next;
  }
  return out;
}
