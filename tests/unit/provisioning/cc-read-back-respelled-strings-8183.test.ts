import { describe, it, expect } from 'vite-plus/test';
import {
  respelledDocumentsEqual,
  respelledKeysOf,
  respelledRevertSpelling,
} from '../../../src/provisioning/cc-read-back-respelled-strings.js';
import { alignRespelledDocuments } from '../../../src/analyzer/drift-respelled-documents.js';

/**
 * go-to-k/cdkd#8183: the edges of the respelled-document helpers the drift
 * comparison and `--revert` share. The generated class test over every row
 * is `tests/unit/cli/drift-respelled-documents-8183.test.ts`.
 */
const AMPLIFY = 'AWS::Amplify::App';
const YAML = "customHeaders:\n  - pattern: '**'\n    headers:\n      - key: X-A\n        value: v1\n";
const READ_BACK = '[{"pattern":"**","headers":[{"key":"X-A","value":"v1"}]}]';

describe('respelled-document helpers (go-to-k/cdkd#8183)', () => {
  it('the declared YAML and its read-back JSON are one document; an edit is not', () => {
    expect(respelledDocumentsEqual(AMPLIFY, 'CustomHeaders', YAML, READ_BACK)).toBe(true);
    expect(respelledDocumentsEqual(AMPLIFY, 'CustomHeaders', YAML, READ_BACK.replace('v1', 'v2'))).toBe(
      false
    );
  });

  it('a key or type outside the table is never equal by parse', () => {
    expect(respelledDocumentsEqual(AMPLIFY, 'BuildSpec', YAML, READ_BACK)).toBe(false);
    expect(respelledDocumentsEqual('AWS::S3::Bucket', 'CustomHeaders', YAML, READ_BACK)).toBe(false);
    expect(respelledKeysOf('AWS::S3::Bucket')).toEqual([]);
    expect(respelledKeysOf('__proto__')).toEqual([]);
  });

  it('scalars, unparsable text and lossy numbers keep the exact comparison', () => {
    expect(respelledDocumentsEqual(AMPLIFY, 'CustomHeaders', 'a', 'a ')).toBe(false);
    expect(respelledDocumentsEqual(AMPLIFY, 'CustomHeaders', '[1', '[1')).toBe(false);
    const big = (n: string): string => `[{"pattern":"${n}","headers":[]}, ${n}]`;
    expect(
      respelledDocumentsEqual(AMPLIFY, 'CustomHeaders', big('9007199254740993'), big('9007199254740992'))
    ).toBe(false);
  });

  it('a long digit run compares by its spelling, quoted or not', () => {
    const json = (v: string): string => `[{"pattern":"**","headers":[{"key":"X-A","value":${v}}]}]`;
    const yaml = (v: string): string =>
      `customHeaders:\n  - pattern: '**'\n    headers:\n      - key: X-A\n        value: ${v}\n`;
    expect(respelledDocumentsEqual(AMPLIFY, 'CustomHeaders', yaml('"1234567890123456789"'), json('"1234567890123456789"'))).toBe(true);
    expect(respelledDocumentsEqual(AMPLIFY, 'CustomHeaders', yaml('9007199254740993'), json('9007199254740993'))).toBe(true);
    expect(respelledDocumentsEqual(AMPLIFY, 'CustomHeaders', yaml('9007199254740993'), json('9007199254740992'))).toBe(false);
    expect(respelledDocumentsEqual(AMPLIFY, 'CustomHeaders', yaml('1e400'), json('1e401'))).toBe(false);
    // 18 significant digits round to one double: kept exact, so not equal.
    expect(respelledDocumentsEqual(AMPLIFY, 'CustomHeaders', yaml('12345678.1234567891'), json('12345678.1234567892'))).toBe(false);
    expect(respelledDocumentsEqual(AMPLIFY, 'CustomHeaders', yaml('1.5'), json('1.5'))).toBe(true);
  });

  it('near-equal long numbers never compare equal (generated), equal spellings do', () => {
    const json = (v: string): string => `[{"pattern":"**","headers":[{"key":"X-A","value":${v}}]}]`;
    const yaml = (v: string): string =>
      `customHeaders:\n  - pattern: '**'\n    headers:\n      - key: X-A\n        value: ${v}\n`;
    const shapes = [
      (d: string): string => d, // integer
      (d: string): string => `${d}e5`, // integer mantissa, exponent
      (d: string): string => `${d.slice(0, 8)}.${d.slice(8)}`, // decimal
      (d: string): string => `${d.slice(0, 1)}.${d.slice(1)}E-3`, // decimal, exponent
      (d: string): string => `-${d}`,
    ];
    let cases = 0;
    for (let len = 16; len <= 20; len++) {
      const base = '1234567890123456789012'.slice(0, len);
      const next = `${base.slice(0, -1)}${(Number(base.at(-1)) + 1) % 10}`;
      for (const shape of shapes) {
        const [a, b] = [shape(base), shape(next)];
        expect(respelledDocumentsEqual(AMPLIFY, 'CustomHeaders', yaml(a), json(b)), `${a} vs ${b}`).toBe(false);
        expect(respelledDocumentsEqual(AMPLIFY, 'CustomHeaders', yaml(a), json(a)), `${a}`).toBe(true);
        cases += 2;
      }
    }
    expect(cases).toBe(50);
    expect(
      respelledDocumentsEqual(AMPLIFY, 'CustomHeaders', yaml('12345678901234567e5'), json('12345678901234568e5'))
    ).toBe(false);
  });

  it('numerically equal YAML 1.2 scalars spelled differently are not equal (unmeasured respellings)', () => {
    const json = (v: string): string => `[{"pattern":"**","headers":[{"key":"X-A","value":${v}}]}]`;
    const yaml = (v: string): string =>
      `customHeaders:\n  - pattern: '**'\n    headers:\n      - key: X-A\n        value: ${v}\n`;
    for (const [y, j] of [
      ['0x1F', '31'],
      ['1.50', '1.5'],
      ['1e2', '100.0'],
      ['0o17', '15'],
      ['31', '"31"'],
    ]) {
      expect(respelledDocumentsEqual(AMPLIFY, 'CustomHeaders', yaml(y!), json(j!)), `${y} vs ${j}`).toBe(false);
    }
    for (const v of ['true', 'false', 'null', '31', '-1.5']) {
      expect(respelledDocumentsEqual(AMPLIFY, 'CustomHeaders', yaml(v), json(v)), v).toBe(true);
    }
    // A string compares by value, quoted or plain.
    expect(respelledDocumentsEqual(AMPLIFY, 'CustomHeaders', yaml('no-store'), json('"no-store"'))).toBe(true);
    expect(respelledDocumentsEqual(AMPLIFY, 'CustomHeaders', yaml("'v'"), json('"v"'))).toBe(true);
  });

  it('a wrapper key beside another key is not stripped', () => {
    const two = '{"customHeaders":[1],"other":2}';
    expect(respelledDocumentsEqual(AMPLIFY, 'CustomHeaders', two, '[1]')).toBe(false);
  });

  it('revert spelling: declared when equal, else the read-back wrapped; a wrapped or non-JSON baseline as is', () => {
    expect(respelledRevertSpelling(AMPLIFY, 'CustomHeaders', YAML, READ_BACK)).toBe(YAML);
    expect(respelledRevertSpelling(AMPLIFY, 'CustomHeaders', undefined, READ_BACK)).toBe(
      `{"customHeaders":${READ_BACK}}`
    );
    expect(
      respelledRevertSpelling(AMPLIFY, 'CustomHeaders', YAML.replace('v1', 'v9'), READ_BACK)
    ).toBe(`{"customHeaders":${READ_BACK}}`);
    expect(
      respelledRevertSpelling(AMPLIFY, 'CustomHeaders', undefined, `{"customHeaders":${READ_BACK}}`)
    ).toBeUndefined();
    expect(respelledRevertSpelling(AMPLIFY, 'CustomHeaders', undefined, YAML)).toBeUndefined();
    expect(respelledRevertSpelling(AMPLIFY, 'CustomHeaders', undefined, '"x"')).toBeUndefined();
    expect(respelledRevertSpelling(AMPLIFY, 'BuildSpec', undefined, READ_BACK)).toBeUndefined();
    expect(respelledRevertSpelling(AMPLIFY, 'CustomHeaders', undefined, 7)).toBeUndefined();
  });

  it('alignment returns the input by identity when nothing applies, a copy otherwise', () => {
    const state = { CustomHeaders: YAML, Name: 'a' };
    expect(alignRespelledDocuments('AWS::S3::Bucket', state, { CustomHeaders: READ_BACK })).toBe(state);
    expect(alignRespelledDocuments(AMPLIFY, state, { Name: 'a' })).toBe(state);
    const aligned = alignRespelledDocuments(AMPLIFY, state, { CustomHeaders: READ_BACK, Name: 'a' });
    expect(aligned).toEqual({ CustomHeaders: READ_BACK, Name: 'a' });
    expect(state.CustomHeaders).toBe(YAML);
  });
});
