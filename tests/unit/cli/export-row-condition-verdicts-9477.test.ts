import { describe, it, expect, vi } from 'vite-plus/test';
import { buildResolvedParametersPerStack } from '../../../src/cli/commands/export/parameters.js';
import { IntrinsicFunctionResolver } from '../../../src/deployment/intrinsic-function-resolver.js';
import type { StackState } from '../../../src/types/state.js';
import type { CdkdStateStackTree } from '../../../src/cli/commands/export/render.js';
import type { Parameter } from '@aws-sdk/client-cloudformation';

const l = vi.hoisted(() => ({
  setLevel: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));
vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({ ...l, child: () => l }),
}));

function loggedText(): string {
  return [l.debug, l.info, l.warn, l.error]
    .flatMap((fn) => fn.mock.calls.map((call) => JSON.stringify(call)))
    .join('\n');
}

vi.mock('../../../src/deployment/intrinsic-resolver/account-drain.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/deployment/intrinsic-resolver/account-drain.js')>()),
  getAccountInfo: vi.fn(async () => ({
    accountId: '123456789012',
    partition: 'aws',
    region: 'us-east-1',
  })),
}));


const NO_VALUE = { Ref: 'AWS::NoValue' };
const IS_PROD = { 'Fn::Equals': [{ Ref: 'Stage' }, 'prod'] };

function stateOf(extra: Record<string, unknown> = {}): StackState {
  return {
    version: 16,
    stackName: 'Root',
    region: 'us-east-1',
    resources: {},
    outputs: {},
    lastModified: 0,
    ...extra,
  } as unknown as StackState;
}

function childNode(name: string, childName?: string): CdkdStateStackTree {
  return {
    stackName: name,
    region: 'us-east-1',
    state: {} as StackState,
    nestedChildren: childName
      ? new Map([['Grand', childNode(childName)]])
      : new Map<string, CdkdStateStackTree>(),
  };
}

interface Run {
  rootTemplate: Record<string, unknown>;
  rootParameters: Parameter[];
  childTemplate?: Record<string, unknown>;
  grandchild?: boolean;
  ssm?: Record<string, string>;
  resolver?: IntrinsicFunctionResolver;
}

async function exportChild(run: Run) {
  const reads: string[] = [];
  const tree: CdkdStateStackTree = {
    stackName: 'Root',
    region: 'us-east-1',
    state: {} as StackState,
    nestedChildren: new Map([
      ['Child', childNode('Root~Child', run.grandchild ? 'Root~Child~Grand' : undefined)],
    ]),
  };
  const perStackNodes = [
    { cdkdName: 'Root', template: run.rootTemplate, state: stateOf() },
    {
      cdkdName: 'Root~Child',
      template: run.childTemplate ?? { Resources: {} },
      state: stateOf({ stackName: 'Root~Child', parentStack: 'Root', parentLogicalId: 'Child' }),
    },
    ...(run.grandchild
      ? [
          {
            cdkdName: 'Root~Child~Grand',
            template: { Resources: {} },
            state: stateOf({
              stackName: 'Root~Child~Grand',
              parentStack: 'Root~Child',
              parentLogicalId: 'Grand',
            }),
          },
        ]
      : []),
  ];
  const result = await buildResolvedParametersPerStack({
    rootStackName: 'Root',
    rootParameters: run.rootParameters,
    perStackNodes,
    tree,
    resolver: run.resolver ?? new IntrinsicFunctionResolver('us-east-1', { cfnFallback: false }),
    readSsmParameter: async (name) => {
      reads.push(name);
      const value = run.ssm?.[name];
      if (value === undefined) throw Object.assign(new Error('nope'), { name: 'ParameterNotFound' });
      return { value, type: 'String' };
    },
  });
  const leaf = run.grandchild ? 'Root~Child~Grand' : 'Root~Child';
  const params = Object.fromEntries(
    (result.paramsByCdkdName.get(leaf) ?? []).map((p) => [p.ParameterKey, p.ParameterValue])
  );
  return { params, skipped: result.intrinsicSkippedByCdkdName.get(leaf) ?? [], reads };
}

function rootWith(
  rowParameters: unknown,
  conditions: Record<string, unknown> = { IsProd: IS_PROD },
  parameters: Record<string, unknown> = { Stage: { Type: 'String' } }
): Record<string, unknown> {
  return {
    Parameters: parameters,
    Conditions: conditions,
    Resources: {
      Child: { Type: 'AWS::CloudFormation::Stack', Properties: { Parameters: rowParameters } },
    },
  };
}

const stage = (value: string): Parameter[] => [{ ParameterKey: 'Stage', ParameterValue: value }];

/** The class: every way a row's Parameters reads a condition, over every kind of input. */
const SHAPES: Record<string, { row: unknown; whenTrue: string; whenFalse: string }> = {
  'per-key Fn::If': {
    row: { Size: { 'Fn::If': ['IsProd', 'large', 'small'] } },
    whenTrue: 'large',
    whenFalse: 'small',
  },
  'Fn::If inside Fn::Join': {
    row: { Size: { 'Fn::Join': ['-', ['x', { 'Fn::If': ['IsProd', 'large', 'small'] }]] } },
    whenTrue: 'x-large',
    whenFalse: 'x-small',
  },
  'whole-block Fn::If': {
    row: { 'Fn::If': ['IsProd', { Size: 'large' }, { Size: 'small' }] },
    whenTrue: 'large',
    whenFalse: 'small',
  },
  'condition chained through {Condition}': {
    row: { Size: { 'Fn::If': ['Chained', 'large', 'small'] } },
    whenTrue: 'large',
    whenFalse: 'small',
  },
};

const INPUTS: Record<string, { parameters: Parameter[]; verdict: boolean | undefined }> = {
  prod: { parameters: stage('prod'), verdict: true },
  dev: { parameters: stage('dev'), verdict: false },
  'padded prod': { parameters: stage('  prod '), verdict: true },
  'a masked value': { parameters: stage('***'), verdict: undefined },
  'a dynamic reference': {
    parameters: stage('{{resolve:ssm:/app/stage}}'),
    verdict: undefined,
  },
  'no value at all': { parameters: [], verdict: undefined },
};

describe('export decides a nested row condition as the deploy did (go-to-k/cdkd#9477)', () => {
  for (const [shapeName, shape] of Object.entries(SHAPES)) {
    for (const [inputName, input] of Object.entries(INPUTS)) {
      it(`${shapeName}, Stage = ${inputName}`, async () => {
        const conditions = {
          IsProd: IS_PROD,
          Chained: { 'Fn::And': [{ Condition: 'IsProd' }, { 'Fn::Equals': ['a', 'a'] }] },
        };
        const got = await exportChild({
          rootTemplate: rootWith(shape.row, conditions),
          rootParameters: input.parameters,
        });
        if (input.verdict === undefined) {
          expect(got.params).toEqual({});
          expect(got.skipped).toEqual(['Size']);
        } else {
          expect(got.params).toEqual({ Size: input.verdict ? shape.whenTrue : shape.whenFalse });
          expect(got.skipped).toEqual([]);
        }
      });
    }
  }

  it('reads an SSM-typed parameter a condition the row reads compares, as the deploy reads it', async () => {
    const got = await exportChild({
      rootTemplate: rootWith(
        { Size: { 'Fn::If': ['IsProd', 'large', 'small'] } },
        { IsProd: IS_PROD },
        { Stage: { Type: 'AWS::SSM::Parameter::Value<String>' } }
      ),
      rootParameters: stage('/app/stage'),
      ssm: { '/app/stage': 'prod' },
    });
    expect(got.reads).toEqual(['/app/stage']);
    expect(got.params).toEqual({ Size: 'large' });
  });

  it('refuses, as for a row that names it, when that SSM parameter cannot be read', async () => {
    await expect(
      exportChild({
        rootTemplate: rootWith(
          { Size: { 'Fn::If': ['IsProd', 'large', 'small'] } },
          { IsProd: IS_PROD },
          { Stage: { Type: 'AWS::SSM::Parameter::Value<String>' } }
        ),
        rootParameters: stage('/app/missing'),
      })
    ).rejects.toThrow(/SSM-typed Parameter/);
  });

  it('reads no SSM parameter that neither the row nor a condition it reads names', async () => {
    const got = await exportChild({
      rootTemplate: rootWith(
        { Size: { 'Fn::If': ['IsProd', 'large', 'small'] } },
        { IsProd: IS_PROD, Other: { 'Fn::Equals': [{ Ref: 'Ami' }, 'x'] } },
        { Stage: { Type: 'String' }, Ami: { Type: 'AWS::SSM::Parameter::Value<String>' } }
      ),
      rootParameters: [...stage('prod'), { ParameterKey: 'Ami', ParameterValue: '/ami' }],
    });
    expect(got.reads).toEqual([]);
    expect(got.params).toEqual({ Size: 'large' });
  });

  it('skips a key whose condition is not in the template, or fails to evaluate', async () => {
    const got = await exportChild({
      rootTemplate: rootWith(
        {
          A: { 'Fn::If': ['Missing', 'a', 'b'] },
          B: { 'Fn::If': ['Broken', 'a', 'b'] },
          C: { 'Fn::If': ['IsProd', 'a', 'b'] },
        },
        { IsProd: IS_PROD, Broken: { 'Fn::Equals': [{ Ref: 'NotDeclared' }, 'x'] } }
      ),
      rootParameters: stage('prod'),
    });
    expect(got.params).toEqual({ C: 'a' });
    expect([...got.skipped].sort()).toEqual(['A', 'B']);
  });

  it('a condition on an undecidable one is undecidable too', async () => {
    const got = await exportChild({
      rootTemplate: rootWith(
        { Size: { 'Fn::If': ['Chained', 'large', 'small'] } },
        {
          IsProd: IS_PROD,
          Chained: { 'Fn::Or': [{ Condition: 'IsProd' }, { 'Fn::Equals': ['a', 'a'] }] },
        }
      ),
      rootParameters: stage('***'),
    });
    expect(got.skipped).toEqual(['Size']);
  });

  it('an undecidable condition in the branch not taken skips nothing', async () => {
    const got = await exportChild({
      rootTemplate: rootWith(
        { Size: { 'Fn::If': ['IsProd', 'large', { 'Fn::If': ['Missing', 'a', 'b'] }] } },
        { IsProd: IS_PROD }
      ),
      rootParameters: stage('prod'),
    });
    expect(got.params).toEqual({ Size: 'large' });
    expect(got.skipped).toEqual([]);
  });

  it('a list-typed parameter is compared as the list the deploy bound', async () => {
    const got = await exportChild({
      rootTemplate: rootWith(
        { Size: { 'Fn::If': ['IsProd', 'large', 'small'] } },
        { IsProd: { 'Fn::Equals': [{ 'Fn::Select': [1, { Ref: 'Stage' }] }, 'prod'] } },
        { Stage: { Type: 'CommaDelimitedList' } }
      ),
      rootParameters: stage('dev, prod'),
    });
    expect(got.params).toEqual({ Size: 'large' });
  });

  it('a grandchild row reads its own parent conditions over the values export passed that parent', async () => {
    const got = await exportChild({
      rootTemplate: rootWith({ Stage: { Ref: 'Stage' } }),
      rootParameters: stage('prod'),
      childTemplate: {
        Parameters: { Stage: { Type: 'String' } },
        Conditions: { IsProd: IS_PROD },
        Resources: {
          Grand: {
            Type: 'AWS::CloudFormation::Stack',
            Properties: { Parameters: { Size: { 'Fn::If': ['IsProd', 'large', 'small'] } } },
          },
        },
      },
      grandchild: true,
    });
    expect(got.params).toEqual({ Size: 'large' });
  });

  it('evaluates no condition for a row that reads none', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1', { cfnFallback: false });
    const spy = vi.spyOn(resolver, 'evaluateConditions');
    const got = await exportChild({
      rootTemplate: rootWith({ Size: { Ref: 'Stage' } }),
      rootParameters: stage('prod'),
      resolver,
    });
    expect(got.params).toEqual({ Size: 'prod' });
    expect(spy).not.toHaveBeenCalled();
  });

  describe('a NoEcho value inside a branch', () => {
    const noEcho = (masked: string): Run => ({
      rootTemplate: rootWith(
        { Pw: { 'Fn::If': ['IsProd', { Ref: 'Secret' }, 'plain'] } },
        { IsProd: IS_PROD },
        { Stage: { Type: 'String' }, Secret: { Type: 'String', NoEcho: true } }
      ),
      rootParameters: [{ ParameterKey: 'Secret', ParameterValue: masked }],
    });

    it('refuses a taken branch that reads a masked value', async () => {
      const run = noEcho('***');
      run.rootParameters.push(...stage('prod'));
      await expect(exportChild(run)).rejects.toMatchObject({
        code: 'EXPORT_MASKED_CHILD_PARAMETER',
      });
    });

    it('passes the other branch when the deploy did not take it', async () => {
      const run = noEcho('***');
      run.rootParameters.push(...stage('dev'));
      expect((await exportChild(run)).params).toEqual({ Pw: 'plain' });
    });

    it('passes the value the user gave for the taken branch', async () => {
      const run = noEcho('hunter2-9477');
      run.rootParameters.push(...stage('prod'));
      expect((await exportChild(run)).params).toEqual({ Pw: 'hunter2-9477' });
    });
  });

  describe('round-1 review cases', () => {
    const SECRET = 'Hunter2SuperSecretValue';

    it('masks a NoEcho value an ancestor passes to a parameter its child declares plain', async () => {
      for (const fn of [l.debug, l.info, l.warn, l.error]) fn.mockClear();
      const got = await exportChild({
        rootTemplate: rootWith(
          { S: { Ref: 'Secret' } },
          {},
          { Secret: { Type: 'String', NoEcho: true } }
        ),
        rootParameters: [{ ParameterKey: 'Secret', ParameterValue: SECRET }],
        childTemplate: {
          Parameters: { S: { Type: 'String' } },
          Mappings: { M: { other: { k: 'v' } } },
          Conditions: { C: { 'Fn::Equals': [{ 'Fn::FindInMap': ['M', { Ref: 'S' }, 'k'] }, 'v'] } },
          Resources: {
            Grand: {
              Type: 'AWS::CloudFormation::Stack',
              Properties: { Parameters: { X: { 'Fn::If': ['C', 'a', 'b'] }, Y: { Ref: 'S' } } },
            },
          },
        },
        grandchild: true,
      });
      expect(got.params).toEqual({ Y: SECRET });
      expect(got.skipped).toEqual(['X']);
      const logged = loggedText();
      expect(logged).toContain('Failed to evaluate condition');
      expect(logged).not.toContain(SECRET);
    });

    it('withholds the SSM key of a NoEcho parameter that only a condition reads', async () => {
      const err = await exportChild({
        rootTemplate: rootWith(
          { Size: { 'Fn::If': ['IsProd', 'large', 'small'] } },
          { IsProd: IS_PROD },
          { Stage: { Type: 'AWS::SSM::Parameter::Value<String>', NoEcho: true } }
        ),
        rootParameters: stage('/hidden/key-9477'),
      }).then(
        () => new Error('resolved'),
        (e: unknown) => e as Error
      );
      expect(err).toBeInstanceOf(Error);
      expect(err.message).toContain('<redacted>');
      expect(err.message).not.toContain('/hidden/key-9477');
    });

    it('skips, never guesses, a key whose Fn::If is nested past the walk depth', async () => {
      let value: unknown = { 'Fn::If': ['IsProd', 'large', 'small'] };
      for (let i = 0; i < 22; i++) value = { 'Fn::Join': ['', [value]] };
      const got = await exportChild({
        rootTemplate: rootWith({ Size: value }),
        rootParameters: stage('prod'),
      });
      expect(got.params).toEqual({});
      expect(got.skipped).toEqual(['Size']);
    });

    it('a decided whole block keeps its decided keys beside an undecided one, and still refuses a mask', async () => {
      const block = {
        'Fn::If': [
          'IsProd',
          { A: 'a', B: { 'Fn::If': ['Missing', 'x', 'y'] }, Pw: { Ref: 'Secret' } },
          { A: 'other' },
        ],
      };
      const params = {
        Stage: { Type: 'String' },
        Secret: { Type: 'String', NoEcho: true },
      };
      await expect(
        exportChild({
          rootTemplate: rootWith(block, { IsProd: IS_PROD }, params),
          rootParameters: [...stage('prod'), { ParameterKey: 'Secret', ParameterValue: '***' }],
        })
      ).rejects.toMatchObject({ code: 'EXPORT_MASKED_CHILD_PARAMETER' });
      const got = await exportChild({
        rootTemplate: rootWith(block, { IsProd: IS_PROD }, params),
        rootParameters: [...stage('prod'), { ParameterKey: 'Secret', ParameterValue: 'pw' }],
      });
      expect(got.params).toEqual({ A: 'a', Pw: 'pw' });
      expect(got.skipped).toEqual(['B']);
    });

    it('a list parameter read by both the condition and the branch is the same list', async () => {
      const got = await exportChild({
        rootTemplate: rootWith(
          { Size: { 'Fn::If': ['IsProd', { 'Fn::Select': [1, { Ref: 'Stage' }] }, 'small'] } },
          { IsProd: { 'Fn::Equals': [{ 'Fn::Select': [1, { Ref: 'Stage' }] }, 'prod'] } },
          { Stage: { Type: 'CommaDelimitedList' } }
        ),
        rootParameters: stage('dev, prod'),
      });
      expect(got.params).toEqual({ Size: 'prod' });
    });

    it('a key the grandparent row does not pass is decided on its Default', async () => {
      const got = await exportChild({
        rootTemplate: rootWith({}),
        rootParameters: [],
        childTemplate: {
          Parameters: { Stage: { Type: 'String', Default: 'prod' } },
          Conditions: { IsProd: IS_PROD },
          Resources: {
            Grand: {
              Type: 'AWS::CloudFormation::Stack',
              Properties: { Parameters: { Size: { 'Fn::If': ['IsProd', 'large', 'small'] } } },
            },
          },
        },
        grandchild: true,
      });
      expect(got.params).toEqual({ Size: 'large' });
    });

    it('a key the grandparent row skipped stays undecided, whatever its Default', async () => {
      const got = await exportChild({
        rootTemplate: rootWith({ Stage: { 'Fn::If': ['Missing', 'prod', 'dev'] } }),
        rootParameters: [],
        childTemplate: {
          Parameters: { Stage: { Type: 'String', Default: 'prod' } },
          Conditions: { IsProd: IS_PROD },
          Resources: {
            Grand: {
              Type: 'AWS::CloudFormation::Stack',
              Properties: { Parameters: { Size: { 'Fn::If': ['IsProd', 'large', 'small'] } } },
            },
          },
        },
        grandchild: true,
      });
      expect(got.skipped).toEqual(['Size']);
    });

    it('one refused condition leaves the others decided', async () => {
      const got = await exportChild({
        rootTemplate: rootWith(
          { A: { 'Fn::If': ['IsProd', 'a', 'b'] }, B: { 'Fn::If': ['Oob', 'x', 'y'] } },
          {
            IsProd: IS_PROD,
            Oob: { 'Fn::Equals': [{ 'Fn::Select': [5, ['only']] }, 'x'] },
          }
        ),
        rootParameters: stage('prod'),
      });
      expect(got.params).toEqual({ A: 'a' });
      expect(got.skipped).toEqual(['B']);
    });

    it('a Number parameter is compared as the text it was given', async () => {
      const got = await exportChild({
        rootTemplate: rootWith(
          { Size: { 'Fn::If': ['Is007', 'large', 'small'] } },
          { Is007: { 'Fn::And': [{ 'Fn::Equals': [{ Ref: 'N' }, '007'] }, { 'Fn::Equals': [{ Ref: 'D' }, '1.50'] }] } },
          { N: { Type: 'Number' }, D: { Type: 'Number' } }
        ),
        rootParameters: [
          { ParameterKey: 'N', ParameterValue: '007' },
          { ParameterKey: 'D', ParameterValue: '1.50' },
        ],
      });
      expect(got.params).toEqual({ Size: 'large' });
    });

    it('a pseudo parameter is decided', async () => {
      const got = await exportChild({
        rootTemplate: rootWith(
          { Size: { 'Fn::If': ['East', 'large', 'small'] } },
          { East: { 'Fn::Equals': [{ Ref: 'AWS::Region' }, 'us-east-1'] } }
        ),
        rootParameters: stage('prod'),
      });
      expect(got.params).toEqual({ Size: 'large' });
    });
  });
});
