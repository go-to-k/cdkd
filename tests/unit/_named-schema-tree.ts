/**
 * The scalar tree less its map values (`{}`): a map's keys are the user's own, so a population of
 * members the schema names has none of them.
 */
export function namedSchemaTree<T extends Record<string, unknown>>(tree: T): T {
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(tree)) {
    if (key === '{}') continue;
    if (typeof child !== 'object' || child === null) {
      out[key] = child;
      continue;
    }
    const named = namedSchemaTree(child as Record<string, unknown>);
    if (Object.keys(named).length > 0) out[key] = named;
  }
  return out as T;
}
