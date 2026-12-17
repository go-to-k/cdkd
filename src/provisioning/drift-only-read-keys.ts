/**
 * Carry the keys a provider reads on drift only through a capture that does
 * not read them (go-to-k/cdkd#8554).
 *
 * {@link DriftOnlyReadKeysSource.getDriftOnlyReadKeys} names top-level keys a
 * provider's `readCurrentState` reads only against a recorded drift baseline (an EMR
 * cluster's policies the template does not declare), so a deploy makes no
 * AWS call for them. A capture after cdkd's own in-place write then lacks the
 * key, and installing it whole would drop a value `drift --accept` recorded
 * there: the next drift would report the accepted value again, and
 * `--revert` would remove it. The capture takes the previous baseline's
 * value instead, with no call.
 *
 * Only while BOTH templates name the key (neither declares it): a template
 * that declared it and no longer does was a real write (`update()` removed
 * it), and a newly declared one is read by the capture itself. A key the
 * provider names KEPT on removal
 * ({@link DriftOnlyReadKeysSource.getDriftOnlyKeptOnRemovalKeys}: an ECS
 * service's gateway connector, CloudFormation parity, #5634) is not removed by
 * that update: the provider's own capture reads it on that one deploy, and a
 * rollback replay takes what the reverted forward op wrote (go-to-k/cdkd#8554).
 */
import type { ResourceProvider } from '../types/resource.js';
import type { ResourceState } from '../types/state.js';
import { hasOwnKey } from '../utils/own-keys.js';
import { stampProviderOf } from './cc-unset-at-capture.js';

/**
 * An optional provider hook beside `ResourceProvider` (kept out of that
 * interface's file, which is at its size cap): the top-level keys
 * `readCurrentState` reads only on a drift-path read (one given
 * `context.driftBaseline`), never right after cdkd's own write, for a record
 * whose template intent is `properties`. Pure, no AWS call.
 */
export interface DriftOnlyReadKeysSource {
  getDriftOnlyReadKeys(
    resourceType: string,
    properties: Record<string, unknown>
  ): readonly string[];
  /**
   * Opt-in: the drift-only keys whose removal from the template `update()`
   * does NOT write (it keeps the live value). Absent: every removal writes.
   */
  getDriftOnlyKeptOnRemovalKeys?(resourceType: string): readonly string[];
}

function driftOnlyReadKeysOf(
  provider: unknown,
  resourceType: string,
  properties: Record<string, unknown>
): readonly string[] {
  const hook = (provider as Partial<DriftOnlyReadKeysSource> | undefined)?.getDriftOnlyReadKeys;
  if (typeof hook !== 'function') return [];
  const keys = hook.call(provider, resourceType, properties);
  return Array.isArray(keys) ? keys.filter((key): key is string => typeof key === 'string') : [];
}

function keptOnRemovalKeysOf(provider: unknown, resourceType: string): readonly string[] {
  const hook = (provider as Partial<DriftOnlyReadKeysSource> | undefined)
    ?.getDriftOnlyKeptOnRemovalKeys;
  if (typeof hook !== 'function') return [];
  const keys = hook.call(provider, resourceType);
  return Array.isArray(keys) ? keys.filter((key): key is string => typeof key === 'string') : [];
}

/**
 * `observed` with each drift-only key it lacks taken from
 * `previous.observedProperties`, when the provider names the key for
 * `properties` (the new template intent), `previous.properties` and every
 * `forward` bag (a rollback's reverted templates: a forward deploy that
 * declared the key wrote it, and the revert removed it). A key kept on
 * removal is taken also when one of those declared it, since no write removed
 * it, from `forwardWritten` (the bag a reverted, COMPLETED forward op wrote,
 * which the removal-keeping revert leaves in AWS; the service revision echoes
 * a connector as sent) when that declares the key. Otherwise nothing: the
 * deploy that dropped the declaration has the provider's capture read it (a
 * recorded value could be stale, the connector deleted out of band since). `observed` by identity when nothing is carried. Pure.
 */
export function withDriftOnlyKeysCarried(
  observed: Record<string, unknown>,
  provider: ResourceProvider | undefined,
  resourceType: string,
  properties: Record<string, unknown> | undefined,
  previous:
    | {
        properties?: Record<string, unknown> | undefined;
        observedProperties?: Record<string, unknown> | undefined;
      }
    | undefined,
  forward: readonly (Record<string, unknown> | undefined)[] = [],
  forwardWritten?: Record<string, unknown>
): Record<string, unknown> {
  const baseline = previous?.observedProperties;
  if (baseline === undefined) return observed;
  const now = driftOnlyReadKeysOf(provider, resourceType, properties ?? {});
  if (now.length === 0) return observed;
  const before = [previous?.properties, ...forward].map((bag) =>
    driftOnlyReadKeysOf(provider, resourceType, bag ?? {})
  );
  const kept = keptOnRemovalKeysOf(provider, resourceType);
  const has = (bag: Record<string, unknown> | undefined, key: string): boolean =>
    bag !== undefined && hasOwnKey(bag, key) && bag[key] !== undefined;
  let out = observed;
  for (const key of now) {
    if (hasOwnKey(observed, key)) continue;
    let source: Record<string, unknown> | undefined;
    if (before.every((keys) => keys.includes(key))) source = baseline;
    else if (kept.includes(key) && has(forwardWritten, key)) source = forwardWritten;
    if (!has(source, key)) continue;
    if (out === observed) out = { ...observed };
    out[key] = structuredClone(source![key]);
  }
  return out;
}

/**
 * {@link withDriftOnlyKeysCarried} for the deploy's drain: `target`'s provider
 * from `deps.providerRegistry` (the route `target` records), `prior` the
 * record before an in-place update (`undefined` or `false` for any other
 * capture, a masked re-capture included, which carries nothing).
 */
export function withCarriedKeys(
  deps: { providerRegistry: Parameters<typeof stampProviderOf>[0] },
  target: ResourceState,
  observed: Record<string, unknown>,
  prior: ResourceState | false | undefined
): Record<string, unknown> {
  if (prior === undefined || prior === false) return observed;
  const provider = stampProviderOf(deps.providerRegistry, target)?.provider;
  return withDriftOnlyKeysCarried(
    observed,
    provider,
    target.resourceType,
    target.properties,
    prior
  );
}
