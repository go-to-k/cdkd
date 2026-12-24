/**
 * `cdkd diff` cannot resolve a piece taken out of a secret. The members beside it in the same
 * property are still compared at their resolved values.
 */
import { describe, expect, it } from 'vite-plus/test';
import { computeStackDiff } from '../../../src/cli/commands/diff-recursive.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { maskedPropertyFingerprint } from '../../../src/deployment/masked-property-fingerprints.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';

const TOKEN = '{{resolve:secretsmanager:db:SecretString:::}}';
const piece = (index: number): unknown => ({
  'Fn::Select': [index, { 'Fn::Split': ['"', TOKEN] }],
});
const QUEUE_ARN = 'arn:aws:sqs:us-east-1:123456789012:q';
const ARN = { 'Fn::GetAtt': ['Queue', 'Arn'] };

interface Shape {
  type: string;
  key: string;
  value: (arn: unknown, index: number) => unknown;
  recorded: unknown;
}
const SHAPES: Record<string, Shape> = {
  'a function environment': {
    type: 'AWS::Lambda::Function',
    key: 'Environment',
    value: (arn, index) => ({
      Variables: { HOST: piece(index), QUEUE: arn, GONE: { Ref: 'AWS::NoValue' } },
    }),
    recorded: { Variables: { HOST: '***', QUEUE: QUEUE_ARN } },
  },
  'a rule target': {
    type: 'AWS::Events::Rule',
    key: 'Targets',
    value: (arn, index) => [
      { Id: 't', Arn: arn, Input: { 'Fn::Join': ['', ['{"h":"', piece(index), '"}']] } },
      { Ref: 'AWS::NoValue' },
    ],
    recorded: [{ Id: 't', Arn: QUEUE_ARN, Input: '***' }],
  },
};

async function changeOf(shape: Shape, now: unknown): Promise<string> {
  const { type, key, value, recorded } = shape;
  const template: CloudFormationTemplate = {
    Resources: {
      Queue: { Type: 'AWS::SQS::Queue', Properties: {} },
      R: { Type: type, Properties: { [key]: now } },
    },
  };
  const state: StackState = {
    stackName: 'S',
    region: 'us-east-1',
    resources: {
      Queue: {
        physicalId: 'https://sqs.us-east-1.amazonaws.com/123456789012/q',
        resourceType: 'AWS::SQS::Queue',
        properties: {},
        attributes: { Arn: QUEUE_ARN },
      },
      R: {
        physicalId: 'r',
        resourceType: type,
        properties: { [key]: recorded as never },
        maskedPropertyFingerprints: { [key]: maskedPropertyFingerprint(value(ARN, 7)) },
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
  return changes.get('R')!.changeType;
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
