import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  DescribeEventBusCommand,
  ListTagsForResourceCommand,
  ResourceNotFoundException,
} from '@aws-sdk/client-eventbridge';

const mockSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    eventBridge: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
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

import { EventBridgeBusProvider } from '../../../src/provisioning/providers/eventbridge-bus-provider.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';

describe('EventBridgeBusProvider.readCurrentState', () => {
  let provider: EventBridgeBusProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new EventBridgeBusProvider();
  });

  it('returns CFn-shaped fields from DescribeEventBus (happy path)', async () => {
    mockSend.mockResolvedValueOnce({
      Name: 'my-bus',
      Arn: 'arn:aws:events:us-east-1:123:event-bus/my-bus',
      Description: 'a custom bus',
      KmsKeyIdentifier: 'alias/aws/events',
      DeadLetterConfig: { Arn: 'arn:aws:sqs:us-east-1:123:dlq' },
      Policy: '{"Version":"2012-10-17","Statement":[]}',
    });
    mockSend.mockResolvedValueOnce({ Tags: [] });

    const result = await provider.readCurrentState('my-bus', 'BusLogical', 'AWS::Events::EventBus');

    expect(mockSend.mock.calls[0]?.[0]).toBeInstanceOf(DescribeEventBusCommand);
    expect(mockSend.mock.calls[1]?.[0]).toBeInstanceOf(ListTagsForResourceCommand);
    expect(result).toEqual({
      Name: 'my-bus',
      Description: 'a custom bus',
      KmsKeyIdentifier: 'alias/aws/events',
      DeadLetterConfig: { Arn: 'arn:aws:sqs:us-east-1:123:dlq' },
      Policy: { Version: '2012-10-17', Statement: [] },
      Tags: [],
    });
  });

  it('returns RESOURCE_NOT_FOUND when bus is gone', async () => {
    mockSend.mockRejectedValueOnce(
      new ResourceNotFoundException({ message: 'not found', $metadata: {} })
    );

    const result = await provider.readCurrentState('gone', 'BusLogical', 'AWS::Events::EventBus');

    expect(result).toBe(RESOURCE_NOT_FOUND);
  });

  it('returns RESOURCE_NOT_FOUND when the bus disappears before ListTagsForResource', async () => {
    mockSend.mockResolvedValueOnce({
      Name: 'my-bus',
      Arn: 'arn:aws:events:us-east-1:123:event-bus/my-bus',
    });
    mockSend.mockRejectedValueOnce(
      new ResourceNotFoundException({ message: 'not found', $metadata: {} })
    );

    const result = await provider.readCurrentState('my-bus', 'BusLogical', 'AWS::Events::EventBus');

    expect(result).toBe(RESOURCE_NOT_FOUND);
  });

  it('surfaces Tags from ListTagsForResource with aws:* filtered out', async () => {
    mockSend.mockResolvedValueOnce({
      Name: 'my-bus',
      Arn: 'arn:aws:events:us-east-1:123:event-bus/my-bus',
    });
    mockSend.mockResolvedValueOnce({
      Tags: [
        { Key: 'Foo', Value: 'Bar' },
        { Key: 'aws:cdk:path', Value: 'MyStack/MyBus/Resource' },
      ],
    });

    const result = (await provider.readCurrentState('my-bus', 'BusLogical', 'AWS::Events::EventBus')) as Record<string, unknown> | undefined;
    expect(result?.Tags).toEqual([{ Key: 'Foo', Value: 'Bar' }]);
  });

  it('omits Tags when ListTagsForResource returns no user tags', async () => {
    mockSend.mockResolvedValueOnce({
      Name: 'my-bus',
      Arn: 'arn:aws:events:us-east-1:123:event-bus/my-bus',
    });
    mockSend.mockResolvedValueOnce({
      Tags: [{ Key: 'aws:cdk:path', Value: 'MyStack/MyBus/Resource' }],
    });

    const result = (await provider.readCurrentState('my-bus', 'BusLogical', 'AWS::Events::EventBus')) as Record<string, unknown> | undefined;
    expect(result?.Tags).toEqual([]);
  });

  it('emits LogConfig when DescribeEventBus returns it (#609 backfill)', async () => {
    mockSend.mockResolvedValueOnce({
      Name: 'my-bus',
      Arn: 'arn:aws:events:us-east-1:123:event-bus/my-bus',
      LogConfig: { Level: 'INFO', IncludeDetail: 'FULL' },
    });
    mockSend.mockResolvedValueOnce({ Tags: [] });

    const result = (await provider.readCurrentState('my-bus', 'BusLogical', 'AWS::Events::EventBus')) as Record<string, unknown> | undefined;
    expect(result?.LogConfig).toEqual({ Level: 'INFO', IncludeDetail: 'FULL' });
  });

  it('omits LogConfig when DescribeEventBus does not return it (emit-when-present)', async () => {
    mockSend.mockResolvedValueOnce({
      Name: 'my-bus',
      Arn: 'arn:aws:events:us-east-1:123:event-bus/my-bus',
      // No LogConfig — never configured on this bus.
    });
    mockSend.mockResolvedValueOnce({ Tags: [] });

    const result = await provider.readCurrentState('my-bus', 'BusLogical', 'AWS::Events::EventBus');
    expect(result).not.toHaveProperty('LogConfig');
  });
});

/**
 * Issue #7779: `drift --revert` clears a live DLQ whose baseline records
 * `{ Arn: '' }`, so the capture right after cdkd's own write settles a
 * DECLARED DLQ instead of recording "none" from a read that has not caught up.
 */
describe('EventBridgeBusProvider.readCurrentState settles a declared DeadLetterConfig (issue #7779)', () => {
  const DLQ = 'arn:aws:sqs:us-east-1:123:dlq';
  let provider: EventBridgeBusProvider;

  beforeEach(() => {
    mockSend.mockReset();
    provider = new EventBridgeBusProvider();
    (provider as unknown as { ownWriteRereadDelaysMs: readonly number[] }).ownWriteRereadDelaysMs =
      [0, 0];
  });

  function warn(): ReturnType<typeof vi.fn> {
    return (provider as unknown as { logger: { warn: ReturnType<typeof vi.fn> } }).logger.warn;
  }

  function describeCalls(): number {
    return mockSend.mock.calls.filter((c) => c[0] instanceof DescribeEventBusCommand).length;
  }

  it('re-reads until the declared DLQ shows, and records it', async () => {
    mockSend.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof ListTagsForResourceCommand) return { Tags: [] };
      return describeCalls() === 1 ? { Name: 'b' } : { Name: 'b', DeadLetterConfig: { Arn: DLQ } };
    });

    const result = (await provider.readCurrentState('b', 'Bus', 'AWS::Events::EventBus', {
      DeadLetterConfig: { Arn: DLQ },
    }, { afterOwnWrite: true })) as Record<string, unknown>;

    expect(result['DeadLetterConfig']).toEqual({ Arn: DLQ });
    expect(describeCalls()).toBe(2);
    expect(warn()).not.toHaveBeenCalled();
  });

  it('records the declared DLQ, with a warning, when the reads never show it', async () => {
    mockSend.mockImplementation(async (cmd: unknown) =>
      cmd instanceof ListTagsForResourceCommand ? { Tags: [] } : { Name: 'b' }
    );

    const result = (await provider.readCurrentState('b', 'Bus', 'AWS::Events::EventBus', {
      DeadLetterConfig: { Arn: DLQ },
    }, { afterOwnWrite: true })) as Record<string, unknown>;

    expect(result['DeadLetterConfig']).toEqual({ Arn: DLQ });
    expect(describeCalls()).toBe(3);
    expect(warn()).toHaveBeenCalledTimes(1);
    expect(String(warn().mock.calls[0]?.[0])).toContain('DeadLetterConfig');
  });

  it('makes no extra read when the first read already shows the declared DLQ', async () => {
    mockSend.mockImplementation(async (cmd: unknown) =>
      cmd instanceof ListTagsForResourceCommand
        ? { Tags: [] }
        : { Name: 'b', DeadLetterConfig: { Arn: DLQ } }
    );

    await provider.readCurrentState('b', 'Bus', 'AWS::Events::EventBus', {
      DeadLetterConfig: { Arn: DLQ },
    }, { afterOwnWrite: true });

    expect(describeCalls()).toBe(1);
  });

  it.each([
    ['no DLQ declared', {}, { afterOwnWrite: true }],
    ['DeadLetterConfig: {} declared', { DeadLetterConfig: {} }, { afterOwnWrite: true }],
    ['a read that is not after cdkd\'s own write', { DeadLetterConfig: { Arn: DLQ } }, undefined],
  ])('takes the first answer with %s', async (_label, properties, context) => {
    mockSend.mockImplementation(async (cmd: unknown) =>
      cmd instanceof ListTagsForResourceCommand ? { Tags: [] } : { Name: 'b' }
    );

    const result = (await provider.readCurrentState(
      'b',
      'Bus',
      'AWS::Events::EventBus',
      properties,
      context
    )) as Record<string, unknown>;

    expect(result['DeadLetterConfig']).toEqual({ Arn: '' });
    expect(describeCalls()).toBe(1);
  });
});
