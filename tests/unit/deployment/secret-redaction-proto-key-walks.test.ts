import { describe, it, expect, beforeEach, afterEach } from 'vite-plus/test';
import {
  clearRecordedSecretExpressions,
} from '../../../src/deployment/secret-redaction.js';
import { redactSecretsForState } from '../../../src/deployment/secret-redaction/redact-state.js';
import {
  TEMPLATE_DERIVED_RULES,
  STATE_SOURCED_READBACK_RULES,
} from '../../../src/deployment/secret-redaction/rules.js';

const EXPR = '{{resolve:secretsmanager:app/db:SecretString:password}}';
const PLAINTEXT = 'the-resolved-password';

// JSON.parse, not an object literal: only it yields an own enumerable `__proto__` key.
function parsedWithProtoKey(pw: string): Record<string, unknown> {
  return JSON.parse(`{"Pw":${JSON.stringify(pw)},"__proto__":{"polluted":true}}`) as Record<
    string,
    unknown
  >;
}

describe('secret-redaction - an own `__proto__` key survives every walk (issue #1943)', () => {
  beforeEach(() => clearRecordedSecretExpressions());
  afterEach(() => clearRecordedSecretExpressions());

  it('WALK 1 (value scan, no source): keeps the key and redacts its sibling', () => {
    const out = redactSecretsForState(
      parsedWithProtoKey(PLAINTEXT),
      new Map([[PLAINTEXT, EXPR]])
    ) as Record<string, unknown>;

    expect(Object.hasOwn(out, '__proto__')).toBe(true);
    expect(Object.getOwnPropertyDescriptor(out, '__proto__')?.value).toEqual({ polluted: true });
    expect(out['Pw']).toBe(EXPR);
    // Read `polluted` off `out`, not `{}`: a broken accumulator changes out's prototype, never
    // Object.prototype.
    expect((out as Record<string, unknown>)['polluted']).toBeUndefined();
  });

  it('WALK 2 (path pass): keeps the key when the SOURCE positions its sibling', () => {
    const out = redactSecretsForState(
      parsedWithProtoKey(PLAINTEXT),
      new Map([[PLAINTEXT, EXPR]]),
      { Pw: EXPR },
      TEMPLATE_DERIVED_RULES
    ) as Record<string, unknown>;

    expect(Object.hasOwn(out, '__proto__')).toBe(true);
    expect(Object.getOwnPropertyDescriptor(out, '__proto__')?.value).toEqual({ polluted: true });
    expect(out['Pw']).toBe(EXPR);
    expect((out as Record<string, unknown>)['polluted']).toBeUndefined();
  });

  it('WALK 3 (readback refusal): keeps the key when the refusal pass also walks it', () => {
    // The source must hold a dynamic reference, or the refusal pass returns the bag as is; the
    // empty map is deliberate.
    const out = redactSecretsForState(
      parsedWithProtoKey(PLAINTEXT),
      new Map<string, string>(),
      { Pw: EXPR },
      STATE_SOURCED_READBACK_RULES
    ) as Record<string, unknown>;

    expect(Object.hasOwn(out, '__proto__')).toBe(true);
    expect(Object.getOwnPropertyDescriptor(out, '__proto__')?.value).toEqual({ polluted: true });
    expect(out['Pw']).toBe(EXPR);
    expect((out as Record<string, unknown>)['polluted']).toBeUndefined();
  });
});
