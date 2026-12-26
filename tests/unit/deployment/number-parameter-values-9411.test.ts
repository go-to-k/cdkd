import { describe, it, expect } from 'vite-plus/test';
import {
  isCloudFormationNumber,
  parentSuppliedNumbers,
  rawParameterValues,
  refuseParameterConstraintViolations,
} from '../../../src/deployment/parameter-constraints.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

/**
 * go-to-k/cdkd#9411: CloudFormation refuses a Number / List<Number> value that is not a number
 * (its parse is Java's `new BigDecimal`), and judges a declared Default even when a value is
 * supplied. Every spelling below was sent to a CREATE change set in us-east-1.
 */
const ACCEPTED = [
  '0', '7', '-0', '+1', '.5', '5.', '-.5', '00012', '1e3', '1E3', '1.5e+2', '5.e3', '1e400',
  '1e2147483647', '1e+0000000000005', '٣', '1e٣', '１', ' 3 ',
];
const REFUSED = [
  '', ' ', 'abc', 'true', '0x10', '0b1', '0o7', 'Infinity', 'NaN', '1d', '1f', '1e', '.e3',
  '1_000', '1 2', '1.2.3', '1e9999999999', '1e2147483648', '1e-2147483648', '\u{1D7D9}',
  '1e\u{1D7D9}',
];

function template(parameters: Record<string, Record<string, unknown>>): CloudFormationTemplate {
  return { Parameters: parameters, Resources: {} } as unknown as CloudFormationTemplate;
}

function verdict(
  parameters: Record<string, Record<string, unknown>>,
  supplied?: Record<string, string>
): string {
  const t = template(parameters);
  try {
    refuseParameterConstraintViolations(
      t,
      rawParameterValues(t, supplied),
      parentSuppliedNumbers(t, supplied)
    );
    return 'OK';
  } catch (error) {
    return (error as Error).message.split('. CloudFormation refuses')[0]!;
  }
}

type Route = (text: string) => string;
const NUMBER = "Parameter 'P' must be a number";
const LIST = "Parameter 'P' must be a list of numbers";
const ROUTES: [string, Route, string][] = [
  ['Number Default', (v) => verdict({ P: { Type: 'Number', Default: v } }), NUMBER],
  ['Number supplied', (v) => verdict({ P: { Type: 'Number' } }, { P: v }), NUMBER],
  ['Number supplied over a valid Default', (v) => verdict({ P: { Type: 'Number', Default: '1' } }, { P: v }), NUMBER],
  ['Number Default under a supplied value', (v) => verdict({ P: { Type: 'Number', Default: v } }, { P: '1' }), NUMBER],
  ['List<Number> Default member', (v) => verdict({ P: { Type: 'List<Number>', Default: `1,${v}` } }), LIST],
  ['List<Number> supplied member', (v) => verdict({ P: { Type: 'List<Number>' } }, { P: `${v},2` }), LIST],
  ['List<Number> Default under a supplied value', (v) => verdict({ P: { Type: 'List<Number>', Default: v } }, { P: '1' }), LIST],
];

describe('a Number value CloudFormation cannot parse is refused on every route (#9411)', () => {
  for (const [route, run, message] of ROUTES) {
    it.each(ACCEPTED)(`${route}: accepts %j`, (text) => expect(run(text)).toBe('OK'));
    it.each(REFUSED)(`${route}: refuses %j`, (text) => expect(run(text)).toBe(message));
  }

  it('parses as CloudFormation does, independent of the route', () => {
    for (const text of ACCEPTED) expect(isCloudFormationNumber(text.trim())).toBe(true);
    for (const text of REFUSED) expect(isCloudFormationNumber(text.trim())).toBe(false);
  });

  it.each<[string, Record<string, unknown>, string | undefined, string]>([
    ['an empty list member', { Type: 'List<Number>' }, '1,', LIST],
    ['a member padded by a no-break space', { Type: 'List<Number>' }, '1, 2', LIST],
    ['a member padded by a tab', { Type: 'List<Number>' }, '1,\t2', 'OK'],
    ['AllowedValues judged before the number', { Type: 'Number', AllowedValues: ['1'] }, 'abc', "Parameter 'P' must be one of AllowedValues"],
    ['an allowed non-number is still no number', { Type: 'Number', AllowedValues: ['abc'] }, 'abc', NUMBER],
    ['the number judged before MinValue', { Type: 'Number', MinValue: 5 }, 'abc', NUMBER],
    ['ConstraintDescription replaces the message', { Type: 'List<Number>', ConstraintDescription: 'num only' }, '1,a', 'Parameter P failed to satisfy constraint: num only'],
    ['the Default judged before the value', { Type: 'Number', Default: '1', MinValue: 5 }, 'abc', "Parameter 'P' must be a number not less than 5"],
    ['a Default outside AllowedValues', { Type: 'String', Default: 'prod', AllowedValues: ['dev'] }, 'dev', "Parameter 'P' must be one of AllowedValues"],
    ['a Default under MinLength', { Type: 'String', Default: 'a', MinLength: 5 }, 'abcdef', "Parameter 'P' must contain at least 5 characters"],
    ['an SSM path Default outside its pattern', { Type: 'AWS::SSM::Parameter::Value<String>', Default: '/y', AllowedPattern: '/x.*' }, '/xx', "Parameter 'P' must match pattern /x.*"],
    ['a JSON boolean Default', { Type: 'Number', Default: true }, undefined, NUMBER],
    ['a Unicode digit within MinValue', { Type: 'Number', Default: '٣', MinValue: 1 }, '5', 'OK'],
    ['a Unicode digit over MaxValue', { Type: 'List<Number>', MaxValue: 2 }, '1,٣', "Parameter 'P' must be a number not greater than 2"],
    ['a number past the double range over MaxValue', { Type: 'Number', MaxValue: 2 }, '1e400', "Parameter 'P' must be a number not greater than 2"],
    ['a parent number matching a Unicode-digit AllowedValues entry', { Type: 'String', AllowedValues: ['٣'] }, '3', 'OK'],
  ])('%s', (_name, definition, supplied, expected) => {
    expect(verdict({ P: definition }, supplied === undefined ? undefined : { P: supplied })).toBe(expected);
  });

  it.each<[string, Record<string, unknown>, string]>([
    ['AllowedPattern on Number', { Type: 'Number', Default: '1', AllowedPattern: '.*' }, "Parameter 'P' AllowedPattern must be on a parameter of type String or CommaDelimitedList"],
    ['AllowedPattern on List<Number>', { Type: 'List<Number>', Default: '1', AllowedPattern: '.*' }, "Parameter 'P' AllowedPattern must be on a parameter of type String or CommaDelimitedList"],
    ['MinValue on String', { Type: 'String', Default: '5', MinValue: 1 }, "Parameter 'P' MinValue must be on a parameter of type Number"],
    ['MaxValue on String', { Type: 'String', Default: '5', MaxValue: 1 }, "Parameter 'P' MaxValue must be on a parameter of type Number"],
    ['MinValue on CommaDelimitedList', { Type: 'CommaDelimitedList', Default: '5', MinValue: 1 }, "Parameter 'P' MinValue must be on a parameter of type Number"],
    ['MinValue on an AWS-specific type', { Type: 'AWS::EC2::VPC::Id', Default: '5', MinValue: 1 }, "Parameter 'P' MinValue must be on a parameter of type Number"],
    ['MinValue on an SSM type', { Type: 'AWS::SSM::Parameter::Value<String>', Default: '/x', MinValue: 1 }, "Parameter 'P' MinValue must be on a parameter of type Number"],
    ['MinLength on List<Number>', { Type: 'List<Number>', Default: '5', MinLength: 1 }, "Parameter 'P' MinLength must be on a parameter of type String"],
    ['MinLength on Number, whatever the value', { Type: 'Number', Default: 'abc', MinLength: 1 }, "Parameter 'P' MinLength must be on a parameter of type String"],
    ['AllowedPattern on List<String> applies', { Type: 'List<String>', Default: '1', AllowedPattern: '.*' }, 'OK'],
    ['MinValue on List<Number> applies', { Type: 'List<Number>', Default: '5,6', MinValue: 1, MaxValue: 9 }, 'OK'],
    ['AllowedPattern on Number with no value bound', { Type: 'Number', AllowedPattern: '.*' }, "Parameter 'P' AllowedPattern must be on a parameter of type String or CommaDelimitedList"],
    ['MinValue on String with no value bound', { Type: 'String', MinValue: 1 }, "Parameter 'P' MinValue must be on a parameter of type Number"],
  ])('a constraint on a type it does not apply to: %s', (_name, definition, expected) => {
    expect(verdict({ P: definition })).toBe(expected);
  });

  it('never renders a NoEcho value or Default in the refusal', () => {
    const secret = 'hunter2-not-a-number';
    expect(verdict({ P: { Type: 'Number', NoEcho: true, Default: secret } })).toBe(NUMBER);
    expect(verdict({ P: { Type: 'List<Number>', NoEcho: true } }, { P: `1,${secret}` })).toBe(LIST);
    expect(verdict({ P: { Type: 'Number', NoEcho: true, Default: '1' } }, { P: secret })).toBe(NUMBER);
  });

  it('a parent-supplied JS number stays a number', () => {
    expect(verdict({ P: { Type: 'Number', Default: '2' } }, { P: 1 as unknown as string })).toBe('OK');
  });
});
