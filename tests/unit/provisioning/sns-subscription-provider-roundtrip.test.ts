import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  SetSubscriptionAttributesCommand,
  SubscribeCommand,
  UnsubscribeCommand,
  GetSubscriptionAttributesCommand,
  ListSubscriptionsByTopicCommand,
} from '@aws-sdk/client-sns';

const mockSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sns: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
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

import { SNSSubscriptionProvider } from '../../../src/provisioning/providers/sns-subscription-provider.js';

const SUB_ARN_OLD = 'arn:aws:sns:us-east-1:1:my-topic:abcd-efgh';
const TOPIC_ARN = 'arn:aws:sns:us-east-1:1:my-topic';
const QUEUE_ARN = 'arn:aws:sqs:us-east-1:1:queue';
const RESOURCE_TYPE = 'AWS::SNS::Subscription';

describe('SNSSubscriptionProvider read-update round-trip', () => {
  let provider: SNSSubscriptionProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new SNSSubscriptionProvider();
  });

  it('Class 1 — email subscription (no RawMessageDelivery / RedrivePolicy / DeliveryPolicy on AWS) round-trip does not push protocol-only attrs', async () => {
    mockSend.mockResolvedValueOnce({
      Attributes: {
        TopicArn: TOPIC_ARN,
        Protocol: 'email',
        Endpoint: 'me@example.com',
        Owner: '1',
        SubscriptionArn: SUB_ARN_OLD,
      },
    });
    mockSend.mockResolvedValueOnce({ Subscriptions: [{ SubscriptionArn: SUB_ARN_OLD }] });
    const observed = (await provider.readCurrentState(SUB_ARN_OLD, 'L', RESOURCE_TYPE)) as Record<string, unknown> | undefined;

    expect(observed).toBeDefined();
    expect(observed).not.toHaveProperty('RawMessageDelivery');
    expect(observed).not.toHaveProperty('RedrivePolicy');
    expect(observed).not.toHaveProperty('DeliveryPolicy');
    expect(observed).not.toHaveProperty('SubscriptionRoleArn');
    expect(observed).not.toHaveProperty('ReplayPolicy');

    vi.clearAllMocks();
    mockSend.mockResolvedValueOnce({
      Attributes: {
        TopicArn: TOPIC_ARN,
        Protocol: 'email',
        Endpoint: 'me@example.com',
        Owner: '1',
        SubscriptionArn: SUB_ARN_OLD,
      },
    });

    const result = await provider.update('L', SUB_ARN_OLD, RESOURCE_TYPE, observed!, observed!);
    expect(result.physicalId).toBe(SUB_ARN_OLD);
    expect(mockSend).toHaveBeenCalledTimes(1);

    const attrs = Object.fromEntries(
      mockSend.mock.calls
        .filter((c) => c[0] instanceof SetSubscriptionAttributesCommand)
        .map((c) => {
          const input = (c[0] as SetSubscriptionAttributesCommand).input;
          return [input.AttributeName, input.AttributeValue];
        })
    );
    expect(attrs).not.toHaveProperty('RawMessageDelivery');
    expect(attrs).not.toHaveProperty('RedrivePolicy');
    expect(attrs).not.toHaveProperty('DeliveryPolicy');
    expect(attrs).not.toHaveProperty('SubscriptionRoleArn');
    expect(attrs).not.toHaveProperty('ReplayPolicy');
  });

  it('Class 2 — readCurrentState does not emit empty-object placeholders for RedrivePolicy / DeliveryPolicy', async () => {
    mockSend.mockResolvedValueOnce({
      Attributes: {
        TopicArn: TOPIC_ARN,
        Protocol: 'sqs',
        Endpoint: QUEUE_ARN,
        RawMessageDelivery: 'false',
        Owner: '1',
        SubscriptionArn: SUB_ARN_OLD,
      },
    });
    mockSend.mockResolvedValueOnce({ Subscriptions: [{ SubscriptionArn: SUB_ARN_OLD }] });
    const observed = await provider.readCurrentState(SUB_ARN_OLD, 'L', RESOURCE_TYPE);

    expect(observed).not.toHaveProperty('RedrivePolicy');
    expect(observed).not.toHaveProperty('DeliveryPolicy');
  });

  it('truthy gate — empty FilterPolicy reaches AWS (placeholder survives round-trip)', async () => {
    const observed: Record<string, unknown> = {
      TopicArn: TOPIC_ARN,
      Protocol: 'sqs',
      Endpoint: QUEUE_ARN,
      RawMessageDelivery: false,
      FilterPolicy: '',
    };

    mockSend.mockResolvedValueOnce({
      Attributes: {
        TopicArn: TOPIC_ARN,
        Protocol: 'sqs',
        Endpoint: QUEUE_ARN,
        RawMessageDelivery: 'false',
        FilterPolicy: '{"foo":["bar"]}',
        SubscriptionArn: SUB_ARN_OLD,
      },
    });
    mockSend.mockResolvedValueOnce({});

    await provider.update('L', SUB_ARN_OLD, RESOURCE_TYPE, observed, observed);

    const setCall = mockSend.mock.calls.find((c) => c[0] instanceof SetSubscriptionAttributesCommand);
    expect(setCall).toBeDefined();
    const input = (setCall![0] as SetSubscriptionAttributesCommand).input;
    expect([input.AttributeName, input.AttributeValue]).toEqual(['FilterPolicy', '']);
    expect(mockSend).toHaveBeenCalledTimes(2);
  });

  it('round-trip happy path — sqs subscription with FilterPolicy survives readCurrentState → update() without rejection-shape inputs', async () => {
    mockSend.mockResolvedValueOnce({
      Attributes: {
        TopicArn: TOPIC_ARN,
        Protocol: 'sqs',
        Endpoint: QUEUE_ARN,
        RawMessageDelivery: 'true',
        FilterPolicy: '{"foo":["bar"]}',
        Owner: '1',
        SubscriptionArn: SUB_ARN_OLD,
      },
    });
    mockSend.mockResolvedValueOnce({ Subscriptions: [{ SubscriptionArn: SUB_ARN_OLD }] });
    const observed = (await provider.readCurrentState(SUB_ARN_OLD, 'L', RESOURCE_TYPE)) as Record<string, unknown> | undefined;
    expect(observed).toEqual({
      TopicArn: TOPIC_ARN,
      Protocol: 'sqs',
      Endpoint: QUEUE_ARN,
      RawMessageDelivery: true,
      FilterPolicy: { foo: ['bar'] },
    });

    vi.clearAllMocks();
    mockSend.mockResolvedValueOnce({
      Attributes: {
        TopicArn: TOPIC_ARN,
        Protocol: 'sqs',
        Endpoint: QUEUE_ARN,
        RawMessageDelivery: 'false',
        FilterPolicy: '{"foo": ["bar"]}',
        Owner: '1',
        SubscriptionArn: SUB_ARN_OLD,
      },
    });
    mockSend.mockResolvedValueOnce({});

    const result = await provider.update('L', SUB_ARN_OLD, RESOURCE_TYPE, observed!, observed!);

    expect(result.wasReplaced).toBe(false);
    expect(result.physicalId).toBe(SUB_ARN_OLD);
    expect(mockSend.mock.calls.some((c) => c[0] instanceof UnsubscribeCommand)).toBe(false);
    expect(mockSend.mock.calls.some((c) => c[0] instanceof SubscribeCommand)).toBe(false);
    const sets = mockSend.mock.calls
      .filter((c) => c[0] instanceof SetSubscriptionAttributesCommand)
      .map((c) => {
        const input = (c[0] as SetSubscriptionAttributesCommand).input;
        return [input.AttributeName, input.AttributeValue];
      });
    expect(sets).toEqual([['RawMessageDelivery', 'true']]);
  });

  it('returns no-undefined readCurrentState that survives JSON serialization (state save round-trip)', async () => {
    mockSend.mockResolvedValueOnce({
      Attributes: {
        TopicArn: TOPIC_ARN,
        Protocol: 'lambda',
        Endpoint: 'arn:aws:lambda:us-east-1:1:function:f',
        Owner: '1',
        SubscriptionArn: SUB_ARN_OLD,
      },
    });
    mockSend.mockResolvedValueOnce({ Subscriptions: [{ SubscriptionArn: SUB_ARN_OLD }] });
    const observed = await provider.readCurrentState(SUB_ARN_OLD, 'L', RESOURCE_TYPE);
    expect(observed).toBeDefined();
    expect(JSON.parse(JSON.stringify(observed))).toEqual(observed);

    expect(mockSend.mock.calls).toHaveLength(2);
    expect(mockSend.mock.calls[0]?.[0]).toBeInstanceOf(GetSubscriptionAttributesCommand);
    expect(mockSend.mock.calls[1]?.[0]).toBeInstanceOf(ListSubscriptionsByTopicCommand);
  });
});
