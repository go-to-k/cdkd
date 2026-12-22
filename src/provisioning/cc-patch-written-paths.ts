/**
 * The property paths a Cloud Control patch wrote whole: each `add` / `replace` at its path, and a
 * `remove` only of a whole top-level property. A `remove` deeper down leaves the rest in place.
 */
export function patchWrittenValuePaths(
  ops: ReadonlyArray<{ readonly op?: unknown; readonly path?: unknown }>
): string[][] {
  const paths: string[][] = [];
  for (const { op, path } of ops) {
    if (typeof path !== 'string' || !path.startsWith('/')) continue;
    const segments = path
      .slice(1)
      .split('/')
      .map((segment) => segment.replace(/~1/g, '/').replace(/~0/g, '~'));
    if (segments.some((segment) => segment === '')) continue;
    if (op === 'add' || op === 'replace' || (op === 'remove' && segments.length === 1)) {
      paths.push(segments);
    }
  }
  return paths;
}
