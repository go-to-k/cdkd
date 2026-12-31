/**
 * A stack expanded with stand-in values deploys as the one CloudFormation expands with the real
 * values, whatever function reads them (go-to-k/cdkd#9902).
 *
 * Replay a failure with the `{ seed, path, endOnFailure: true }` fast-check prints, pasted into
 * the `fc.assert` parameters below.
 */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import fc from 'fast-check';

vi.mock('@aws-sdk/client-cloudformation', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  waitUntilChangeSetCreateComplete: vi.fn(async () => ({})),
}));

import { expandMacros } from '../../../src/synthesis/macro-expander.js';
import { simulate } from './_language-extensions-sim.js';

type Bag = Record<string, unknown>;

let sent: Bag[] = [];
let sentParameters: unknown;
beforeEach(() => {
  sent = [];
});

/** Expands through a fake CloudFormation that runs the transform with what cdkd sent it. */
async function expand(
  template: Bag,
  options: { nested?: string[]; known?: Record<string, string> } = {}
): Promise<Bag> {
  let processed: unknown;
  const client = {
    send: vi.fn(async (command: { constructor: { name: string }; input: Bag }) => {
      const { input } = command;
      if (command.constructor.name === 'CreateChangeSetCommand') {
        const body = JSON.parse(input['TemplateBody'] as string) as Bag;
        sent.push(body);
        sentParameters = input['Parameters'];
        const stackName = input['StackName'] as string;
        const values: Bag = {
          'AWS::StackName': stackName,
          'AWS::StackId': `arn:aws:cloudformation:us-east-1:123456789012:stack/${stackName}/0aa1b2c3-1111-2222-3333-444455556666`,
          'AWS::Region': 'us-east-1',
        };
        for (const p of (input['Parameters'] ?? []) as Array<Record<string, string>>) {
          values[p['ParameterKey']!] = (body['Parameters'] as Record<string, Bag>)[p['ParameterKey']!]!['Type'] === 'CommaDelimitedList'
            ? p['ParameterValue']!.split(',')
            : p['ParameterValue']!;
        }
        processed = JSON.stringify(simulate(body, { values, transform: true }));
        return { StackId: values['AWS::StackId'] };
      }
      return command.constructor.name === 'GetTemplateCommand' ? { TemplateBody: processed } : {};
    }),
  };
  return (await expandMacros(
    { Transform: 'AWS::LanguageExtensions', ...template },
    {
      region: 'us-east-1',
      cfnClient: client as never,
      nested: new Set(options.nested ?? []),
      nestedValues: new Map(Object.entries(options.known ?? {})),
    }
  )) as unknown as Bag;
}

const REAL: Bag = {
  Stage: 'prod',
  Tier: 'gold',
  Names: ['x', 'y', 'z'],
  Zones: ['m', 'n'],
  Fixed: 'fixed',
  'AWS::StackName': 'MyApp-prod',
  'AWS::StackId': 'arn:aws:cloudformation:us-east-1:123456789012:stack/MyApp-prod/1f2e',
  'AWS::Region': 'us-east-1',
};
const PARAMETERS = {
  Stage: { Type: 'String', Default: 'dev' },
  Tier: { Type: 'String', Default: 'free', AllowedValues: ['free', 'gold'] },
  Names: { Type: 'CommaDelimitedList', Default: 'x' },
  Zones: { Type: 'CommaDelimitedList', Default: 'q' },
  Fixed: { Type: 'String', Default: 'fixed' },
};
const BASE = {
  Parameters: PARAMETERS,
  Mappings: { M: { prod: { v: 'mp' }, gold: { v: 'mg' }, fixed: { v: 'mf' } } },
  Conditions: {
    IsProd: { 'Fn::Equals': [{ Ref: 'Stage' }, 'prod'] },
    IsGold: { 'Fn::Equals': [{ Ref: 'Tier' }, 'gold'] },
    IsMe: { 'Fn::Equals': [{ Ref: 'AWS::StackName' }, 'MyApp-prod'] },
    IsFixed: { 'Fn::Equals': [{ Ref: 'Fixed' }, 'fixed'] },
    NotProd: { 'Fn::Not': [{ Condition: 'IsProd' }] },
    Mapped: {
      'Fn::Equals': [{ 'Fn::FindInMap': ['M', { Ref: 'Stage' }, 'v', { DefaultValue: 'd' }] }, 'mp'],
    },
  },
};
const NESTED = { nested: ['Stage', 'Tier', 'Names', 'Zones'], known: { Zones: 'm,n' } };

const evaluate = (template: Bag): Bag => {
  const { Transform: _t, Conditions: _c, ...rest } = simulate(template, {
    values: REAL,
    transform: false,
  });
  return rest;
};

async function expectSame(template: Bag, options: Parameters<typeof expand>[1] = NESTED): Promise<Bag> {
  const expanded = await expand(template, options);
  expect(evaluate(expanded)).toEqual(evaluate(template));
  expect(JSON.stringify(expanded)).not.toMatch(/Cdkd(?:Stash|Out|Fn)|cdkd(?:hf|mx)/);
  return expanded;
}

const CONDITION_NAMES = Object.keys(BASE.Conditions);
const conditionName = fc.constantFrom(...CONDITION_NAMES);

/** CloudFormation takes no resource value as a mapping key. */
const mapKey = fc.oneof(
  fc.constantFrom<unknown>('gold', { Ref: 'Stage' }, { Ref: 'Tier' }, { Ref: 'Fixed' }),
  conditionName.map((c): unknown => ({ 'Fn::If': [c, { Ref: 'Stage' }, 'fixed'] }))
);

/** Values of a resource that exists only where `IsProd` holds, read only there. */
const GATED = [
  { Ref: 'Gated' },
  { 'Fn::Sub': 'x-${Gated.Arn}' },
  { 'Fn::Select': [1, { 'Fn::Split': ['.', { 'Fn::GetAtt': ['Gated', 'Arn'] }] }] },
  { 'Fn::ToJsonString': { q: { Ref: 'Gated' }, s: { Ref: 'Stage' }, z: { 'Fn::Sub': '${Gated}-${Tier}' } } },
].map((v) => ({ 'Fn::If': ['IsProd', v, 'none'] }));

/** Text-valued expressions over every kind of value, `loop` naming the loop variables in scope. */
const expression = (loop?: string) =>
  fc.letrec<{ text: unknown; list: unknown }>((tie) => ({
    text: fc.oneof(
      { maxDepth: 3, withCrossShrink: true },
      fc.constantFrom<unknown>(
        'lit',
        { Ref: 'Stage' },
        { Ref: 'Tier' },
        { Ref: 'Fixed' },
        { Ref: 'AWS::StackName' },
        { Ref: 'AWS::Region' },
        { 'Fn::Sub': '${Stage}-${Tier}-${AWS::StackName}' },
        ...GATED,
        { Ref: 'Other' },
        { 'Fn::GetAtt': ['Other', 'Arn'] },
        { 'Fn::Sub': '${Other}/${Other.Arn}/${Stage}' },
        ...(loop === undefined ? [] : [{ Ref: loop }, { 'Fn::Sub': `\${${loop}}-\${Stage}` }])
      ),
      fc
        .tuple(conditionName, tie('text'), tie('text'))
        .map((args): unknown => ({ 'Fn::If': args })),
      fc
        .tuple(fc.constantFrom('-', ''), fc.array(tie('text'), { minLength: 1, maxLength: 3 }))
        .map((args): unknown => ({ 'Fn::Join': args })),
      tie('list').map((l): unknown => ({ 'Fn::Join': ['+', l] })),
      tie('list').map((l): unknown => ({ 'Fn::Select': [0, l] })),
      tie('text').map((t): unknown => ({ 'Fn::Base64': t })),
      tie('text').map((t): unknown => ({ 'Fn::Sub': ['<${V}>', { V: t }] })),
      tie('text').map((t): unknown => ({ 'Fn::Select': [0, { 'Fn::Split': ['-', { 'Fn::Join': ['-', [t, { Ref: 'Other' }]] }] }] })),
      fc
        .tuple(mapKey, tie('text'))
        .map(([k, d]): unknown => ({ 'Fn::FindInMap': ['M', k, 'v', { DefaultValue: d }] }))
    ),
    list: fc.oneof(
      { maxDepth: 3 },
      fc.constantFrom<unknown>({ Ref: 'Names' }, { Ref: 'Zones' }),
      fc.array(tie('text'), { minLength: 1, maxLength: 3 }),
      tie('text').map((t): unknown => ({ 'Fn::Split': ['-', t] }))
    ),
  }));

const optional = (loop?: string) =>
  fc.oneof(
    expression(loop).text,
    expression(loop).list,
    fc
      .tuple(conditionName, expression(loop).text)
      .map(([c, t]): unknown => ({ 'Fn::If': [c, t, { Ref: 'AWS::NoValue' }] })),
    fc
      .tuple(conditionName, expression(loop).text)
      .map(([c, t]): unknown => [{ 'Fn::If': [c, { K: t }, { Ref: 'AWS::NoValue' }] }, 'last'])
  );
const policy = fc
  .tuple(conditionName, conditionName)
  .map(([a, b]) => ({ 'Fn::If': [a, 'Retain', { 'Fn::If': [b, 'Snapshot', 'Delete'] }] }));

const template = fc
  .record({
    plain: optional(),
    looped: optional('N'),
    output: expression().text,
    loopedOutput: expression('N').text,
    policy,
    loopedPolicy: policy,
    metadata: fc.boolean(),
    collection: fc.constantFrom<unknown>(['a', 'b'], { Ref: 'Zones' }),
  })
  .map((r): Bag => ({
    ...BASE,
    Resources: {
      Other: { Type: 'T' },
      Gated: { Type: 'T', Condition: 'IsProd' },
      Plain: { Type: 'T', Properties: { V: r.plain }, DeletionPolicy: r.policy },
      'Fn::ForEach::Loop': [
        'N',
        r.collection,
        {
          'Item${N}': {
            Type: 'T',
            Properties: { V: r.looped, Arn: { 'Fn::GetAtt': ['Plain', 'Arn'] } },
            UpdateReplacePolicy: r.loopedPolicy,
            ...(r.metadata && { Metadata: { 'aws:cdk:path': 'p' } }),
          },
        },
      ],
    },
    Outputs: {
      Out: { Value: r.output },
      'Fn::ForEach::Outs': ['N', r.collection, { 'Out${N}': { Value: r.loopedOutput } }],
    },
  }));

describe('AWS::LanguageExtensions decisions on values the expansion does not hold', () => {
  it('evaluates to what CloudFormation deploys, for generated templates', async () => {
    let hidden = 0;
    await fc.assert(
      fc.asyncProperty(template, async (t) => {
        await expectSame(t);
        if (JSON.stringify(sent.at(-1)).includes('CdkdStash')) hidden++;
      }),
      { numRuns: 400 }
    );
    expect(hidden).toBeGreaterThan(300);
  }, 60_000);

  const withValue = (value: unknown): Bag => ({
    ...BASE,
    Resources: { Q: { Type: 'T', Properties: { V: value } } },
  });

  it.each<[string, unknown]>([
    ['Fn::If inside Fn::ToJsonString', { 'Fn::ToJsonString': { a: { 'Fn::If': ['IsProd', [1], 'b'] }, s: { Ref: 'Tier' } } }],
    ['two conditions inside Fn::ToJsonString', { 'Fn::ToJsonString': [{ 'Fn::If': ['IsProd', 1, 2] }, { 'Fn::If': ['IsMe', { 'Fn::If': ['IsGold', 3, 4] }, 5] }] }],
    ['Fn::If inside Fn::Length', { 'Fn::Length': ['a', { 'Fn::If': ['IsProd', 'b', { Ref: 'AWS::NoValue' }] }] }],
    ['a known list in Fn::Length', { 'Fn::Length': { Ref: 'Zones' } }],
    ['the unique part of AWS::StackId', { 'Fn::Select': [2, { 'Fn::Split': ['/', { Ref: 'AWS::StackId' }] }] }],
    ['a loop over property keys', { 'Fn::ForEach::P': ['K', ['a', 'b'], { 'P${K}': { K: { Ref: 'K' }, V: { 'Fn::If': ['IsProd', 'p', 'd'] } } }] }],
    ['a resource in a JSON document with a decision', { 'Fn::ToJsonString': { q: { Ref: 'Q2' }, n: { Ref: 'AWS::NoValue' }, s: { Ref: 'AWS::StackName' }, l: { 'Fn::If': ['IsProd', 'a', 'b'] } } }],
    ['a member count with NoValue', { 'Fn::Length': [{ Ref: 'AWS::StackName' }, { 'Fn::If': ['IsProd', 'b', { Ref: 'AWS::NoValue' }] }] }],
    ['a part of an ARN in a branch', { 'Fn::If': ['IsProd', { 'Fn::Select': [1, { 'Fn::Split': ['.', { 'Fn::GetAtt': ['Q2', 'Arn'] }] }] }, 'x'] }],
    ['a joined list of a resource value in a branch', { 'Fn::If': ['IsProd', { 'Fn::Join': [',', { 'Fn::Split': ['-', { Ref: 'Q2' }] }] }, 'x'] }],
    ['a resource picked by a condition', { Ref: { 'Fn::If': ['IsProd', 'Q2', 'Q3'] } }],
    ['an attribute picked by a condition', { 'Fn::GetAtt': [{ 'Fn::If': ['IsProd', 'Q2', 'Q3'] }, 'Arn'] }],
    ['a known list mapped and split inside a JSON document', { 'Fn::ToJsonString': { z: { Ref: 'Zones' }, j: { 'Fn::Join': ['-', { Ref: 'Zones' }] }, m: { 'Fn::If': ['IsMe', 1, 2] } } }],
    ['a dynamic reference only one branch reads', { 'Fn::If': ['IsProd', '{{resolve:ssm:/prod/x}}', { 'Fn::Sub': '{{resolve:ssm:/dev/${Stage}}}' }] }],
    ['a dynamic reference joined inside JSON only one branch reads', { 'Fn::If': ['IsProd', 'p', { 'Fn::ToJsonString': { u: { 'Fn::Join': ['', ['{{resolve:ssm:/dev/x}}', '/v1']] } } }] }],
    ['a dynamic reference named by the stack', { 'Fn::Sub': '{{resolve:ssm:/${AWS::StackName}/x}}' }],
    ['a dynamic reference joined from a parameter', { 'Fn::Join': ['', ['{{resolve:ssm:/', { Ref: 'Stage' }, '/x}}']] }],
    ['data that looks like a parked function', [{ CdkdFn: 'mode', args: 'x', other: 1 }, { CdkdFn: 'Fn::GetAtt', args: ['Q2', 'Arn'] }, { 'Fn::If': ['IsProd', 1, 2] }]],
  ])('settles %s as CloudFormation does', async (_name, value) => {
    const { Resources, ...rest } = withValue(value);
    const t = { ...rest, Resources: { ...(Resources as Bag), Q2: { Type: 'T' }, Q3: { Type: 'T' } } };
    const expanded = await expand(t, NESTED);
    expect(evaluate(expanded)).toEqual(evaluate(t));
  });

  it('settles looped conditions and nested loops of outputs', async () => {
    const t: Bag = {
      ...BASE,
      Conditions: {
        ...BASE.Conditions,
        'Fn::ForEach::C': ['S', ['prod', 'dev'], { 'On${S}': { 'Fn::Equals': [{ Ref: 'Stage' }, { Ref: 'S' }] } }],
      },
      Resources: {
        Q: { Type: 'T', Condition: 'Onprod', Properties: { V: { 'Fn::If': ['Ondev', 'd', 'p'] } } },
      },
      Outputs: {
        'Fn::ForEach::A': ['N', ['a', 'b'], {
          'Fn::ForEach::B': ['K', ['x', 'y'], {
            'O${N}${K}': { Value: { 'Fn::If': ['Onprod', { 'Fn::Sub': '${N}/${K}/${Stage}' }, 'none'] } },
          }],
        }],
      },
    };
    const expanded = await expectSame(t);
    expect(Object.keys(expanded['Outputs'] as Bag)).toEqual(['Oax', 'Oay', 'Obx', 'Oby']);
  });

  it('takes a decision on what the parent passes literally as final', async () => {
    const t: Bag = {
      ...BASE,
      Conditions: {
        Both: {
          'Fn::And': [
            { 'Fn::Equals': [{ 'Fn::Length': { Ref: 'Zones' } }, 2] },
            { 'Fn::Equals': [{ 'Fn::FindInMap': ['M', { Ref: 'Stage' }, 'v'] }, 'mp'] },
          ],
        },
      },
      Resources: {
        Q: { Type: 'T', DeletionPolicy: { 'Fn::If': ['Both', 'Retain', 'Delete'] } },
        'Fn::ForEach::L': ['N', { 'Fn::Split': ['r', { Ref: 'Stage' }] }, { 'I${N}': { Type: 'T' } }],
      },
    };
    const given = { nested: ['Stage', 'Zones'], known: { Stage: 'prod', Zones: 'm,n' } };
    expect(await expand(t, given)).toMatchObject({
      Resources: { Q: { DeletionPolicy: 'Retain' }, Ip: { Type: 'T' }, Iod: { Type: 'T' } },
    });
  });

  it('never sends the secret a parent passes to a constrained NoEcho parameter', async () => {
    const t: Bag = {
      Parameters: { Tier: { ...PARAMETERS.Tier, NoEcho: true } },
      Resources: { Q: { Type: 'T', Properties: { V: { Ref: 'Tier' } } } },
    };
    await expand(t, { nested: ['Tier'], known: { Tier: 'gold' } });
    expect(sentParameters).toEqual([{ ParameterKey: 'Tier', ParameterValue: expect.stringMatching(/^cdkdmx/) as string }]);
    expect(sent[0]!['Parameters']).toEqual({ Tier: { Type: 'String', NoEcho: true } });
  });

  it.each([
    ['AWS::SSM::Parameter::Value<String>', { Default: '/default' }, 'String'],
    ['AWS::SSM::Parameter::Value<String>', { AllowedPattern: '/.*' }, 'String'],
    ['AWS::SSM::Parameter::Value<List<String>>', { Default: '/default' }, 'CommaDelimitedList'],
  ])('looks up no SSM parameter name while it expands (%s, %j)', async (type, def, plain) => {
    const t: Bag = {
      Parameters: { P: { Type: type, ...def } },
      Conditions: { C: { 'Fn::Equals': [plain === 'String' ? { Ref: 'P' } : { 'Fn::Join': [',', { Ref: 'P' }] }, 'x'] } },
      Resources: { Q: { Type: 'T', Properties: { V: { Ref: 'P' }, W: { 'Fn::If': ['C', 1, 2] } } } },
    };
    const expanded = await expand(t, { nested: ['P'], known: { P: '/given' } });
    expect(sent[0]!['Parameters']).toEqual({ P: { Type: plain } });
    expect(JSON.stringify(sentParameters)).not.toMatch(/default|given/);
    expect(expanded).toMatchObject({
      Parameters: t['Parameters'] as Bag,
      Conditions: t['Conditions'] as Bag,
      Resources: { Q: { Properties: { V: { Ref: 'P' }, W: { 'Fn::If': ['C', 1, 2] } } } },
    });
  });

  it('evaluates a function of a value the parent passes literally inside a JSON document', async () => {
    const t = withValue({
      'Fn::ToJsonString': { a: { 'Fn::FindInMap': ['M', { Ref: 'Stage' }, 'v'] }, b: { Ref: 'Stage' } },
    });
    const given = { nested: ['Stage'], known: { Stage: 'prod' } };
    expect(await expand(t, given)).toMatchObject({ Resources: { Q: { Properties: { V: '{"a":"mp","b":"prod"}' } } } });
    const quoted = withValue({ 'Fn::ToJsonString': { b: { Ref: 'Stage' } } });
    expect(await expand(quoted, { ...given, known: { Stage: 'a"b' } })).toMatchObject({
      Resources: { Q: { Properties: { V: '{"b":"a\\"b"}' } } },
    });
  });

  it('sends nothing CloudFormation refuses in an attribute, and puts each back', async () => {
    const rolling = { AutoScalingRollingUpdate: { MinInstancesInService: { 'Fn::If': ['IsProd', 1, 0] } } };
    const metadata = { 'Fn::If': ['IsProd', { a: 1 }, { b: 2 }] };
    const t: Bag = {
      ...BASE,
      Resources: {
        A: { Type: 'T', UpdatePolicy: rolling, DeletionPolicy: { Ref: 'Tier' } },
        'Fn::ForEach::L': ['N', ['a'], {
          'I${N}': { Type: 'T', Metadata: metadata, UpdatePolicy: { 'Fn::If': ['IsProd', { X: { Y: { Ref: 'N' } } }, { Ref: 'AWS::NoValue' }] } },
        }],
      },
    };
    const expanded = await expectSame(t);
    const resources = sent[0]!['Resources'] as Record<string, Bag>;
    expect(resources['A']).toEqual({ Type: 'T' });
    expect(expanded['Resources']).toMatchObject({ A: { UpdatePolicy: rolling }, Ia: { Metadata: metadata } });
  });

  it('leaves a template alone when no decision reads such a value', async () => {
    const resources = { Q: { Type: 'T', Properties: { V: { 'Fn::If': ['IsFixed', 'a', 'b'] }, N: { Ref: 'AWS::StackName' } } } };
    const { Mapped: _m, ...conditions } = BASE.Conditions;
    const t = { Parameters: { Fixed: PARAMETERS.Fixed }, Conditions: { IsFixed: conditions.IsFixed }, Resources: resources };
    const expanded = await expand(t);
    expect(sent[0]).toEqual({ Transform: 'AWS::LanguageExtensions', ...t });
    expect((expanded['Resources'] as Bag)['Q']).toEqual({ Type: 'T', Properties: { V: 'a', N: { Ref: 'AWS::StackName' } } });
  });

  it('passes no NoEcho Default as a parameter value', async () => {
    const t: Bag = {
      Parameters: { Stage: { Type: 'String', NoEcho: true, Default: 'prod' } },
      Conditions: { IsProd: BASE.Conditions.IsProd },
      Resources: { Q: { Type: 'T', Properties: { V: { 'Fn::If': ['IsProd', 60, 10] } } } },
    };
    const expanded = await expand(t);
    expect(JSON.stringify(sentParameters)).not.toContain('prod');
    expect((expanded['Resources'] as Bag)['Q']).toEqual({ Type: 'T', Properties: { V: { 'Fn::If': ['IsProd', 60, 10] } } });
  });

  it.each<[string, Bag, RegExp]>([
    ['a loop over a list only the deploy knows', { Resources: { 'Fn::ForEach::L': ['N', { Ref: 'Names' }, { 'I${N}': { Type: 'T' } }] } }, /Fn::ForEach collection reads parameter Names/],
    ['the length of such a list', { Resources: { Q: { Type: 'T', Properties: { V: { 'Fn::Length': { Ref: 'Names' } } } } } }, /Fn::Length there reads parameter Names/],
    ['a mapping row that is no text inside a JSON document', { Mappings: { M: { prod: { v: 5 } } }, Resources: { Q: { Type: 'T', Properties: { V: { 'Fn::ToJsonString': { a: { 'Fn::FindInMap': ['M', { Ref: 'Stage' }, 'v'] } } } } } } }, /Fn::ToJsonString there holds a function/],
    ['a list only the deploy knows inside a JSON document', { Resources: { Q: { Type: 'T', Properties: { V: { 'Fn::ToJsonString': { a: { Ref: 'Names' } } } } } } }, /Fn::ToJsonString there reads parameter Names/],
    ['a resource named by a value of the deploy', { Resources: { Q: { Type: 'T', Properties: { V: { Ref: { 'Fn::Sub': 'Q${Stage}' } } } } } }, /Ref there names its target with a value of the stack/],
    ['a condition that counts such a list', { Conditions: { C: { 'Fn::Equals': [{ 'Fn::Length': { Ref: 'Names' } }, 1] } }, Resources: {} }, /Fn::Length there reads parameter Names/],
    ['too many conditions in one JSON document', {
      Conditions: Object.fromEntries([...'abcdefg'].map((c) => [`C${c}`, { 'Fn::Equals': [{ Ref: 'Stage' }, c] }])),
      Resources: { Q: { Type: 'T', Properties: { V: { 'Fn::ToJsonString': [...'abcdefg'].map((c) => ({ 'Fn::If': [`C${c}`, 1, 2] })) } } } },
    }, /reads 7 conditions/],
    ['a loop variable read outside its loop', { Resources: { Q: { Type: 'T', Properties: { 'Fn::ForEach::P': ['K', ['a'], { 'P${K}': { 'Fn::If': ['IsProd', { Ref: 'K' }, 'b'] } }] } } } }, /reads the Fn::ForEach variable K/],
  ])('refuses %s', async (_name, parts, message) => {
    await expect(expand({ ...BASE, ...parts }, NESTED)).rejects.toThrow(message);
    expect(sent).toEqual([]);
  });
});
