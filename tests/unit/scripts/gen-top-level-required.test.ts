/**
 * The codegen (`collectTopLevelRequired`) behind the top-level `required`
 * pre-flight (issues #7571, #8082).
 */
import { describe, it, expect } from 'vite-plus/test';
import {
  collectRefusedTopLevelRequired,
  collectRegistryTopLevelRequired,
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

describe('collectTopLevelProperties', () => {
  it('reads properties, sorts types and members, skips absent, empty or typeless entries', () => {
    expect(
      collectTopLevelProperties([
        { resourceType: 'AWS::Z::T', properties: ['b', 'a', 3] },
        { resourceType: 'AWS::A::T' },
        { resourceType: 'AWS::E::T', properties: [] },
        { resourceType: 'AWS::N::T', properties: 'a' },
        { properties: ['q'] },
        { resourceType: 'AWS::B::T', properties: ['q'] },
      ])
    ).toEqual([
      ['AWS::B::T', ['q']],
      ['AWS::Z::T', ['a', 'b']],
    ]);
  });
});
