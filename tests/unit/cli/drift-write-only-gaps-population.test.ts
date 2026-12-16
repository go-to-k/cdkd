/**
 * go-to-k/cdkd#8427 / #8428: drift's write-only handling over EVERY registry
 * type's write-only paths (the committed snapshot), nested and under lists
 * included, whichever route reads the type. For each type a template holding a
 * sentinel at every write-only position, and a read holding the same
 * containers without them (no read returns a write-only value):
 * - the comparison's baseline (`withoutUnreadWriteOnlyLeaves`) equals the read
 *   and holds no sentinel, so nothing drifts and `--json` prints none;
 * - an SDK revert names every top-level key holding one
 *   (`sdkRevertWriteOnlyNames`), and fills every position on BOTH sides
 *   (`withWriteOnlyGapsFilled`), so the update sees the template's value.
 * A new type, or a new path on an old one, is covered by construction.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vite-plus/test';
import { WRITE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/write-only-snapshot.generated.js';
import {
  sdkRevertWriteOnlyNames,
  withWriteOnlyGapsFilled,
  withoutUnreadWriteOnlyLeaves,
} from '../../../src/cli/commands/drift/write-only-gaps.js';

const SENTINEL = 'wo-sentinel-8427';
type Bag = Record<string, unknown>;

/** The containers of every path, with a sentinel leaf when `leaves`. */
function build(paths: ReadonlyArray<readonly string[]>, leaves: boolean): Bag {
  const root: Bag = {};
  for (const path of paths) {
    let node: unknown = root;
    for (let i = 0; i < path.length; i++) {
      const segment = path[i]!;
      const last = i === path.length - 1;
      if (segment === '*') {
        // A one-element list: its element is the container below.
        const list = node as unknown[];
        if (last) {
          if (leaves && list.length === 0) list.push(SENTINEL);
          break;
        }
        if (list.length === 0) list.push(path[i + 1] === '*' ? [] : {});
        node = list[0];
        continue;
      }
      const record = node as Bag;
      if (last) {
        if (leaves && !(segment in record)) record[segment] = SENTINEL;
        break;
      }
      if (!(segment in record)) record[segment] = path[i + 1] === '*' ? [] : {};
      node = record[segment];
    }
  }
  return root;
}

/** Each type's paths, those leading through a leaf another path set left out. */
const population = [...WRITE_ONLY_PATHS_SNAPSHOT]
  .filter(([, paths]) => paths.length > 0)
  .map(([type, paths]) => {
    // A path that is a strict prefix of another names a container, not a leaf.
    const leaves = paths.filter(
      (p) => p.length > 0 && !paths.some((q) => q.length > p.length && p.every((s, i) => q[i] === s))
    );
    return { type, paths, leaves };
  });

describe('write-only positions across the registry snapshot (go-to-k/cdkd#8427, #8428)', () => {
  it('covers the population, nested and list paths included', () => {
    expect(population.length).toBeGreaterThan(400);
    const nested = population.filter((t) => t.leaves.some((p) => p.length > 1));
    const listed = population.filter((t) => t.leaves.some((p) => p.includes('*')));
    expect(nested.length).toBeGreaterThan(80);
    expect(listed.length).toBeGreaterThan(20);
    expect(listed.map((t) => t.type)).toEqual(
      expect.arrayContaining([
        'AWS::ElasticLoadBalancingV2::Listener',
        'AWS::ElasticLoadBalancingV2::ListenerRule',
      ])
    );
  });

  it('covers every SDK-routed type with a nested write-only path', () => {
    const source = readFileSync('src/provisioning/register-providers.ts', 'utf8');
    const sdkTypes = new Set([...source.matchAll(/register\(\s*'(AWS::[A-Za-z0-9:]+)'/g)].map((m) => m[1]!));
    expect(sdkTypes.size).toBeGreaterThan(100);
    const sdkNested = population.filter(
      (t) => sdkTypes.has(t.type) && t.leaves.some((p) => p.length > 1)
    );
    expect(sdkNested.length).toBeGreaterThan(15);
    expect(sdkNested.map((t) => t.type)).toContain('AWS::ElasticLoadBalancingV2::Listener');
  });

  for (const { type, leaves } of population) {
    it(`${type}: compares clean, prints no write-only value, and fills every position`, () => {
      const template = build(leaves, true);
      const read = build(leaves, false);
      expect(JSON.stringify(template)).toContain(SENTINEL);
      expect(JSON.stringify(read)).not.toContain(SENTINEL);

      const baseline = withoutUnreadWriteOnlyLeaves(template, read, leaves);
      expect(baseline).toEqual(read);
      expect(JSON.stringify(baseline)).not.toContain(SENTINEL);

      const names = sdkRevertWriteOnlyNames(template, read, leaves);
      expect(names.sort()).toEqual([...new Set(leaves.map((p) => p[0]!))].sort());

      const filled = withWriteOnlyGapsFilled(read, structuredClone(read), template, names, leaves);
      expect(filled.skipped).toEqual([]);
      expect(filled.desired).toEqual(template);
      expect(filled.previous).toEqual(template);
    });
  }
});
