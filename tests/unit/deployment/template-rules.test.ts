import { describe, it, expect, vi } from 'vite-plus/test';
import {
  parametersReadByRules,
  refuseFailedTemplateRules,
} from '../../../src/deployment/template-rules.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';
import { SpellingUnknownNumber } from '../../../src/deployment/parameter-constraints.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

/**
 * The template `Rules` section, which CloudFormation evaluates before it
 * touches any resource and cdkd used to skip (issue #7438).
 */

const PSEUDO: Record<string, string> = { 'AWS::Region': 'us-east-1', 'AWS::AccountId': '123456789012' };
const resolvePseudo = vi.fn(async (name: string): Promise<unknown> =>
  name === 'AWS::NoValue' ? Symbol('AWS::NoValue') : PSEUDO[name]
);

function withRules(rules: Record<string, unknown>): CloudFormationTemplate {
  return { Resources: {}, Rules: rules } as unknown as CloudFormationTemplate;
}

function rule(assert: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...extra, Assertions: [{ Assert: assert, AssertDescription: 'guard says no' }] };
}

async function verdict(
  assert: unknown,
  parameters: Record<string, unknown> = {},
  extra: Record<string, unknown> = {}
): Promise<'pass' | string> {
  try {
    await refuseFailedTemplateRules(withRules({ Guard: rule(assert, extra) }), parameters, resolvePseudo);
    return 'pass';
  } catch (error) {
    return (error as Error).message;
  }
}

describe('refuseFailedTemplateRules', () => {
  it('refuses the measured repro: a region guard deployed to another region', async () => {
    const message = await verdict({ 'Fn::Contains': [['us-west-2'], { Ref: 'AWS::Region' }] });
    expect(message).toContain('Rule Guard: assertion error: guard says no');
    expect(resolvePseudo).toHaveBeenCalledWith('AWS::Region');
  });

  it('passes the same guard in its allowed region', async () => {
    expect(await verdict({ 'Fn::Contains': [['us-east-1', 'us-west-2'], { Ref: 'AWS::Region' }] })).toBe('pass');
  });

  it('marks the refusal non-retryable', async () => {
    const error = await refuseFailedTemplateRules(
      withRules({ Guard: rule({ 'Fn::Equals': ['a', 'b'] }) }),
      {},
      resolvePseudo
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(isMarkedNonRetryable(error)).toBe(true);
  });

  it.each([
    ['Fn::Equals true', { 'Fn::Equals': [{ Ref: 'Env' }, 'prod'] }, { Env: 'prod' }, 'pass'],
    ['Fn::Equals false', { 'Fn::Equals': [{ Ref: 'Env' }, 'prod'] }, { Env: 'dev' }, 'fail'],
    ['Fn::Not', { 'Fn::Not': [{ 'Fn::Equals': [{ Ref: 'Env' }, 'prod'] }] }, { Env: 'dev' }, 'pass'],
    [
      'Fn::And one false',
      { 'Fn::And': [{ 'Fn::Equals': ['a', 'a'] }, { 'Fn::Equals': ['a', 'b'] }] },
      {},
      'fail',
    ],
    [
      'Fn::Or one true',
      { 'Fn::Or': [{ 'Fn::Equals': ['a', 'b'] }, { 'Fn::Equals': ['a', 'a'] }] },
      {},
      'pass',
    ],
    ['Fn::Contains list param', { 'Fn::Contains': [{ Ref: 'Subnets' }, 'b'] }, { Subnets: ['a', 'b'] }, 'pass'],
    ['Fn::EachMemberEquals true', { 'Fn::EachMemberEquals': [{ Ref: 'L' }, 'x'] }, { L: ['x', 'x'] }, 'pass'],
    ['Fn::EachMemberEquals false', { 'Fn::EachMemberEquals': [{ Ref: 'L' }, 'x'] }, { L: ['x', 'y'] }, 'fail'],
    ['Fn::EachMemberIn true', { 'Fn::EachMemberIn': [{ Ref: 'L' }, ['x', 'y', 'z']] }, { L: ['x', 'y'] }, 'pass'],
    ['Fn::EachMemberIn false', { 'Fn::EachMemberIn': [{ Ref: 'L' }, ['x']] }, { L: ['x', 'y'] }, 'fail'],
    ['number parameter', { 'Fn::Equals': [{ Ref: 'N' }, '3'] }, { N: 3 }, 'pass'],
    ['raw number spelling', { 'Fn::Equals': [{ Ref: 'N' }, '1'] }, { N: '1.0' }, 'fail'],
    ['spelling-unknown number equals any spelling', { 'Fn::Contains': [['1.0', '2.0'], { Ref: 'N' }] }, { N: new SpellingUnknownNumber('1') }, 'pass'],
    ['spelling-unknown number still compares by value', { 'Fn::Equals': [{ Ref: 'N' }, '2.0'] }, { N: new SpellingUnknownNumber('1') }, 'fail'],
    ['spelling-unknown number never equals a non-number', { 'Fn::Equals': [{ Ref: 'N' }, ''] }, { N: new SpellingUnknownNumber('0') }, 'fail'],
    ['list param in EachMemberIn', { 'Fn::EachMemberIn': [{ Ref: 'L' }, ['a', 'b']] }, { L: ['a', 'b'] }, 'pass'],
    ['list param Equals literal list', { 'Fn::Equals': [{ Ref: 'L' }, ['a', 'b']] }, { L: ['a', 'b'] }, 'pass'],
  ])('%s', async (_name, assert, parameters, expected) => {
    const result = await verdict(assert, parameters);
    if (expected === 'pass') expect(result).toBe('pass');
    else expect(result).toContain('assertion error: guard says no');
  });

  it('skips a rule whose RuleCondition is false, and applies one whose RuleCondition is true', async () => {
    const assert = { 'Fn::Equals': [{ Ref: 'Size' }, 'small'] };
    const condition = { RuleCondition: { 'Fn::Equals': [{ Ref: 'Env' }, 'test'] } };
    expect(await verdict(assert, { Env: 'prod', Size: 'large' }, condition)).toBe('pass');
    expect(await verdict(assert, { Env: 'test', Size: 'large' }, condition)).toContain('assertion error');
  });

  it('names every failing rule, and falls back to "Assertion failed" without a description', async () => {
    const error = await refuseFailedTemplateRules(
      withRules({
        A: { Assertions: [{ Assert: { 'Fn::Equals': ['1', '2'] } }] },
        B: rule({ 'Fn::Equals': ['1', '2'] }),
        C: rule({ 'Fn::Equals': ['1', '1'] }),
      }),
      {},
      resolvePseudo
    ).catch((e: unknown) => (e as Error).message);
    expect(error).toContain('Rule A: assertion error: Assertion failed');
    expect(error).toContain('Rule B: assertion error: guard says no');
    expect(error).not.toContain('Rule C');
  });

  it.each([
    ['Fn::ValueOf', { 'Fn::Contains': [['vpc-1'], { 'Fn::ValueOf': ['Vpc', 'Tags'] }] }, 'cdkd does not evaluate Fn::ValueOf'],
    ['Fn::RefAll', { 'Fn::EachMemberIn': [{ Ref: 'L' }, { 'Fn::RefAll': 'AWS::EC2::VPC::Id' }] }, 'cdkd does not evaluate Fn::RefAll'],
    ['a Ref to a non-parameter', { 'Fn::Equals': [{ Ref: 'SomeResource' }, 'x'] }, 'names no parameter'],
    ['a non-rule function', { 'Fn::If': ['C', 'a', 'b'] }, 'is not a rule function'],
    ['a wrong arity', { 'Fn::Equals': ['a'] }, 'Fn::Equals takes 2 arguments'],
    ['a bare string', 'yes', 'a condition is not a rule function'],
    ['a scalar list operand', { 'Fn::EachMemberIn': [{ Ref: 'S' }, ['x', 'y']] }, 'cdkd cannot compare a list with a single value'],
    ['an unknown pseudo parameter', { 'Fn::Not': [{ 'Fn::Equals': [{ Ref: 'AWS::Partiton' }, 'aws-cn'] }] }, 'resolves to no value'],
    ['AWS::NoValue', { 'Fn::Not': [{ 'Fn::Equals': [{ Ref: 'AWS::NoValue' }, 'x'] }] }, 'resolves to no value'],
  ])('fails closed on %s', async (_name, assert, reason) => {
    const message = await verdict(assert, { L: ['x'], S: 'x,y' });
    expect(message).toContain('Rule Guard cannot be evaluated');
    expect(message).toContain(reason);
  });

  it('fails closed on a malformed operand even when another Fn::Or operand is true', async () => {
    const message = await verdict({ 'Fn::Or': [{ 'Fn::Equals': ['a', 'a'] }, { 'Fn::ValueOf': ['P', 'Tags'] }] });
    expect(message).toContain('cannot be evaluated');
  });

  it('fails closed on a rule without an Assertions list', async () => {
    await expect(
      refuseFailedTemplateRules(withRules({ Guard: { RuleCondition: true } }), {}, resolvePseudo)
    ).rejects.toThrow('its Assertions is not a list');
  });

  it("skips CDK's CheckBootstrapVersion, whose BootstrapVersion parameter cdkd leaves unresolved", async () => {
    const template = withRules({
      CheckBootstrapVersion: {
        Assertions: [
          {
            Assert: { 'Fn::Not': [{ 'Fn::Contains': [['1', '2'], { Ref: 'BootstrapVersion' }] }] },
            AssertDescription: "CDK bootstrap stack version 6 required. Please run 'cdk bootstrap'",
          },
        ],
      },
    });
    await expect(refuseFailedTemplateRules(template, {}, resolvePseudo)).resolves.toBeUndefined();
  });

  it('evaluates a rule that borrows the CheckBootstrapVersion name but reads anything else', async () => {
    const template = withRules({
      CheckBootstrapVersion: rule({ 'Fn::Contains': [['us-west-2'], { Ref: 'AWS::Region' }] }),
    });
    await expect(refuseFailedTemplateRules(template, {}, resolvePseudo)).rejects.toThrow(
      'Rule CheckBootstrapVersion: assertion error'
    );
  });

  it('never renders a parameter value', async () => {
    const message = await verdict({ 'Fn::Equals': [{ Ref: 'Secret' }, 'expected'] }, { Secret: 'hunter2-plaintext' });
    expect(message).toContain('assertion error');
    expect(message).not.toContain('hunter2-plaintext');
  });

  it('does nothing for a template without Rules', async () => {
    await expect(
      refuseFailedTemplateRules({ Resources: {} } as CloudFormationTemplate, {}, resolvePseudo)
    ).resolves.toBeUndefined();
  });
});

describe('parametersReadByRules', () => {
  it("lists the parameters user rules read, without CDK's bootstrap rule", () => {
    const template = withRules({
      Guard: rule({ 'Fn::Equals': [{ Ref: 'Stage' }, { Ref: 'AWS::Region' }] }),
      CheckBootstrapVersion: rule({ 'Fn::Not': [{ 'Fn::Contains': [['1'], { Ref: 'BootstrapVersion' }] }] }),
    });
    expect([...parametersReadByRules(template)].sort()).toEqual(['AWS::Region', 'Stage']);
  });
});
