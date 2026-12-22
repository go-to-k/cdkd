/** Must stay import-free: scripts/refresh-cfn-schemas.mjs loads it under Node's type stripping. */

export interface ReadOnlyPathSets {
  readonly topLevel: ReadonlySet<string>;
  readonly paths: readonly string[];
  /** `*` in a segment array means "every element". */
  readonly elementPaths: ReadonlyArray<readonly string[]>;
}

/** Empty segments are kept on purpose: dropping one would yield a shorter, wider path. */
export function parseReadOnlyPropertyPointers(readOnly: unknown): string[][] {
  const result: string[][] = [];
  if (!Array.isArray(readOnly)) return result;
  for (const path of readOnly) {
    if (typeof path !== 'string') continue;
    if (!/^\/properties\/[^/]+/.test(path)) continue;
    result.push(path.slice('/properties/'.length).split('/').map(unescapeJsonPointerSegment));
  }
  return result;
}

export function readOnlyPathsFromSegments(
  segmentsList: ReadonlyArray<readonly string[]>
): ReadOnlyPathSets {
  const topLevel = new Set<string>();
  const paths: string[] = [];
  const elementPaths: (readonly string[])[] = [];
  for (const segments of segmentsList) {
    const head = segments[0];
    if (head === undefined || head === '') continue;
    topLevel.add(head);
    // A `[]` suffix is the drift matcher's leaf-only marker, so such keys are left out.
    const spellable = segments.every(
      (segment) => segment !== '' && !segment.includes('.') && !segment.endsWith('[]')
    );
    if (!spellable) continue;
    if (!segments.includes('*')) {
      paths.push(segments.join('.'));
    } else if (segments[segments.length - 1] !== '*') {
      elementPaths.push([...segments]);
    }
  }
  return { topLevel, paths, elementPaths };
}

function unescapeJsonPointerSegment(segment: string): string {
  return segment.replace(/~1/g, '/').replace(/~0/g, '~');
}
