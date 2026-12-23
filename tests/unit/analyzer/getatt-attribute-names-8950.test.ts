/**
 * go-to-k/cdkd#8950: `Fn::GetAtt: [Src, {Ref: Param}]`. CloudFormation accepts
 * a `Ref` to a non-list parameter as the attribute name and rejects every other
 * intrinsic (measured 2026-12-23).
 */
import { describe, it, expect } from 'vite-plus/test';
import {
  invalidGetAttAttributeNames,
  plannableNameParameter,
} from '../../../src/analyzer/getatt-attribute-names.js';
import { siblingMovedValueReader } from '../../../src/analyzer/diff-calculator/sibling-moved-attrs.js';
import { TemplateParser } from '../../../src/analyzer/template-parser.js';
import type { ResourceChange, StackState } from '../../../src/types/state.js';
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
    ['an SSM list value', REF, { Type: 'AWS::SSM::Parameter::Value<List<String>>' }],
  ])('refuses %s, as CloudFormation does', (_label, name, parameter) => {
    const refusals = invalidGetAttAttributeNames(template(name, parameter));
    expect(refusals).toHaveLength(1);
    expect(refusals[0]).toContain('Src');
  });

  it('refuses one that only an output holds', () => {
    const source = template({ 'Fn::Sub': 'Value' });
    delete source.Resources['Reader'];
    expect(invalidGetAttAttributeNames(source)).toHaveLength(1);
  });
});

describe('plannableNameParameter (#8950)', () => {
  it.each([
    ['an ordinary parameter', REF, { Type: 'String' }, [], 'Attr'],
    ['a NoEcho parameter', REF, { Type: 'String', NoEcho: 'true' }, [], undefined],
    ['a parameter fed a NoEcho value', REF, { Type: 'String' }, ['Attr'], undefined],
    ['an undeclared name', { Ref: 'AWS::Region' }, { Type: 'String' }, [], undefined],
  ])('answers for %s', (_label, name, parameter, withheld, expected) => {
    expect(plannableNameParameter(name, template(name, parameter), new Set(withheld))).toBe(expected);
  });
});

describe('other readers of an attribute name (#8950)', () => {
  it('collects the parameter as a reference, so an SSM parameter value is fetched', () => {
    const refs = new TemplateParser().extractReferences({ 'Fn::GetAtt': ['Src', REF] });
    expect([...refs].sort()).toEqual(['Attr', 'Src']);
  });

  it('counts a computed read of an owner that a sibling moves', () => {
    const TG = 'AWS::ElasticLoadBalancingV2::TargetGroup';
    const LISTENER = 'AWS::ElasticLoadBalancingV2::Listener';
    const desired = {
      Resources: {
        Tg: { Type: TG, Properties: {} },
        L: {
          Type: LISTENER,
          Properties: { DefaultActions: [{ Type: 'forward', TargetGroupArn: { Ref: 'Tg' } }] },
        },
      },
    } as unknown as CloudFormationTemplate;
    const changes = new Map([
      ['L', { logicalId: 'L', changeType: 'CREATE', resourceType: LISTENER } as ResourceChange],
    ]);
    const state = { resources: {} } as unknown as StackState;
    const reads = siblingMovedValueReader(changes, desired, state);
    expect(reads({ 'Fn::GetAtt': ['Tg', 'LoadBalancerArns'] })).toBe(true);
    expect(reads({ 'Fn::GetAtt': ['Tg', REF] })).toBe(true);
    expect(reads({ 'Fn::GetAtt': ['Tg', 'TargetGroupName'] })).toBe(false);
  });
});
