/**
 * Do not sort instead: drift compares lists by position, and a sort in the readback reorders only
 * one side.
 */
export function inDeclaredOrder<T>(
  live: readonly T[],
  keyOf: (entry: T) => string | undefined,
  declaredKeys: readonly unknown[] | undefined
): T[] {
  if (declaredKeys === undefined) return [...live];
  const taken = new Set<number>();
  const out: T[] = [];
  for (const key of declaredKeys) {
    if (typeof key !== 'string') continue;
    const index = live.findIndex((entry, i) => !taken.has(i) && keyOf(entry) === key);
    if (index < 0) continue;
    taken.add(index);
    out.push(live[index]!);
  }
  live.forEach((entry, i) => {
    if (!taken.has(i)) out.push(entry);
  });
  return out;
}
