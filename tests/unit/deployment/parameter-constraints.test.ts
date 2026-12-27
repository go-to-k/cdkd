import { describe, it, expect } from 'vite-plus/test';
import {
  parentSuppliedNumbers,
  rawParameterValues,
  refuseParameterConstraintViolations,
  ruleParameterValues,
} from '../../../src/deployment/parameter-constraints.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

/**
 * Parameter constraints, which CloudFormation checks before it touches any
 * resource and cdkd used to skip (issue #7438). Each refused case carries the
 * message CloudFormation's `ValidateTemplate` returned for the same default
 * (measured 2026-12-01); each passing case is one CloudFormation accepted.
 */

function templateWith(definition: Record<string, unknown>): CloudFormationTemplate {
  return { Parameters: { P: definition }, Resources: {} } as unknown as CloudFormationTemplate;
}

function verdict(definition: Record<string, unknown>, supplied?: Record<string, string>): string {
  const template = templateWith(definition);
  try {
    refuseParameterConstraintViolations(
      template,
      rawParameterValues(template, supplied),
      parentSuppliedNumbers(template, supplied)
    );
    return 'OK';
  } catch (error) {
    return (error as Error).message.split('. CloudFormation refuses')[0]!;
  }
}

describe('refuseParameterConstraintViolations', () => {
  it.each<[string, Record<string, unknown>, string]>([
    ['AllowedValues miss', { Type: 'String', Default: 'prod', AllowedValues: ['dev', 'stg'] }, "Parameter 'P' must be one of AllowedValues"],
    ['AllowedValues hit', { Type: 'String', Default: 'dev', AllowedValues: ['dev', 'stg'] }, 'OK'],
    ['String default 1 vs "1"', { Type: 'String', Default: 1, AllowedValues: ['1'] }, 'OK'],
    ['Number compared as the raw string', { Type: 'Number', Default: '5.0', AllowedValues: [5] }, "Parameter 'P' must be one of AllowedValues"],
    ['Number AllowedValues miss', { Type: 'Number', Default: '5', AllowedValues: [1, 2] }, "Parameter 'P' must be one of AllowedValues"],
    ['list member not allowed', { Type: 'CommaDelimitedList', Default: 'dev,prod', AllowedValues: ['dev', 'stg'] }, "Each value of parameter 'P' must be one of AllowedValues"],
    ['list members allowed', { Type: 'CommaDelimitedList', Default: 'dev, stg', AllowedValues: ['dev', 'stg'] }, 'OK'],
    ['list whole value allowed', { Type: 'CommaDelimitedList', Default: 'dev,stg', AllowedValues: ['dev,stg', 'x'] }, 'OK'],
    ['pattern is a full match', { Type: 'String', Default: 'abc1', AllowedPattern: '[a-z]+' }, "Parameter 'P' must match pattern [a-z]+"],
    ['pattern match', { Type: 'String', Default: 'abc', AllowedPattern: '[a-z]+' }, 'OK'],
    ['pattern with ConstraintDescription', { Type: 'String', Default: 'ABC', AllowedPattern: '[a-z]+', ConstraintDescription: 'lower only' }, 'Parameter P failed to satisfy constraint: lower only'],
    ['list pattern per member', { Type: 'CommaDelimitedList', Default: 'ab,c1', AllowedPattern: '[a-z]+' }, "Each value of parameter 'P' must match pattern [a-z]+"],
    ['AWS-specific type pattern', { Type: 'AWS::EC2::VPC::Id', Default: 'vpc-123', AllowedPattern: '^sg-.*' }, "Parameter 'P' must match pattern ^sg-.*"],
    ['SSM type judged on its key', { Type: 'AWS::SSM::Parameter::Value<String>', Default: '/x/y', AllowedValues: ['a'] }, "Parameter 'P' must be one of AllowedValues"],
    ['MaxLength', { Type: 'String', Default: 'abcdef', MaxLength: 3 }, "Parameter 'P' must contain at most 3 characters"],
    ['MinLength', { Type: 'String', Default: 'a', MinLength: 3 }, "Parameter 'P' must contain at least 3 characters"],
    ['empty default under MinLength', { Type: 'String', Default: '', MinLength: 1 }, "Parameter 'P' must contain at least 1 characters"],
    ['MaxLength on a list type', { Type: 'CommaDelimitedList', Default: 'ab,cd', MaxLength: 3 }, "Parameter 'P' MaxLength must be on a parameter of type String"],
    ['MinValue', { Type: 'Number', Default: 0, MinValue: 1 }, "Parameter 'P' must be a number not less than 1"],
    ['MaxValue on a string default', { Type: 'Number', Default: '50', MaxValue: 10 }, "Parameter 'P' must be a number not greater than 10"],
    ['List<Number> MinValue per member', { Type: 'List<Number>', Default: '5,0', MinValue: 1 }, "Parameter 'P' must be a number not less than 1"],
    ['Number in range', { Type: 'Number', Default: '5', MinValue: 1, MaxValue: 10 }, 'OK'],
    ['no Default and none supplied', { Type: 'String', AllowedValues: ['a'] }, 'OK'],
    ['empty list value', { Type: 'CommaDelimitedList', Default: '', AllowedValues: ['a'] }, "Each value of parameter 'P' must be one of AllowedValues"],
    ['empty list value under a pattern', { Type: 'CommaDelimitedList', Default: '', AllowedPattern: '[a-z]+' }, "Each value of parameter 'P' must match pattern [a-z]+"],
  ])('%s', (_name, definition, expected) => {
    expect(verdict(definition)).toBe(expected);
  });

  it('judges a value the parent supplied over the Default', () => {
    const definition = { Type: 'String', Default: 'dev', AllowedValues: ['dev'] };
    expect(verdict(definition, { P: 'prod' })).toBe("Parameter 'P' must be one of AllowedValues");
    expect(verdict({ ...definition, AllowedValues: ['dev', 'prod'] }, { P: 'prod' })).toBe('OK');
  });

  // A parent binds a `Number` parameter as a JS number, so `Ref` to a
  // `Default: "1.0"` reaches the child as "1" where CloudFormation passes
  // "1.0": a canonical number a parent supplied is judged by value only.
  it.each<[string, Record<string, unknown>, string, string]>([
    ['AllowedValues by numeric value', { Type: 'String', AllowedValues: ['1.0'] }, '1', 'OK'],
    ['AllowedValues miss by value', { Type: 'String', AllowedValues: ['1.0'] }, '2', "Parameter 'P' must be one of AllowedValues"],
    ['AllowedPattern not judged', { Type: 'String', AllowedPattern: '\\d+\\.\\d' }, '1', 'OK'],
    ['MinLength not judged', { Type: 'String', MinLength: 3 }, '8', 'OK'],
    ['MinValue still judged', { Type: 'Number', MinValue: 5 }, '1', "Parameter 'P' must be a number not less than 5"],
    ['a non-number keeps every check', { Type: 'String', AllowedPattern: '\\d+\\.\\d' }, 'x1', "Parameter 'P' must match pattern \\d+\\.\\d"],
    ['a non-canonical number keeps every check', { Type: 'String', AllowedValues: ['1.0'] }, '01', "Parameter 'P' must be one of AllowedValues"],
  ])('parent-supplied number: %s', (_name, definition, supplied, expected) => {
    expect(verdict(definition, { P: supplied })).toBe(expected);
  });

  it('a Default that is a canonical number is still judged by its spelling', () => {
    expect(verdict({ Type: 'String', Default: '1', AllowedValues: ['1.0'] })).toBe(
      "Parameter 'P' must be one of AllowedValues"
    );
  });

  it('never renders the value, and marks the refusal non-retryable', () => {
    const template = templateWith({ Type: 'String', Default: 'hunter2-plaintext', AllowedValues: ['a'], NoEcho: true });
    let error: unknown;
    try {
      refuseParameterConstraintViolations(template, rawParameterValues(template, undefined));
    } catch (e) {
      error = e;
    }
    expect((error as Error).message).not.toContain('hunter2-plaintext');
    expect(isMarkedNonRetryable(error)).toBe(true);
  });

  it('leaves a pattern JavaScript cannot compile unchecked rather than refusing', () => {
    expect(verdict({ Type: 'String', Default: 'abc', AllowedPattern: '[a-z]++(' })).toBe('OK');
  });
});

describe('ruleParameterValues', () => {
  it('hands a rule the raw string of a Number and List<Number>, the bound value otherwise', () => {
    const template = {
      Parameters: {
        Ver: { Type: 'Number', Default: '1.0' },
        Sizes: { Type: 'List<Number>', Default: '1.0, 2' },
        Env: { Type: 'String', Default: 'dev' },
      },
      Resources: {},
    } as unknown as CloudFormationTemplate;
    const raw = rawParameterValues(template, undefined);
    expect(ruleParameterValues(template, { Ver: 1, Sizes: [1, 2], Env: 'dev' }, raw)).toEqual({
      Ver: '1.0',
      Sizes: ['1.0', '2'],
      Env: 'dev',
    });
  });
});
