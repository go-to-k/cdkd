/**
 * go-to-k/cdkd#8950: `Fn::GetAtt: [Src, {Ref: Param}]`. CloudFormation accepts
 * a `Ref` to a non-list parameter as the attribute name and rejects every other
 * intrinsic (measured 2026-12-23).
 */
import { describe, it, expect } from 'vite-plus/test';
import {
  bindGetAttAttributeNames,
  invalidGetAttAttributeNames,
} from '../../../src/analyzer/getatt-attribute-names.js';
import { extractGetAttRefs } from '../../../src/analyzer/diff-calculator/in-place-promotion.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

const template = (name: unknown, parameter: Record<string, unknown> = { Type: 'String' }) =>
  ({
    Parameters: { Attr: parameter },
    Resources: {
      Src: { Type: 'AWS::SSM::Parameter', Properties: { Type: 'String', Value: 'v' } },
      Reader: {
        Type: 'AWS::SNS::Topic',
        Properties: { DisplayName: { 'Fn::Join': ['', ['a', { 'Fn::GetAtt': ['Src', name] }]] } },
      },
    },
    Outputs: { O: { Value: { 'Fn::GetAtt': ['Src', name] } } },
  }) as unknown as CloudFormationTemplate;
const REF = { Ref: 'Attr' };
const readsOf = (t: CloudFormationTemplate) => [
  extractGetAttRefs(t.Resources['Reader']!.Properties),
  extractGetAttRefs(t.Outputs!['O']!.Value),
];
const PLAIN = new Map([['Src', new Set(['Value'])]]);

describe('bindGetAttAttributeNames (#8950)', () => {
  it('turns the parameter into a plain read, in resources and outputs, without mutating', () => {
    const source = template(REF);
    const before = structuredClone(source);
    const bound = bindGetAttAttributeNames(source, { Attr: 'Value' });
    expect(readsOf(bound)).toEqual([PLAIN, PLAIN]);
    expect(source).toEqual(before);
    expect(bound.Resources['Src']).toBe(source.Resources['Src']);
  });

  it('returns the same template when no attribute name is a parameter', () => {
    const source = template('Value');
    expect(bindGetAttAttributeNames(source, { Attr: 'Arn' })).toBe(source);
  });

  it.each([
    ['a NoEcho parameter', { Type: 'String', NoEcho: true }, { Attr: 'Value' }, []],
    ['a withheld parameter', { Type: 'String' }, { Attr: 'Value' }, ['Attr']],
    ['an unbound parameter', { Type: 'String' }, {}, []],
    ['a dynamic reference', { Type: 'String' }, { Attr: '{{resolve:ssm:/x}}' }, []],
  ])('leaves %s alone', (_label, parameter, values, withheld) => {
    const source = template(REF, parameter);
    expect(bindGetAttAttributeNames(source, values, new Set(withheld))).toBe(source);
  });
});

describe('invalidGetAttAttributeNames (#8950)', () => {
  it.each([
    ['a literal', 'Value', undefined],
    ['a String parameter', REF, { Type: 'String' }],
    ['a NoEcho parameter', REF, { Type: 'String', NoEcho: true }],
    ['a Number parameter', REF, { Type: 'Number' }],
    ['an SSM parameter value', REF, { Type: 'AWS::SSM::Parameter::Value<String>' }],
    ['a pseudo parameter', { Ref: 'AWS::Region' }, undefined],
  ])('accepts %s, as CloudFormation does', (_label, name, parameter) => {
    expect(invalidGetAttAttributeNames(template(name, parameter))).toEqual([]);
  });

  it.each([
    ['Fn::Join', { 'Fn::Join': ['', ['Val', 'ue']] }, undefined],
    ['Fn::Sub', { 'Fn::Sub': '${Attr}' }, undefined],
    ['Fn::If', { 'Fn::If': ['C', 'Value', 'Type'] }, undefined],
    ['a Ref to a resource', { Ref: 'Src' }, undefined],
    ['a list parameter', REF, { Type: 'CommaDelimitedList' }],
  ])('refuses %s, as CloudFormation does', (_label, name, parameter) => {
    const refusals = invalidGetAttAttributeNames(template(name, parameter));
    expect(refusals).toHaveLength(1);
    expect(refusals[0]).toContain('Src');
  });
});
