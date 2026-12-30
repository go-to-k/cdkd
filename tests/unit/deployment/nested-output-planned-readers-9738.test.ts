import { describe, expect, it } from 'vite-plus/test';
import { settleHeldNestedOutputs } from '../../../src/deployment/deploy-engine/update/held-nested-outputs.js';
import { runStacksForMaskedReads } from '../../../src/deployment/masked-read-runs.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { PropertyChange, ResourceChange, ResourceState } from '../../../src/types/state.js';

const STACK = 'AWS::CloudFormation::Stack';
const OUT = { 'Fn::GetAtt': ['C', 'Outputs.Out'] };
const child: CloudFormationTemplate = {
  Parameters: { P: { Type: 'String', NoEcho: true } },
  Resources: {},
  Outputs: { Out: { Value: { 'Fn::Sub': 'x-${P}' } } },
};
const TYPES: Record<string, string> = {
  C: STACK,
  K: 'AWS::Lambda::Function',
  V: 'AWS::EC2::VPC',
  N: 'AWS::EC2::VPCCidrBlock',
  Q: 'AWS::SQS::Queue',
};
const record = (id: string, attributes = {}): ResourceState =>
  ({ physicalId: id, resourceType: TYPES[id]!, properties: {}, attributes, dependencies: [] }) as never;

async function planned(
  rows: Array<Partial<PropertyChange>>,
  value: unknown,
  more: Record<string, ResourceChange['changeType']> = {},
  given: { settled?: boolean; sentAnyway?: string[]; change?: Partial<ResourceChange> } = {}
) {
  const template = {
    Resources: {
      C: { Type: STACK, Properties: { TemplateURL: 'u', Parameters: { P: 'literal-secret' } } },
      K: { Type: TYPES['K']!, Properties: { Environment: value } },
      V: { Type: TYPES['V']!, Properties: {} },
      ...(more['N'] && {
        N: { Type: TYPES['N']!, Properties: { VpcId: { Ref: 'V' }, AmazonProvidedIpv6CidrBlock: true } },
      }),
      Q: { Type: TYPES['Q']!, Properties: {} },
    },
  } as CloudFormationTemplate;
  const change = (logicalId: string, changeType: ResourceChange['changeType']): ResourceChange => ({
    logicalId,
    changeType,
    resourceType: TYPES[logicalId]!,
    ...(changeType === 'UPDATE' && {
      propertyChanges: [{ path: 'QueueName', oldValue: 1, newValue: 2, requiresReplacement: false }],
    }),
  });
  const changes = new Map<string, ResourceChange>(
    ['C', 'V', 'Q'].map((id) => [id, change(id, more[id] ?? 'NO_CHANGE')])
  );
  if (more['N']) changes.set('N', change('N', more['N']));
  const propertyChanges = rows.map((row) => ({
    path: 'Environment',
    oldValue: '***',
    newValue: '***',
    requiresReplacement: false,
    ...row,
  }));
  changes.set('K', { ...change('K', 'UPDATE'), propertyChanges, ...given.change });
  const runs = await runStacksForMaskedReads(
    changes,
    {
      stackName: 'R',
      template,
      resources: { C: record('C', { 'Outputs.Out': '***' }), K: record('K'), V: record('V'), Q: record('Q') },
      childTemplate: () => ({ template: child, childTemplate: undefined }) as never,
      stateOf: async () => ({ resources: {} }),
    },
    {
      conditions: {},
      nestedChild: false,
      marksPlanned: true,
      settled: async () => given.settled,
      sentAnyway: new Set(given.sentAnyway),
    }
  );
  return { runs, left: changes.get('K')!.onlyIfReadMoves === true };
}

describe('a planned reader of a masked output', () => {
  const beside = (other: unknown) => ({ Variables: { A: OUT, B: other } });
  const propagated = { inPlacePropagated: true };
  const recheck = { inPlacePropagated: true, noEchoPromoted: true } as const;
  const RUNS = { runs: ['C'], left: false };

  it.each([
    ['an edit of its own', [{}], OUT, {}],
    ['a value another stack moved', [{ ...propagated, readProvenancePromoted: true }], beside({ 'Fn::ImportValue': 'X' }), {}],
    ['a value of another stack compared again', [{ noEchoPromoted: true }], beside({ 'Fn::ImportValue': 'X' }), {}],
    ['a value another resource moves', [propagated], beside({ 'Fn::GetAtt': ['V', 'Ipv6CidrBlocks'] }), { N: 'CREATE' }],
    ['an updated resource', [propagated], beside({ 'Fn::GetAtt': ['Q', 'Arn'] }), { Q: 'UPDATE' }],
    ['a row with no known cause', [propagated], OUT, {}],
  ] as const)('runs the nested stack for %s', async (_what, rows, value, more) => {
    expect(await planned([...rows] as never, value, more)).toEqual(RUNS);
  });

  it('runs it for a NoEcho parameter that is not as last sent, and only then', async () => {
    const value = beside({ Ref: 'T' });
    expect(await planned([recheck], value, {}, { settled: false })).toEqual(RUNS);
    expect(await planned([recheck], value, {}, { settled: true })).toEqual({ runs: [], left: true });
  });

  it.each([
    ['named by a flag', { sentAnyway: ['K'] }],
    ['with a changed DeletionPolicy', { change: { attributeChanges: [{ attribute: 'DeletionPolicy' }] } }],
    ['with changed stack tags', { change: { nestedStackTagsChanged: true } }],
    ['that its provider replaces', { change: { providerReplacement: 'why' } }],
  ])('runs it for one %s', async (_what, given) => {
    expect(await planned([recheck], beside({ Ref: 'T' }), {}, { settled: true, ...given } as never)).toEqual(RUNS);
  });
});

describe('an output whose value AWS holds', () => {
  const held = async (value: unknown, live: unknown, path: Array<string | number>, plaintext: string, pending: object[] = []) =>
    settleHeldNestedOutputs(
      new Set(),
      { Resources: { C: { Type: STACK, Properties: {} } } } as never,
      { resourceType: TYPES['K'], resolvedProps: { A: value }, desiredProps: { A: OUT }, conditions: {} } as never,
      {
        otherFreshAt: () => [{ path, plaintext }],
        pendingParameterLeaves: new Map([['A', pending]]),
        readOnce: async () => ({ live: { A: live } }),
      } as never,
      undefined
    );

  it('is not sent, and one that differs is', async () => {
    expect([...(await held({ B: 'one' }, { B: 'one' }, ['B'], 'one'))]).toEqual(['A']);
    expect([...(await held({ B: 'two' }, { B: 'one' }, ['B'], 'two'))]).toEqual([]);
  });

  it('is sent in a list, which AWS can report in another order', async () => {
    const tags = [{ Key: 'Z', Value: 'one' }];
    expect([...(await held(tags, tags, [0, 'Value'], 'one'))]).toEqual([]);
    const both = { B: 'one', L: ['two'] };
    const own = [{ path: ['L', 0], plaintext: 'two' }];
    expect([...(await held(both, both, ['B'], 'one', own))]).toEqual([]);
  });
});

it.each([true, false])(
  'an output that a run does not give again is named for a resource the deploy recreates: %s',
  async (recreated) => {
    const outputs = {
      Good: { Value: { Ref: 'P' } },
      Bad: { Value: { 'Fn::GetAtt': ['Source', 'Secret'] } },
    };
    const template = {
      Resources: {
        C: { Type: STACK, Properties: { TemplateURL: 'u', Parameters: { P: 'literal-secret' } } },
        K: { Type: TYPES['K']!, Properties: { Environment: { 'Fn::GetAtt': ['C', 'Outputs.Good'] } } },
        Q: { Type: TYPES['Q']!, Properties: { QueueName: { 'Fn::GetAtt': ['C', 'Outputs.Bad'] } } },
      },
    } as CloudFormationTemplate;
    const changes = new Map<string, ResourceChange>(
      (['C', 'K', 'Q'] as const).map((id) => [
        id,
        { logicalId: id, resourceType: TYPES[id]!, changeType: id === 'K' ? 'CREATE' : 'NO_CHANGE' },
      ])
    );
    const Source = { ...record('Q', { Secret: '***' }), resourceType: 'Custom::Source' };
    await runStacksForMaskedReads(
      changes,
      {
        stackName: 'R',
        template,
        resources: { C: record('C', { 'Outputs.Good': '***', 'Outputs.Bad': '***' }), Q: record('Q') },
        childTemplate: () =>
          ({ template: { ...child, Outputs: outputs }, childTemplate: undefined }) as never,
        stateOf: async () => ({ resources: { Source } }),
      },
      { conditions: {}, nestedChild: false, recreated: new Set(recreated ? ['Q'] : []) }
    );
    expect(changes.get('C')!.changeType).toBe('UPDATE');
    expect([...(changes.get('C')!.nestedOutputsLacking ?? [])]).toEqual(recreated ? ['Outputs.Bad'] : []);
  }
);
