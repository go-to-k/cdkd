import type { ResourceState } from '../../types/state.js';
import { namesSameResource } from '../superseded-resources.js';
import { EQUAL_ID_HOOK_TYPES, equalIdScopesAgree } from '../type-change-guard.js';
import { mentionsMask } from '../secret-redaction/recorded-secrecy.js';

/** A copy as the registry knows it: the resource it names, its scope from `properties`. */
export type CopyRef = Pick<ResourceState, 'physicalId' | 'resourceType'> &
  Partial<Pick<ResourceState, 'properties' | 'provisionedBy'>>;

/**
 * The registry's identity: the AWS resource (type, physical id, id scope), never the logical id or
 * the row that noted it. `namesCopy` answers true only when that is proven (it may let a copy go,
 * merge two, or count one recorded); `mayNameCopy` also when the scope is unknown (it only adds a
 * reader).
 */
// Two empty bags of a type whose id is shared prove nothing: either may be a fallback.
const sameBag = (a: ResourceState, b: CopyRef): boolean =>
  (a.provisionedBy === 'cc-api') === (b.provisionedBy === 'cc-api') &&
  !(
    (EQUAL_ID_HOOK_TYPES.has(a.resourceType) || a.resourceType === 'AWS::Glue::Connection') &&
    Object.keys(a.properties ?? {}).length === 0
  ) &&
  // A masked leaf hides which scope it was: two masked bags prove nothing either.
  !mentionsMask(a.properties) &&
  JSON.stringify(a.properties ?? {}) === JSON.stringify(b.properties ?? {});

export function mayNameCopy(record: unknown, copy: CopyRef): boolean {
  if (typeof record !== 'object' || record === null) return false;
  const named = record as ResourceState;
  if (typeof named.physicalId !== 'string' || named.physicalId === '') return false;
  return namesSameResource(named, copy as ResourceState);
}

export function namesCopy(record: unknown, copy: CopyRef): boolean {
  if (!mayNameCopy(record, copy)) return false;
  const named = record as ResourceState;
  // A bag equal to its own record names the same resource, readable scope or not.
  if (named === copy || sameBag(named, copy)) return true;
  return equalIdScopesAgree({
    resourceType: named.resourceType,
    physicalId: named.physicalId,
    oldProperties: named.properties,
    newProperties: copy.properties,
    oldLayer: named.provisionedBy,
    newLayer: copy.provisionedBy,
  });
}
