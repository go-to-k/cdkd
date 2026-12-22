import { describe, it, expect, beforeEach, afterEach } from 'vite-plus/test';
import {
  scrubResourceRecord,
  clearRecordedSecretExpressions,
  type RecordedSecretValues,
} from '../../../src/deployment/secret-redaction.js';
import { redactSecretsForState } from '../../../src/deployment/secret-redaction/redact-state.js';
import {
  TEMPLATE_DERIVED_RULES,
  TEMPLATE_SOURCED_RULES,
  STATE_SOURCED_READBACK_RULES,
  STATE_SOURCED_CROSS_GENERATION_RULES,
  STATE_DERIVED_RULES,
} from '../../../src/deployment/secret-redaction/rules.js';

const EXPR = '{{resolve:secretsmanager:app/db:SecretString:password}}';

const TOKEN_SHAPED_PLAINTEXT = '{{resolve:secretsmanager:decoy/other:SecretString:key}}';

const STATE_EXPR_PREV = '{{resolve:secretsmanager:app/db:SecretString:password:AWSPREVIOUS}}';
const TEMPLATE_EXPR_CURR = '{{resolve:secretsmanager:app/db:SecretString:password:AWSCURRENT}}';

function envBag(value: unknown): Record<string, unknown> {
  return { Environment: { Variables: { PW: value } } };
}

function envLeaf(bag: unknown): unknown {
  const env = (bag as Record<string, unknown>)['Environment'] as Record<string, unknown>;
  return (env['Variables'] as Record<string, unknown>)['PW'];
}

describe('secret-redaction - source generation and the token-shaped plaintext (issue #1917)', () => {
  beforeEach(() => clearRecordedSecretExpressions());
  afterEach(() => clearRecordedSecretExpressions());

  it('grants the same-generation claim only to STATE-sourced constants', () => {
    expect(TEMPLATE_DERIVED_RULES.sourceIsSameGeneration).toBe(false);
    expect(TEMPLATE_SOURCED_RULES.sourceIsSameGeneration).toBe(false);
    expect(STATE_SOURCED_CROSS_GENERATION_RULES.sourceIsSameGeneration).toBe(false);
    expect(STATE_DERIVED_RULES.sourceIsSameGeneration).toBe(true);
    expect(STATE_SOURCED_READBACK_RULES.sourceIsSameGeneration).toBe(true);
  });

  it('keeps the two STATE-sourced constants distinguishable', () => {
    expect(STATE_SOURCED_CROSS_GENERATION_RULES.trustAnyExpression).toBe(
      STATE_SOURCED_READBACK_RULES.trustAnyExpression
    );
    expect(STATE_SOURCED_CROSS_GENERATION_RULES.descendArrays).toBe(
      STATE_SOURCED_READBACK_RULES.descendArrays
    );
    expect(STATE_SOURCED_CROSS_GENERATION_RULES.sourceIsSameGeneration).not.toBe(
      STATE_SOURCED_READBACK_RULES.sourceIsSameGeneration
    );
  });

  it('deploy persist: redacts the token-shaped plaintext onto the template expression', () => {
    const secrets: RecordedSecretValues = new Map([[TOKEN_SHAPED_PLAINTEXT, EXPR]]);

    const persisted = redactSecretsForState(
      envBag(TOKEN_SHAPED_PLAINTEXT),
      secrets,
      envBag(EXPR)
    );

    expect(envLeaf(persisted)).toBe(EXPR);
    expect(JSON.stringify(persisted)).not.toContain(TOKEN_SHAPED_PLAINTEXT);
  });

  it('deploy persist: does NOT rewrite a PREVIOUS-generation record onto today template', () => {
    const secrets: RecordedSecretValues = new Map([['some-resolved-plaintext', TEMPLATE_EXPR_CURR]]);

    const persisted = redactSecretsForState(
      envBag(STATE_EXPR_PREV),
      secrets,
      envBag(TEMPLATE_EXPR_CURR)
    );

    expect(envLeaf(persisted)).toBe(STATE_EXPR_PREV);
  });

  it('cdkd import: positions the token-shaped plaintext through the intrinsic skeleton', () => {
    const joined = '{{resolve:secretsmanager:app/db-123456789012:SecretString:password}}';
    const secrets: RecordedSecretValues = new Map([[TOKEN_SHAPED_PLAINTEXT, joined]]);

    const persisted = redactSecretsForState(
      envBag(TOKEN_SHAPED_PLAINTEXT),
      secrets,
      envBag({
        'Fn::Join': [
          '',
          ['{{resolve:secretsmanager:app/db-', { Ref: 'AWS::AccountId' }, ':SecretString:password}}'],
        ],
      })
    );

    expect(envLeaf(persisted)).toBe(joined);
    expect(JSON.stringify(persisted)).not.toContain(TOKEN_SHAPED_PLAINTEXT);
  });

  it('rollback replay: redacts the token-shaped plaintext onto the journaled expression', () => {
    const secureExpr = '{{resolve:ssm:/prod/db/password}}';
    const secrets: RecordedSecretValues = new Map([[TOKEN_SHAPED_PLAINTEXT, secureExpr]]);

    const persisted = redactSecretsForState(
      envBag(TOKEN_SHAPED_PLAINTEXT),
      secrets,
      envBag(secureExpr),
      STATE_DERIVED_RULES
    );

    expect(envLeaf(persisted)).toBe(secureExpr);
    expect(JSON.stringify(persisted)).not.toContain(TOKEN_SHAPED_PLAINTEXT);
  });

  it('observed readback (#1900, no secrets map): redacts onto the record own expression', () => {
    const scrubbed = scrubResourceRecord(
      {
        properties: envBag(EXPR),
        observedProperties: envBag(TOKEN_SHAPED_PLAINTEXT),
      },
      new Map()
    );

    expect(envLeaf(scrubbed.observedProperties)).toBe(EXPR);
    expect(JSON.stringify(scrubbed)).not.toContain(TOKEN_SHAPED_PLAINTEXT);
  });

  it('observed readback (template source): redacts onto the template expression', () => {
    const secrets: RecordedSecretValues = new Map([[TOKEN_SHAPED_PLAINTEXT, EXPR]]);

    const scrubbed = scrubResourceRecord(
      {
        properties: envBag(TOKEN_SHAPED_PLAINTEXT),
        observedProperties: envBag(TOKEN_SHAPED_PLAINTEXT),
      },
      secrets,
      envBag(EXPR)
    );

    expect(envLeaf(scrubbed.properties)).toBe(EXPR);
    expect(envLeaf(scrubbed.observedProperties)).toBe(EXPR);
    expect(JSON.stringify(scrubbed)).not.toContain(TOKEN_SHAPED_PLAINTEXT);
  });

  it('cdkd scrub: keeps a state expression that the template has since edited', () => {
    const secrets: RecordedSecretValues = new Map([['some-other-plaintext', TEMPLATE_EXPR_CURR]]);

    const positioned = redactSecretsForState(
      envBag(STATE_EXPR_PREV),
      secrets,
      envBag(TEMPLATE_EXPR_CURR),
      TEMPLATE_SOURCED_RULES
    );

    expect(envLeaf(positioned)).toBe(STATE_EXPR_PREV);
  });

  it('cdkd scrub: still cleans a legacy token-shaped plaintext, in the same pass', () => {
    const secrets: RecordedSecretValues = new Map([[TOKEN_SHAPED_PLAINTEXT, EXPR]]);

    const positioned = redactSecretsForState(
      envBag(TOKEN_SHAPED_PLAINTEXT),
      secrets,
      envBag(EXPR),
      TEMPLATE_SOURCED_RULES
    );

    expect(envLeaf(positioned)).toBe(EXPR);
    expect(JSON.stringify(positioned)).not.toContain(TOKEN_SHAPED_PLAINTEXT);
  });

  it('cdkd scrub observed walk: keeps a baseline expression the template has edited', () => {
    const scrubbed = scrubResourceRecord(
      {
        properties: envBag(TEMPLATE_EXPR_CURR),
        observedProperties: envBag(STATE_EXPR_PREV),
      },
      new Map(),
      undefined,
      'state-cross-generation'
    );

    expect(envLeaf(scrubbed.observedProperties)).toBe(STATE_EXPR_PREV);
  });

  it('cdkd scrub observed walk: still cleans a legacy plaintext baseline', () => {
    const scrubbed = scrubResourceRecord(
      {
        properties: envBag(TEMPLATE_EXPR_CURR),
        observedProperties: envBag('a-plain-resolved-secret'),
      },
      new Map(),
      undefined,
      'state-cross-generation'
    );

    expect(envLeaf(scrubbed.observedProperties)).toBe(TEMPLATE_EXPR_CURR);
  });

  it('does NOT splice a recorded secret VALUE into a leaf that is already an expression', () => {
    // The secret value 'prod' deliberately also occurs inside the unrelated reference's text.
    const secrets: RecordedSecretValues = new Map([['prod', '{{resolve:ssm:/app/env}}']]);
    const stateLeaf = '{{resolve:secretsmanager:prod/db:SecretString:password}}';

    const positioned = redactSecretsForState(
      envBag(stateLeaf),
      secrets,
      envBag(TEMPLATE_EXPR_CURR),
      TEMPLATE_SOURCED_RULES
    );

    expect(envLeaf(positioned)).toBe(stateLeaf);
  });

  it('does NOT splice a recorded secret VALUE into an expression on the value-scan walk', () => {
    const secrets: RecordedSecretValues = new Map([['prod', '{{resolve:ssm:/app/env}}']]);
    const stateLeaf = '{{resolve:secretsmanager:prod/db:SecretString:password}}';

    expect(envLeaf(redactSecretsForState(envBag(stateLeaf), secrets))).toBe(stateLeaf);
  });

  it('still redacts a token-shaped leaf that is a WHOLE recorded plaintext', () => {
    const secrets: RecordedSecretValues = new Map([[TOKEN_SHAPED_PLAINTEXT, EXPR]]);

    expect(envLeaf(redactSecretsForState(envBag(TOKEN_SHAPED_PLAINTEXT), secrets))).toBe(EXPR);
  });

  it('defaults to TEMPLATE_DERIVED_RULES, so a keyless list still descends', () => {
    const EXPR_A = '{{resolve:secretsmanager:app/a:SecretString:pw}}';
    const EXPR_B = '{{resolve:secretsmanager:app/b:SecretString:pw}}';
    const SHARED = 'one-value-two-references';
    const secrets: RecordedSecretValues = new Map([[SHARED, EXPR_B]]);

    const persisted = redactSecretsForState({ Command: [SHARED, SHARED] }, secrets, {
      Command: [EXPR_A, EXPR_B],
    });

    expect((persisted as Record<string, unknown>)['Command']).toEqual([EXPR_A, EXPR_B]);
  });

  // Must be ssm: a secretsmanager expression is accepted by spelling even with trustAnyExpression
  // off.
  it('trusts an unrecorded ssm expression from a STATE source on the scrub observed walk', () => {
    const unrecordedSsm = '{{resolve:ssm:/legacy/db/password}}';

    const scrubbed = scrubResourceRecord(
      {
        properties: envBag(unrecordedSsm),
        observedProperties: envBag('a-plain-resolved-secret'),
      },
      new Map(),
      undefined,
      'state-cross-generation'
    );

    expect(envLeaf(scrubbed.observedProperties)).toBe(unrecordedSsm);
  });

  it('does NOT persist a public ssm expression from a template source', () => {
    const publicExpr = '{{resolve:ssm:/app/public-host}}';
    const secrets: RecordedSecretValues = new Map([[TOKEN_SHAPED_PLAINTEXT, EXPR]]);

    const persisted = redactSecretsForState(
      envBag('public-host-value'),
      secrets,
      envBag(publicExpr)
    );

    expect(envLeaf(persisted)).toBe('public-host-value');
  });
});
