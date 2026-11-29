/**
 * Generated invariant over EVERY unordered array path of the committed
 * registry snapshot (go-to-k/cdkd#7271, recurrence of #7238): for each path a
 * Cloud Control-routed record can carry, an AWS-side reorder of a two-element
 * list there is no drift, and a changed element is drift — through
 * `CloudControlProvider.getDriftUnorderedPaths` and `calculateResourceDrift`,
 * the pair `cdkd drift`, the `drift --revert` re-read and the deploy
 * convergence check all call (the re-read's own wiring is covered in
 * `cloud-control-unordered-drift-7271.test.ts`).
 *
 * Each case also runs with NO unordered path and no resource type (which would
 * add the schema paths itself, go-to-k/cdkd#7274), where the same reorder
 * must be drift: the comparator is positional unless a list is declared, so a
 * pass here can only come from the declaration.
 */
import { describe, it, expect } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import { SNAPSHOT_PATH } from '../../../scripts/refresh-registry-unordered-paths.ts';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';
import {
  matchesPathPrefix,
  orderSignificantIdArrayPaths,
} from '../../../src/analyzer/drift-normalize.js';

const capture = JSON.parse(readFileSync(SNAPSHOT_PATH, 'utf8')) as {
  types: Record<string, string[][]>;
};
const provider = new CloudControlProvider();

/** Element pairs of each shape the normalizer sorts; none id-like, none a `{Key}` tag. */
const SHAPES: ReadonlyArray<{ name: string; a: unknown; b: unknown; c: unknown }> = [
  { name: 'string', a: 'alpha', b: 'beta', c: 'gamma' },
  { name: 'number', a: 2, b: 1, c: 3 },
  { name: 'object', a: { V: 'alpha', N: 1 }, b: { V: 'beta', N: 2 }, c: { V: 'gamma', N: 3 } },
];

/**
 * A bag holding `list` at `segments`. An intermediate segment the snapshot
 * also names is an array, so it is built as a one-element list, as AWS reads it.
 */
function bagAt(segments: readonly string[], list: unknown[], arrays: ReadonlySet<string>): Record<string, unknown> {
  let value: unknown = list;
  for (let i = segments.length - 1; i >= 1; i--) {
    const prefix = segments.slice(0, i).join('.');
    const node: Record<string, unknown> = { [segments[i]!]: value };
    value = arrays.has(prefix) ? [node] : node;
  }
  return { [segments[0]!]: value };
}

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
          // Kept positional on purpose (go-to-k/cdkd#7274): neither the
          // provider nor the comparator may sort it.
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
    // Floor: the go-to-k/cdkd#7274 entries really reach schema paths.
    expect(kept).toBeGreaterThanOrEqual(20);
  });
});
