/**
 * The `insertionOrder: false` capture and its rendered snapshot
 * (go-to-k/cdkd#7271): `scripts/refresh-registry-unordered-paths.ts` reads the
 * registry schemas, `scripts/gen-unordered-paths.ts` renders the committed
 * capture into `src/provisioning/unordered-paths-snapshot.generated.ts`.
 */
import { describe, it, expect } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import {
  buildSnapshot,
  serializeSnapshot,
  SNAPSHOT_PATH,
  unorderedArrayPaths,
} from '../../../scripts/refresh-registry-unordered-paths.ts';
import { driftPathOf, renderUnorderedPathsSnapshot } from '../../../scripts/gen-unordered-paths.ts';
import { UNORDERED_PATHS_SNAPSHOT } from '../../../src/provisioning/unordered-paths-snapshot.generated.js';

const capture = JSON.parse(readFileSync(SNAPSHOT_PATH, 'utf8')) as {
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

  it('counts, and never captures, an array of arrays or an array under a map value', () => {
    const result = unorderedArrayPaths({
      properties: {
        Matrix: {
          type: 'array',
          insertionOrder: false,
          items: { type: 'array', insertionOrder: false, items: { type: 'string' } },
        },
        Map: {
          type: 'object',
          patternProperties: {
            '.*': { type: 'array', insertionOrder: false, items: { type: 'string' } },
          },
        },
      },
    });
    expect(result.unordered).toEqual([]);
    expect(result.inexpressible).toBe(3);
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

describe('the committed capture and snapshot (go-to-k/cdkd#7271)', () => {
  it('holds the real corpus, ListenerRule Conditions included', () => {
    // Literal floors (measured 1114 types / 3411 paths): an emptied capture
    // must fail here, not pass every per-path case vacuously.
    expect(Object.keys(capture.types).length).toBeGreaterThan(1000);
    expect(Object.values(capture.types).flat().length).toBeGreaterThan(3000);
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
    expect(() => driftPathOf([])).toThrow();
    expect(renderUnorderedPathsSnapshot({ 'AWS::X::Y': [['B'], ['A'], ['A']] })).toContain(
      '  ["AWS::X::Y", ["A[]","B[]"]],'
    );
  });
});
