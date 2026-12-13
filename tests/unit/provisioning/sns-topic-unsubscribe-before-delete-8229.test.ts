/**
 * go-to-k/cdkd#8229: an SNS topic's delete unsubscribes its subscriptions
 * BEFORE `DeleteTopic`, on the SDK route, the Cloud Control route and the
 * failed-create cleanup.
 *
 * Measured on real AWS: after `DeleteTopic` (or a Cloud Control
 * `DeleteResource`), each subscription stays in the account-wide
 * `ListSubscriptions`, readable and `Unsubscribe`-able, for over five
 * minutes, and a topic re-created under the same name in that window gets
 * its deliveries next to the subscription cdkd re-creates. Unsubscribing
 * first left nothing behind.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  CreateTopicCommand,
  DeleteTopicCommand,
  ListSubscriptionsByTopicCommand,
  SubscribeCommand,
  UnsubscribeCommand,
} from '@aws-sdk/client-sns';

const { snsSend, ccSend, ownershipSend, snsRegion, warn } = vi.hoisted(() => ({
  snsSend: vi.fn(),
  ccSend: vi.fn(),
  ownershipSend: vi.fn(),
  snsRegion: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sns: {
      send: (command: { constructor: { name: string } }) =>
        command.constructor.name === 'GetTopicAttributesCommand'
          ? ownershipSend(command)
          : snsSend(command),
      config: { region: snsRegion },
    },
    sts: { send: ownershipSend },
    cloudControl: { send: ccSend, config: { region: () => Promise.resolve('us-east-1') } },
    cloudFormation: { send: vi.fn() },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const child = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: (...args: unknown[]) => warn(...args),
    error: vi.fn(),
    child: (): unknown => child,
  };
  return { getLogger: () => child };
});

import { SNSTopicProvider } from '../../../src/provisioning/providers/sns-topic-provider.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';

const TOPIC = 'arn:aws:sns:us-east-1:123456789012:named-topic';
const SUB_A = `${TOPIC}:aaaa-1111`;
const SUB_B = `${TOPIC}:bbbb-2222`;

function awsError(name: string, message: string, status?: number): Error {
  return Object.assign(new Error(message), {
    name,
    ...(status !== undefined && { $metadata: { httpStatusCode: status } }),
  });
}

/**
 * A topic holding `subscriptions` until each is unsubscribed; `stuck` stays
 * listed even after its Unsubscribe answers success.
 */
function wireTopic(subscriptions: string[], opts: { stuck?: string[]; pages?: boolean } = {}) {
  const live = new Set(subscriptions);
  snsSend.mockImplementation(async (command: { constructor: { name: string }; input: any }) => {
    if (command instanceof ListSubscriptionsByTopicCommand) {
      const all = [...live, 'PendingConfirmation'].map((arn) => ({ SubscriptionArn: arn }));
      if (opts.pages === true && command.input.NextToken === undefined) {
        return { Subscriptions: all.slice(0, 1), NextToken: 'page-2' };
      }
      if (opts.pages === true) return { Subscriptions: all.slice(1) };
      return { Subscriptions: all };
    }
    if (command instanceof UnsubscribeCommand) {
      const arn = command.input.SubscriptionArn ?? '';
      if (!(opts.stuck ?? []).includes(arn)) live.delete(arn);
      return {};
    }
    return {};
  });
}

const sent = (): string[] => snsSend.mock.calls.map((c) => c[0].constructor.name);

beforeEach(() => {
  snsRegion.mockResolvedValue('us-east-1');
  ownershipSend.mockImplementation(async (command: { constructor: { name: string } }) => {
    if (command.constructor.name === 'GetCallerIdentityCommand') {
      return { Account: '123456789012', Arn: 'arn:aws:iam::123456789012:user/u' };
    }
    throw awsError('NotFoundException', 'Topic does not exist');
  });
});

describe('SNSTopicProvider.delete unsubscribes before DeleteTopic (go-to-k/cdkd#8229)', () => {
  it('unsubscribes every confirmed subscription, verifies none is left, then deletes the topic', async () => {
    wireTopic([SUB_A, SUB_B]);

    await new SNSTopicProvider().delete('Topic', TOPIC, 'AWS::SNS::Topic');

    expect(sent()).toEqual([
      'ListSubscriptionsByTopicCommand',
      'UnsubscribeCommand',
      'UnsubscribeCommand',
      'ListSubscriptionsByTopicCommand',
      'DeleteTopicCommand',
    ]);
    const unsubscribed = snsSend.mock.calls
      .map((c) => c[0])
      .filter((c) => c instanceof UnsubscribeCommand)
      .map((c) => c.input.SubscriptionArn);
    // The pending-confirmation placeholder names no subscription.
    expect(unsubscribed).toEqual([SUB_A, SUB_B]);
  });

  it('reads every page of the listing', async () => {
    wireTopic([SUB_A, SUB_B], { pages: true });

    await new SNSTopicProvider().delete('Topic', TOPIC, 'AWS::SNS::Topic');

    const unsubscribed = snsSend.mock.calls
      .map((c) => c[0])
      .filter((c) => c instanceof UnsubscribeCommand)
      .map((c) => c.input.SubscriptionArn);
    expect(unsubscribed).toEqual([SUB_A, SUB_B]);
  });

  it('sends one listing and the delete when the topic has no subscription', async () => {
    wireTopic([]);

    await new SNSTopicProvider().delete('Topic', TOPIC, 'AWS::SNS::Topic');

    expect(sent()).toEqual(['ListSubscriptionsByTopicCommand', 'DeleteTopicCommand']);
  });

  it('refuses to delete the topic while a subscription is still listed after Unsubscribe', async () => {
    wireTopic([SUB_A, SUB_B], { stuck: [SUB_B] });

    const error = await new SNSTopicProvider()
      .delete('Topic', TOPIC, 'AWS::SNS::Topic')
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ProvisioningError);
    expect((error as Error).message).toContain('1 subscription(s) are still listed');
    // Not re-wrapped as a second "Failed to delete" prefix.
    expect((error as Error).message.match(/Failed to delete SNS topic/g)).toHaveLength(1);
    expect(sent()).not.toContain('DeleteTopicCommand');
  });

  it('deletes the topic with a warning when the listing is not granted', async () => {
    snsSend.mockImplementation(async (command: unknown) => {
      if (command instanceof ListSubscriptionsByTopicCommand) {
        throw awsError('AuthorizationErrorException', 'not authorized', 403);
      }
      return {};
    });

    await new SNSTopicProvider().delete('Topic', TOPIC, 'AWS::SNS::Topic');

    expect(sent()).toEqual(['ListSubscriptionsByTopicCommand', 'DeleteTopicCommand']);
    expect(String(warn.mock.calls.at(-1)?.[0])).toContain('sns:ListSubscriptionsByTopic');
  });

  it('warns with the unsubscribe command when Unsubscribe is not granted, and deletes the topic', async () => {
    snsSend.mockImplementation(async (command: unknown) => {
      if (command instanceof ListSubscriptionsByTopicCommand) {
        return { Subscriptions: [{ SubscriptionArn: SUB_A }] };
      }
      if (command instanceof UnsubscribeCommand) {
        throw awsError('AuthorizationErrorException', 'not authorized', 403);
      }
      return {};
    });

    await new SNSTopicProvider().delete('Topic', TOPIC, 'AWS::SNS::Topic');

    expect(sent().at(-1)).toBe('DeleteTopicCommand');
    expect(String(warn.mock.calls.at(-1)?.[0])).toContain(
      `aws sns unsubscribe --subscription-arn ${SUB_A}`
    );
  });

  it('leaves a subscription SNS refuses to unsubscribe as pending, and deletes the topic', async () => {
    const live = new Set([SUB_A]);
    snsSend.mockImplementation(async (command: { input: any }) => {
      if (command instanceof ListSubscriptionsByTopicCommand) {
        return { Subscriptions: [...live].map((arn) => ({ SubscriptionArn: arn })) };
      }
      if (command instanceof UnsubscribeCommand) {
        throw awsError(
          'InvalidParameterException',
          'Invalid parameter: Cannot unsubscribe a subscription that is pending confirmation'
        );
      }
      return {};
    });

    await new SNSTopicProvider().delete('Topic', TOPIC, 'AWS::SNS::Topic');

    expect(sent().at(-1)).toBe('DeleteTopicCommand');
  });

  it('treats a topic already gone at the listing as the delete it was', async () => {
    snsSend.mockImplementation(async (command: unknown) => {
      if (command instanceof ListSubscriptionsByTopicCommand) {
        throw awsError('NotFoundException', 'Topic does not exist');
      }
      return {};
    });

    await expect(
      new SNSTopicProvider().delete('Topic', TOPIC, 'AWS::SNS::Topic')
    ).resolves.toBeUndefined();
    expect(sent()).toEqual(['ListSubscriptionsByTopicCommand', 'DeleteTopicCommand']);
  });
});

describe('the Cloud Control route unsubscribes before DeleteResource (go-to-k/cdkd#8229)', () => {
  function wireCc(): string[] {
    const order: string[] = [];
    ccSend.mockImplementation(async (command: { constructor: { name: string } }) => {
      order.push(`cc:${command.constructor.name}`);
      if (command.constructor.name === 'DeleteResourceCommand') {
        return { ProgressEvent: { RequestToken: 'tok-8229' } };
      }
      if (command.constructor.name === 'GetResourceRequestStatusCommand') {
        return { ProgressEvent: { OperationStatus: 'SUCCESS' } };
      }
      return {};
    });
    return order;
  }

  function provider(): CloudControlProvider {
    const p = new CloudControlProvider();
    vi.spyOn(p as unknown as { sleep: (ms: number) => Promise<void> }, 'sleep').mockResolvedValue(
      undefined
    );
    return p;
  }

  it('unsubscribes a CC-routed topic, then sends DeleteResource', async () => {
    const order = wireCc();
    wireTopic([SUB_A]);
    snsSend.mockImplementation(
      ((inner) => async (command: { constructor: { name: string } }) => {
        order.push(`sns:${command.constructor.name}`);
        return inner(command);
      })(snsSend.getMockImplementation()!)
    );

    await provider().delete('Topic', TOPIC, 'AWS::SNS::Topic', {}, { expectedRegion: 'us-east-1' });

    const firstDelete = order.indexOf('cc:DeleteResourceCommand');
    expect(firstDelete).toBeGreaterThan(-1);
    expect(order.slice(0, firstDelete)).toEqual([
      'sns:ListSubscriptionsByTopicCommand',
      'sns:UnsubscribeCommand',
      'sns:ListSubscriptionsByTopicCommand',
    ]);
  });

  it('makes no SNS call for any other type', async () => {
    wireCc();

    await provider().delete('Queue', 'https://sqs/q', 'AWS::SQS::Queue', {}, {
      expectedRegion: 'us-east-1',
    });

    expect(snsSend).not.toHaveBeenCalled();
  });

  it('skips the sweep with a warning when the SNS client targets another region', async () => {
    const order = wireCc();
    wireTopic([SUB_A]);
    snsRegion.mockResolvedValue('eu-west-1');

    await provider().delete('Topic', TOPIC, 'AWS::SNS::Topic', {}, { expectedRegion: 'us-east-1' });

    expect(snsSend).not.toHaveBeenCalled();
    expect(order).toContain('cc:DeleteResourceCommand');
    expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).toContain(
      "client targets region 'eu-west-1'"
    );
  });
});

describe('the failed-create cleanup unsubscribes inline subscriptions (go-to-k/cdkd#8229)', () => {
  it('unsubscribes what the create subscribed before deleting the half-made topic', async () => {
    const live = new Set<string>();
    snsSend.mockImplementation(async (command: { input: any }) => {
      if (command instanceof CreateTopicCommand) return { TopicArn: TOPIC };
      if (command instanceof SubscribeCommand) {
        if (live.size > 0) throw awsError('InvalidParameterException', 'Invalid parameter: Endpoint');
        live.add(SUB_A);
        return { SubscriptionArn: SUB_A };
      }
      if (command instanceof ListSubscriptionsByTopicCommand) {
        return { Subscriptions: [...live].map((arn) => ({ SubscriptionArn: arn })) };
      }
      if (command instanceof UnsubscribeCommand) {
        live.delete(command.input.SubscriptionArn ?? '');
        return {};
      }
      return {};
    });

    await expect(
      new SNSTopicProvider().create('Topic', 'AWS::SNS::Topic', {
        TopicName: 'named-topic',
        Subscription: [
          { Protocol: 'sqs', Endpoint: 'arn:aws:sqs:us-east-1:123456789012:a' },
          { Protocol: 'sqs', Endpoint: 'arn:aws:sqs:us-east-1:123456789012:b' },
        ],
      })
    ).rejects.toThrow('Endpoint');

    const names = sent();
    expect(names.indexOf('UnsubscribeCommand')).toBeGreaterThan(-1);
    expect(names.indexOf('UnsubscribeCommand')).toBeLessThan(names.indexOf('DeleteTopicCommand'));
    expect(live.size).toBe(0);
    expect(
      snsSend.mock.calls.map((c) => c[0]).filter((c) => c instanceof DeleteTopicCommand)
    ).toHaveLength(1);
  });
});
