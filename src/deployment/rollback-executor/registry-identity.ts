import type { ResourceState } from '../../types/state.js';
import {
  EQUAL_ID_HOOK_TYPES,
  equalIdScopeHidden,
  equalIdScopeOf,
  equalIdScopesProven,
} from '../type-change-guard.js';
import { namesSameResource } from '../superseded-resources.js';
import { isCustomResourceType } from '../../provisioning/custom-resource-secure-references.js';
import { isUsableIdentityValue } from '../recorded-identity-attributes.js';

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
 *   logical id, and adds readers.
 * - `namesCopy`: that, with no scope masked or missing on either side. Under the same logical id
 *   it is the copy (it lets the entry go, counts it recorded, or marks it kept by a policy); a
 *   masked or missing scope keeps holding.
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

// A custom resource's id is its handler's: two readable, different service tokens are two.
const otherHandlers = (record: ResourceState, copy: CopyRef): boolean => {
  if (!isCustomResourceType(copy.resourceType)) return false;
  const a = record.properties?.['ServiceToken'];
  const b = copy.properties?.['ServiceToken'];
  if (!isUsableIdentityValue(a) || !isUsableIdentityValue(b)) return false;
  // One function spelled two ways (an alias or a version) is one handler.
  const fn = (token: string): string =>
    /^(arn:[^:]+:lambda:[^:]+:\d{12}:function:[^:]+)(?::[^:]+)?$/.exec(token)?.[1] ?? token;
  return fn(a) !== fn(b);
};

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
