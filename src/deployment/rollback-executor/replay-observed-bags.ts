/** `bag` with each key that differs between `before` and `after` as `after` has it. */
export function withChangedKeys(
  bag: Record<string, unknown>,
  before: Record<string, unknown>,
  after: Record<string, unknown>
): Record<string, unknown> {
  const changed = Object.keys(before).filter((key) => before[key] !== after[key]);
  if (changed.length === 0) return bag;
  const kept = Object.entries(bag).filter(([key]) => !changed.includes(key));
  const taken = Object.entries(after).filter(([key]) => changed.includes(key));
  return Object.fromEntries([...kept, ...taken]);
}

export const stringLeavesOf = (value: unknown): string[] =>
  typeof value === 'string'
    ? [value]
    : typeof value === 'object' && value !== null
      ? Object.values(value).flatMap(stringLeavesOf)
      : [];

export const pick = (
  bag: Record<string, unknown>,
  keys: readonly string[]
): Record<string, unknown> =>
  Object.fromEntries(keys.flatMap((key) => (Object.hasOwn(bag, key) ? [[key, bag[key]]] : [])));

/** An empty `noEchoLeaves` array marks nothing; a malformed value still counts as marked. */
export function marksNoEchoLeaf(field: unknown): boolean {
  return field !== undefined && !(Array.isArray(field) && field.length === 0);
}
