import { describe, expect, it } from 'vite-plus/test';
import {
  maskRenderedDefinition,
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
      })['Definition']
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
  });

  it('masks a value outside quotes, whatever it decodes to', () => {
    const properties = { DefinitionString: `{"n":${REF},"m":1}` };
    expect(mask({ n: 5, m: 1 }, properties)).toEqual({ n: '***', m: 1 });
    expect(mask({ n: { k: 'v' }, m: 1 }, properties)).toEqual({ n: '***', m: 1 });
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
    expect(mask({ a: '***', b: 'c' }, recorded)).toEqual({ a: '***', b: 'c' });
    expect(mask(held, { ...recorded, DefinitionSubstitutions: { U: 'public' } })).toEqual(held);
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

    it('searches for the value where the template allows more than one place', () => {
      const parts = ['{"a":"', { Ref: 'P' }, 'a', { Ref: 'Q' }, '"}'];
      expect(
        mask({ a: 'secaretab' }, recorded, {
          sent: { DefinitionString: '{"a":"secaretab"}' },
          source: { DefinitionString: { 'Fn::Join': ['', parts] } },
          secretTexts: ['secaret'],
        })
      ).toEqual({ a: '***' });
    });

    it('masks everything when nothing tells the place, unless an earlier pass knew it', () => {
      expect(mask({ a: 'q7Z' }, recorded)).toBe('***');
      expect(mask({ a: '***', b: 'c' }, recorded)).toEqual({ a: '***', b: 'c' });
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
