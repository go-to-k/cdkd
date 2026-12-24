import { describe, expect, it } from 'vite-plus/test';
import { findMaskedCrossStackReads } from '../../../src/deployment/create-only-credential-reads.js';
import { nestedOutputSupply } from '../../../src/deployment/nested-output-supply.js';
import { markNestedOutputReadRuns, nestedInputsUnchanged } from '../../../src/deployment/nested-output-reads.js';
import type { ChildTemplateLoader } from '../../../src/deployment/masked-property-fingerprints.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState, StackState } from '../../../src/types/state.js';

const MASK = '***';
const record = (resourceType: string, attributes: Record<string, unknown> = {}): ResourceState =>
  ({ physicalId: 'id', resourceType, properties: {}, attributes }) as never;
const getAtt = (id: string, name: string): unknown => ({ 'Fn::GetAtt': [id, name] });
const split = (value: unknown): unknown => ({ 'Fn::Select': [0, { 'Fn::Split': ['-', value] }] });

const CHILD_TEMPLATE: Record<string, unknown> = {
  P: { Type: 'AWS::SSM::Parameter', Properties: { Value: split('{{resolve:secretsmanager:s}}') } },
  FromKey: { Type: 'AWS::SSM::Parameter', Properties: { Value: getAtt('Key', 'SecretAccessKey') } },
  Key: { Type: 'AWS::IAM::AccessKey', Properties: { UserName: 'u' } },
  Made: { Type: 'Custom::Token', Properties: { Token: 'its own input' } },
  Topic: { Type: 'AWS::SNS::Topic', Properties: {} },
};
const CHILD_RECORDS: Record<string, ResourceState> = {
  P: record('AWS::SSM::Parameter', { Value: MASK, Other: MASK }),
  FromKey: record('AWS::SSM::Parameter', { Value: MASK }),
  Key: record('AWS::IAM::AccessKey', { SecretAccessKey: MASK }),
  Made: record('Custom::Token', { Token: MASK, Public: 'open' }),
  Topic: record('AWS::SNS::Topic', { TopicName: 't' }),
};
const NESTED = 'AWS::CloudFormation::Stack';

const supplyFor = (
  output: unknown,
  opts: {
    passed?: unknown;
    parent?: Record<string, ResourceState>;
    parentTemplate?: Record<string, unknown>;
    changes?: Map<string, ResourceChange>;
    childState?: unknown;
    loader?: ChildTemplateLoader | null;
  } = {}
) => {
  const reads: string[] = [];
  const supply = nestedOutputSupply({
    stackName: 'stack',
    region: 'us-east-1',
    template: {
      Resources: {
        Child: { Type: NESTED, Properties: { Parameters: { In: opts.passed ?? 'x' } } },
        ...opts.parentTemplate,
      },
    } as never,
    resources: { Child: record(NESTED, { 'Outputs.Out': MASK }), ...opts.parent },
    changes: opts.changes,
    loader:
      opts.loader === null
        ? undefined
        : (opts.loader ??
          ((id) =>
            id === 'Child'
              ? {
                  template: {
                    Resources: CHILD_TEMPLATE,
                    Outputs: { Out: { Value: output } },
                  } as unknown as CloudFormationTemplate,
                  identity: 'child',
                  childTemplate: () => undefined,
                }
              : undefined)),
    readRecord: async (name) => {
      reads.push(name);
      return (opts.childState === undefined
        ? { resources: CHILD_RECORDS }
        : opts.childState) as StackState | null;
    },
  });
  return { supply, reads };
};

describe('whether a run of the nested stack gives an output its record masks', () => {
  const TABLE: Array<[string, unknown, boolean]> = [
    ['a piece of a reference', split('{{resolve:secretsmanager:s}}'), true],
    ['a parameter', { Ref: 'In' }, true],
    ['an attribute that repeats a property built from a reference', getAtt('P', 'Value'), true],
    ['the same through Fn::Sub', { 'Fn::Sub': 'x/${P.Value}' }, true],
    ['a masked attribute no property names', getAtt('P', 'Other'), false],
    ["an access key's secret", getAtt('Key', 'SecretAccessKey'), false],
    ['an attribute that repeats one', getAtt('FromKey', 'Value'), false],
    ["a custom resource's NoEcho data, also where a property has its name", getAtt('Made', 'Token'), false],
    ["a custom resource's public data", getAtt('Made', 'Public'), true],
    ['a public attribute', getAtt('Topic', 'TopicName'), true],
    ['one masked read beside a public one', { 'Fn::Sub': '${Topic.TopicName}/${Made.Token}' }, false],
    ['an attribute name computed at deploy', { 'Fn::GetAtt': ['P', { Ref: 'In' }] }, false],
    ["another stack's export", { 'Fn::ImportValue': 'e' }, false],
  ];
  it.each(TABLE)('%s', async (_name, output, expected) => {
    const { supply, reads } = supplyFor(output);
    expect(await supply('Child', 'Outputs.Out')).toBe(expected);
    expect(await supply('Child', 'Outputs.Out')).toBe(expected);
    expect(reads).toEqual(['stack~Child']);
  });

  it('a parameter built from a value no run gives is not given either', async () => {
    const parent = { Key: record('AWS::IAM::AccessKey', { SecretAccessKey: MASK }) };
    const { supply } = supplyFor({ Ref: 'In' }, { passed: getAtt('Key', 'SecretAccessKey'), parent });
    expect(await supply('Child', 'Outputs.Out')).toBe(false);
  });

  it('a parameter read from a custom resource this deploy updates is', async () => {
    const parent = { Made: record('Custom::Token', { Token: MASK }) };
    const changes = new Map([
      ['Made', { logicalId: 'Made', changeType: 'UPDATE', resourceType: 'Custom::Token', propertyChanges: [{ path: 'N' }] } as never],
    ]);
    const passed = getAtt('Made', 'Token');
    expect(await supplyFor({ Ref: 'In' }, { passed, parent }).supply('Child', 'Outputs.Out')).toBe(false);
    expect(await supplyFor({ Ref: 'In' }, { passed, parent, changes }).supply('Child', 'Outputs.Out')).toBe(true);
  });

  it('what cannot be read answers no', async () => {
    const output = { Ref: 'In' };
    expect(await supplyFor(output, { loader: null }).supply('Child', 'Outputs.Out')).toBe(false);
    expect(await supplyFor(output, { childState: null }).supply('Child', 'Outputs.Out')).toBe(false);
    expect(await supplyFor(output).supply('Child', 'Outputs.Missing')).toBe(false);
    expect(await supplyFor(output).supply('Child', 'Arn')).toBe(false);
  });
});

describe('the plan of a deploy with a reader of a masked nested output', () => {
  const change = (logicalId: string, changeType: string, resourceType: string, paths: string[] = []): ResourceChange =>
    ({ logicalId, changeType, resourceType, propertyChanges: paths.map((path) => ({ path })) }) as never;
  const plan = async (readers: Record<string, [string, unknown]>, supplied: (row: string) => boolean) => {
    const rows = ['A', 'B'];
    const template = {
      Resources: {
        ...Object.fromEntries(rows.map((id) => [id, { Type: NESTED, Properties: {} }])),
        ...Object.fromEntries(
          Object.entries(readers).map(([id, [, Value]]) => [id, { Type: 'AWS::SSM::Parameter', Properties: { Value } }])
        ),
      },
    } as unknown as CloudFormationTemplate;
    const changes = new Map<string, ResourceChange>([
      ...rows.map((id) => [id, change(id, 'NO_CHANGE', NESTED)] as const),
      ...Object.entries(readers).map(
        ([id, [type]]) => [id, change(id, type, 'AWS::SSM::Parameter', type === 'UPDATE' ? ['Description'] : [])] as const
      ),
    ]);
    const asked: string[] = [];
    const supply = async (row: string): Promise<boolean> => {
      asked.push(row);
      return supplied(row);
    };
    const refused = await findMaskedCrossStackReads({
      changes,
      template,
      supply,
      resolve: async (node, reads) => {
        for (const row of rows) {
          if (JSON.stringify(node).includes(`"${row}"`) || JSON.stringify(node).includes(`\${${row}.`)) {
            reads.push({ kind: 'attribute', logicalId: row, display: `${row}.Outputs.Out` });
          }
        }
        return node;
      },
    });
    await markNestedOutputReadRuns({
      changes,
      template,
      resources: Object.fromEntries(rows.map((id) => [id, record(NESTED, { 'Outputs.Out': MASK })])),
      nestedChild: false,
      supply,
    });
    return { refused: refused.map((read) => read.display), runs: rows.filter((id) => changes.get(id)!.nestedOutputsRead), asked };
  };
  const both = { 'Fn::Sub': '${A.Outputs.Out}/${B.Outputs.Out}' };

  it.each(['CREATE', 'UPDATE'])('%s: runs only the nested stacks that can serve the whole reader', async (type) => {
    expect((await plan({ R: [type, getAtt('A', 'Outputs.Out')] }, () => true)).runs).toEqual(['A']);
    expect((await plan({ R: [type, getAtt('A', 'Outputs.Out')] }, () => false)).runs).toEqual([]);
    expect((await plan({ R: [type, both] }, () => true)).runs).toEqual(['A', 'B']);
    expect((await plan({ R: [type, both] }, (row) => row === 'A')).runs).toEqual([]);
    const second = { R: [type, both], S: [type, getAtt('A', 'Outputs.Out')] } as Record<string, [string, unknown]>;
    expect((await plan(second, (row) => row === 'A')).runs).toEqual(['A']);
  });

  it('refuses a new reader for exactly the outputs no run gives', async () => {
    expect((await plan({ R: ['CREATE', both] }, () => true)).refused).toEqual([]);
    expect((await plan({ R: ['CREATE', both] }, (row) => row === 'A')).refused).toEqual(['B.Outputs.Out']);
  });

  it('asks nothing for a plan without such a reader', async () => {
    const { asked, runs } = await plan({ R: ['NO_CHANGE', getAtt('A', 'Outputs.Out')], S: ['UPDATE', 'plain'] }, () => true);
    expect({ asked, runs }).toEqual({ asked: [], runs: [] });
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
