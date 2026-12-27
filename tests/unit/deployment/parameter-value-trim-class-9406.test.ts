/**
 * CloudFormation decides Conditions, Rules, constraints and an SSM-typed parameter's lookup over a
 * parameter value, supplied or Default, of every type, with surrounding spaces, tabs, CRs and LFs
 * trimmed; other Unicode spaces stay (go-to-k/cdkd#9406, measured with CREATE change sets). cdkd
 * decides those the same way, while a resource property still receives the value as given.
 * Generated over paddings x types x routes.
 */
import { describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), setLevel: vi.fn() };
  return { getLogger: () => ({ ...fns, child: () => fns }) };
});

import { IntrinsicFunctionResolver } from '../../../src/deployment/intrinsic-function-resolver.js';
import {
  parentSuppliedNumbers,
  rawParameterValues,
  refuseParameterConstraintViolations,
  ruleParameterValues,
} from '../../../src/deployment/parameter-constraints.js';
import { coerceParameterTypedValue } from '../../../src/deployment/intrinsic-resolver/support.js';
import { boundParameterText } from '../../../src/utils/parameter-types.js';
import { ssmFedParameters } from '../../../src/analyzer/run-ssm-writes.js';
import { refuseFailedTemplateRules } from '../../../src/deployment/template-rules.js';
import { conditionFingerprint } from '../../../src/deployment/condition-verdicts.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

const TRIMMED = [' ', '  ', '\t', '\n', '\r\n', ' \t\n '];
// Measured: CloudFormation keeps these, so `Fn::Equals [!Ref P, x]` stays false.
const KEPT = [0x00a0, 0x3000, 0x2003, 0x0085, 0x200b].map((code) => String.fromCharCode(code));

const TYPES: ReadonlyArray<[type: string, text: string]> = [
  ['String', 'x y'],
  ['Number', '01'],
  ['CommaDelimitedList', 'a , b'],
  ['List<Number>', '1, 2'],
  ['AWS::EC2::VPC::Id', 'vpc-1'],
];

const PADDINGS = TRIMMED.flatMap((pad) => [
  { name: `lead ${JSON.stringify(pad)}`, pad: (t: string) => `${pad}${t}` },
  { name: `trail ${JSON.stringify(pad)}`, pad: (t: string) => `${t}${pad}` },
  { name: `both ${JSON.stringify(pad)}`, pad: (t: string) => `${pad}${t}${pad}` },
]);

const CASES = TYPES.flatMap(([type, text]) =>
  PADDINGS.map((p) => ({ label: `${type} ${p.name}`, type, text, padded: p.pad(text) }))
);

const templateOf = (parameters: Record<string, unknown>): CloudFormationTemplate =>
  ({ Parameters: parameters, Resources: {} }) as unknown as CloudFormationTemplate;

describe('what CloudFormation decides reads the trimmed text (#9406)', () => {
  it('covers each type and padding', () => {
    expect(CASES.length).toBe(TYPES.length * TRIMMED.length * 3);
  });

  it.each(CASES)('$label: constraints and Rules read the trimmed text', (c) => {
    const template = templateOf({
      Given: { Type: c.type },
      Fallback: { Type: c.type, Default: c.padded },
    });
    const raw = rawParameterValues(template, { Given: c.padded });
    expect(raw.get('Given')).toBe(c.text);
    expect(raw.get('Fallback')).toBe(c.text);
    const bound = { Given: coerceParameterTypedValue(c.padded, c.type) };
    const rules = ruleParameterValues(template, bound, raw);
    if (c.type === 'Number') expect(rules['Given']).toBe(c.text);
    else if (typeof bound.Given === 'string') expect(rules['Given']).toBe(c.text);
  });

  it.each(CASES)('$label: a property still binds the value as given', async (c) => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const template = templateOf({
      Given: { Type: c.type },
      Fallback: { Type: c.type, Default: c.padded },
    });
    const bound = await resolver.resolveParameters(template, { Given: c.padded });
    const asGiven = coerceParameterTypedValue(c.padded, c.type);
    expect(bound['Given']).toEqual(asGiven);
    expect(bound['Fallback']).toEqual(asGiven);
  });

  it.each(KEPT)('%j: a Unicode space CloudFormation keeps stays in the value', (space) => {
    expect(boundParameterText(`${space}x${space}`)).toBe(`${space}x${space}`);
  });
});

describe('Conditions see the trimmed value (#9406)', () => {
  it.each(PADDINGS)('$name: Fn::Equals on a padded supplied value and Default is true', async (p) => {
    const template = {
      Parameters: {
        Env: { Type: 'String' },
        Stage: { Type: 'String', Default: p.pad('prod') },
        Count: { Type: 'Number', Default: p.pad('01') },
        Secret: { Type: 'String', NoEcho: true, Default: p.pad('s3cret-value') },
      },
      Conditions: {
        IsProd: { 'Fn::Equals': [{ Ref: 'Env' }, 'prod'] },
        StageProd: { 'Fn::Equals': [{ Ref: 'Stage' }, 'prod'] },
        CountText: { 'Fn::Equals': [{ 'Fn::Join': ['', [{ Ref: 'Count' }]] }, '01'] },
        SecretSet: { 'Fn::Equals': [{ Ref: 'Secret' }, 's3cret-value'] },
        Inner: { 'Fn::Equals': [{ 'Fn::Join': ['-', ['a', { Ref: 'Stage' }]] }, 'a-prod'] },
      },
      Resources: {},
    } as unknown as CloudFormationTemplate;
    const supplied = { Env: p.pad('prod') };
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const parameters = await resolver.resolveParameters(template, supplied);
    const conditions = await resolver.evaluateConditions({
      template,
      resources: {},
      parameters,
      suppliedParameterTexts: supplied,
    });
    expect({ ...conditions }).toEqual({
      IsProd: true,
      StageProd: true,
      CountText: true,
      SecretSet: true,
      Inner: true,
    });
    // A property receives the trimmed text too (#9422).
    expect(parameters['Stage']).toBe('prod');
  });

  it('a Unicode space CloudFormation keeps still decides a condition false', async () => {
    const nbsp = String.fromCharCode(0x00a0);
    const template = {
      Parameters: { Env: { Type: 'String', Default: `${nbsp}prod` } },
      Conditions: { IsProd: { 'Fn::Equals': [{ Ref: 'Env' }, 'prod'] } },
      Resources: {},
    } as unknown as CloudFormationTemplate;
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const parameters = await resolver.resolveParameters(template);
    expect({
      ...(await resolver.evaluateConditions({ template, resources: {}, parameters })),
    }).toEqual({ IsProd: false });
  });

  it.each(PADDINGS)('$name: a recorded condition verdict fingerprints the trimmed text', (p) => {
    const template = {
      Parameters: { Env: { Type: 'String', Default: 'prod' } },
      Conditions: { IsProd: { 'Fn::Equals': [{ Ref: 'Env' }, 'prod'] } },
      Resources: {},
    } as unknown as CloudFormationTemplate;
    const of = (value: string) =>
      conditionFingerprint(template, 'IsProd', () => ({ kind: 'value', value }))?.fingerprint;
    expect(of(p.pad('prod'))).toBeDefined();
    expect(of(p.pad('prod'))).toBe(of('prod'));
  });
});

describe('constraints judge the trimmed text, as CloudFormation does (#9406)', () => {
  const refusal = (parameters: Record<string, unknown>, supplied?: Record<string, string>) => {
    const template = templateOf(parameters);
    try {
      refuseParameterConstraintViolations(template, rawParameterValues(template, supplied));
      return undefined;
    } catch (error) {
      return (error as Error).message;
    }
  };

  it('accepts padded values CloudFormation accepts', () => {
    expect(refusal({ P: { Type: 'String', AllowedValues: ['prod'] } }, { P: ' prod ' })).toBe(
      undefined
    );
    expect(refusal({ P: { Type: 'String', MaxLength: 3 } }, { P: ' abc ' })).toBe(undefined);
    expect(refusal({ P: { Type: 'String', AllowedPattern: '[a-z]+' } }, { P: ' abc ' })).toBe(
      undefined
    );
    expect(refusal({ P: { Type: 'Number', MinValue: 5, MaxValue: 7 } }, { P: ' 6 ' })).toBe(
      undefined
    );
    expect(
      refusal({ P: { Type: 'CommaDelimitedList', AllowedValues: ['a', 'b'] } }, { P: ' a , b ' })
    ).toBe(undefined);
    expect(refusal({ P: { Type: 'String', Default: ' prod ', AllowedValues: ['prod'] } })).toBe(
      undefined
    );
    expect(refusal({ P: { Type: 'String', Default: ' abc ', MaxLength: 3 } })).toBe(undefined);
    expect(refusal({ P: { Type: 'String', AllowedValues: [' prod '] } }, { P: 'prod' })).toBe(
      undefined
    );
    expect(
      refusal({ L: { Type: 'CommaDelimitedList', Default: [' a', 'b\n'], AllowedValues: ['a', 'b'] } })
    ).toBe(undefined);
  });

  it('checks a padded text a parent passes to a String parameter, though it trims to a number', () => {
    const template = templateOf({ P: { Type: 'String', MinLength: 4 } });
    const supplied = { P: ' 1 ' };
    expect([...parentSuppliedNumbers(template, supplied)]).toEqual([]);
    expect(() =>
      refuseParameterConstraintViolations(template, rawParameterValues(template, supplied))
    ).toThrow(/at least 4 characters/);
  });

  it('refuses a padded value whose trimmed text is too short', () => {
    expect(refusal({ P: { Type: 'String', MinLength: 5 } }, { P: '  ab  ' })).toContain(
      'at least 5 characters'
    );
  });

  it.each(PADDINGS)('$name: a Rules assertion compares the trimmed value', async (p) => {
    const template = {
      Parameters: { P: { Type: 'String' }, N: { Type: 'Number', Default: p.pad('01') } },
      Rules: {
        R: {
          Assertions: [
            { Assert: { 'Fn::Equals': [{ Ref: 'P' }, 'x'] }, AssertDescription: 'P is x' },
            { Assert: { 'Fn::Equals': [{ Ref: 'N' }, '01'] }, AssertDescription: 'N is 01' },
          ],
        },
      },
      Resources: {},
    } as unknown as CloudFormationTemplate;
    const supplied = { P: p.pad('x') };
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const bound = await resolver.resolveParameters(template, supplied);
    const values = ruleParameterValues(template, bound, rawParameterValues(template, supplied));
    await expect(
      refuseFailedTemplateRules(template, values, () => Promise.resolve(undefined))
    ).resolves.toBeUndefined();
  });
});

describe('SSM-typed parameters (#9406)', () => {
  it('looks up the trimmed name, and binds the value SSM returns as given', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const read = vi
      .spyOn(resolver, 'resolveSSMParameter')
      .mockResolvedValue({ value: 'v', type: 'String' });
    const template = {
      Parameters: { S: { Type: 'AWS::SSM::Parameter::Value<String>', Default: '  /app/p \n' } },
      Resources: { T: { Type: 'AWS::SNS::Topic', Properties: { DisplayName: { Ref: 'S' } } } },
    } as unknown as CloudFormationTemplate;
    expect((await resolver.resolveParameters(template))['S']).toBe('v');
    expect(read).toHaveBeenCalledWith('/app/p');
  });

  it.each(PADDINGS)('$name: the SSM write preview looks up the trimmed path', (p) => {
    const seen: string[] = [];
    const template = templateOf({
      S: { Type: 'AWS::SSM::Parameter::Value<String>', Default: p.pad('/app/p') },
    });
    const { previewed } = ssmFedParameters(template, undefined, (path) => {
      seen.push(path);
      return path === '/app/p' ? ({ kind: 'unknown' } as never) : undefined;
    });
    expect(seen).toEqual(['/app/p']);
    expect([...previewed]).toEqual(['S']);
  });
});
