import { describe, expect, it } from 'vite-plus/test';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';
import { sameScalarText } from '../../../src/analyzer/drift-scalar-text.js';
import { projectOntoDeclared } from '../../../src/provisioning/drift-declared-projection.js';

/**
 * go-to-k/cdkd#8430: the comparator's scalar rule, over the input space
 * rather than the one instance: every pair of these scalars, at every
 * position a property can hold one (top level, nested object, list element,
 * object inside an unordered list element), compares equal exactly when the
 * two are one value or a string and a non-string of identical text.
 */
const SCALARS: readonly (string | number | boolean)[] = [
  '604800',
  604800,
  '07',
  7,
  '7',
  '7.0',
  '1e3',
  1000,
  '0',
  0,
  '-0',
  '',
  'true',
  true,
  'True',
  'false',
  false,
  'null',
  'abc',
];

const POSITIONS: ReadonlyArray<[string, (v: unknown) => Record<string, unknown>, string[]]> = [
  ['top level', (v) => ({ P: v }), []],
  ['nested object', (v) => ({ P: { A: { B: v } } }), []],
  ['list element', (v) => ({ P: ['x', v] }), []],
  ['member of an element of an unordered list', (v) => ({ P: [{ K: 'z' }, { K: 'a', V: v }] }), ['P']],
];

/** The oracle, written out: one value, or one text spelled in two types. */
function oneValue(a: string | number | boolean, b: string | number | boolean): boolean {
  if (a === b) return true;
  if (typeof a === typeof b) return false;
  return String(a) === String(b);
}

describe('a scalar spelled in two types (go-to-k/cdkd#8430)', () => {
  const pairs = SCALARS.flatMap((a) => SCALARS.map((b) => [a, b] as const));

  it('covers a floor of pairs on each side of the rule', () => {
    expect(pairs.filter(([a, b]) => a !== b && oneValue(a, b)).length).toBe(10);
    expect(pairs.filter(([a, b]) => !oneValue(a, b)).length).toBeGreaterThan(250);
  });

  it.each(POSITIONS)('at %s, drift is reported exactly when the values differ', (_label, at, unordered) => {
    for (const [a, b] of pairs) {
      const drifts = calculateResourceDrift(at(a), at(b), { unorderedPaths: unordered });
      expect({ a, b, drifted: drifts.length > 0 }).toEqual({ a, b, drifted: !oneValue(a, b) });
    }
  });

  it('the predicate and the declared-member projection agree with the oracle', () => {
    for (const [a, b] of pairs) {
      expect({ a, b, same: sameScalarText(a, b) }).toEqual({
        a,
        b,
        same: typeof a !== typeof b && oneValue(a, b),
      });
      expect(projectOntoDeclared(a, b)).toBe(typeof a !== typeof b && oneValue(a, b) ? a : b);
    }
  });

  it('pairs an unordered list by one text, whichever side spells it as a string', () => {
    const template = { P: [{ K: 'a', T: '3600' }, { K: 'a', T: '60' }] };
    const read = { P: [{ K: 'a', T: 60 }, { K: 'a', T: 3600 }] };
    expect(calculateResourceDrift(template, read, { unorderedPaths: ['P'] })).toEqual([]);
    expect(
      calculateResourceDrift(template, { P: [{ K: 'a', T: 60 }, { K: 'a', T: 7200 }] }, { unorderedPaths: ['P'] })
    ).toHaveLength(1);
  });
});
