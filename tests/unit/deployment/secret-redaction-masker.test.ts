import { describe, it, expect } from 'vite-plus/test';
import {
  createSecretMasker,
  maskSecretsInText,
  SECRET_MASK,
  type RecordedSecretValues,
} from '../../../src/deployment/secret-redaction.js';

describe('createSecretMasker', () => {
  const PLAINTEXT = 'super-secret-plaintext-value';
  const EXPR = '{{resolve:secretsmanager:my-secret:SecretString:client_secret::}}';

  function bag(): RecordedSecretValues {
    return new Map([[PLAINTEXT, EXPR]]);
  }

  it('masks a whole-value match', () => {
    expect(createSecretMasker(bag())(PLAINTEXT)).toBe(SECRET_MASK);
  });

  it('masks an EMBEDDED match, which is the provider-warning shape', () => {
    const masked = createSecretMasker(bag())(`EnabledMfas entries "${PLAINTEXT}" (not a list)`);
    expect(masked).toBe(`EnabledMfas entries "${SECRET_MASK}" (not a list)`);
    expect(masked).not.toContain(PLAINTEXT);
  });

  it('leaves text with no secret in it byte-identical', () => {
    const text = 'EnabledMfas entries "SOFTWARE_TOKEN" (not a list)';
    expect(createSecretMasker(bag())(text)).toBe(text);
  });

  it('agrees with maskSecretsInText for the same bag', () => {
    const b = bag();
    const text = `a ${PLAINTEXT} b`;
    expect(createSecretMasker(b)(text)).toBe(maskSecretsInText(text, b));
  });

  it('is an identity for an empty bag', () => {
    expect(createSecretMasker(new Map())(PLAINTEXT)).toBe(PLAINTEXT);
  });

  // Every production caller fills the bag before binding the masker, so only this test catches an
  // empty-bag early-out.
  it('masks values added to the bag AFTER the masker was built', () => {
    const b: RecordedSecretValues = new Map();
    const mask = createSecretMasker(b);
    expect(mask(PLAINTEXT)).toBe(PLAINTEXT);
    b.set(PLAINTEXT, EXPR);
    expect(mask(PLAINTEXT)).toBe(SECRET_MASK);
  });
});
