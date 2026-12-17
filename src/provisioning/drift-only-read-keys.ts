/**
 * Carry the keys a provider reads on drift only through a capture that does
 * not read them (go-to-k/cdkd#8554).
 *
 * `ResourceProvider.getDriftOnlyReadKeys` names top-level keys its
 * `readCurrentState` reads only against a recorded drift baseline (an EMR
 * cluster's policies the template does not declare), so a deploy makes no
 * AWS call for them. A capture after cdkd's own in-place write then lacks the
 * key, and installing it whole would drop a value `drift --accept` recorded
 * there: the next drift would report the accepted value again, and
 * `--revert` would remove it. The capture takes the previous baseline's
 * value instead, with no call.
 *
 * Only while BOTH templates name the key (neither declares it): a template
 * that declared it and no longer does was a real write (`update()` removed
 * it), and a newly declared one is read by the capture itself.
 */
import type { ResourceProvider } from '../types/resource.js';
import { hasOwnKey } from '../utils/own-keys.js';

/**
 * `observed` with each drift-only key it lacks taken from
 * `previous.observedProperties`, when the provider names the key for both
 * `properties` (the new template intent) and `previous.properties`. `observed`
 * by identity when nothing is carried. Pure.
 */
export function withDriftOnlyKeysCarried(
  observed: Record<string, unknown>,
  provider: Pick<ResourceProvider, 'getDriftOnlyReadKeys'> | undefined,
  resourceType: string,
  properties: Record<string, unknown> | undefined,
  previous:
    | {
        properties?: Record<string, unknown> | undefined;
        observedProperties?: Record<string, unknown> | undefined;
      }
    | undefined
): Record<string, unknown> {
  const baseline = previous?.observedProperties;
  if (provider?.getDriftOnlyReadKeys === undefined || baseline === undefined) return observed;
  const now = provider.getDriftOnlyReadKeys(resourceType, properties ?? {});
  const before = provider.getDriftOnlyReadKeys(resourceType, previous?.properties ?? {});
  let out = observed;
  for (const key of now) {
    if (!before.includes(key) || hasOwnKey(observed, key)) continue;
    if (!hasOwnKey(baseline, key) || baseline[key] === undefined) continue;
    if (out === observed) out = { ...observed };
    out[key] = structuredClone(baseline[key]);
  }
  return out;
}
