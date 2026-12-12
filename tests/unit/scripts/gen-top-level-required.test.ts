/**
 * The codegen (`collectTopLevelRequired`) behind the top-level `required`
 * pre-flight (issues #7571, #8082), and the undeclared-property tables it
 * also writes (#7573, #8099).
 */
import { describe, it, expect } from 'vite-plus/test';
import {
  collectRefusedTopLevelRequired,
  collectRefusedUndeclaredTypes,
  collectRegistryTopLevelRequired,
  collectTopLevelDefaults,
  collectTopLevelProperties,
} from '../../../scripts/gen-top-level-required.ts';

describe('collectRegistryTopLevelRequired (#8082)', () => {
  it('reads one-segment paths only, sorts types and members, skips empty or malformed lists', () => {
    expect(
      collectRegistryTopLevelRequired({
        types: {
          'AWS::Z::T': [['y'], ['x']],
          'AWS::A::T': [],
          'AWS::N::T': 'x',
          'AWS::B::T': [['q'], ['a', 'b'], [7], 'z'],
          'AWS::C::T': [['a', 'b']],
        },
      })
    ).toEqual([
      ['AWS::B::T', ['q']],
      ['AWS::Z::T', ['x', 'y']],
    ]);
    expect(collectRegistryTopLevelRequired({})).toEqual([]);
  });
});

describe('collectRefusedTopLevelRequired (#8082)', () => {
  it('keeps refused properties still in the current list, sorted; drops empty and unrecognized rows', () => {
    const required = new Map<string, readonly string[]>([
      ['AWS::Z::T', ['a', 'b', 'c']],
      ['AWS::A::T', ['a']],
      ['AWS::U::T', ['a']],
    ]);
    expect(
      collectRefusedTopLevelRequired(
        {
          types: {
            'AWS::Z::T': { required: ['a', 'b', 'c'], refused: ['c', 'a', 'gone', 3] },
            'AWS::A::T': { required: ['a'], refused: [] },
            'AWS::U::T': { required: ['a'], unrecognized: true },
            'AWS::X::T': { required: ['a'], refused: ['a'] },
          },
        },
        required
      )
    ).toEqual([['AWS::Z::T', ['a', 'c']]]);
  });
});

describe('collectTopLevelProperties (#8099)', () => {
  it('reads the registry capture: one-segment paths, types and members sorted, empty or malformed skipped', () => {
    expect(
      collectTopLevelProperties({
        types: {
          'AWS::Z::T': [['b'], ['a'], [3]],
          'AWS::A::T': [],
          'AWS::N::T': 'a',
          'AWS::B::T': [['q'], ['x', 'y']],
        },
      })
    ).toEqual([
      ['AWS::B::T', ['q']],
      ['AWS::Z::T', ['a', 'b']],
    ]);
  });
});

describe('collectRefusedUndeclaredTypes (#8099)', () => {
  it('keeps only rows measured `refused: true`, sorted', () => {
    expect(
      collectRefusedUndeclaredTypes({
        types: {
          'AWS::Z::T': { refused: true },
          'AWS::A::T': { refused: false },
          'AWS::U::T': { unrecognized: true },
          'AWS::B::T': { refused: true, nested: { refused: [], accepted: ['X'] } },
          'AWS::S::T': { refused: 'true' },
        },
      })
    ).toEqual(['AWS::B::T', 'AWS::Z::T']);
  });
});

describe('collectTopLevelDefaults (#8171)', () => {
  it('keeps types with a default, sorting types and properties, skipping malformed rows', () => {
    expect(
      collectTopLevelDefaults({
        types: {
          'AWS::Z::T': { B: false, A: 'x' },
          'AWS::A::T': {},
          'AWS::N::T': ['x'],
          'AWS::M::T': null,
          'AWS::B::T': { L: [], O: { V: 'AUTOMATIC' }, N: null },
        },
      })
    ).toEqual([
      ['AWS::B::T', { L: [], N: null, O: { V: 'AUTOMATIC' } }],
      ['AWS::Z::T', { A: 'x', B: false }],
    ]);
    expect(Object.keys(collectTopLevelDefaults({ types: { 'AWS::Z::T': { B: 1, A: 2 } } })[0]![1])).toEqual(['A', 'B']);
  });
});
