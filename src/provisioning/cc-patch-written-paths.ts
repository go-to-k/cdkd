/**
 * The property paths a Cloud Control patch wrote whole: each `add` / `replace` at its path. A
 * `remove` is never one: Cloud Control can report it applied while AWS keeps the value.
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
    if (op === 'add' || op === 'replace') {
      paths.push(segments);
    }
  }
  return paths;
}
