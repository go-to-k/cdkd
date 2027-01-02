import type { ResourceState } from '../../types/state.js';
import {
  EQUAL_ID_HOOK_TYPES,
  equalIdScopeHidden,
  equalIdScopeOf,
  equalIdScopesProven,
} from '../type-change-guard.js';
import { namesSameResource, otherHandlers } from '../superseded-resources.js';
import { isCustomResourceType } from '../../provisioning/custom-resource-secure-references.js';

/** A copy as the registry knows it: the resource it names, its scope from `properties`. */
export type CopyRef = Pick<ResourceState, 'physicalId' | 'resourceType'> &
  Partial<Pick<ResourceState, 'properties' | 'provisionedBy'>>;

const isRecord = (value: unknown): value is ResourceState =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as ResourceState).physicalId === 'string' &&
  (value as ResourceState).physicalId !== '';

// A bag with no scope in it may be a fallback that knows nothing: it tells no copy apart.
// A Glue connection's id is its name; only its route tells two apart, which the identity compares.
export const scopeless = (copy: CopyRef): boolean =>
  EQUAL_ID_HOOK_TYPES.has(copy.resourceType) &&
  (Object.keys(copy.properties ?? {}).length === 0 ||
    (equalIdScopeOf(copy.resourceType, copy.properties) ?? []).every((v) => v === undefined));

/**
 * The registry's identity: a copy is its logical id's physical id of a type; an id scope only tells
 * two copies apart, never proves them one.
 * - `mayNameCopy`: the same id and type, scopes not proven different. It merges two notes of one
 *   logical id and adds readers. It also clears that id's listed row after a successful delete
 *   when the record masks the scope.
 * - `namesCopy`: the same check with a readable scope on both sides. Keeping a protected copy or
 *   counting it as recorded requires this stronger match.
 * - `provesCopy`: under another logical id, only readable, equal scopes prove the same resource
 *   (it lets that entry go too, or stops it reading its own resource).
 */
export function mayNameCopy(record: unknown, copy: CopyRef): boolean {
  if (!isRecord(record)) return false;
  if (record.physicalId !== copy.physicalId || record.resourceType !== copy.resourceType) {
    return false;
  }
  if (otherHandlers(record, copy)) return false;
  return scopeless(record) || scopeless(copy) || namesSameResource(record, copy as ResourceState);
}

export function namesCopy(record: unknown, copy: CopyRef): boolean {
  return (
    mayNameCopy(record, copy) &&
    // An empty bag proves nothing: it may be a fallback for any scope.
    !scopeless(record as ResourceState) &&
    !scopeless(copy) &&
    !equalIdScopeHidden(
      (record as ResourceState).resourceType,
      (record as ResourceState).properties
    ) &&
    !equalIdScopeHidden(copy.resourceType, copy.properties)
  );
}

export function provesCopy(record: unknown, copy: CopyRef): boolean {
  return (
    // A custom resource's id is its handler's: two handlers may answer the same one.
    !isCustomResourceType(copy.resourceType) &&
    namesCopy(record, copy) &&
    equalIdScopesProven(copy.resourceType, (record as ResourceState).properties, copy.properties) &&
    (copy.resourceType !== 'AWS::Glue::Connection' ||
      ((record as ResourceState).provisionedBy === 'cc-api') === (copy.provisionedBy === 'cc-api'))
  );
}
