/**
 * go-to-k/cdkd#9250: every name `staticCrossStackName` reads equals what the deploy's resolver
 * gives for it, with each parameter bound to its Default as the deploy binds it.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { staticCrossStackName } from '../../../src/analyzer/cross-stack-deps.js';
import {
  IntrinsicFunctionResolver,
  type ResolverContext,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import { givenNumberTexts } from '../../../src/deployment/scalar-spelling.js';
import { exportNameText } from '../../../src/deployment/intrinsic-resolver/number-text.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

vi.mock('../../../src/utils/logger.js', () => {
  const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { getLogger: () => ({ ...log, child: () => log }) };
});

const PARAMETERS = {
  Env: { Type: 'String', Default: 'dev' },
  Port: { Type: 'Number', Default: 8080 },
  Padded: { Type: 'Number', Default: '05' },
  Decimal: { Type: 'Number', Default: '1.0' },
  Spaced: { Type: 'Number', Default: ' 7 ' },
};

const NAMES: unknown[] = [
  'Producer-QueueArn',
  { 'Fn::Sub': '${AWS::StackName}-QueueArn' },
  { 'Fn::Sub': '${Env}-QueueArn' },
  { 'Fn::Sub': 'p${Port}-${Padded}-${Decimal}-${Spaced}' },
  { 'Fn::Sub': ['${X}-Arn', { X: { Ref: 'Env' } }] },
  { 'Fn::Sub': '${!Literal}-${Env}' },
  { 'Fn::Join': ['-', [{ Ref: 'AWS::StackName' }, { Ref: 'Env' }, { Ref: 'Padded' }]] },
  { Ref: 'Env' },
  { Ref: 'Port' },
  { Ref: 'Padded' },
  { Ref: 'Decimal' },
  { Ref: 'Spaced' },
];

describe('static cross-stack names agree with the deploy resolver (go-to-k/cdkd#9250)', () => {
  const template = { Parameters: PARAMETERS, Resources: {} } as unknown as CloudFormationTemplate;
  const resolver = new IntrinsicFunctionResolver();
  const parameters = Object.fromEntries(
    Object.entries(PARAMETERS).map(([name, { Type, Default }]) => [
      name,
      resolver.coerceParameterValue(String(Default), Type),
    ])
  );
  const context = { template, resources: {}, parameters, stackName: 'Producer', publishes: true, givenNumberTexts: givenNumberTexts(template, parameters, undefined) } as ResolverContext;

  it.each(NAMES.map((name) => [JSON.stringify(name), name]))('%s', async (_label, name) => {
    const expected = staticCrossStackName(name, { stackName: 'Producer', template });
    expect(expected).toBeDefined();
    expect(exportNameText(await resolver.resolve(name, context))).toBe(expected);
  });
});
