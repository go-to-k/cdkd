import { describe, it, expect, beforeEach, afterEach } from 'vite-plus/test';
import {
  scrubResourceRecord,
  recordSecretExpression,
  forgetSecretExpression,
  isRecordedSecretExpression,
  clearRecordedSecretExpressions,
  type RecordedSecretValues,
} from '../../../src/deployment/secret-redaction.js';
import { redactSecretsForState } from '../../../src/deployment/secret-redaction/redact-state.js';
import {
  STATE_SOURCED_READBACK_RULES,
  STATE_DERIVED_RULES,
  TEMPLATE_SOURCED_RULES,
} from '../../../src/deployment/secret-redaction/rules.js';

const EXPR_A = '{{resolve:ssm:/app/db/password}}';
const EXPR_B = '{{resolve:ssm:/legacy/db/password}}';
const SHARED = 'one-and-the-same-secret';

describe('secret-redaction - SecureString ssm pair sharing one value (issue #1910)', () => {
  beforeEach(() => clearRecordedSecretExpressions());
  afterEach(() => clearRecordedSecretExpressions());

  it('collapses onto one expression when the pass has no expression SET', () => {
    const map: RecordedSecretValues = new Map();
    map.set(SHARED, EXPR_A);
    map.set(SHARED, EXPR_B);
    expect(map.size).toBe(1);

    const redacted = redactSecretsForState(
      { Variables: { A: SHARED, B: SHARED } },
      map,
      { Variables: { A: EXPR_A, B: EXPR_B } }
    ) as { Variables: Record<string, string> };

    expect(JSON.stringify(redacted)).not.toContain(SHARED);
    expect(redacted.Variables['A']).toBe(EXPR_B);
    expect(redacted.Variables['B']).toBe(EXPR_B);
  });

  it('keeps each leaf on ITS OWN expression once the resolver records both', () => {
    recordSecretExpression(EXPR_A);
    recordSecretExpression(EXPR_B);

    const map: RecordedSecretValues = new Map();
    map.set(SHARED, EXPR_A);
    map.set(SHARED, EXPR_B);

    const redacted = redactSecretsForState(
      { Variables: { A: SHARED, B: SHARED } },
      map,
      { Variables: { A: EXPR_A, B: EXPR_B } }
    ) as { Variables: Record<string, string> };

    expect(redacted.Variables['A']).toBe(EXPR_A);
    expect(redacted.Variables['B']).toBe(EXPR_B);
    expect(JSON.stringify(redacted)).not.toContain(SHARED);
  });

  it('does NOT persist an ssm expression that was never recorded (#1901)', () => {
    recordSecretExpression(EXPR_A);
    const PUBLIC_EXPR = '{{resolve:ssm:/app/public-host}}';

    const redacted = redactSecretsForState(
      { Host: 'db.example.com', Password: SHARED },
      new Map([[SHARED, EXPR_A]]),
      { Host: PUBLIC_EXPR, Password: EXPR_A }
    ) as Record<string, string>;

    expect(redacted['Host']).toBe('db.example.com');
    expect(redacted['Password']).toBe(EXPR_A);
  });

  it('forgets a verdict, restoring the #1901 behavior for that expression', () => {
    // Assert before and after forgetting: the after half alone passes even if the recorded arm
    // never fires.
    const redactOnce = () =>
      (redactSecretsForState({ A: 'plain-config' }, new Map(), { A: EXPR_A }) as Record<
        string,
        string
      >)['A'];

    recordSecretExpression(EXPR_A);
    expect(isRecordedSecretExpression(EXPR_A)).toBe(true);
    expect(redactOnce()).toBe(EXPR_A);

    forgetSecretExpression(EXPR_A);
    expect(isRecordedSecretExpression(EXPR_A)).toBe(false);
    expect(redactOnce()).toBe('plain-config');
  });

  it('still redacts an observed readback from the record itself with no map', () => {
    const redacted = scrubResourceRecord(
      {
        properties: { Password: EXPR_A },
        observedProperties: { Password: SHARED },
      },
      new Map()
    );
    expect(redacted.observedProperties?.['Password']).toBe(EXPR_A);
  });

  it('never overwrites a bag leaf that is ALREADY an expression', () => {
    const stateBag = { Password: EXPR_B };
    const editedTemplate = { Password: EXPR_A };

    const redacted = redactSecretsForState(
      stateBag,
      new Map(),
      editedTemplate,
      TEMPLATE_SOURCED_RULES
    ) as Record<string, string>;

    expect(redacted['Password']).toBe(EXPR_B);
  });

  it('DOES take the source for a token-shaped leaf on an AWS-readback bag', () => {
    const redacted = redactSecretsForState(
      { Password: EXPR_B },
      new Map(),
      { Password: EXPR_A },
      STATE_SOURCED_READBACK_RULES
    ) as Record<string, string>;

    expect(redacted['Password']).toBe(EXPR_A);
  });

  it('still redacts a PLAINTEXT leaf from the same source (the guard is not a blanket skip)', () => {
    const redacted = redactSecretsForState(
      { Password: SHARED },
      new Map(),
      { Password: EXPR_A },
      STATE_SOURCED_READBACK_RULES
    ) as Record<string, string>;
    expect(redacted['Password']).toBe(EXPR_A);
  });

  it('descends arrays under STATE_DERIVED_RULES so a nested pair does not collapse', () => {
    recordSecretExpression(EXPR_A);
    recordSecretExpression(EXPR_B);
    const bag = { Env: [{ Value: SHARED }, { Value: SHARED }] };
    const source = { Env: [{ Value: EXPR_A }, { Value: EXPR_B }] };

    const redacted = redactSecretsForState(
      bag,
      new Map([[SHARED, EXPR_B]]),
      source,
      STATE_DERIVED_RULES
    ) as { Env: Array<{ Value: string }> };

    expect(redacted.Env[0]!.Value).toBe(EXPR_A);
    expect(redacted.Env[1]!.Value).toBe(EXPR_B);

    const collapsed = redactSecretsForState(
      bag,
      new Map([[SHARED, EXPR_B]]),
      source,
      STATE_SOURCED_READBACK_RULES
    ) as { Env: Array<{ Value: string }> };
    expect(collapsed.Env[0]!.Value).toBe(EXPR_B);
  });

  it('positions an observed readback against a STATE source unchanged', () => {
    const redacted = redactSecretsForState(
      { Password: SHARED },
      new Map(),
      { Password: EXPR_B },
      STATE_SOURCED_READBACK_RULES
    ) as Record<string, string>;
    expect(redacted['Password']).toBe(EXPR_B);
  });
});
