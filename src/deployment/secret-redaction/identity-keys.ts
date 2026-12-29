import { isPlainObject } from './rules.js';
import { type RecordedSecretValues } from './pairs.js';
import { associationForSource, certifiedListForLeaf } from './certified-positions.js';

/**
 * Add only true identity fields. A pairing may only rewrite matched leaves, never delete or
 * reorder.
 */
const ARRAY_IDENTITY_KEYS = ['Name', 'Key'] as const;

export const METHOD_RESPONSE_PATHS = [
  ['MethodResponses'],
  ['Integration', 'IntegrationResponses'],
] as const;

export function hasResponseIdentities(list: unknown): boolean {
  // The SDK stringifies numeric CFn overrides, so they count for DELETE targets; never grant
  // numeric values readback identity.
  return Array.isArray(list) && (list.length === 0 || isUniquelyKeyedBy(list, 'StatusCode', true));
}

export function responsePositionsFor(
  value: unknown,
  source: readonly unknown[]
): number[] | undefined {
  if (
    !Array.isArray(value) ||
    value.length !== source.length ||
    !readbackIdentityKeyFor(value, source, ['StatusCode'])
  )
    return undefined;
  const positions = new Map(value.map((item, i) => [item.StatusCode, i]));
  const result: number[] = [];
  for (const item of source) {
    const index = positions.get((item as Record<string, unknown>)['StatusCode']);
    if (index === undefined) return undefined;
    result.push(index);
  }
  return result;
}

export function statusCodeKeyedListAt(
  resourceType: string | undefined,
  path: readonly (string | number)[]
): readonly string[] {
  return resourceType === 'AWS::ApiGateway::Method' &&
    METHOD_RESPONSE_PATHS.some(
      (keys) => keys.length === path.length && keys.every((key, i) => path[i] === key)
    )
    ? ['StatusCode']
    : [];
}

/** Identity keys that hold for the lists of one resource type only. */
export function listKeysOf(resourceType: string | undefined): readonly string[] {
  return resourceType === 'AWS::DynamoDB::GlobalTable' ? ['Region'] : [];
}

/** The keys that tell the items of this one list apart in a readback. */
export function readbackKeysAt(
  resourceType: string | undefined,
  path: readonly (string | number)[]
): readonly string[] {
  const keys = path.length === 1 && path[0] === 'Replicas' ? listKeysOf(resourceType) : [];
  return keys.length > 0 ? keys : statusCodeKeyedListAt(resourceType, path);
}

function isUniquelyKeyedBy(items: readonly unknown[], key: string, coerceNumber = false): boolean {
  if (items.length === 0) return false;
  const seen = new Set<string>();
  for (const item of items) {
    if (!isPlainObject(item) || !Object.hasOwn(item, key)) return false;
    const raw = item[key];
    const id = coerceNumber && typeof raw === 'number' ? String(raw) : raw;
    if (typeof id !== 'string' || id === '') return false;
    if (key === 'StatusCode' && !/^[1-5]\d{2}$/.test(id)) return false;
    if (seen.has(id)) return false;
    seen.add(id);
  }
  return true;
}

export function identityKeyFor(
  bag: readonly unknown[],
  source: readonly unknown[],
  // Keys valid for this one list of one resource type only; never add them to the shared list.
  scopedKeys: readonly string[] = []
): string | undefined {
  return firstIdentityKey(
    bag,
    source,
    scopedKeys.length ? [...ARRAY_IDENTITY_KEYS, ...scopedKeys] : ARRAY_IDENTITY_KEYS
  );
}

/**
 * A service-defined identity is exclusive: an extra Name or Key must not make ambiguous entries
 * look safe to pair.
 */
export function readbackIdentityKeyFor(
  bag: readonly unknown[],
  source: readonly unknown[],
  scopedKeys: readonly string[]
): string | undefined {
  return firstIdentityKey(bag, source, scopedKeys.length ? scopedKeys : ARRAY_IDENTITY_KEYS);
}

function firstIdentityKey(
  bag: readonly unknown[],
  source: readonly unknown[],
  keys: readonly string[]
): string | undefined {
  for (const key of keys) {
    if (isUniquelyKeyedBy(bag, key) && isUniquelyKeyedBy(source, key)) return key;
  }
  return undefined;
}

/**
 * Do not try skeleton matching per element: Join/Sub produce strings, so an array beside one is a
 * shape mismatch, not a position.
 */
export function positionListByCrossStackSource(
  bag: readonly unknown[],
  source: Record<string, unknown>,
  secrets: RecordedSecretValues
): unknown[] | undefined {
  const association = associationForSource(source, secrets);
  if (association === undefined) return undefined;
  return certifiedListForLeaf(secrets, association, bag);
}
