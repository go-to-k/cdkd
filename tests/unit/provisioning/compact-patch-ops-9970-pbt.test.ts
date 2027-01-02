import fc from 'fast-check';
import { describe, expect, it } from 'vite-plus/test';
import { compactPatch } from '../../../src/provisioning/cloud-control/compact-patch-ops.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';
import { applyPatch } from './_json-patch.js';

type Bag = Record<string, unknown>;
const node: fc.Arbitrary<unknown> = fc.letrec((t) => ({
  node: fc.oneof(
    { depthSize: 'small', withCrossShrink: true },
    fc.constantFrom<unknown>('a', 'b', 'a/b~c', '', 0, 1, false),
    fc.array(t('node'), { maxLength: 5 }),
    fc.dictionary(fc.constantFrom('A', 'B', 'C/D~', '0'), t('node'), { maxKeys: 3, noNullPrototype: true })
  ),
})).node;
const NAMES = ['P', 'Q', 'Set'];
const bag = fc.dictionary(fc.constantFrom(...NAMES), node, { maxKeys: 3, noNullPrototype: true }) as fc.Arbitrary<Bag>;

/** What cdkd sends: each changed property whole. */
const wholePatch = (live: Bag, want: Bag): JsonPatchOp[] =>
  NAMES.flatMap((name): JsonPatchOp[] => {
    const path = `/${name}`;
    if (Object.hasOwn(want, name)) return [{ op: 'add', path, value: want[name] }];
    return Object.hasOwn(live, name) ? [{ op: 'remove', path }] : [];
  });
const sortSet = (model: unknown): unknown => {
  const set = (model as Bag)['Set'];
  return Array.isArray(set)
    ? { ...(model as Bag), Set: set.map((e) => JSON.stringify(e)).sort() }
    : model;
};
/** One member of `value` changed, at a random place. */
const edit = (value: unknown, picks: number[]): unknown => {
  const [pick = 0, ...rest] = picks;
  if (typeof value !== 'object' || value === null || rest.length === 0) return `new${pick}`;
  const copy = structuredClone(value) as Bag | unknown[];
  const keys = Object.keys(copy);
  if (keys.length === 0) return `new${pick}`;
  const key = keys[pick % keys.length]!;
  if (pick % 3 === 0 && Array.isArray(copy)) copy.splice(Number(key), pick % 2, 'in');
  else if (pick % 3 === 0) delete (copy as Bag)[key];
  else (copy as Bag)[key] = edit((copy as Bag)[key], rest);
  return copy;
};

describe('a shortened patch (#9970)', () => {
  const same = (live: Bag, want: Bag): void => {
    const whole = wholePatch(live, want);
    const short = compactPatch(live, whole, ['Set[]']);
    expect(sortSet(applyPatch(live, short))).toEqual(sortSet(applyPatch(live, whole)));
    expect(JSON.stringify(short).length).toBeLessThanOrEqual(JSON.stringify(whole).length);
  };

  it('ends with the same model as the whole properties, for any two models', () => {
    fc.assert(fc.property(bag, bag, same), { numRuns: 1500 });
  });

  it('ends with the same model after a small edit', () => {
    fc.assert(
      fc.property(bag, fc.array(fc.nat(30), { minLength: 1, maxLength: 5 }), (live, picks) =>
        same(live, edit(live, [...picks, 1]) as Bag)
      ),
      { numRuns: 1500 }
    );
  });

  it('applies several ops on one property in their order', () => {
    const live = { P: { A: ['x', 'y', 'z'], B: 'long enough to keep' } };
    const ops: JsonPatchOp[] = [
      { op: 'replace', path: '/P', value: { A: ['x', 'z'], B: 'long enough to keep' } },
      { op: 'replace', path: '/P/A', value: ['z', 'w'] },
      { op: 'remove', path: '/P/B' },
    ];
    expect(applyPatch(live, compactPatch(live, ops, []))).toEqual({ P: { A: ['z', 'w'] } });
  });

  it('compares the two spellings by the characters Cloud Control counts', () => {
    const live = { P: { A: '😀'.repeat(800), B: 'b'.repeat(1500) } };
    const value = { A: 'a'.repeat(1200), B: live.P.B };
    expect(compactPatch(live, [{ op: 'add', path: '/P', value }], [])).toHaveLength(1);
    expect(compactPatch(live, [{ op: 'add', path: '/P', value }], [])[0]!.path).toBe('/P/A');
  });

  it('keeps an op that inserts into a list', () => {
    const live = { P: [{ A: 'x'.repeat(50) }] };
    const insert: JsonPatchOp = { op: 'add', path: '/P/0', value: { A: 'x'.repeat(50), B: 1 } };
    expect(compactPatch(live, [insert], [])).toEqual([insert]);
  });

  it.each([
    ['a set', ['Set[]'], ['a', 'b', 'c', 'd'], ['a', 'c', 'd']],
    ['an ordered list that gets shorter', [], ['a', 'b', 'c', 'd'], ['a', 'c', 'd']],
    ['an ordered list with an insertion', [], ['a', 'b', 'c', 'd'], ['a', 'n', 'b', 'c', 'd']],
    ['an ordered list with a new last entry', [], ['a', 'b', 'c', 'd'], ['a', 'b', 'c', 'd', 'n']],
    ['an ordered list with a changed entry', [], ['a', 'b', 'c', 'd'], ['a', 'n', 'c', 'd']],
  ])('is refused when the live list moved: %s', (_, unordered, letters, wanted) => {
    const long = (list: string[]) => list.map((letter) => letter.repeat(80));
    const live = { Set: long(letters) };
    const whole: JsonPatchOp = { op: 'add', path: '/Set', value: long(wanted) };
    const short = compactPatch(live, [whole], unordered);
    expect(applyPatch(live, short)).toEqual({ Set: long(wanted) });
    expect(() => applyPatch({ Set: long(['d', 'c', 'a', 'b']) }, short)).toThrow('value mismatch');
  });
});
