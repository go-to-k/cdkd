import { describe, expect, it } from 'vite-plus/test';
import { secretReferenceTest } from '../../../src/deployment/secret-redaction/off-template-echo.js';
import { maskReadbackDocuments } from '../../../src/deployment/secret-redaction/off-template-echo.js';
import { placedDocument } from '../../../src/deployment/secret-redaction/reshaped-document.js';

const isSecretReference = secretReferenceTest();
const REF = '{{resolve:secretsmanager:s}}';
const place = (declared: string, held: unknown, sent?: string, isEditable = false): unknown =>
  placedDocument(declared, held, { isSecretReference, sent, isEditable });

describe('a document read back in another form', () => {
  it('spells a secret as the record does at its place', () => {
    const json = `{"a":"x-${REF}","n":1}`;
    expect(place(json, { a: 'x-q7Z', n: 1 }, '{"a":"x-q7Z","n":1}')).toEqual({
      a: `x-${REF}`,
      n: 1,
    });
    const yaml = `a: 1\nrun: ["echo ${REF}"]\n`;
    expect(place(yaml, { a: 1, run: ['echo q7Z'] }, 'a: 1\nrun: ["echo q7Z"]\n')).toEqual({
      a: 1,
      run: [`echo ${REF}`],
    });
  });

  it('masks a value the service reads as a number', () => {
    const [yaml, json] = [`pin: ${REF}\nb: 2\n`, `{"pin":${REF},"b":2}`];
    expect(place(yaml, { pin: 907, b: 2 }, 'pin: 907\nb: 2\n')).toEqual({ pin: '***', b: 2 });
    expect(place(json, { pin: 907, b: 2 }, '{"pin":907,"b":2}')).toEqual({ pin: '***', b: 2 });
  });

  it('keeps a member the service adds to what was sent, and none it cannot vouch for', () => {
    const json = `{"a":"x-${REF}"}`;
    const added = { a: 'x-q7Z', id: 'made' };
    expect(place(json, added, '{"a":"x-q7Z"}')).toEqual({ a: `x-${REF}`, id: 'made' });
    expect(place(json, added)).toBe('***');
    expect(place(json, { a: `x-${REF}`, id: 'made' })).toEqual({ a: `x-${REF}`, id: 'made' });
    expect(place(json, { a: `x-${REF}`, id: 'made' }, undefined, true)).toBe('***');
  });

  it('hides a document whose secret ends its text, or is the document', () => {
    const json = `{"a":"x-${REF}"}`;
    expect(place(json, { a: 'x-q', b: 't' }, '{"a":"x-q","b":"t"}')).toBe('***');
    expect(place(REF, { a: 'q7Z' }, '{"a":"q7Z"}')).toBe('***');
    expect(place(`{"${REF}":1}`, { q7Z: 1 }, '{"q7Z":1}')).toBe('***');
  });

  it('hides a text spelled anew only while it does not show each reference', () => {
    const json = `{"a":"${REF}","b":"${REF}"}`;
    expect(place(json, `{ "a": "${REF}", "b": "${REF}" }`)).toBe(
      `{ "a": "${REF}", "b": "${REF}" }`
    );
    expect(place(json, `{ "a": "${REF}", "b": "q7Z" }`)).toBe('***');
    expect(place(`plain ${REF}`, 'plain q7Z')).toBe('plain q7Z');
  });

  it('names what it hides only for a value as sent, else hides the property whole', () => {
    const properties = { Docs: [{ Name: 'n', Doc: `{"a":"x-${REF}"}` }] };
    const sent = { Docs: [{ Name: 'n', Doc: '{"a":"x-q","b":"t"}' }] };
    const bag = { Docs: [{ Name: 'n', Doc: { a: 'x-q', b: 't' } }] };
    expect(maskReadbackDocuments(bag, properties, { isSecretReference, sent })).toMatchObject({
      bag: { Docs: [{ Name: 'n', Doc: '***' }] },
      hidden: [['Docs', 0, 'Doc']],
    });
    expect(maskReadbackDocuments(bag, properties, { isSecretReference })).toMatchObject({
      bag: { Docs: '***' },
      hidden: [],
    });
  });
});
