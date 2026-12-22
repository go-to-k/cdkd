import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { CreateTopicCommand, SetTopicAttributesCommand } from '@aws-sdk/client-sns';

const mockSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    // STS answers a marker account, and only that account's topic read is "not found", so the
    // pre-create lookup sees the name as free.
    sns: {
      send: (command: { constructor: { name: string }; input?: { TopicArn?: string } }) =>
        command.constructor.name === 'GetTopicAttributesCommand' &&
        command.input?.TopicArn?.includes(':000000000000:') === true
          ? Promise.reject(Object.assign(new Error('Topic does not exist'), { name: 'NotFoundException' }))
          : mockSend(command),
      config: { region: () => Promise.resolve('us-east-1') },
    },
    sts: {
      send: () => Promise.resolve({ Account: '000000000000', Arn: 'arn:aws:iam::000000000000:user/u' }),
    },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) { return this; }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

import { SNSTopicProvider } from '../../../src/provisioning/providers/sns-topic-provider.js';

const STANDARD_TOPIC_ARN = 'arn:aws:sns:us-east-1:0:standard-topic';
const FIFO_TOPIC_ARN = 'arn:aws:sns:us-east-1:0:fifo-topic.fifo';

describe('SNSTopicProvider read-update round-trip', () => {
  let provider: SNSTopicProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new SNSTopicProvider();
  });

  it('Class 1 — standard topic (FifoTopic=false) does not send FIFO-only attrs to AWS on round-trip', async () => {
    const observed = {
      TopicName: 'standard-topic',
      DisplayName: '',
      KmsMasterKeyId: '',
      ContentBasedDeduplication: false,
      TracingConfig: '',
      SignatureVersion: '',
      Tags: [] as Array<{ Key: string; Value: string }>,
    };

    await provider.update('L', STANDARD_TOPIC_ARN, 'AWS::SNS::Topic', observed, observed);

    const setAttrCalls = mockSend.mock.calls.filter(
      (c) => c[0] instanceof SetTopicAttributesCommand
    );
    for (const call of setAttrCalls) {
      const input = call[0].input as { AttributeName: string };
      expect(input.AttributeName).not.toBe('FifoThroughputScope');
    }
  });

  it('round-trip on no-drift snapshot is a logical no-op (zero SetTopicAttributes calls)', async () => {
    const observed = {
      TopicName: 'standard-topic',
      DisplayName: 'my-display',
      KmsMasterKeyId: 'alias/aws/sns',
      ContentBasedDeduplication: false,
      TracingConfig: 'PassThrough',
      SignatureVersion: '1',
      Tags: [{ Key: 'k', Value: 'v' }],
    };

    await provider.update('L', STANDARD_TOPIC_ARN, 'AWS::SNS::Topic', observed, observed);

    const setAttrCalls = mockSend.mock.calls.filter(
      (c) => c[0] instanceof SetTopicAttributesCommand
    );
    expect(setAttrCalls).toHaveLength(0);
  });

  it('create() normalizes lowercase Protocol (CDK template emits "lambda") to PascalCase attribute prefix', async () => {
    mockSend
      .mockResolvedValueOnce({ TopicArn: STANDARD_TOPIC_ARN })
      .mockResolvedValue({});

    const provider = new SNSTopicProvider();
    await provider.create('L', 'AWS::SNS::Topic', {
      TopicName: 'standard-topic',
      DeliveryStatusLogging: [
        {
          Protocol: 'lambda',
          SuccessFeedbackRoleArn: 'arn:aws:iam::1:role/lambda-success',
          SuccessFeedbackSampleRate: '100',
          FailureFeedbackRoleArn: 'arn:aws:iam::1:role/lambda-failure',
        },
      ],
    });

    const setAttrCalls = mockSend.mock.calls
      .filter((c) => c[0] instanceof SetTopicAttributesCommand)
      .map((c) => (c[0] as SetTopicAttributesCommand).input.AttributeName);

    expect(setAttrCalls).toEqual([
      'LambdaSuccessFeedbackRoleArn',
      'LambdaSuccessFeedbackSampleRate',
      'LambdaFailureFeedbackRoleArn',
    ]);
    expect(setAttrCalls).not.toContain('lambdaSuccessFeedbackRoleArn');
  });

  it('create() normalizes mixed-case protocols (sqs / http/s) to canonical PascalCase prefixes', async () => {
    mockSend.mockResolvedValueOnce({ TopicArn: STANDARD_TOPIC_ARN }).mockResolvedValue({});

    const provider = new SNSTopicProvider();
    await provider.create('L', 'AWS::SNS::Topic', {
      TopicName: 'standard-topic',
      DeliveryStatusLogging: [
        { Protocol: 'sqs', SuccessFeedbackRoleArn: 'arn:aws:iam::1:role/sqs' },
        { Protocol: 'http/s', FailureFeedbackRoleArn: 'arn:aws:iam::1:role/https' },
        { Protocol: 'firehose', SuccessFeedbackRoleArn: 'arn:aws:iam::1:role/firehose' },
        { Protocol: 'application', FailureFeedbackRoleArn: 'arn:aws:iam::1:role/app' },
      ],
    });

    const setAttrCalls = mockSend.mock.calls
      .filter((c) => c[0] instanceof SetTopicAttributesCommand)
      .map((c) => (c[0] as SetTopicAttributesCommand).input.AttributeName);

    expect(setAttrCalls).toEqual([
      'SQSSuccessFeedbackRoleArn',
      'HTTPFailureFeedbackRoleArn',
      'FirehoseSuccessFeedbackRoleArn',
      'ApplicationFailureFeedbackRoleArn',
    ]);
  });

  it('create() sends every HTTP-family spelling to the HTTP prefix, never the nonexistent HTTPS one (issue #1529)', async () => {
    for (const spelling of ['http/s', 'HTTP/S', 'http', 'https', 'HTTPS']) {
      mockSend.mockReset();
      mockSend.mockResolvedValueOnce({ TopicArn: STANDARD_TOPIC_ARN }).mockResolvedValue({});

      const provider = new SNSTopicProvider();
      await provider.create('L', 'AWS::SNS::Topic', {
        TopicName: 'standard-topic',
        DeliveryStatusLogging: [
          {
            Protocol: spelling,
            SuccessFeedbackRoleArn: 'arn:aws:iam::1:role/s',
            SuccessFeedbackSampleRate: '50',
            FailureFeedbackRoleArn: 'arn:aws:iam::1:role/f',
          },
        ],
      });

      const setAttrCalls = mockSend.mock.calls
        .filter((c) => c[0] instanceof SetTopicAttributesCommand)
        .map((c) => (c[0] as SetTopicAttributesCommand).input.AttributeName);

      expect(setAttrCalls, `spelling ${spelling}`).toEqual([
        'HTTPSuccessFeedbackRoleArn',
        'HTTPSuccessFeedbackSampleRate',
        'HTTPFailureFeedbackRoleArn',
      ]);
      // Listed exactly: a startsWith('HTTPS') check would also match the valid
      // HTTPSuccessFeedbackRoleArn.
      for (const rejected of [
        'HTTPSSuccessFeedbackRoleArn',
        'HTTPSSuccessFeedbackSampleRate',
        'HTTPSFailureFeedbackRoleArn',
      ]) {
        expect(setAttrCalls, `spelling ${spelling}`).not.toContain(rejected);
      }
    }
  });

  it('create() rejects unknown DeliveryStatusLogging Protocol with a clear error', async () => {
    mockSend.mockResolvedValue({ TopicArn: STANDARD_TOPIC_ARN });

    const provider = new SNSTopicProvider();
    await expect(
      provider.create('MyTopic', 'AWS::SNS::Topic', {
        TopicName: 'standard-topic',
        DeliveryStatusLogging: [
          {
            Protocol: 'kinesis',
            SuccessFeedbackRoleArn: 'arn:aws:iam::1:role/x',
          },
        ],
      })
    ).rejects.toThrow(/MyTopic/);
    await expect(
      provider.create('MyTopic', 'AWS::SNS::Topic', {
        TopicName: 'standard-topic',
        DeliveryStatusLogging: [
          { Protocol: 'kinesis', SuccessFeedbackRoleArn: 'arn:aws:iam::1:role/x' },
        ],
      })
    ).rejects.toThrow(/kinesis/);

    const createCalls = mockSend.mock.calls.filter((c) => c[0] instanceof CreateTopicCommand);
    expect(createCalls).toHaveLength(0);
    const setAttrCalls = mockSend.mock.calls.filter(
      (c) => c[0] instanceof SetTopicAttributesCommand
    );
    expect(setAttrCalls).toHaveLength(0);
  });

  it('update() normalizes lowercase Protocol on a DeliveryStatusLogging diff', async () => {
    mockSend.mockResolvedValue({});

    const provider = new SNSTopicProvider();
    await provider.update(
      'L',
      STANDARD_TOPIC_ARN,
      'AWS::SNS::Topic',
      {
        TopicName: 'standard-topic',
        DeliveryStatusLogging: [
          {
            Protocol: 'lambda',
            SuccessFeedbackRoleArn: 'arn:aws:iam::1:role/new',
          },
        ],
      },
      { TopicName: 'standard-topic' }
    );

    const setAttrCalls = mockSend.mock.calls
      .filter((c) => c[0] instanceof SetTopicAttributesCommand)
      .map((c) => (c[0] as SetTopicAttributesCommand).input.AttributeName);

    expect(setAttrCalls).toContain('LambdaSuccessFeedbackRoleArn');
    expect(setAttrCalls).not.toContain('lambdaSuccessFeedbackRoleArn');
  });

  it('FIFO topic round-trip emits FIFO-only attrs without AWS rejection', async () => {
    const observed = {
      TopicName: 'fifo-topic.fifo',
      FifoTopic: true,
      DisplayName: '',
      KmsMasterKeyId: '',
      ContentBasedDeduplication: true,
      TracingConfig: '',
      SignatureVersion: '',
      FifoThroughputScope: 'Topic',
      Tags: [] as Array<{ Key: string; Value: string }>,
    };

    await provider.update('L', FIFO_TOPIC_ARN, 'AWS::SNS::Topic', observed, observed);

    const setAttrCalls = mockSend.mock.calls.filter(
      (c) => c[0] instanceof SetTopicAttributesCommand
    );
    expect(setAttrCalls).toHaveLength(0);
  });
});

describe('SNSTopicProvider import (name-based lookup)', () => {
  const TOPIC_ARN = 'arn:aws:sns:us-east-1:123456789012:my-topic';

  beforeEach(() => {
    vi.clearAllMocks();
    // clearAllMocks() does not drop unconsumed mockResolvedValueOnce entries.
    mockSend.mockReset();
  });

  const importInput = (
    overrides: Partial<{
      knownPhysicalId: string;
      properties: Record<string, unknown>;
    }> = {}
  ) => ({
    logicalId: 'MyTopic',
    resourceType: 'AWS::SNS::Topic',
    stackName: 'MyStack',
    region: 'us-east-1',
    properties: {},
    ...overrides,
  });

  it('resolves an explicit --resource override via GetTopicAttributes', async () => {
    mockSend.mockResolvedValueOnce({ Attributes: { TopicArn: TOPIC_ARN } });

    const provider = new SNSTopicProvider();
    const result = await provider.import(importInput({ knownPhysicalId: TOPIC_ARN }));

    expect(result).toStrictEqual({
      physicalId: TOPIC_ARN,
      attributes: { TopicArn: TOPIC_ARN, TopicName: 'my-topic' },
    });
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockSend.mock.calls[0][0].constructor.name).toBe('GetTopicAttributesCommand');
  });

  it('matches Properties.TopicName by ARN tail via ListTopics', async () => {
    mockSend.mockResolvedValueOnce({
      Topics: [
        { TopicArn: 'arn:aws:sns:us-east-1:123456789012:other-topic' },
        { TopicArn: TOPIC_ARN },
      ],
    });

    const provider = new SNSTopicProvider();
    const result = await provider.import(
      importInput({ properties: { TopicName: 'my-topic' } })
    );

    expect(result).toStrictEqual({
      physicalId: TOPIC_ARN,
      attributes: { TopicArn: TOPIC_ARN, TopicName: 'my-topic' },
    });
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockSend.mock.calls[0][0].constructor.name).toBe('ListTopicsCommand');
  });

  it('folds the NextToken across pages until the ARN tail matches', async () => {
    mockSend
      .mockResolvedValueOnce({
        Topics: [{ TopicArn: 'arn:aws:sns:us-east-1:123456789012:other-topic' }],
        NextToken: 'page-2',
      })
      .mockResolvedValueOnce({ Topics: [{ TopicArn: TOPIC_ARN }] });

    const provider = new SNSTopicProvider();
    const result = await provider.import(
      importInput({ properties: { TopicName: 'my-topic' } })
    );

    expect(result).toStrictEqual({
      physicalId: TOPIC_ARN,
      attributes: { TopicArn: TOPIC_ARN, TopicName: 'my-topic' },
    });
    expect(mockSend).toHaveBeenCalledTimes(2);
    expect(mockSend.mock.calls[0][0].input.NextToken).toBeUndefined();
    expect(mockSend.mock.calls[1][0].input.NextToken).toBe('page-2');
  });

  it('returns null when no topic name matches', async () => {
    mockSend.mockResolvedValueOnce({
      Topics: [{ TopicArn: 'arn:aws:sns:us-east-1:123456789012:other-topic' }],
    });

    const provider = new SNSTopicProvider();
    const result = await provider.import(importInput({ properties: { TopicName: 'my-topic' } }));

    expect(result).toBeNull();
  });

  it('returns null without any AWS call when no override and no TopicName', async () => {
    const provider = new SNSTopicProvider();
    const result = await provider.import(importInput());

    expect(result).toBeNull();
    expect(mockSend).not.toHaveBeenCalled();
  });
});
