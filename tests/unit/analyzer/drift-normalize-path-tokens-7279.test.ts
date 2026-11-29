/**
 * The two path segment tokens of `canonicalizeUnorderedArraysAtPaths`
 * (go-to-k/cdkd#7279): `<key>` matches any map key, `<item>` names the inner
 * lists of an array of arrays. A plain entry still never reaches an inner list.
 */
import { describe, it, expect } from 'vite-plus/test';
import { canonicalizeUnorderedArraysAtPaths as sortAt } from '../../../src/analyzer/drift-normalize.js';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';

describe('<key>: any map key (go-to-k/cdkd#7279)', () => {
  it('sorts the list under every key, a key holding dots included', () => {
    const bag = { Filter: { 'a.b.c': { Eq: ['y', 'x'] }, plain: { Eq: ['2', '1'] } } };
    expect(sortAt(bag, ['Filter.<key>.Eq[]'])).toEqual({
      Filter: { 'a.b.c': { Eq: ['x', 'y'] }, plain: { Eq: ['1', '2'] } },
    });
  });

  it('is leaf-only with [] and a subtree without it', () => {
    const bag = { M: { k: { L: ['b', 'a'], Inner: { L: ['d', 'c'] } } } };
    expect(sortAt(bag, ['M.<key>.L[]'])).toEqual({ M: { k: { L: ['a', 'b'], Inner: { L: ['d', 'c'] } } } });
    expect(sortAt(bag, ['M.<key>'])).toEqual({ M: { k: { L: ['a', 'b'], Inner: { L: ['c', 'd'] } } } });
  });

  it('matches one segment only, never a deeper or shallower path', () => {
    const bag = { M: { k: { j: { L: ['b', 'a'] } }, L: ['b', 'a'] } };
    expect(sortAt(bag, ['M.<key>.L[]'])).toEqual(bag);
  });
});

describe('<item>: the inner lists of an array of arrays (go-to-k/cdkd#7279)', () => {
  it('sorts each inner list when declared, and leaves the outer order alone', () => {
    expect(sortAt({ P: [['b', 'a'], ['d', 'c']] }, ['P.<item>[]'])).toEqual({ P: [['a', 'b'], ['c', 'd']] });
  });

  it('sorts the outer list of lists when the outer path is declared', () => {
    expect(sortAt({ P: [['z'], ['a']] }, ['P[]'])).toEqual({ P: [['a'], ['z']] });
  });

  it('never lets a plain entry reach an inner list', () => {
    expect(sortAt({ P: [['b', 'a']] }, ['P'])).toEqual({ P: [['b', 'a']] });
    expect(sortAt({ P: [['b', 'a']] }, ['P[]'])).toEqual({ P: [['b', 'a']] });
  });

  it('reaches an object list inside an inner list', () => {
    const bag = { G: [[{ Values: ['b', 'a'] }]] };
    expect(sortAt(bag, ['G.<item>.Values[]'])).toEqual({ G: [[{ Values: ['a', 'b'] }]] });
  });

  it('is not reached by a token subtree entry either', () => {
    // The outer list is sorted (the subtree reaches it), each inner list keeps its order.
    expect(sortAt({ F: { k: [['d', 'c'], ['b', 'a']] } }, ['F.<key>'])).toEqual({
      F: { k: [['b', 'a'], ['d', 'c']] },
    });
  });

  it('is not matched by <key>', () => {
    expect(sortAt({ P: [['b', 'a']] }, ['P.<key>[]'])).toEqual({ P: [['b', 'a']] });
  });
});

describe('through the comparator (go-to-k/cdkd#7279)', () => {
  it('reads a reordered map-value list as no drift for a type whose schema declares it', () => {
    const type = 'AWS::AccessAnalyzer::ArchiveRule';
    // The schema's `Filter` is a map of criteria keyed by property name.
    const map = (eq: string[]) => ({ Filter: { 'isPublic.x': { Eq: eq } } });
    expect(calculateResourceDrift(map(['a', 'b']), map(['b', 'a']), { resourceType: type })).toEqual([]);
    expect(calculateResourceDrift(map(['a', 'b']), map(['a', 'c']), { resourceType: type })).not.toEqual([]);
  });
});
