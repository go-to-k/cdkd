import { describe, it, expect } from 'vite-plus/test';
import {
  importedExportNames,
  inferCrossStackDepsByStack,
  inferCrossStackStackDeps,
  staticCrossStackName,
  type CrossStackNameScope,
} from '../../../src/analyzer/cross-stack-deps.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

const scope = (over: Partial<CrossStackNameScope> = {}): CrossStackNameScope => ({
  stackName: 'Producer',
  region: 'us-east-1',
  template: {
    Resources: {},
    Parameters: {
      Env: { Type: 'String', Default: 'dev' },
      Port: { Type: 'Number', Default: 8080 },
      NoDefault: { Type: 'String' },
      FromSsm: { Type: 'AWS::SSM::Parameter::Value<String>', Default: '/app/env' },
      List: { Type: 'CommaDelimitedList', Default: 'a,b' },
      Padded: { Type: 'Number', Default: '05' },
      Decimal: { Type: 'Number', Default: '1.0' },
      NotANumber: { Type: 'Number', Default: 'abc' },
      Dynamic: { Type: 'String', Default: '{{resolve:ssm:/name}}' },
    },
  } as unknown as CloudFormationTemplate,
  ...over,
});

describe('staticCrossStackName: the name an export or import takes at deploy (go-to-k/cdkd#9250)', () => {
  it.each<[string, unknown, string | undefined]>([
    ['a literal', 'Producer-QueueArn', 'Producer-QueueArn'],
    ['Fn::Sub over AWS::StackName', { 'Fn::Sub': '${AWS::StackName}-QueueArn' }, 'Producer-QueueArn'],
    ['Fn::Sub over a String parameter default', { 'Fn::Sub': '${Env}-QueueArn' }, 'dev-QueueArn'],
    ['Fn::Sub over a Number parameter default', { 'Fn::Sub': 'p${Port}' }, 'p8080'],
    ['Fn::Sub over a Number default written with a leading zero', { 'Fn::Sub': 'p${Padded}' }, 'p5'],
    ['Fn::Sub over a Number default written as a decimal', { 'Fn::Sub': 'p${Decimal}' }, 'p1'],
    ['Fn::Sub over a Number default that is not a number', { 'Fn::Sub': 'p${NotANumber}' }, undefined],
    ['Fn::Sub over region and partition', { 'Fn::Sub': '${AWS::Region}:${AWS::Partition}:${AWS::URLSuffix}' }, 'us-east-1:aws:amazonaws.com'],
    ['Fn::Sub over the account, which the deploy takes from the caller', { 'Fn::Sub': '${AWS::AccountId}-X' }, undefined],
    ['a dynamic reference', '{{resolve:ssm:/export-name:1}}', undefined],
    ['Fn::Sub over a parameter whose default is a dynamic reference', { 'Fn::Sub': '${Dynamic}-Arn' }, undefined],
    ['Fn::Sub with its own variable map', { 'Fn::Sub': ['${X}-Arn', { X: { Ref: 'Env' } }] }, 'dev-Arn'],
    ['Fn::Sub with an escaped placeholder', { 'Fn::Sub': '${!Literal}-${Env}' }, '${Literal}-dev'],
    ['Fn::Join over literals and Refs', { 'Fn::Join': ['-', [{ Ref: 'AWS::StackName' }, { Ref: 'Env' }, 'Arn']] }, 'Producer-dev-Arn'],
    ['a Ref to a parameter', { Ref: 'Env' }, 'dev'],
    ['Fn::Sub over an attribute', { 'Fn::Sub': '${Queue.Arn}' }, undefined],
    ['Fn::Sub over a resource Ref', { 'Fn::Sub': '${Queue}-Arn' }, undefined],
    ['Fn::Sub over a parameter with no default', { 'Fn::Sub': '${NoDefault}-Arn' }, undefined],
    ['Fn::Sub over an SSM-typed parameter', { 'Fn::Sub': '${FromSsm}-Arn' }, undefined],
    ['Fn::Sub over a list parameter', { 'Fn::Sub': '${List}-Arn' }, undefined],
    ['Fn::Sub over AWS::NoValue', { 'Fn::Sub': '${AWS::NoValue}' }, undefined],
    ['Fn::GetAtt', { 'Fn::GetAtt': ['Queue', 'Arn'] }, undefined],
    ['a Join part that does not resolve', { 'Fn::Join': ['-', [{ 'Fn::GetAtt': ['Q', 'Arn'] }]] }, undefined],
    ['a malformed Fn::Sub', { 'Fn::Sub': ['${X}', { X: 'a' }, 'extra'] }, undefined],
    ['an object with two keys', { Ref: 'Env', 'Fn::Sub': 'x' }, undefined],
  ])('%s', (_label, value, expected) => {
    expect(staticCrossStackName(value, scope())).toBe(expected);
  });

  it('cannot read the region or account of an env-agnostic stack', () => {
    const agnostic = scope({ region: undefined });
    for (const pseudo of ['AWS::Region', 'AWS::AccountId', 'AWS::Partition', 'AWS::URLSuffix']) {
      expect(staticCrossStackName({ 'Fn::Sub': `\${${pseudo}}-X` }, agnostic)).toBeUndefined();
    }
  });
});

describe('cross-stack edges over computed names (go-to-k/cdkd#9250)', () => {
  const producer = (exportName: unknown) => ({
    stackName: 'Producer',
    region: 'us-east-1',
    template: {
      Resources: { Q: { Type: 'AWS::SQS::Queue' } },
      Outputs: { Arn: { Value: { 'Fn::GetAtt': ['Q', 'Arn'] }, Export: { Name: exportName } } },
    } as unknown as CloudFormationTemplate,
  });
  const consumer = (importName: unknown, parameters?: Record<string, unknown>) => ({
    stackName: 'Consumer',
    region: 'us-east-1',
    template: {
      ...(parameters && { Parameters: parameters }),
      Resources: {
        P: {
          Type: 'AWS::SSM::Parameter',
          Properties: { Type: 'String', Value: { 'Fn::ImportValue': importName } },
        },
      },
    } as unknown as CloudFormationTemplate,
  });

  it('orders a consumer after a producer exporting under Fn::Sub ${AWS::StackName}', () => {
    const p = producer({ 'Fn::Sub': '${AWS::StackName}-QueueArn' });
    const c = consumer('Producer-QueueArn');
    expect([...(inferCrossStackDepsByStack([p, c]).get(c) ?? [])]).toEqual([p]);
  });

  it('orders a consumer importing under Fn::Sub over its own parameter', () => {
    const p = producer('dev-QueueArn');
    const c = consumer({ 'Fn::Sub': '${Env}-QueueArn' }, { Env: { Type: 'String', Default: 'dev' } });
    expect([...(inferCrossStackDepsByStack([p, c]).get(c) ?? [])]).toEqual([p]);
    expect(importedExportNames(c)).toEqual({ names: new Set(['dev-QueueArn']), unresolved: false });
  });

  it('adds no edge for a computed import the deploy may not take, but counts it as possibly importing anything', () => {
    const p = producer('dev-QueueArn');
    const c = consumer(
      { 'Fn::If': ['On', { 'Fn::Sub': '${Env}-QueueArn' }, 'Other'] },
      { Env: { Type: 'String', Default: 'dev' } }
    );
    expect([...(inferCrossStackDepsByStack([p, c]).get(c) ?? [])]).toEqual([]);
    expect(importedExportNames(c).unresolved).toBe(true);
  });

  it('orders by a region-based name when the scan stacks carry their region, as destroy passes them', () => {
    const p = producer({ 'Fn::Sub': '${AWS::Region}-QueueArn' });
    const c = consumer('us-east-1-QueueArn');
    expect([...(inferCrossStackStackDeps([p, c]).get('Consumer') ?? [])]).toEqual(['Producer']);
    const { region: _p, ...agnosticP } = p;
    expect([...(inferCrossStackStackDeps([agnosticP, c]).get('Consumer') ?? [])]).toEqual([]);
  });

  it('adds no edge, and reports the import unresolved, when the name needs a deploy-time value', () => {
    const p = producer('dev-QueueArn');
    const c = consumer({ 'Fn::Sub': '${Env}-QueueArn' }, { Env: { Type: 'String' } });
    expect([...(inferCrossStackDepsByStack([p, c]).get(c) ?? [])]).toEqual([]);
    expect(importedExportNames(c).unresolved).toBe(true);
  });
});
