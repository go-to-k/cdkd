import { describe, expect, it } from 'vite-plus/test';
import { movedSecretTest } from '../../../src/deployment/secret-redaction/moved-secret.js';
import { secretReferenceTest } from '../../../src/deployment/secret-redaction/off-template-echo/pairing.js';
import { intrinsicSkeletonPattern, redactForState } from '../../../src/deployment/secret-redaction.js';
import { maskRenderedDefinition } from '../../../src/deployment/secret-redaction/rendered-definition.js';
import { onlySecretReferencesDiffer } from '../../../src/provisioning/secret-reference-immutable.js';

const REF = '{{resolve:secretsmanager:app:SecretString:k}}';
const LONG = 'text (a+b) '.repeat(4000);
const mask = (text: string): string => text.replaceAll('the-value', '***');

describe('a text a RegExp is too short for (#9973)', () => {
  it('is over the length that throws', () => {
    expect(() => new RegExp(`^${LONG.replace(/[()+]/g, '\\$&')}$`).test(LONG)).toThrow('too large');
  });

  it('is compared with its record before an update', () => {
    const recorded = `${LONG}${REF}`;
    expect(onlySecretReferencesDiffer(`${LONG}the-value`, recorded, mask)).toBe(true);
    expect(onlySecretReferencesDiffer(`${LONG}x the-value`, `${LONG}y ${REF}`, mask)).toBe(false);
  });

  it.each([REF, '***'])('is compared with AWS by drift, beside %s', (held) => {
    const baseline = { Body: `${LONG}${held} end` };
    const moved = movedSecretTest(
      { baseline, properties: baseline, resolved: { Body: `${LONG}the-value end` } },
      { Body: `${LONG}the-value end`, Other: 'x-the-value-y' },
      secretReferenceTest()
    );
    expect(moved.name('Other', 'x-the-value-y')).toBe(held === REF);
    expect(moved.name('Other', 'by-hand')).toBe(false);
  });

  it('is no secret reference itself', () => {
    expect(intrinsicSkeletonPattern({ 'Fn::Join': ['', [LONG, { Ref: 'A' }]] })).toBeUndefined();
  });

  it.each([10_000, 10_001, 40_000])('is redacted from state when the secret has %i characters', (length) => {
    const secret = `${'text (a+b) '.repeat(4000)}`.slice(0, length - 1) + '!';
    const short = 'a+b) text';
    const SHORT_REF = '{{resolve:secretsmanager:short}}';
    const secrets = new Map([[secret, REF], [short, SHORT_REF]]);
    const bag = { a: secret, b: `x ${secret} y ${short}.`, c: 'plain' };
    expect(redactForState(bag, { provenance: 'value-scan', secrets })).toEqual({
      a: REF,
      b: `x ${REF} y ${SHORT_REF}.`,
      c: 'plain',
    });
  });

  it('leaves a public text beside a long secret that was sent in a definition', () => {
    const secret = LONG.trim();
    const { bag } = maskRenderedDefinition(
      { Definition: { a: `x ${secret}`, b: 'plain' } },
      { DefinitionString: '***' },
      {
        isSecretReference: () => false,
        secretTexts: [secret, 'zzzz'],
        sent: { DefinitionString: JSON.stringify({ a: `x ${secret}`, b: 'plain' }) },
      }
    );
    expect(bag['Definition']).toEqual({ a: '***', b: 'plain' });
  });

  it('is masked in a definition when the secret is that long', () => {
    const secret = LONG.trim();
    const { bag } = maskRenderedDefinition(
      { Definition: { a: secret, b: 'plain' } },
      { DefinitionString: `{"a":"${REF}","b":"plain"}` },
      { isSecretReference: (token) => token.includes(':secretsmanager:'), secretTexts: [secret] }
    );
    expect(JSON.stringify(bag)).not.toContain('text (a+b)');
  });
});
