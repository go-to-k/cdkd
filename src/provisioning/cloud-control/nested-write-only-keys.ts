import { isDeepStrictEqual } from 'node:util';
import type { UpdateContext } from '../../types/resource.js';
import {
  getSettledWriteOnlyPropertyPaths,
  holdsValueAt,
  writeOnlyKeysKeptWhenOmittedTable,
} from '../write-only-properties.js';

/**
 * Leave an unchanged write-only key out only if its value holds no write-only member and the last
 * read returned it; re-sending can trigger changes.
 */
export function keysCarryingNoWriteOnlyValue(
  resourceType: string,
  properties: Readonly<Record<string, unknown>>,
  context: Pick<UpdateContext, 'observedBeforeUpdate' | 'readModelOmittedKeys'> | undefined
): ReadonlySet<string> {
  const result = new Set<string>();
  const observedBefore = context?.observedBeforeUpdate;
  if (observedBefore === undefined) return result;
  const paths = getSettledWriteOnlyPropertyPaths(resourceType);
  const table = writeOnlyKeysKeptWhenOmittedTable().get(resourceType);
  for (const key of new Set(paths.map((path) => path[0]!))) {
    if (properties[key] === undefined || observedBefore[key] === undefined) continue;
    const listRow = table?.row.has(key) === true && !table.travelsWithEveryKey.has(key);
    if (listRow || table?.measuredBeside.has(key) === true) continue;
    if (context?.readModelOmittedKeys?.includes(key) === true) continue;
    if (paths.some((path) => path[0] === key && holdsValueAt(properties, path))) continue;
    result.add(key);
  }
  return result;
}

/** Only re-sent keys may cancel or re-add a kept-when-omitted row key. */
export function writeOnlyKeysSent(
  writeOnly: ReadonlySet<string>,
  readable: ReadonlySet<string>,
  desired: Readonly<Record<string, unknown>>,
  previous: Readonly<Record<string, unknown>>
): ReadonlySet<string> {
  return new Set(
    [...writeOnly].filter((k) => !readable.has(k) || !isDeepStrictEqual(desired[k], previous[k]))
  );
}
