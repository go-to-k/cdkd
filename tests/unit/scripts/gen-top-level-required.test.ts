/**
 * The codegen (`collectTopLevelRequired`) behind the top-level `required`
 * pre-flight (issue #7571).
 */
import { describe, it, expect } from 'vite-plus/test';
import { collectTopLevelRequired } from '../../../scripts/gen-top-level-required.ts';

describe('collectTopLevelRequired', () => {
  it('reads definitionRequired #top only, sorts types and members, skips empty or absent lists', () => {
    expect(
      collectTopLevelRequired([
        { resourceType: 'AWS::Z::T', definitionRequired: { '#top': ['y', 'x'], Nested: ['n'] } },
        { resourceType: 'AWS::A::T' },
        { resourceType: 'AWS::N::T', definitionRequired: { Nested: ['n'] } },
        { resourceType: 'AWS::M::T', definitionRequired: { '#top': [] } },
        { definitionRequired: { '#top': ['q'] } },
        { resourceType: 'AWS::B::T', definitionRequired: { '#top': ['q', 7] } },
      ])
    ).toEqual([
      ['AWS::B::T', ['q']],
      ['AWS::Z::T', ['x', 'y']],
    ]);
  });
});
