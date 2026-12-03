import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  ConflictException,
  ValidationException,
} from '@aws-sdk/client-bedrock-agentcore-control';

// go-to-k/cdkd#7653: DeleteEvaluator refuses a delete landing while another
// evaluator's delete is in flight; the provider re-sends it.
const mockSend = vi.fn();

vi.mock('../../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    bedrockAgentCoreControl: {
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    },
  }),
}));

// The provider's Ctrl-C watch, driven by the test.
const interrupt = { latched: false };
vi.mock('../../../../src/provisioning/interrupt-watch.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/provisioning/interrupt-watch.js')>();
  return {
    ...actual,
    startInterruptWatch: () => ({
      isInterrupted: () => interrupt.latched,
      onInterrupted: () => new Error('Interrupted by Ctrl-C'),
      dispose: () => undefined,
    }),
  };
});

vi.mock('../../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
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

import {
  AgentCoreEvaluatorProvider,
  CONCURRENT_DELETE_RETRY,
  isConcurrentEvaluatorDelete,
} from '../../../../src/provisioning/providers/agentcore-evaluator-provider.js';
import {
  isMarkedNonRetryable,
  isRetryableTransientError,
  retryClassificationText,
} from '../../../../src/deployment/retryable-errors.js';

const TYPE = 'AWS::BedrockAgentCore::Evaluator';
const ARN =
  'arn:aws:bedrock-agentcore:us-east-1:123456789012:evaluator/cdkd_integ_agentcore_evaluator-Q30Z5l5hMV';

// AWS's measured wording (us-east-1, 2026-12-03).
const concurrent = (): ConflictException =>
  new ConflictException({
    $metadata: { httpStatusCode: 409 },
    message: 'Concurrent Modification of Evaluator, please wait and try again',
  });
const locked = (): ValidationException =>
  new ValidationException({
    $metadata: { httpStatusCode: 400 },
    reason: undefined,
    message:
      'Cannot delete a locked evaluator. Please remove evaluator from all active online evaluation configurations before deleting',
  });

class FastProvider extends AgentCoreEvaluatorProvider {
  constructor() {
    super();
    this.concurrentDeleteSleep = () => Promise.resolve();
  }
}

describe('AgentCoreEvaluatorProvider.delete concurrent-delete refusal (go-to-k/cdkd#7653)', () => {
  let provider: AgentCoreEvaluatorProvider;

  beforeEach(() => {
    mockSend.mockReset();
    interrupt.latched = false;
    provider = new FastProvider();
  });

  it('re-sends a delete refused for another evaluator in-flight delete until AWS accepts it', async () => {
    mockSend
      .mockRejectedValueOnce(concurrent())
      .mockRejectedValueOnce(concurrent())
      .mockResolvedValueOnce({ status: 'DELETING' });

    await expect(provider.delete('CodeEvaluator', ARN, TYPE)).resolves.toBeUndefined();

    expect(mockSend).toHaveBeenCalledTimes(3);
    for (const [command] of mockSend.mock.calls) {
      expect(command.constructor.name).toBe('DeleteEvaluatorCommand');
      expect(command.input.evaluatorId).toBe('cdkd_integ_agentcore_evaluator-Q30Z5l5hMV');
    }
  });

  it('stops after the bounded retries and fails the delete', async () => {
    mockSend.mockRejectedValue(concurrent());

    await expect(provider.delete('CodeEvaluator', ARN, TYPE)).rejects.toThrow(
      'Failed to delete BedrockAgentCore Evaluator CodeEvaluator: ConflictException'
    );
    // The first send plus one per retry.
    expect(mockSend).toHaveBeenCalledTimes(1 + CONCURRENT_DELETE_RETRY.maxRetries);
  });

  it('stops re-sending on Ctrl-C during the wait', async () => {
    mockSend.mockImplementation(() => {
      // Ctrl-C arrives while the first refusal's wait is running.
      interrupt.latched = true;
      return Promise.reject(concurrent());
    });

    await expect(provider.delete('CodeEvaluator', ARN, TYPE)).rejects.toThrow(
      'Interrupted by Ctrl-C'
    );
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  it('does not retry a ConflictException that is not a concurrent modification', async () => {
    mockSend.mockRejectedValue(
      new ConflictException({ $metadata: { httpStatusCode: 409 }, message: 'something else' })
    );

    await expect(provider.delete('CodeEvaluator', ARN, TYPE)).rejects.toThrow(
      'Failed to delete BedrockAgentCore Evaluator CodeEvaluator'
    );
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  it('never retries an evaluator an online evaluation configuration still uses, and names the holder', async () => {
    mockSend.mockRejectedValue(locked());

    const error = await provider.delete('CodeEvaluator', ARN, TYPE).then(
      () => undefined,
      (e: unknown) => e
    );

    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('ValidationException');
    expect((error as Error).message).toContain(
      'an active online evaluation configuration still uses it'
    );
    // The engine's outer delete retry must not take it either.
    expect(
      !isMarkedNonRetryable(error) &&
        isRetryableTransientError(error, retryClassificationText(error))
    ).toBe(false);
  });

  it('classifies only the measured refusal', () => {
    expect(isConcurrentEvaluatorDelete(concurrent())).toBe(true);
    expect(isConcurrentEvaluatorDelete(locked())).toBe(false);
    expect(isConcurrentEvaluatorDelete(new Error('Concurrent Modification'))).toBe(false);
    expect(isConcurrentEvaluatorDelete('ConflictException')).toBe(false);
  });

  it('keeps the budget above the measured 13.4 s window (30-way) and bounded', () => {
    const { initialDelayMs, maxDelayMs, maxRetries } = CONCURRENT_DELETE_RETRY;
    let total = 0;
    for (let i = 0; i < maxRetries; i++) total += Math.min(initialDelayMs * 2 ** i, maxDelayMs);
    expect(total).toBeGreaterThan(13_400);
    expect(total).toBeLessThanOrEqual(40_000);
  });
});
