import { holdsMaskLeaf, isMaskLeaf } from '../recorded-secrecy.js';
import { isDynamicReferenceString } from '../rules.js';
import { subtreeHasDynamicReference, pathCrossesDottedKey } from './subtree.js';
import { RENDERED_DEFINITION_KEYS, definitionSourceCarriesSecret } from './definition.js';

/**
 * `path` is the drift comparator's: keys joined by `.`, never an array index. An ancestor object's
 * sibling reference must not count.
 */
export function isUncertifiedBaselineMaskPosition(
  properties: Record<string, unknown>,
  path: string
): boolean {
  // A dotted key makes the path ambiguous; fail closed and keep the `NoEcho` disposition.
  if (pathCrossesDottedKey(properties, path)) return false;
  // `properties` has no node matching the rendered `Definition`, so answer from the keys the
  // definition is built from.
  const [head] = path.split('.');
  if (head !== undefined && RENDERED_DEFINITION_KEYS.has(head)) {
    return definitionSourceCarriesSecret(properties);
  }
  let cursor: unknown = properties;
  for (const segment of path.split('.')) {
    if (typeof cursor === 'string') break;
    if (
      cursor === null ||
      typeof cursor !== 'object' ||
      Array.isArray(cursor) ||
      !Object.hasOwn(cursor, segment)
    ) {
      return false;
    }
    cursor = (cursor as Record<string, unknown>)[segment];
  }
  if (typeof cursor === 'string') {
    return isDynamicReferenceString(cursor) && !isMaskLeaf(cursor);
  }
  return subtreeHasDynamicReference(cursor) && !holdsMaskLeaf(cursor);
}
