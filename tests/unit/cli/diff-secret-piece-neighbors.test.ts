/**
 * `cdkd diff` cannot resolve a piece taken out of a secret, which leaves its whole property as
 * written. The input fingerprint of the last deploy tells whether anything in it changed.
 */
import { describe, expect, it } from 'vite-plus/test';
import { computeStackDiff } from '../../../src/cli/commands/diff-recursive.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import {
  maskedInputFingerprint,
  maskedPropertyFingerprint,
} from '../../../src/deployment/masked-property-fingerprints.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, StackState } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';

const TOKEN = '{{resolve:secretsmanager:db:SecretString:::}}';
const piece = (index: number): unknown => ({
  'Fn::Select': [index, { 'Fn::Split': ['"', TOKEN] }],
});
type Bag = Record<string, unknown>;
/** As the CDK writes a reference to a secret of the same app. */
const joinedPiece = (index: number): unknown => ({
  'Fn::Select': [
    index,
    {
      'Fn::Split': [
        '"',
        { 'Fn::Join': ['', ['{{resolve:secretsmanager:', { Ref: 'Db' }, ':SecretString:::}}']] },
      ],
    },
  ],
});
const QUEUE_ARN = 'arn:aws:sqs:us-east-1:123456789012:q';
const SECRET_ARN = 'arn:aws:secretsmanager:us-east-1:123456789012:secret:db-AbCdEf';
const ARN = { 'Fn::GetAtt': ['Queue', 'Arn'] };

interface Shape {
  type: string;
  key: string;
  value: (arn: unknown, index: number) => unknown;
  recorded: unknown;
  /** What the deploy resolved each input to, where its record says so. */
  inputs?: Record<string, string>;
}
const QUEUE_INPUT = { '{"Fn::GetAtt":["Queue","Arn"]}': QUEUE_ARN };
const SHAPES: Record<string, Shape> = {
  'a function environment': {
    type: 'AWS::Lambda::Function',
    key: 'Environment',
    value: (arn, index) => ({
      Variables: { HOST: piece(index), QUEUE: arn, GONE: { Ref: 'AWS::NoValue' } },
    }),
    recorded: { Variables: { HOST: '***', QUEUE: QUEUE_ARN } },
    inputs: QUEUE_INPUT,
  },
  'a function environment, with a secret of the same app': {
    type: 'AWS::Lambda::Function',
    key: 'Environment',
    value: (arn, index) => ({ Variables: { HOST: joinedPiece(index), QUEUE: arn } }),
    recorded: { Variables: { HOST: '***', QUEUE: QUEUE_ARN } },
    inputs: { '{"Ref":"Db"}': SECRET_ARN, ...QUEUE_INPUT },
  },
  'a rule target': {
    type: 'AWS::Events::Rule',
    key: 'Targets',
    value: (arn, index) => [
      { Id: 't', Arn: arn, Input: { 'Fn::Join': ['', ['{"h":"', piece(index), '"}']] } },
      { Ref: 'AWS::NoValue' },
    ],
    recorded: [{ Id: 't', Arn: QUEUE_ARN, Input: '***' }],
    inputs: QUEUE_INPUT,
  },
};

async function changeOf(shape: Shape, now: unknown): Promise<string> {
  return (await diffOf(shape, now)).changeType;
}

async function diffOf(shape: Shape, now: unknown): Promise<ResourceChange> {
  const { type, key, value, recorded, inputs } = shape;
  const template: CloudFormationTemplate = {
    Parameters: {
      Hidden: { Type: 'String', NoEcho: true, Default: 'hidden-default' },
      Plain: { Type: 'String', Default: 'plain-default' },
    },
    Mappings: { Sizes: { a: { b: 'now' } } },
    Resources: {
      Queue: { Type: 'AWS::SQS::Queue', Properties: {} },
      Db: { Type: 'AWS::SecretsManager::Secret', Properties: {} },
      Tainted: { Type: 'AWS::SQS::Queue', Properties: { QueueName: TOKEN } },
      R: { Type: type, Properties: { [key]: now } },
    },
  };
  const stamped =
    inputs &&
    (await maskedInputFingerprint(value(ARN, 7), {
      template,
      parameterInput: () => ({ kind: 'secret' }),
      resolve: async (node: unknown) => ({
        value: inputs[JSON.stringify(node)],
        secrets: new Map(),
      }),
    } as never));
  const state: StackState = {
    stackName: 'S',
    region: 'us-east-1',
    resources: {
      Queue: {
        physicalId: 'https://sqs.us-east-1.amazonaws.com/123456789012/q',
        resourceType: 'AWS::SQS::Queue',
        properties: {},
        attributes: { Arn: QUEUE_ARN, Sec: '***' },
      },
      Db: {
        physicalId: SECRET_ARN,
        resourceType: 'AWS::SecretsManager::Secret',
        properties: {},
      },
      R: {
        physicalId: 'r',
        resourceType: type,
        properties: { [key]: recorded as never },
        maskedPropertyFingerprints: { [key]: maskedPropertyFingerprint(value(ARN, 7)) },
        ...(stamped && { maskedPropertyInputFingerprints: { [key]: stamped } }),
      },
    },
    outputs: {},
    version: 10,
    lastModified: 0,
  };
  const backend = { getState: async () => null } as unknown as S3StateBackend;
  const before = JSON.stringify(template);
  const { changes } = await computeStackDiff(
    state, template, 'us-east-1', 'S', backend, new DiffCalculator(), { previewMaskedInputs: true }
  );
  expect(JSON.stringify(template)).toBe(before);
  return changes.get('R')!;
}

describe.each(Object.entries(SHAPES))('a piece of a secret beside a GetAtt in %s', (_, shape) => {
  it('is no change where nothing changed', async () => {
    expect(await changeOf(shape, shape.value(ARN, 7))).toBe('NO_CHANGE');
  });

  it('is an update where a neighbor changed', async () => {
    expect(await changeOf(shape, shape.value(`${QUEUE_ARN}2`, 7))).toBe('UPDATE');
  });

  it('is an update where another piece is taken', async () => {
    expect(await changeOf(shape, shape.value(ARN, 3))).toBe('UPDATE');
  });
});

describe('a piece of a secret beside other members that are recorded masked', () => {
  const task = (beside: unknown, recorded: unknown): Shape => ({
    type: 'AWS::ECS::TaskDefinition',
    key: 'ContainerDefinitions',
    value: (_arn, index) => [
      { Name: 'c', Image: 'i', Environment: [{ Name: 'H', Value: piece(index) }, { Name: 'S', Value: beside }] },
    ],
    recorded: [
      { Name: 'c', Image: 'i', Environment: [{ Name: 'H', Value: '***' }, { Name: 'S', Value: recorded }] },
    ],
  });

  it.each<[string, unknown]>([
    ['an attribute recorded masked', { 'Fn::GetAtt': ['Queue', 'Sec'] }],
    ['the whole secret in Base64', { 'Fn::Base64': TOKEN }],
  ])('plans no replacement: %s', async (_, beside) => {
    const shape = task(beside, '***');
    expect(await changeOf(shape, shape.value(ARN, 7))).toBe('NO_CHANGE');
    expect(await changeOf(shape, shape.value(ARN, 3))).toBe('UPDATE');
  });

  it.each<[string, Bag, Bag]>([
    ['a parameter no longer NoEcho', { A: { Ref: 'Hidden' }, B: { Ref: 'Plain' } }, { A: '***', B: '***' }],
    [
      'an attribute read plain beside a NoEcho parameter',
      { A: { Ref: 'Hidden' }, U: { 'Fn::GetAtt': ['Queue', 'Arn'] } },
      { A: '***', U: '***' },
    ],
    [
      'an attribute read plain beside a masked one',
      { S: { 'Fn::GetAtt': ['Queue', 'Sec'] }, U: { 'Fn::GetAtt': ['Queue', 'Arn'] } },
      { S: '***', U: '***' },
    ],
    [
      'a removed mapping beside a NoEcho parameter',
      { A: { Ref: 'Hidden' }, B: { 'Fn::FindInMap': ['Gone', 'a', 'b'] } },
      { A: '***', B: '***' },
    ],
    [
      'an attribute of a missing resource beside a NoEcho parameter',
      { A: { Ref: 'Hidden' }, B: { 'Fn::GetAtt': ['Gone', 'Arn'] } },
      { A: '***', B: '***' },
    ],
    [
      'a removed mapping in the text of a piece',
      {
        A: { 'Fn::Sub': ['${P}${M}', { P: piece(7), M: { 'Fn::FindInMap': ['Gone', 'a', 'b'] } }] },
        R: { Ref: 'AWS::Region' },
      },
      { A: '***', R: 'us-east-1' },
    ],
    [
      'a piece whose record holds no input fingerprint',
      { A: piece(7), U: { 'Fn::GetAtt': ['Queue', 'Arn'] } },
      { A: '***', U: QUEUE_ARN },
    ],
  ])('still plans the update of %s', async (_, variables, recorded) => {
    const shape: Shape = {
      type: 'AWS::Lambda::Function',
      key: 'Environment',
      value: () => ({ Variables: variables }),
      recorded: { Variables: recorded },
    };
    expect(await changeOf(shape, shape.value(ARN, 7))).toBe('UPDATE');
  });

  it.each<[string, unknown, Bag]>([
    ['a NoEcho parameter', { Ref: 'Hidden' }, { B: '***' }],
    ['an attribute that carries a secret', { 'Fn::GetAtt': ['Tainted', 'Arn'] }, { B: 'was-plain' }],
    [
      'a mapping whose default is a secret',
      { 'Fn::FindInMap': ['Sizes', 'a', 'b', { DefaultValue: TOKEN }] },
      { B: 'was-plain' },
    ],
    ['a public reference', '{{resolve:ssm:/p}}', { B: 'was-plain' }],
    [
      'a public reference put together from its pieces',
      { 'Fn::Join': ['', ['{', '{resolve:ssm:/p}}']] },
      { B: 'was-plain' },
    ],
    [
      'a public reference a split puts together',
      { 'Fn::Join': ['', { 'Fn::Split': ['$', '${${resolve:ssm:/p}}'] }] },
      { B: 'was-plain' },
    ],
    [
      'a public reference whose path is put together',
      { 'Fn::Join': ['', ['{{resolve:ssm:', { 'Fn::Select': [0, { 'Fn::Split': [',', '/p,/q'] }] }, '}}']] },
      { B: 'was-plain' },
    ],
  ])('takes equal inputs for no proof beside %s', async (_, beside, recorded) => {
    const shape: Shape = {
      type: 'AWS::Lambda::Function',
      key: 'Environment',
      value: () => ({ Variables: { A: piece(7), B: beside } }),
      recorded: { Variables: { A: '***', ...recorded } },
      inputs: {},
    };
    expect(await changeOf(shape, shape.value(ARN, 7))).toBe('UPDATE');
  });

  it('still plans the update where another member cannot be resolved', async () => {
    const missing = { 'Fn::FindInMap': ['Gone', 'a', 'b'] };
    const shape = task({ 'Fn::Base64': { 'Fn::Join': ['', [missing, TOKEN]] } }, '***');
    const beside = shape.value(ARN, 7) as Array<Record<string, unknown>>;
    beside[0]!['Image'] = { Ref: 'AWS::Region' };
    const recorded = shape.recorded as Array<Record<string, unknown>>;
    const withRegion = { ...shape, value: () => beside, recorded: [{ ...recorded[0], Image: 'us-east-1' }] };
    expect(await changeOf(withRegion, beside)).toBe('UPDATE');
  });
});
