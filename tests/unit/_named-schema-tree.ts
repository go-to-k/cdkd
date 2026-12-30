/**
 * The scalar tree less its scalar map values: a map's keys are the user's own, so a population of
 * members the schema names has none of them. The named members below a map stay, under `{}`.
 */
export function namedSchemaTree<T extends Record<string, unknown>>(tree: T): T {
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(tree)) {
    if (typeof child !== 'object' || child === null) {
      if (key !== '{}') out[key] = child;
      continue;
    }
    const named = namedSchemaTree(child as Record<string, unknown>);
    if (Object.keys(named).length > 0) out[key] = named;
  }
  return out as T;
}

/** `namedSchemaTree` less everything below a map. Its users' baselines do not count those yet. */
export function namedSchemaTreeAboveMaps<T extends Record<string, unknown>>(tree: T): T {
  const above = (node: Record<string, unknown>): Record<string, unknown> =>
    Object.fromEntries(
      Object.entries(node).flatMap(([key, child]) => {
        if (key === '{}') return [];
        if (typeof child !== 'object' || child === null) return [[key, child]];
        const kept = above(child as Record<string, unknown>);
        return Object.keys(kept).length > 0 ? [[key, kept]] : [];
      })
    );
  return above(tree) as T;
}
