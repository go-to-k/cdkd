import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { SetTopicAttributesCommand } from '@aws-sdk/client-sns';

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

import { SNSTopicProvider } from '../../../src/provisioning/providers/sns-topic-provider.js';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';

const TOPIC_ARN = 'arn:aws:sns:us-east-1:123456789012:my-topic.fifo';

/**
 * go-to-k/cdkd#8000 — `SetTopicAttributes` refuses `''` for `SignatureVersion`
 * (`Invalid value '[null]'. Must be 1 or 2.`), and CloudFormation resets a
 * removed one to `1` on a forward removal and on a rollback (measured us-east-1
 * 2026-12-10). The attributes after it in the update loop must be reached too:
 * the refusal used to stop a rollback half-way.
 */
describe('SNSTopicProvider SignatureVersion removal (go-to-k/cdkd#8000)', () => {
  let provider: SNSTopicProvider;

  beforeEach(() => {
    mockSend.mockImplementation((cmd: unknown) => {
      if (cmd instanceof SetTopicAttributesCommand) {
        const input = cmd.input as { AttributeName: string; AttributeValue: string };
        // SNS refuses an empty SignatureVersion; model it so a regression fails loudly.
        if (input.AttributeName === 'SignatureVersion' && !['1', '2'].includes(input.AttributeValue)) {
          return Promise.reject(
            Object.assign(new Error("Invalid parameter: SignatureVersion: Invalid value '[null]'. Must be 1 or 2."), {
              name: 'InvalidParameterException',
            })
          );
        }
      }
      return Promise.resolve({});
    });
    provider = new SNSTopicProvider();
  });

  const setAttrCalls = () =>
    mockSend.mock.calls
      .filter((c) => c[0] instanceof SetTopicAttributesCommand)
      .map((c) => {
        const input = c[0].input as { AttributeName: string; AttributeValue: string };
        return [input.AttributeName, input.AttributeValue];
      });

  it('a removed SignatureVersion is reset to 1, never to the empty string SNS refuses', async () => {
    await provider.update(
      'L',
      TOPIC_ARN,
      'AWS::SNS::Topic',
      { TopicName: 'my-topic.fifo', FifoTopic: true },
      { TopicName: 'my-topic.fifo', FifoTopic: true, SignatureVersion: '2' }
    );

    expect(setAttrCalls()).toEqual([['SignatureVersion', '1']]);
  });

  it('a desired empty SignatureVersion (a drift --revert readback of an unset topic) is sent as 1', async () => {
    await provider.update(
      'L',
      TOPIC_ARN,
      'AWS::SNS::Topic',
      { TopicName: 'my-topic.fifo', SignatureVersion: '' },
      { TopicName: 'my-topic.fifo', SignatureVersion: '2' }
    );

    expect(setAttrCalls()).toEqual([['SignatureVersion', '1']]);
  });

  it('the rollback shape: every attribute after SignatureVersion is still reverted', async () => {
    // The v2 record of the hunt's repro, reverted to the v1 record.
    await provider.update(
      'L',
      TOPIC_ARN,
      'AWS::SNS::Topic',
      { TopicName: 'my-topic.fifo', FifoTopic: true, DisplayName: 'v1' },
      {
        TopicName: 'my-topic.fifo',
        FifoTopic: true,
        DisplayName: 'v2',
        TracingConfig: 'Active',
        SignatureVersion: '2',
        ArchivePolicy: { MessageRetentionPeriod: 7 },
      }
    );

    expect(setAttrCalls()).toEqual([
      ['DisplayName', 'v1'],
      ['TracingConfig', 'PassThrough'],
      ['SignatureVersion', '1'],
      ['ArchivePolicy', '{}'],
    ]);
  });

  it('a declared SignatureVersion is still sent verbatim', async () => {
    await provider.update(
      'L',
      TOPIC_ARN,
      'AWS::SNS::Topic',
      { TopicName: 'my-topic.fifo', SignatureVersion: '2' },
      { TopicName: 'my-topic.fifo' }
    );

    expect(setAttrCalls()).toEqual([['SignatureVersion', '2']]);
  });

  it('FifoThroughputScope keeps the empty-string arm: CloudFormation still refuses that removal', async () => {
    mockSend.mockResolvedValue({});
    await provider.update(
      'L',
      TOPIC_ARN,
      'AWS::SNS::Topic',
      { TopicName: 'my-topic.fifo', FifoTopic: true },
      { TopicName: 'my-topic.fifo', FifoTopic: true, FifoThroughputScope: 'MessageGroup' }
    );

    expect(setAttrCalls()).toEqual([['FifoThroughputScope', '']]);
  });

  // A topic that never set SignatureVersion reads back as '' (readCurrentState),
  // while a removal or a `drift --revert` leaves it at 1.
  const sigDrift = (baseline: unknown, live: unknown) =>
    calculateResourceDrift(
      provider.canonicalizeDriftProperties('AWS::SNS::Topic', { SignatureVersion: baseline }),
      provider.canonicalizeDriftProperties('AWS::SNS::Topic', { SignatureVersion: live })
    );

  it('drift: an unset baseline against a reset to 1 is NOT drift, in either order', () => {
    expect(sigDrift('', '1')).toEqual([]);
    expect(sigDrift('1', '')).toEqual([]);
    expect(sigDrift(1, '')).toEqual([]);
  });

  it('drift: 2 against an unset or 1 side IS drift', () => {
    expect(sigDrift('', '2')).not.toEqual([]);
    expect(sigDrift('1', '2')).not.toEqual([]);
  });

  it('drift fold keeps the TracingConfig fold and leaves other keys alone', () => {
    expect(
      provider.canonicalizeDriftProperties('AWS::SNS::Topic', {
        TracingConfig: 'PassThrough',
        SignatureVersion: '1',
        DisplayName: '1',
      })
    ).toEqual({ TracingConfig: '', SignatureVersion: '', DisplayName: '1' });
  });
});
