/**
 * go-to-k/cdkd#9674: an in-place update never sends a replacement-only property, so AWS keeps the
 * secret version the restored record names there, whatever version the later record names.
 */
import { describe, expect, it, vi } from 'vite-plus/test';

const createOnly = vi.hoisted(() => ({
  paths: {
    'AWS::ECS::TaskDefinition': [['ContainerDefinitions'], ['Family']],
    'AWS::Test::Cc': [['Secret'], ['Nested', 'Secret']],
  } as Record<string, string[][]>,
}));
vi.mock('../../../src/provisioning/create-only-properties.js', async (importOriginal) => ({
  ...((await importOriginal()) as object),
  getCreateOnlyPropertyPaths: async (type: string) => createOnly.paths[type] ?? [],
}));

import { withUnsentReferences } from '../../../src/deployment/rollback-executor/replay-props.js';

const REF = '{{resolve:secretsmanager:pw}}';
const at = (value: string) => [{ Name: 'c', Environment: [{ Name: 'A', Value: `x ${value}` }] }];

const align = (
  type: string,
  key: string,
  over: { restored?: unknown; later?: unknown; desired?: unknown; previous?: unknown } = {}
) =>
  withUnsentReferences(
    type,
    { [key]: over.previous ?? at('new'), Tags: ['b'] },
    { [key]: over.desired ?? at('old'), Tags: ['a'] },
    {
      restored: { [key]: over.restored ?? at(REF), Tags: ['a'] },
      previous: { [key]: over.later ?? at(REF), Tags: ['b'] },
    }
  );

describe('the previous side of a revert at a rotated secret (go-to-k/cdkd#9674)', () => {
  it.each([
    ['AWS::ECS::TaskDefinition', 'ContainerDefinitions'],
    ['AWS::Test::Cc', 'Secret'],
  ])('%s %s: takes the restored value, and other keys stay', async (type, key) => {
    expect(await align(type, key)).toEqual({ [key]: at('old'), Tags: ['b'] });
  });

  // The automatic rollback reads the deploy's own record, which holds the values.
  it('takes the restored value where the later record holds the new value itself', async () => {
    expect(await align('AWS::ECS::TaskDefinition', 'ContainerDefinitions', { later: at('new') })).toEqual({
      ContainerDefinitions: at('old'),
      Tags: ['b'],
    });
  });

  it.each([
    ['other text around the value', 'AWS::Test::Cc', 'Secret', { later: [{ Name: 'd', Environment: [] }] }],
    ['a property AWS changes in place', 'AWS::Lambda::Function', 'Environment', {}],
    ['a type with only a nested one', 'AWS::Test::Cc', 'Nested', {}],
    ['another reference in the later template', 'AWS::Test::Cc', 'Secret', { later: at('{{resolve:ssm:p}}') }],
    ['no reference at all', 'AWS::Test::Cc', 'Secret', { later: at('v'), restored: at('v') }],
  ])('keeps the later value for %s', async (_what, type, key, over) => {
    expect(await align(type, key, over)).toEqual({ [key]: at('new'), Tags: ['b'] });
  });

  it('returns the bag itself when nothing moved, and never writes into it', async () => {
    const previous = Object.freeze({ Secret: 'new' });
    const recorded = { restored: { Secret: REF }, previous: { Secret: REF } };
    expect(await withUnsentReferences('AWS::Test::Cc', previous, { Secret: 'new' }, recorded)).toBe(
      previous
    );
    expect(await withUnsentReferences('AWS::Test::Cc', previous, { Secret: 'old' }, recorded)).toEqual(
      { Secret: 'old' }
    );
    expect(await withUnsentReferences('AWS::Test::Cc', undefined, {}, recorded)).toBeUndefined();
  });
});
