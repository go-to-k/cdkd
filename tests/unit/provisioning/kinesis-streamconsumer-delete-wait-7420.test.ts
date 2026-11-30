import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

// Issue #7420: a deregistered consumer stays DELETING for a few seconds and
// keeps its name on the stream, so delete() returns only once it is gone.

const mockSend = vi.fn();

vi.mock('@aws-sdk/client-kinesis', async () => {
  const actual = await vi.importActual<typeof import('@aws-sdk/client-kinesis')>(
    '@aws-sdk/client-kinesis'
  );
  return {
    ...actual,
    KinesisClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

vi.mock('../../../src/utils/logger.js', () => {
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
  DeregisterStreamConsumerCommand,
  DescribeStreamConsumerCommand,
  ResourceNotFoundException,
} from '@aws-sdk/client-kinesis';
import { KinesisStreamConsumerProvider } from '../../../src/provisioning/providers/kinesis-streamconsumer-provider.js';

const ARN = 'arn:aws:kinesis:us-east-1:123456789012:stream/s/consumer/c1:1700000000';
const TYPE = 'AWS::Kinesis::StreamConsumer';
const notFound = () => new ResourceNotFoundException({ message: 'not found', $metadata: {} });

const sent = () => mockSend.mock.calls.map((c) => (c[0] as object).constructor.name);

describe('KinesisStreamConsumerProvider.delete waits until the consumer is gone (#7420)', () => {
  let provider: KinesisStreamConsumerProvider;

  beforeEach(() => {
    vi.useFakeTimers();
    provider = new KinesisStreamConsumerProvider();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns only after DescribeStreamConsumer reports it gone', async () => {
    const describes = [{ ConsumerDescription: { ConsumerStatus: 'DELETING' } }];
    mockSend.mockImplementation(async (command: object) => {
      if (command instanceof DeregisterStreamConsumerCommand) return {};
      if (command instanceof DescribeStreamConsumerCommand) {
        const next = describes.shift();
        if (next === undefined) throw notFound();
        return next;
      }
      throw new Error(`unexpected ${command.constructor.name}`);
    });

    let settled = false;
    const done = provider.delete('C', ARN, TYPE).then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    await done;

    expect(sent()).toEqual([
      'DeregisterStreamConsumerCommand',
      'DescribeStreamConsumerCommand',
      'DescribeStreamConsumerCommand',
    ]);
    const describe = mockSend.mock.calls[1][0] as DescribeStreamConsumerCommand;
    expect(describe.input).toEqual({ ConsumerARN: ARN });
  });

  it('a status read that is denied warns and returns, never reading it as gone silently', async () => {
    const denied = Object.assign(new Error('not authorized to perform kinesis:DescribeStreamConsumer'), {
      name: 'AccessDeniedException',
    });
    mockSend.mockImplementation(async (command: object) => {
      if (command instanceof DeregisterStreamConsumerCommand) return {};
      if (command instanceof DescribeStreamConsumerCommand) throw denied;
      throw new Error(`unexpected ${command.constructor.name}`);
    });

    await provider.delete('C', ARN, TYPE);

    const { getLogger } = await import('../../../src/utils/logger.js');
    const logger = getLogger().child('x') as unknown as { warn: ReturnType<typeof vi.fn>; debug: ReturnType<typeof vi.fn> };
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(String(logger.warn.mock.calls[0][0])).toContain('could not be read');
    expect(logger.debug).not.toHaveBeenCalledWith(expect.stringContaining('is gone'));
  });

  it('an already-gone consumer is an idempotent delete with no wait', async () => {
    mockSend.mockRejectedValueOnce(notFound());

    await provider.delete('C', ARN, TYPE);

    expect(sent()).toEqual(['DeregisterStreamConsumerCommand']);
  });
});
