import { describe, expect, it } from 'vite-plus/test';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';
import { sameScalarText } from '../../../src/analyzer/drift-scalar-text.js';
import { projectOntoDeclared } from '../../../src/provisioning/drift-declared-projection.js';
import {
  scalarTypeTreeFor,
  type ScalarTypeTree,
} from '../../../src/provisioning/schema-scalar-coerce.js';
import { canonicalizeUnorderedArraysAtPaths } from '../../../src/analyzer/drift-normalize.js';

/**
 * go-to-k/cdkd#8430: the comparator's scalar rule, over the input space
 * rather than the one instance: every pair of these scalars, at every
 * position a property can hold one (top level, nested object, list element,
 * object inside an unordered list element), compares equal against a SENT
 * side (a template, a revert payload) exactly when the two are one value or a
 * string and a non-string of identical text, and read against read only when
 * they are one value (#6852).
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

/** Each position, the bag holding a value there, its unordered paths, and a schema tree typing it. */
const POSITIONS: ReadonlyArray<
  [string, (v: unknown) => Record<string, unknown>, string[], ScalarTypeTree]
> = [
  ['top level', (v) => ({ P: v }), [], { P: 's' }],
  ['nested object', (v) => ({ P: { A: { B: v } } }), [], { P: { A: { B: 'i' } } }],
  ['list element', (v) => ({ P: ['x', v] }), [], { P: { '[]': 's' } }],
  [
    'member of an element of an unordered list',
    (v) => ({ P: [{ K: 'z' }, { K: 'a', V: v }] }),
    ['P'],
    { P: { '[]': { K: 's', V: 'b' } } },
  ],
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

  it.each(POSITIONS)('at %s, drift is reported exactly when the values differ', (_label, at, unordered, tree) => {
    for (const [a, b] of pairs) {
      const sent = calculateResourceDrift(at(a), at(b), {
        unorderedPaths: unordered,
        sentScalarTypes: tree,
      });
      expect({ a, b, drifted: sent.length > 0 }).toEqual({ a, b, drifted: !oneValue(a, b) });
      // Read against read (#6852), and a sent side at a position its schema
      // does not type (a free-form JSON document): strict.
      for (const opts of [{}, { sentScalarTypes: { Other: 's' } as ScalarTypeTree }]) {
        const strict = calculateResourceDrift(at(a), at(b), { unorderedPaths: unordered, ...opts });
        expect({ a, b, drifted: strict.length > 0 }).toEqual({ a, b, drifted: a !== b });
      }
    }
  });

  it('a scalar where the schema has a container stays strict', () => {
    const tree: ScalarTypeTree = { P: { A: 's' } };
    expect(calculateResourceDrift({ P: '1' }, { P: 1 }, { sentScalarTypes: tree })).toHaveLength(1);
  });

  it('a free-form document under a typed property stays strict (a Pass state Result)', () => {
    const definition = (result: unknown) => ({ Definition: { States: { P: { Type: 'Pass', Result: result } } } });
    const tree: ScalarTypeTree = { DefinitionString: 's' };
    expect(calculateResourceDrift(definition('7'), definition(7), { sentScalarTypes: tree })).toHaveLength(1);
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
    // Keyed by type, the read's `3600` would sort before `"5"` (a digit sorts
    // after a quote) while the template's `"3600"` sorts after it: the two
    // sides would pair the wrong elements.
    const template = { P: [{ T: '3600' }, { T: '5' }] };
    const read = { P: [{ T: '5' }, { T: 3600 }] };
    const opts = { unorderedPaths: ['P'], sentScalarTypes: { P: { '[]': { T: 'i' } } } as ScalarTypeTree };
    expect(calculateResourceDrift(template, read, opts)).toEqual([]);
    expect(calculateResourceDrift(template, { P: [{ T: '5' }, { T: 7200 }] }, opts)).toHaveLength(1);
    // A list of numbers and its strings sort by one text too.
    const ids = { sentScalarTypes: { P: { '[]': 'i' } } as ScalarTypeTree, unorderedPaths: ['P'] };
    expect(calculateResourceDrift({ P: ['2', '10'] }, { P: [10, 2] }, ids)).toEqual([]);
  });

  it('read against read, twins differing only in a scalar type still pair by type', () => {
    const observed = { P: [{ V: 1 }, { V: '1' }] };
    const read = { P: [{ V: '1' }, { V: 1 }] };
    expect(calculateResourceDrift(observed, read, { unorderedPaths: ['P'] })).toEqual([]);
  });
});

describe('a typed scalar list spelled partly as strings (go-to-k/cdkd#8430)', () => {
  // AWS::Transfer::User PosixProfile.SecondaryGids: a set of numbers.
  const TYPE = 'AWS::Transfer::User';
  const bag = (gids: unknown[]) => ({ PosixProfile: { Uid: 1, Gid: 1, SecondaryGids: gids } });

  it('compares a sent [2, "10"] clean against the read [2, 10], and a changed member as drift', async () => {
    const tree = await scalarTypeTreeFor(TYPE);
    const opts = { resourceType: TYPE, sentScalarTypes: tree };
    expect(calculateResourceDrift(bag([2, '10']), bag([10, 2]), opts)).toEqual([]);
    expect(calculateResourceDrift(bag([2, '10']), bag([2, 11]), opts)).toHaveLength(1);
  });

  it('sorts a typed list inside an array of arrays (CloudWatch AccessGrant RowScopeGroups)', async () => {
    const type = 'AWS::CloudWatch::AccessGrant';
    const opts = { resourceType: type, sentScalarTypes: await scalarTypeTreeFor(type) };
    const grant = (values: unknown[]) => ({
      ScopedActions: [{ Resources: [{ RowScopeGroups: [[{ Field: 'f', Operator: 'eq', Values: values }]] }] }],
    });
    expect(calculateResourceDrift(grant([2, '10']), grant(['10', '2']), opts)).toEqual([]);
    expect(calculateResourceDrift(grant([2, '10']), grant(['2', '11']), opts)).toHaveLength(1);
  });

  it('keeps a mixed list off the tree in its order (two reads)', () => {
    expect(canonicalizeUnorderedArraysAtPaths({ P: [2, '1'] }, ['P[]'])).toEqual({ P: [2, '1'] });
  });
});
