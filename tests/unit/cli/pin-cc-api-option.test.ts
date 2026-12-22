import { describe, it, expect } from 'vite-plus/test';
import { parsePinCcApiToken, pinCcApiOption } from '../../../src/cli/options.js';

describe('parsePinCcApiToken', () => {
  it('accumulates across repeats, in order', () => {
    expect(parsePinCcApiToken('B', parsePinCcApiToken('A', undefined))).toEqual(['A', 'B']);
  });

  it('trims surrounding whitespace', () => {
    expect(parsePinCcApiToken('  MyTopic  ', undefined)).toEqual(['MyTopic']);
  });

  it('rejects a CDK display path, which is the likely mistake', () => {
    expect(() => parsePinCcApiToken('MyStack/MyTopic/Resource', undefined)).toThrow(
      /--pin-cc-api/
    );
  });

  it('rejects an empty token', () => {
    expect(() => parsePinCcApiToken('   ', undefined)).toThrow(/--pin-cc-api/);
  });

  it('rejects a leading digit (CFn logical ids start with a letter)', () => {
    expect(() => parsePinCcApiToken('9Lives', undefined)).toThrow(/--pin-cc-api/);
  });

  it('names the flag in its error, not a sibling flag', () => {
    expect(() => parsePinCcApiToken('a/b', undefined)).toThrow(/--pin-cc-api/);
    expect(() => parsePinCcApiToken('a/b', undefined)).not.toThrow(/--recreate-via/);
  });

  it('is registered as a repeatable option taking a value', () => {
    expect(pinCcApiOption.flags).toContain('--pin-cc-api');
    expect(pinCcApiOption.flags).toContain('<logicalId>');
  });
});
