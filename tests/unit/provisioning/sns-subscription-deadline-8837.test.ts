/**
 * go-to-k/cdkd#8837 round 2: once an SNS subscription update cleared the
 * filter policy it sets back under a new scope, the deadline does not stop
 * the rest: the subscription is never left unfiltered. A plan with no clear
 * stops at the deadline.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import {
  GetSubscriptionAttributesCommand,
  SetSubscriptionAttributesCommand,
  SubscribeCommand,
  UnsubscribeCommand,
} from '@aws-sdk/client-sns';

const mockSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sns: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

const childLogger = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  child: vi.fn(function (this: unknown) {
    return this;
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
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
import { isResourceDeadlineStop, withResourceDeadline } from '../../../src/deployment/resource-deadline.js';

const TYPE = 'AWS::SNS::Subscription';
const TOPIC_ARN = 'arn:aws:sns:us-east-1:123456789012:orders';
const ENDPOINT = 'https://example.com/hook';
const SUB_ARN = `${TOPIC_ARN}:5f2c0b44-0000-4000-8000-000000000001`;
const NEW_SUB_ARN = `${TOPIC_ARN}:9a1d7e30-0000-4000-8000-000000000002`;
const BASE = { TopicArn: TOPIC_ARN, Protocol: 'https', Endpoint: ENDPOINT };
const REVERT = { desiredFromAwsReadback: true } as const;

/** What `GetSubscriptionAttributes` reports for a pending https subscription (measured shape). */
function pending(extra: Record<string, string> = {}): Record<string, string> {
  return {
    SubscriptionArn: SUB_ARN,
    TopicArn: TOPIC_ARN,
    Protocol: 'https',
    Endpoint: ENDPOINT,
    Owner: '123456789012',
    PendingConfirmation: 'true',
    ConfirmationWasAuthenticated: 'false',
    RawMessageDelivery: 'false',
    ...extra,
  };
}

function respond(attributes: Record<string, string>): void {
  mockSend.mockImplementation((command: unknown) => {
    if (command instanceof GetSubscriptionAttributesCommand) {
      return Promise.resolve({ Attributes: attributes });
    }
    if (command instanceof SubscribeCommand) {
      return Promise.resolve({ SubscriptionArn: NEW_SUB_ARN });
    }
    return Promise.resolve({});
  });
}

const sent = (): unknown[] => mockSend.mock.calls.map((c) => c[0] as unknown);
const setCalls = (): Array<[string | undefined, string | undefined]> =>
  sent()
    .filter((c): c is SetSubscriptionAttributesCommand => c instanceof SetSubscriptionAttributesCommand)
    .map((c) => [c.input.AttributeName, c.input.AttributeValue]);

/** The first write answers only after a 1 s deadline fired. */
function slowFirstWrite(): void {
  let first = true;
  const inner = mockSend.getMockImplementation()!;
  mockSend.mockImplementation((command: unknown) => {
    if (command instanceof SetSubscriptionAttributesCommand && first) {
      first = false;
      return new Promise((r) => setTimeout(() => r({}), 5_000));
    }
    return inner(command);
  });
}

async function updateUnderDeadline(run: () => Promise<unknown>): Promise<unknown> {
  let inner!: Promise<unknown>;
  const outer = withResourceDeadline(
    () => {
      inner = run().then(
        () => 'resolved',
        (e: unknown) => e
      );
      return inner;
    },
    { warnAfterMs: 100, timeoutMs: 1_000, onTimeout: () => new Error('deadline fired') }
  ).catch(() => undefined);
  await vi.advanceTimersByTimeAsync(10_000);
  await outer;
  return inner;
}

describe('SNS subscription update under --resource-timeout (#8837)', () => {
  let provider: SNSSubscriptionProvider;
  beforeEach(() => {
    mockSend.mockReset();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    provider = new SNSSubscriptionProvider();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('a cleared filter policy is set back past the deadline', async () => {
    respond(pending({ FilterPolicy: '{"a":["x"]}', FilterPolicyScope: 'MessageAttributes' }));
    slowFirstWrite();
    const nested = { a: { b: ['x'] } };
    const result = await updateUnderDeadline(() =>
      provider.update(
        'Sub',
        SUB_ARN,
        TYPE,
        { ...BASE, FilterPolicy: nested, FilterPolicyScope: 'MessageBody' },
        { ...BASE, FilterPolicy: { a: ['x'] } }
      )
    );
    // The swap runs to its end, then the update stops at the deadline as
    // every swap does (runSwap).
    expect(isResourceDeadlineStop(result)).toBe(true);
    expect(setCalls()).toEqual([
      ['FilterPolicy', ''],
      ['FilterPolicyScope', 'MessageBody'],
      ['FilterPolicy', JSON.stringify(nested)],
    ]);
  });

  it('a plan with no clear sends nothing after the deadline', async () => {
    respond(pending({ FilterPolicy: '{"a":["x"]}' }));
    slowFirstWrite();
    const result = await updateUnderDeadline(() =>
      provider.update(
        'Sub',
        SUB_ARN,
        TYPE,
        { ...BASE, FilterPolicy: { a: ['y'] }, RawMessageDelivery: true },
        { ...BASE, FilterPolicy: { a: ['x'] } }
      )
    );
    expect(result).toBeInstanceOf(Error);
    expect(setCalls()).toHaveLength(1);
  });
});
