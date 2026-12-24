import { dispatchedIntrinsicKeyOf } from './dispatched-intrinsic.js';

/** The property an attribute repeats, by name: `Value`, or `Endpoint.Port` inside `Endpoint`. */
export function propertyNamedBy(
  properties: unknown,
  attributeName: string
): { value: unknown } | undefined {
  if (properties === null || typeof properties !== 'object') return undefined;
  if (Object.hasOwn(properties, attributeName)) {
    return { value: (properties as Record<string, unknown>)[attributeName] };
  }
  let cursor: unknown = properties;
  for (const part of attributeName.split('.')) {
    if (cursor === null || typeof cursor !== 'object' || Array.isArray(cursor)) return undefined;
    if (dispatchedIntrinsicKeyOf(cursor) !== undefined || !Object.hasOwn(cursor, part)) {
      return undefined;
    }
    cursor = (cursor as Record<string, unknown>)[part];
  }
  return { value: cursor };
}
