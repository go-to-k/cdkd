import { describe, expect, it } from 'vite-plus/test';
import { findMaskedCrossStackReads } from '../../../src/deployment/create-only-credential-reads.js';
import { nestedInputsUnchanged, nestedOutputGiver } from '../../../src/deployment/nested-output-reads.js';
import type { ResourceChange, ResourceState } from '../../../src/types/state.js';

const MASK = '***';
const NESTED = 'AWS::CloudFormation::Stack';
const record = (resourceType: string, attributes: Record<string, unknown> = {}): ResourceState =>
  ({ physicalId: 'id', resourceType, properties: {}, attributes }) as never;
const rebuildable: ResourceState = {
  ...record(NESTED, { 'Outputs.Out': MASK }),
  maskedSources: [{ path: ['attributes', 'Outputs.Out'], source: { ref: '{{resolve:secretsmanager:s}}', version: 'v' } }],
};
const getAtt = (id: string, name: string): unknown => ({ 'Fn::GetAtt': [id, name] });

describe('a reader of a nested stack output the record holds masked', () => {
  const refusedFor = async (value: unknown, given: readonly string[]): Promise<string[]> => {
    const rows = ['A', 'B'];
    const template = {
      Resources: {
        ...Object.fromEntries(rows.map((id) => [id, { Type: NESTED, Properties: {} }])),
        R: { Type: 'AWS::SNS::Topic', Properties: { DisplayName: value } },
      },
    } as never;
    const resources = Object.fromEntries(rows.map((id) => [id, record(NESTED, { 'Outputs.Out': MASK })]));
    const changes = new Map<string, ResourceChange>([
      ...rows.map((id) => [id, { logicalId: id, changeType: 'NO_CHANGE', resourceType: NESTED }] as never),
      ['R', { logicalId: 'R', changeType: 'CREATE', resourceType: 'AWS::SNS::Topic' }] as never,
    ]);
    const refused = await findMaskedCrossStackReads({
      changes,
      template,
      gives: nestedOutputGiver(
        { ...resources, ...Object.fromEntries(given.map((id) => [id, rebuildable])) },
        () => undefined
      ),
      resolve: async (node, reads) => {
        for (const row of rows) {
          if (JSON.stringify(node).includes(row + '.') || JSON.stringify(node).includes(`"${row}"`)) {
            reads.push({ kind: 'attribute', logicalId: row, display: `${row}.Outputs.Out` } as never);
          }
        }
        return node;
      },
    });
    return refused.map((read) => read.display);
  };
  const both = { 'Fn::Sub': '${A.Outputs.Out}/${B.Outputs.Out}' };

  it('refuses a new reader for exactly the outputs whose value nothing gives', async () => {
    expect(await refusedFor(getAtt('A', 'Outputs.Out'), [])).toEqual(['A.Outputs.Out']);
    expect(await refusedFor(getAtt('A', 'Outputs.Out'), ['A'])).toEqual([]);
    expect(await refusedFor(both, ['A'])).toEqual(['B.Outputs.Out']);
    expect(await refusedFor(both, ['A', 'B'])).toEqual([]);
  });
});

describe('nestedInputsUnchanged', () => {
  const child = (extra: object = {}): ResourceState => ({ ...record(NESTED), ...extra });
  const change = (...paths: string[]): ResourceChange =>
    ({ logicalId: 'A', changeType: 'UPDATE', resourceType: NESTED, propertyChanges: paths.map((path) => ({ path })) }) as never;

  it.each<[string, ResourceChange, ResourceState, boolean]>([
    ['a run for its outputs', change(), child(), true],
    ['its Tags', change('Tags'), child(), true],
    ['a parameter', change('Tags', 'Parameters'), child(), false],
    ['its template', change('TemplateURL'), child(), false],
    ['a parameter that may have moved behind its mask', change('Tags'), child({ noEchoLeaves: [['Parameters', 'P']] }), false],
    ['a nested stack Cloud Control deploys', change('Tags'), child({ provisionedBy: 'cc-api' }), false],
    ['another type', { ...change(), resourceType: 'AWS::SNS::Topic' }, child(), false],
  ])('%s', (_name, of, on, expected) => {
    expect(nestedInputsUnchanged(of, on)).toBe(expected);
  });
});
