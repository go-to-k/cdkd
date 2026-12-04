import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import {
  CreateTableCommand,
  DeleteTableCommand,
  DescribeTableCommand,
  DescribeContinuousBackupsCommand,
  DescribeTimeToLiveCommand,
  ListTagsOfResourceCommand,
  UpdateContinuousBackupsCommand,
  UpdateTimeToLiveCommand,
} from '@aws-sdk/client-dynamodb';

const mockSend = vi.fn();

// Issue #5451: a rate-limited UpdateTimeToLive is re-sent until the enclosing
// resource deadline runs out. 0 = already out, so a refusal is final at once.
const ttlDeadline = vi.hoisted(() => ({ remainingMs: 0 }));
vi.mock('../../../src/deployment/resource-deadline.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/deployment/resource-deadline.js')>()),
  enclosingDeadlineRemainingMs: () => ttlDeadline.remainingMs,
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    dynamoDB: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

// Issue #4639: `CreateTable` goes through a dedicated client built in the
// shared client's region. Route that one to the shared double, so `mockSend`
// still sees every call; any other region keeps the real class.
vi.mock('@aws-sdk/client-dynamodb', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-dynamodb')>();
  const { getAwsClients } = await import('../../../src/utils/aws-clients.js');
  return {
    ...actual,
    DynamoDBClient: vi.fn((cfg: { region?: string } | undefined) =>
      cfg?.region === 'us-east-1' ? getAwsClients().dynamoDB : new actual.DynamoDBClient(cfg ?? {})),
  };
});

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

import { DynamoDBTableProvider } from '../../../src/provisioning/providers/dynamodb-table-provider.js';

const TABLE_NAME = 'my-table';
const TABLE_ARN = 'arn:aws:dynamodb:us-east-1:123:table/my-table';
const RESOURCE_TYPE = 'AWS::DynamoDB::Table';

const KEY_SCHEMA = [{ AttributeName: 'id', KeyType: 'HASH' }];
const ATTRIBUTE_DEFINITIONS = [{ AttributeName: 'id', AttributeType: 'S' }];

function findCalls<T>(ctor: new (...args: never[]) => T): T[] {
  return mockSend.mock.calls.filter((c) => c[0] instanceof ctor).map((c) => c[0] as T);
}


/** A readCurrentState result that must be a read (or `undefined`), never the gone sentinel. */
function bagOf(
  r: Record<string, unknown> | typeof RESOURCE_NOT_FOUND | undefined
): Record<string, unknown> | undefined {
  expect(r).not.toBe(RESOURCE_NOT_FOUND);
  return r as Record<string, unknown> | undefined;
}

describe('DynamoDBTableProvider PITR / TTL wiring', () => {
  let provider: DynamoDBTableProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new DynamoDBTableProvider();
  });

  describe('handledProperties', () => {
    it('declares PointInTimeRecoverySpecification and TimeToLiveSpecification', () => {
      const handled = provider.handledProperties.get(RESOURCE_TYPE);
      expect(handled?.has('PointInTimeRecoverySpecification')).toBe(true);
      expect(handled?.has('TimeToLiveSpecification')).toBe(true);
    });
  });

  describe('create', () => {
    it('wires PITR via UpdateContinuousBackups and TTL via UpdateTimeToLive after ACTIVE', async () => {
      mockSend.mockResolvedValueOnce({}); // CreateTable
      mockSend.mockResolvedValueOnce({
        Table: { TableName: TABLE_NAME, TableArn: TABLE_ARN, TableStatus: 'ACTIVE' },
      }); // waitForTableActive -> DescribeTable
      mockSend.mockResolvedValueOnce({}); // UpdateContinuousBackups
      mockSend.mockResolvedValueOnce({}); // UpdateTimeToLive

      await provider.create('L', RESOURCE_TYPE, {
        TableName: TABLE_NAME,
        KeySchema: KEY_SCHEMA,
        AttributeDefinitions: ATTRIBUTE_DEFINITIONS,
        BillingMode: 'PAY_PER_REQUEST',
        PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
        TimeToLiveSpecification: { AttributeName: 'expiresAt', Enabled: true },
      });

      const pitrCalls = findCalls(UpdateContinuousBackupsCommand);
      expect(pitrCalls).toHaveLength(1);
      expect(pitrCalls[0]!.input.TableName).toBe(TABLE_NAME);
      // No declared period: the default goes out explicitly (#7680).
      expect(pitrCalls[0]!.input.PointInTimeRecoverySpecification).toEqual({
        PointInTimeRecoveryEnabled: true,
        RecoveryPeriodInDays: 35,
      });

      const ttlCalls = findCalls(UpdateTimeToLiveCommand);
      expect(ttlCalls).toHaveLength(1);
      expect(ttlCalls[0]!.input.TableName).toBe(TABLE_NAME);
      expect(ttlCalls[0]!.input.TimeToLiveSpecification).toEqual({
        Enabled: true,
        AttributeName: 'expiresAt',
      });
    });

    it('passes RecoveryPeriodInDays through to UpdateContinuousBackups when enabling PITR', async () => {
      mockSend.mockResolvedValueOnce({}); // CreateTable
      mockSend.mockResolvedValueOnce({
        Table: { TableName: TABLE_NAME, TableArn: TABLE_ARN, TableStatus: 'ACTIVE' },
      }); // DescribeTable -> ACTIVE
      mockSend.mockResolvedValueOnce({}); // UpdateContinuousBackups

      await provider.create('L', RESOURCE_TYPE, {
        TableName: TABLE_NAME,
        KeySchema: KEY_SCHEMA,
        AttributeDefinitions: ATTRIBUTE_DEFINITIONS,
        BillingMode: 'PAY_PER_REQUEST',
        PointInTimeRecoverySpecification: {
          PointInTimeRecoveryEnabled: true,
          RecoveryPeriodInDays: 14,
        },
      });

      const pitrCalls = findCalls(UpdateContinuousBackupsCommand);
      expect(pitrCalls).toHaveLength(1);
      expect(pitrCalls[0]!.input.PointInTimeRecoverySpecification).toEqual({
        PointInTimeRecoveryEnabled: true,
        RecoveryPeriodInDays: 14,
      });
    });

    it('defaults TTL Enabled to true when only AttributeName is given', async () => {
      mockSend.mockResolvedValueOnce({}); // CreateTable
      mockSend.mockResolvedValueOnce({
        Table: { TableName: TABLE_NAME, TableArn: TABLE_ARN, TableStatus: 'ACTIVE' },
      });
      mockSend.mockResolvedValueOnce({}); // UpdateTimeToLive

      await provider.create('L', RESOURCE_TYPE, {
        KeySchema: KEY_SCHEMA,
        AttributeDefinitions: ATTRIBUTE_DEFINITIONS,
        BillingMode: 'PAY_PER_REQUEST',
        TimeToLiveSpecification: { AttributeName: 'ttl' },
      });

      const ttlCalls = findCalls(UpdateTimeToLiveCommand);
      expect(ttlCalls).toHaveLength(1);
      expect(ttlCalls[0]!.input.TimeToLiveSpecification).toEqual({
        Enabled: true,
        AttributeName: 'ttl',
      });
      // PITR not specified -> no UpdateContinuousBackups call.
      expect(findCalls(UpdateContinuousBackupsCommand)).toHaveLength(0);
    });

    it.each([
      [{ AttributeName: 'ttl', Enabled: false }],
      [{ Enabled: false }],
    ])('sends no UpdateTimeToLive for the disabled TTL spec %j (issue #5447)', async (spec) => {
      // A new table's TTL is DISABLED, and AWS refuses a second disable
      // ("TimeToLive is already disabled").
      mockSend.mockResolvedValueOnce({}); // CreateTable
      mockSend.mockResolvedValueOnce({
        Table: { TableName: TABLE_NAME, TableArn: TABLE_ARN, TableStatus: 'ACTIVE' },
      });

      await provider.create('L', RESOURCE_TYPE, {
        KeySchema: KEY_SCHEMA,
        AttributeDefinitions: ATTRIBUTE_DEFINITIONS,
        BillingMode: 'PAY_PER_REQUEST',
        TimeToLiveSpecification: spec,
      });

      expect(findCalls(UpdateTimeToLiveCommand)).toHaveLength(0);
      expect(findCalls(DescribeTimeToLiveCommand)).toHaveLength(0);
    });

    it('makes no PITR / TTL calls when neither is specified', async () => {
      mockSend.mockResolvedValueOnce({}); // CreateTable
      mockSend.mockResolvedValueOnce({
        Table: { TableName: TABLE_NAME, TableArn: TABLE_ARN, TableStatus: 'ACTIVE' },
      });

      await provider.create('L', RESOURCE_TYPE, {
        KeySchema: KEY_SCHEMA,
        AttributeDefinitions: ATTRIBUTE_DEFINITIONS,
        BillingMode: 'PAY_PER_REQUEST',
      });

      expect(findCalls(UpdateContinuousBackupsCommand)).toHaveLength(0);
      expect(findCalls(UpdateTimeToLiveCommand)).toHaveLength(0);
      // CreateTable must NOT carry these as inline props.
      const createCall = findCalls(CreateTableCommand)[0]!;
      expect(createCall.input).not.toHaveProperty('PointInTimeRecoverySpecification');
      expect(createCall.input).not.toHaveProperty('TimeToLiveSpecification');
    });

    it('retries UpdateTimeToLive when AWS reports PITR is still being enabled', async () => {
      // Enabling PITR puts the table in a transient state; the immediate
      // UpdateTimeToLive is rejected with "Backups are being enabled ...
      // Please retry later" until that settles. The provider must retry.
      ttlDeadline.remainingMs = Infinity;
      vi.useFakeTimers();
      try {
        mockSend.mockResolvedValueOnce({}); // CreateTable
        mockSend.mockResolvedValueOnce({
          Table: { TableName: TABLE_NAME, TableArn: TABLE_ARN, TableStatus: 'ACTIVE' },
        }); // DescribeTable -> ACTIVE
        mockSend.mockResolvedValueOnce({}); // UpdateContinuousBackups (PITR) ok
        mockSend.mockRejectedValueOnce(
          new Error('Backups are being enabled for the table: my-table. Please retry later')
        ); // UpdateTimeToLive attempt 1 -> transient
        mockSend.mockResolvedValueOnce({}); // UpdateTimeToLive attempt 2 -> ok

        const promise = provider.create('L', RESOURCE_TYPE, {
          TableName: TABLE_NAME,
          KeySchema: KEY_SCHEMA,
          AttributeDefinitions: ATTRIBUTE_DEFINITIONS,
          BillingMode: 'PAY_PER_REQUEST',
          PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
          TimeToLiveSpecification: { AttributeName: 'expiresAt', Enabled: true },
        });
        await vi.runAllTimersAsync(); // flush the backoff sleep
        const result = await promise;

        expect(result.physicalId).toBe(TABLE_NAME);
        // UpdateTimeToLive called twice (transient reject, then success).
        expect(findCalls(UpdateTimeToLiveCommand)).toHaveLength(2);
        // The table was NOT rolled back (the retry recovered).
        expect(findCalls(DeleteTableCommand)).toHaveLength(0);
      } finally {
        ttlDeadline.remainingMs = 0;
        vi.useRealTimers();
      }
    });

    it('retries a long PITR-unavailable window every 2 s, not on a doubling schedule', async () => {
      // Measured ap-northeast-1: a fresh table's UpdateContinuousBackups was
      // refused for over 30 s; the old 2,4,8,16,30 s schedule then waited a
      // further ~30 s after the window closed. 16 refusals = a 32 s window.
      vi.useFakeTimers();
      try {
        mockSend.mockResolvedValueOnce({}); // CreateTable
        mockSend.mockResolvedValueOnce({
          Table: { TableName: TABLE_NAME, TableArn: TABLE_ARN, TableStatus: 'ACTIVE' },
        }); // DescribeTable -> ACTIVE
        for (let i = 0; i < 16; i++) {
          mockSend.mockRejectedValueOnce(
            Object.assign(
              new Error('Backups are being enabled for the table: my-table. Please retry later'),
              { name: 'ContinuousBackupsUnavailableException' }
            )
          );
        }
        mockSend.mockResolvedValueOnce({}); // UpdateContinuousBackups -> ok

        const startedAt = Date.now();
        const promise = provider.create('L', RESOURCE_TYPE, {
          TableName: TABLE_NAME,
          KeySchema: KEY_SCHEMA,
          AttributeDefinitions: ATTRIBUTE_DEFINITIONS,
          BillingMode: 'PAY_PER_REQUEST',
          PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
        });
        await vi.runAllTimersAsync();
        await promise;

        expect(findCalls(UpdateContinuousBackupsCommand)).toHaveLength(17);
        // DescribeTable's 1 s poll does not run (ACTIVE on the first read), so
        // the clock moved by the retry sleeps alone: 16 x 2 s.
        expect(Date.now() - startedAt).toBe(32_000);
        expect(findCalls(DeleteTableCommand)).toHaveLength(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it('gives up after the same ~2 min budget the doubling schedule had', async () => {
      vi.useFakeTimers();
      try {
        mockSend.mockResolvedValueOnce({}); // CreateTable
        mockSend.mockResolvedValueOnce({
          Table: { TableName: TABLE_NAME, TableArn: TABLE_ARN, TableStatus: 'ACTIVE' },
        }); // DescribeTable -> ACTIVE
        for (let i = 0; i < 61; i++) {
          mockSend.mockRejectedValueOnce(
            Object.assign(
              new Error('Backups are being enabled for the table: my-table. Please retry later'),
              { name: 'ContinuousBackupsUnavailableException' }
            )
          );
        }
        mockSend.mockResolvedValueOnce({}); // DeleteTable (rollback)

        const startedAt = Date.now();
        let failedAt = 0;
        const outcome = provider
          .create('L', RESOURCE_TYPE, {
            TableName: TABLE_NAME,
            KeySchema: KEY_SCHEMA,
            AttributeDefinitions: ATTRIBUTE_DEFINITIONS,
            BillingMode: 'PAY_PER_REQUEST',
            PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
          })
          .then(
            () => 'resolved',
            () => {
              failedAt = Date.now();
              return 'rejected';
            }
          );
        await vi.runAllTimersAsync();

        expect(await outcome).toBe('rejected');
        // 2+4+8+16+30+30+30 s = 120 s, now as 60 retries 2 s apart.
        expect(findCalls(UpdateContinuousBackupsCommand)).toHaveLength(61);
        expect(failedAt - startedAt).toBe(120_000);
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps the doubling backoff for LimitExceededException (a shared account quota)', async () => {
      vi.useFakeTimers();
      try {
        mockSend.mockResolvedValueOnce({}); // CreateTable
        mockSend.mockResolvedValueOnce({
          Table: { TableName: TABLE_NAME, TableArn: TABLE_ARN, TableStatus: 'ACTIVE' },
        }); // DescribeTable -> ACTIVE
        for (let i = 0; i < 4; i++) {
          mockSend.mockRejectedValueOnce(
            Object.assign(new Error('Too many concurrent table operations'), {
              name: 'LimitExceededException',
            })
          );
        }
        mockSend.mockResolvedValueOnce({}); // UpdateContinuousBackups -> ok

        const startedAt = Date.now();
        const promise = provider.create('L', RESOURCE_TYPE, {
          TableName: TABLE_NAME,
          KeySchema: KEY_SCHEMA,
          AttributeDefinitions: ATTRIBUTE_DEFINITIONS,
          BillingMode: 'PAY_PER_REQUEST',
          PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
        });
        await vi.runAllTimersAsync();
        await promise;

        expect(findCalls(UpdateContinuousBackupsCommand)).toHaveLength(5);
        expect(Date.now() - startedAt).toBe(2_000 + 4_000 + 8_000 + 16_000);
      } finally {
        vi.useRealTimers();
      }
    });

    it('rolls back the table when a post-ACTIVE config step fails permanently', async () => {
      // A non-transient failure on UpdateContinuousBackups must not orphan the
      // already-created table: create() best-effort deletes it before throwing.
      mockSend.mockResolvedValueOnce({}); // CreateTable
      mockSend.mockResolvedValueOnce({
        Table: { TableName: TABLE_NAME, TableArn: TABLE_ARN, TableStatus: 'ACTIVE' },
      }); // DescribeTable -> ACTIVE
      const permanent = new Error('User is not authorized to perform: dynamodb:UpdateContinuousBackups');
      permanent.name = 'AccessDeniedException';
      mockSend.mockRejectedValueOnce(permanent); // UpdateContinuousBackups -> permanent failure
      mockSend.mockResolvedValueOnce({}); // DeleteTable (rollback)

      await expect(
        provider.create('L', RESOURCE_TYPE, {
          TableName: TABLE_NAME,
          KeySchema: KEY_SCHEMA,
          AttributeDefinitions: ATTRIBUTE_DEFINITIONS,
          BillingMode: 'PAY_PER_REQUEST',
          PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
        })
      ).rejects.toThrow(/UpdateContinuousBackups|Failed to create DynamoDB table/);

      // The partially-created table was rolled back.
      expect(findCalls(DeleteTableCommand)).toHaveLength(1);
      expect(findCalls(DeleteTableCommand)[0]!.input.TableName).toBe(TABLE_NAME);
    });
  });

  describe('update', () => {
    function primeDescribeTable(): void {
      mockSend.mockResolvedValueOnce({
        Table: { TableName: TABLE_NAME, TableArn: TABLE_ARN, TableStatus: 'ACTIVE' },
      });
    }

    it('enables PITR when newly added in the template', async () => {
      primeDescribeTable();
      mockSend.mockResolvedValueOnce({}); // UpdateContinuousBackups

      await provider.update(
        'L',
        TABLE_NAME,
        RESOURCE_TYPE,
        { PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true } },
        {}
      );

      const pitrCalls = findCalls(UpdateContinuousBackupsCommand);
      expect(pitrCalls).toHaveLength(1);
      // No declared period: the default goes out explicitly (#7680).
      expect(pitrCalls[0]!.input.PointInTimeRecoverySpecification).toEqual({
        PointInTimeRecoveryEnabled: true,
        RecoveryPeriodInDays: 35,
      });
    });

    it('resets the recovery period to 35 days when the template drops it (go-to-k/cdkd#7680)', async () => {
      // DynamoDB keeps an enabled table's old window when an enable carries no
      // period (measured: 7 stayed 7), while CloudFormation's removal leaves 35.
      primeDescribeTable();
      mockSend.mockResolvedValueOnce({}); // UpdateContinuousBackups

      await provider.update(
        'L',
        TABLE_NAME,
        RESOURCE_TYPE,
        { PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true } },
        {
          PointInTimeRecoverySpecification: {
            PointInTimeRecoveryEnabled: true,
            RecoveryPeriodInDays: 7,
          },
        }
      );

      const pitrCalls = findCalls(UpdateContinuousBackupsCommand);
      expect(pitrCalls).toHaveLength(1);
      expect(pitrCalls[0]!.input.PointInTimeRecoverySpecification).toEqual({
        PointInTimeRecoveryEnabled: true,
        RecoveryPeriodInDays: 35,
      });
    });

    it('disables PITR when removed from the template', async () => {
      primeDescribeTable();
      mockSend.mockResolvedValueOnce({}); // UpdateContinuousBackups

      await provider.update(
        'L',
        TABLE_NAME,
        RESOURCE_TYPE,
        {},
        { PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true } }
      );

      const pitrCalls = findCalls(UpdateContinuousBackupsCommand);
      expect(pitrCalls).toHaveLength(1);
      expect(pitrCalls[0]!.input.PointInTimeRecoverySpecification).toEqual({
        PointInTimeRecoveryEnabled: false,
      });
    });

    it('updates TTL when its value changes', async () => {
      primeDescribeTable();
      mockSend.mockResolvedValueOnce({}); // UpdateTimeToLive

      await provider.update(
        'L',
        TABLE_NAME,
        RESOURCE_TYPE,
        { TimeToLiveSpecification: { AttributeName: 'expiresAt', Enabled: true } },
        { TimeToLiveSpecification: { AttributeName: 'expiresAt', Enabled: false } }
      );

      const ttlCalls = findCalls(UpdateTimeToLiveCommand);
      expect(ttlCalls).toHaveLength(1);
      expect(ttlCalls[0]!.input.TimeToLiveSpecification).toEqual({
        Enabled: true,
        AttributeName: 'expiresAt',
      });
    });

    it('disables TTL using the previous AttributeName when removed', async () => {
      primeDescribeTable();
      mockSend.mockResolvedValueOnce({}); // UpdateTimeToLive

      await provider.update(
        'L',
        TABLE_NAME,
        RESOURCE_TYPE,
        {},
        { TimeToLiveSpecification: { AttributeName: 'expiresAt', Enabled: true } }
      );

      const ttlCalls = findCalls(UpdateTimeToLiveCommand);
      expect(ttlCalls).toHaveLength(1);
      expect(ttlCalls[0]!.input.TimeToLiveSpecification).toEqual({
        Enabled: false,
        AttributeName: 'expiresAt',
      });
    });

    describe('TTL Enabled: false without AttributeName (issue #5447)', () => {
      function routeSends(ttlDescription?: Record<string, unknown>): void {
        mockSend.mockImplementation(async (cmd: unknown) => {
          if (cmd instanceof DescribeTableCommand) {
            return { Table: { TableName: TABLE_NAME, TableArn: TABLE_ARN, TableStatus: 'ACTIVE' } };
          }
          if (cmd instanceof DescribeTimeToLiveCommand) {
            return { TimeToLiveDescription: ttlDescription };
          }
          return {};
        });
      }
      const ttlSpecsSent = (): unknown[] =>
        findCalls(UpdateTimeToLiveCommand).map((c) => c.input.TimeToLiveSpecification);

      it('disables TTL on the recorded AttributeName without a DescribeTimeToLive', async () => {
        routeSends();
        await provider.update(
          'L',
          TABLE_NAME,
          RESOURCE_TYPE,
          { TimeToLiveSpecification: { Enabled: false } },
          { TimeToLiveSpecification: { AttributeName: 'expiresAt', Enabled: true } }
        );
        expect(ttlSpecsSent()).toEqual([{ Enabled: false, AttributeName: 'expiresAt' }]);
        expect(findCalls(DescribeTimeToLiveCommand)).toHaveLength(0);
      });

      it('disables TTL on the recorded AttributeName for a stringified "false"', async () => {
        routeSends();
        await provider.update(
          'L',
          TABLE_NAME,
          RESOURCE_TYPE,
          { TimeToLiveSpecification: { Enabled: 'false' } },
          { TimeToLiveSpecification: { AttributeName: 'expiresAt', Enabled: true } }
        );
        expect(ttlSpecsSent()).toEqual([{ Enabled: false, AttributeName: 'expiresAt' }]);
      });

      it('disables on the attribute TTL is active on, not a different declared one', async () => {
        routeSends();
        await provider.update(
          'L',
          TABLE_NAME,
          RESOURCE_TYPE,
          { TimeToLiveSpecification: { AttributeName: 'other', Enabled: false } },
          { TimeToLiveSpecification: { AttributeName: 'expiresAt', Enabled: true } }
        );
        expect(ttlSpecsSent()).toEqual([{ Enabled: false, AttributeName: 'expiresAt' }]);
      });

      it.each(['ENABLED', 'ENABLING'])(
        'disables TTL on the live AttributeName (%s) when no enabled spec was recorded',
        async (status) => {
          routeSends({ TimeToLiveStatus: status, AttributeName: 'liveTtl' });
          await provider.update(
            'L',
            TABLE_NAME,
            RESOURCE_TYPE,
            { TimeToLiveSpecification: { Enabled: false } },
            {}
          );
          expect(findCalls(DescribeTimeToLiveCommand)[0]!.input.TableName).toBe(TABLE_NAME);
          expect(ttlSpecsSent()).toEqual([{ Enabled: false, AttributeName: 'liveTtl' }]);
        }
      );

      it.each(['DISABLED', 'DISABLING'])(
        'sends nothing when the live TTL is %s',
        async (status) => {
          routeSends({ TimeToLiveStatus: status, AttributeName: 'liveTtl' });
          await provider.update(
            'L',
            TABLE_NAME,
            RESOURCE_TYPE,
            { TimeToLiveSpecification: { Enabled: false } },
            {}
          );
          expect(findCalls(DescribeTimeToLiveCommand)).toHaveLength(1);
          expect(ttlSpecsSent()).toEqual([]);
        }
      );

      it('reads the live TTL, and sends nothing, when the template removes a spec recorded as disabled', async () => {
        // AWS refuses to disable a disabled TTL ("TimeToLive is already disabled").
        routeSends({ TimeToLiveStatus: 'DISABLED', AttributeName: 'expiresAt' });
        await provider.update(
          'L',
          TABLE_NAME,
          RESOURCE_TYPE,
          {},
          { TimeToLiveSpecification: { AttributeName: 'expiresAt', Enabled: false } }
        );
        expect(findCalls(DescribeTimeToLiveCommand)).toHaveLength(1);
        expect(ttlSpecsSent()).toEqual([]);
      });

      it('repairs a pre-#5447 record of a name-less disable that left TTL enabled', async () => {
        // The pre-fix deploy recorded `{ Enabled: false }` while sending nothing,
        // so the record says disabled and AWS says enabled.
        routeSends({ TimeToLiveStatus: 'ENABLED', AttributeName: 'expiresAt' });
        await provider.update(
          'L',
          TABLE_NAME,
          RESOURCE_TYPE,
          { TimeToLiveSpecification: { AttributeName: 'expiresAt', Enabled: false } },
          { TimeToLiveSpecification: { Enabled: false } }
        );
        expect(ttlSpecsSent()).toEqual([{ Enabled: false, AttributeName: 'expiresAt' }]);
      });

      it.each([
        ['treats AWS "already disabled" as done', 'TimeToLive is already disabled', true],
        ['still fails on any other refusal of the disable', 'Some other refusal', false],
      ])('%s for a disable on the recorded AttributeName', async (_label, text, resolves) => {
        // The recorded-name disable skips the live read, so a retry after a
        // partial failure, or an out-of-band disable, meets this refusal.
        const refusal = Object.assign(new Error(text), {
          name: 'ValidationException',
          $fault: 'client',
          $metadata: {},
        });
        mockSend.mockImplementation(async (cmd: unknown) => {
          if (cmd instanceof UpdateTimeToLiveCommand) throw refusal;
          return { Table: { TableName: TABLE_NAME, TableArn: TABLE_ARN, TableStatus: 'ACTIVE' } };
        });
        const run = provider.update(
          'L',
          TABLE_NAME,
          RESOURCE_TYPE,
          { TimeToLiveSpecification: { Enabled: false } },
          { TimeToLiveSpecification: { AttributeName: 'expiresAt', Enabled: true } }
        );
        if (resolves) await expect(run).resolves.toBeDefined();
        else await expect(run).rejects.toThrow();
        expect(ttlSpecsSent()).toEqual([{ Enabled: false, AttributeName: 'expiresAt' }]);
      });

      it('waits out the TTL rate-limit interval and re-sends until AWS accepts, like CloudFormation (#5451)', async () => {
        ttlDeadline.remainingMs = Infinity;
        vi.useFakeTimers();
        try {
          let ttlSends = 0;
          mockSend.mockImplementation(async (cmd: unknown) => {
            if (cmd instanceof UpdateTimeToLiveCommand) {
              ttlSends += 1;
              if (ttlSends <= 2) {
                throw Object.assign(
                  new Error('Time to live has been modified multiple times within a fixed interval'),
                  { name: 'ValidationException', $fault: 'client', $metadata: {} }
                );
              }
              return {};
            }
            return { Table: { TableName: TABLE_NAME, TableArn: TABLE_ARN, TableStatus: 'ACTIVE' } };
          });
          const run = provider.update(
            'L',
            TABLE_NAME,
            RESOURCE_TYPE,
            { TimeToLiveSpecification: { Enabled: false } },
            { TimeToLiveSpecification: { AttributeName: 'expiresAt', Enabled: true } }
          );
          await vi.runAllTimersAsync();
          await expect(run).resolves.toBeDefined();
          expect(ttlSends).toBe(3);
          expect(ttlSpecsSent()).toEqual(
            Array(3).fill({ Enabled: false, AttributeName: 'expiresAt' })
          );
        } finally {
          vi.useRealTimers();
          ttlDeadline.remainingMs = 0;
        }
      });

      it('passes the rate-limit announcement and debug lines through the masker (#5451)', async () => {
        ttlDeadline.remainingMs = 20;
        try {
          let ttlSends = 0;
          mockSend.mockImplementation(async (cmd: unknown) => {
            if (cmd instanceof UpdateTimeToLiveCommand) {
              ttlSends += 1;
              if (ttlSends === 1) {
                throw Object.assign(
                  new Error('Time to live has been modified multiple times within a fixed interval'),
                  { name: 'ValidationException', $fault: 'client', $metadata: {} }
                );
              }
              return {};
            }
            return { Table: { TableName: TABLE_NAME, TableArn: TABLE_ARN, TableStatus: 'ACTIVE' } };
          });
          const { getLogger } = await import('../../../src/utils/logger.js');
          const child = getLogger().child('x') as unknown as {
            info: ReturnType<typeof vi.fn>;
            debug: ReturnType<typeof vi.fn>;
          };
          await provider.update(
            'L',
            TABLE_NAME,
            RESOURCE_TYPE,
            { TimeToLiveSpecification: { Enabled: false } },
            { TimeToLiveSpecification: { AttributeName: 'expiresAt', Enabled: true } },
            { maskSecrets: (text: string) => text.replaceAll(TABLE_NAME, '***') }
          );
          expect(ttlSends).toBe(2);
          const lines = [...child.info.mock.calls, ...child.debug.mock.calls].map((c) =>
            String(c[0])
          );
          expect(lines.some((l) => l.includes('TimeToLive was changed recently'))).toBe(true);
          expect(lines.some((l) => l.includes('Set TimeToLive Enabled=false'))).toBe(true);
          expect(lines.filter((l) => l.includes(TABLE_NAME))).toEqual([]);
        } finally {
          ttlDeadline.remainingMs = 0;
        }
      });

      it.each([
        ['retries a transient refusal while the deadline has time left', Infinity, 2],
        ['sends no retry once the resource deadline has run out', 0, 1],
      ])('%s (#5451)', async (_label, remaining, expectedSends) => {
        ttlDeadline.remainingMs = remaining;
        vi.useFakeTimers();
        try {
          let ttlSends = 0;
          mockSend.mockImplementation(async (cmd: unknown) => {
            if (cmd instanceof UpdateTimeToLiveCommand) {
              ttlSends += 1;
              if (ttlSends === 1) {
                throw Object.assign(new Error('Table is being updated'), {
                  name: 'ResourceInUseException',
                  $fault: 'client',
                  $metadata: {},
                });
              }
              return {};
            }
            return { Table: { TableName: TABLE_NAME, TableArn: TABLE_ARN, TableStatus: 'ACTIVE' } };
          });
          const run = provider
            .update(
              'L',
              TABLE_NAME,
              RESOURCE_TYPE,
              { TimeToLiveSpecification: { AttributeName: 'expiresAt', Enabled: true } },
              { TimeToLiveSpecification: { AttributeName: 'expiresAt', Enabled: false } }
            )
            .then(
              () => 'ok',
              () => 'failed'
            );
          await vi.runAllTimersAsync();
          expect(await run).toBe(expectedSends === 2 ? 'ok' : 'failed');
          expect(ttlSends).toBe(expectedSends);
        } finally {
          vi.useRealTimers();
          ttlDeadline.remainingMs = 0;
        }
      });

      it('reports AWS refusing the disable within the TTL rate-limit interval', async () => {
        routeSends();
        const refusal = Object.assign(
          new Error('Time to live has been modified multiple times within a fixed interval'),
          { name: 'ValidationException', $fault: 'client', $metadata: {} }
        );
        mockSend.mockImplementation(async (cmd: unknown) => {
          if (cmd instanceof UpdateTimeToLiveCommand) throw refusal;
          return { Table: { TableName: TABLE_NAME, TableArn: TABLE_ARN, TableStatus: 'ACTIVE' } };
        });
        const err = await provider
          .update(
            'L',
            TABLE_NAME,
            RESOURCE_TYPE,
            { TimeToLiveSpecification: { Enabled: false } },
            { TimeToLiveSpecification: { AttributeName: 'expiresAt', Enabled: true } }
          )
          .then(
            () => undefined,
            (e: unknown) => e as Error
          );
        expect(err?.message).toContain(
          'DynamoDB table L: AWS refused to disable TimeToLive because it was already modified'
        );
        expect(err?.message).toContain('kept refusing until the resource timeout ran out');
        expect(ttlSpecsSent()).toEqual([{ Enabled: false, AttributeName: 'expiresAt' }]);
      });

      it('reads the live TTL, and sends nothing, when the AttributeName is dropped from a spec recorded as disabled', async () => {
        routeSends({ TimeToLiveStatus: 'DISABLED', AttributeName: 'expiresAt' });
        await provider.update(
          'L',
          TABLE_NAME,
          RESOURCE_TYPE,
          { TimeToLiveSpecification: { Enabled: false } },
          { TimeToLiveSpecification: { AttributeName: 'expiresAt', Enabled: false } }
        );
        expect(findCalls(DescribeTimeToLiveCommand)).toHaveLength(1);
        expect(ttlSpecsSent()).toEqual([]);
      });
    });

    it('makes no PITR / TTL calls when neither changed', async () => {
      primeDescribeTable();

      const props = {
        PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
        TimeToLiveSpecification: { AttributeName: 'expiresAt', Enabled: true },
      };

      await provider.update('L', TABLE_NAME, RESOURCE_TYPE, props, props);

      expect(findCalls(UpdateContinuousBackupsCommand)).toHaveLength(0);
      expect(findCalls(UpdateTimeToLiveCommand)).toHaveLength(0);
    });
  });

  describe('readCurrentState', () => {
    // The reads after DescribeTimeToLive (Kinesis streaming destinations and
    // the rest) answer empty. Set here rather than inherited from an earlier
    // test's `mockImplementation`, which `mockReset` wipes.
    beforeEach(() => {
      mockSend.mockResolvedValue({});
    });

    function primeBase(): void {
      mockSend.mockResolvedValueOnce({
        Table: { TableName: TABLE_NAME, TableArn: TABLE_ARN },
      }); // DescribeTable
      mockSend.mockResolvedValueOnce({ Tags: [] }); // ListTagsOfResource
    }

    it('surfaces PITR enabled and TTL enabled when AWS reports them', async () => {
      primeBase();
      mockSend.mockResolvedValueOnce({
        ContinuousBackupsDescription: {
          PointInTimeRecoveryDescription: { PointInTimeRecoveryStatus: 'ENABLED' },
        },
      }); // DescribeContinuousBackups
      mockSend.mockResolvedValueOnce({
        TimeToLiveDescription: { TimeToLiveStatus: 'ENABLED', AttributeName: 'expiresAt' },
      }); // DescribeTimeToLive

      const result = bagOf(await provider.readCurrentState(TABLE_NAME, 'L', RESOURCE_TYPE));

      expect(mockSend.mock.calls[0]?.[0]).toBeInstanceOf(DescribeTableCommand);
      expect(mockSend.mock.calls[1]?.[0]).toBeInstanceOf(ListTagsOfResourceCommand);
      expect(mockSend.mock.calls[2]?.[0]).toBeInstanceOf(DescribeContinuousBackupsCommand);
      expect(mockSend.mock.calls[3]?.[0]).toBeInstanceOf(DescribeTimeToLiveCommand);

      expect(result?.PointInTimeRecoverySpecification).toEqual({
        PointInTimeRecoveryEnabled: true,
      });
      expect(result?.TimeToLiveSpecification).toEqual({
        AttributeName: 'expiresAt',
        Enabled: true,
      });
    });

    it('surfaces RecoveryPeriodInDays when AWS reports it on an enabled PITR table', async () => {
      primeBase();
      mockSend.mockResolvedValueOnce({
        ContinuousBackupsDescription: {
          PointInTimeRecoveryDescription: {
            PointInTimeRecoveryStatus: 'ENABLED',
            RecoveryPeriodInDays: 14,
          },
        },
      }); // DescribeContinuousBackups
      mockSend.mockResolvedValueOnce({ TimeToLiveDescription: { TimeToLiveStatus: 'DISABLED' } }); // DescribeTimeToLive

      const result = bagOf(await provider.readCurrentState(TABLE_NAME, 'L', RESOURCE_TYPE));

      expect(result?.PointInTimeRecoverySpecification).toEqual({
        PointInTimeRecoveryEnabled: true,
        RecoveryPeriodInDays: 14,
      });
    });

    it('surfaces PITR as disabled (false) when AWS reports DISABLED', async () => {
      primeBase();
      mockSend.mockResolvedValueOnce({
        ContinuousBackupsDescription: {
          PointInTimeRecoveryDescription: { PointInTimeRecoveryStatus: 'DISABLED' },
        },
      });
      mockSend.mockResolvedValueOnce({
        TimeToLiveDescription: { TimeToLiveStatus: 'DISABLED' },
      });

      const result = bagOf(await provider.readCurrentState(TABLE_NAME, 'L', RESOURCE_TYPE));

      expect(result?.PointInTimeRecoverySpecification).toEqual({
        PointInTimeRecoveryEnabled: false,
      });
      // DISABLED TTL has no AttributeName; CFn rejects a TTL spec without one,
      // so the key must be omitted entirely.
      expect(result).not.toHaveProperty('TimeToLiveSpecification');
    });

    it('omits TTL on a transient ENABLING / DISABLING status', async () => {
      primeBase();
      mockSend.mockResolvedValueOnce({
        ContinuousBackupsDescription: {
          PointInTimeRecoveryDescription: { PointInTimeRecoveryStatus: 'ENABLED' },
        },
      });
      mockSend.mockResolvedValueOnce({
        TimeToLiveDescription: { TimeToLiveStatus: 'ENABLING', AttributeName: 'expiresAt' },
      });

      const result = bagOf(await provider.readCurrentState(TABLE_NAME, 'L', RESOURCE_TYPE));

      expect(result).not.toHaveProperty('TimeToLiveSpecification');
    });

    it('omits both keys when AWS returns no PITR / TTL descriptions', async () => {
      primeBase();
      mockSend.mockResolvedValueOnce({}); // DescribeContinuousBackups (empty)
      mockSend.mockResolvedValueOnce({}); // DescribeTimeToLive (empty)

      const result = bagOf(await provider.readCurrentState(TABLE_NAME, 'L', RESOURCE_TYPE));

      expect(result).not.toHaveProperty('PointInTimeRecoverySpecification');
      expect(result).not.toHaveProperty('TimeToLiveSpecification');
    });
  });
});
