import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { RESOURCE_NOT_FOUND } from '../../../../src/types/resource.js';
import {
  CreateTableCommand,
  DescribeTableCommand,
  PutResourcePolicyCommand,
  DeleteResourcePolicyCommand,
  GetResourcePolicyCommand,
  EnableKinesisStreamingDestinationCommand,
  DisableKinesisStreamingDestinationCommand,
  DescribeKinesisStreamingDestinationCommand,
  UpdateContributorInsightsCommand,
  DescribeContributorInsightsCommand,
  DescribeContinuousBackupsCommand,
  DescribeTimeToLiveCommand,
  UpdateTimeToLiveCommand,
  ListTagsOfResourceCommand,
  ResourceNotFoundException,
  UpdateTableCommand,
  UpdateKinesisStreamingDestinationCommand,
} from '@aws-sdk/client-dynamodb';

const mockSend = vi.hoisted(() => vi.fn());

vi.mock('@aws-sdk/client-dynamodb', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-dynamodb')>();
  return {
    ...actual,
    DynamoDBClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

vi.mock('../../../../src/utils/logger.js', () => {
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

import {
  DynamoDBTableProvider,
  mapSSESpecification,
} from '../../../../src/provisioning/providers/dynamodb-table-provider.js';
import {
  disarmInterruptWatchForTests,
  interruptWatchTestSeam,
  isInterruptedWaitError,
} from '../../../../src/provisioning/interrupt-watch.js';
import { withResourceDeadline } from '../../../../src/deployment/resource-deadline.js';
import { isMarkedNonRetryable } from '../../../../src/deployment/retryable-errors.js';

const activeTable = (overrides: Record<string, unknown> = {}) => ({
  Table: {
    TableStatus: 'ACTIVE',
    TableArn: 'arn:aws:dynamodb:us-east-1:123456789012:table/MyTable',
    TableId: 'id-1',
    ...overrides,
  },
});

const baseCreateProps = {
  KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
  AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
  BillingMode: 'PAY_PER_REQUEST',
};

const inputOfCommand = (Command: new (input: never) => unknown): unknown => {
  for (const call of mockSend.mock.calls) {
    if (call[0] instanceof Command) return (call[0] as { input: unknown }).input;
  }
  return undefined;
};

const commandSent = (Command: new (input: never) => unknown): boolean =>
  mockSend.mock.calls.some((call) => call[0] instanceof Command);

const countOfCommand = (Command: new (input: never) => unknown): number =>
  mockSend.mock.calls.filter((call) => call[0] instanceof Command).length;


function bagOf(
  r: Record<string, unknown> | typeof RESOURCE_NOT_FOUND | undefined
): Record<string, unknown> | undefined {
  expect(r).not.toBe(RESOURCE_NOT_FOUND);
  return r as Record<string, unknown> | undefined;
}

describe('DynamoDBTableProvider backfill (#609)', () => {
  let provider: DynamoDBTableProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new DynamoDBTableProvider();
  });

  describe('handledProperties / unhandledByDesign', () => {
    it('declares the three wired props as handled', () => {
      const handled = provider.handledProperties.get('AWS::DynamoDB::Table');
      expect(handled?.has('ResourcePolicy')).toBe(true);
      expect(handled?.has('KinesisStreamSpecification')).toBe(true);
      expect(handled?.has('ContributorInsightsSpecification')).toBe(true);
    });

    it('declares ImportSourceSpecification as unhandledByDesign with a rationale', () => {
      const unhandled = provider.unhandledByDesign.get('AWS::DynamoDB::Table');
      expect(unhandled?.has('ImportSourceSpecification')).toBe(true);
      expect(unhandled?.get('ImportSourceSpecification')).toMatch(/ImportTable API/);
    });
  });

  describe('ResourcePolicy', () => {
    it('rides on CreateTable as a serialized JSON string', async () => {
      const doc = { Version: '2012-10-17', Statement: [] };
      mockSend
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce(activeTable());

      await provider.create('MyTable', 'AWS::DynamoDB::Table', {
        ...baseCreateProps,
        ResourcePolicy: { PolicyDocument: doc },
      });

      const input = inputOfCommand(CreateTableCommand) as { ResourcePolicy?: string };
      expect(input.ResourcePolicy).toBe(JSON.stringify(doc));
    });

    it('passes a string PolicyDocument through verbatim on create', async () => {
      const docStr = '{"Version":"2012-10-17","Statement":[]}';
      mockSend.mockResolvedValueOnce({}).mockResolvedValueOnce(activeTable());

      await provider.create('MyTable', 'AWS::DynamoDB::Table', {
        ...baseCreateProps,
        ResourcePolicy: { PolicyDocument: docStr },
      });

      const input = inputOfCommand(CreateTableCommand) as { ResourcePolicy?: string };
      expect(input.ResourcePolicy).toBe(docStr);
    });

    it('uses PutResourcePolicy on update when the policy changes', async () => {
      const doc = { Version: '2012-10-17', Statement: [{ Effect: 'Allow' }] };
      mockSend
        .mockResolvedValueOnce(activeTable())
        .mockResolvedValueOnce({});

      await provider.update(
        'MyTable',
        'MyTable',
        'AWS::DynamoDB::Table',
        { ...baseCreateProps, ResourcePolicy: { PolicyDocument: doc } },
        { ...baseCreateProps }
      );

      const input = inputOfCommand(PutResourcePolicyCommand) as {
        ResourceArn?: string;
        Policy?: string;
      };
      expect(input.Policy).toBe(JSON.stringify(doc));
      expect(input.ResourceArn).toBe('arn:aws:dynamodb:us-east-1:123456789012:table/MyTable');
    });

    it('uses DeleteResourcePolicy on update when the policy is removed', async () => {
      const doc = { Version: '2012-10-17', Statement: [] };
      mockSend
        .mockResolvedValueOnce(activeTable())
        .mockResolvedValueOnce({});

      await provider.update(
        'MyTable',
        'MyTable',
        'AWS::DynamoDB::Table',
        { ...baseCreateProps },
        { ...baseCreateProps, ResourcePolicy: { PolicyDocument: doc } }
      );

      expect(commandSent(DeleteResourcePolicyCommand)).toBe(true);
    });

    it('does not touch the policy on update when unchanged', async () => {
      const doc = { Version: '2012-10-17', Statement: [] };
      mockSend.mockResolvedValueOnce(activeTable());

      await provider.update(
        'MyTable',
        'MyTable',
        'AWS::DynamoDB::Table',
        { ...baseCreateProps, ResourcePolicy: { PolicyDocument: doc } },
        { ...baseCreateProps, ResourcePolicy: { PolicyDocument: doc } }
      );

      expect(commandSent(PutResourcePolicyCommand)).toBe(false);
      expect(commandSent(DeleteResourcePolicyCommand)).toBe(false);
    });

    it('throws (does not silently skip) when a ResourcePolicy change is detected but DescribeTable returns no TableArn', async () => {
      const doc = { Version: '2012-10-17', Statement: [{ Effect: 'Allow' }] };
      mockSend.mockResolvedValueOnce({ Table: {} });

      await expect(
        provider.update(
          'MyTable',
          'MyTable',
          'AWS::DynamoDB::Table',
          { ...baseCreateProps, ResourcePolicy: { PolicyDocument: doc } },
          { ...baseCreateProps }
        )
      ).rejects.toThrow(/no TableArn/);

      expect(commandSent(PutResourcePolicyCommand)).toBe(false);
    });
  });

  describe('TimeToLiveSpecification', () => {
    const ttl = (attr: string, enabled = true) => ({ AttributeName: attr, Enabled: enabled });

    it('throws an actionable error when the TTL AttributeName changes between two enabled specs', async () => {

      await expect(
        provider.update(
          'MyTable',
          'MyTable',
          'AWS::DynamoDB::Table',
          { ...baseCreateProps, TimeToLiveSpecification: ttl('newTtl') },
          { ...baseCreateProps, TimeToLiveSpecification: ttl('oldTtl') }
        )
      ).rejects.toThrow(/cannot change the TimeToLive AttributeName from 'oldTtl' to 'newTtl'/);

      expect(commandSent(UpdateTimeToLiveCommand)).toBe(false);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('does not double-wrap the actionable error behind "Failed to update"', async () => {

      const err = await provider
        .update(
          'MyTable',
          'MyTable',
          'AWS::DynamoDB::Table',
          { ...baseCreateProps, TimeToLiveSpecification: ttl('newTtl') },
          { ...baseCreateProps, TimeToLiveSpecification: ttl('oldTtl') }
        )
        .catch((e: Error) => e);
      expect((err as Error).message).toMatch(/two deploys/);
      expect((err as Error).message).not.toMatch(/Failed to update DynamoDB table/);
    });

    it('allows enabling TTL when previously absent (passes through to UpdateTimeToLive)', async () => {
      mockSend
        .mockResolvedValueOnce(activeTable())
        .mockResolvedValueOnce({});

      await provider.update(
        'MyTable',
        'MyTable',
        'AWS::DynamoDB::Table',
        { ...baseCreateProps, TimeToLiveSpecification: ttl('ttlAttr') },
        { ...baseCreateProps }
      );

      const input = inputOfCommand(UpdateTimeToLiveCommand) as {
        TimeToLiveSpecification?: { Enabled?: boolean; AttributeName?: string };
      };
      expect(input.TimeToLiveSpecification).toEqual({ Enabled: true, AttributeName: 'ttlAttr' });
    });

    it('allows enabling TTL on a new attribute when the previous spec was disabled', async () => {
      mockSend
        .mockResolvedValueOnce(activeTable())
        .mockResolvedValueOnce({});

      await provider.update(
        'MyTable',
        'MyTable',
        'AWS::DynamoDB::Table',
        { ...baseCreateProps, TimeToLiveSpecification: ttl('newTtl') },
        { ...baseCreateProps, TimeToLiveSpecification: ttl('oldTtl', false) }
      );

      expect(commandSent(UpdateTimeToLiveCommand)).toBe(true);
    });

    it('treats a stringified Enabled:"false" as disabled (no spurious guard fire on a disable+rename)', async () => {
      mockSend
        .mockResolvedValueOnce(activeTable())
        .mockResolvedValueOnce({});

      // The new spec is disabled via the stringified "false" (hand-written L1 shape), so the
      // attribute-name-change guard must not fire.
      await provider.update(
        'MyTable',
        'MyTable',
        'AWS::DynamoDB::Table',
        { ...baseCreateProps, TimeToLiveSpecification: { AttributeName: 'ttlB', Enabled: 'false' } },
        { ...baseCreateProps, TimeToLiveSpecification: ttl('ttlA') }
      );

      expect(commandSent(UpdateTimeToLiveCommand)).toBe(true);
    });

    it('allows disabling TTL (removal) without throwing', async () => {
      mockSend
        .mockResolvedValueOnce(activeTable())
        .mockResolvedValueOnce({});

      await provider.update(
        'MyTable',
        'MyTable',
        'AWS::DynamoDB::Table',
        { ...baseCreateProps },
        { ...baseCreateProps, TimeToLiveSpecification: ttl('oldTtl') }
      );

      const input = inputOfCommand(UpdateTimeToLiveCommand) as {
        TimeToLiveSpecification?: { Enabled?: boolean; AttributeName?: string };
      };
      expect(input.TimeToLiveSpecification).toEqual({ Enabled: false, AttributeName: 'oldTtl' });
    });
  });

  describe('KinesisStreamSpecification', () => {
    it('enables streaming as a post-ACTIVE control-plane call on create', async () => {
      mockSend
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce(activeTable())
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({
          KinesisDataStreamDestinations: [
            {
              StreamArn: 'arn:aws:kinesis:us-east-1:123456789012:stream/s1',
              DestinationStatus: 'ACTIVE',
            },
          ],
        });

      await provider.create('MyTable', 'AWS::DynamoDB::Table', {
        ...baseCreateProps,
        KinesisStreamSpecification: {
          StreamArn: 'arn:aws:kinesis:us-east-1:123456789012:stream/s1',
          ApproximateCreationDateTimePrecision: 'MICROSECOND',
        },
      });

      const createInput = inputOfCommand(CreateTableCommand) as Record<string, unknown>;
      expect(createInput['KinesisStreamSpecification']).toBeUndefined();

      const input = inputOfCommand(EnableKinesisStreamingDestinationCommand) as {
        StreamArn?: string;
        EnableKinesisStreamingConfiguration?: { ApproximateCreationDateTimePrecision?: string };
      };
      expect(input.StreamArn).toBe('arn:aws:kinesis:us-east-1:123456789012:stream/s1');
      expect(input.EnableKinesisStreamingConfiguration?.ApproximateCreationDateTimePrecision).toBe(
        'MICROSECOND'
      );
    });

    it('disables the previous stream and enables the new one when the ARN changes on update', async () => {
      mockSend
        .mockResolvedValueOnce(activeTable())
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({
          KinesisDataStreamDestinations: [{ StreamArn: 'arn:new', DestinationStatus: 'ACTIVE' }],
        });

      await provider.update(
        'MyTable',
        'MyTable',
        'AWS::DynamoDB::Table',
        { ...baseCreateProps, KinesisStreamSpecification: { StreamArn: 'arn:new' } },
        { ...baseCreateProps, KinesisStreamSpecification: { StreamArn: 'arn:old' } }
      );

      const disable = inputOfCommand(DisableKinesisStreamingDestinationCommand) as {
        StreamArn?: string;
      };
      const enable = inputOfCommand(EnableKinesisStreamingDestinationCommand) as {
        StreamArn?: string;
      };
      expect(disable.StreamArn).toBe('arn:old');
      expect(enable.StreamArn).toBe('arn:new');
    });

    it('disables streaming on update when the spec is removed', async () => {
      mockSend
        .mockResolvedValueOnce(activeTable())
        .mockResolvedValueOnce({});

      await provider.update(
        'MyTable',
        'MyTable',
        'AWS::DynamoDB::Table',
        { ...baseCreateProps },
        { ...baseCreateProps, KinesisStreamSpecification: { StreamArn: 'arn:old' } }
      );

      expect(commandSent(DisableKinesisStreamingDestinationCommand)).toBe(true);
      expect(commandSent(EnableKinesisStreamingDestinationCommand)).toBe(false);
    });

    it('is a no-op on update when the stream ARN is unchanged', async () => {
      mockSend.mockResolvedValueOnce(activeTable());

      await provider.update(
        'MyTable',
        'MyTable',
        'AWS::DynamoDB::Table',
        { ...baseCreateProps, KinesisStreamSpecification: { StreamArn: 'arn:same' } },
        { ...baseCreateProps, KinesisStreamSpecification: { StreamArn: 'arn:same' } }
      );

      expect(commandSent(EnableKinesisStreamingDestinationCommand)).toBe(false);
      expect(commandSent(DisableKinesisStreamingDestinationCommand)).toBe(false);
    });

    describe('same-ARN ApproximateCreationDateTimePrecision change (#5385)', () => {
      const ARN = 'arn:aws:kinesis:us-east-1:123456789012:stream/s1';
      const spec = (precision?: string) => ({
        StreamArn: ARN,
        ...(precision ? { ApproximateCreationDateTimePrecision: precision } : {}),
      });
      const destination = (status: string, precision: string) => ({
        KinesisDataStreamDestinations: [
          // The lingering DISABLED entry for the same stream is deliberate: it must not be read.
          { StreamArn: ARN, DestinationStatus: 'DISABLED', ApproximateCreationDateTimePrecision: 'MICROSECOND' },
          { StreamArn: ARN, DestinationStatus: status, ApproximateCreationDateTimePrecision: precision },
        ],
      });
      const route = (describes: unknown[], update: () => Promise<unknown> = async () => ({})) => {
        let i = 0;
        mockSend.mockImplementation(async (cmd: unknown) => {
          if (cmd instanceof DescribeKinesisStreamingDestinationCommand) {
            return describes[Math.min(i++, describes.length - 1)];
          }
          if (cmd instanceof UpdateKinesisStreamingDestinationCommand) return update();
          return activeTable();
        });
      };
      const runUpdate = (from: string | undefined, to: string | undefined) =>
        provider.update(
          'MyTable',
          'MyTable',
          'AWS::DynamoDB::Table',
          { ...baseCreateProps, KinesisStreamSpecification: spec(to) },
          { ...baseCreateProps, KinesisStreamSpecification: spec(from) }
        );

      it('sends the new precision and waits for it to read back ACTIVE', async () => {
        route([destination('ACTIVE', 'MILLISECOND'), destination('ACTIVE', 'MICROSECOND')]);

        await runUpdate('MILLISECOND', 'MICROSECOND');

        expect(inputOfCommand(UpdateKinesisStreamingDestinationCommand)).toEqual({
          TableName: 'MyTable',
          StreamArn: ARN,
          UpdateKinesisStreamingConfiguration: { ApproximateCreationDateTimePrecision: 'MICROSECOND' },
        });
        expect(countOfCommand(DescribeKinesisStreamingDestinationCommand)).toBe(2);
        expect(commandSent(EnableKinesisStreamingDestinationCommand)).toBe(false);
        expect(commandSent(DisableKinesisStreamingDestinationCommand)).toBe(false);
      });

      it('sends a precision added where the previous template omitted it', async () => {
        route([destination('ACTIVE', 'MICROSECOND'), destination('ACTIVE', 'MILLISECOND')]);

        await runUpdate(undefined, 'MILLISECOND');

        expect(inputOfCommand(UpdateKinesisStreamingDestinationCommand)).toMatchObject({
          UpdateKinesisStreamingConfiguration: { ApproximateCreationDateTimePrecision: 'MILLISECOND' },
        });
      });

      it('resets a removed precision to MILLISECOND, as CloudFormation does (go-to-k/cdkd#7686)', async () => {
        route([destination('ACTIVE', 'MICROSECOND'), destination('ACTIVE', 'MILLISECOND')]);

        await runUpdate('MICROSECOND', undefined);

        expect(inputOfCommand(UpdateKinesisStreamingDestinationCommand)).toEqual({
          TableName: 'MyTable',
          StreamArn: ARN,
          UpdateKinesisStreamingConfiguration: { ApproximateCreationDateTimePrecision: 'MILLISECOND' },
        });
        expect(commandSent(EnableKinesisStreamingDestinationCommand)).toBe(false);
        expect(commandSent(DisableKinesisStreamingDestinationCommand)).toBe(false);
      });

      const runRollback = (restoredObservedProperties: Record<string, unknown> | undefined) =>
        provider.update(
          'MyTable',
          'MyTable',
          'AWS::DynamoDB::Table',
          { ...baseCreateProps, KinesisStreamSpecification: spec(undefined) },
          { ...baseCreateProps, KinesisStreamSpecification: spec('MILLISECOND') },
          { replayingState: true, restoredObservedProperties }
        );

      it('restores the recorded precision on a rollback that omits it (go-to-k/cdkd#7686)', async () => {
        route([destination('ACTIVE', 'MILLISECOND'), destination('ACTIVE', 'MICROSECOND')]);

        await runRollback({ KinesisStreamSpecification: spec('MICROSECOND') });

        expect(inputOfCommand(UpdateKinesisStreamingDestinationCommand)).toMatchObject({
          UpdateKinesisStreamingConfiguration: { ApproximateCreationDateTimePrecision: 'MICROSECOND' },
        });
      });

      it.each([
        ['no snapshot', undefined],
        ['no precision recorded', { KinesisStreamSpecification: spec(undefined) }],
        [
          'another stream recorded',
          { KinesisStreamSpecification: { StreamArn: 'arn:other', ApproximateCreationDateTimePrecision: 'MICROSECOND' } },
        ],
        ['a redacted precision', { KinesisStreamSpecification: spec('***') }],
      ])('sends nothing on a rollback with %s', async (_label, observed) => {
        route([destination('ACTIVE', 'MILLISECOND')]);

        await runRollback(observed);

        expect(commandSent(UpdateKinesisStreamingDestinationCommand)).toBe(false);
      });

      it('treats "Precision is already set to the desired value" as success', async () => {
        const already = Object.assign(
          new Error(
            'Invalid Request: Precision is already set to the desired value of MICROSECOND for tableId: t, kdsArn: ' +
              ARN
          ),
          { name: 'ValidationException' }
        );
        route([destination('ACTIVE', 'MICROSECOND')], async () => {
          throw already;
        });

        await expect(runUpdate('MILLISECOND', 'MICROSECOND')).resolves.toBeDefined();
        expect(countOfCommand(UpdateKinesisStreamingDestinationCommand)).toBe(1);
      });

      it('verifies instead of failing when a retried update finds the destination already UPDATING', async () => {
        const notActive = Object.assign(
          new Error('Kinesis streaming is not in ACTIVE state. Updates are only allowed in ACTIVE state.'),
          { name: 'ValidationException' }
        );
        route([destination('ACTIVE', 'MILLISECOND'), destination('ACTIVE', 'MICROSECOND')], async () => {
          throw notActive;
        });

        await expect(runUpdate('MILLISECOND', 'MICROSECOND')).resolves.toBeDefined();
        expect(countOfCommand(DescribeKinesisStreamingDestinationCommand)).toBe(2);
      });

      it('propagates any other ValidationException', async () => {
        const other = Object.assign(new Error('Streaming destination cannot be updated with given parameters'), {
          name: 'ValidationException',
        });
        route([destination('ACTIVE', 'MILLISECOND')], async () => {
          throw other;
        });

        await expect(runUpdate('MILLISECOND', 'MICROSECOND')).rejects.toThrow(
          /cannot be updated with given parameters/
        );
      });

      it('waits out ENABLING before the update and UPDATING after it', async () => {
        vi.useFakeTimers();
        try {
          route([
            destination('ENABLING', 'MILLISECOND'),
            destination('ACTIVE', 'MILLISECOND'),
            destination('UPDATING', 'MILLISECOND'),
            destination('ACTIVE', 'MICROSECOND'),
          ]);
          const order: string[] = [];
          const inner = mockSend.getMockImplementation()!;
          mockSend.mockImplementation(async (cmd: unknown) => {
            if (cmd instanceof DescribeKinesisStreamingDestinationCommand) order.push('describe');
            if (cmd instanceof UpdateKinesisStreamingDestinationCommand) order.push('update');
            return inner(cmd);
          });

          const done = runUpdate('MILLISECOND', 'MICROSECOND');
          await vi.advanceTimersByTimeAsync(10_000);
          await done;

          expect(order).toEqual(['describe', 'describe', 'update', 'describe', 'describe']);
        } finally {
          vi.useRealTimers();
        }
      });

      it("keeps AWS's DestinationStatusDescription out of the thrown message", async () => {
        const failed = destination('ENABLE_FAILED', 'MILLISECOND');
        (failed.KinesisDataStreamDestinations[1] as Record<string, unknown>)[
          'DestinationStatusDescription'
        ] = 'User: arn:aws:iam::999988887777:role/deployer is not authorized';
        route([destination('ACTIVE', 'MILLISECOND'), failed]);

        const err = await runUpdate('MILLISECOND', 'MICROSECOND').catch((e: unknown) => e);
        expect((err as Error).message).toMatch(/settled as ENABLE_FAILED/);
        expect((err as Error).message).toMatch(/--verbose/);
        expect((err as Error).message).not.toContain('999988887777');
      });

      it('reads ACTIVE at the old precision as a lagging read for a few polls, then fails', async () => {
        vi.useFakeTimers();
        try {
          route([destination('ACTIVE', 'MILLISECOND')]);
          const done = runUpdate('MILLISECOND', 'MICROSECOND').catch((e: unknown) => e);
          await vi.advanceTimersByTimeAsync(60_000);
          const err = (await done) as Error;
          expect(err.message).toMatch(
            /settled as ACTIVE with ApproximateCreationDateTimePrecision MILLISECOND, expected ACTIVE \/ MICROSECOND/
          );
          expect(countOfCommand(DescribeKinesisStreamingDestinationCommand)).toBe(1 + 5 + 1);
        } finally {
          vi.useRealTimers();
        }
      });

      it('accepts the new precision once a lagging read catches up', async () => {
        vi.useFakeTimers();
        try {
          route([
            destination('ACTIVE', 'MILLISECOND'),
            destination('ACTIVE', 'MILLISECOND'),
            destination('ACTIVE', 'MICROSECOND'),
          ]);
          const done = runUpdate('MILLISECOND', 'MICROSECOND');
          await vi.advanceTimersByTimeAsync(10_000);
          await done;
          expect(countOfCommand(DescribeKinesisStreamingDestinationCommand)).toBe(3);
        } finally {
          vi.useRealTimers();
        }
      });

      it('gives up on a destination still UPDATING after the bounded wait', async () => {
        vi.useFakeTimers();
        try {
          route([destination('ACTIVE', 'MILLISECOND'), destination('UPDATING', 'MILLISECOND')]);
          const done = runUpdate('MILLISECOND', 'MICROSECOND').catch((e: unknown) => e);
          await vi.advanceTimersByTimeAsync(700_000);
          const err = (await done) as Error;
          expect(err.message).toMatch(/was still UPDATING after 600 seconds/);
          expect(countOfCommand(DescribeKinesisStreamingDestinationCommand)).toBe(1 + 300);
        } finally {
          vi.useRealTimers();
        }
      });

      it('gives the wait before the update a shorter bound and sends nothing after it', async () => {
        vi.useFakeTimers();
        try {
          route([destination('ENABLING', 'MILLISECOND')]);
          const done = runUpdate('MILLISECOND', 'MICROSECOND').catch((e: unknown) => e);
          await vi.advanceTimersByTimeAsync(400_000);
          const err = (await done) as Error;
          expect(err.message).toMatch(/was still ENABLING after 300 seconds/);
          expect(countOfCommand(DescribeKinesisStreamingDestinationCommand)).toBe(150);
          expect(commandSent(UpdateKinesisStreamingDestinationCommand)).toBe(false);
        } finally {
          vi.useRealTimers();
        }
      });

      it('ends the settle wait at the per-resource deadline with its own non-retryable error', async () => {
        vi.useFakeTimers();
        try {
          route([destination('ACTIVE', 'MILLISECOND'), destination('UPDATING', 'MILLISECOND')]);
          let inner: Promise<unknown> | undefined;
          const outer = withResourceDeadline(
            () => {
              inner = runUpdate('MILLISECOND', 'MICROSECOND').then(
                () => undefined,
                (e: unknown) => e
              );
              return inner;
            },
            { warnAfterMs: 1000, timeoutMs: 21_000, onTimeout: () => new Error('deadline fired') }
          ).then(
            (r) => r,
            (e: unknown) => e
          );
          const startedAt = Date.now();
          await vi.runAllTimersAsync();
          expect(((await outer) as Error).message).toBe('deadline fired');
          const err = (await inner) as Error;
          expect(err.message).toContain(
            'The resource timeout expired while waiting for Kinesis streaming destination'
          );
          expect(err.message).toContain('last status: UPDATING');
          expect(isMarkedNonRetryable(err)).toBe(true);
          // 21 s is off the 2 s cadence because the last sleep is cut to the deadline.
          expect(Date.now() - startedAt).toBe(21_000);
          expect(countOfCommand(DescribeKinesisStreamingDestinationCommand)).toBe(1 + 11);
        } finally {
          vi.useRealTimers();
        }
      });

      it('stops the settle wait on Ctrl-C without sending the update', async () => {
        disarmInterruptWatchForTests();
        interruptWatchTestSeam.commandOwnsInterrupts = () => true;
        try {
          const baselineListeners = process.listeners('SIGINT');
          route([destination('ENABLING', 'MILLISECOND')]);
          const inner = mockSend.getMockImplementation()!;
          mockSend.mockImplementation(async (cmd: unknown) => {
            if (cmd instanceof DescribeKinesisStreamingDestinationCommand) {
              const ours = process.listeners('SIGINT').filter((l) => !baselineListeners.includes(l));
              expect(ours.length).toBeGreaterThan(0);
              for (const l of ours) (l as unknown as () => void)();
            }
            return inner(cmd);
          });

          const error = await runUpdate('MILLISECOND', 'MICROSECOND').catch((e: unknown) => e);
          expect(isInterruptedWaitError(error)).toBe(true);
          expect(commandSent(UpdateKinesisStreamingDestinationCommand)).toBe(false);
        } finally {
          interruptWatchTestSeam.commandOwnsInterrupts = undefined;
          disarmInterruptWatchForTests();
        }
      });

      it('fails the update when the destination settles at anything but ACTIVE at the new precision', async () => {
        route([destination('ACTIVE', 'MILLISECOND'), destination('ENABLE_FAILED', 'MILLISECOND')]);

        await expect(runUpdate('MILLISECOND', 'MICROSECOND')).rejects.toThrow(
          /settled as ENABLE_FAILED with ApproximateCreationDateTimePrecision MILLISECOND, expected ACTIVE \/ MICROSECOND/
        );
      });
    });

    describe('waits for a disabled destination to read DISABLED (#5423)', () => {
      const OLD = 'arn:aws:kinesis:us-east-1:123456789012:stream/old';
      const NEW = 'arn:aws:kinesis:us-east-1:123456789012:stream/new';
      const read = (...live: Array<[string, string]>) => ({
        KinesisDataStreamDestinations: [
          // The lingering DISABLED entry for the same stream is deliberate: it is not the live
          // one.
          { StreamArn: OLD, DestinationStatus: 'DISABLED' },
          ...live.map(([StreamArn, DestinationStatus]) => ({ StreamArn, DestinationStatus })),
        ],
      });
      const warn = (): ReturnType<typeof vi.fn> =>
        (provider as unknown as { logger: { warn: ReturnType<typeof vi.fn> } }).logger.warn;
      const order: string[] = [];
      const route = (describes: unknown[]) => {
        order.length = 0;
        let i = 0;
        mockSend.mockImplementation(async (cmd: unknown) => {
          if (cmd instanceof DescribeKinesisStreamingDestinationCommand) {
            order.push('describe');
            const r = describes[Math.min(i++, describes.length - 1)];
            if (r instanceof Error) throw r;
            return r;
          }
          if (cmd instanceof DisableKinesisStreamingDestinationCommand) order.push('disable');
          if (cmd instanceof EnableKinesisStreamingDestinationCommand) order.push('enable');
          return cmd instanceof DescribeTableCommand ? activeTable() : {};
        });
      };
      const runUpdate = (from: string | undefined, to: string | undefined) =>
        provider.update(
          'MyTable',
          'MyTable',
          'AWS::DynamoDB::Table',
          { ...baseCreateProps, ...(to ? { KinesisStreamSpecification: { StreamArn: to } } : {}) },
          { ...baseCreateProps, ...(from ? { KinesisStreamSpecification: { StreamArn: from } } : {}) }
        );

      it('re-reads through DISABLING and a stale ACTIVE until the destination reads DISABLED', async () => {
        vi.useFakeTimers();
        try {
          route([read([OLD, 'DISABLING']), read([OLD, 'ACTIVE']), read()]);
          const done = runUpdate(OLD, undefined);
          await vi.advanceTimersByTimeAsync(10_000);
          await done;

          expect(order).toEqual(['disable', 'describe', 'describe', 'describe']);
          expect(warn()).not.toHaveBeenCalled();
        } finally {
          vi.useRealTimers();
        }
      });

      it('does not wait on an ENABLE_FAILED history entry for the same stream', async () => {
        route([
          {
            KinesisDataStreamDestinations: [
              { StreamArn: OLD, DestinationStatus: 'ENABLE_FAILED' },
              { StreamArn: OLD, DestinationStatus: 'DISABLED' },
            ],
          },
        ]);

        await runUpdate(OLD, undefined);

        expect(order).toEqual(['disable', 'describe']);
        expect(warn()).not.toHaveBeenCalled();
      });

      it('ends the wait when the destination is no longer listed', async () => {
        route([{ KinesisDataStreamDestinations: [] }]);

        await runUpdate(OLD, undefined);

        expect(order).toEqual(['disable', 'describe']);
        expect(warn()).not.toHaveBeenCalled();
      });

      it('waits before enabling the new stream when the ARN changes', async () => {
        vi.useFakeTimers();
        try {
          route([read([OLD, 'ACTIVE']), read(), read([NEW, 'ACTIVE'])]);
          const done = runUpdate(OLD, NEW);
          await vi.advanceTimersByTimeAsync(10_000);
          await done;

          expect(order).toEqual(['disable', 'describe', 'describe', 'enable', 'describe']);
        } finally {
          vi.useRealTimers();
        }
      });

      it('goes on with a warning naming cdkd drift when the destination never settles', async () => {
        vi.useFakeTimers();
        try {
          route([read([OLD, 'ACTIVE'])]);
          const done = runUpdate(OLD, undefined);
          await vi.advanceTimersByTimeAsync(120_000);
          await expect(done).resolves.toBeDefined();

          expect(countOfCommand(DescribeKinesisStreamingDestinationCommand)).toBe(120);
          expect(warn()).toHaveBeenCalledTimes(1);
          const message = warn().mock.calls[0][0] as string;
          expect(message).toContain(`${OLD} disabled on DynamoDB table MyTable still read as ACTIVE after 60 seconds`);
          expect(message).toContain('`cdkd drift` may report it');
        } finally {
          vi.useRealTimers();
        }
      });

      it('goes on with a warning when the read-back fails', async () => {
        route([Object.assign(new Error('not authorized'), { name: 'AccessDeniedException' })]);

        await expect(runUpdate(OLD, undefined)).resolves.toBeDefined();

        expect(countOfCommand(DescribeKinesisStreamingDestinationCommand)).toBe(1);
        expect(warn().mock.calls[0][0]).toContain('could not be read back');
        expect(warn().mock.calls[0][0]).not.toContain('not authorized');
      });

      it('stops at the per-resource deadline with a warning, not an error', async () => {
        vi.useFakeTimers();
        try {
          route([read([OLD, 'ACTIVE'])]);
          let inner: Promise<unknown> | undefined;
          const outer = withResourceDeadline(
            () => {
              inner = runUpdate(OLD, undefined).then(
                () => 'resolved',
                (e: unknown) => e
              );
              return inner;
            },
            { warnAfterMs: 1000, timeoutMs: 5_250, onTimeout: () => new Error('deadline fired') }
          ).then(
            (r) => r,
            (e: unknown) => e
          );
          const startedAt = Date.now();
          await vi.runAllTimersAsync();
          expect(((await outer) as Error).message).toBe('deadline fired');
          const stopped = (await inner) as Error;
          expect(stopped).toBeInstanceOf(Error);
          expect((stopped.cause as Error).name).toBe('ResourceDeadlineStoppedError');
          // 5_250, not a multiple of the 500 ms cadence, because the last sleep is cut to the
          // deadline.
          expect(Date.now() - startedAt).toBe(5_250);
          expect(countOfCommand(DescribeKinesisStreamingDestinationCommand)).toBe(11);
          expect(warn().mock.calls[0][0]).toContain(
            'still read as ACTIVE when the resource timeout expired'
          );
        } finally {
          vi.useRealTimers();
        }
      });

      it("stops a removal's wait on Ctrl-C", async () => {
        disarmInterruptWatchForTests();
        interruptWatchTestSeam.commandOwnsInterrupts = () => true;
        try {
          route([read([OLD, 'ACTIVE'])]);
          const inner = mockSend.getMockImplementation()!;
          mockSend.mockImplementation(async (cmd: unknown) => {
            if (cmd instanceof DescribeKinesisStreamingDestinationCommand) process.emit('SIGINT');
            return inner(cmd);
          });

          const error = await runUpdate(OLD, undefined).catch((e: unknown) => e);
          expect(isInterruptedWaitError(error)).toBe(true);
          expect(order).toEqual(['disable', 'describe']);
        } finally {
          interruptWatchTestSeam.commandOwnsInterrupts = undefined;
          disarmInterruptWatchForTests();
        }
      });

      it('finishes a stream change on Ctrl-C after the disable: settles, enables the new stream, then stops (#8837)', async () => {
        disarmInterruptWatchForTests();
        interruptWatchTestSeam.commandOwnsInterrupts = () => true;
        vi.useFakeTimers();
        try {
          route([read([OLD, 'ACTIVE']), read(), read([NEW, 'ACTIVE'])]);
          const inner = mockSend.getMockImplementation()!;
          let pressed = false;
          mockSend.mockImplementation(async (cmd: unknown) => {
            if (cmd instanceof DescribeKinesisStreamingDestinationCommand && !pressed) {
              pressed = true;
              process.emit('SIGINT');
            }
            return inner(cmd);
          });

          const done = runUpdate(OLD, NEW).catch((e: unknown) => e);
          await vi.advanceTimersByTimeAsync(10_000);
          expect(isInterruptedWaitError(await done)).toBe(true);
          expect(order.slice(0, 4)).toEqual(['disable', 'describe', 'describe', 'enable']);
        } finally {
          vi.useRealTimers();
          interruptWatchTestSeam.commandOwnsInterrupts = undefined;
          disarmInterruptWatchForTests();
        }
      });

      it('reads nothing when nothing was disabled', async () => {
        route([read([NEW, 'ACTIVE'])]);

        await runUpdate(undefined, NEW);
        await runUpdate(NEW, NEW);

        expect(order).toEqual(['enable', 'describe']);
        expect(countOfCommand(DescribeKinesisStreamingDestinationCommand)).toBe(1);
      });
    });
  });

  describe('SSESpecification (SSEEnabled -> Enabled mapping)', () => {
    it('maps CFn SSEEnabled to the SDK Enabled field on CreateTable', async () => {
      mockSend
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce(activeTable());

      await provider.create('MyTable', 'AWS::DynamoDB::Table', {
        ...baseCreateProps,
        SSESpecification: { SSEEnabled: true },
      });

      const createInput = inputOfCommand(CreateTableCommand) as {
        SSESpecification?: Record<string, unknown>;
      };
      expect(createInput.SSESpecification).toEqual({ Enabled: true });
      expect(createInput.SSESpecification).not.toHaveProperty('SSEEnabled');
    });

    it('mapSSESpecification maps SSEEnabled/SSEType/KMSMasterKeyId and tolerates absent/non-object', () => {
      expect(mapSSESpecification({ SSEEnabled: true })).toEqual({ Enabled: true });
      expect(
        mapSSESpecification({
          SSEEnabled: true,
          SSEType: 'KMS',
          KMSMasterKeyId: 'arn:aws:kms:us-east-1:123456789012:key/abc',
        })
      ).toEqual({
        Enabled: true,
        SSEType: 'KMS',
        KMSMasterKeyId: 'arn:aws:kms:us-east-1:123456789012:key/abc',
      });
      expect(mapSSESpecification({ SSEEnabled: 'true' })).toEqual({ Enabled: true });
      expect(mapSSESpecification({ SSEEnabled: 'false' })).toEqual({ Enabled: false });
      expect(mapSSESpecification(undefined)).toBeUndefined();
      expect(mapSSESpecification(null)).toBeUndefined();
      expect(mapSSESpecification('nope')).toBeUndefined();
    });

    it('applies an SSESpecification change on update via its own UpdateTable (mapped Enabled)', async () => {
      mockSend
        .mockResolvedValueOnce(activeTable())
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce(activeTable());

      await provider.update(
        'MyTable',
        'MyTable',
        'AWS::DynamoDB::Table',
        {
          ...baseCreateProps,
          SSESpecification: {
            SSEEnabled: true,
            SSEType: 'KMS',
            KMSMasterKeyId: 'arn:aws:kms:us-east-1:123456789012:key/new',
          },
        },
        { ...baseCreateProps, SSESpecification: { SSEEnabled: true } }
      );

      const sseUpdate = mockSend.mock.calls
        .map((c) => c[0])
        .find(
          (cmd) =>
            cmd instanceof UpdateTableCommand &&
            (cmd as { input?: { SSESpecification?: unknown } }).input?.SSESpecification
        ) as { input: { SSESpecification: Record<string, unknown> } } | undefined;
      expect(sseUpdate).toBeDefined();
      expect(sseUpdate!.input.SSESpecification).toEqual({
        Enabled: true,
        SSEType: 'KMS',
        KMSMasterKeyId: 'arn:aws:kms:us-east-1:123456789012:key/new',
      });
    });

    it('does NOT fire an UpdateTable when SSESpecification is unchanged', async () => {
      mockSend.mockResolvedValueOnce(activeTable());

      await provider.update(
        'MyTable',
        'MyTable',
        'AWS::DynamoDB::Table',
        { ...baseCreateProps, SSESpecification: { SSEEnabled: true } },
        { ...baseCreateProps, SSESpecification: { SSEEnabled: true } }
      );

      const sseUpdate = mockSend.mock.calls
        .map((c) => c[0])
        .find(
          (cmd) =>
            cmd instanceof UpdateTableCommand &&
            (cmd as { input?: { SSESpecification?: unknown } }).input?.SSESpecification
        );
      expect(sseUpdate).toBeUndefined();
    });
  });

  describe('StreamSpecification update (silent-drop regression, #977)', () => {
    const streamUpdates = () =>
      mockSend.mock.calls
        .map((c) => c[0])
        .filter(
          (cmd) =>
            cmd instanceof UpdateTableCommand &&
            (cmd as { input?: { StreamSpecification?: unknown } }).input?.StreamSpecification
        )
        .map((cmd) => (cmd as { input: { StreamSpecification: Record<string, unknown> } }).input);

    it('enables a stream on update and returns the fresh StreamArn attribute', async () => {
      mockSend
        .mockResolvedValueOnce(activeTable())
        .mockResolvedValueOnce({
          TableDescription: {
            LatestStreamArn: 'arn:aws:dynamodb:us-east-1:123456789012:table/MyTable/stream/2024',
          },
        })
        .mockResolvedValueOnce(activeTable());

      const result = await provider.update(
        'MyTable',
        'MyTable',
        'AWS::DynamoDB::Table',
        { ...baseCreateProps, StreamSpecification: { StreamViewType: 'NEW_AND_OLD_IMAGES' } },
        { ...baseCreateProps }
      );

      const updates = streamUpdates();
      expect(updates).toHaveLength(1);
      expect(updates[0].StreamSpecification).toEqual({
        StreamEnabled: true,
        StreamViewType: 'NEW_AND_OLD_IMAGES',
      });
      expect(result.attributes?.StreamArn).toBe(
        'arn:aws:dynamodb:us-east-1:123456789012:table/MyTable/stream/2024'
      );
    });

    it('falls back to DescribeTable for the StreamArn when UpdateTable omits it', async () => {
      mockSend
        .mockResolvedValueOnce(activeTable())
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce(activeTable())
        .mockResolvedValueOnce(
          activeTable({
            LatestStreamArn: 'arn:aws:dynamodb:us-east-1:123456789012:table/MyTable/stream/fallback',
          })
        );

      const result = await provider.update(
        'MyTable',
        'MyTable',
        'AWS::DynamoDB::Table',
        { ...baseCreateProps, StreamSpecification: { StreamViewType: 'KEYS_ONLY' } },
        { ...baseCreateProps }
      );

      expect(result.attributes?.StreamArn).toBe(
        'arn:aws:dynamodb:us-east-1:123456789012:table/MyTable/stream/fallback'
      );
    });

    it('disables the stream on update with StreamEnabled:false and clears StreamArn', async () => {
      mockSend
        .mockResolvedValueOnce(
          activeTable({
            LatestStreamArn: 'arn:aws:dynamodb:us-east-1:123456789012:table/MyTable/stream/old',
          })
        )
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce(activeTable());

      const result = await provider.update(
        'MyTable',
        'MyTable',
        'AWS::DynamoDB::Table',
        { ...baseCreateProps },
        { ...baseCreateProps, StreamSpecification: { StreamViewType: 'NEW_AND_OLD_IMAGES' } }
      );

      const updates = streamUpdates();
      expect(updates).toHaveLength(1);
      expect(updates[0].StreamSpecification).toEqual({ StreamEnabled: false });
      expect(result.attributes?.StreamArn).toBeUndefined();
    });

    it('applies a StreamViewType change as disable -> wait -> re-enable', async () => {
      mockSend
        .mockResolvedValueOnce(activeTable())
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce(activeTable())
        .mockResolvedValueOnce({
          TableDescription: {
            LatestStreamArn: 'arn:aws:dynamodb:us-east-1:123456789012:table/MyTable/stream/new',
          },
        })
        .mockResolvedValueOnce(activeTable());

      const result = await provider.update(
        'MyTable',
        'MyTable',
        'AWS::DynamoDB::Table',
        { ...baseCreateProps, StreamSpecification: { StreamViewType: 'NEW_IMAGE' } },
        { ...baseCreateProps, StreamSpecification: { StreamViewType: 'KEYS_ONLY' } }
      );

      const updates = streamUpdates();
      expect(updates).toHaveLength(2);
      expect(updates[0].StreamSpecification).toEqual({ StreamEnabled: false });
      expect(updates[1].StreamSpecification).toEqual({
        StreamEnabled: true,
        StreamViewType: 'NEW_IMAGE',
      });
      expect(result.attributes?.StreamArn).toBe(
        'arn:aws:dynamodb:us-east-1:123456789012:table/MyTable/stream/new'
      );
    });

    it('does NOT fire a StreamSpecification UpdateTable when unchanged', async () => {
      mockSend.mockResolvedValueOnce(activeTable());

      await provider.update(
        'MyTable',
        'MyTable',
        'AWS::DynamoDB::Table',
        { ...baseCreateProps, StreamSpecification: { StreamViewType: 'NEW_AND_OLD_IMAGES' } },
        { ...baseCreateProps, StreamSpecification: { StreamViewType: 'NEW_AND_OLD_IMAGES' } }
      );

      expect(streamUpdates()).toHaveLength(0);
    });
  });

  describe('OnDemand/Warm throughput UpdateTable waits for ACTIVE (follow-up to #989)', () => {
    const sentCommandNames = () =>
      mockSend.mock.calls.map((c) => (c[0] as { constructor: { name: string } }).constructor.name);

    it('waits (DescribeTable) between the OnDemandThroughput UpdateTable and a later SSE UpdateTable', async () => {
      mockSend
        .mockResolvedValueOnce(activeTable())
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce(activeTable())
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce(activeTable());

      await provider.update(
        'MyTable',
        'MyTable',
        'AWS::DynamoDB::Table',
        {
          ...baseCreateProps,
          OnDemandThroughput: { MaxReadRequestUnits: 100, MaxWriteRequestUnits: 100 },
          SSESpecification: { SSEEnabled: true },
        },
        {
          ...baseCreateProps,
          OnDemandThroughput: { MaxReadRequestUnits: 50, MaxWriteRequestUnits: 50 },
          SSESpecification: { SSEEnabled: false },
        }
      );

      expect(sentCommandNames()).toEqual([
        'DescribeTableCommand',
        'UpdateTableCommand',
        'DescribeTableCommand',
        'UpdateTableCommand',
        'DescribeTableCommand',
      ]);

      const updateInputs = mockSend.mock.calls
        .map((c) => c[0])
        .filter((cmd) => cmd instanceof UpdateTableCommand)
        .map((cmd) => (cmd as unknown as { input: Record<string, unknown> }).input);
      expect(updateInputs[0].OnDemandThroughput).toBeDefined();
      expect(updateInputs[1].SSESpecification).toBeDefined();
    });

    it('waits (DescribeTable) between the WarmThroughput UpdateTable and a later SSE UpdateTable', async () => {
      mockSend
        .mockResolvedValueOnce(activeTable())
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce(activeTable())
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce(activeTable());

      await provider.update(
        'MyTable',
        'MyTable',
        'AWS::DynamoDB::Table',
        {
          ...baseCreateProps,
          WarmThroughput: { ReadUnitsPerSecond: 20000, WriteUnitsPerSecond: 20000 },
          SSESpecification: { SSEEnabled: true },
        },
        {
          ...baseCreateProps,
          WarmThroughput: { ReadUnitsPerSecond: 12000, WriteUnitsPerSecond: 12000 },
          SSESpecification: { SSEEnabled: false },
        }
      );

      expect(sentCommandNames()).toEqual([
        'DescribeTableCommand',
        'UpdateTableCommand',
        'DescribeTableCommand',
        'UpdateTableCommand',
        'DescribeTableCommand',
      ]);

      const updateInputs = mockSend.mock.calls
        .map((c) => c[0])
        .filter((cmd) => cmd instanceof UpdateTableCommand)
        .map((cmd) => (cmd as unknown as { input: Record<string, unknown> }).input);
      expect(updateInputs[0].WarmThroughput).toBeDefined();
      expect(updateInputs[1].SSESpecification).toBeDefined();
    });
  });

  describe('ContributorInsightsSpecification', () => {
    it('enables contributor insights with the mode on create', async () => {
      mockSend
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce(activeTable())
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({ ContributorInsightsStatus: 'ENABLED' });

      await provider.create('MyTable', 'AWS::DynamoDB::Table', {
        ...baseCreateProps,
        ContributorInsightsSpecification: { Enabled: true, Mode: 'ACCESSED_AND_THROTTLED_KEYS' },
      });

      const input = inputOfCommand(UpdateContributorInsightsCommand) as {
        ContributorInsightsAction?: string;
        ContributorInsightsMode?: string;
      };
      expect(input.ContributorInsightsAction).toBe('ENABLE');
      expect(input.ContributorInsightsMode).toBe('ACCESSED_AND_THROTTLED_KEYS');
    });

    it('omits Mode and sends DISABLE when Enabled is false', async () => {
      mockSend
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce(activeTable())
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({ ContributorInsightsStatus: 'DISABLED' });

      await provider.create('MyTable', 'AWS::DynamoDB::Table', {
        ...baseCreateProps,
        ContributorInsightsSpecification: { Enabled: false, Mode: 'THROTTLED_KEYS' },
      });

      const input = inputOfCommand(UpdateContributorInsightsCommand) as {
        ContributorInsightsAction?: string;
        ContributorInsightsMode?: string;
      };
      expect(input.ContributorInsightsAction).toBe('DISABLE');
      expect(input.ContributorInsightsMode).toBeUndefined();
    });

    it('disables insights on update when the spec is removed', async () => {
      mockSend
        .mockResolvedValueOnce(activeTable())
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({ ContributorInsightsStatus: 'DISABLED' });

      await provider.update(
        'MyTable',
        'MyTable',
        'AWS::DynamoDB::Table',
        { ...baseCreateProps },
        { ...baseCreateProps, ContributorInsightsSpecification: { Enabled: true } }
      );

      const input = inputOfCommand(UpdateContributorInsightsCommand) as {
        ContributorInsightsAction?: string;
      };
      expect(input.ContributorInsightsAction).toBe('DISABLE');
    });
  });

  describe('TableClass update (silent-drop regression)', () => {
    beforeEach(() => {
      mockSend.mockImplementation((cmd: unknown) => {
        if (cmd instanceof DescribeTableCommand) return Promise.resolve(activeTable());
        return Promise.resolve({});
      });
    });

    it('sends TableClass via UpdateTable on a class-only change, without re-asserting throughput', async () => {
      await provider.update(
        'MyTable',
        'MyTable',
        'AWS::DynamoDB::Table',
        { ...baseCreateProps, TableClass: 'STANDARD_INFREQUENT_ACCESS' },
        { ...baseCreateProps, TableClass: 'STANDARD' }
      );

      const input = inputOfCommand(UpdateTableCommand) as {
        TableClass?: string;
        BillingMode?: string;
        ProvisionedThroughput?: unknown;
      };
      expect(input.TableClass).toBe('STANDARD_INFREQUENT_ACCESS');
      expect(input.BillingMode).toBeUndefined();
      expect(input.ProvisionedThroughput).toBeUndefined();
    });

    it('reverts to STANDARD when the TableClass property is removed', async () => {
      // The live table must hold the recorded class; a live STANDARD table would need no call.
      mockSend.mockImplementation((cmd: unknown) => {
        if (cmd instanceof DescribeTableCommand) {
          return Promise.resolve(
            activeTable({ TableClassSummary: { TableClass: 'STANDARD_INFREQUENT_ACCESS' } })
          );
        }
        return Promise.resolve({});
      });
      await provider.update(
        'MyTable',
        'MyTable',
        'AWS::DynamoDB::Table',
        { ...baseCreateProps },
        { ...baseCreateProps, TableClass: 'STANDARD_INFREQUENT_ACCESS' }
      );

      const input = inputOfCommand(UpdateTableCommand) as {
        TableClass?: string;
        BillingMode?: string;
        ProvisionedThroughput?: unknown;
      };
      expect(input.TableClass).toBe('STANDARD');
      expect(input.BillingMode).toBeUndefined();
      expect(input.ProvisionedThroughput).toBeUndefined();
    });

    it('does not send TableClass (or any UpdateTable) when the class is unchanged', async () => {
      await provider.update(
        'MyTable',
        'MyTable',
        'AWS::DynamoDB::Table',
        { ...baseCreateProps, TableClass: 'STANDARD' },
        { ...baseCreateProps, TableClass: 'STANDARD' }
      );

      expect(commandSent(UpdateTableCommand)).toBe(false);
    });

    it('treats an explicit-STANDARD <-> absent transition as no change (no doomed same-class UpdateTable)', async () => {
      await provider.update(
        'MyTable',
        'MyTable',
        'AWS::DynamoDB::Table',
        { ...baseCreateProps },
        { ...baseCreateProps, TableClass: 'STANDARD' }
      );
      expect(commandSent(UpdateTableCommand)).toBe(false);

      await provider.update(
        'MyTable',
        'MyTable',
        'AWS::DynamoDB::Table',
        { ...baseCreateProps, TableClass: 'STANDARD' },
        { ...baseCreateProps }
      );
      expect(commandSent(UpdateTableCommand)).toBe(false);
    });

    it('does not re-assert unchanged PROVISIONED throughput on a class-only change', async () => {
      const provisioned = {
        ...baseCreateProps,
        BillingMode: 'PROVISIONED',
        ProvisionedThroughput: { ReadCapacityUnits: 2, WriteCapacityUnits: 2 },
      };
      await provider.update(
        'MyTable',
        'MyTable',
        'AWS::DynamoDB::Table',
        { ...provisioned, TableClass: 'STANDARD_INFREQUENT_ACCESS' },
        { ...provisioned, TableClass: 'STANDARD' }
      );

      const input = inputOfCommand(UpdateTableCommand) as {
        TableClass?: string;
        BillingMode?: string;
        ProvisionedThroughput?: unknown;
      };
      expect(input.TableClass).toBe('STANDARD_INFREQUENT_ACCESS');
      expect(input.BillingMode).toBeUndefined();
      expect(input.ProvisionedThroughput).toBeUndefined();
    });

    it('sends TableClass in its own UpdateTable after a real BillingMode switch', async () => {
      await provider.update(
        'MyTable',
        'MyTable',
        'AWS::DynamoDB::Table',
        {
          ...baseCreateProps,
          BillingMode: 'PROVISIONED',
          ProvisionedThroughput: { ReadCapacityUnits: 2, WriteCapacityUnits: 2 },
          TableClass: 'STANDARD_INFREQUENT_ACCESS',
        },
        { ...baseCreateProps, TableClass: 'STANDARD' }
      );

      const inputs = mockSend.mock.calls
        .filter((call) => call[0] instanceof UpdateTableCommand)
        .map((call) => (call[0] as { input: Record<string, unknown> }).input);
      // DynamoDB requires a TableClass change to be the only operation in its UpdateTable.
      expect(inputs).toHaveLength(2);
      expect(inputs[0]).toMatchObject({
        BillingMode: 'PROVISIONED',
        ProvisionedThroughput: { ReadCapacityUnits: 2, WriteCapacityUnits: 2 },
      });
      expect(inputs[0]).not.toHaveProperty('TableClass');
      expect(inputs[1]).toEqual({ TableName: 'MyTable', TableClass: 'STANDARD_INFREQUENT_ACCESS' });
    });
  });

  describe('readCurrentState emit-when-present', () => {
    const wireReadbacks = (opts: {
      policy?: string;
      kinesis?: Array<Record<string, unknown>>;
      ciStatus?: string;
      ciMode?: string;
    }) => {
      mockSend.mockImplementation((cmd: unknown) => {
        if (cmd instanceof DescribeTableCommand) return Promise.resolve(activeTable());
        if (cmd instanceof ListTagsOfResourceCommand) return Promise.resolve({ Tags: [] });
        if (cmd instanceof DescribeContinuousBackupsCommand) return Promise.resolve({});
        if (cmd instanceof DescribeTimeToLiveCommand) return Promise.resolve({});
        if (cmd instanceof GetResourcePolicyCommand) {
          if (opts.policy) return Promise.resolve({ Policy: opts.policy });
          return Promise.reject(new ResourceNotFoundException({ message: 'no policy', $metadata: {} }));
        }
        if (cmd instanceof DescribeKinesisStreamingDestinationCommand) {
          return Promise.resolve({ KinesisDataStreamDestinations: opts.kinesis ?? [] });
        }
        if (cmd instanceof DescribeContributorInsightsCommand) {
          return Promise.resolve({
            ContributorInsightsStatus: opts.ciStatus,
            ContributorInsightsMode: opts.ciMode,
          });
        }
        return Promise.resolve({});
      });
    };

    it('surfaces ResourcePolicy as a parsed PolicyDocument when attached', async () => {
      const doc = { Version: '2012-10-17', Statement: [{ Effect: 'Allow' }] };
      wireReadbacks({ policy: JSON.stringify(doc) });

      const state = bagOf(await provider.readCurrentState('MyTable', 'MyTable', 'AWS::DynamoDB::Table'));
      expect(state?.['ResourcePolicy']).toEqual({ PolicyDocument: doc });
    });

    it('omits ResourcePolicy when no policy is attached', async () => {
      wireReadbacks({});
      const state = bagOf(await provider.readCurrentState('MyTable', 'MyTable', 'AWS::DynamoDB::Table'));
      expect(state).not.toHaveProperty('ResourcePolicy');
    });

    it('surfaces KinesisStreamSpecification only for an ACTIVE destination', async () => {
      wireReadbacks({
        kinesis: [
          { StreamArn: 'arn:disabled', DestinationStatus: 'DISABLED' },
          {
            StreamArn: 'arn:active',
            DestinationStatus: 'ACTIVE',
            ApproximateCreationDateTimePrecision: 'MILLISECOND',
          },
        ],
      });

      const state = bagOf(await provider.readCurrentState('MyTable', 'MyTable', 'AWS::DynamoDB::Table'));
      expect(state?.['KinesisStreamSpecification']).toEqual({
        StreamArn: 'arn:active',
        ApproximateCreationDateTimePrecision: 'MILLISECOND',
      });
    });

    it('surfaces an UPDATING destination (a precision change in flight, #5385)', async () => {
      wireReadbacks({
        kinesis: [
          {
            StreamArn: 'arn:updating',
            DestinationStatus: 'UPDATING',
            ApproximateCreationDateTimePrecision: 'MICROSECOND',
          },
        ],
      });

      const state = bagOf(await provider.readCurrentState('MyTable', 'MyTable', 'AWS::DynamoDB::Table'));
      expect(state?.['KinesisStreamSpecification']).toEqual({
        StreamArn: 'arn:updating',
        ApproximateCreationDateTimePrecision: 'MICROSECOND',
      });
    });

    it('omits KinesisStreamSpecification when no ACTIVE destination exists', async () => {
      wireReadbacks({ kinesis: [{ StreamArn: 'arn:x', DestinationStatus: 'DISABLED' }] });
      const state = bagOf(await provider.readCurrentState('MyTable', 'MyTable', 'AWS::DynamoDB::Table'));
      expect(state).not.toHaveProperty('KinesisStreamSpecification');
    });

    it('surfaces ContributorInsightsSpecification with Mode when ENABLED', async () => {
      wireReadbacks({ ciStatus: 'ENABLED', ciMode: 'THROTTLED_KEYS' });
      const state = bagOf(await provider.readCurrentState('MyTable', 'MyTable', 'AWS::DynamoDB::Table'));
      expect(state?.['ContributorInsightsSpecification']).toEqual({
        Enabled: true,
        Mode: 'THROTTLED_KEYS',
      });
    });

    it('surfaces ContributorInsightsSpecification without Mode when DISABLED', async () => {
      wireReadbacks({ ciStatus: 'DISABLED', ciMode: 'THROTTLED_KEYS' });
      const state = bagOf(await provider.readCurrentState('MyTable', 'MyTable', 'AWS::DynamoDB::Table'));
      expect(state?.['ContributorInsightsSpecification']).toEqual({ Enabled: false });
    });

    it('reads ContributorInsightsSpecification while ENABLING as enabled, with the reported Mode', async () => {
      wireReadbacks({ ciStatus: 'ENABLING', ciMode: 'ACCESSED_AND_THROTTLED_KEYS' });
      const state = bagOf(await provider.readCurrentState('MyTable', 'MyTable', 'AWS::DynamoDB::Table'));
      expect(state?.['ContributorInsightsSpecification']).toEqual({
        Enabled: true,
        Mode: 'ACCESSED_AND_THROTTLED_KEYS',
      });
    });

    it('reads ContributorInsightsSpecification while DISABLING as disabled', async () => {
      wireReadbacks({ ciStatus: 'DISABLING', ciMode: 'THROTTLED_KEYS' });
      const state = bagOf(await provider.readCurrentState('MyTable', 'MyTable', 'AWS::DynamoDB::Table'));
      expect(state?.['ContributorInsightsSpecification']).toEqual({ Enabled: false });
    });

    it('omits ContributorInsightsSpecification on a FAILED status', async () => {
      wireReadbacks({ ciStatus: 'FAILED' });
      const state = bagOf(await provider.readCurrentState('MyTable', 'MyTable', 'AWS::DynamoDB::Table'));
      expect(state).not.toHaveProperty('ContributorInsightsSpecification');
    });
  });
});

describe('DynamoDBTableProvider import', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // clearAllMocks() keeps unconsumed mockResolvedValueOnce entries; mockReset() drops them.
    mockSend.mockReset();
  });

  const importInput = (overrides: Record<string, unknown> = {}) => ({
    logicalId: 'MyTable',
    resourceType: 'AWS::DynamoDB::Table',
    stackName: 'MyStack',
    region: 'us-east-1',
    properties: {},
    ...overrides,
  });

  it('verifies an explicit TableName override via DescribeTable', async () => {
    mockSend.mockResolvedValueOnce(
      activeTable({ LatestStreamArn: 'arn:aws:dynamodb:us-east-1:123456789012:table/MyTable/stream/s' })
    );
    const provider = new DynamoDBTableProvider();
    const result = await provider.import(importInput({ knownPhysicalId: 'MyTable' }));
    expect(result).toStrictEqual({
      physicalId: 'MyTable',
      attributes: {
        Arn: 'arn:aws:dynamodb:us-east-1:123456789012:table/MyTable',
        TableId: 'id-1',
        StreamArn: 'arn:aws:dynamodb:us-east-1:123456789012:table/MyTable/stream/s',
        TableName: 'MyTable',
      },
    });
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  it('records the table NAME when the override is the table ARN', async () => {
    mockSend.mockResolvedValueOnce(activeTable({ TableName: 'MyTable' }));
    const provider = new DynamoDBTableProvider();
    const result = await provider.import(
      importInput({ knownPhysicalId: 'arn:aws:dynamodb:us-east-1:123456789012:table/MyTable' })
    );
    expect(result?.attributes).toMatchObject({ TableName: 'MyTable' });
  });

  it('omits StreamArn for a table with no stream', async () => {
    mockSend.mockResolvedValueOnce(activeTable());
    const provider = new DynamoDBTableProvider();
    const result = await provider.import(importInput({ knownPhysicalId: 'MyTable' }));
    expect(result?.attributes).not.toHaveProperty('StreamArn');
  });

  it('returns null without any AWS call when no override is supplied (no aws:cdk:path tag walk)', async () => {
    const provider = new DynamoDBTableProvider();
    const result = await provider.import(importInput());
    expect(result).toBeNull();
    expect(mockSend).not.toHaveBeenCalled();
  });
});
