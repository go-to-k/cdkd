/**
 * go-to-k/cdkd#7896: a template scalar is sent in its schema's type, as
 * CloudFormation sends it, and a value CloudFormation refuses is refused.
 *
 * The `MEASURED` rows are CloudFormation's own outcomes for each spelling,
 * one throwaway `AWS::CloudWatch::Alarm` stack per row (us-east-1,
 * 2026-12-09; the PR body has the commands): `accepts` rows name the value the
 * alarm held afterwards (`describe-alarms`), `refuses` rows failed the stack.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  NOT_COERCED,
  buildScalarRefusalLine,
  cfnNumberText,
  coerceSchemaScalars,
  scalarTypeTreeFor,
  validateScalarTypes,
  type ScalarTypeTree,
} from '../../../src/provisioning/schema-scalar-coerce.js';

const ALARM = 'AWS::CloudWatch::Alarm';

type Row = { member: string; input: unknown } & (
  | { outcome: 'accepts'; sent: unknown }
  | { outcome: 'refuses' }
);

const MEASURED: readonly Row[] = [
  // string <- number / boolean
  { member: 'AlarmDescription', input: 123, outcome: 'accepts', sent: '123' },
  { member: 'AlarmDescription', input: 1.5, outcome: 'accepts', sent: '1.5' },
  { member: 'AlarmDescription', input: -0.5, outcome: 'accepts', sent: '-0.5' },
  { member: 'AlarmDescription', input: 0, outcome: 'accepts', sent: '0' },
  { member: 'AlarmDescription', input: true, outcome: 'accepts', sent: 'true' },
  // integer <- string
  { member: 'EvaluationPeriods', input: '2', outcome: 'accepts', sent: 2 },
  { member: 'EvaluationPeriods', input: '02', outcome: 'accepts', sent: 2 },
  { member: 'EvaluationPeriods', input: '+2', outcome: 'accepts', sent: 2 },
  { member: 'EvaluationPeriods', input: 'abc', outcome: 'refuses' },
  { member: 'EvaluationPeriods', input: '2.5', outcome: 'refuses' },
  { member: 'EvaluationPeriods', input: '2.0', outcome: 'refuses' },
  { member: 'EvaluationPeriods', input: '2e0', outcome: 'refuses' },
  { member: 'EvaluationPeriods', input: ' 2', outcome: 'refuses' },
  { member: 'EvaluationPeriods', input: 2.5, outcome: 'refuses' },
  { member: 'EvaluationPeriods', input: true, outcome: 'refuses' },
  // number <- string
  { member: 'Threshold', input: '5.5', outcome: 'accepts', sent: 5.5 },
  { member: 'Threshold', input: '7', outcome: 'accepts', sent: 7 },
  { member: 'Threshold', input: '-3', outcome: 'accepts', sent: -3 },
  { member: 'Threshold', input: '1e1', outcome: 'accepts', sent: 10 },
  { member: 'Threshold', input: '.5', outcome: 'accepts', sent: 0.5 },
  { member: 'Threshold', input: '5.', outcome: 'accepts', sent: 5 },
  { member: 'Threshold', input: '+1.5', outcome: 'accepts', sent: 1.5 },
  { member: 'Threshold', input: 'abc', outcome: 'refuses' },
  { member: 'Threshold', input: ' 5', outcome: 'refuses' },
  { member: 'Threshold', input: 'NaN', outcome: 'refuses' },
  { member: 'Threshold', input: 'Infinity', outcome: 'refuses' },
  { member: 'Threshold', input: '0x10', outcome: 'refuses' },
  // boolean <- string / number
  { member: 'ActionsEnabled', input: 'false', outcome: 'accepts', sent: false },
  { member: 'ActionsEnabled', input: 'FALSE', outcome: 'accepts', sent: false },
  { member: 'ActionsEnabled', input: 'False', outcome: 'accepts', sent: false },
  { member: 'ActionsEnabled', input: 'yes', outcome: 'refuses' },
  { member: 'ActionsEnabled', input: '0', outcome: 'refuses' },
  { member: 'ActionsEnabled', input: ' true', outcome: 'refuses' },
  { member: 'ActionsEnabled', input: 0, outcome: 'refuses' },
];

describe('schema scalar coercion matches CloudFormation (go-to-k/cdkd#7896)', () => {
  it('the shipped table types the measured alarm members', async () => {
    const tree = await scalarTypeTreeFor(ALARM);
    expect(tree).toMatchObject({
      AlarmDescription: 's',
      EvaluationPeriods: 'i',
      Threshold: 'n',
      ActionsEnabled: 'b',
      Dimensions: { '[]': { Value: 's' } },
    });
  });

  for (const row of MEASURED) {
    it(`${row.member}: ${JSON.stringify(row.input)} ${row.outcome}`, async () => {
      const input = { [row.member]: row.input };
      const result = await coerceSchemaScalars(ALARM, input);
      if (row.outcome === 'accepts') {
        expect(result.refusals).toEqual([]);
        expect(result.properties[row.member]).toStrictEqual(row.sent);
      } else {
        expect(result.refusals).toHaveLength(1);
        expect(result.refusals[0]).toMatchObject({ resourceType: ALARM, path: row.member });
        expect(result.properties[row.member]).toBe(row.input);
      }
      expect(input[row.member]).toBe(row.input); // never mutated
    });
  }

  it('converts a member of an array element (Dimensions[].Value measured: 42 -> "42")', async () => {
    const result = await coerceSchemaScalars(ALARM, {
      Dimensions: [
        { Name: 'QueueName', Value: 42 },
        { Name: 'Other', Value: 'x' },
      ],
    });
    expect(result.properties).toEqual({
      Dimensions: [
        { Name: 'QueueName', Value: '42' },
        { Name: 'Other', Value: 'x' },
      ],
    });
    expect(result.coerced).toEqual(['Dimensions[0].Value']);
  });

  it('converts the issue’s WAFv2 member (Rules[].Action.Monetize.PriceMultiplier: 2)', async () => {
    const rules = [{ Name: 'r', Priority: '1', Action: { Monetize: { PriceMultiplier: 2 } } }];
    const result = await coerceSchemaScalars('AWS::WAFv2::WebACL', { Rules: rules });
    expect(result.refusals).toEqual([]);
    expect(result.properties).toEqual({
      Rules: [{ Name: 'r', Priority: 1, Action: { Monetize: { PriceMultiplier: '2' } } }],
    });
  });

  it('returns the bag by identity when every scalar already has its type', async () => {
    const input = { AlarmDescription: 'd', EvaluationPeriods: 2, Threshold: 5, Dimensions: [] };
    const result = await coerceSchemaScalars(ALARM, input);
    expect(result.properties).toBe(input);
    expect(result.coerced).toEqual([]);
  });

  it('leaves an intrinsic, a {{resolve:}} string and a container untouched', async () => {
    const input = {
      AlarmDescription: { 'Fn::Join': ['', [1, 2]] },
      EvaluationPeriods: '{{resolve:ssm:/periods}}',
      Threshold: { Ref: 'T' },
      ActionsEnabled: ['true'],
      Dimensions: [{ 'Fn::If': ['C', { Value: 1 }, { Ref: 'AWS::NoValue' }] }],
    };
    const result = await coerceSchemaScalars(ALARM, input);
    expect(result.properties).toBe(input);
    expect(result.refusals).toEqual([]);
  });

  it('leaves a type or key the table does not know untouched', async () => {
    const custom = { ServiceToken: 1, Anything: '2' };
    expect((await coerceSchemaScalars('Custom::Thing', custom)).properties).toBe(custom);
    const unknownKey = { NotAMember: 5, constructor: 5, toString: true };
    expect((await coerceSchemaScalars(ALARM, unknownKey)).properties).toBe(unknownKey);
  });

  it('skips the keys the caller names (a secret may have served them)', async () => {
    const input = { EvaluationPeriods: '3', Threshold: '4' };
    const result = await coerceSchemaScalars(ALARM, input, {
      skipKeys: new Set(['EvaluationPeriods']),
    });
    expect(result.properties).toEqual({ EvaluationPeriods: '3', Threshold: 4 });
  });

  it('does not convert a NOT_COERCED path', async () => {
    expect(NOT_COERCED.get('AWS::S3::Bucket')).toBeDefined();
    const input = {
      LifecycleConfiguration: { Rules: [{ Status: 'Enabled', ObjectSizeGreaterThan: 1000 }] },
    };
    const result = await coerceSchemaScalars('AWS::S3::Bucket', input);
    expect(result.properties).toBe(input);
    expect(result.refusals).toEqual([]);
  });

  it('refuses a number cdkd cannot render as CloudFormation would, saying so', async () => {
    for (const value of [1e21, 1e-7, 2 ** 53 + 2]) {
      const result = await coerceSchemaScalars(ALARM, { AlarmDescription: value });
      expect(result.refusals).toEqual([
        {
          resourceType: ALARM,
          path: 'AlarmDescription',
          expected: 'String',
          found: Number.isInteger(value) ? 'Integer' : 'Number',
          reason: 'unreproducible-text',
        },
      ]);
      const line = buildScalarRefusalLine('A', result.refusals[0]!);
      expect(line).toContain('CloudFormation accepts it');
      expect(line).toContain('quoted string');
    }
    // Digits beyond 2^53 on an integer AND a number member: refused alike,
    // never sent rounded (the number member used to round silently).
    for (const [member, expected] of [
      ['EvaluationPeriods', 'Integer'],
      ['Threshold', 'Number'],
    ] as const) {
      const big = await coerceSchemaScalars(ALARM, { [member]: '9007199254740993' });
      expect(big.refusals[0]).toMatchObject({ expected, found: 'String', reason: 'beyond-2^53' });
      expect(buildScalarRefusalLine('A', big.refusals[0]!)).toContain(
        'CloudFormation accepts it, but cdkd cannot send a number beyond 2^53 exactly'
      );
    }
    // "1e400" overflows; what CloudFormation does is not measured: refused, saying so.
    const overflow = await coerceSchemaScalars(ALARM, { Threshold: '1e400' });
    expect(overflow.refusals[0]).toMatchObject({ reason: 'overflow-unmeasured' });
    expect(buildScalarRefusalLine('A', overflow.refusals[0]!)).toContain('not measured');
    // A plain decimal beyond 2^53 is no integer text: converted (CloudFormation's
    // own number is a double too).
    expect((await coerceSchemaScalars(ALARM, { Threshold: '9007199254740993.5' })).refusals).toEqual([]);
    expect(cfnNumberText(1e7 - 0.5)).toBe('9999999.5');
    expect(cfnNumberText(0.001)).toBe('0.001');
    expect(cfnNumberText(Number.NaN)).toBeUndefined();
  });

  it('a refusal line names the member, both types, never the value', async () => {
    const result = await coerceSchemaScalars(ALARM, { EvaluationPeriods: 'hunter2-secret' });
    const line = buildScalarRefusalLine('MyAlarm', result.refusals[0]!);
    expect(line).toBe(
      `  - MyAlarm (${ALARM}): #/EvaluationPeriods: expected type: Integer, found: String (CloudFormation refuses it too)`
    );
    expect(line).not.toContain('hunter2');
  });

  it('uses a tree the caller passes (array of arrays, nested members)', async () => {
    const tree: ScalarTypeTree = { Grid: { '[]': { '[]': 'i' } }, Box: { Flag: 'b' } };
    const result = await coerceSchemaScalars(
      'Test::Type',
      { Grid: [['1', 2], ['3']], Box: { Flag: 'TRUE' } },
      { tree }
    );
    expect(result.properties).toEqual({ Grid: [[1, 2], [3]], Box: { Flag: true } });
    expect(result.coerced).toEqual(['Grid[0][0]', 'Grid[1][0]', 'Box.Flag']);
  });
});

describe('validateScalarTypes: the pre-flight over template literals', () => {
  it('refuses every CloudFormation-refused literal in ONE error, values withheld', async () => {
    await expect(
      validateScalarTypes([
        { logicalId: 'A', resourceType: ALARM, properties: { EvaluationPeriods: 'abc' } },
        { logicalId: 'B', resourceType: ALARM, properties: { ActionsEnabled: 'yes' } },
        { logicalId: 'C', resourceType: ALARM, properties: { EvaluationPeriods: '2' } },
      ])
    ).rejects.toThrow(
      new RegExp(
        `#/EvaluationPeriods: expected type: Integer, found: String \\(CloudFormation refuses it too\\)\\n` +
          `  - B \\(${ALARM}\\): #/ActionsEnabled: expected type: Boolean, found: String \\(CloudFormation refuses it too\\)\\n`
      )
    );
    await expect(
      validateScalarTypes([
        { logicalId: 'A', resourceType: ALARM, properties: { EvaluationPeriods: 'abc' } },
      ])
    ).rejects.not.toThrow(/abc/);
  });

  it('passes convertible literals, intrinsics and an absent bag', async () => {
    await expect(
      validateScalarTypes([
        { logicalId: 'A', resourceType: ALARM, properties: { EvaluationPeriods: '2' } },
        { logicalId: 'B', resourceType: ALARM, properties: { EvaluationPeriods: { Ref: 'P' } } },
        { logicalId: 'C', resourceType: ALARM, properties: undefined },
      ])
    ).resolves.toBeUndefined();
  });
});

describe('the deploy pre-flight runs the scalar check', () => {
  it('validateAndBuildGraph refuses a refused literal before the DAG is built', async () => {
    const { validateAndBuildGraph } = await import(
      '../../../src/deployment/deploy-engine/deploy-flow/validate.js'
    );
    const buildGraph = vi.fn();
    const engine = {
      providerRegistry: {
        validateResourceTypes: vi.fn(),
        validateResourceProperties: vi.fn(),
        getAllowedUnsupportedProperties: () => new Set<string>(),
      },
      logger: { debug: vi.fn() },
      dagBuilder: { buildGraph, getExecutionLevels: vi.fn(() => []) },
      options: {},
      noEchoRun: { noEchoConditions: undefined },
    };
    const run = (periods: unknown) =>
      validateAndBuildGraph(engine as never, {
        currentState: { resources: {} } as never,
        effectiveTemplate: {
          Resources: {
            A: {
              Type: ALARM,
              Properties: {
                AlarmName: 'a',
                ComparisonOperator: 'GreaterThanThreshold',
                EvaluationPeriods: periods,
              },
            },
          },
        } as never,
      });
    await expect(run('abc')).rejects.toThrow(
      /A \(AWS::CloudWatch::Alarm\): #\/EvaluationPeriods: expected type: Integer, found: String/
    );
    expect(buildGraph).not.toHaveBeenCalled();
    await expect(run('2')).resolves.toBeDefined();
  });
});

describe('a Ref to a Number parameter, through the real resolver', () => {
  it('resolves to a number, passes the pre-flight, and is sent as the string the schema wants', async () => {
    const { IntrinsicFunctionResolver } = await import(
      '../../../src/deployment/intrinsic-function-resolver.js'
    );
    const template = {
      Parameters: { Mult: { Type: 'Number', Default: '2' } },
      Resources: {},
    };
    const resolver = new IntrinsicFunctionResolver('us-east-1', { cfnFallback: false });
    const parameters = await resolver.resolveParameters(template as never);
    expect(parameters['Mult']).toBe(2);
    const declared = {
      Rules: [{ Name: 'r', Priority: 1, Action: { Monetize: { PriceMultiplier: { Ref: 'Mult' } } } }],
    };
    await expect(
      validateScalarTypes([
        { logicalId: 'Acl', resourceType: 'AWS::WAFv2::WebACL', properties: declared },
      ])
    ).resolves.toBeUndefined();
    const resolved = (await resolver.resolve(structuredClone(declared), {
      template: template as never,
      resources: {},
      parameters,
    } as never)) as Record<string, unknown>;
    const { properties } = await coerceSchemaScalars('AWS::WAFv2::WebACL', resolved);
    expect(properties).toEqual({
      Rules: [{ Name: 'r', Priority: 1, Action: { Monetize: { PriceMultiplier: '2' } } }],
    });
  });
});

describe('the documented divergences, named', () => {
  it('a whole number goes out as its digits on a string member', async () => {
    // CloudFormation: "2.0" (measured), "1.5E7" and "-0"/"0" (unmeasured).
    for (const [value, sent] of [
      [2.0, '2'],
      [1.5e7, '15000000'],
      [-0, '0'],
    ] as const) {
      const result = await coerceSchemaScalars(ALARM, { AlarmDescription: value });
      expect(result.properties['AlarmDescription']).toBe(sent);
    }
  });
});

describe('a Ref to a Number parameter on a string member sends the parameter TEXT', () => {
  const text = new Map([
    ['Code', '007'],
    ['Ratio', '2.0'],
    ['Tiny', '1e-4'],
  ]);
  it.each([
    ['Code', 7, '007'],
    ['Ratio', 2, '2.0'],
    ['Tiny', 0.0001, '1e-4'],
  ] as const)('Ref %s (resolved %s) is sent as %s, nothing refused', async (name, resolved, sent) => {
    const result = await coerceSchemaScalars(
      ALARM,
      { AlarmDescription: resolved, Dimensions: [{ Name: 'n', Value: resolved }] },
      {
        numberParameters: {
          template: { AlarmDescription: { Ref: name }, Dimensions: [{ Name: 'n', Value: { Ref: name } }] },
          text,
        },
      }
    );
    expect(result.refusals).toEqual([]);
    expect(result.properties).toEqual({
      AlarmDescription: sent,
      Dimensions: [{ Name: 'n', Value: sent }],
    });
  });

  it('only a bare Ref to a named Number parameter, and only on a string member', async () => {
    const result = await coerceSchemaScalars(
      ALARM,
      // An integer member keeps the parsed number; a Ref to an unknown
      // parameter and an element whose list length moved keep the plain rule.
      { EvaluationPeriods: 7, AlarmDescription: 7, Dimensions: [{ Name: 'n', Value: 7 }] },
      {
        numberParameters: {
          template: {
            EvaluationPeriods: { Ref: 'Code' },
            AlarmDescription: { Ref: 'Other' },
            // Two elements against one resolved: no pairing is trusted.
            Dimensions: [{ Name: 'n', Value: { Ref: 'Code' } }, { Name: 'e', Value: 'y' }],
          },
          text,
        },
      }
    );
    expect(result.properties).toEqual({
      EvaluationPeriods: 7,
      AlarmDescription: '7',
      Dimensions: [{ Name: 'n', Value: '7' }],
    });
  });
});

describe('the refusal lead says what each arm is', () => {
  it('names cdkd, not CloudFormation, as the one that cannot send', async () => {
    await expect(
      validateScalarTypes([{ logicalId: 'A', resourceType: ALARM, properties: { AlarmDescription: 1e21 } }])
    ).rejects.toThrow(
      /^Properties validation failed: the following resources declare a scalar cdkd cannot send in its resource type's schema type:\n.*CloudFormation accepts it/
    );
  });
});

describe('Number parameter text through Fn::If and dropped list elements', () => {
  const text = new Map([
    ['Tiny', '0.0001'],
    ['Code', '007'],
  ]);
  it('reads an Fn::If as the branch its known condition selected', async () => {
    const template = {
      AlarmDescription: { 'Fn::If': ['Small', { Ref: 'Tiny' }, 'x'] },
      Dimensions: [
        { 'Fn::If': ['Drop', { Ref: 'AWS::NoValue' }, { Name: 'a', Value: 'b' }] },
        { Name: 'n', Value: { Ref: 'Code' } },
      ],
    };
    const result = await coerceSchemaScalars(
      ALARM,
      // The resolver dropped the first element (Drop = true).
      { AlarmDescription: 0.0001, Dimensions: [{ Name: 'n', Value: 7 }] },
      { numberParameters: { template, text, conditions: { Small: true, Drop: true } } }
    );
    expect(result.refusals).toEqual([]);
    expect(result.properties).toEqual({
      AlarmDescription: '0.0001',
      Dimensions: [{ Name: 'n', Value: '007' }],
    });
  });

  it('pairs nothing behind an unknown condition (the plain rule applies)', async () => {
    const result = await coerceSchemaScalars(
      ALARM,
      { AlarmDescription: 7 },
      {
        numberParameters: {
          template: { AlarmDescription: { 'Fn::If': ['Unknown', { Ref: 'Code' }, 'x'] } },
          text,
          conditions: {},
        },
      }
    );
    expect(result.properties).toEqual({ AlarmDescription: '7' });
  });
});

describe('a nested stack row passes a Number parameter to its child as the parent text', () => {
  it('Parameters values that are a Ref to a Number parameter keep the text', async () => {
    const { convertScalars } = await import('../../../src/deployment/scalar-coerce.js');
    const result = await convertScalars(
      'AWS::CloudFormation::Stack',
      { TemplateURL: 'u', Parameters: { Port: 7, Name: 'x', Other: 3 } },
      {
        numberParameters: {
          template: {
            TemplateURL: 'u',
            Parameters: { Port: { Ref: 'Code' }, Name: 'x', Other: 3 },
          },
          text: new Map([['Code', '007']]),
        },
      }
    );
    expect(result.properties['Parameters']).toEqual({ Port: '007', Name: 'x', Other: '3' });
  });

  it('a record an older cdkd wrote with the number reads as the text the child received', async () => {
    const { convertScalars } = await import('../../../src/deployment/scalar-coerce.js');
    const recorded = await convertScalars('AWS::CloudFormation::Stack', {
      TemplateURL: 'u',
      Parameters: { Port: 7, Flag: true, Name: 'x' },
    });
    const desired = await convertScalars(
      'AWS::CloudFormation::Stack',
      { TemplateURL: 'u', Parameters: { Port: 7, Flag: true, Name: 'x' } },
      {
        numberParameters: {
          template: { TemplateURL: 'u', Parameters: { Port: { Ref: 'Code' }, Flag: true, Name: 'x' } },
          text: new Map([['Code', '7']]),
        },
      }
    );
    expect(recorded.properties).toEqual(desired.properties);
    expect(recorded.properties['Parameters']).toEqual({ Port: '7', Flag: 'true', Name: 'x' });
  });
});

describe('a key a secret served is left exactly as resolved', () => {
  it('even a NoEcho Number parameter on a string member keeps its resolved number', async () => {
    const result = await coerceSchemaScalars(
      ALARM,
      { AlarmDescription: 123456, EvaluationPeriods: '3' },
      {
        skipKeys: new Set(['AlarmDescription']),
        numberParameters: {
          template: { AlarmDescription: { Ref: 'Big' }, EvaluationPeriods: '3' },
          text: new Map([['Big', '123456']]),
        },
      }
    );
    // The echo matchers compare the resolved value itself; the sibling converts.
    expect(result.properties).toEqual({ AlarmDescription: 123456, EvaluationPeriods: 3 });
  });
});

describe('a nested stack row beside a secret-served parameter', () => {
  it('still reads every Parameters scalar as text, the Ref-to-Number one as its parameter text', async () => {
    const { convertScalars } = await import('../../../src/deployment/scalar-coerce.js');
    const needles = new Map([['123456', '***']]);
    const result = await convertScalars(
      'AWS::CloudFormation::Stack',
      { TemplateURL: 'u', Parameters: { Secret: 123456, Count: 7 } },
      {
        secretCorpora: [needles],
        numberParameters: {
          template: { TemplateURL: 'u', Parameters: { Secret: { Ref: 'S' }, Count: { Ref: 'Code' } } },
          text: new Map([['Code', '007']]),
        },
      }
    );
    expect(result.properties['Parameters']).toEqual({ Secret: '123456', Count: '007' });
  });
});

