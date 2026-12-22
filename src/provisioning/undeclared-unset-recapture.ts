/**
 * Drift skips undeclared keys another writer set after an empty capture. The baseline keeps the
 * value as read, since rollback restores from it.
 */
import type { ResourceState } from '../types/state.js';
import { hasOwnKey, ownValue } from '../utils/own-keys.js';
import { isCapturedEmpty, siblingWrittenKeys } from './cc-unset-at-capture.js';

export { isCapturedEmpty };

export type PreviousCapture = Pick<
  ResourceState,
  'physicalId' | 'resourceType' | 'provisionedBy' | 'observedProperties' | 'undeclaredWrittenKeys'
>;

/** Pass `previous` only for an in-place update or revert, never a create or replacement. */
export function undeclaredWrittenKeysOf(
  observed: Record<string, unknown>,
  record: Pick<ResourceState, 'physicalId' | 'resourceType' | 'provisionedBy' | 'properties'>,
  previous: PreviousCapture | undefined
): string[] {
  const before = previous?.observedProperties;
  if (previous === undefined || before === undefined || !isRecord(before)) return [];
  if (previous.physicalId !== record.physicalId) return [];
  if (previous.resourceType !== record.resourceType) return [];
  if ((previous.provisionedBy ?? 'sdk') !== (record.provisionedBy ?? 'sdk')) return [];
  const declared = isRecord(record.properties) ? record.properties : {};
  const named = Array.isArray(previous.undeclaredWrittenKeys) ? previous.undeclaredWrittenKeys : [];
  const written = siblingWrittenKeys().get(record.resourceType);
  return Object.keys(observed)
    .filter((key) => {
      if (hasOwnKey(declared, key) || isCapturedEmpty(ownValue(observed, key))) return false;
      if (named.includes(key)) return true;
      if (hasOwnKey(before, key)) return isCapturedEmpty(ownValue(before, key));
      return written?.has(key) === true;
    })
    .sort();
}

export function stampUndeclaredWrittenKeys(
  record: Pick<ResourceState, 'undeclaredWrittenKeys'>,
  keys: readonly string[]
): void {
  if (keys.length === 0) delete record.undeclaredWrittenKeys;
  else record.undeclaredWrittenKeys = [...keys];
}

export function undeclaredWrittenDriftKeys(
  record: Pick<ResourceState, 'undeclaredWrittenKeys' | 'properties'>
): string[] {
  const named = Array.isArray(record.undeclaredWrittenKeys) ? record.undeclaredWrittenKeys : [];
  const declared = isRecord(record.properties) ? record.properties : {};
  return named.filter((key) => typeof key === 'string' && !hasOwnKey(declared, key));
}

/**
 * A replacing revert can keep the same physical id, so it is tracked by object identity and never
 * persisted.
 */
const replacedByRevert = new WeakSet<object>();

export function markReplacedByRevert<T extends object>(record: T): T {
  replacedByRevert.add(record);
  return record;
}

export function isReplacedByRevert(record: object): boolean {
  return replacedByRevert.has(record);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
