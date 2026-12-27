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

  // As Python 3 prints them: json.dumps(...), then str({...}), each once and inside json.dumps.
  it.each([
    ['Café"p9', String.raw`Caf\u00e9\"p9`, String.raw`Caf\\u00e9\\\"p9`],
    ['\u79d8\u5bc6\u306e\u5024\u3067\u3059', String.raw`\u79d8\u5bc6\u306e\u5024\u3067\u3059`, String.raw`\\u79d8\\u5bc6\\u306e\\u5024\\u3067\\u3059`],
    [`a"b'cd`, String.raw`a"b\'cd`, String.raw`a\"b\\'cd`],
    [`a"b'c\\d`, String.raw`a"b\'c\\d`, String.raw`a\"b\\'c\\\\d`],
    [`a"b\\cd`, String.raw`a"b\\cd`, String.raw`a\"b\\\\cd`],
    ['{"k":"v\n1"}', String.raw`{"k":"v\n1"}`, String.raw`{\"k\":\"v\\n1\"}`],
    // `"` stands in the text around the value; U+00A0 is a no-break space.
    ["O'Brien7", String.raw`O\'Brien7`, String.raw`O\\'Brien7`],
    ['p4ss\u00a0word', String.raw`p4ss\xa0word`, String.raw`p4ss\\xa0word`],
  ])('%s, as Python spells it', (secret, once, twice) => {
    const bag = new Map([[secret, '***']]);
    expect(maskSecretsInText(`<${once}> <${twice}>`, bag)).toBe('<***> <***>');
  });

  it('is left to the printing maskers: what decides on stored values searches the value itself', () => {
    const text = JSON.stringify({ password: 'a"bcd' });
    expect(maskRecordedSecretsInText(text, new Map([['a"bcd', '***']]))).toBe(text);
  });
});
