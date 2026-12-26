/**
 * CloudFormation binds every parameter value, supplied or Default, of every type, with surrounding
 * spaces, tabs, CRs and LFs trimmed, and checks constraints and Rules against that text; other
 * Unicode spaces stay (go-to-k/cdkd#9406, measured with CREATE change sets). Generated over
 * paddings x types x routes: each route must see exactly what the unpadded value gives it.
 */
import { describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), setLevel: vi.fn() };
  return { getLogger: () => ({ ...fns, child: () => fns }) };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudFormation: {
      send: () =>
        Promise.reject(Object.assign(new Error('denied'), { name: 'AccessDeniedException' })),
    },
  }),
}));

import { IntrinsicFunctionResolver } from '../../../src/deployment/intrinsic-function-resolver.js';
import {
  rawParameterValues,
  refuseParameterConstraintViolations,
  ruleParameterValues,
} from '../../../src/deployment/parameter-constraints.js';
import { numberParameterText } from '../../../src/deployment/scalar-coerce.js';
import { coerceParameterTypedValue } from '../../../src/deployment/intrinsic-resolver/support.js';
import { boundParameterText } from '../../../src/utils/parameter-types.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import {
  conditionFingerprint,
  parentSuppliedValues,
} from '../../../src/deployment/condition-verdicts.js';
import { bindDefaultedParametersOneByOne } from '../../../src/cli/commands/scrub/cross-stack-pre-pass.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';

const TRIMMED = [' ', '  ', '\t', '\n', '\r\n', ' \t\n '];
// Measured: CloudFormation keeps these, so `Fn::Equals [!Ref P, x]` stays false.
const KEPT = [' ', '　', ' ', '\u0085', '​'];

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

describe('every parameter route binds the trimmed text (#9406)', () => {
  it('covers each type and padding', () => {
    expect(CASES.length).toBe(TYPES.length * TRIMMED.length * 3);
  });

  it.each(CASES)('$label: supplied and Default bind what the unpadded text binds', async (c) => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const template = templateOf({
      Given: { Type: c.type },
      Fallback: { Type: c.type, Default: c.padded },
    });
    const bound = await resolver.resolveParameters(template, { Given: c.padded });
    const expected = coerceParameterTypedValue(c.text, c.type);
    expect(bound['Given']).toEqual(expected);
    expect(bound['Fallback']).toEqual(expected);
  });

  it.each(CASES)('$label: constraints, Rules and Number texts read the trimmed text', (c) => {
    const template = templateOf({
      Given: { Type: c.type },
      Fallback: { Type: c.type, Default: c.padded },
    });
    const raw = rawParameterValues(template, { Given: c.padded });
    expect(raw.get('Given')).toBe(c.text);
    expect(raw.get('Fallback')).toBe(c.text);
    const rules = ruleParameterValues(template, {}, raw);
    if (c.type === 'Number') {
      expect(rules['Given']).toBe(c.text);
      expect(numberParameterText(template, { Given: c.padded }).get('Given')).toBe(c.text);
      expect(numberParameterText(template, undefined).get('Fallback')).toBe(c.text);
    }
  });

  it.each(KEPT)('%j: a Unicode space CloudFormation keeps stays in the value', async (space) => {
    expect(boundParameterText(`${space}x${space}`)).toBe(`${space}x${space}`);
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const bound = await resolver.resolveParameters(templateOf({ P: { Type: 'String' } }), {
      P: `${space}x`,
    });
    expect(bound['P']).toBe(`${space}x`);
  });

  it('keeps inner whitespace and binds a whitespace-only value as empty', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const bound = await resolver.resolveParameters(
      templateOf({ P: { Type: 'String' }, Q: { Type: 'String', Default: ' \t ' } }),
      { P: '  x \n y  ' }
    );
    expect(bound['P']).toBe('x \n y');
    expect(bound['Q']).toBe('');
  });
});

describe('Conditions see the trimmed value (#9406)', () => {
  it.each(PADDINGS)('$name: Fn::Equals on a padded supplied value and Default is true', async (p) => {
    const template = {
      Parameters: {
        Env: { Type: 'String' },
        Stage: { Type: 'String', Default: p.pad('prod') },
        Count: { Type: 'Number', Default: p.pad('01') },
      },
      Conditions: {
        IsProd: { 'Fn::Equals': [{ Ref: 'Env' }, 'prod'] },
        StageProd: { 'Fn::Equals': [{ Ref: 'Stage' }, 'prod'] },
        CountText: { 'Fn::Equals': [{ 'Fn::Join': ['', [{ Ref: 'Count' }]] }, '01'] },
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
    expect({ ...conditions }).toEqual({ IsProd: true, StageProd: true, CountText: true });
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
  });

  it('refuses a padded value whose trimmed text is too short', () => {
    expect(refusal({ P: { Type: 'String', MinLength: 5 } }, { P: '  ab  ' })).toContain(
      'at least 5 characters'
    );
  });
});

describe('SSM-typed parameters (#9406)', () => {
  it('reads the trimmed name and binds the trimmed value', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const read = vi
      .spyOn(resolver, 'resolveSSMParameter')
      .mockResolvedValue({ value: '  v  ', type: 'String' });
    const template = {
      Parameters: { S: { Type: 'AWS::SSM::Parameter::Value<String>', Default: '  /app/p \n' } },
      Resources: { T: { Type: 'AWS::SNS::Topic', Properties: { DisplayName: { Ref: 'S' } } } },
    } as unknown as CloudFormationTemplate;
    const bound = await resolver.resolveParameters(template);
    expect(read).toHaveBeenCalledWith('/app/p');
    expect(bound['S']).toBe('v');
  });
});

describe('a stack deployed with a padded value (#9406)', () => {
  it('redeploys the trimmed value as an UPDATE, as CloudFormation never held the padding', async () => {
    const template = {
      Parameters: { Env: { Type: 'String', Default: ' prod ' } },
      Resources: { T: { Type: 'AWS::SNS::Topic', Properties: { DisplayName: { Ref: 'Env' } } } },
    } as unknown as CloudFormationTemplate;
    const state = {
      version: 10,
      stackName: 's',
      region: 'us-east-1',
      resources: {
        T: { physicalId: 'p', resourceType: 'AWS::SNS::Topic', properties: { DisplayName: ' prod ' } },
      },
      outputs: {},
      lastModified: 0,
    } as unknown as StackState;
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const parameters = await resolver.resolveParameters(template);
    const changes = await new DiffCalculator().calculateDiff(state, template, (value) =>
      resolver.resolve(value, { template, resources: {}, parameters })
    );
    const change = changes.get('T')!;
    expect(change.changeType).toBe('UPDATE');
    expect(change.propertyChanges?.map((p) => [p.path, p.oldValue, p.newValue])).toEqual([
      ['DisplayName', ' prod ', 'prod'],
    ]);
  });
});

describe('the side readers of a parameter text (#9406)', () => {
  const template = {
    Parameters: { Env: { Type: 'String', Default: 'prod' } },
    Conditions: { IsProd: { 'Fn::Equals': [{ Ref: 'Env' }, 'prod'] } },
    Resources: {},
  } as unknown as CloudFormationTemplate;

  it.each(PADDINGS)('$name: a recorded condition verdict fingerprints the bound text', (p) => {
    const of = (value: string) =>
      conditionFingerprint(template, 'IsProd', () => ({ kind: 'value', value }))?.fingerprint;
    expect(of(p.pad('prod'))).toBeDefined();
    expect(of(p.pad('prod'))).toBe(of('prod'));
  });

  it.each(PADDINGS)('$name: a value a parent passes equal to the Default once trimmed is not its own', (p) => {
    expect([...parentSuppliedValues(template, { Env: p.pad('prod') }, new Set())]).toEqual([]);
    expect([...parentSuppliedValues(template, { Env: p.pad('dev') }, new Set())]).toEqual(['Env']);
  });

  it('scrub leaves a whitespace-only Default unbound, as an empty one', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const bound = await bindDefaultedParametersOneByOne(
      resolver,
      templateOf({ Blank: { Type: 'String', Default: ' \t\n' }, Set: { Type: 'String', Default: ' a ' } }),
      'Stack',
      { debug: () => undefined }
    );
    expect({ ...bound }).toEqual({ Set: 'a' });
  });
});
