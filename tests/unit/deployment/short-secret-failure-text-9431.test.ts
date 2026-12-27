import { describe, expect, it } from 'vite-plus/test';
import {
  maskHandlerText,
  withPrintingSecrets,
} from '../../../src/deployment/resource-secrets-scope.js';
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
});
