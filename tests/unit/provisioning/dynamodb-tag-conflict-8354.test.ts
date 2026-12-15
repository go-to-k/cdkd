import { withRetry } from '../../../src/deployment/retry.js';
import fc from 'fast-check';
import { sendAfterTableTags } from '../../../src/provisioning/dynamodb-tag-conflict.js';
import {
  disarmInterruptWatchForTests,
  interruptWatchTestSeam,
  InterruptedWaitError,
} from '../../../src/provisioning/interrupt-watch.js';
import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  type DynamoDBClient,
  TagResourceCommand,
  UntagResourceCommand,
} from '@aws-sdk/client-dynamodb';
import { deleteTableWithIndexBusyRetry } from '../../../src/provisioning/dynamodb-index-busy-delete.js';
import { applyTagDiff } from '../../../src/provisioning/providers/dynamodb-table/table-settings.js';
import {
  applyCrossRegionReplicaTagsDiff,
  applyTagDiffOnClient,
} from '../../../src/provisioning/providers/dynamodb-globaltable/update.js';

const busy = (deleting = false) =>
  Object.assign(
    new Error(
      (deleting
        ? 'Attempt to change a resource which is still in use: '
        : 'Subscriber limit exceeded: ') + 'Table tags are being updated: example'
    ),
    { name: deleting ? 'ResourceInUseException' : 'LimitExceededException' }
  );

const before = [{ Key: 'Old', Value: 'v' }];
const after = [{ Key: 'New', Value: 'v' }];
const arn = 'arn:aws:dynamodb:us-east-1:000000000000:table/example';

describe('DynamoDB table tags still applying (#8354)', () => {
  const logger = { debug: vi.fn(), warn: vi.fn() };
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it.each(['Table', 'GlobalTable', 'Replica'] as const)(
    'replays only a refused %s write',
    async (route) => {
      const send = vi
        .fn()
        .mockRejectedValueOnce(busy())
        .mockResolvedValueOnce({})
        .mockRejectedValueOnce(busy())
        .mockResolvedValueOnce({});
      const client = { send } as unknown as DynamoDBClient;
      const provider = {
        logger,
        dynamoDBClient: client,
        applyTagDiffOnClient,
        getRegionalClient: () => client,
        replicaArnForRegion: () => arn.replace('us-east-1', 'us-west-2'),
      };
      const run =
        route === 'Table'
          ? applyTagDiff.call(
              provider as unknown as ThisParameterType<typeof applyTagDiff>,
              arn,
              'AWS::DynamoDB::Table',
              'Table',
              before,
              after
            )
          : route === 'GlobalTable'
            ? applyTagDiffOnClient.call(
                provider as unknown as ThisParameterType<typeof applyTagDiffOnClient>,
                client,
                arn,
                'AWS::DynamoDB::GlobalTable',
                'Table',
                before,
                after
              )
            : applyCrossRegionReplicaTagsDiff.call(
                provider as unknown as ThisParameterType<typeof applyCrossRegionReplicaTagsDiff>,
                arn,
                'us-west-2',
                before,
                after,
                'AWS::DynamoDB::GlobalTable',
                'Table',
                'example'
              );
      const check = expect(run).resolves.toBeUndefined();
      await Promise.all([check, vi.runAllTimersAsync()]);
      const commands = send.mock.calls.map(([command]) => command);
      expect(commands.map((c) => c.constructor)).toEqual([
        UntagResourceCommand,
        UntagResourceCommand,
        TagResourceCommand,
        TagResourceCommand,
      ]);
      const ResourceArn = route === 'Replica' ? arn.replace('us-east-1', 'us-west-2') : arn;
      expect(commands.map((c) => c.input)).toEqual([
        ...Array(2).fill({ ResourceArn, TagKeys: ['Old'] }),
        ...Array(2).fill({ ResourceArn, Tags: after }),
      ]);
    }
  );

  it('retries a refused delete without polling indexes or repeating an accepted delete', async () => {
    const reArm = vi.fn();
    const deleteTable = vi.fn().mockRejectedValueOnce(busy(true)).mockResolvedValueOnce(undefined);
    const run = deleteTableWithIndexBusyRetry({
      logicalId: 'Table',
      physicalId: 'example',
      typeLabel: 'table',
      maxRetries: 1,
      reArm,
      deleteTable,
      sleepSeam: {},
      logger: logger as unknown as Parameters<typeof deleteTableWithIndexBusyRetry>[0]['logger'],
    });
    const check = expect(run).resolves.toBeUndefined();
    await Promise.all([check, vi.runAllTimersAsync()]);
    expect(deleteTable).toHaveBeenCalledTimes(2);
    expect(reArm).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['LimitExceededException', 'Subscriber limit exceeded: too many tables'],
    ['ResourceInUseException', 'Table is being updated'],
    ['AccessDeniedException', 'Table tags are being updated: example'],
    ['ResourceNotFoundException', 'not found'],
  ])('does not retry %s without the tag conflict', async (name, message) => {
    const failure = Object.assign(new Error(message), { name });
    const send = vi.fn().mockRejectedValue(failure);
    await expect(sendAfterTableTags(send, logger.warn)).rejects.toBe(failure);
    expect(send).toHaveBeenCalledTimes(1);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('stops at the last refusal even outside a resource deadline', async () => {
    const failure = busy();
    const started = Date.now();
    const times: number[] = [];
    const send = vi.fn(async () => {
      times.push(Date.now() - started);
      throw failure;
    });
    const update = vi.fn(() => sendAfterTableTags(send, logger.warn));
    const check = expect(withRetry(update, 'Table')).rejects.toBe(failure);
    await Promise.all([check, vi.runAllTimersAsync()]);
    expect(update).toHaveBeenCalledTimes(1);
    expect(times.slice(0, 7)).toEqual([0, 1000, 3000, 7000, 15000, 31000, 61000]);
    expect(times.at(-1)).toBe(841000);
    expect(send).toHaveBeenCalledTimes(33);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it('stops before a retry would outlive the enclosing deadline', async () => {
    const failure = busy();
    const send = vi.fn().mockRejectedValue(failure);
    const run = withResourceDeadline(() => withRetry(() => sendAfterTableTags(send, logger.warn), 'Table'), {
      warnAfterMs: 100,
      timeoutMs: 500,
      onTimeout: () => new Error('resource timed out'),
    });
    await Promise.all([expect(run).rejects.toBe(failure), vi.runAllTimersAsync()]);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('does not resend DeleteTable after its budget expires during the wait', async () => {
    const failure = busy(true);
    const deleteTable = vi.fn().mockRejectedValue(failure);
    let left = 5000;
    const check = expect(
      deleteTableWithIndexBusyRetry({
        logicalId: 'Table',
        physicalId: 'example',
        typeLabel: 'GlobalTable',
        maxRetries: 1,
        reArm: vi.fn(),
        deleteTable,
        sleepSeam: {},
        logger: logger as unknown as Parameters<typeof deleteTableWithIndexBusyRetry>[0]['logger'],
        tagWaitRemainingMs: () => left,
      })
    ).rejects.toBe(failure);
    await vi.advanceTimersByTimeAsync(100);
    left = 0;
    await Promise.all([check, vi.runAllTimersAsync()]);
    expect(deleteTable).toHaveBeenCalledTimes(1);
  });

  it('propagates Ctrl-C even through the best-effort replica path', async () => {
    disarmInterruptWatchForTests();
    interruptWatchTestSeam.commandOwnsInterrupts = () => true;
    const prior = process.listeners('SIGINT');
    const send = vi.fn().mockRejectedValue(busy());
    try {
      const provider = {
        logger,
        applyTagDiffOnClient,
        getRegionalClient: () => ({ send }),
        replicaArnForRegion: () => arn.replace('us-east-1', 'us-west-2'),
      };
      const run = applyCrossRegionReplicaTagsDiff.call(
        provider as unknown as ThisParameterType<typeof applyCrossRegionReplicaTagsDiff>,
        arn,
        'us-west-2',
        before,
        after,
        'AWS::DynamoDB::GlobalTable',
        'Table',
        'example'
      );
      const check = expect(run).rejects.toBeInstanceOf(InterruptedWaitError);
      await vi.advanceTimersByTimeAsync(100);
      for (const handler of process.listeners('SIGINT').filter((fn) => !prior.includes(fn))) {
        (handler as unknown as () => void)();
      }
      await Promise.all([check, vi.runAllTimersAsync()]);
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      delete interruptWatchTestSeam.commandOwnsInterrupts;
      disarmInterruptWatchForTests();
    }
  });

  it('FinishTagChanges: each conflict retries only the unfinished operation', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.integer({ min: 0, max: 5 }), { minLength: 3, maxLength: 3 }),
        async (counts) => {
          const accepted: string[] = [];
          const attempts: string[] = [];
          const run = async () => {
            for (const [index, op] of ['untag', 'tag', 'delete'].entries()) {
              let left = counts[index]!;
              await sendAfterTableTags(async () => {
                attempts.push(op);
                if (left-- > 0) throw busy(op === 'delete');
                accepted.push(op);
              }, logger.warn);
            }
          };
          const check = expect(run()).resolves.toBeUndefined();
          await Promise.all([check, vi.runAllTimersAsync()]);
          expect(accepted).toEqual(['untag', 'tag', 'delete']);
          expect(attempts).toEqual(accepted.flatMap((op, i) => Array(counts[i]! + 1).fill(op)));
        }
      ),
      { seed: 8354, numRuns: 32 }
    );
  });
});
