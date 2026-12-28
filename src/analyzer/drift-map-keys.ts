import { hasPlainPrototype } from '../utils/own-keys.js';

/**
 * Maps AWS re-keys on read: the template's key is free text and a member of the entry names it.
 * An entry without the member is named by its key. Add a row only from a measurement.
 */
export const REKEYED_MAPS: Readonly<Record<string, { readonly map: string; readonly by: string }>> =
  {
    'AWS::Cognito::IdentityPoolRoleAttachment': { map: 'RoleMappings', by: 'IdentityProvider' },
  };

function isMap(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' && value !== null && !Array.isArray(value) && hasPlainPrototype(value)
  );
}

/** Gives the read's entries the keys `baseline` holds the same entries under. */
export function alignMapKeys(
  resourceType: string,
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>
): Record<string, unknown> {
  if (!Object.hasOwn(REKEYED_MAPS, resourceType)) return aws;
  const { map, by } = REKEYED_MAPS[resourceType]!;
  const held = Object.hasOwn(baseline, map) ? baseline[map] : undefined;
  const read = Object.hasOwn(aws, map) ? aws[map] : undefined;
  if (!isMap(held) || !isMap(read)) return aws;
  const nameOf = (key: string, entry: unknown): string => {
    const named = isMap(entry) ? entry[by] : undefined;
    return typeof named === 'string' ? named : key;
  };
  const heldKeys = new Map<string, string>();
  for (const [key, entry] of Object.entries(held)) {
    const name = nameOf(key, entry);
    if (!heldKeys.has(name)) heldKeys.set(name, key);
  }
  const entries = Object.entries(read);
  const renamed = entries.map(
    ([key, entry]) => [heldKeys.get(nameOf(key, entry)) ?? key, entry] as const
  );
  // Two entries under one key would drop one of them from the comparison.
  if (new Set(renamed.map(([key]) => key)).size !== entries.length) return aws;
  if (renamed.every(([key], i) => key === entries[i]![0])) return aws;
  return { ...aws, [map]: Object.fromEntries(renamed) };
}
