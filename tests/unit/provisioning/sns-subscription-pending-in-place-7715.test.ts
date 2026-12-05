/**
 * go-to-k/cdkd#7715: a subscription with a real ARN that is still
 * `PendingConfirmation` (an unconfirmed email / http(s) endpoint) is updated IN
 * PLACE with `SetSubscriptionAttributes`. It used to be re-created, which always
 * failed: SNS refuses `Unsubscribe` on it (so the delete was skipped) and
 * refuses the re-`Subscribe` of the same endpoint with different attributes.
 * Measured on real AWS (us-east-1, 2026-12-05): SNS accepts every mutable
 * attribute on a pending subscription, and a nested policy under a new
 * `MessageBody` scope lands as clear policy -> set scope -> set policy.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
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
import { planSubscriptionAttributes } from '../../../src/provisioning/providers/sns-subscription/attribute-plan.js';
import { isRetryableTransientError } from '../../../src/deployment/retryable-errors.js';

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
const replaced = (): boolean =>
  sent().some((c) => c instanceof UnsubscribeCommand || c instanceof SubscribeCommand);

describe('SNSSubscriptionProvider.update keeps a PendingConfirmation subscription in place (go-to-k/cdkd#7715)', () => {
  let provider: SNSSubscriptionProvider;

  beforeEach(() => {
    mockSend.mockReset();
    provider = new SNSSubscriptionProvider();
  });

  it('applies a DeliveryPolicy member removal with SetSubscriptionAttributes, keeping the ARN (the issue repro)', async () => {
    const held = { healthyRetryPolicy: { numRetries: 5, numMaxDelayRetries: 2 } };
    const desired = { healthyRetryPolicy: { numRetries: 5 } };
    respond(pending({ DeliveryPolicy: JSON.stringify(held) }));
    const result = await provider.update(
      'Sub',
      SUB_ARN,
      TYPE,
      { ...BASE, DeliveryPolicy: desired },
      { ...BASE, DeliveryPolicy: held }
    );
    expect(setCalls()).toEqual([['DeliveryPolicy', JSON.stringify(desired)]]);
    expect(replaced()).toBe(false);
    expect(result).toEqual({ physicalId: SUB_ARN, wasReplaced: false, attributes: { Arn: SUB_ARN } });
  });

  it('turns RawMessageDelivery on in place', async () => {
    respond(pending());
    await provider.update('Sub', SUB_ARN, TYPE, { ...BASE, RawMessageDelivery: true }, { ...BASE });
    expect(setCalls()).toEqual([['RawMessageDelivery', 'true']]);
    expect(replaced()).toBe(false);
  });

  it('applies a cdkd drift --revert in place instead of refusing it', async () => {
    respond(pending({ RawMessageDelivery: 'true' }));
    await provider.update('Sub', SUB_ARN, TYPE, { ...BASE }, { ...BASE }, REVERT);
    expect(setCalls()).toEqual([['RawMessageDelivery', 'false']]);
    expect(replaced()).toBe(false);
  });

  it('sets a new policy under a new scope as clear -> scope -> policy, never re-creating', async () => {
    respond(pending({ FilterPolicy: '{"a":["x"]}', FilterPolicyScope: 'MessageAttributes' }));
    const nested = { a: { b: ['x'] } };
    await provider.update(
      'Sub',
      SUB_ARN,
      TYPE,
      { ...BASE, FilterPolicy: nested, FilterPolicyScope: 'MessageBody' },
      { ...BASE, FilterPolicy: { a: ['x'] } }
    );
    expect(setCalls()).toEqual([
      ['FilterPolicy', ''],
      ['FilterPolicyScope', 'MessageBody'],
      ['FilterPolicy', JSON.stringify(nested)],
    ]);
    expect(replaced()).toBe(false);
  });

  it('skips the clear when no policy is held', async () => {
    respond(pending());
    await provider.update(
      'Sub',
      SUB_ARN,
      TYPE,
      { ...BASE, FilterPolicy: { a: { b: ['x'] } }, FilterPolicyScope: 'MessageBody', RawMessageDelivery: true },
      { ...BASE }
    );
    expect(setCalls()).toEqual([
      ['RawMessageDelivery', 'true'],
      ['FilterPolicyScope', 'MessageBody'],
      ['FilterPolicy', '{"a":{"b":["x"]}}'],
    ]);
    expect(replaced()).toBe(false);
  });

  it('refuses, non-retryably and without any write, a change that must re-create the same endpoint', async () => {
    respond(
      pending({
        Protocol: 'firehose',
        Endpoint: 'arn:aws:firehose:us-east-1:123456789012:deliverystream/s',
        SubscriptionRoleArn: 'arn:aws:iam::123456789012:role/r',
      })
    );
    const props = {
      TopicArn: TOPIC_ARN,
      Protocol: 'firehose',
      Endpoint: 'arn:aws:firehose:us-east-1:123456789012:deliverystream/s',
    };
    const error = await provider.update('Sub', SUB_ARN, TYPE, props, props).then(
      () => new Error('resolved'),
      (e: unknown) => e as Error
    );
    expect(error.message).toMatch(
      /Cannot update SNS subscription Sub: SubscriptionRoleArn removed, which SNS cannot reset, .*pending confirmation/
    );
    // The marker, not the wording: a retryable text still classifies terminal.
    expect(isRetryableTransientError(error, 'Rate exceeded')).toBe(false);
    expect(setCalls()).toEqual([]);
    expect(replaced()).toBe(false);
  });

  it('a drift revert needing that re-creation gets the revert refusal, not the deploy remedy', async () => {
    const props = {
      TopicArn: TOPIC_ARN,
      Protocol: 'firehose',
      Endpoint: 'arn:aws:firehose:us-east-1:123456789012:deliverystream/s',
    };
    respond(pending({ ...props, SubscriptionRoleArn: 'arn:aws:iam::123456789012:role/r' }));
    await expect(provider.update('Sub', SUB_ARN, TYPE, props, props, REVERT)).rejects.toThrow(
      /a drift revert never replaces a resource/
    );
    expect(setCalls()).toEqual([]);
    expect(replaced()).toBe(false);
  });

  /** Fail the scope call after the clear with `failure`; returns the warn lines. */
  async function failAfterClear(failure: Error): Promise<string[]> {
    childLogger.warn.mockClear();
    mockSend.mockImplementation((command: unknown) => {
      if (command instanceof GetSubscriptionAttributesCommand) {
        return Promise.resolve({
          Attributes: pending({ FilterPolicy: '{"a":["x"]}', FilterPolicyScope: 'MessageAttributes' }),
        });
      }
      if (
        command instanceof SetSubscriptionAttributesCommand &&
        command.input.AttributeName === 'FilterPolicyScope'
      ) {
        return Promise.reject(failure);
      }
      return Promise.resolve({});
    });
    await expect(
      provider.update(
        'Sub',
        SUB_ARN,
        TYPE,
        { ...BASE, FilterPolicy: { a: { b: ['x'] } }, FilterPolicyScope: 'MessageBody' },
        { ...BASE }
      )
    ).rejects.toThrow(/Failed to update SNS subscription Sub \(attribute FilterPolicyScope\)/);
    expect(setCalls()).toEqual([
      ['FilterPolicy', ''],
      ['FilterPolicyScope', 'MessageBody'],
    ]);
    return childLogger.warn.mock.calls.map((c) => String(c[0]));
  }

  // A retry re-plans from AWS, where the policy is already gone, so it plans no
  // clear and cannot warn: the warning goes out on EVERY failure after the
  // clear, worded so it holds whether or not a retry later completes.
  it.each([
    ['a terminal failure', Object.assign(new Error('Invalid parameter: FilterPolicyScope'), { name: 'InvalidParameterException' })],
    ['a throttle the engine retries', Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' })],
  ])('warns, conditionally, when %s follows the clear', async (_label, failure) => {
    const warns = await failAfterClear(failure);
    const cleared = warns.filter((w) => /FilterPolicy was cleared/.test(w));
    expect(cleared).toHaveLength(1);
    expect(cleared[0]).toMatch(
      /FilterPolicy was cleared before this call failed; if the update does not complete, it filters nothing until the subscription is updated again \(`cdkd rollback --revert-failed` restores the previous policy, a re-run sets the new one\)/
    );
  });

  it('does not warn once the new policy is set, when a later attribute call fails', async () => {
    childLogger.warn.mockClear();
    mockSend.mockImplementation((command: unknown) => {
      if (command instanceof GetSubscriptionAttributesCommand) {
        return Promise.resolve({
          Attributes: pending({ FilterPolicy: '{"a":["x"]}', FilterPolicyScope: 'MessageAttributes' }),
        });
      }
      if (
        command instanceof SetSubscriptionAttributesCommand &&
        command.input.AttributeName === 'DeliveryPolicy'
      ) {
        return Promise.reject(
          Object.assign(new Error('Invalid parameter: DeliveryPolicy'), { name: 'InvalidParameterException' })
        );
      }
      return Promise.resolve({});
    });
    await expect(
      provider.update(
        'Sub',
        SUB_ARN,
        TYPE,
        {
          ...BASE,
          FilterPolicy: { a: { b: ['x'] } },
          FilterPolicyScope: 'MessageBody',
          DeliveryPolicy: { healthyRetryPolicy: { numRetries: 3 } },
        },
        { ...BASE }
      )
    ).rejects.toThrow(/attribute DeliveryPolicy/);
    expect(setCalls().slice(0, 3)).toEqual([
      ['FilterPolicy', ''],
      ['FilterPolicyScope', 'MessageBody'],
      ['FilterPolicy', '{"a":{"b":["x"]}}'],
    ]);
    expect(childLogger.warn).not.toHaveBeenCalledWith(expect.stringMatching(/FilterPolicy was cleared/));
  });

  it('does not warn when the template removed the policy and a later attribute call fails', async () => {
    childLogger.warn.mockClear();
    mockSend.mockImplementation((command: unknown) => {
      if (command instanceof GetSubscriptionAttributesCommand) {
        return Promise.resolve({ Attributes: pending({ FilterPolicy: '{"a":["x"]}' }) });
      }
      if (
        command instanceof SetSubscriptionAttributesCommand &&
        command.input.AttributeName === 'DeliveryPolicy'
      ) {
        return Promise.reject(new Error('denied'));
      }
      return Promise.resolve({});
    });
    await expect(
      provider.update('Sub', SUB_ARN, TYPE, { ...BASE, DeliveryPolicy: { healthyRetryPolicy: { numRetries: 3 } } }, { ...BASE })
    ).rejects.toThrow(/attribute DeliveryPolicy/);
    expect(setCalls()[0]).toEqual(['FilterPolicy', '']);
    expect(childLogger.warn).not.toHaveBeenCalledWith(
      expect.stringMatching(/FilterPolicy was cleared/)
    );
  });

  it('does not warn about a cleared policy when the failing call came before any clear', async () => {
    childLogger.warn.mockClear();
    mockSend.mockImplementation((command: unknown) => {
      if (command instanceof GetSubscriptionAttributesCommand) {
        return Promise.resolve({ Attributes: pending() });
      }
      if (command instanceof SetSubscriptionAttributesCommand) return Promise.reject(new Error('denied'));
      return Promise.resolve({});
    });
    await expect(
      provider.update('Sub', SUB_ARN, TYPE, { ...BASE, RawMessageDelivery: true }, { ...BASE })
    ).rejects.toThrow(/Failed to update SNS subscription Sub/);
    expect(childLogger.warn).not.toHaveBeenCalledWith(
      expect.stringMatching(/FilterPolicy was cleared/)
    );
  });

  it('still replaces on a create-only field differing from AWS: the new endpoint is a new subscription', async () => {
    respond(pending());
    const result = await provider.update(
      'Sub',
      SUB_ARN,
      TYPE,
      { ...BASE, Endpoint: 'https://example.com/other' },
      { ...BASE }
    );
    expect(result).toMatchObject({ physicalId: NEW_SUB_ARN, wasReplaced: true });
    expect(setCalls()).toEqual([]);
  });

  it('still replaces the PendingConfirmation placeholder id, which names no subscription', async () => {
    respond(pending());
    await provider.update('Sub', 'PendingConfirmation', TYPE, { ...BASE }, { ...BASE });
    expect(sent().some((c) => c instanceof GetSubscriptionAttributesCommand)).toBe(false);
    expect(sent().some((c) => c instanceof SubscribeCommand)).toBe(true);
  });
});

describe('planSubscriptionAttributes: the pendingConfirmation option (go-to-k/cdkd#7715)', () => {
  const current = { FilterPolicy: '{"a":["x"]}', FilterPolicyScope: 'MessageAttributes' };
  const desired = { FilterPolicy: { a: { b: ['x'] } }, FilterPolicyScope: 'MessageBody' };

  it('a confirmed subscription (and the diff, which has no pending flag) still replaces', () => {
    expect(planSubscriptionAttributes(current, desired)).toEqual({
      kind: 'replace',
      reason: 'FilterPolicy and FilterPolicyScope change together',
    });
    expect(planSubscriptionAttributes(current, desired, { pendingConfirmation: false }).kind).toBe(
      'replace'
    );
  });

  it('a pending one stays in place', () => {
    expect(planSubscriptionAttributes(current, desired, { pendingConfirmation: true })).toEqual({
      kind: 'in-place',
      calls: [
        ['FilterPolicy', ''],
        ['FilterPolicyScope', 'MessageBody'],
        ['FilterPolicy', '{"a":{"b":["x"]}}'],
      ],
    });
  });

  it('an emptied policy with a scope change is in place either way (no three-call form)', () => {
    const cleared = { FilterPolicy: '', FilterPolicyScope: 'MessageBody' };
    expect(planSubscriptionAttributes(current, cleared, { pendingConfirmation: true })).toEqual(
      planSubscriptionAttributes(current, cleared)
    );
  });
});
