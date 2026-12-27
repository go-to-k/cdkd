/**
 * A name a secret chooses (a `Fn::GetAtt` attribute, a `Fn::GetStackOutput` region) prints in no
 * line of the read it selects, nor does what that read returns, in any enclosing line.
 *
 * Generated over name shapes x operand sources x read routes x consumers x stack routes. Each
 * case resolves with two secrets of the same shape and asserts every log line and error message
 * is identical across the two, while the resolved value is the real one.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

const lines = vi.hoisted(() => [] as string[]);
/** A value unrelated to its key's text, so no needle or twin of the key can match it. */
const tag = vi.hoisted(
  () =>
    (text: string): string =>
      `q${[...text].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 1_000_003, 7).toString(36)}`
);
vi.mock('../../../src/utils/logger.js', () => {
  const capture = (...args: unknown[]): void => {
    lines.push(args.map(String).join(' '));
  };
  const fns = {
    setLevel: vi.fn(),
    debug: capture,
    info: capture,
    warn: capture,
    error: capture,
    child: () => fns,
  };
  return { getLogger: () => fns };
});
/** Whether EC2 reads fail in the current run. */
const ec2Fails = vi.hoisted(() => ({ current: false }));
/** What the dynamic reference operand's secret holds in the current run. */
const secretValue = vi.hoisted(() => ({ current: '' }));
vi.mock('../../../src/utils/aws-clients.js', () => {
  const make = (): Record<string, unknown> => {
    const clients: Record<string, unknown> = {
      sts: { send: async () => ({ Account: '123456789012' }) },
      secretsManager: {
        send: async () => ({ SecretString: JSON.stringify({ k: secretValue.current }) }),
      },
      ssm: {
        send: async () => ({ Parameter: { Value: 'pb', Type: 'String' } }),
      },
      ec2: {
        send: async (command: { constructor: { name: string } }) => {
          if (ec2Fails.current) throw new Error('ec2 read refused');
          const associations = [
            { Ipv6CidrBlock: '2600:1f18::/56', Ipv6CidrBlockState: { State: 'associated' } },
          ];
          return command.constructor.name === 'DescribeSubnetsCommand'
            ? { Subnets: [{ Ipv6CidrBlockAssociationSet: associations }] }
            : { Vpcs: [{ Ipv6CidrBlockAssociationSet: associations }] };
        },
      },
    };
    clients['withRegion'] = () => make();
    return clients;
  };
  return { getAwsClients: () => make() };
});

const { IntrinsicFunctionResolver, resetAccountInfoCache } = await import(
  '../../../src/deployment/intrinsic-function-resolver.js'
);
const { recordNestedStackParameterExpressions } = await import(
  '../../../src/deployment/secret-redaction/nested-stack/record-parameter-expressions.js'
);
const { inheritNestedStackParameterAssociations, carriesInheritedRedaction } = await import(
  '../../../src/deployment/secret-redaction/nested-stack/inherited-parameters.js'
);

const SECRET_REF = '{{resolve:secretsmanager:probe-9473:SecretString:k}}';

interface Operand {
  readonly name: string;
  readonly parameter: 'S' | 'T' | 'L' | 'R';
  /** Two secrets of the same shape; every text the name is built from differs between them. */
  readonly values: readonly [string, string];
  readonly node: (index: number) => unknown;
  readonly text: (value: string, index: number) => string;
  readonly positions: number;
}

const OPERANDS: readonly Operand[] = [
  {
    name: 'short NoEcho value',
    parameter: 'S',
    values: ['AB', 'CD'],
    node: () => ({ Ref: 'S' }),
    text: (value) => value,
    positions: 1,
  },
  {
    name: 'piece of a NoEcho value',
    parameter: 'T',
    values: ['AB-CD', 'EF-GH'],
    node: (index) => ({ 'Fn::Select': [index, { 'Fn::Split': ['-', { Ref: 'T' }] }] }),
    text: (value, index) => value.split('-')[index]!,
    positions: 2,
  },
  {
    name: 'long NoEcho value',
    parameter: 'L',
    values: ['LongOneX', 'LongTwoY'],
    node: () => ({ Ref: 'L' }),
    text: (value) => value,
    positions: 1,
  },
  {
    name: 'dynamic reference',
    parameter: 'R',
    values: ['AB', 'CD'],
    node: () => SECRET_REF,
    text: (value) => value,
    positions: 1,
  },
];

const TEXTS = [...new Set(OPERANDS.flatMap((o) => o.values.flatMap((v) => [v, ...v.split('-')])))];

/** How the template spells the name around the operand. */
const NAMES: ReadonlyArray<{
  readonly name: string;
  readonly node: (prefix: string, p: unknown, operand: Operand) => unknown;
  /** The operand is the whole name, the one shape CloudFormation also accepts. */
  readonly whole?: true;
}> = [
  { name: 'the operand alone', node: (_prefix, p) => p, whole: true },
  { name: 'Fn::Sub with a variable map', node: (prefix, p) => ({ 'Fn::Sub': [`${prefix}\${V}`, { V: p }] }) },
  { name: 'Fn::Join', node: (prefix, p) => ({ 'Fn::Join': ['', [prefix, p]] }) },
  {
    name: 'Fn::Sub naming the parameter',
    node: (prefix, p, operand) =>
      operand.positions === 1 && operand.parameter !== 'R'
        ? { 'Fn::Sub': `${prefix}\${${operand.parameter}}` }
        : { 'Fn::Sub': [`${prefix}\${V}`, { V: p }] },
  },
];

interface Read {
  readonly name: string;
  /** The line the read logs, or its refusal holds. */
  readonly prefix: string;
  readonly logicalId: string;
  readonly namePrefix: string;
  /** The real result over the operand's text; `undefined` when it refuses. */
  readonly value: (text: string) => unknown;
}

const READS: readonly Read[] = [
  {
    name: 'an attribute the operand names whole',
    prefix: 'Resolved Fn::GetAtt from attributes:',
    logicalId: 'Thing',
    namePrefix: '',
    value: (t) => `w${tag(t)}`,
  },
  {
    name: 'a nested stack output',
    prefix: 'Resolved Fn::GetAtt from attributes:',
    logicalId: 'Grand',
    namePrefix: 'Outputs.Option',
    value: (t) => `o${tag(t)}`,
  },
  {
    name: 'a flat attribute',
    prefix: 'Resolved Fn::GetAtt from attributes:',
    logicalId: 'Thing',
    namePrefix: 'Attr',
    value: (t) => `a${tag(t)}`,
  },
  {
    name: 'a member of an object attribute',
    prefix: 'Resolved Fn::GetAtt from nested attributes:',
    logicalId: 'Thing',
    namePrefix: 'Info.',
    value: (t) => `i${tag(t)}`,
  },
  {
    name: 'a nested stack output it lacks',
    prefix: 'Cannot resolve Fn::GetAtt',
    logicalId: 'Grand',
    namePrefix: 'Outputs.Missing',
    value: () => undefined,
  },
];

const CONSUMERS: ReadonlyArray<{
  readonly name: string;
  readonly node: (inner: unknown) => unknown;
  readonly value: (inner: unknown) => unknown;
}> = [
  { name: 'bare', node: (inner) => inner, value: (inner) => inner },
  {
    name: 'Join',
    node: (inner) => ({ 'Fn::Join': ['+', [inner, 'a']] }),
    value: (inner) => `${String(inner)}+a`,
  },
  {
    name: 'Sub',
    node: (inner) => ({ 'Fn::Sub': ['${X}+s', { X: inner }] }),
    value: (inner) => `${String(inner)}+s`,
  },
  {
    name: 'Select over a list',
    node: (inner) => ({ 'Fn::Select': [1, ['z', inner]] }),
    value: (inner) => inner,
  },
];

function template(): CloudFormationTemplate {
  return {
    Parameters: {
      S: { Type: 'String', NoEcho: true },
      T: { Type: 'String', NoEcho: true },
      L: { Type: 'String', NoEcho: true },
      P: { Type: 'String' },
    },
    Resources: {
      Grand: { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'x' } },
      Thing: { Type: 'Custom::Thing', Properties: { ServiceToken: 'x' } },
      Role: { Type: 'AWS::IAM::Role', Properties: {} },
    },
  } as unknown as CloudFormationTemplate;
}

function resources(): Record<string, unknown> {
  const outputs: Record<string, string> = {};
  const flat: Record<string, unknown> = {};
  const info: Record<string, string> = {};
  for (const text of ['AB', 'CD']) {
    flat[`Attr${text}zz`] = `m${tag(text)}`;
    outputs[`Outputs.Ref${text}zz`] = '{{resolve:ssm:host}}';
  }
  for (const text of [...TEXTS, 'public']) {
    flat[text] = `w${tag(text)}`;
    outputs[`Outputs.Option${text}`] = `o${tag(text)}`;
    flat[`Attr${text}`] = `a${tag(text)}`;
    info[text] = `i${tag(text)}`;
  }
  return {
    Grand: {
      resourceType: 'AWS::CloudFormation::Stack',
      physicalId: 'arn:aws:cloudformation:us-east-1:123456789012:stack/grand/1',
      attributes: outputs,
      properties: {},
    },
    Thing: {
      resourceType: 'Custom::Thing',
      physicalId: 'thing-1',
      attributes: { ...flat, Info: info },
      properties: {},
    },
    Group: {
      resourceType: 'AWS::EC2::SecurityGroup',
      physicalId: 'not-a-group-id',
      attributes: {},
      properties: {},
    },
    Subnet: {
      resourceType: 'AWS::EC2::Subnet',
      physicalId: 'subnet-0123456789abcdef0',
      attributes: {},
      properties: {},
    },
    Vpc: {
      resourceType: 'AWS::EC2::VPC',
      physicalId: 'vpc-0123456789abcdef0',
      attributes: {},
      properties: {},
    },
    Role: {
      resourceType: 'AWS::IAM::Role',
      physicalId: 'role-1',
      attributes: { Arn: 'arn:aws:iam::123456789012:role/role-1' },
      properties: {},
    },
  };
}

interface Run {
  readonly lines: string[];
  readonly value?: unknown;
  readonly error?: string;
}

const STACK = 'AWS::CloudFormation::Stack';
const CHILD = {
  Parameters: { Q: { Type: 'String' } },
  Resources: {},
} as unknown as CloudFormationTemplate;

async function run(
  route: 'property' | 'nested',
  parameters: Record<string, string>,
  node: unknown,
  extra: Record<string, unknown> = {}
): Promise<Run> {
  lines.length = 0;
  resetAccountInfoCache();
  const resolver = new IntrinsicFunctionResolver('us-east-1');
  const bag = new Map<string, string>();
  try {
    const resolved = await resolver.resolve(node, {
      template: template(),
      resources: resources(),
      parameters: { P: 'public', ...parameters },
      recordedSecretValues: bag,
      stackName: 'Consumer',
      ...extra,
    } as never);
    if (route === 'nested') {
      recordNestedStackParameterExpressions(
        bag,
        STACK,
        { Parameters: { Q: resolved } },
        { Parameters: { Q: node } }
      );
      const childBag = new Map<string, string>();
      const passed = carriesInheritedRedaction(bag);
      if (passed) inheritNestedStackParameterAssociations(childBag, bag);
      await resolver.resolve({ Ref: 'Q' }, {
        template: CHILD,
        resources: {},
        parameters: { Q: resolved },
        ...(passed && { inheritedSecrets: bag }),
        recordedSecretValues: childBag,
      } as never);
    }
    return { lines: [...lines], value: resolved };
  } catch (error) {
    return { lines: [...lines], error: error instanceof Error ? error.message : String(error) };
  }
}

function parametersFor(operand: Operand, value: string): Record<string, string> {
  secretValue.current = operand.parameter === 'R' ? value : 'unused';
  const parameters: Record<string, string> = { S: 'xx', T: 'xx-yy', L: 'unusedValue' };
  if (operand.parameter !== 'R') parameters[operand.parameter] = value;
  return parameters;
}

/** Sets the dynamic reference's secret for this run; binds no parameter. */
function dynamic(value: string): Record<string, string> {
  secretValue.current = value;
  return {};
}

function expectIndistinguishable(runs: readonly Run[], prefix: string): void {
  for (const result of runs) {
    expect(
      [...result.lines, result.error ?? ''].some((line) => line.includes(prefix)),
      result.lines.join('\n')
    ).toBe(true);
  }
  expect(runs[1]!.lines).toEqual(runs[0]!.lines);
  expect(runs[1]!.error).toEqual(runs[0]!.error);
}

describe('a Fn::GetAtt attribute a secret names prints none of it (#9473)', () => {
  for (const read of READS) {
    for (const operand of OPERANDS) {
      for (const name of NAMES) {
        if ((read.namePrefix === '') !== (name.whole === true)) continue;
        for (const consumer of CONSUMERS) {
          for (const route of ['property', 'nested'] as const) {
            for (let index = 0; index < operand.positions; index++) {
              it(`${operand.name} ${route}: ${consumer.name} around ${read.name} by ${name.name}, piece ${index}`, async () => {
                const getAtt = {
                  'Fn::GetAtt': [read.logicalId, name.node(read.namePrefix, operand.node(index), operand)],
                };
                const node = consumer.node(getAtt);
                const runs: Run[] = [];
                for (const value of operand.values) {
                  const result = await run(route, parametersFor(operand, value), node);
                  const inner = read.value(operand.text(value, index));
                  if (inner === undefined) {
                    expect(result.error).toBeDefined();
                  } else {
                    expect(result.error, result.error).toBeUndefined();
                    expect(result.value).toEqual(consumer.value(inner));
                  }
                  runs.push(result);
                }
                expectIndistinguishable(runs, read.prefix);
              });
            }
          }
        }
      }
    }
  }

  for (const operand of OPERANDS) {
    it(`${operand.name}: an attribute named by the value alone prints none of it`, async () => {
      const runs: Run[] = [];
      for (const value of operand.values) {
        runs.push(
          await run('property', parametersFor(operand, value), {
            'Fn::Join': ['+', [{ 'Fn::GetAtt': ['Thing', { 'Fn::Sub': ['Attr${V}', { V: operand.node(0) }] }] }, 'a']],
          })
        );
      }
      expectIndistinguishable(runs, 'Resolved Fn::GetAtt');
    });

    it(`${operand.name}: a name that resolves to no string refuses without it`, async () => {
      const runs: Run[] = [];
      for (const value of operand.values) {
        const result = await run('property', parametersFor(operand, value), {
          'Fn::GetAtt': ['Thing', [operand.node(0), operand.node(0)]],
        });
        expect(result.error).toBeDefined();
        runs.push(result);
      }
      expectIndistinguishable(runs, 'Fn::GetAtt attribute name for Thing must resolve to a string');
    });
  }

  it('control: a literal attribute name prints, and so does what it reads', async () => {
    const result = await run('property', {}, {
      'Fn::Join': ['+', [{ 'Fn::GetAtt': ['Thing', 'Attrpublic'] }, 'a']],
    });
    expect(result.error).toBeUndefined();
    const text = result.lines.join('\n');
    expect(text).toContain(`Thing.Attrpublic resolved to a${tag('public')}`);
    expect(text).toContain(`Resolved Fn::Join: a${tag('public')}+a`);
  });

  it('control: a name built from a public parameter prints', async () => {
    const result = await run('property', {}, {
      'Fn::GetAtt': ['Grand', { 'Fn::Sub': 'Outputs.Option${P}' }],
    });
    expect(result.value).toBe(`o${tag('public')}`);
    expect(result.lines.join('\n')).toContain('Grand.Outputs.Optionpublic');
  });

  it('a secret name masks only its own read, not a sibling read of the same attribute', async () => {
    const result = await run('property', { S: 'AB', T: 'xx-yy', L: 'unusedValue' }, {
      A: { 'Fn::GetAtt': ['Thing', { 'Fn::Sub': 'Attr${S}' }] },
      B: { 'Fn::Join': ['+', [{ 'Fn::GetAtt': ['Thing', 'AttrAB'] }, 'b']] },
    });
    expect(result.value).toEqual({ A: `a${tag('AB')}`, B: `a${tag('AB')}+b` });
    expect(result.lines.join('\n')).toContain(`Resolved Fn::Join: a${tag('AB')}+b`);
  });

  it('a name read from a dynamic reference masks what it reads with no NoEcho parameter in scope', async () => {
    const bare = { ...template(), Parameters: {} } as CloudFormationTemplate;
    for (const consumer of CONSUMERS) {
      const runs: Run[] = [];
      for (const value of ['AB', 'CD']) {
        secretValue.current = value;
        const result = await run(
          'property',
          {},
          consumer.node({ 'Fn::GetAtt': ['Thing', SECRET_REF] }),
          { template: bare }
        );
        expect(result.error, result.error).toBeUndefined();
        expect(result.value).toEqual(consumer.value(`w${tag(value)}`));
        runs.push(result);
      }
      expectIndistinguishable(runs, 'Resolved Fn::GetAtt from attributes:');
    }
  });

  for (const [name, logicalId, prefix, piece, literal, fails] of [
    ['a refusal', 'Group', 'Vpc', 'Id-zz', 'VpcId', false],
    ['a debug line', 'Vpc', 'Ipv6CidrBloc', 'ks-zz', 'Ipv6CidrBlocks', false],
    ['a failed read', 'Vpc', 'Ipv6CidrBloc', 'ks-zz', 'Ipv6CidrBlocks', true],
    ['a subnet debug line', 'Subnet', 'Ipv6CidrBloc', 'ks-zz', 'Ipv6CidrBlocks', false],
  ] as const) {
    it(`${name} that spells the attribute its branch serves prints it nowhere when a secret names it`, async () => {
      const node = {
        'Fn::GetAtt': [logicalId, { 'Fn::Join': ['', [prefix, OPERANDS[1]!.node(0)]] }],
      };
      ec2Fails.current = fails;
      const result = await run('property', { S: 'xx', T: piece, L: 'unusedValue' }, node);
      expect(
        [...result.lines, result.error ?? ''].filter((line) => line.includes(literal))
      ).toEqual([]);
      const control = await run('property', {}, { 'Fn::GetAtt': [logicalId, literal] });
      expect(
        [...control.lines, control.error ?? ''].some((line) => line.includes(literal)),
        'control: the literal name prints'
      ).toBe(true);
      ec2Fails.current = false;
    });
  }

  it("a refusal's stack spells the attribute a secret names nowhere either", async () => {
    lines.length = 0;
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const error = await resolver
      .resolve(
        { 'Fn::GetAtt': ['Group', { 'Fn::Join': ['', ['Vpc', OPERANDS[1]!.node(0)]] }] },
        {
          template: template(),
          resources: resources(),
          parameters: { P: 'public', S: 'xx', T: 'Id-zz', L: 'unusedValue' },
          recordedSecretValues: new Map(),
        } as never
      )
      .then(
        () => undefined,
        (e: unknown) => e as Error
      );
    expect(error?.message).toContain('Cannot resolve Fn::GetAtt [Group, Vpc***]');
    expect(error?.stack ?? '').not.toContain('VpcId');
  });

  it("a nested output's re-resolution names a mixed secret name as the mask", async () => {
    const runs: Run[] = [];
    for (const value of ['AB', 'CD']) {
      secretValue.current = 'zz';
      const result = await run('property', { S: value, T: 'xx-yy', L: 'unusedValue' }, {
        'Fn::GetAtt': ['Grand', { 'Fn::Join': ['', ['Outputs.Ref', { Ref: 'S' }, SECRET_REF]] }],
      });
      expect(result.error, result.error).toBeUndefined();
      expect(result.value).toBe('pb');
      runs.push(result);
    }
    expectIndistinguishable(runs, 'nested stack Grand ***');
  });

  for (const [shape, values] of [
    ['a character of the refusal', ['e', 'o']],
    ['a word of the refusal', ['not', 'for']],
  ] as const) {
    it(`a refusal whose prose holds ${shape} a short NoEcho name spells is told apart by nothing`, async () => {
      const runs: Run[] = [];
      for (const value of values) {
        const result = await run('property', { S: value, T: 'xx-yy', L: 'unusedValue' }, {
          'Fn::GetAtt': ['Gone', { Ref: 'S' }],
        });
        expect(result.error).toBeDefined();
        runs.push(result);
      }
      expectIndistinguishable(runs, 'Fn::GetAtt');
      expect(runs[0]!.error).not.toMatch(/\*\*\*[a-z]|[a-z]\*\*\*/);
    });
  }

  it("a name mixing a short NoEcho value with a dynamic reference prints neither as the reference's twin", async () => {
    const runs: Run[] = [];
    for (const value of ['AB', 'CD']) {
      secretValue.current = 'zz';
      const result = await run('property', { S: value, T: 'xx-yy', L: 'unusedValue' }, {
        'Fn::GetAtt': ['Thing', { 'Fn::Join': ['', ['Attr', { Ref: 'S' }, SECRET_REF]] }],
      });
      expect(result.value).toBe(`m${tag(value)}`);
      runs.push(result);
    }
    expectIndistinguishable(runs, 'Resolved Fn::GetAtt from attributes: Thing.*** resolved to ***');
  });
});

describe('a Fn::GetStackOutput region a secret names prints nothing it reads (#9473)', () => {
  const REGION_OPERANDS: ReadonlyArray<Operand & { readonly region: (value: string, index: number) => string; readonly build: (p: unknown) => unknown }> = [
    {
      ...OPERANDS[0]!,
      values: ['1', '2'],
      region: (value) => `us-east-${value}`,
      build: (p) => ({ 'Fn::Join': ['-', ['us', 'east', p]] }),
    },
    {
      ...OPERANDS[1]!,
      values: ['1-2', '2-1'],
      text: (value, index) => value.split('-')[index]!,
      region: (value, index) => `us-east-${value.split('-')[index]!}`,
      build: (p) => ({ 'Fn::Sub': ['us-east-${V}', { V: p }] }),
    },
    {
      ...OPERANDS[2]!,
      values: ['us-east-1', 'us-west-2'],
      region: (value) => value,
      build: (p) => p,
    },
    {
      ...OPERANDS[3]!,
      values: ['1', '2'],
      region: (value) => `us-east-${value}`,
      build: (p) => ({ 'Fn::Join': ['-', ['us', 'east', p]] }),
    },
  ];
  const backend = {
    getState: async (stackName: string, region: string) => ({
      state: {
        version: 8,
        stackName,
        region,
        resources: {},
        outputs: { Out: `r${tag(region)}` },
        lastModified: 0,
      },
      etag: 'e',
    }),
  };
  for (const operand of REGION_OPERANDS) {
    for (const consumer of CONSUMERS) {
      for (const route of ['property', 'nested'] as const) {
        for (let index = 0; index < operand.positions; index++) {
          it(`${operand.name} ${route}: ${consumer.name} around the read, piece ${index}`, async () => {
            const node = consumer.node({
              'Fn::GetStackOutput': {
                StackName: 'Producer',
                OutputName: 'Out',
                Region: operand.build(operand.node(index)),
              },
            });
            const runs: Run[] = [];
            for (const value of operand.values) {
              const result = await run(route, parametersFor(operand, value), node, {
                stateBackend: backend,
              });
              expect(result.error, result.error).toBeUndefined();
              expect(result.value).toEqual(consumer.value(`r${tag(operand.region(value, index))}`));
              runs.push(result);
            }
            expectIndistinguishable(runs, 'Fn::GetStackOutput');
          });
        }
      }
    }
  }
  const missing = { getState: async () => null };
  for (const [name, region, prefix] of [
    ['a producer missing in the region', (p: unknown) => ({ 'Fn::Sub': ['us-east-${V}', { V: p }] }), 'not found in region'],
    ['an invalid region', (p: unknown) => ({ 'Fn::Sub': ['us-east-${V}!', { V: p }] }), 'is not a valid AWS region name'],
  ] as const) {
    it(`a refusal over ${name} built from a piece prints none of it`, async () => {
      const runs: Run[] = [];
      for (const value of ['1-abcd', '2-abcd']) {
        const result = await run(
          'property',
          parametersFor(OPERANDS[1]!, value),
          {
            'Fn::Join': ['+', [{ 'Fn::GetStackOutput': { StackName: 'Producer', OutputName: 'Out', Region: region(OPERANDS[1]!.node(0)) } }, 'z']],
          },
          { stateBackend: missing }
        );
        expect(result.error).toBeDefined();
        runs.push(result);
      }
      expectIndistinguishable(runs, prefix);
    });
  }
  for (const [shape, values, region, secret] of [
    ['built from', ['2', '3'], { 'Fn::Join': ['-', ['us', 'east', { Ref: 'S' }]] }, undefined],
    ['chosen from literals by', ['0', '1'], { 'Fn::Select': [{ Ref: 'S' }, ['us-east-2', 'us-west-2']] }, undefined],
    [
      'spelled with a dynamic reference and',
      ['ea', 'we'],
      { 'Fn::Join': ['', ['us-', { Ref: 'S' }, SECRET_REF]] },
      'st-2',
    ],
  ] as const) {
  it(`a re-resolution of the output names a region ${shape} a short NoEcho value as the mask`, async () => {
    const referencing = {
      getState: async (stackName: string, region: string) => ({
        state: {
          version: 8,
          stackName,
          region,
          resources: {},
          outputs: { Out: '{{resolve:ssm:host}}' },
          lastModified: 0,
        },
        etag: 'e',
      }),
    };
    const runs: Run[] = [];
    for (const value of values) {
      const result = await run(
        'property',
        { ...parametersFor(OPERANDS[0]!, value), ...(secret !== undefined && dynamic(secret)) },
        {
          'Fn::GetStackOutput': { StackName: 'Producer', OutputName: 'Out', Region: region },
        },
        { stateBackend: referencing }
      );
      expect(result.error, result.error).toBeUndefined();
      runs.push(result);
    }
    expectIndistinguishable(runs, '(producer Producer / ***)');
  });
  }
});
