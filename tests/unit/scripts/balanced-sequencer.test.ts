import { describe, it, expect } from 'vite-plus/test';
import type { TestSpecification } from 'vite-plus/test/node';
import {
  BalancedSequencer,
  assignShards,
  defaultWeight,
  loadUnitTimings,
} from '../../balanced-sequencer.js';

const ROOT = '/repo';

/** A sequencer over a fake vitest context: only what shard() / sort() read. */
function sequencer(
  shard: { index: number; count: number } | undefined,
  cached: Record<string, { duration: number; failed: boolean }> = {}
): BalancedSequencer {
  const ctx = {
    config: { root: ROOT, shard },
    cache: {
      getTestSpecificationResult: (spec: TestSpecification) => cached[spec.moduleId.slice(ROOT.length + 1)],
    },
  };
  return new BalancedSequencer(ctx as never);
}

const spec = (path: string, groupOrder = 0): TestSpecification =>
  ({ moduleId: `${ROOT}/${path}`, project: { name: '', config: { sequence: { groupOrder } } } }) as never;

describe('assignShards', () => {
  it('puts every path in exactly one shard, the same way on every call', () => {
    const paths = Array.from({ length: 50 }, (_, i) => `tests/unit/f${i}.test.ts`);
    const timings = Object.fromEntries(paths.map((p, i) => [p, (i * 37) % 101]));
    const a = assignShards(paths, timings, 4);
    expect([...a.keys()].sort()).toEqual([...paths].sort());
    expect(new Set(a.values())).toEqual(new Set([0, 1, 2, 3]));
    // Input order must not matter: every shard process sees the files in its own order.
    expect(assignShards([...paths].reverse(), timings, 4)).toEqual(a);
  });

  it('spreads heavy files across shards instead of splitting by count', () => {
    // Four 100-unit files and 96 one-unit files: a count split can put two heavy
    // files together; the weighted split gives each shard one.
    const heavy = ['h1', 'h2', 'h3', 'h4'].map((h) => `tests/unit/${h}.test.ts`);
    const light = Array.from({ length: 96 }, (_, i) => `tests/unit/l${i}.test.ts`);
    const timings = Object.fromEntries([...heavy.map((p) => [p, 100]), ...light.map((p) => [p, 1])]);
    const a = assignShards([...heavy, ...light], timings, 4);
    expect(new Set(heavy.map((p) => a.get(p)))).toEqual(new Set([0, 1, 2, 3]));
    const loads = [0, 0, 0, 0];
    for (const [p, s] of a) loads[s] = (loads[s] as number) + (timings[p] as number);
    expect(Math.max(...loads) - Math.min(...loads)).toBeLessThanOrEqual(1);
  });

  it('weighs a path with no record as the median', () => {
    const timings = { 'a.test.ts': 9, 'b.test.ts': 5, 'c.test.ts': 1 };
    expect(defaultWeight(timings)).toBe(5);
    expect(defaultWeight({})).toBe(1);
    // Weighing `new` 5 places a(9)->0, b(5)->1, new(5)->1, c(1)->0. Weighed 0
    // it would sort last and `c` would join `b` on shard 1 instead.
    const a = assignShards(['a.test.ts', 'b.test.ts', 'c.test.ts', 'new.test.ts'], timings, 2);
    expect(Object.fromEntries(a)).toEqual({ 'a.test.ts': 0, 'b.test.ts': 1, 'new.test.ts': 1, 'c.test.ts': 0 });
  });
});

describe('BalancedSequencer', () => {
  const files = ['tests/unit/a.test.ts', 'tests/unit/b.test.ts', 'tests/unit/c.test.ts', 'tests/unit/d.test.ts'];

  it('shard() returns disjoint parts whose union is every file', async () => {
    const parts = await Promise.all(
      [1, 2, 3].map((index) => sequencer({ index, count: 3 }).shard(files.map((p) => spec(p))))
    );
    const all = parts.flat().map((s) => s.moduleId);
    expect(all.sort()).toEqual(files.map((f) => `${ROOT}/${f}`).sort());
  });

  it('shard() without --shard returns the files unchanged', async () => {
    const specs = files.map((p) => spec(p));
    expect(await sequencer(undefined).shard(specs)).toBe(specs);
  });

  it('sort() runs failed files first, then heaviest first, a cached time over the recorded one', async () => {
    const timings = loadUnitTimings();
    const [heaviest] = Object.entries(timings).sort(([, a], [, b]) => b - a)[0] as [string, number];
    const sorted = await sequencer(undefined, {
      'tests/unit/cached-slow.test.ts': { duration: 10_000_000, failed: false },
      'tests/unit/failed.test.ts': { duration: 1, failed: true },
    }).sort([heaviest, 'tests/unit/cached-slow.test.ts', 'tests/unit/failed.test.ts'].map((p) => spec(p)));
    expect(sorted.map((s) => s.moduleId.slice(ROOT.length + 1))).toEqual([
      'tests/unit/failed.test.ts',
      'tests/unit/cached-slow.test.ts',
      heaviest,
    ]);
  });

  it('sort() keeps sequence.groupOrder ahead of failed-first and weight', async () => {
    const sorted = await sequencer(undefined, {
      'tests/unit/failed.test.ts': { duration: 1, failed: true },
    }).sort([spec('tests/unit/failed.test.ts', 1), spec('tests/unit/first-group.test.ts', 0)]);
    expect(sorted.map((s) => s.moduleId.slice(ROOT.length + 1))).toEqual([
      'tests/unit/first-group.test.ts',
      'tests/unit/failed.test.ts',
    ]);
  });

  it('the committed weights name files that exist', async () => {
    const { existsSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const keys = Object.keys(loadUnitTimings());
    expect(keys.length).toBeGreaterThan(1000);
    // A wrong root (keys missing `tests/unit/`) would weigh every file as the median.
    const missing = keys.filter((k) => !existsSync(resolve(import.meta.dirname, '../../..', k)));
    expect(missing.length / keys.length).toBeLessThan(0.1);
  });
});
