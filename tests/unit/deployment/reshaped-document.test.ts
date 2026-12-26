import { describe, expect, it } from 'vite-plus/test';
import { secretReferenceTest, withDefinitionsMasked } from '../../../src/deployment/secret-redaction/off-template-echo.js';
import { withDocumentsMasked } from '../../../src/deployment/secret-redaction/off-template-echo/readback-documents.js';
import { placedDocument } from '../../../src/deployment/secret-redaction/reshaped-document.js';
import { spellsScalar } from '../../../src/deployment/secret-redaction/scalar-text.js';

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

  it('records a reference for the number or boolean it spells, and no other value', () => {
    expect(place(REF, 8443, '8443')).toBe(REF);
    expect(place(REF, true, 'TRUE')).toBe(REF);
    expect(place(REF, 8443)).toBe(REF);
    expect(place(REF, 9000, '8443')).toBe('***');
    expect(place(`{"a":"${REF}"}`, 8443, '{"a":"8443"}')).toBe('***');
    expect(spellsScalar(' ', 0)).toBe(false);
    expect(spellsScalar('17.50', 17.5)).toBe(true);
  });

  it('hides a JSON document that names one member twice', () => {
    const json = `{"a":"x-${REF}","a":"t"}`;
    expect(place(json, { a: 'x-q7Z' }, '{"a":"x-q7Z","a":"t"}')).toBe('***');
  });

  it('judges a value where the template holds the mask', () => {
    const hidden: unknown[] = [];
    const masked = (held: unknown, sent?: unknown): unknown =>
      withDocumentsMasked(
        { D: held },
        { D: '***' },
        { isSecretReference, sent: sent === undefined ? undefined : { D: sent } },
        (path) => hidden.push(path)
      )['D'];
    expect(masked('{"a":"q7Z"}')).toBe('***');
    expect(masked('{"a":"***"}')).toBe('{"a":"***"}');
    expect(masked('q7Z')).toBe('q7Z');
    expect(hidden).toEqual([]);
    expect(masked('{"a":"other"}', '{"a":"q7Z"}')).toBe('{"a":"other"}');
    expect(masked(8443, '8443')).toBe('***');
    expect(hidden).toEqual([['D']]);
  });

  it('masks each number of a list in which nothing names the item', () => {
    const properties = { Ports: [{ Port: REF }, { Port: 1 }] };
    const held = { Ports: [{ Port: 1 }, { Port: 8443 }, { Port: 2 }] };
    expect(JSON.stringify(withDocumentsMasked(held, properties, { isSecretReference }))).not.toContain(
      '8443'
    );
  });

  it.each([
    ['its texts, in order', `a-${REF}-b-${REF}-c`, 'a-1-b-2-c', true],
    ['another start', `a-${REF}-b`, 'z-1-b', false],
    ['another end', `a-${REF}-b`, 'a-1-z', false],
    ['a middle text missing', `a-${REF}-b-${REF}-c`, 'a-1-c', false],
    ['two texts that share a letter', `ab${REF}ba`, 'aba', false],
    ['a text the template spells', `x-${REF}`, 'x-public', false],
  ])('masks an item of a list that has %s', (_name, text, held, isMasked) => {
    const properties = { L: [{ T: 'x-public' }, { T: text }] };
    // The added item keeps the list from being paired.
    const bag = { L: [{ T: held }, { T: 'As-Is' }, { T: 'made' }] };
    // Unsent, the whole property is hidden.
    expect(withDocumentsMasked(bag, properties, { isSecretReference })).toEqual(
      isMasked ? { L: '***' } : bag
    );
  });

  it('lists each place it masks in a stored snapshot, and hides no more than the value', () => {
    const maskedIn = (properties: Record<string, unknown>, bag: Record<string, unknown>) => {
      const places: (readonly (string | number)[])[] = [];
      const out = withDocumentsMasked(bag, properties, { isSecretReference, isStored: true }, (at) =>
        places.push(at)
      );
      return { out, places };
    };
    expect(
      maskedIn({ L: [{ T: `x-${REF}` }], M: 'm' }, { L: [{ T: 'x-q7Z', Added: 1 }], M: 'm' })
    ).toEqual({ out: { L: [{ T: '***', Added: 1 }], M: 'm' }, places: [['L', 0, 'T']] });
    expect(maskedIn({ O: { T: '***' } }, { O: { T: 'q7Z', Added: 1 } })).toEqual({
      out: { O: { T: '***', Added: 1 } },
      places: [['O', 'T']],
    });
  });

  it.each([
    ['trimmed', 'pin=q7Z ', 'pin=q7Z'],
    ['in lower case', 'pin=q7Z', 'pin=q7z'],
    ['with other white space', 'pin=  q7Z', 'pin= q7Z'],
  ])('masks a text of a list that AWS returns %s', (_name, sent, returned) => {
    const properties = { L: ['run', sent.replace('q7Z', REF)] };
    const bag = { L: ['run', returned] };
    const evidence = { isSecretReference, sent: { L: ['run', sent] }, readback: bag };
    // An earlier walk may have masked it already, without its place.
    for (const held of [bag, { L: ['run', '***'] }]) {
      const places: (readonly (string | number)[])[] = [];
      const out = withDocumentsMasked(held, properties, evidence, (at) => places.push(at));
      expect(out).toEqual({ L: ['run', '***'] });
      expect(places).toEqual([['L', 1]]);
    }
    const spelled = { L: ['run', sent.replace('q7Z', REF)] };
    expect(withDocumentsMasked(spelled, properties, evidence)).toBe(spelled);
    const other = { L: ['run', 'edited'] };
    expect(withDocumentsMasked(other, properties, { ...evidence, readback: other })).toBe(other);
  });

  it('masks the item a recorded mask names, even where another one declares its text', () => {
    const properties = {
      L: [
        { Name: 'A', T: '***' },
        { Name: 'B', T: 'as-is' },
      ],
    };
    const bag = {
      L: [
        { Name: 'A', T: 'as-is' },
        { Name: 'B', T: 'as-is' },
      ],
    };
    expect(withDocumentsMasked(bag, properties, { isSecretReference, sent: properties })).toEqual(
      properties
    );
  });

  it('masks a text of a list only while no item shows the reference or a mask', () => {
    const properties = { L: [{ T: 'as-is' }, { T: `x-${REF}` }] };
    const masked = (texts: string[], sent: Record<string, unknown> = properties): unknown[] =>
      (
        withDocumentsMasked({ L: texts.map((T) => ({ T })) }, properties, {
          isSecretReference,
          sent,
        })['L'] as { T: unknown }[]
      ).map(({ T }) => T);
    expect(masked(['as-is', 'x-q7Z'])).toEqual(['as-is', '***']);
    // Neither item can be paired once AWS respells the public one.
    expect(masked(['As-Is', 'x-q7Z', 'made'])).toEqual(['As-Is', '***', 'made']);
    expect(masked(['As-Is', '0a1b2c', 'made'])).toEqual(['As-Is', '0a1b2c', 'made']);
    for (const placed of [`x-${REF}`, 'x-***']) {
      expect(masked(['As-Is', placed, 'made'])).toEqual(['As-Is', placed, 'made']);
    }
    // This run resolved the value, so the walks by value judge the text.
    const resolved = { L: [{ T: 'as-is' }, { T: 'x-q7Z' }] };
    expect(masked(['as-is', 'edited'], resolved)).toEqual(['as-is', 'edited']);
    expect(masked(['As-Is', 'x-q7Z', 'made'], resolved)).toEqual(['As-Is', `x-${REF}`, 'made']);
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

  it('hides a document that may hold the secret at another place', () => {
    const json = `{"plain":"p","a":"x-${REF}"}`;
    // The value itself names a member the text already has.
    expect(place(json, { plain: 't', a: 'x-q' }, '{"plain":"p","a":"x-q","plain":"t"}')).toBe(
      '***'
    );
    expect(place(json, { plain: 'p', b: 'x-q7Z' }, '{"plain":"p","a":"x-q7Z"}')).toBe('***');
    expect(place(json, { plain: 'x-q7Z', a: 'other' })).toBe('***');
    // No document without the value.
    expect(place(`{"a":1${REF}`, { a: 1, b: 2 }, '{"a":1,"b":2}')).toBe('***');
  });

  it('leaves an unsent value that is only a reference to the baseline walk', () => {
    expect(place(REF, { a: 'q7Z' })).toEqual({ a: 'q7Z' });
    expect(place(REF, { a: 'q7Z' }, '{"a":"q7Z"}')).toBe('***');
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
    const hidden: unknown[] = [];
    const masked = (own?: Record<string, unknown>): unknown =>
      withDocumentsMasked(bag, properties, { isSecretReference, sent: own }, (path) =>
        hidden.push(path)
      );
    expect(masked(sent)).toEqual({ Docs: [{ Name: 'n', Doc: '***' }] });
    expect(hidden).toEqual([['Docs', 0, 'Doc']]);
    expect(masked()).toEqual({ Docs: '***' });
    expect(hidden).toHaveLength(1);
  });

  it('cleans each record a save of drift writes back', () => {
    const properties = { Doc: `{"a":"x-${REF}"}` };
    const saved = withDefinitionsMasked({
      R: { properties, observedProperties: { Doc: { a: 'x-q7Z' } } },
    });
    expect(saved['R']!.observedProperties).toEqual({ Doc: { a: `x-${REF}` } });
  });
});
