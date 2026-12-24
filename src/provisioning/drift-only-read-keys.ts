import type { ResourceProvider } from '../types/resource.js';
import type { ResourceState } from '../types/state.js';
import { hasOwnKey } from '../utils/own-keys.js';
import { stampProviderOf } from './cc-unset-at-capture.js';

export interface DriftOnlyReadKeysSource {
  getDriftOnlyReadKeys(
    resourceType: string,
    properties: Record<string, unknown>
  ): readonly string[];
  getDriftOnlyKeptOnRemovalKeys?(resourceType: string): readonly string[];
}

/** Keys no ordinary read answers, so that a read without one shows nothing. */
export function driftOnlyReadKeysOf(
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

export function withCarriedKeys(
  deps: { providerRegistry: Parameters<typeof stampProviderOf>[0] },
  target: ResourceState,
  observed: Record<string, unknown>,
  prior: ResourceState | false | undefined,
  later?: readonly Record<string, unknown>[]
): Record<string, unknown> {
  if (prior === undefined || prior === false) return observed;
  const provider = stampProviderOf(deps.providerRegistry, target)?.provider;
  return withDriftOnlyKeysCarried(
    observed,
    provider,
    target.resourceType,
    target.properties,
    prior,
    later
  );
}
