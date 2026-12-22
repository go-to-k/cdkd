import { describe, it, expect } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import { SNAPSHOT_PATH } from '../../../scripts/refresh-registry-unordered-paths.ts';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';
import { bagAt } from './unordered-path-bag.js';
import {
  matchesPathPrefix,
  orderSignificantIdArrayPaths,
} from '../../../src/analyzer/drift-normalize.js';

const capture = JSON.parse(readFileSync(SNAPSHOT_PATH, 'utf8')) as {
  types: Record<string, string[][]>;
};
const provider = new CloudControlProvider();

/** Fixture values must stay non-id-like and never `{Key}` tags. */
const SHAPES: ReadonlyArray<{ name: string; a: unknown; b: unknown; c: unknown }> = [
  { name: 'string', a: 'alpha', b: 'beta', c: 'gamma' },
  { name: 'number', a: 2, b: 1, c: 3 },
  { name: 'object', a: { V: 'alpha', N: 1 }, b: { V: 'beta', N: 2 }, c: { V: 'gamma', N: 3 } },
];


const types = Object.entries(capture.types);

describe('every snapshot path compares as a set (go-to-k/cdkd#7271)', () => {
  it('covers the real corpus (literal floor: an emptied snapshot fails here)', () => {
    expect(types.length).toBeGreaterThan(1000);
    expect(types.reduce((n, [, p]) => n + p.length, 0)).toBeGreaterThan(3000);
  });

  it.each(types)('%s', (type, paths) => {
    const declared = provider.getDriftUnorderedPaths(type);
    const arrays = new Set(paths.map((p) => p.join('.')));
    for (const segments of paths) {
      const at = segments.join('.');
      for (const { name, a, b, c } of SHAPES) {
        const label = `${type} ${at} (${name})`;
        const baseline = bagAt(segments, [a, b], arrays);
        const reordered = bagAt(segments, [b, a], arrays);
        const changed = bagAt(segments, [a, c], arrays);
        const opts = { unorderedPaths: declared, resourceType: type };
        if (matchesPathPrefix(at, orderSignificantIdArrayPaths(type))) {
          expect(declared, label).not.toContain(`${at}[]`);
          expect(calculateResourceDrift(baseline, reordered, opts).length, `${label}: kept ordered`).toBeGreaterThan(0);
          continue;
        }
        expect(calculateResourceDrift(baseline, reordered, opts), `${label}: reorder`).toEqual([]);
        expect(calculateResourceDrift(baseline, changed, opts).length, `${label}: change`).toBeGreaterThan(0);
        expect(
          calculateResourceDrift(baseline, reordered).length,
          `${label}: positional without the declaration`
        ).toBeGreaterThan(0);
      }
    }
  });

  it('never declares a list the drift normalizer keeps ordered', () => {
    let kept = 0;
    for (const [type] of types) {
      const ordered = orderSignificantIdArrayPaths(type);
      for (const path of provider.getDriftUnorderedPaths(type)) {
        expect(matchesPathPrefix(path.slice(0, -2), ordered), `${type} ${path}`).toBe(false);
      }
      kept += capture.types[type]!.filter((s) => matchesPathPrefix(s.join('.'), ordered)).length;
    }
    expect(kept).toBeGreaterThanOrEqual(20);
  });
});
