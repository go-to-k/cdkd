/**
 * The top-level `required` capture of the registry refresher
 * (`scripts/refresh-registry-create-only-paths.ts`, go-to-k/cdkd#8082).
 */
import { describe, it, expect } from 'vite-plus/test';
import {
  buildClosedObjectsSnapshot,
  buildNestedRequiredSnapshot,
  buildTopLevelPropertiesSnapshot,
  buildTopLevelDefaultsSnapshot,
  buildTopLevelRequiredSnapshot,
  buildUnreachedNestedRequiredSnapshot,
  extractTopLevelDefaults,
  extractNestedRequiredOrNull,
  extractTopLevelRequiredPaths,
  extractUnreachedNestedRequired,
  extractPrimaryIdentifierPointers,
} from '../../../scripts/refresh-registry-create-only-paths.ts';

const schema = (typeName: string, required?: unknown): string =>
  JSON.stringify({
    typeName,
    properties: { A: {}, B: {} },
    ...(required === undefined ? {} : { required }),
    definitions: { Nested: { required: ['N'] } },
  });

describe('extractTopLevelRequiredPaths', () => {
  it('reads the top-level required list only, sorted, as one-segment paths', () => {
    expect(extractTopLevelRequiredPaths(schema('AWS::X::Y', ['B', 'A', 3]))).toEqual([['A'], ['B']]);
    expect(extractTopLevelRequiredPaths(schema('AWS::X::Y'))).toEqual([]);
  });
});

describe('buildTopLevelRequiredSnapshot', () => {
  it('captures every type, a fallback region filling only what us-east-1 lacks', () => {
    const entries = new Map<string, string>();
    for (let i = 0; i < 1500; i++) entries.set(`t${i}`, schema(`AWS::T::N${i}`, i === 0 ? ['A'] : []));
    const snapshot = buildTopLevelRequiredSnapshot(entries, [
      [
        'us-west-2',
        new Map([
          ['w', schema('AWS::West::Only', ['B'])],
          ['dup', schema('AWS::T::N0', ['B'])],
        ]),
      ],
    ]);
    expect(snapshot.types['AWS::T::N0']).toEqual([['A']]);
    expect(snapshot.types['AWS::T::N1']).toEqual([]);
    expect(snapshot.types['AWS::West::Only']).toEqual([['B']]);
    expect(snapshot.homeRegions).toEqual({ 'AWS::West::Only': 'us-west-2' });
  });

  it('refuses a truncated bundle', () => {
    expect(() => buildTopLevelRequiredSnapshot(new Map([['a', schema('AWS::A::B', ['A'])]]))).toThrow(
      /truncated/
    );
  });
});

describe('the #8099 captures (top-level properties, nested required, closed objects)', () => {
  const rich = (typeName: string, extra: Record<string, unknown> = {}): string =>
    JSON.stringify({
      typeName,
      properties: { B: {}, A: { $ref: '#/definitions/S' } },
      definitions: {
        S: { type: 'object', properties: { M: {}, N: {} }, required: ['N'], additionalProperties: false },
      },
      ...extra,
    });
  const bundle = (): Map<string, string> => {
    const entries = new Map<string, string>();
    for (let i = 0; i < 1500; i++) entries.set(`t${i}`, rich(`AWS::T::N${i}`));
    return entries;
  };

  it('captures every type with its property names, nested required lists and closed objects', () => {
    const fallbacks = [['us-west-2', new Map([['w', rich('AWS::West::Only')]])]] as const;
    expect(buildTopLevelPropertiesSnapshot(bundle(), fallbacks).types['AWS::West::Only']).toEqual([['A'], ['B']]);
    expect(buildNestedRequiredSnapshot(bundle(), fallbacks).types['AWS::T::N0']).toEqual({ A: ['N'] });
    expect(buildClosedObjectsSnapshot(bundle(), fallbacks).types['AWS::T::N0']).toEqual({ A: ['M', 'N'] });
    expect(() => buildClosedObjectsSnapshot(new Map([['a', rich('AWS::A::B')]]))).toThrow(/truncated/);
  });

  it('records null, never a throw, for a schema the nested walk refuses to model', () => {
    const conditional = JSON.stringify({
      typeName: 'AWS::C::D',
      properties: { A: { type: 'object', properties: {}, dependencies: { X: { required: ['Y'] } } } },
    });
    expect(extractNestedRequiredOrNull(conditional)).toBeNull();
    expect(extractNestedRequiredOrNull(rich('AWS::X::Y'))).toEqual({ A: ['N'] });
  });
});

describe('the unreached nested-required capture (#8241)', () => {
  const unreached = (typeName: string): string =>
    JSON.stringify({
      typeName,
      properties: {
        A: {
          type: 'object',
          oneOf: [{ properties: { S: { $ref: '#/definitions/Arm' } } }, { properties: { T: {} } }],
        },
      },
      definitions: {
        Arm: { type: 'object', properties: { M: {} }, required: ['M'] },
        Dead: { type: 'object', properties: { Inner: { $ref: '#/definitions/Leaf' } } },
        Leaf: { type: 'object', properties: { L: {} }, required: ['L'] },
      },
    });

  it('captures the combinator and orphan lists of every type, a fallback region filling what us-east-1 lacks', () => {
    const entries = new Map<string, string>();
    for (let i = 0; i < 1500; i++) entries.set(`t${i}`, unreached(`AWS::T::N${i}`));
    const snapshot = buildUnreachedNestedRequiredSnapshot(entries, [
      ['us-west-2', new Map([['w', unreached('AWS::West::Only')]])],
    ]);
    const row = snapshot.types['AWS::T::N0']!;
    expect(row).toEqual(extractUnreachedNestedRequired(unreached('AWS::T::N0')));
    expect(row).toEqual({ combinator: { 'A.S': ['M'] }, orphan: { 'Dead.Inner': ['L'] } });
    expect(snapshot.homeRegions).toEqual({ 'AWS::West::Only': 'us-west-2' });
  });

  it('records a digest that ignores descriptions, never a throw, for a schema the walk refuses to model', () => {
    const conditional = (extra: Record<string, unknown>): string =>
      JSON.stringify({
        typeName: 'AWS::C::D',
        properties: { A: { type: 'object', properties: {}, dependencies: { X: { required: ['Y'] } }, ...extra } },
      });
    const digest = extractUnreachedNestedRequired(conditional({}));
    expect(digest).toEqual({ unmodelled: expect.stringMatching(/^[0-9a-f]{16}$/) });
    expect(extractUnreachedNestedRequired(conditional({ description: 'reworded' }))).toEqual(digest);
    expect(extractUnreachedNestedRequired(conditional({ required: ['Z'] }))).not.toEqual(digest);
    // A property NAMED description is schema content, not an annotation.
    const named = (required: string[]): unknown =>
      extractUnreachedNestedRequired(conditional({ properties: { description: { type: 'object', required } } }));
    expect(named(['X'])).not.toEqual(named(['Y']));
    const dependency = (required: string[]): unknown =>
      extractUnreachedNestedRequired(conditional({ dependencies: { description: { required } } }));
    expect(dependency(['X'])).not.toEqual(dependency(['Y']));
  });

  it('throws on any other failure, which a null would hide', () => {
    expect(() => extractUnreachedNestedRequired('{not json')).toThrow();
  });
});

describe('extractTopLevelDefaults (#8171)', () => {
  it("reads each top-level property's own default, falsy ones included, never a $ref's", () => {
    const json = JSON.stringify({
      typeName: 'AWS::X::Y',
      properties: {
        Zed: { type: 'boolean', default: false },
        Arr: { type: 'array', default: [] },
        Nul: { default: null },
        Ref: { $ref: '#/definitions/D' },
        Plain: { type: 'string' },
      },
      definitions: { D: { type: 'string', default: 'from-def' } },
    });
    expect(extractTopLevelDefaults(json)).toEqual({ Arr: [], Nul: null, Zed: false });
    expect(extractTopLevelDefaults(JSON.stringify({ typeName: 'AWS::X::Y' }))).toEqual({});
  });

  it('captures every type through the shared capture, empty where none is declared', () => {
    const entries = new Map<string, string>();
    for (let i = 0; i < 1500; i++) {
      entries.set(
        `t${i}`,
        JSON.stringify({ typeName: `AWS::T::N${i}`, properties: i === 0 ? { A: { default: 3 } } : {} })
      );
    }
    const snapshot = buildTopLevelDefaultsSnapshot(entries);
    expect(snapshot.types['AWS::T::N0']).toEqual({ A: 3 });
    expect(snapshot.types['AWS::T::N1']).toEqual({});
  });
});

describe('extractPrimaryIdentifierPointers (go-to-k/cdkd#8359)', () => {
  it('keeps the pointers as published, in schema order, and [] for none', () => {
    const id = (primaryIdentifier?: unknown): string =>
      JSON.stringify({ typeName: 'AWS::X::Y', properties: {}, ...(primaryIdentifier === undefined ? {} : { primaryIdentifier }) });
    expect(extractPrimaryIdentifierPointers(id(['/properties/Z', '/properties/A/B']))).toEqual([
      '/properties/Z',
      '/properties/A/B',
    ]);
    // A non-string member voids the list rather than shortening a composite.
    expect(extractPrimaryIdentifierPointers(id(['/properties/Z', 3]))).toEqual([]);
    expect(extractPrimaryIdentifierPointers(id())).toEqual([]);
  });
});
