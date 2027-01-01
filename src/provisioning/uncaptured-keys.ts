import type { ResourceProvider } from '../types/resource.js';
import type { ResourceState } from '../types/state.js';
import { mentionsMask } from '../deployment/secret-redaction/recorded-secrecy.js';
import { subtreeHasDynamicReference } from '../deployment/secret-redaction/redact-path/subtree.js';
import { hasOwnKey } from '../utils/own-keys.js';
import { acceptedRemovalsOf } from './cc-unset-at-capture.js';
import { unreadAtCaptureOf, unreadKeyOf } from './unread-keys.js';

type ReadonlyBag = Readonly<Record<string, unknown>>;

/**
 * The declared keys `read` returns and the baseline lacks: the cdkd that captured it did not read
 * them yet. A removal `drift --accept` took lacks its key too, but is listed.
 */
export function declaredKeysNotCaptured(
  record: Pick<
    ResourceState,
    'properties' | 'observedProperties' | 'acceptedRemovedKeys' | 'unreadKeysAtCapture'
  >,
  read: ReadonlyBag,
  observed: ReadonlyBag | undefined = record.observedProperties
): string[] {
  if (observed === undefined) return [];
  const known = new Set([
    ...acceptedRemovalsOf(record),
    ...unreadAtCaptureOf(record).map(unreadKeyOf),
  ]);
  return Object.keys(record.properties ?? {}).filter(
    (key) =>
      !hasOwnKey(observed, key) &&
      hasOwnKey(read, key) &&
      read[key] !== undefined &&
      !known.has(key)
  );
}

/** For a comparison only: state must not keep the note. */
export function withUncapturedKeysUnread(record: ResourceState, read: ReadonlyBag): ResourceState {
  const keys = declaredKeysNotCaptured(record, read);
  return keys.length === 0
    ? record
    : { ...record, unreadKeysAtCapture: [...unreadAtCaptureOf(record), ...keys] };
}

/** The declared keys whose value the baseline does not know, so that only the template can say it. */
export function declaredKeysHeldByTemplate(record: ResourceState, read: ReadonlyBag): string[] {
  return unreadAtCaptureOf(withUncapturedKeysUnread(record, read)).filter((key) =>
    hasOwnKey(record.properties ?? {}, key)
  );
}

export function withoutKeys(
  bag: Record<string, unknown>,
  keys: ReadonlySet<string>
): Record<string, unknown> {
  return keys.size === 0
    ? bag
    : Object.fromEntries(Object.entries(bag).filter(([key]) => !keys.has(key)));
}

/**
 * Those of `keys` the provider's pair step adds to a baseline without them. Beside a reference or a
 * mask it can only copy what AWS holds, which would hide every difference there.
 */
export async function keysProviderCompletes(
  provider: ResourceProvider,
  record: ResourceState,
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>,
  keys: readonly string[]
): Promise<string[]> {
  if (keys.length === 0 || !provider.canonicalizeDriftPair) return [];
  const { resourceType, properties } = record;
  const side = (bag: Record<string, unknown>): Record<string, unknown> =>
    provider.canonicalizeDriftProperties?.(resourceType, bag) ?? bag;
  const without = side(withoutKeys(baseline, new Set(keys)));
  const pair = await provider.canonicalizeDriftPair(
    resourceType,
    without,
    side(aws),
    properties ?? {},
    record
  );
  return keys.filter(
    (key) =>
      hasOwnKey(pair.baseline, key) &&
      !hasOwnKey(without, key) &&
      !subtreeHasDynamicReference(properties?.[key]) &&
      !mentionsMask(properties?.[key])
  );
}

export const olderBaselineCompleted = (
  provider: ResourceProvider | undefined,
  resourceType: string,
  baseline: Record<string, unknown>,
  properties: Record<string, unknown> | undefined
): Record<string, unknown> =>
  provider?.completeOlderBaseline?.(resourceType, baseline, properties ?? {}) ?? baseline;
