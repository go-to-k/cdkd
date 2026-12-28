import { describe, expect, it } from 'vite-plus/test';
import {
  maskHandlerText,
  withPrintingSecrets,
} from '../../../src/deployment/resource-secrets-scope.js';
import { recordDerivedSecretText } from '../../../src/deployment/secret-redaction/derived-secret-leaves.js';
import {
  printedSideValuesOf,
  printingCorpusOf,
} from '../../../src/deployment/secret-redaction/log-only.js';
import { possiblyMaskedKeys } from '../../../src/deployment/masked-property-fingerprints.js';
import { recordMaskOnlyValuesIn } from '../../../src/deployment/secret-redaction/mask-only.js';
import { maskSecretsInError } from '../../../src/deployment/secret-redaction.js';
import { currentLogLineMasker } from '../../../src/utils/log-line-masker.js';

const bagOf = (secret: string) => new Map([[secret, '***']]);
const printed = (text: string, secret: string): string =>
  withPrintingSecrets(bagOf(secret), () => currentLogLineMasker()!(text));

describe('a secret of 1 to 3 characters in a failure text', () => {
  it.each([
    ['z8', 'rejected: {"Password":"z8","n":1}', 'rejected: {"Password":"***","n":1}'],
    ['z8', String.raw`rejected: "{\"Password\":\"z8\"}"`, String.raw`rejected: "{\"Password\":\"***\"}"`],
    ['z8', "Value 'z8' at 'tier' failed", "Value '***' at 'tier' failed"],
    ['z8', 'login failed password=z8', 'login failed password=***'],
    ['z8', '{"Url":"db://app:z8@host/main"}', '{"Url":"db://app:***@host/main"}'],
    ['z"', String.raw`{"Password":"z\""}`, '{"Password":"***"}'],
    ['28', '{"Pin":"28"}', '{"Pin":"***"}'],
    ['z8', '{"Conn":"host=db;pw=z8:5432"}', '{"Conn":"host=db;pw=***:5432"}'],
    ['z8', String.raw`{"Url":"db:\/\/app:z8@host"}`, String.raw`{"Url":"db:\/\/app:***@host"}`],
  ])('%s in %s', (secret, text, expected) => {
    expect(printed(text, secret)).toBe(expected);
    expect(maskSecretsInError(new Error(text), bagOf(secret)).message).toBe(expected);
  });

  it.each([
    ['1', 'attempt 1/5 after 1.5s at 12:1:01, 1 resource left'],
    ['a', 'Failed to create a resource'],
    ['z8', 'arn:aws:sqs:us-east-1:1:xz8y'],
  ])('%s leaves an ordinary line alone: %s', (secret, text) => {
    expect(printed(text, secret)).toBe(text);
  });

  it('is masked in a sentence only where a handler wrote it', () => {
    const text = 'z8 is not the password of app-z8x';
    expect(withPrintingSecrets(bagOf('z8'), () => maskHandlerText(text, undefined))).toBe(
      '*** is not the password of app-z8x'
    );
    expect(printed(text, 'z8')).toBe(text);
  });

  it('is masked on the line after a line break the text spells', () => {
    const text = String.raw`{"errorMessage":"invalid code:\nz8"}`;
    expect(withPrintingSecrets(bagOf('z8'), () => maskHandlerText(text, undefined))).toBe(
      String.raw`{"errorMessage":"invalid code:\n***"}`
    );
  });

  it('is known when a custom resource answers it as a string or a number', () => {
    const bag = new Map<string, string>();
    recordMaskOnlyValuesIn({ Pin: 'z8', Code: 729 }, bag);
    expect(withPrintingSecrets(bag, () => maskHandlerText('bad z8, bad 729', undefined))).toBe(
      'bad ***, bad ***'
    );
  });

  it.each([
    ['a sentence', '-', 'login - now', true],
    ['the base64 of a text', 'z8', Buffer.from('login z8\n').toString('base64'), true],
    ['a command', 'z8', 'mysql -uapp -pz8 db', true],
    ['a URL', 'z8', 'db://app:z8@host', true],
    ['a header', 'z8', `Basic ${Buffer.from('app:z8').toString('base64')}`, true],
    ['a public name that holds the character', '-', 'us-east-1', false],
    ['a word', 'a', 'Password', false],
  ])('records the text around it: %s', (_what, secret, text, recorded) => {
    const bag = new Map<string, string>();
    recordDerivedSecretText({ Ref: 'Pin' }, text, bag, true, () => new Map([['Pin', [secret]]]));
    expect(printedSideValuesOf(bag).includes(text)).toBe(recorded);
    expect([...printingCorpusOf(bag).keys()]).not.toContain(text);
  });

  it('keeps a short answer of a custom resource out of what decides the sent value', () => {
    const bag = new Map<string, string>();
    recordMaskOnlyValuesIn({ Port: '443', Size: 5432 }, bag);
    expect(possiblyMaskedKeys({ Port: '443', Size: '5432' }, [bag])).toEqual([]);
  });
});
