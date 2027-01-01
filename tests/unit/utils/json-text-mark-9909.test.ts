/** Every reader of the text cdkd escapes agrees with the resolver (go-to-k/cdkd#9909). */
import { describe, expect, it } from 'vite-plus/test';
import fc from 'fast-check';
import { textForm } from '../../../src/deployment/encoded-reference-text.js';
import { foldedForm } from '../../../src/deployment/nested-output-form.js';
import { judgeAcceptRefused } from '../../../src/cli/commands/state-refresh-observed.js';
import { baselineHoldingExpected } from '../../../src/deployment/expected-baseline.js';
import { maskedReferenceFingerprintsFor } from '../../../src/deployment/masked-property-fingerprints/public-references.js';
import { rereadParameterExpression } from '../../../src/deployment/secret-redaction/nested-stack.js';
import { staticTemplateText } from '../../../src/deployment/secret-redaction/redact-path/literal-rendering.js';
import type { ResourceState } from '../../../src/types/state.js';
import {
  escapeJsonText,
  filledUnescaped,
  holdsJsonTextNode,
  jsonTextDepth,
  jsonTextNode,
} from '../../../src/utils/json-text-mark.js';

const REF = '{{resolve:secretsmanager:pw}}';
/** An input form's `Fn::Sub` lists what its text reads outside its own variables too. */
const subForm = (node: Record<string, unknown>): unknown => ({
  'Fn::Sub': [...(node['Fn::Sub'] as unknown[]), {}],
});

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

  describe.each([1, 2])('%i deep', (depth) => {
    const value = 'a"b\\c\nd';
    const expected = escapeJsonText(value, depth);
    const node = jsonTextNode(value, depth);
    const record = (extra: Partial<ResourceState>): ResourceState => ({
      physicalId: 'p',
      resourceType: 'AWS::SSM::Parameter',
      properties: {},
      attributes: {},
      dependencies: [],
      ...extra,
    });

    it('is what a rendered template literal holds', () => {
      expect(staticTemplateText(node)).toBe(expected);
    });

    it('is what a nested stack reads its parameter as', () => {
      const source = { 'Fn::Select': [0, [jsonTextNode({ Ref: 'P' }, depth)]] };
      const bind = (name: string) => (name === 'P' ? { value } : undefined);
      expect(rereadParameterExpression(source, bind, new Map())?.resolved).toBe(expected);
    });

    it('proves the deployed template to state refresh-observed', () => {
      const judge = (recorded: string): boolean =>
        judgeAcceptRefused(
          record({
            properties: { Value: recorded },
            observedBaselineRefused: true,
            observedBaselineRefusalReason: 'unverifiable-parameter',
          }),
          'R',
          { Resources: { R: { Type: 'AWS::SSM::Parameter', Properties: { Value: node } } } },
          { stackName: 'S', region: 'us-east-1', resources: {} }
        ).ok;
      expect(judge(expected)).toBe(true);
      expect(judge(value)).toBe(false);
    });

    it('spells the public reference a fingerprint covers', async () => {
      const asked: string[] = [];
      const form = { 'Fn::Join': ['', ['{{resolve:ssm:/', subForm(node), '}}']] };
      await maskedReferenceFingerprintsFor(
        ['K'],
        { K: '{{resolve:ssm:/${P}}}' },
        (token) => {
          asked.push(token);
          return undefined;
        },
        Object.assign(async () => undefined, { form: async () => form })
      );
      expect(asked).toEqual([`{{resolve:ssm:/${expected}}}`]);
    });

    it('stands for the value AWS answers in a drift baseline', async () => {
      const seededOver = async (live: string): Promise<unknown> => {
        const { baseline } = await baselineHoldingExpected({
          logicalId: 'R',
          record: record({ properties: { Name: 'n', Value: node } }),
          read: { Name: 'n', Value: live },
          provider: { readCurrentState: async () => undefined } as never,
        });
        return baseline['Value'];
      };
      expect(await seededOver(expected)).toBe(expected);
      expect(await seededOver(value)).toEqual(node);
    });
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
    [`CFG={"a":"${REF}"}`, 'CFG={"a":"p"w"}', true],
    [`x {} [1] "{" ['{"a":["${REF}"]}'] y`, `x {} [1] "{" ['{"a":["p\\w"]}'] y`, true],
    [`CFG={"a":"${REF}"}`, 'CFG={"a":"pw"}', false],
    [`x {"b":"}","a":"${REF}"} y`, 'x {"b":"}","a":"p"w"} y', true],
    [`x {"b":"\\"}","a":"${REF}"} y`, 'x {"b":"\\"}","a":"p"w"} y', true],
    [`echo "${REF}" > f; x={"a":"b"}`, 'echo "p"w" > f; x={"a":"b"}', false],
    [`if [ -z "${REF}" ]; then { x; }; fi`, 'if [ -z "p"w" ]; then { x; }; fi', false],
  ])('%s filled as %j is ambiguous: %s', (document, filled, expected) => {
    expect(filledUnescaped(document, filled)).toBe(expected);
  });
});
