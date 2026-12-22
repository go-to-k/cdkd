import { describe, expect, it, beforeEach, afterEach } from 'vite-plus/test';
import {
  clearRecordedSecretExpressions,
  inheritedParameterExpression,
  recordNestedStackParameterExpressions,
  recordResolvedPair,
  recordSecretExpression,
  type RecordedSecretValues,
} from '../../../src/deployment/secret-redaction.js';
import { redactSecretsForState } from '../../../src/deployment/secret-redaction/redact-state.js';
import { TEMPLATE_DERIVED_RULES } from '../../../src/deployment/secret-redaction/rules.js';

describe('a number or boolean Fn::Join part is literal text to the intrinsic parser (#3055)', () => {
  beforeEach(() => clearRecordedSecretExpressions());
  afterEach(() => clearRecordedSecretExpressions());

  describe('the SKELETON arm', () => {
    const tokenFor = (id: string): string => `{{resolve:secretsmanager:${id}:SecretString:pw}}`;
    const PLAINTEXT = 'shared-pw-3055';

    /**
     * Records no pass-local pair on purpose: a pair would let the frame arm answer and stop
     * isolating the skeleton arm.
     */
    function collapsed(...ids: string[]): RecordedSecretValues {
      const secrets: RecordedSecretValues = new Map();
      for (const id of ids) {
        secrets.set(PLAINTEXT, tokenFor(id));
        recordSecretExpression(tokenFor(id));
      }
      return secrets;
    }

    function persistedPassword(secrets: RecordedSecretValues, part: unknown): unknown {
      const source = {
        Password: { 'Fn::Join': ['', ['{{resolve:secretsmanager:', part, ':SecretString:pw}}']] },
      };
      return (redactSecretsForState({ Password: PLAINTEXT }, secrets, source) as Record<string, unknown>)[
        'Password'
      ];
    }

    for (const [label, part, own, survivor] of [
      ['a number part', 8080, '8080', '9090'],
      ['a boolean part', true, 'true', 'false'],
      ['the same number as a string part (control: unchanged by the fix)', '8080', '8080', '9090'],
    ] as const) {
      it(`positions the leaf on the ONE candidate that spells ${label}, not the collapsed map's survivor`, () => {
        const secrets = collapsed(own, survivor);
        expect(secrets.get(PLAINTEXT)).toBe(tokenFor(survivor));
        expect(redactSecretsForState(PLAINTEXT, secrets)).toBe(tokenFor(survivor));
        expect(
          redactSecretsForState({ L: `x:${PLAINTEXT}` }, secrets, {
            L: `x:${tokenFor(own)}`,
          }, TEMPLATE_DERIVED_RULES, true)
        ).toEqual({ L: `x:${tokenFor(survivor)}` });

        expect(persistedPassword(secrets, part)).toBe(tokenFor(own));
      });
    }

    it('keeps a null part unknowable: it matches EVERY candidate, including one spelling `null`, so the leaf falls to the value scan', () => {
      const secrets = collapsed('null', '8080', '9090');
      expect(secrets.get(PLAINTEXT)).toBe(tokenFor('9090'));

      expect(persistedPassword(secrets, null)).toBe(tokenFor('9090'));
    });

    it('REFUSES a number delimiter, so the leaf falls to the value scan: the refusal is a decision the parser records, pinned here', () => {
      const secrets = collapsed('8080', '9090');
      const parts = ['{{resolve:secretsmanager:', ':SecretString:pw}}'];
      // `8080` as delimiter spells the 8080 reference exactly, so a relaxed guard would position
      // the leaf there.
      expect(parts.join(String(8080))).toBe(tokenFor('8080'));
      const source = { Password: { 'Fn::Join': [8080, parts] } };

      const persisted = redactSecretsForState({ Password: PLAINTEXT }, secrets, source) as Record<string, unknown>;

      expect(persisted['Password']).toBe(tokenFor('9090'));
    });

    for (const [label, port, written] of [
      ['the port as a wildcard (the reading before #3055)', { Ref: 'Port' }, '{{resolve:ssm:/sec/9090}}'],
      ['the port as the literal number 8080', 8080, '{{resolve:ssm:/sec/8080}}'],
    ] as const) {
      it(`writes a reference other than a public leaf's own with ${label}`, () => {
        const secrets: RecordedSecretValues = new Map();
        for (const token of ['{{resolve:ssm:/sec/8080}}', '{{resolve:ssm:/sec/9090}}']) {
          secrets.set(PLAINTEXT, token);
          recordSecretExpression(token);
        }
        expect(secrets.get(PLAINTEXT)).toBe('{{resolve:ssm:/sec/9090}}');
        const source = {
          Password: { 'Fn::Join': ['', ['{{resolve:ssm:', { Ref: 'Prefix' }, '/', port, '}}']] },
        };

        const persisted = redactSecretsForState({ Password: PLAINTEXT }, secrets, source) as Record<
          string,
          unknown
        >;

        expect(persisted['Password']).toBe(written);
      });
    }
  });

  describe('the FRAME arm', () => {
    const TOKEN = '{{resolve:secretsmanager:prod/db:SecretString:pin}}';
    const PIN = 'q7';

    function resolvedAlone(): RecordedSecretValues {
      const secrets: RecordedSecretValues = new Map([[PIN, TOKEN]]);
      recordResolvedPair(secrets, TOKEN, PIN);
      return secrets;
    }

    // Keep `0` and `false`: they catch a truthiness test used in place of the type test.
    for (const [label, part, text] of [
      ['a number part', 8080, '8080'],
      ['a zero part', 0, '0'],
      ['a boolean part', true, 'true'],
      ['a false part', false, 'false'],
    ] as const) {
      it(`writes a 1-3 character middle as its token when ${label} sits in the frame`, () => {
        const secrets = resolvedAlone();
        const leaf = `port${text}:${PIN}`;
        expect(redactSecretsForState(leaf, secrets)).toBe(leaf);

        const bag = { Dsn: leaf };
        const source = { Dsn: { 'Fn::Join': ['', ['port', part, `:${TOKEN}`]] } };

        expect(redactSecretsForState(bag, secrets, source, TEMPLATE_DERIVED_RULES, true)).toEqual({ Dsn: `port${text}:${TOKEN}` });
      });
    }

    for (const [label, part, text] of [
      ['null', null, 'null'],
      ['an array', ['8080'], '8080'],
      ['a plain object', {}, '[object Object]'],
    ] as const) {
      it(`positions the token beside a ${label} part, which is a gap (#7037)`, () => {
        const secrets = resolvedAlone();
        const leaf = `port${text}:${PIN}`;
        const bag = { Dsn: leaf };
        const source = { Dsn: { 'Fn::Join': ['', ['port', part, `:${TOKEN}`]] } };
        expect(redactSecretsForState(bag, secrets, source, TEMPLATE_DERIVED_RULES, true)).toEqual({
          Dsn: `port${text}:${TOKEN}`,
        });
      });
    }
  });

  describe('the NESTED-STACK parameter recorder, which reads the frame arm through frameSpellingOf', () => {
    const TOKEN = '{{resolve:secretsmanager:prod/db:SecretString:pin}}';
    const PIN = 'q7';
    const NESTED = 'AWS::CloudFormation::Stack';

    it('carries a framed parameter whose frame holds a number part to the child as a whole-value entry', () => {
      const parent: RecordedSecretValues = new Map([[PIN, TOKEN]]);
      recordResolvedPair(parent, TOKEN, PIN);
      const value = `port8080:${PIN}`;
      expect(redactSecretsForState(value, parent)).toBe(value);
      const resolved = { Parameters: { Pin: value } };
      const source = { Parameters: { Pin: { 'Fn::Join': ['', ['port', 8080, `:${TOKEN}`]] } } };

      recordNestedStackParameterExpressions(parent, NESTED, resolved, source);

      expect(parent.get(value)).toBe(`port8080:${TOKEN}`);
      expect(inheritedParameterExpression(parent, 'Pin', value)).toBe(`port8080:${TOKEN}`);
    });

    it('records nothing for a null part in the same frame', () => {
      const parent: RecordedSecretValues = new Map([[PIN, TOKEN]]);
      recordResolvedPair(parent, TOKEN, PIN);
      const value = `portnull:${PIN}`;
      const source = { Parameters: { Pin: { 'Fn::Join': ['', ['port', null, `:${TOKEN}`]] } } };

      recordNestedStackParameterExpressions(parent, NESTED, { Parameters: { Pin: value } }, source);

      expect(parent.has(value)).toBe(false);
      expect(parent.size).toBe(1);
      expect(inheritedParameterExpression(parent, 'Pin', value)).toBeUndefined();
    });
  });
});
