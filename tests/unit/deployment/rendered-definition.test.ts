import { describe, expect, it } from 'vite-plus/test';
import {
  maskRenderedDefinition,
  provenDefinitionHashOf,
  renderedDefinitionSecretPaths,
  type DefinitionEvidence,
} from '../../../src/deployment/secret-redaction/rendered-definition.js';

const REF = '{{resolve:secretsmanager:pin}}';
const isSecretReference = (token: string): boolean => token.includes(':secretsmanager:');
const mask = (
  definition: unknown,
  properties: Record<string, unknown>,
  evidence: Partial<DefinitionEvidence> = {}
): unknown =>
  JSON.parse(
    JSON.stringify(
      maskRenderedDefinition({ Definition: definition }, properties, {
        isSecretReference,
        ...evidence,
      }).bag['Definition']
    )
  );

describe('maskRenderedDefinition', () => {
  it('spells a leaf as the record does where the rest of it matches', () => {
    expect(mask({ a: 'x-q7Z-y', b: 'q7Z' }, { DefinitionString: `{"a":"x-${REF}-y","b":"q7Z"}` })).toEqual({
      a: `x-${REF}-y`,
      b: 'q7Z',
    });
  });

  it('masks a leaf whose rest does not match, or whose value was never handled', () => {
    const properties = { DefinitionString: `{"a":"x-${REF}-y"}` };
    expect(mask({ a: 'z-q7Z-y' }, properties)).toEqual({ a: '***' });
    expect(mask({ a: 'x-q7Z-y' }, properties, { secretTexts: ['other'] })).toEqual({ a: '***' });
    expect(mask({ a: 'x-q"Z-y' }, properties)).toEqual({ a: '***' });
  });

  it('masks a value outside quotes, whatever it decodes to', () => {
    const properties = { DefinitionString: `{"n":${REF},"m":1}` };
    expect(mask({ n: 5, m: 1 }, properties)).toEqual({ n: '***', m: 1 });
    expect(mask({ n: { k: 'v' }, m: 1 }, properties)).toEqual({ n: '***', m: 1 });
    expect(mask({ n: 'q7Z', m: 1 }, properties)).toEqual({ n: '***', m: 1 });
  });

  it('masks the object whose key holds the secret', () => {
    expect(mask({ o: { q7Z: 1 }, p: 2 }, { DefinitionString: `{"o":{"${REF}":1},"p":2}` })).toEqual({
      o: '***',
      p: 2,
    });
  });

  it('masks a list it cannot pair, and the whole body when a member is gone', () => {
    const properties = { DefinitionString: `{"l":[{"n":"a","t":"${REF}"},{"n":"b","t":"c"}]}` };
    expect(mask({ l: [{ n: 'a', t: 'q7Z' }, { n: 'b', t: 'c' }] }, properties)).toEqual({
      l: [{ n: 'a', t: REF }, { n: 'b', t: 'c' }],
    });
    expect(
      mask({ l: [{ n: 'b', t: 'c' }, { n: 'a', t: 'q7Z' }] }, properties, { secretTexts: ['q7Z'] })
    ).toEqual({ l: '***' });
    expect(mask({ l: [{ n: 'a', t: 'q7Z' }] }, properties)).toEqual({ l: '***' });
    expect(mask({ renamed: 'q7Z' }, properties)).toBe('***');
  });

  it('leaves a placeholder the service did not fill', () => {
    const body = { a: 'x-${T}-y' };
    const properties = { Definition: body, DefinitionSubstitutions: { T: '***' } };
    expect(mask(body, properties)).toEqual(body);
    expect(mask({ a: 'x-q7Z-y' }, properties)).toEqual({ a: '***' });
  });

  it('leaves a reference to a public value, and a body without a secret', () => {
    const held = { a: 'public' };
    expect(mask(held, { DefinitionString: '{"a":"{{resolve:ssm:p}}"}' })).toEqual(held);
    expect(mask(held, { DefinitionString: '{"a":"public"}' })).toEqual(held);
    expect(mask({ DefinitionX: 1 }, { Definition: `{"a":"${REF}"}` })).toEqual({ DefinitionX: 1 });
  });

  it('searches a body kept elsewhere for each value that filled it', () => {
    const recorded = {
      DefinitionS3Location: { Bucket: 'b', Key: 'k' },
      DefinitionSubstitutions: { T: '***', U: 'public' },
    };
    const sent = { ...recorded, DefinitionSubstitutions: { T: 'q7Z', U: 'public' } };
    const held = { a: 'x-q7Z-y', b: 'public', c: ['q7Z'] };
    expect(mask(held, recorded, { sent })).toEqual({ a: '***', b: 'public', c: ['***'] });
    expect(mask({ q7Z: 1 }, recorded, { sent })).toBe('***');
    expect(mask(held, recorded)).toBe('***');
    expect(mask({ a: '***', b: 'c' }, recorded)).toBe('***');
    expect(mask(held, { ...recorded, DefinitionSubstitutions: { U: 'public' } })).toEqual(held);
  });

  it('masks a number or a boolean that a body kept elsewhere decodes', () => {
    const recorded = { DefinitionSubstitutions: { N: '***', F: '***', Q: '***' } };
    const sent = { DefinitionSubstitutions: { N: '7.0', F: 'true', Q: 'a\\u0062' } };
    expect(mask({ n: 7, f: true, q: 'xab', m: 8, g: false }, recorded, { sent })).toEqual({
      n: '***',
      f: '***',
      q: '***',
      // A number that is no plain digits may stand in any other.
      m: '***',
      g: false,
    });
    const digits = { sent: { DefinitionSubstitutions: { N: '907531' } } };
    const one = { DefinitionSubstitutions: { N: '***' } };
    expect(mask({ n: 55907531, d: 0.907531, m: 8 }, one, digits)).toEqual({
      n: '***',
      d: '***',
      m: 8,
    });
    for (const N of ['[9,0]', '9,0', '{"k":1}']) {
      expect(mask({ n: [9, 0] }, one, { sent: { DefinitionSubstitutions: { N } } })).toBe('***');
    }
    const ends = { DefinitionSubstitutions: { N: 'q","leak":"tail', F: 'true', Q: 'a' } };
    expect(mask({ n: 'q', leak: 'tail' }, recorded, { sent: ends })).toBe('***');
  });

  describe('of a value that may end its text', () => {
    const properties = { DefinitionString: `{"p":"as-is","o":{"a":"${REF}"},"l":["b"]}` };
    const sentWith = (value: string): Record<string, unknown> => ({
      DefinitionString: properties.DefinitionString.replace(REF, value),
    });
    const maskSent = (value: string, secretTexts = [value]): unknown =>
      mask(JSON.parse(sentWith(value)['DefinitionString'] as string), properties, {
        sent: sentWith(value),
        secretTexts,
      });

    it('masks the whole when the rest of it stands elsewhere', () => {
      expect(maskSent('q","leak":"tail')).toBe('***');
      expect(maskSent('q"},"p":"tail","o":{"a":"r')).toBe('***');
    });

    it('keeps the rest when the value stays in its text', () => {
      const kept = { p: 'as-is', o: { a: REF }, l: ['b'] };
      expect(maskSent('q\\"r', ['q\\"r', 'q"r'])).toEqual({ ...kept, o: { a: '***' } });
      expect(maskSent('q7Z', ['q7Z', 'another"'])).toEqual(kept);
    });

    it('masks the object around it when nothing was sent and it holds another member', () => {
      expect(mask({ p: 'as-is', o: { a: 'q', leak: 'tail' }, l: ['b'] }, properties)).toEqual({
        p: 'as-is',
        o: '***',
        l: ['b'],
      });
      expect(
        mask({ p: 'as-is', o: { a: 'q7Z', none: [{}] }, l: ['b'] }, properties)
      ).toEqual({ p: 'as-is', o: { a: REF, none: [{}] }, l: ['b'] });
    });
  });

  it('keeps the rest when the member is gone and nothing took its place', () => {
    const properties = { DefinitionString: `{"o":{"a":"x-${REF}"},"p":{"b":"c"},"l":["d"]}` };
    const without = { o: {}, p: { b: 'c' }, l: ['d'] };
    expect(mask(without, properties)).toEqual(without);
    expect(mask({ ...without, l: [] }, properties)).toEqual({ ...without, l: [] });
    expect(mask({ ...without, p: { b: 'c', e: 'x-q7Z' } }, properties)).toBe('***');
    expect(mask({ ...without, p: { b: { e: 'x-q7Z' } } }, properties)).toBe('***');
    expect(mask({ ...without, l: ['d', 'x-q7Z'] }, properties)).toBe('***');
    expect(mask({ ...without, l: { d: 'x-q7Z' } }, properties)).toBe('***');
  });

  it('keeps the mask of a leaf that two references fill, or that an earlier pass spelled', () => {
    const properties = { DefinitionString: `{"a":"${REF}-${REF}","b":"${REF}"}` };
    expect(mask({ a: 'q7Z-q7Z', b: 'q7Z' }, properties)).toEqual({ a: '***', b: REF });
    expect(mask({ a: 'x1-2-' }, { DefinitionString: `{"a":"x${REF}-${REF}-"}` })).toEqual({
      a: '***',
    });
    const spelled = 'x{{resolve:secretsmanager:other}}';
    expect(mask({ a: 'q7Z-q7Z', b: spelled }, properties)).toEqual({ a: '***', b: '***' });
  });

  it('places a secret after an escaped quote', () => {
    const body = `{"a":"say \\"x ${REF}","b":${REF}}`;
    expect(mask({ a: 'say "x q7Z', b: 7 }, { DefinitionString: body })).toEqual({
      a: `say "x ${REF}`,
      b: '***',
    });
    expect(renderedDefinitionSecretPaths({ DefinitionString: body }, new Set(['DefinitionString']))).toEqual([
      'Definition.a',
      'Definition.b',
    ]);
  });

  it('places a secret beside the empty lists a flow adds', () => {
    const node = { Name: 'In', Type: 'Input' };
    const prompt = { Name: 'Pr', Text: 'x ${T}' };
    expect(
      mask(
        { Nodes: [{ ...node, Inputs: [] }, { Name: 'Pr', Text: 'x q7Z' }] },
        {
          DefinitionString: JSON.stringify({ Nodes: [node, prompt] }),
          DefinitionSubstitutions: { T: '***' },
        }
      )
    ).toEqual({ Nodes: [{ ...node, Inputs: [] }, { Name: 'Pr', Text: '***' }] });
  });

  describe('of a body recorded as the mask', () => {
    const recorded = { DefinitionString: '***' };
    const sent = { DefinitionString: '{"Step1":"1","pin":"1"}' };

    it('takes the places from the template, so a short value elsewhere stays', () => {
      const join = { 'Fn::Join': ['', ['{"Step1":"1","pin":"', { Ref: 'P' }, '"}']] };
      expect(
        mask({ Step1: '1', pin: '1' }, recorded, {
          sent,
          source: { DefinitionString: join },
          secretTexts: ['1'],
        })
      ).toEqual({ Step1: '1', pin: '***' });
      expect(
        mask({ Step1: '1', pin: '1' }, recorded, {
          sent,
          source: { DefinitionString: { 'Fn::Sub': '{"Step1":"1","pin":"${P}"}' } },
          secretTexts: ['1'],
        })
      ).toEqual({ Step1: '1', pin: '***' });
    });

    it('reads the escaped placeholder of a Sub, and the longest of two values', () => {
      expect(
        mask({ a: '${x}1', b: '1' }, recorded, {
          sent: { DefinitionString: '{"a":"${x}1","b":"1"}' },
          source: { DefinitionString: { 'Fn::Sub': '{"a":"${!x}${P}","b":"1"}' } },
          secretTexts: ['1'],
        })
      ).toEqual({ a: '***', b: '1' });
      expect(
        mask({ n: 1234, m: 5 }, recorded, {
          sent: { DefinitionString: '{"n":1234,"m":5}' },
          secretTexts: ['12', '1234'],
        })
      ).toEqual({ n: '***', m: 5 });
    });

    it('needs no place for an empty value, unless another part may hold a derived one', () => {
      const held = { a: '', b: 'eHl6' };
      const sentBody = { DefinitionString: JSON.stringify(held) };
      const of = (other: unknown): unknown =>
        mask(held, recorded, {
          sent: sentBody,
          source: {
            DefinitionString: {
              'Fn::Join': ['', ['{"a":"', { Ref: 'P' }, '","b":"', other, '"}']],
            },
          },
          secretTexts: [],
        });
      expect(of({ Ref: 'Public' })).toEqual(held);
      expect(of({ 'Fn::Base64': { Ref: 'P' } })).toBe('***');
      const adjacent = (parts: unknown[]): unknown =>
        mask(held, recorded, {
          sent: sentBody,
          source: { DefinitionString: { 'Fn::Join': ['', ['{"a":"', { Ref: 'P' }, '","b":"', ...parts, '"}']] } },
          secretTexts: [],
        });
      expect(adjacent([{ Ref: 'Public' }, { Ref: 'P' }])).toEqual(held);
      expect(adjacent([{ Ref: 'P' }, { 'Fn::Base64': { Ref: 'P' } }])).toBe('***');
      expect(adjacent([{ 'Fn::Base64': { Ref: 'P' } }, { Ref: 'P' }])).toBe('***');
    });

    it('searches for the value where the template allows more than one place', () => {
      const parts = ['{"a":"', { Ref: 'P' }, 'a', { Ref: 'Q' }, '"}'];
      expect(
        mask({ a: 'secaretab' }, recorded, {
          sent: { DefinitionString: '{"a":"secaretab"}' },
          source: { DefinitionString: { 'Fn::Join': ['', parts] } },
          secretTexts: ['secaret'],
        })
      ).toEqual({ a: '***' });
      // The first match of each literal would leave the start of the value in the clear.
      const value = 'x","b":"k';
      expect(
        mask({ a: 'x', b: 'kk' }, recorded, {
          sent: { DefinitionString: `{"a":"${value}","b":"kk"}` },
          source: {
            DefinitionString: {
              'Fn::Join': ['', ['{"a":"', { Ref: 'P' }, '","b":"', { Ref: 'Q' }, '"}']],
            },
          },
          secretTexts: [value, 'kk'],
        })
      ).toEqual({ a: '***', b: '***' });
    });

    it('masks everything when nothing tells the place, unless an earlier pass proved it', () => {
      const held = { a: '***', b: 'c' };
      const proof = provenDefinitionHashOf({ Definition: held });
      expect(mask({ a: 'q7Z' }, recorded)).toBe('***');
      expect(mask(held, recorded)).toBe('***');
      expect(mask(held, recorded, { proof })).toEqual(held);
      expect(mask({ ...held, b: 'q7Z' }, recorded, { proof })).toBe('***');
    });
  });
});

describe('renderedDefinitionSecretPaths', () => {
  it('names the leaf, or the list around it', () => {
    const properties = { DefinitionString: `{"a":{"b":"x${REF}"},"l":[{"t":"${REF}"}],"p":"q"}` };
    expect(renderedDefinitionSecretPaths(properties, new Set(['DefinitionString'])).sort()).toEqual([
      'Definition.a.b',
      'Definition.l',
    ]);
    expect(renderedDefinitionSecretPaths(properties, new Set(['Other']))).toEqual([]);
  });

  it('names the whole body when it is no JSON', () => {
    expect(
      renderedDefinitionSecretPaths({ DefinitionString: `{ ${REF}` }, new Set(['DefinitionString']))
    ).toEqual(['Definition']);
  });
});
