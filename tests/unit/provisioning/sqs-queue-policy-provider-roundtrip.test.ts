import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { SetQueueAttributesCommand } from '@aws-sdk/client-sqs';

const mockSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sqs: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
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

import { SQSQueuePolicyProvider } from '../../../src/provisioning/providers/sqs-queue-policy-provider.js';

const QUEUE_URL = 'https://sqs.us-east-1.amazonaws.com/123/my-queue';
const RESOURCE_TYPE = 'AWS::SQS::QueuePolicy';

describe('SQSQueuePolicyProvider read-update round-trip', () => {
  let provider: SQSQueuePolicyProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new SQSQueuePolicyProvider();
    mockSend.mockResolvedValue({});
  });

  it('round-trip: observed snapshot survives update() with a valid Policy attribute', async () => {
    const policy = {
      Version: '2012-10-17',
      Statement: [
        {
          Effect: 'Allow',
          Principal: { Service: 'events.amazonaws.com' },
          Action: 'sqs:SendMessage',
          Resource: 'arn:aws:sqs:us-east-1:123:my-queue',
        },
      ],
    };
    const observed = {
      Queues: [QUEUE_URL],
      PolicyDocument: policy,
    };

    await provider.update('L', QUEUE_URL, RESOURCE_TYPE, observed, observed);

    const setAttrCalls = mockSend.mock.calls.filter(
      (c) => c[0] instanceof SetQueueAttributesCommand
    );
    expect(setAttrCalls).toHaveLength(1);
    const input = setAttrCalls[0]![0].input as {
      QueueUrl: string;
      Attributes: { Policy: string };
    };
    expect(input.QueueUrl).toBe(QUEUE_URL);
    expect(input.Attributes.Policy).not.toBe('');
    expect(input.Attributes.Policy).not.toBe('{}');
    expect(JSON.parse(input.Attributes.Policy)).toEqual(policy);
  });

  it('round-trip preserves a string-form PolicyDocument verbatim', async () => {
    const policyStr = '{"Version":"2012-10-17","Statement":[]}';
    const observed = {
      Queues: [QUEUE_URL],
      PolicyDocument: policyStr,
    };

    await provider.update('L', QUEUE_URL, RESOURCE_TYPE, observed, observed);

    const setAttrCalls = mockSend.mock.calls.filter(
      (c) => c[0] instanceof SetQueueAttributesCommand
    );
    expect(setAttrCalls).toHaveLength(1);
    const input = setAttrCalls[0]![0].input as {
      Attributes: { Policy: string };
    };
    expect(input.Attributes.Policy).toBe(policyStr);
  });
});
