/**
 * go-to-k/cdkd#9077: a list partly masked in the baseline sorts differently from AWS's real values,
 * so an unchanged list was compared in two orders. Every small list, order and masked member.
 */
import { describe, expect, it } from 'vite-plus/test';
import {
  calculateResourceDrift,
  equalModuloMask,
} from '../../../src/analyzer/drift-calculator.js';

type Bag = Record<string, unknown>;
const M = '***';
const permutations = <T>(items: readonly T[]): T[][] =>
  items.length < 2
    ? [[...items]]
    : items.flatMap((item, i) =>
        permutations(items.filter((_, j) => j !== i)).map((rest) => [item, ...rest])
      );

/** The change left, if any, once a mask stands for any value. */
const left = (state: Bag, aws: Bag, unorderedPaths: string[]): string[] =>
  calculateResourceDrift(state, aws, { unorderedPaths, unionWalkObjects: true })
    .filter((change) => !equalModuloMask(change.stateValue, change.awsValue, M))
    .map((change) => change.path);

const LISTS: Record<string, Bag[]> = {
  'the masked member sorts first': [
    { A: '9', B: 1 },
    { A: '5', B: 2 },
    { A: '1', B: 3 },
  ],
  'the masked member sorts last': [
    { A: 1, Z: '9' },
    { A: 2, Z: '1' },
  ],
  'a nested list': [
    { A: '9', L: [{ A: '3', B: 1 }, { A: '2', B: 2 }] },
    { A: '1', L: [{ A: '7', B: 3 }, { A: '6', B: 4 }] },
  ],
  'keyed by Key': [
    { Key: '9', Value: 'a' },
    { Key: '1', Value: 'b' },
  ],
};
const masked = (value: unknown, member: string): unknown =>
  Array.isArray(value)
    ? value.map((item) => masked(item, member))
    : value !== null && typeof value === 'object'
      ? Object.fromEntries(
          Object.entries(value).map(([k, v]) => [k, k === member ? M : masked(v, member)])
        )
      : value;

describe('an unordered list the baseline holds partly masked (#9077)', () => {
  it.each(Object.entries(LISTS))('%s', (label, live) => {
    // Such a list needs no declaration to be unordered.
    const unordered = label === 'keyed by Key' ? [] : ['L'];
    for (const member of ['A', 'Z', 'Key']) {
      const state = { L: masked(live, member) };
      for (const order of permutations(live)) {
        expect(left(state, { L: order }, unordered), JSON.stringify([state, order])).toEqual([]);
        const last = order.at(-1)!;
        for (const key of Object.keys(last).filter((k) => k !== member && k !== 'L')) {
          const edited = [...order.slice(0, -1), { ...last, [key]: 'edited' }];
          expect(left(state, { L: edited }, unordered), JSON.stringify(edited)).toEqual(['L']);
        }
      }
    }
  });

  it('a list AWS acts on in order still reports a reorder', () => {
    const live = LISTS['the masked member sorts first']!;
    expect(left({ L: masked(live, 'A') as Bag[] }, { L: [...live].reverse() }, [])).toEqual(['L']);
  });

  it('pairs a wider mask with what the narrower ones leave over', () => {
    const state = { L: [{ A: M, B: M }, { A: M, B: 1 }] };
    const aws = { L: [{ A: 'x', B: 1 }, { A: 'y', B: 2 }] };
    expect(left(state, aws, ['L'])).toEqual([]);
  });

  it('pairs masked ids, which only AWS sorts', () => {
    const arn = 'arn:aws:iam::1:role/';
    const state = { L: [M, `${arn}a`] };
    expect(left(state, { L: [`${arn}b`, `${arn}a`] }, [])).toEqual([]);
    expect(left(state, { L: [`${arn}b`, `${arn}c`] }, [])).toEqual(['L']);
  });
});
