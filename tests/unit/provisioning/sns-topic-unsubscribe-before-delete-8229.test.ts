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
 * first left nothing behind. `DeleteTopic` refuses a topic with an archive
 * policy (`InvalidState`), so the sweep leaves such a topic alone.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  CreateTopicCommand,
  DeleteTopicCommand,
  InvalidParameterException,
  ListSubscriptionsByTopicCommand,
  SubscribeCommand,
  UnsubscribeCommand,
} from '@aws-sdk/client-sns';

const { snsSend, pinnedSend, pinnedRegions, pinnedDestroyed, ccSend, ccRegion, ownershipSend, snsRegion, warn } =
  vi.hoisted(() => ({
    snsSend: vi.fn(),
    pinnedSend: vi.fn(),
    pinnedRegions: [] as string[],
    pinnedDestroyed: [] as boolean[],
    ccSend: vi.fn(),
    ccRegion: vi.fn(),
    ownershipSend: vi.fn(),
    snsRegion: vi.fn(),
    warn: vi.fn(),
  }));

vi.mock('@aws-sdk/client-sns', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-sns')>();
  /** A client the Cloud Control route builds for its own region. */
  class PinnedSNSClient {
    readonly config: { region: () => Promise<string> };
    constructor(options: { region: string }) {
      pinnedRegions.push(options.region);
      this.config = { region: () => Promise.resolve(options.region) };
    }
    send(command: unknown): Promise<unknown> {
      return pinnedSend(command) as Promise<unknown>;
    }
    destroy(): void {
      pinnedDestroyed.push(true);
    }
  }
  return { ...actual, SNSClient: PinnedSNSClient };
});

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
    cloudControl: { send: ccSend, config: { region: ccRegion } },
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
import { isMarkedNotGone } from '../../../src/provisioning/not-gone.js';
import { isDeleteStarted } from '../../../src/provisioning/delete-started.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';

const TOPIC = 'arn:aws:sns:us-east-1:123456789012:named-topic';
const SUB_A = `${TOPIC}:aaaa-1111`;
const SUB_B = `${TOPIC}:bbbb-2222`;
/** A destroy: the name is not created again, so an ungranted sweep warns. */
const DESTROY = { stackDestroy: true } as const;

function awsError(name: string, message: string, status?: number): Error {
  return Object.assign(new Error(message), {
    name,
    ...(status !== undefined && { $metadata: { httpStatusCode: status } }),
  });
}
const denied = (): Error => awsError('AuthorizationErrorException', 'not authorized', 403);
const pendingRefusal = (): Error =>
  new InvalidParameterException({
    message:
      'Invalid parameter: SubscriptionArn Reason: Cannot unsubscribe a subscription that is pending confirmation',
    $metadata: {},
  });

/**
 * A topic holding `subscriptions` until each is unsubscribed; `stuck` stays
 * listed even after its Unsubscribe answers success. Every listing must name
 * the topic, and a second page must carry the first page's token.
 */
function topicSend(subscriptions: string[], opts: { stuck?: string[]; pages?: boolean } = {}) {
  const live = new Set(subscriptions);
  return async (command: { constructor: { name: string }; input: any }): Promise<unknown> => {
    if (command instanceof ListSubscriptionsByTopicCommand) {
      expect(command.input.TopicArn).toBe(TOPIC);
      const all = [...live, 'PendingConfirmation'].map((arn) => ({ SubscriptionArn: arn }));
      if (opts.pages !== true) return { Subscriptions: all };
      if (command.input.NextToken === undefined) {
        return { Subscriptions: all.slice(0, 1), NextToken: 'page-2' };
      }
      expect(command.input.NextToken).toBe('page-2');
      return { Subscriptions: all.slice(1) };
    }
    if (command instanceof UnsubscribeCommand) {
      const arn = command.input.SubscriptionArn ?? '';
      if (!(opts.stuck ?? []).includes(arn)) live.delete(arn);
      return {};
    }
    return {};
  };
}
function wireTopic(subscriptions: string[], opts: { stuck?: string[]; pages?: boolean } = {}) {
  snsSend.mockImplementation(topicSend(subscriptions, opts));
}

const sent = (): string[] => snsSend.mock.calls.map((c) => c[0].constructor.name);
const unsubscribed = (send = snsSend): string[] =>
  send.mock.calls
    .map((c) => c[0])
    .filter((c) => c instanceof UnsubscribeCommand)
    .map((c) => c.input.SubscriptionArn ?? "");
const warned = (): string => warn.mock.calls.map((c) => String(c[0])).join('\n');
const outcome = (p: Promise<unknown>): Promise<unknown> => p.then(() => 'resolved', (e) => e);

beforeEach(() => {
  pinnedRegions.length = 0;
  pinnedDestroyed.length = 0;
  snsRegion.mockResolvedValue('us-east-1');
  ccRegion.mockResolvedValue('us-east-1');
  ownershipSend.mockImplementation(async (command: { constructor: { name: string } }) => {
    if (command.constructor.name === 'GetCallerIdentityCommand') {
      return { Account: '123456789012', Arn: 'arn:aws:iam::123456789012:user/u' };
    }
    throw awsError('NotFoundException', 'Topic does not exist');
  });
});

describe('SNSTopicProvider.delete unsubscribes before DeleteTopic (go-to-k/cdkd#8229)', () => {
  const del = (context?: Record<string, unknown>, properties?: Record<string, unknown>) =>
    new SNSTopicProvider().delete('Topic', TOPIC, 'AWS::SNS::Topic', properties, context);

  it('unsubscribes every confirmed subscription, verifies none is left, then deletes the topic', async () => {
    wireTopic([SUB_A, SUB_B]);

    await del();

    expect(sent()).toEqual([
      'ListSubscriptionsByTopicCommand',
      'UnsubscribeCommand',
      'UnsubscribeCommand',
      'ListSubscriptionsByTopicCommand',
      'DeleteTopicCommand',
    ]);
    // The pending-confirmation placeholder names no subscription.
    expect(unsubscribed()).toEqual([SUB_A, SUB_B]);
  });

  it('reads every page of the listing, with its token', async () => {
    wireTopic([SUB_A, SUB_B], { pages: true });

    await del();

    // The first pass alone reads both pages and removes both.
    const tokens = snsSend.mock.calls
      .map((c) => c[0])
      .filter((c) => c instanceof ListSubscriptionsByTopicCommand)
      .map((c) => c.input.NextToken);
    expect(tokens.slice(0, 2)).toEqual([undefined, 'page-2']);
    expect(sent().slice(0, 4)).toEqual([
      'ListSubscriptionsByTopicCommand',
      'ListSubscriptionsByTopicCommand',
      'UnsubscribeCommand',
      'UnsubscribeCommand',
    ]);
    expect(unsubscribed()).toEqual([SUB_A, SUB_B]);
  });

  it('counts a removal beside a failed unsubscribe in the same batch: delete-started', async () => {
    const inner = topicSend([SUB_A, SUB_B]);
    snsSend.mockImplementation(async (command: any) => {
      if (command instanceof UnsubscribeCommand && command.input.SubscriptionArn === SUB_A) {
        throw awsError('ThrottledException', 'Rate exceeded', 400);
      }
      return inner(command);
    });

    const error = await outcome(del());

    expect(error).toBeInstanceOf(ProvisioningError);
    expect(unsubscribed()).toEqual([SUB_A, SUB_B]);
    expect(isDeleteStarted(error)).toBe(true);
    expect(sent()).not.toContain('DeleteTopicCommand');
  });

  it('sends one listing and the delete when the topic has no subscription', async () => {
    wireTopic([]);

    await del();

    expect(sent()).toEqual(['ListSubscriptionsByTopicCommand', 'DeleteTopicCommand']);
  });

  it('leaves a topic declaring an archive policy alone: DeleteTopic refuses it', async () => {
    wireTopic([SUB_A]);

    await del(undefined, { ArchivePolicy: { MessageRetentionPeriod: '30' } });

    expect(sent()).toEqual(['DeleteTopicCommand']);
  });

  it.each([['{}'], [{}]])('sweeps a topic whose archive policy is empty (%j)', async (archive) => {
    wireTopic([SUB_A]);

    await del(undefined, { ArchivePolicy: archive });

    expect(unsubscribed()).toEqual([SUB_A]);
  });

  it('unsubscribes more subscriptions than one batch holds', async () => {
    const many = Array.from({ length: 19 }, (_, i) => `${TOPIC}:sub-${i}`);
    wireTopic(many);

    await del();

    expect([...unsubscribed()].sort()).toEqual([...many].sort());
    expect(sent().at(-1)).toBe('DeleteTopicCommand');
  });

  it('refuses a recorded region the client does not target before any listing', async () => {
    wireTopic([SUB_A]);

    const error = await outcome(del({ expectedRegion: 'eu-west-1' }));

    expect(error).toBeInstanceOf(Error);
    expect(snsSend).not.toHaveBeenCalled();
  });

  it('unsubscribes again, then refuses the delete while a subscription is still listed', async () => {
    wireTopic([SUB_A, SUB_B], { stuck: [SUB_B] });

    const error = await outcome(del());

    expect(error).toBeInstanceOf(ProvisioningError);
    expect((error as Error).message).toContain('1 subscription(s) are still listed');
    expect((error as Error).message.match(/Failed to delete SNS topic/g)).toHaveLength(1);
    expect(unsubscribed().filter((arn) => arn === SUB_B).length).toBeGreaterThan(1);
    expect(sent()).not.toContain('DeleteTopicCommand');
    // A subscription went first: a replacement must not re-adopt the topic.
    expect(isDeleteStarted(error)).toBe(true);
    expect(isMarkedNotGone(error)).toBe(true);
  });

  it('marks the refusal not-gone, whatever the logical id spells', async () => {
    wireTopic([SUB_A], { stuck: [SUB_A] });

    const error = await outcome(
      new SNSTopicProvider().delete('HandleNotFoundException', TOPIC, 'AWS::SNS::Topic')
    );

    expect(error).toBeInstanceOf(ProvisioningError);
    expect(isMarkedNotGone(error)).toBe(true);
  });

  it('marks a DeleteTopic failure after an unsubscribe as delete-started', async () => {
    const inner = topicSend([SUB_A]);
    snsSend.mockImplementation(async (command: any) => {
      if (command instanceof DeleteTopicCommand) throw awsError('InternalErrorException', 'boom', 500);
      return inner(command);
    });

    const error = await outcome(del());

    expect(error).toBeInstanceOf(ProvisioningError);
    expect(isDeleteStarted(error)).toBe(true);
  });

  it('does not mark a DeleteTopic failure delete-started when nothing was unsubscribed', async () => {
    const inner = topicSend([]);
    snsSend.mockImplementation(async (command: any) => {
      if (command instanceof DeleteTopicCommand) throw awsError('InternalErrorException', 'boom', 500);
      return inner(command);
    });

    const error = await outcome(del());

    expect(error).toBeInstanceOf(ProvisioningError);
    expect(isDeleteStarted(error)).toBe(false);
  });

  it('wraps an unrelated listing failure and sends no delete', async () => {
    snsSend.mockImplementation(async (command: unknown) => {
      if (command instanceof ListSubscriptionsByTopicCommand) {
        throw awsError('ThrottledException', 'Rate exceeded', 400);
      }
      return {};
    });

    const error = await outcome(del());

    expect(error).toBeInstanceOf(ProvisioningError);
    expect((error as Error).message).toContain('Failed to delete SNS topic Topic');
    expect(sent()).not.toContain('DeleteTopicCommand');
  });

  it('treats a subscription already gone at Unsubscribe as removed', async () => {
    const inner = topicSend([SUB_A]);
    snsSend.mockImplementation(async (command: any) => {
      if (command instanceof UnsubscribeCommand) {
        await inner(command);
        throw awsError('NotFoundException', 'Subscription does not exist');
      }
      return inner(command);
    });

    await del();

    expect(sent().at(-1)).toBe('DeleteTopicCommand');
  });

  it('leaves a subscription SNS refuses to unsubscribe as pending, and deletes the topic', async () => {
    snsSend.mockImplementation(async (command: unknown) => {
      if (command instanceof ListSubscriptionsByTopicCommand) {
        return { Subscriptions: [{ SubscriptionArn: SUB_A }] };
      }
      if (command instanceof UnsubscribeCommand) throw pendingRefusal();
      return {};
    });

    await del();

    expect(sent().at(-1)).toBe('DeleteTopicCommand');
  });

  it('treats a topic already gone at the listing as the delete it was', async () => {
    snsSend.mockImplementation(async (command: unknown) => {
      if (command instanceof ListSubscriptionsByTopicCommand) {
        throw awsError('NotFoundException', 'Topic does not exist');
      }
      return {};
    });

    await expect(del()).resolves.toBeUndefined();
    expect(sent()).toEqual(['ListSubscriptionsByTopicCommand', 'DeleteTopicCommand']);
  });

  describe('a sweep the caller is not granted', () => {
    it('warns, masked, and deletes the topic on a destroy when the listing is denied', async () => {
      snsSend.mockImplementation(async (command: unknown) => {
        if (command instanceof ListSubscriptionsByTopicCommand) throw denied();
        return {};
      });

      await new SNSTopicProvider().delete('SecretTopic', TOPIC, 'AWS::SNS::Topic', undefined, {
        ...DESTROY,
        maskSecrets: (t: string) => t.split('SecretTopic').join('***'),
      });

      expect(sent()).toEqual(['ListSubscriptionsByTopicCommand', 'DeleteTopicCommand']);
      expect(warned()).toContain('sns:ListSubscriptionsByTopic');
      expect(warned()).not.toContain('SecretTopic');
    });

    it('warns with the unsubscribe command and deletes the topic on a destroy', async () => {
      snsSend.mockImplementation(async (command: unknown) => {
        if (command instanceof ListSubscriptionsByTopicCommand) {
          return { Subscriptions: [{ SubscriptionArn: SUB_A }] };
        }
        if (command instanceof UnsubscribeCommand) throw denied();
        return {};
      });

      await del({ ...DESTROY, deletionPolicy: 'Delete' });

      expect(sent().at(-1)).toBe('DeleteTopicCommand');
      expect(warned()).toContain(`aws sns unsubscribe --subscription-arn ${SUB_A}`);
    });

    it.each([
      ['listing', 'list', {}],
      ['unsubscribe', 'unsubscribe', {}],
      // The context every replacement / re-create delete carries
      // (`replacementDeleteContext`), and a template removal's.
      ['listing', 'list', { deletionPolicy: 'Delete', maskStackSecretNames: (t: string) => t }],
      ['unsubscribe', 'unsubscribe', { deletionPolicy: 'Retain' }],
    ])(
      'refuses a non-destroy delete when the %s is denied, before DeleteTopic',
      async (_label, which, context: Record<string, unknown>) => {
        snsSend.mockImplementation(async (command: unknown) => {
          if (command instanceof ListSubscriptionsByTopicCommand) {
            if (which === 'list') throw denied();
            return { Subscriptions: [{ SubscriptionArn: SUB_A }] };
          }
          if (command instanceof UnsubscribeCommand) throw denied();
          return {};
        });

        const error = await outcome(del(context));

        expect(error).toBeInstanceOf(ProvisioningError);
        expect(isMarkedNonRetryable(error)).toBe(true);
        expect(isMarkedNotGone(error)).toBe(true);
        expect(sent()).not.toContain('DeleteTopicCommand');
      }
    );
  });
});

describe('the Cloud Control route unsubscribes before DeleteResource (go-to-k/cdkd#8229)', () => {
  function wireCc(opts: { deleteFails?: boolean } = {}): string[] {
    const order: string[] = [];
    ccSend.mockImplementation(async (command: { constructor: { name: string } }) => {
      order.push(`cc:${command.constructor.name}`);
      if (command.constructor.name === 'DeleteResourceCommand') {
        if (opts.deleteFails === true) {
          throw awsError('GeneralServiceException', 'handler failed', 400);
        }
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
  const ccDelete = (context: Record<string, unknown> = { expectedRegion: 'us-east-1' }) =>
    provider().delete('Topic', TOPIC, 'AWS::SNS::Topic', {}, context);

  it('unsubscribes a CC-routed topic, then sends DeleteResource', async () => {
    const order = wireCc();
    const inner = topicSend([SUB_A]);
    snsSend.mockImplementation(async (command: { constructor: { name: string } }) => {
      order.push(`sns:${command.constructor.name}`);
      return inner(command as never);
    });

    await ccDelete();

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
    expect(pinnedSend).not.toHaveBeenCalled();
  });

  it('sweeps through a client in the Cloud Control region when the ambient one targets another', async () => {
    const order = wireCc();
    snsRegion.mockResolvedValue('eu-west-1');
    pinnedSend.mockImplementation(topicSend([SUB_A]));

    await ccDelete();

    expect(pinnedRegions).toEqual(['us-east-1']);
    expect(pinnedDestroyed).toEqual([true]);
    expect(unsubscribed(pinnedSend)).toEqual([SUB_A]);
    expect(snsSend).not.toHaveBeenCalled();
    expect(order).toContain('cc:DeleteResourceCommand');
  });

  it.each([
    ['refuses a re-create delete', {}, true],
    ['warns and deletes on a destroy', DESTROY, false],
  ])(
    'with no resolvable Cloud Control region it %s',
    async (_label, context: Record<string, unknown>, refuses) => {
      const order = wireCc();
      ccRegion.mockResolvedValue('');
      wireTopic([SUB_A]);

      const error = await outcome(ccDelete(context));

      expect(snsSend).not.toHaveBeenCalled();
      if (refuses) {
        expect(error).toBeInstanceOf(ProvisioningError);
        expect(isMarkedNotGone(error)).toBe(true);
        expect(order).not.toContain('cc:DeleteResourceCommand');
      } else {
        expect(warned()).toContain('could not resolve the Cloud Control client');
      }
    }
  );

  it('refuses DeleteResource while a subscription is still listed', async () => {
    const order = wireCc();
    wireTopic([SUB_A], { stuck: [SUB_A] });

    const error = await outcome(ccDelete());

    expect(error).toBeInstanceOf(ProvisioningError);
    expect(isDeleteStarted(error)).toBe(true);
    expect(order).not.toContain('cc:DeleteResourceCommand');
  });

  it('wraps an unrelated sweep failure by its class and marks it not-gone', async () => {
    wireCc();
    snsSend.mockImplementation(async () => {
      throw awsError('ThrottledException', 'Rate exceeded for arn:aws:iam::123456789012:role/x', 400);
    });

    const error = await outcome(ccDelete());

    expect(error).toBeInstanceOf(ProvisioningError);
    expect((error as Error).message).toContain('Failed to delete SNS topic Topic');
    expect(isMarkedNotGone(error)).toBe(true);
    // By its class (go-to-k/cdkd#2319): AWS's text names the caller's role.
    expect((error as Error).message).not.toContain('role/x');
    expect(isDeleteStarted(error)).toBe(false);
  });

  it('marks an unrelated failure beside a removal in the same batch delete-started', async () => {
    const order = wireCc();
    const inner = topicSend([SUB_A, SUB_B]);
    snsSend.mockImplementation(async (command: any) => {
      if (command instanceof UnsubscribeCommand && command.input.SubscriptionArn === SUB_B) {
        throw awsError('ThrottledException', 'Rate exceeded', 400);
      }
      return inner(command);
    });

    const error = await outcome(ccDelete());

    expect(error).toBeInstanceOf(ProvisioningError);
    expect(isDeleteStarted(error)).toBe(true);
    expect(order).not.toContain('cc:DeleteResourceCommand');
  });

  it('leaves a topic declaring an archive policy alone on Cloud Control too', async () => {
    const order = wireCc();
    wireTopic([SUB_A]);

    await provider().delete(
      'Topic',
      TOPIC,
      'AWS::SNS::Topic',
      { ArchivePolicy: { MessageRetentionPeriod: '30' } },
      { expectedRegion: 'us-east-1' }
    );

    expect(snsSend).not.toHaveBeenCalled();
    expect(order).toContain('cc:DeleteResourceCommand');
  });

  it('marks a DeleteResource failure after an unsubscribe as delete-started', async () => {
    wireCc({ deleteFails: true });
    wireTopic([SUB_A]);

    const error = await outcome(ccDelete());

    expect(error).toBeInstanceOf(Error);
    expect(isDeleteStarted(error)).toBe(true);
  });
});

describe('the failed-create cleanup unsubscribes inline subscriptions (go-to-k/cdkd#8229)', () => {
  const ENDPOINTS = [
    { Protocol: 'sqs', Endpoint: 'arn:aws:sqs:us-east-1:123456789012:a' },
    { Protocol: 'sqs', Endpoint: 'arn:aws:sqs:us-east-1:123456789012:b' },
  ];

  /** CreateTopic answers; the second Subscribe fails, after the first landed. */
  function wireCreate(opts: { stuck?: boolean } = {}): Set<string> {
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
        if (opts.stuck !== true) live.delete(command.input.SubscriptionArn ?? '');
        return {};
      }
      return {};
    });
    return live;
  }

  it('unsubscribes what the create subscribed before deleting the half-made topic', async () => {
    const live = wireCreate();

    await expect(
      new SNSTopicProvider().create('Topic', 'AWS::SNS::Topic', {
        TopicName: 'named-topic',
        Subscription: ENDPOINTS,
      })
    ).rejects.toThrow('Endpoint');

    const names = sent();
    expect(names.indexOf('UnsubscribeCommand')).toBeGreaterThan(-1);
    expect(names.indexOf('UnsubscribeCommand')).toBeLessThan(names.indexOf('DeleteTopicCommand'));
    expect(live.size).toBe(0);
    expect(names.filter((n) => n === 'DeleteTopicCommand')).toHaveLength(1);
  });

  it('keeps the original error and reports the topic left behind when the sweep refuses', async () => {
    wireCreate({ stuck: true });

    await expect(
      new SNSTopicProvider().create('Topic', 'AWS::SNS::Topic', {
        TopicName: 'named-topic',
        Subscription: ENDPOINTS,
      })
    ).rejects.toThrow('Endpoint');

    expect(sent()).not.toContain('DeleteTopicCommand');
    expect(warned()).toContain('aws sns list-subscriptions-by-topic');
    expect(warned()).toContain('aws sns delete-topic');
  });

  it('makes no listing call for a topic with an archive policy: DeleteTopic refuses it', async () => {
    const live = wireCreate();
    const inner = snsSend.getMockImplementation()!;
    snsSend.mockImplementation(async (command: any) => {
      if (command instanceof DeleteTopicCommand) {
        throw awsError('InvalidStateException', 'Invalid state: Cannot delete a topic with an ArchivePolicy');
      }
      return inner(command);
    });

    await expect(
      new SNSTopicProvider().create('Topic', 'AWS::SNS::Topic', {
        TopicName: 'named-topic.fifo',
        FifoTopic: true,
        ArchivePolicy: { MessageRetentionPeriod: '30' },
        Subscription: ENDPOINTS,
      })
    ).rejects.toThrow('Endpoint');

    expect(sent()).not.toContain('ListSubscriptionsByTopicCommand');
    expect(live.size).toBe(1);
    // The remedy removes the archive policy before the delete it names.
    expect(warned()).toContain(`aws sns set-topic-attributes --topic-arn ${TOPIC} --attribute-name ArchivePolicy`);
    expect(warned()).toContain('aws sns delete-topic');
  });

  it('makes no listing call when the template declares no inline subscription', async () => {
    snsSend.mockImplementation(async (command: { constructor: { name: string } }) => {
      if (command instanceof CreateTopicCommand) return { TopicArn: TOPIC };
      if (command.constructor.name === 'SetTopicAttributesCommand') {
        throw awsError('InvalidParameterException', 'Invalid parameter: DataProtectionPolicy');
      }
      return {};
    });

    await expect(
      new SNSTopicProvider().create('Topic', 'AWS::SNS::Topic', {
        TopicName: 'named-topic',
        DataProtectionPolicy: { Name: 'p' },
      })
    ).rejects.toThrow('DataProtectionPolicy');

    expect(sent()).not.toContain('ListSubscriptionsByTopicCommand');
    expect(sent()).toContain('DeleteTopicCommand');
  });
});
