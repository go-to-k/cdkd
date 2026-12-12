/**
 * The top-level `required` capture of the registry refresher
 * (`scripts/refresh-registry-create-only-paths.ts`, go-to-k/cdkd#8082).
 */
import { describe, it, expect } from 'vite-plus/test';
import {
  buildTopLevelRequiredSnapshot,
  extractTopLevelRequiredPaths,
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
