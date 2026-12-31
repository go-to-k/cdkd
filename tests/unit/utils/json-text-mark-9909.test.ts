/** Every reader of the text cdkd escapes agrees with the resolver (go-to-k/cdkd#9909). */
import { describe, expect, it } from 'vite-plus/test';
import fc from 'fast-check';
import { textForm } from '../../../src/deployment/encoded-reference-text.js';
import { foldedForm } from '../../../src/deployment/nested-output-form.js';
import {
  escapeJsonText,
  filledUnescaped,
  holdsJsonTextNode,
  jsonTextDepth,
  jsonTextNode,
} from '../../../src/utils/json-text-mark.js';

const REF = '{{resolve:secretsmanager:pw}}';

describe('the escaped value of a JSON string', () => {
  it('reads the same in every evaluator', async () => {
    await fc.assert(
      fc.asyncProperty(fc.string(), fc.integer({ min: 1, max: 3 }), async (value, depth) => {
        const from = {
          template: { Resources: {} },
          conditions: {},
          parameter: () => value,
          resolve: async (v: unknown) => v,
        };
        const expected = escapeJsonText(value, depth);
        let parsed = expected;
        for (let i = 0; i < depth; i++) parsed = JSON.parse(`"${parsed}"`) as string;
        expect(parsed).toBe(value);
        expect((await textForm(jsonTextNode(value, depth), from)).value).toBe(expected);
        expect(foldedForm(jsonTextNode(value, depth))).toBe(expected);
      })
    );
  });

  it('is told apart from the raw one where the value is not known', () => {
    const raw = { 'Fn::Sub': ['${V}', { V: { Ref: 'P' } }] };
    expect(foldedForm(jsonTextNode({ Ref: 'P' }, 1))).not.toEqual(foldedForm(raw));
    expect(foldedForm(jsonTextNode({ Ref: 'P' }, 1))).not.toEqual(
      foldedForm(jsonTextNode({ Ref: 'P' }, 2))
    );
  });

  it('takes no name a template can hold', () => {
    for (const name of ['CdkdJsonText1', 'cdkd-json-text', 'cdkd-json-text:0', 'cdkd-json-text:10']) {
      expect(jsonTextDepth(name)).toBe(0);
    }
    expect(holdsJsonTextNode({ A: [{ 'Fn::Join': ['', [jsonTextNode('x', 9)]] }] })).toBe(true);
    expect(holdsJsonTextNode({ A: { 'Fn::Sub': ['${V}', { V: 'x' }] } })).toBe(false);
  });

  it.each([
    [`{"a":"${REF}"}`, '{"a":"p"w"}', true],
    [`{"a":"${REF}"}`, '{"a":"p\\w"}', true],
    [`{"a":"${REF}"}`, '{"a":"p\nw"}', true],
    [`{"a":"${REF}"}`, '{"a":"pw"}', false],
    [REF, '{"a":"b"}', false],
    [`{"a":${REF}}`, '{"a":{"b":"c"}}', false],
    [`{"a":"b"}`, '{"a":"b"}', false],
  ])('%s filled as %j is ambiguous: %s', (document, filled, expected) => {
    expect(filledUnescaped(document, filled)).toBe(expected);
  });
});
