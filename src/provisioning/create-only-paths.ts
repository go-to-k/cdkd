/** Keep import-free: scripts/refresh-cfn-schemas.mjs loads this under Node's type stripping. */

export function parseCreateOnlyPropertyPointers(createOnly: unknown): string[][] {
  const result: string[][] = [];
  if (!Array.isArray(createOnly)) return result;
  for (const path of createOnly) {
    if (typeof path !== 'string') continue;
    if (!path.startsWith('/properties/')) continue;
    const segments = path
      .slice('/properties/'.length)
      .split('/')
      .map(unescapeJsonPointerSegment)
      .filter((segment) => segment.length > 0);
    if (segments.length > 0) {
      result.push(segments);
    }
  }
  return result;
}

function unescapeJsonPointerSegment(segment: string): string {
  return segment.replace(/~1/g, '/').replace(/~0/g, '~');
}
