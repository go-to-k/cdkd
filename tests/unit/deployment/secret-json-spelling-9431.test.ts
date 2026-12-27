import { describe, expect, it } from 'vite-plus/test';
import {
  createUnionSecretMasker,
  maskRecordedSecretsInText,
  maskSecretsInText,
} from '../../../src/deployment/secret-redaction.js';

const SECRETS = ['a"bcd', 'a\\bcd', 'pw"\\"x', 'line\nbreak', 'tab\there', 'plain-text'];
const quoted = (value: unknown, times: number): string =>
  Array.from({ length: times }).reduce<string>((text) => JSON.stringify({ text }), String(value));

describe('a secret quoted as JSON in a failure text', () => {
  for (const secret of SECRETS) {
    for (const times of [0, 1, 2]) {
      it(`${JSON.stringify(secret)}, quoted ${times} time(s)`, () => {
        const bag = new Map([[secret, '***']]);
        const text = `rejected: ${quoted(`user:${secret}@host`, times)}`;
        const expected = `rejected: ${quoted('user:***@host', times)}`;
        expect(maskSecretsInText(text, bag)).toBe(expected);
        expect(createUnionSecretMasker([bag])(text)).toBe(expected);
      });
    }
  }

  it('is left to the printing maskers: what decides on stored values searches the value itself', () => {
    const text = JSON.stringify({ password: 'a"bcd' });
    expect(maskRecordedSecretsInText(text, new Map([['a"bcd', '***']]))).toBe(text);
  });
});
