/**
 * A failure here is a deploy-side divergence between index write and `saveState`, not a
 * scrub-repair bug.
 */

import { describe, it, expect } from 'vite-plus/test';
import {
  SECRET_MASK,
  type RecordedSecretValues,
} from '../../../src/deployment/secret-redaction.js';
import { redactSecretsForState } from '../../../src/deployment/secret-redaction/redact-state.js';
import {
  TEMPLATE_SOURCED_RULES,
  STATE_SOURCED_BASELINE_RULES,
} from '../../../src/deployment/secret-redaction/rules.js';

const SECRET_EXPR = '{{resolve:secretsmanager:my-secret:SecretString:password::}}';
const SECRET_PLAINTEXT = 'super-secret-plaintext-value';
const SECOND_EXPR = '{{resolve:ssm:/prod/db/token}}';
const SECOND_PLAINTEXT = 'decrypted-securestring-value';

function outputsSecrets(): RecordedSecretValues {
  return new Map([
    [SECRET_PLAINTEXT, SECRET_EXPR],
    [SECOND_PLAINTEXT, SECOND_EXPR],
  ]);
}

function R(bag: Record<string, unknown>, source: Record<string, unknown>): Record<string, unknown> {
  return redactSecretsForState(bag, outputsSecrets(), source, TEMPLATE_SOURCED_RULES);
}

describe('the stack-outputs redaction is idempotent (issue #2667 item 4)', () => {
  it('a WHOLE-VALUE secret leaf: the second pass returns the first pass output unchanged', () => {
    const source = { Password: SECRET_EXPR };
    const bag = { Password: SECRET_PLAINTEXT };

    const once = R(bag, source);
    const twice = R(once, source);

    expect(once).toEqual({ Password: SECRET_EXPR });
    expect(twice).toEqual(once);
  });

  it('an EMBEDDED secret leaf, where the second pass sees a complete token in the bag', () => {
    const source = { DbUrl: { 'Fn::Join': ['', ['postgres://u:', SECRET_EXPR, '@h']] } };
    const bag = { DbUrl: `postgres://u:${SECRET_PLAINTEXT}@h` };

    const once = R(bag, source);
    const twice = R(once, source);

    expect(once['DbUrl']).toBe(`postgres://u:${SECRET_EXPR}@h`);
    expect(twice).toEqual(once);
  });

  it('the KEYED ARRAY arm: elements paired by an identity field, both passes', () => {
    const source = {
      Vars: [
        { Name: 'PUBLIC', Value: 'ok' },
        { Name: 'SECRET', Value: SECRET_EXPR },
        { Name: 'TOKEN', Value: SECOND_EXPR },
      ],
    };
    const bag = {
      Vars: [
        { Name: 'PUBLIC', Value: 'ok' },
        { Name: 'SECRET', Value: SECRET_PLAINTEXT },
        { Name: 'TOKEN', Value: SECOND_PLAINTEXT },
      ],
    };

    const once = R(bag, source);
    const twice = R(once, source);

    expect(once['Vars']).toEqual([
      { Name: 'PUBLIC', Value: 'ok' },
      { Name: 'SECRET', Value: SECRET_EXPR },
      { Name: 'TOKEN', Value: SECOND_EXPR },
    ]);
    expect(twice).toEqual(once);
  });

  it('the KEYED ARRAY arm with the elements REORDERED between the two passes', () => {
    const source = {
      Vars: [
        { Name: 'SECRET', Value: SECRET_EXPR },
        { Name: 'PUBLIC', Value: 'ok' },
      ],
    };
    const bag = {
      Vars: [
        { Name: 'PUBLIC', Value: 'ok' },
        { Name: 'SECRET', Value: SECRET_PLAINTEXT },
      ],
    };

    const once = R(bag, source);
    const twice = R(once, source);

    expect(once['Vars']).toEqual([
      { Name: 'PUBLIC', Value: 'ok' },
      { Name: 'SECRET', Value: SECRET_EXPR },
    ]);
    expect(twice).toEqual(once);
  });

  it('an UNKEYED array, which this constant refuses to descend, on both passes', () => {
    const source = { List: [SECRET_EXPR, 'plain', SECOND_EXPR] };
    const bag = { List: [SECRET_PLAINTEXT, 'plain', SECOND_PLAINTEXT] };

    const once = R(bag, source);
    const twice = R(once, source);

    expect(once['List']).toEqual([SECRET_EXPR, 'plain', SECOND_EXPR]);
    expect(twice).toEqual(once);
  });

  it('a NESTED array under an object key, both passes', () => {
    const source = { Nested: { Inner: [{ Key: 'a', Value: SECRET_EXPR }] } };
    const bag = { Nested: { Inner: [{ Key: 'a', Value: SECRET_PLAINTEXT }] } };

    const once = R(bag, source);
    const twice = R(once, source);

    expect(once).toEqual({ Nested: { Inner: [{ Key: 'a', Value: SECRET_EXPR }] } });
    expect(twice).toEqual(once);
  });

  it('a leaf ALREADY holding a token before the first pass survives both', () => {
    const source = { Password: SECRET_EXPR };
    const bag = { Password: SECRET_EXPR };

    const once = R(bag, source);
    const twice = R(once, source);

    expect(once).toEqual({ Password: SECRET_EXPR });
    expect(twice).toEqual(once);
  });
});

describe('the ANCHOR arm is idempotent too (issue #2667 item 4)', () => {
  /**
   * The empty secrets map is deliberate: the anchor arm exists for when the value scan has no
   * needles.
   */
  function A(bag: Record<string, unknown>, source: Record<string, unknown>): Record<string, unknown> {
    return redactSecretsForState(
      bag,
      new Map<string, string>(),
      source,
      STATE_SOURCED_BASELINE_RULES
    );
  }

  it('a MIXED leaf this arm does not certify keeps its value across both passes', () => {
    // Assert the unchanged value too: `twice === once` alone also passes when the arm does
    // nothing.
    const source = {
      Items: [
        { Url: 'https://public.example.com', Tag: 'first' },
        { Url: { 'Fn::Join': ['', ['postgres://u:', SECRET_EXPR, '@h']] }, Tag: 'second' },
      ],
    };
    const bag = {
      Items: [
        { Url: 'https://public.example.com', Tag: 'first' },
        { Url: `postgres://u:${SECRET_PLAINTEXT}@h`, Tag: 'second' },
      ],
    };

    const once = A(bag, source);
    const twice = A(once, source);

    expect(once['Items']).toEqual([
      { Url: 'https://public.example.com', Tag: 'first' },
      { Url: SECRET_MASK, Tag: 'second' },
    ]);
    expect(JSON.stringify(once)).not.toContain(SECRET_PLAINTEXT);
    expect(twice).toEqual(once);
  });

  it('a WHOLE-TOKEN leaf inside an unkeyed array, both passes', () => {
    const source = {
      Items: [
        { Value: 'anchor-literal', Tag: 'first' },
        { Value: SECRET_EXPR, Tag: 'second' },
      ],
    };
    const bag = {
      Items: [
        { Value: 'anchor-literal', Tag: 'first' },
        { Value: SECRET_PLAINTEXT, Tag: 'second' },
      ],
    };

    const once = A(bag, source);
    const twice = A(once, source);

    expect(once['Items']).toEqual([
      { Value: 'anchor-literal', Tag: 'first' },
      { Value: SECRET_EXPR, Tag: 'second' },
    ]);
    expect(twice).toEqual(once);
  });

  it('a REORDERED array, which the anchor pass refuses, is stable across both passes', () => {
    const source = {
      Items: [{ Value: SECRET_EXPR }, { Value: 'anchor-literal' }],
    };
    const bag = {
      Items: [{ Value: 'anchor-literal' }, { Value: SECRET_PLAINTEXT }],
    };

    const once = A(bag, source);
    const twice = A(once, source);

    expect(once['Items']).toEqual([{ Value: 'anchor-literal' }, { Value: SECRET_MASK }]);
    expect(JSON.stringify(once)).not.toContain(SECRET_PLAINTEXT);
    expect(twice).toEqual(once);
  });
});
