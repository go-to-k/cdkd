/**
 * The `insertionOrder: false` capture and its rendered snapshot
 * (go-to-k/cdkd#7271): `scripts/refresh-registry-unordered-paths.ts` reads the
 * registry schemas, `scripts/gen-unordered-paths.ts` renders the committed
 * capture into `src/provisioning/unordered-paths-snapshot.generated.ts`.
 */
import { describe, it, expect } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import {
  buildPositionalSetsSnapshot,
  buildSnapshot,
  serializeSnapshot,
  SNAPSHOT_PATH,
  unorderedArrayPaths,
} from '../../../scripts/refresh-registry-unordered-paths.ts';
import { driftPathOf, renderUnorderedPathsSnapshot } from '../../../scripts/gen-unordered-paths.ts';
import { UNORDERED_PATHS_SNAPSHOT } from '../../../src/provisioning/unordered-paths-snapshot.generated.js';

const capture = JSON.parse(readFileSync(SNAPSHOT_PATH, 'utf8')) as {
  inexpressible: number;
  types: Record<string, string[][]>;
};
const paths = (schema: Record<string, unknown>): string[] =>
  unorderedArrayPaths(schema).unordered.map((p) => p.join('.'));

describe('unorderedArrayPaths (go-to-k/cdkd#7271)', () => {
  it('captures only arrays marked insertionOrder: false; true and absent stay ordered', () => {
    expect(
      paths({
        properties: {
          Set: { type: 'array', insertionOrder: false, items: { type: 'string' } },
          List: { type: 'array', insertionOrder: true, items: { type: 'string' } },
          Plain: { type: 'array', items: { type: 'string' } },
          Scalar: { type: 'string', insertionOrder: false },
        },
      })
    ).toEqual(['Set']);
  });

  it('follows $ref definitions into array items, elements transparent', () => {
    expect(
      paths({
        definitions: {
          Condition: {
            type: 'object',
            properties: {
              Values: { type: 'array', insertionOrder: false, items: { type: 'string' } },
              PathPatternConfig: { $ref: '#/definitions/PathPattern' },
            },
          },
          PathPattern: {
            type: 'object',
            properties: { Values: { type: 'array', insertionOrder: false, items: { type: 'string' } } },
          },
          Conditions: { type: 'array', insertionOrder: false, items: { $ref: '#/definitions/Condition' } },
        },
        properties: { Conditions: { $ref: '#/definitions/Conditions' } },
      })
    ).toEqual(['Conditions', 'Conditions.PathPatternConfig.Values', 'Conditions.Values']);
  });

  it("takes the property's own insertionOrder over the definition it references", () => {
    expect(
      paths({
        definitions: { L: { type: 'array', insertionOrder: false, items: { type: 'string' } } },
        properties: { A: { $ref: '#/definitions/L', insertionOrder: true }, B: { $ref: '#/definitions/L' } },
      })
    ).toEqual(['B']);
  });

  it('leaves a path ordered when any one declaration of it is ordered', () => {
    expect(
      paths({
        properties: {
          P: {
            oneOf: [
              { type: 'object', properties: { L: { type: 'array', insertionOrder: false } } },
              { type: 'object', properties: { L: { type: 'array' } } },
            ],
          },
          Q: {
            anyOf: [
              { type: 'object', properties: { L: { type: 'array', insertionOrder: false } } },
              { type: 'object', properties: { L: { type: 'array', insertionOrder: false } } },
            ],
          },
        },
      })
    ).toEqual(['Q.L']);
  });

  it('names an array of arrays with <item> and a map value with <key>, each list on its own answer (go-to-k/cdkd#7279)', () => {
    const result = unorderedArrayPaths({
      definitions: {
        Inner: { type: 'array', insertionOrder: false, items: { type: 'string' } },
      },
      properties: {
        Matrix: {
          type: 'array',
          insertionOrder: false,
          items: { type: 'array', insertionOrder: false, items: { type: 'string' } },
        },
        OrderedOuter: { type: 'array', items: { $ref: '#/definitions/Inner' } },
        OrderedInner: { type: 'array', insertionOrder: false, items: { type: 'array', items: { type: 'string' } } },
        Map: {
          type: 'object',
          patternProperties: {
            '.*': {
              type: 'object',
              properties: { Eq: { type: 'array', insertionOrder: false, items: { type: 'string' } } },
            },
          },
        },
        Plain: { type: 'object', additionalProperties: { type: 'array', insertionOrder: false } },
      },
    });
    expect(result.unordered.map((p) => p.join('.'))).toEqual([
      'Map.<key>.Eq',
      'Matrix',
      'Matrix.<item>',
      'OrderedInner',
      'OrderedOuter.<item>',
      'Plain.<key>',
    ]);
    expect(result.inexpressible).toBe(0);
  });

  it('reads an array declared by `items` alone, and a property inside an allOf branch', () => {
    expect(
      paths({
        properties: {
          Untyped: { insertionOrder: false, items: { type: 'string' } },
          Merged: {
            allOf: [
              { type: 'object', properties: { L: { type: 'array', insertionOrder: false } } },
              { type: 'object', properties: { M: { type: 'string' } } },
            ],
          },
        },
      })
    ).toEqual(['Merged.L', 'Untyped']);
  });

  it('counts, and never captures, a list under a property name a dotted path cannot carry', () => {
    const result = unorderedArrayPaths({
      properties: {
        'Odd-Name': { type: 'array', insertionOrder: false, items: { type: 'string' } },
        Ok: { type: 'array', insertionOrder: false, items: { type: 'string' } },
      },
    });
    expect(result.unordered).toEqual([['Ok']]);
    expect(result.inexpressible).toBe(1);
  });

  it('stops at a cyclic $ref', () => {
    expect(
      paths({
        definitions: {
          Node: {
            type: 'object',
            properties: {
              Children: { type: 'array', insertionOrder: false, items: { $ref: '#/definitions/Node' } },
            },
          },
        },
        properties: { Root: { $ref: '#/definitions/Node' } },
      })
    ).toEqual(['Root.Children']);
  });

  it('refuses a truncated bundle', () => {
    expect(() => buildSnapshot(new Map([['a.json', '{"typeName":"AWS::A::B"}']]))).toThrow(/floor/);
  });
});

describe('positional uniqueItems lists (go-to-k/cdkd#7414)', () => {
  const sets = (schema: Record<string, unknown>): string[] =>
    unorderedArrayPaths(schema).positionalSets.map((p) => p.join('.'));

  it('captures a uniqueItems list left positional, through $ref, and never an unordered one', () => {
    expect(
      sets({
        definitions: {
          Inner: { type: 'object', properties: { L: { type: 'array', uniqueItems: true } } },
        },
        properties: {
          Unmarked: { type: 'array', uniqueItems: true, items: { type: 'string' } },
          Ordered: { type: 'array', uniqueItems: true, insertionOrder: true },
          Unordered: { type: 'array', uniqueItems: true, insertionOrder: false },
          Plain: { type: 'array', items: { type: 'string' } },
          Nested: { $ref: '#/definitions/Inner' },
        },
      })
    ).toEqual(['Nested.L', 'Ordered', 'Unmarked']);
  });

  it('reads uniqueItems beside a $ref or a combinator, the first declaration winning', () => {
    expect(
      sets({
        definitions: {
          L: { type: 'array', items: { type: 'string' } },
          U: { type: 'array', uniqueItems: true },
        },
        properties: {
          ByRef: { $ref: '#/definitions/L', uniqueItems: true },
          ByBranch: { uniqueItems: true, oneOf: [{ type: 'array' }] },
          Overridden: { $ref: '#/definitions/U', uniqueItems: false },
        },
      })
    ).toEqual(['ByBranch', 'ByRef']);
  });

  it('needs every declaration to say uniqueItems', () => {
    expect(
      sets({
        properties: {
          Mixed: {
            oneOf: [
              { type: 'array', uniqueItems: true },
              { type: 'array', uniqueItems: false },
            ],
          },
        },
      })
    ).toEqual([]);
  });

  it('refuses a truncated bundle', () => {
    expect(() =>
      buildPositionalSetsSnapshot(new Map([['a.json', '{"typeName":"AWS::A::B"}']]))
    ).toThrow(/floor/);
  });
});

describe('the committed capture and snapshot (go-to-k/cdkd#7271)', () => {
  it('holds the real corpus, ListenerRule Conditions included', () => {
    // Literal bounds near the measured 1118 types / 3452 paths / 0 unnameable
    // lists: a walker regression that drops paths (or a refresh that leaves
    // many more lists positional) fails here instead of shrinking the capture
    // silently. A refresh that moves past a bound re-measures and edits it.
    expect(Object.keys(capture.types).length).toBeGreaterThan(1080);
    expect(Object.values(capture.types).flat().length).toBeGreaterThan(3300);
    // go-to-k/cdkd#7279: every list is nameable now; a refresh that brings an
    // unnameable property name re-measures and decides.
    expect(capture.inexpressible).toBe(0);
    expect(capture.types['AWS::ElasticLoadBalancingV2::ListenerRule']).toContainEqual(['Conditions']);
  });

  it('serializes one type per line and round-trips', () => {
    const text = readFileSync(SNAPSHOT_PATH, 'utf8');
    expect(serializeSnapshot(JSON.parse(text) as Parameters<typeof serializeSnapshot>[0])).toBe(text);
  });

  it('the generated module equals the capture, type for type', () => {
    expect([...UNORDERED_PATHS_SNAPSHOT.keys()].sort()).toEqual(Object.keys(capture.types).sort());
    for (const [type, segs] of Object.entries(capture.types)) {
      expect(UNORDERED_PATHS_SNAPSHOT.get(type), type).toEqual([...new Set(segs.map(driftPathOf))].sort());
    }
  });

  it('spells each path leaf-only and refuses a segment the dotted spelling cannot carry', () => {
    expect(driftPathOf(['Conditions', 'Values'])).toBe('Conditions.Values[]');
    expect(() => driftPathOf(['A.B'])).toThrow(/not a property name/);
    expect(driftPathOf(['Filter', '<key>', 'Eq'])).toBe('Filter.<key>.Eq[]');
    expect(driftPathOf(['Matrix', '<item>'])).toBe('Matrix.<item>[]');
    expect(() => driftPathOf(['<other>'])).toThrow(/not a property name/);
    expect(() => driftPathOf([])).toThrow();
    expect(renderUnorderedPathsSnapshot({ 'AWS::X::Y': [['B'], ['A'], ['A']] })).toContain(
      '  ["AWS::X::Y", ["A[]","B[]"]],'
    );
  });
});
