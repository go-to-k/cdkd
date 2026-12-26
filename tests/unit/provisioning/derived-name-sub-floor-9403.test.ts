/**
 * go-to-k/cdkd#9403 class: a derived-name pair whose RESOLVED raw value embeds a secret shorter than
 * BASE_MASKER_SUBSTRING_FLOOR is still a needle. The base masker cannot see such a secret inside a
 * longer value; the operation's bound resolved-secret bags can, at any length. Generated over secret
 * length x where the secret sits in the name x a rewritten (prefixed) derived name, through the one
 * helper every provider builds its pairs with, plus the predicate the hand-filtered sites call.
 */
import { describe, it, expect } from 'vite-plus/test';
import {
  BASE_MASKER_SUBSTRING_FLOOR,
  createMaskedLogSinks,
  isSecretDerivedName,
  withDerivedNameMasks,
} from '../../../src/provisioning/masked-retry-logger.js';
import { createSecretMasker } from '../../../src/deployment/secret-redaction.js';
import { withCurrentResourceSecrets } from '../../../src/deployment/resource-secrets-scope.js';

const quiet = { debug: () => undefined, warn: () => undefined };
const REF = '{{resolve:secretsmanager:s:SecretString:::}}';

const SECRETS = ['q', 'q7', 'q7z', 'q7zk', 'q7zkw'];
const SHAPES: Array<[string, (secret: string) => string]> = [
  ['suffix', (s) => `role-${s}`],
  ['prefix', (s) => `${s}-role`],
  ['inside', (s) => `ro${s}le`],
];
const REWRITES: Array<[string, (name: string) => string]> = [
  ['as declared', (n) => n],
  ['stack-prefixed', (n) => `MyStack-${n}`],
];

const cases = SECRETS.flatMap((secret) =>
  SHAPES.flatMap(([shape, build]) =>
    REWRITES.map(([rewrite, derive]) => ({ secret, shape, rewrite, raw: build(secret), derive }))
  )
);

describe('a resolved name embedding a sub-floor secret is a derived-name needle (#9403 class)', () => {
  it('covers secrets below and above the substring floor', () => {
    expect(SECRETS.filter((s) => s.length < BASE_MASKER_SUBSTRING_FLOOR).length).toBeGreaterThan(0);
    expect(SECRETS.filter((s) => s.length >= BASE_MASKER_SUBSTRING_FLOOR).length).toBeGreaterThan(
      0
    );
  });

  it.each(cases)('$secret $shape, $rewrite', ({ secret, raw, derive }) => {
    const bag = new Map([[secret, REF]]);
    const derived = derive(raw);
    withCurrentResourceSecrets(bag, () => {
      const base = createMaskedLogSinks(quiet, createSecretMasker(bag));
      expect(isSecretDerivedName(raw, base.mask)).toBe(true);
      const { mask } = withDerivedNameMasks(quiet, base, [[raw, derived]]);
      const line = mask(`replacing role: from old to ${derived} now`);
      expect(line).not.toContain(derived);
      expect(line).not.toContain(raw);
    });
  });

  it('a name embedding no secret stays a plain name', () => {
    const bag = new Map([['zz', REF]]);
    withCurrentResourceSecrets(bag, () => {
      const base = createMaskedLogSinks(quiet, createSecretMasker(bag));
      expect(isSecretDerivedName('role-q7', base.mask)).toBe(false);
      const { mask } = withDerivedNameMasks(quiet, base, [['role-q7', 'role-q7']]);
      expect(mask('replacing role-q7')).toBe('replacing role-q7');
    });
  });

  it('outside a bound bag, a sub-floor secret is no evidence by itself', () => {
    const bag = new Map([['q7', REF]]);
    const base = createMaskedLogSinks(quiet, createSecretMasker(bag));
    expect(isSecretDerivedName('role-q7', base.mask)).toBe(false);
  });
});
