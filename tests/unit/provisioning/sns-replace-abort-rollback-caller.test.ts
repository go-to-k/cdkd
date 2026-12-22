import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const warnSpy = vi.hoisted(() => vi.fn());
const send = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sns: { send, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const child = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: warnSpy,
    error: vi.fn(),
    child: vi.fn(function (this: unknown) { return this; }),
  };
  return {
    getLogger: () => ({
      child: () => child,
      debug: vi.fn(),
      info: vi.fn(),
      warn: warnSpy,
      error: vi.fn(),
    }),
  };
});

import {
  replayRollback,
  type CompletedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { isRetryableTransientError } from '../../../src/deployment/retryable-errors.js';
import { GetSubscriptionAttributesCommand } from '@aws-sdk/client-sns';
import { SNSSubscriptionProvider } from '../../../src/provisioning/providers/sns-subscription-provider.js';
import type { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import type { ResourceState } from '../../../src/types/state.js';

const TOPIC = 'arn:aws:sns:us-east-1:123456789012:MyTopic';
const ARN = `${TOPIC}:11111111-1111-1111-1111-111111111111`;
const NEW_ARN = `${TOPIC}:22222222-2222-2222-2222-222222222222`;
const SKIP_REASON = 'malformed physicalId in state — no delete issued';

const OLD_PROPS = { TopicArn: TOPIC, Protocol: 'sqs', Endpoint: 'arn:aws:sqs:us-east-1:1:old' };
const NEW_PROPS = { TopicArn: TOPIC, Protocol: 'sqs', Endpoint: 'arn:aws:sqs:us-east-1:1:new' };

const rollbackLogger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
};

function resourceState(properties: Record<string, unknown>): ResourceState {
  return {
    physicalId: ARN,
    resourceType: 'AWS::SNS::Subscription',
    properties,
    attributes: {},
    dependencies: [],
  };
}

function updateOp(logicalId = 'MySub'): CompletedOperation {
  return {
    logicalId,
    changeType: 'UPDATE',
    resourceType: 'AWS::SNS::Subscription',
    physicalId: ARN,
    previousState: resourceState(OLD_PROPS),
  };
}

function contextFor(provider: SNSSubscriptionProvider): RollbackExecutorContext {
  return {
    providerRegistry: {
      getProviderFor: () => ({ provider, provisionedBy: 'sdk' as const }),
    } as unknown as ProviderRegistry,
    region: 'us-east-1',
    logger: rollbackLogger as unknown as RollbackExecutorContext['logger'],
  };
}

describe("the SNS replacement abort surfaces ONCE through the rollback executor's revert arm (issue #1778)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    send.mockReset();
  });

  /**
   * The hostile reason contains `does not exist`, a retryable pattern, so interpolating it into
   * the message would cause retries.
   */
  it.each([
    ['benign', SKIP_REASON],
    ['hostile', 'malformed physicalId in state — the recorded subscription does not exist'],
  ])(
    'a %s skip reason surfaces after ONE attempt and is counted as one failure',
    async (_kind, reason) => {
      send.mockImplementation((command: unknown) =>
        Promise.resolve(
          command instanceof GetSubscriptionAttributesCommand ? { Attributes: { ...NEW_PROPS } } : undefined
        )
      );
      const provider = new SNSSubscriptionProvider();
      const updateSpy = vi.spyOn(provider, 'update');
      const createSpy = vi.spyOn(provider, 'create');
      vi.spyOn(provider, 'delete').mockResolvedValue({ outcome: 'skipped', reason });

      const stateResources: Record<string, ResourceState> = { MySub: resourceState(NEW_PROPS) };

      const result = await replayRollback(
        [updateOp()],
        stateResources,
        'MyStack',
        contextFor(provider)
      );

      expect(updateSpy).toHaveBeenCalledTimes(1);
      expect(createSpy).not.toHaveBeenCalled();
      expect(send.mock.calls.map(([c]) => c instanceof GetSubscriptionAttributesCommand)).toEqual([true]);

      expect(result.failures).toBe(1);
      expect(result.interrupted).toBe(false);

      const rollbackWarnings = rollbackLogger.warn.mock.calls.map((call) => String(call[0]));
      expect(rollbackWarnings.some((m) => m.includes('Rollback failed for MySub'))).toBe(true);
      expect(rollbackWarnings.some((m) => m.includes('deliver every message twice'))).toBe(true);
      expect(stateResources['MySub']?.properties).toEqual(NEW_PROPS);
    }
  );

  /**
   * The logical id deliberately contains a retryable pattern: only markNonRetryable keeps this
   * abort terminal.
   */
  it('a logical id containing a retryable pattern is still not retried', async () => {
    const provider = new SNSSubscriptionProvider();
    const updateSpy = vi.spyOn(provider, 'update');
    vi.spyOn(provider, 'delete').mockResolvedValue({ outcome: 'skipped', reason: SKIP_REASON });

    const logicalId = 'MyDependencyViolationSub';
    const stateResources: Record<string, ResourceState> = {
      [logicalId]: resourceState(NEW_PROPS),
    };

    const result = await replayRollback(
      [updateOp(logicalId)],
      stateResources,
      'MyStack',
      contextFor(provider)
    );

    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(result.failures).toBe(1);

    const rollbackWarnings = rollbackLogger.warn.mock.calls.map((call) => String(call[0]));
    const abortWarning = rollbackWarnings.find((m) => m.includes('deliver every message twice'));
    expect(abortWarning).toBeDefined();

    // Proves the message would be retried if unmarked, so this test cannot silently go inert.
    const surfaced = String(abortWarning);
    expect(isRetryableTransientError(new Error(surfaced), surfaced)).toBe(true);
  });

  it('INVERTED CONTROL — a successful delete lets the same revert complete', async () => {
    const provider = new SNSSubscriptionProvider();
    const updateSpy = vi.spyOn(provider, 'update');
    vi.spyOn(provider, 'delete').mockResolvedValue(undefined);
    vi.spyOn(provider, 'create').mockResolvedValue({ physicalId: NEW_ARN, attributes: {} });

    const stateResources: Record<string, ResourceState> = { MySub: resourceState(NEW_PROPS) };

    const result = await replayRollback(
      [updateOp()],
      stateResources,
      'MyStack',
      contextFor(provider)
    );

    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(result.failures).toBe(0);
    expect(stateResources['MySub']?.properties).toEqual(OLD_PROPS);
  });
});
