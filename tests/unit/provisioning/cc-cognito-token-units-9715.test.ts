import { describe, expect, it } from 'vite-plus/test';
import { withDeclaredTokenLifetimes } from '../../../src/provisioning/cc-cognito-token-units.js';
import { JsonPatchGenerator } from '../../../src/provisioning/json-patch-generator.js';

const TYPE = 'AWS::Cognito::UserPoolClient';
const VALIDITIES = ['AccessTokenValidity', 'IdTokenValidity', 'RefreshTokenValidity'] as const;
const KEYS = [...VALIDITIES, 'TokenValidityUnits'] as const;
type Bag = Record<string, unknown>;

const patchOf = (previous: Bag, desired: Bag, type = TYPE) =>
  withDeclaredTokenLifetimes(
    type,
    new JsonPatchGenerator().generatePatch(previous, desired),
    desired
  );
const base: Bag = {
  ClientName: 'c',
  AccessTokenValidity: 30,
  IdTokenValidity: 30,
  RefreshTokenValidity: 90,
  TokenValidityUnits: { AccessToken: 'minutes', IdToken: 'minutes', RefreshToken: 'minutes' },
};
const moved: Bag = {
  AccessTokenValidity: 45,
  IdTokenValidity: 45,
  RefreshTokenValidity: 120,
  TokenValidityUnits: { AccessToken: 'hours', IdToken: 'minutes', RefreshToken: 'minutes' },
};

describe('a token validity and its unit are written together', () => {
  for (let mask = 0; mask < 1 << KEYS.length; mask++) {
    const declared = KEYS.filter((_, i) => mask & (1 << i));
    for (const changed of declared) {
      it(`declared ${declared.join('+')}, changed ${changed}`, () => {
        const previous: Bag = Object.fromEntries(declared.map((k) => [k, base[k]]));
        const desired = { ...previous, [changed]: moved[changed] };
        const patch = patchOf(previous, desired);
        // Every unit is declared, or none is.
        const sent = declared.includes('TokenValidityUnits') ? declared : [changed];
        expect(patch.map((op) => op.path).sort()).toEqual(sent.map((k) => `/${k}`).sort());
        for (const op of patch) {
          expect(op).toEqual({ op: 'add', path: op.path, value: desired[op.path.slice(1)] });
        }
      });
    }
  }

  it.each([
    ['another number changes', { IdTokenValidity: 1 }, { IdTokenValidity: 1, AccessTokenValidity: 2 }],
    ['a rollback', { IdTokenValidity: 1, AccessTokenValidity: 2 }, { IdTokenValidity: 1, AccessTokenValidity: 1 }],
    [
      'its unit is the one left undeclared',
      { ...base, TokenValidityUnits: { AccessToken: 'minutes' } },
      { ...base, AccessTokenValidity: 45, TokenValidityUnits: { AccessToken: 'minutes' } },
    ],
  ])('leaves an unchanged number without a declared unit alone: %s', (_, previous, desired) => {
    const paths = patchOf(previous, desired).map((op) => op.path);
    expect(paths).toContain('/AccessTokenValidity');
    expect(paths).not.toContain('/IdTokenValidity');
    expect(paths).not.toContain('/RefreshTokenValidity');
  });

  it('leaves a patch that writes none of them alone', () => {
    expect(patchOf(base, { ...base, ClientName: 'd' })).toEqual([
      { op: 'add', path: '/ClientName', value: 'd' },
    ]);
  });

  it('does not turn a removal alone into a write', () => {
    const { AccessTokenValidity: _, ...desired } = base;
    expect(patchOf(base, desired)).toEqual([{ op: 'remove', path: '/AccessTokenValidity' }]);
  });

  it('leaves another type alone', () => {
    const desired = { ...base, AccessTokenValidity: 45 };
    expect(patchOf(base, desired, 'AWS::Cognito::UserPool')).toEqual([
      { op: 'add', path: '/AccessTokenValidity', value: 45 },
    ]);
  });
});
