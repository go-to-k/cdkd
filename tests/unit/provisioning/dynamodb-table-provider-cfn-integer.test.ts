import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  CreateTableCommand,
  DescribeTableCommand,
  UpdateContinuousBackupsCommand,
  UpdateTableCommand,
} from '@aws-sdk/client-dynamodb';

const { mockSend, childLogger } = vi.hoisted(() => ({
  mockSend: vi.fn(),
  childLogger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn((): unknown => childLogger),
  },
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    dynamoDB: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

// CreateTable uses its own client in the shared client's region; route that region to the shared
// double so mockSend sees it.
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

function warnings(): string {
  return childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n');
}

function primeGeneric(live?: { billingMode?: string; indexes?: unknown[] }): void {
  mockSend.mockImplementation((cmd: unknown) => {
    if (cmd instanceof DescribeTableCommand) {
      return Promise.resolve({
        Table: {
          TableName: TABLE_NAME,
          TableArn: TABLE_ARN,
          TableStatus: 'ACTIVE',
          ...(live?.billingMode !== undefined && {
            BillingModeSummary: { BillingMode: live.billingMode },
          }),
          ...(live?.indexes !== undefined &&
            live.indexes.length > 0 && { GlobalSecondaryIndexes: live.indexes }),
        },
      });
    }
    return Promise.resolve({});
  });
}

const LIVE_GSI = (name: string) => ({
  IndexName: name,
  IndexStatus: 'ACTIVE',
  ProvisionedThroughput: { ReadCapacityUnits: 0, WriteCapacityUnits: 0 },
});

const cfnGsi = (name: string, read: unknown, write: unknown) => ({
  IndexName: name,
  KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
  Projection: { ProjectionType: 'ALL' },
  ProvisionedThroughput: { ReadCapacityUnits: read, WriteCapacityUnits: write },
});

const ABSENT = Symbol('absent');

/** `sent: undefined` means the member is omitted from the request. */
const TABLE_CAPACITY_MATRIX: ReadonlyArray<{
  readonly value: unknown;
  readonly sent: number | undefined;
  readonly warned: boolean;
  readonly before: string;
}> = [
  { value: 5, sent: 5, warned: false, before: '5' },
  { value: '6', sent: 6, warned: false, before: '6' },
  { value: '+8', sent: 8, warned: false, before: '8' },
  { value: '010', sent: 10, warned: false, before: '10' },
  { value: ABSENT, sent: 5, warned: false, before: '5 (the ?? default)' },
  { value: null, sent: 5, warned: false, before: '5 (the ?? default)' },
  { value: ' 7 ', sent: undefined, warned: true, before: '7' },
  { value: '7 ', sent: undefined, warned: true, before: '7' },
  { value: '', sent: undefined, warned: true, before: '0' },
  { value: '0x9', sent: undefined, warned: true, before: '9' },
  { value: '1e1', sent: undefined, warned: true, before: '10' },
  { value: '6.0', sent: undefined, warned: true, before: '6' },
  { value: '6.5', sent: undefined, warned: true, before: '6.5' },
  { value: 'abc', sent: undefined, warned: true, before: 'NaN' },
  { value: true, sent: undefined, warned: true, before: '1' },
  { value: [], sent: undefined, warned: true, before: '0' },
  { value: {}, sent: undefined, warned: true, before: 'NaN' },
  { value: { Ref: 'Unset' }, sent: undefined, warned: true, before: 'NaN' },
  { value: 6.5, sent: undefined, warned: true, before: '6.5' },
];

describe('AWS::DynamoDB::Table Integer forwarders read CloudFormation grammar (#3147)', () => {
  let provider: DynamoDBTableProvider;

  beforeEach(() => {
    // mockReset, because clearAllMocks leaves `*Once` queues intact across tests.
    mockSend.mockReset();
    vi.clearAllMocks();
    provider = new DynamoDBTableProvider();
  });

  const label = (v: unknown): string =>
    typeof v === 'number' || typeof v === 'symbol' ? String(v) : (JSON.stringify(v) ?? 'absent');

  describe('the table-level ProvisionedThroughput matrix', () => {
    it('keeps its per-outcome row counts', () => {
      const dropped = TABLE_CAPACITY_MATRIX.filter((r) => r.sent === undefined);
      const forwarded = TABLE_CAPACITY_MATRIX.filter((r) => r.sent !== undefined);
      expect(TABLE_CAPACITY_MATRIX.length).toBe(19);
      expect(dropped.length).toBe(13);
      expect(forwarded.length).toBe(6);
      expect(dropped.every((r) => r.warned)).toBe(true);
      expect(forwarded.every((r) => !r.warned)).toBe(true);
      expect(TABLE_CAPACITY_MATRIX.filter((r) => r.sent === 5 && !r.warned).length).toBe(3);
    });

    for (const row of TABLE_CAPACITY_MATRIX) {
      it(`create: ReadCapacityUnits ${label(row.value)} -> ${String(row.sent)} (was: ${row.before})`, async () => {
        primeGeneric();
        await provider.create('L', RESOURCE_TYPE, {
          TableName: TABLE_NAME,
          KeySchema: KEY_SCHEMA,
          AttributeDefinitions: ATTRIBUTE_DEFINITIONS,
          BillingMode: 'PROVISIONED',
          ProvisionedThroughput: {
            ...(row.value === ABSENT ? {} : { ReadCapacityUnits: row.value }),
            WriteCapacityUnits: 5,
          },
        });

        const create = findCalls(CreateTableCommand)[0];
        expect(create?.input.ProvisionedThroughput?.ReadCapacityUnits).toBe(row.sent);
        expect(create?.input.ProvisionedThroughput?.WriteCapacityUnits).toBe(5);
        expect(warnings().includes('ProvisionedThroughput.ReadCapacityUnits')).toBe(row.warned);
      });

      it(`flip: ReadCapacityUnits ${label(row.value)} -> ${String(row.sent)} (was: ${row.before})`, async () => {
        primeGeneric({ billingMode: 'PAY_PER_REQUEST' });
        await provider.update(
          'L',
          TABLE_NAME,
          RESOURCE_TYPE,
          {
            TableName: TABLE_NAME,
            BillingMode: 'PROVISIONED',
            ProvisionedThroughput: {
              ...(row.value === ABSENT ? {} : { ReadCapacityUnits: row.value }),
              WriteCapacityUnits: 5,
            },
          },
          { TableName: TABLE_NAME, BillingMode: 'PAY_PER_REQUEST' }
        );

        const flip = findCalls(UpdateTableCommand).find((c) => c.input.BillingMode !== undefined);
        expect(flip?.input.ProvisionedThroughput?.ReadCapacityUnits).toBe(row.sent);
        expect(flip?.input.ProvisionedThroughput?.WriteCapacityUnits).toBe(5);
        expect(warnings().includes('ProvisionedThroughput.ReadCapacityUnits')).toBe(row.warned);
      });
    }

    it('names the WRITE member when that is the one that is unusable', async () => {
      primeGeneric();
      await provider.create('L', RESOURCE_TYPE, {
        TableName: TABLE_NAME,
        KeySchema: KEY_SCHEMA,
        AttributeDefinitions: ATTRIBUTE_DEFINITIONS,
        BillingMode: 'PROVISIONED',
        ProvisionedThroughput: { ReadCapacityUnits: 5, WriteCapacityUnits: '0x9' },
      });

      expect(warnings()).toContain('ProvisionedThroughput.WriteCapacityUnits');
      expect(warnings()).not.toContain('ProvisionedThroughput.ReadCapacityUnits');
      const create = findCalls(CreateTableCommand)[0];
      expect(create?.input.ProvisionedThroughput).toEqual({
        ReadCapacityUnits: 5,
        WriteCapacityUnits: undefined,
      });
    });

    it('says NO capacity was substituted, since a fallback would be invisible afterwards', async () => {
      primeGeneric();
      await provider.create('L', RESOURCE_TYPE, {
        TableName: TABLE_NAME,
        KeySchema: KEY_SCHEMA,
        AttributeDefinitions: ATTRIBUTE_DEFINITIONS,
        BillingMode: 'PROVISIONED',
        ProvisionedThroughput: { ReadCapacityUnits: ' 7 ', WriteCapacityUnits: 5 },
      });

      expect(warnings()).toContain('NO capacity was substituted');
      expect(warnings()).toContain('decimal digits');
    });
  });

  describe('PointInTimeRecoverySpecification.RecoveryPeriodInDays', () => {
    // `sent: undefined` means refused on the template path, dropped on a state replay.
    const rows: ReadonlyArray<{ value: unknown; sent: number | undefined; before: string }> = [
      { value: 7, sent: 7, before: '7' },
      { value: '7', sent: 7, before: '7' },
      { value: '+8', sent: 8, before: '8' },
      { value: '010', sent: 10, before: '10' },
      { value: 1, sent: 1, before: '1' },
      { value: 35, sent: 35, before: '35' },
      { value: 0, sent: undefined, before: '0' },
      { value: 36, sent: undefined, before: '36' },
      { value: ' 7 ', sent: undefined, before: '7' },
      { value: '0x9', sent: undefined, before: '9' },
      { value: '1e1', sent: undefined, before: '10' },
      { value: 'abc', sent: undefined, before: 'NaN' },
      { value: null, sent: undefined, before: 'NaN' },
      { value: { Ref: 'Unset' }, sent: undefined, before: 'NaN' },
    ];

    it('the matrix keeps rows on both sides of the verdict', () => {
      expect(rows.filter((r) => r.sent === undefined).length).toBeGreaterThanOrEqual(8);
      expect(rows.filter((r) => r.sent !== undefined).length).toBeGreaterThanOrEqual(6);
    });

    const pitr = (value: unknown) => ({
      PointInTimeRecoveryEnabled: true,
      RecoveryPeriodInDays: value,
    });

    const createWith = (value: unknown, replayingState?: boolean) =>
      provider.create(
        'L',
        RESOURCE_TYPE,
        {
          TableName: TABLE_NAME,
          KeySchema: KEY_SCHEMA,
          AttributeDefinitions: ATTRIBUTE_DEFINITIONS,
          BillingMode: 'PAY_PER_REQUEST',
          PointInTimeRecoverySpecification: pitr(value),
        },
        replayingState === undefined ? undefined : { replayingState }
      );

    for (const row of rows) {
      it(`create: ${label(row.value)} -> ${row.sent === undefined ? 'REFUSED' : String(row.sent)} (was: ${row.before})`, async () => {
        primeGeneric();
        if (row.sent === undefined) {
          await expect(createWith(row.value)).rejects.toThrow(
            /PointInTimeRecoverySpecification\.RecoveryPeriodInDays must be an integer between 1 and 35 .*Fix the template value/
          );
          expect(mockSend).not.toHaveBeenCalled();
          return;
        }
        await createWith(row.value);
        const backups = findCalls(UpdateContinuousBackupsCommand)[0];
        expect(backups?.input.PointInTimeRecoverySpecification).toEqual({
          PointInTimeRecoveryEnabled: true,
          RecoveryPeriodInDays: row.sent ?? 35,
        });
        expect(warnings()).not.toContain('RecoveryPeriodInDays');
      });

      it(`update: ${label(row.value)} -> ${row.sent === undefined ? 'REFUSED' : String(row.sent)}`, async () => {
        primeGeneric({ billingMode: 'PAY_PER_REQUEST' });
        const run = provider.update(
          'L',
          TABLE_NAME,
          RESOURCE_TYPE,
          {
            TableName: TABLE_NAME,
            BillingMode: 'PAY_PER_REQUEST',
            PointInTimeRecoverySpecification: pitr(row.value),
          },
          { TableName: TABLE_NAME, BillingMode: 'PAY_PER_REQUEST' }
        );
        if (row.sent === undefined) {
          await expect(run).rejects.toThrow(
            /AWS::DynamoDB::Table L: .*RecoveryPeriodInDays must be an integer between 1 and 35 .*Nothing was applied to the table; fix the template value/
          );
          expect(mockSend).not.toHaveBeenCalled();
          return;
        }
        await run;
        const backups = findCalls(UpdateContinuousBackupsCommand)[0];
        expect(backups?.input.PointInTimeRecoverySpecification).toEqual({
          PointInTimeRecoveryEnabled: true,
          RecoveryPeriodInDays: row.sent ?? 35,
        });
      });
    }

    it('refuses a non-object block on both paths, which the applier read as "disabled"', async () => {
      for (const block of ['true', [], 7]) {
        mockSend.mockReset();
        primeGeneric();
        await expect(
          provider.create('L', RESOURCE_TYPE, {
            TableName: TABLE_NAME,
            KeySchema: KEY_SCHEMA,
            AttributeDefinitions: ATTRIBUTE_DEFINITIONS,
            BillingMode: 'PAY_PER_REQUEST',
            PointInTimeRecoverySpecification: block,
          })
        ).rejects.toThrow(/PointInTimeRecoverySpecification must be an object/);
        expect(mockSend).not.toHaveBeenCalled();

        primeGeneric({ billingMode: 'PAY_PER_REQUEST' });
        await expect(
          provider.update(
            'L',
            TABLE_NAME,
            RESOURCE_TYPE,
            {
              TableName: TABLE_NAME,
              BillingMode: 'PAY_PER_REQUEST',
              PointInTimeRecoverySpecification: block,
            },
            { TableName: TABLE_NAME, BillingMode: 'PAY_PER_REQUEST' }
          )
        ).rejects.toThrow(/PointInTimeRecoverySpecification must be an object/);
        expect(mockSend).not.toHaveBeenCalled();
      }
    });

    it('names the shape, never the value: a resolved secret stays out of both refusals', async () => {
      const SECRET = 's3cr3t-period-value';
      primeGeneric();
      const createError = await createWith(SECRET).catch((e: unknown) => e);
      expect(String(createError)).toContain('RecoveryPeriodInDays must be an integer');
      expect(String(createError)).not.toContain(SECRET);

      primeGeneric({ billingMode: 'PAY_PER_REQUEST' });
      const updateError = await provider
        .update(
          'L',
          TABLE_NAME,
          RESOURCE_TYPE,
          {
            TableName: TABLE_NAME,
            BillingMode: 'PAY_PER_REQUEST',
            PointInTimeRecoverySpecification: pitr(SECRET),
          },
          { TableName: TABLE_NAME, BillingMode: 'PAY_PER_REQUEST' }
        )
        .catch((e: unknown) => e);
      expect(String(updateError)).toContain('RecoveryPeriodInDays must be an integer');
      expect(String(updateError)).not.toContain(SECRET);
    });

    it('refuses even with PITR disabled: CloudFormation rejects the spelling either way', async () => {
      primeGeneric();
      await expect(
        provider.create('L', RESOURCE_TYPE, {
          TableName: TABLE_NAME,
          KeySchema: KEY_SCHEMA,
          AttributeDefinitions: ATTRIBUTE_DEFINITIONS,
          BillingMode: 'PAY_PER_REQUEST',
          PointInTimeRecoverySpecification: {
            PointInTimeRecoveryEnabled: false,
            RecoveryPeriodInDays: ' 7 ',
          },
        })
      ).rejects.toThrow(/RecoveryPeriodInDays must be an integer/);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('a create REPLAYING a state record keeps the warn-and-drop (no template-side remedy)', async () => {
      primeGeneric();
      await createWith('1e1', true);

      const backups = findCalls(UpdateContinuousBackupsCommand)[0];
      // The default 35 is sent explicitly because DynamoDB otherwise keeps an enabled table's old
      // window.
      expect(backups?.input.PointInTimeRecoverySpecification).toEqual({
        PointInTimeRecoveryEnabled: true,
        RecoveryPeriodInDays: 35,
      });
      expect(warnings()).toContain('RecoveryPeriodInDays');
      expect(warnings()).toContain('decimal digits');
    });

    for (const flag of ['replayingState', 'desiredFromAwsReadback'] as const) {
      it(`an update under ${flag} keeps the warn-and-drop rather than refusing`, async () => {
        primeGeneric({ billingMode: 'PAY_PER_REQUEST' });
        await provider.update(
          'L',
          TABLE_NAME,
          RESOURCE_TYPE,
          {
            TableName: TABLE_NAME,
            BillingMode: 'PAY_PER_REQUEST',
            PointInTimeRecoverySpecification: pitr('1e1'),
          },
          { TableName: TABLE_NAME, BillingMode: 'PAY_PER_REQUEST' },
          { [flag]: true }
        );

        const backups = findCalls(UpdateContinuousBackupsCommand)[0];
        expect(backups?.input.PointInTimeRecoverySpecification).toEqual({
          PointInTimeRecoveryEnabled: true,
          RecoveryPeriodInDays: 35,
        });
        expect(warnings()).toContain('RecoveryPeriodInDays');
      });
    }

    it('an UNCHANGED malformed block on the template path is not refused and sends nothing', async () => {
      primeGeneric({ billingMode: 'PAY_PER_REQUEST' });
      await provider.update(
        'L',
        TABLE_NAME,
        RESOURCE_TYPE,
        {
          TableName: TABLE_NAME,
          BillingMode: 'PAY_PER_REQUEST',
          PointInTimeRecoverySpecification: pitr(' 7 '),
        },
        {
          TableName: TABLE_NAME,
          BillingMode: 'PAY_PER_REQUEST',
          PointInTimeRecoverySpecification: pitr(' 7 '),
        }
      );

      expect(findCalls(DescribeTableCommand).length).toBeGreaterThan(0);
      expect(findCalls(UpdateContinuousBackupsCommand)).toHaveLength(0);
    });
  });

  describe('the per-index forwarder and the two MIRROR predicates', () => {
    const runFlip = async (
      tableCapacity: Record<string, unknown>,
      liveIndexes: string[],
      desiredIndexes: unknown[],
      previousIndexes: unknown[]
    ): Promise<UpdateTableCommand[]> => {
      primeGeneric({ billingMode: 'PAY_PER_REQUEST', indexes: liveIndexes.map(LIVE_GSI) });
      await provider.update(
        'L',
        TABLE_NAME,
        RESOURCE_TYPE,
        {
          TableName: TABLE_NAME,
          BillingMode: 'PROVISIONED',
          ProvisionedThroughput: tableCapacity,
          GlobalSecondaryIndexes: desiredIndexes,
        },
        {
          TableName: TABLE_NAME,
          BillingMode: 'PAY_PER_REQUEST',
          GlobalSecondaryIndexes: previousIndexes,
        }
      );
      return findCalls(UpdateTableCommand);
    };

    const USABLE = { ReadCapacityUnits: 5, WriteCapacityUnits: 5 };

    /**
     * Order matters: a removed index is deleted after the flip anyway, so only a Delete before the
     * flip counts.
     */
    const preFlipDeleted = (calls: UpdateTableCommand[], name: string): boolean => {
      const flipAt = calls.findIndex((c) => c.input.BillingMode !== undefined);
      const deleteAt = calls.findIndex((c) =>
        (c.input.GlobalSecondaryIndexUpdates ?? []).some((u) => u.Delete?.IndexName === name)
      );
      return deleteAt >= 0 && (flipAt < 0 || deleteAt < flipAt);
    };

    it('omits an index whose declared capacity CloudFormation rejects, and names it', async () => {
      const calls = await runFlip(USABLE, ['gsi1'], [cfnGsi('gsi1', ' 7 ', 3)], [cfnGsi('gsi1', 3, 3)]);
      const flip = calls.find((c) => c.input.BillingMode !== undefined);
      expect(flip?.input.GlobalSecondaryIndexUpdates).toBeUndefined();
      expect(warnings()).toContain('gsi1');
      expect(warnings()).toContain('no usable ProvisionedThroughput');
    });

    it('forwards the SIGNED and LEADING-ZERO index spellings the grammar accepts', async () => {
      const calls = await runFlip(
        USABLE,
        ['gsi1'],
        [cfnGsi('gsi1', '+8', '010')],
        [cfnGsi('gsi1', 3, 3)]
      );
      const flip = calls.find((c) => c.input.BillingMode !== undefined);
      expect(flip?.input.GlobalSecondaryIndexUpdates?.[0]?.Update?.ProvisionedThroughput).toEqual({
        ReadCapacityUnits: 8,
        WriteCapacityUnits: 10,
      });
    });

    it('still forwards an index whose capacity is a legal numeric STRING', async () => {
      const calls = await runFlip(USABLE, ['gsi1'], [cfnGsi('gsi1', '7', '3')], [cfnGsi('gsi1', 3, 3)]);
      const flip = calls.find((c) => c.input.BillingMode !== undefined);
      expect(flip?.input.GlobalSecondaryIndexUpdates).toEqual([
        {
          Update: {
            IndexName: 'gsi1',
            ProvisionedThroughput: { ReadCapacityUnits: 7, WriteCapacityUnits: 3 },
          },
        },
      ]);
    });

    it('refuses the pre-flip REMOVAL when a REMAINING index reads unusable (hasUsableDeclaredCapacity)', async () => {
      const calls = await runFlip(
        USABLE,
        ['gsi1', 'gsi2'],
        [cfnGsi('gsi2', ' 7 ', 3)],
        [cfnGsi('gsi1', 3, 3), cfnGsi('gsi2', 3, 3)]
      );
      expect(preFlipDeleted(calls, 'gsi1')).toBe(false);
      expect(warnings()).toContain('Nothing was removed');
      expect(warnings()).toContain('stay live and declare no usable');
    });

    it('RUNS the pre-flip removal when the remaining index reads usable', async () => {
      const calls = await runFlip(
        USABLE,
        ['gsi1', 'gsi2'],
        [cfnGsi('gsi2', 7, 3)],
        [cfnGsi('gsi1', 3, 3), cfnGsi('gsi2', 3, 3)]
      );
      expect(preFlipDeleted(calls, 'gsi1')).toBe(true);
    });

    it('refuses the pre-flip REMOVAL when the TABLE capacity reads unusable (hasUsableTableCapacity)', async () => {
      const calls = await runFlip(
        { ReadCapacityUnits: ' 7 ', WriteCapacityUnits: 5 },
        ['gsi1'],
        [],
        [cfnGsi('gsi1', 3, 3)]
      );
      expect(preFlipDeleted(calls, 'gsi1')).toBe(false);
      expect(warnings()).toContain('no usable table-level ProvisionedThroughput');
    });

    it('treats a DECLARED null table capacity as absent, agreeing with the forwarder', async () => {
      const calls = await runFlip(
        { ReadCapacityUnits: null, WriteCapacityUnits: 5 },
        ['gsi1'],
        [],
        [cfnGsi('gsi1', 3, 3)]
      );
      expect(preFlipDeleted(calls, 'gsi1')).toBe(true);
      expect(warnings()).not.toContain('no usable table-level ProvisionedThroughput');
      const flip = calls.find((c) => c.input.BillingMode !== undefined);
      expect(flip?.input.ProvisionedThroughput?.ReadCapacityUnits).toBe(5);
    });

    it('keeps a DECLARED sub-1 table capacity unusable, which the forwarder still sends', async () => {
      const calls = await runFlip(
        { ReadCapacityUnits: 0, WriteCapacityUnits: 5 },
        ['gsi1'],
        [],
        [cfnGsi('gsi1', 3, 3)]
      );
      expect(preFlipDeleted(calls, 'gsi1')).toBe(false);
      expect(warnings()).toContain('no usable table-level ProvisionedThroughput');
      const flip = calls.find((c) => c.input.BillingMode !== undefined);
      expect(flip?.input.ProvisionedThroughput?.ReadCapacityUnits).toBe(0);
    });
  });

  describe('the per-GSI ProvisionedThroughput on the CREATE path (#3255)', () => {
    const runCreate = async (indexes: unknown[]): Promise<CreateTableCommand | undefined> => {
      primeGeneric();
      await provider.create('L', RESOURCE_TYPE, {
        TableName: TABLE_NAME,
        KeySchema: KEY_SCHEMA,
        AttributeDefinitions: ATTRIBUTE_DEFINITIONS,
        BillingMode: 'PROVISIONED',
        ProvisionedThroughput: { ReadCapacityUnits: 5, WriteCapacityUnits: 5 },
        GlobalSecondaryIndexes: indexes,
      });
      return findCalls(CreateTableCommand)[0];
    };

    const sentCapacity = (
      create: CreateTableCommand | undefined,
      name: string
    ): Record<string, unknown> | undefined =>
      (create?.input.GlobalSecondaryIndexes ?? []).find((g) => g.IndexName === name)
        ?.ProvisionedThroughput as Record<string, unknown> | undefined;

    const INDEX_CAPACITY_MATRIX: ReadonlyArray<{
      readonly value: unknown;
      readonly sent: unknown;
      readonly warned: boolean;
      readonly before: string;
    }> = [
      { value: '6', sent: 6, warned: false, before: "the string '6'" },
      { value: '+8', sent: 8, warned: false, before: "the string '+8'" },
      { value: '010', sent: 10, warned: false, before: "the string '010'" },
      { value: 7, sent: 7, warned: false, before: '7' },
      { value: ABSENT, sent: ABSENT, warned: false, before: 'absent' },
      { value: ' 7 ', sent: ABSENT, warned: true, before: "the string ' 7 '" },
      { value: '7 ', sent: ABSENT, warned: true, before: "the string '7 '" },
      { value: '', sent: ABSENT, warned: true, before: "the string ''" },
      { value: '0x9', sent: ABSENT, warned: true, before: "the string '0x9'" },
      { value: '1e1', sent: ABSENT, warned: true, before: "the string '1e1'" },
      { value: '6.5', sent: ABSENT, warned: true, before: "the string '6.5'" },
      { value: 'abc', sent: ABSENT, warned: true, before: "the string 'abc'" },
      { value: 6.5, sent: ABSENT, warned: true, before: '6.5' },
      { value: true, sent: ABSENT, warned: true, before: 'true' },
      // Per-index null is deliberately dropped, unlike table-level null, which reads as absent and
      // sends 5.
      { value: null, sent: ABSENT, warned: true, before: 'null' },
      { value: { Ref: 'Unset' }, sent: ABSENT, warned: true, before: '{"Ref":"Unset"}' },
    ];

    it('keeps its per-outcome row counts', () => {
      const dropped = INDEX_CAPACITY_MATRIX.filter((r) => r.sent === ABSENT && r.warned);
      const forwarded = INDEX_CAPACITY_MATRIX.filter((r) => r.sent !== ABSENT);
      expect(INDEX_CAPACITY_MATRIX.length).toBe(16);
      expect(dropped.length).toBe(11);
      expect(forwarded.length).toBe(4);
      expect(forwarded.every((r) => !r.warned)).toBe(true);
      expect(INDEX_CAPACITY_MATRIX.filter((r) => r.sent === ABSENT && !r.warned).length).toBe(1);
      expect(forwarded.filter((r) => typeof r.value === 'string').length).toBe(3);
    });

    for (const row of INDEX_CAPACITY_MATRIX) {
      it(`create: gsi ReadCapacityUnits ${label(row.value)} -> ${label(row.sent)} (was: ${row.before})`, async () => {
        const create = await runCreate([
          {
            IndexName: 'gsi1',
            KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
            Projection: { ProjectionType: 'ALL' },
            ProvisionedThroughput: {
              ...(row.value === ABSENT ? {} : { ReadCapacityUnits: row.value }),
              WriteCapacityUnits: 3,
            },
          },
        ]);

        const capacity = sentCapacity(create, 'gsi1');
        if (row.sent === ABSENT) {
          expect(capacity && 'ReadCapacityUnits' in capacity).toBe(false);
        } else {
          expect(capacity?.['ReadCapacityUnits']).toBe(row.sent);
        }
        expect(capacity?.['WriteCapacityUnits']).toBe(3);
        expect(warnings().includes('ProvisionedThroughput.ReadCapacityUnits')).toBe(row.warned);
      });
    }

    it('drops the MEMBER and keeps its legal sibling, rather than the whole block', async () => {
      const create = await runCreate([
        {
          IndexName: 'gsi1',
          KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
          Projection: { ProjectionType: 'ALL' },
          ProvisionedThroughput: { ReadCapacityUnits: '0x9', WriteCapacityUnits: '11' },
        },
      ]);

      expect(sentCapacity(create, 'gsi1')).toEqual({ WriteCapacityUnits: 11 });
      expect(warnings()).toContain('ProvisionedThroughput.ReadCapacityUnits');
      expect(warnings()).not.toContain('ProvisionedThroughput.WriteCapacityUnits');
    });

    it('names the INDEX in the warning, and leaves a sibling index untouched', async () => {
      const create = await runCreate([
        {
          IndexName: 'bad-index',
          KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
          Projection: { ProjectionType: 'ALL' },
          ProvisionedThroughput: { ReadCapacityUnits: ' 7 ', WriteCapacityUnits: 3 },
        },
        {
          IndexName: 'good-index',
          KeySchema: [{ AttributeName: 'sk', KeyType: 'HASH' }],
          Projection: { ProjectionType: 'ALL' },
          ProvisionedThroughput: { ReadCapacityUnits: '9', WriteCapacityUnits: 4 },
        },
      ]);

      expect(warnings()).toContain('GSI bad-index on AWS::DynamoDB::Table L');
      expect(warnings()).not.toContain('GSI good-index');
      expect(sentCapacity(create, 'bad-index')).toEqual({ WriteCapacityUnits: 3 });
      expect(sentCapacity(create, 'good-index')).toEqual({
        ReadCapacityUnits: 9,
        WriteCapacityUnits: 4,
      });
    });

    it('says NO capacity was substituted, the same sentence the table level says', async () => {
      await runCreate([
        {
          IndexName: 'gsi1',
          KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
          Projection: { ProjectionType: 'ALL' },
          ProvisionedThroughput: { ReadCapacityUnits: ' 7 ', WriteCapacityUnits: 3 },
        },
      ]);

      expect(warnings()).toContain('NO capacity was substituted');
      expect(warnings()).toContain('decimal digits');
      expect(warnings()).toContain('GlobalSecondaryIndexes[] entry');
    });

    it('forwards a NON-OBJECT ProvisionedThroughput verbatim and says nothing', async () => {
      const create = await runCreate([
        {
          IndexName: 'gsi1',
          KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
          Projection: { ProjectionType: 'ALL' },
          ProvisionedThroughput: 'nonsense',
        },
      ]);

      expect(sentCapacity(create, 'gsi1')).toBe('nonsense');
      expect(warnings()).not.toContain('ProvisionedThroughput.');
    });

    it('leaves an index declaring NO ProvisionedThroughput exactly as it was', async () => {
      const entry = {
        IndexName: 'gsi1',
        KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
        Projection: { ProjectionType: 'ALL' },
        OnDemandThroughput: { MaxReadRequestUnits: 10 },
      };
      const create = await runCreate([entry]);

      expect(create?.input.GlobalSecondaryIndexes?.[0]).toEqual(entry);
      expect(warnings()).toBe('');
    });

    it('coerces the capacity and the WarmThroughput of the SAME entry', async () => {
      const create = await runCreate([
        {
          IndexName: 'gsi1',
          KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
          Projection: { ProjectionType: 'ALL' },
          ProvisionedThroughput: { ReadCapacityUnits: '7', WriteCapacityUnits: '3' },
          WarmThroughput: { ReadUnitsPerSecond: '12000' },
        },
      ]);

      const gsi = create?.input.GlobalSecondaryIndexes?.[0];
      expect(gsi?.ProvisionedThroughput).toEqual({ ReadCapacityUnits: 7, WriteCapacityUnits: 3 });
      expect(gsi?.WarmThroughput).toEqual({ ReadUnitsPerSecond: 12000 });
      expect(gsi?.KeySchema).toEqual([{ AttributeName: 'pk', KeyType: 'HASH' }]);
    });

    it("does not mutate the caller's entry, which the engine records into state", async () => {
      const declared = {
        IndexName: 'gsi1',
        KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
        Projection: { ProjectionType: 'ALL' },
        ProvisionedThroughput: { ReadCapacityUnits: '7', WriteCapacityUnits: ' 3 ' },
      };
      await runCreate([declared]);

      expect(declared.ProvisionedThroughput).toEqual({
        ReadCapacityUnits: '7',
        WriteCapacityUnits: ' 3 ',
      });
    });

    it('sends an EMPTY block, naming both, when NEITHER member is usable', async () => {
      const create = await runCreate([
        {
          IndexName: 'gsi1',
          KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
          Projection: { ProjectionType: 'ALL' },
          ProvisionedThroughput: { ReadCapacityUnits: 'abc', WriteCapacityUnits: ' 3 ' },
        },
      ]);

      expect(sentCapacity(create, 'gsi1')).toEqual({});
      expect(warnings()).toContain('ProvisionedThroughput.ReadCapacityUnits');
      expect(warnings()).toContain('ProvisionedThroughput.WriteCapacityUnits');
    });

    it('coerces the capacity of an entry whose WarmThroughput is DROPPED', async () => {
      const create = await runCreate([
        {
          IndexName: 'gsi1',
          KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
          Projection: { ProjectionType: 'ALL' },
          ProvisionedThroughput: { ReadCapacityUnits: '7', WriteCapacityUnits: 3 },
          WarmThroughput: {},
        },
      ]);

      const gsi = create?.input.GlobalSecondaryIndexes?.[0];
      expect(gsi?.ProvisionedThroughput).toEqual({ ReadCapacityUnits: 7, WriteCapacityUnits: 3 });
      expect(gsi && 'WarmThroughput' in gsi).toBe(false);
      expect(warnings()).toContain('carries no usable');
    });

    it.each([
      ['an array', [] as unknown],
      ['null', null as unknown],
      ['a number', 42 as unknown],
    ])('forwards a %s ProvisionedThroughput verbatim and says nothing', async (_label, block) => {
      const create = await runCreate([
        {
          IndexName: 'gsi1',
          KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
          Projection: { ProjectionType: 'ALL' },
          ProvisionedThroughput: block,
        },
      ]);

      expect(sentCapacity(create, 'gsi1')).toEqual(block);
      expect(warnings()).not.toContain('ProvisionedThroughput.');
    });

    it('leaves an UNKNOWN member name untouched, so AWS names it', async () => {
      const create = await runCreate([
        {
          IndexName: 'gsi1',
          KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
          Projection: { ProjectionType: 'ALL' },
          ProvisionedThroughput: { ReadCapacityUnit: '7' },
        },
      ]);

      expect(sentCapacity(create, 'gsi1')).toEqual({ ReadCapacityUnit: '7' });
      expect(warnings()).toBe('');
    });

    it('names an entry with no usable IndexName <unnamed>, and does not throw', async () => {
      primeGeneric();
      await provider.create(
        'L',
        RESOURCE_TYPE,
        {
          TableName: TABLE_NAME,
          KeySchema: KEY_SCHEMA,
          AttributeDefinitions: ATTRIBUTE_DEFINITIONS,
          BillingMode: 'PROVISIONED',
          ProvisionedThroughput: { ReadCapacityUnits: 5, WriteCapacityUnits: 5 },
          GlobalSecondaryIndexes: [
            {
              IndexName: 2024,
              KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
              Projection: { ProjectionType: 'ALL' },
              ProvisionedThroughput: { ReadCapacityUnits: '0x9', WriteCapacityUnits: 3 },
            },
          ],
        },
        { maskSecrets: (text: string) => text.replace(/s3cr3t/g, '<redacted>') }
      );

      expect(warnings()).toContain('GSI <unnamed> on AWS::DynamoDB::Table L');
      expect(warnings()).toContain('ProvisionedThroughput.ReadCapacityUnits');
    });

    it('MASKS a secret-bearing index name in the warning', async () => {
      primeGeneric();
      await provider.create(
        'L',
        RESOURCE_TYPE,
        {
          TableName: TABLE_NAME,
          KeySchema: KEY_SCHEMA,
          AttributeDefinitions: ATTRIBUTE_DEFINITIONS,
          BillingMode: 'PROVISIONED',
          ProvisionedThroughput: { ReadCapacityUnits: 5, WriteCapacityUnits: 5 },
          GlobalSecondaryIndexes: [
            {
              IndexName: 'idx-s3cr3t',
              KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
              Projection: { ProjectionType: 'ALL' },
              ProvisionedThroughput: { ReadCapacityUnits: 's3cr3t', WriteCapacityUnits: 3 },
            },
          ],
        },
        { maskSecrets: (text: string) => text.replace(/s3cr3t/g, '<redacted>') }
      );

      expect(warnings()).toContain('GSI idx-<redacted> on AWS::DynamoDB::Table L');
      expect(warnings()).not.toContain('s3cr3t');
      expect(warnings()).toContain('<redacted>');
    });
  });

  describe('the per-GSI ProvisionedThroughput on the UPDATE actions (#3255 review)', () => {
    const runUpdate = async (
      desiredIndexes: unknown[],
      previousIndexes: unknown[],
      live?: { indexes?: unknown[] }
    ): Promise<UpdateTableCommand[]> => {
      primeGeneric({ billingMode: 'PROVISIONED', ...(live?.indexes ? { indexes: live.indexes } : {}) });
      await provider.update(
        'L',
        TABLE_NAME,
        RESOURCE_TYPE,
        {
          TableName: TABLE_NAME,
          BillingMode: 'PROVISIONED',
          ProvisionedThroughput: { ReadCapacityUnits: 5, WriteCapacityUnits: 5 },
          GlobalSecondaryIndexes: desiredIndexes,
        },
        {
          TableName: TABLE_NAME,
          BillingMode: 'PROVISIONED',
          ProvisionedThroughput: { ReadCapacityUnits: 5, WriteCapacityUnits: 5 },
          GlobalSecondaryIndexes: previousIndexes,
        }
      );
      return findCalls(UpdateTableCommand);
    };

    const opCapacity = (
      calls: UpdateTableCommand[],
      kind: 'Create' | 'Update'
    ): Record<string, unknown> | undefined => {
      for (const call of calls) {
        for (const op of call.input.GlobalSecondaryIndexUpdates ?? []) {
          const action = kind === 'Create' ? op.Create : op.Update;
          if (action) return action.ProvisionedThroughput as Record<string, unknown> | undefined;
        }
      }
      return undefined;
    };

    it('Create action: coerces a quoted capacity, as the create path does', async () => {
      const calls = await runUpdate([cfnGsi('gsi2', '7', '3')], []);
      expect(opCapacity(calls, 'Create')).toEqual({
        ReadCapacityUnits: 7,
        WriteCapacityUnits: 3,
      });
    });

    it('Create action: drops and names a spelling CloudFormation rejects', async () => {
      const calls = await runUpdate([cfnGsi('gsi2', ' 7 ', 3)], []);
      expect(opCapacity(calls, 'Create')).toEqual({ WriteCapacityUnits: 3 });
      expect(warnings()).toContain('ProvisionedThroughput.ReadCapacityUnits');
      expect(warnings()).toContain('gsi2');
    });

    it('same-name Update action: coerces a quoted capacity', async () => {
      const calls = await runUpdate(
        [cfnGsi('gsi1', '9', '4')],
        [cfnGsi('gsi1', 3, 3)],
        { indexes: [LIVE_GSI('gsi1')] }
      );
      expect(opCapacity(calls, 'Update')).toEqual({
        ReadCapacityUnits: 9,
        WriteCapacityUnits: 4,
      });
    });

    it('adopted-index repair: coerces a quoted capacity', async () => {
      const calls = await runUpdate(
        [cfnGsi('gsi1', '9', '4')],
        [],
        {
          indexes: [
            {
              IndexName: 'gsi1',
              IndexStatus: 'ACTIVE',
              ProvisionedThroughput: { ReadCapacityUnits: 3, WriteCapacityUnits: 3 },
            },
          ],
        }
      );
      expect(warnings()).toContain('already exists in AWS');
      expect(opCapacity(calls, 'Update')).toEqual({
        ReadCapacityUnits: 9,
        WriteCapacityUnits: 4,
      });
    });

    it('survives a NUMERIC IndexName with a masker in play (PR #3268 review)', async () => {
      primeGeneric({ billingMode: 'PROVISIONED' });
      await expect(
        provider.update(
          'L',
          TABLE_NAME,
          RESOURCE_TYPE,
          {
            TableName: TABLE_NAME,
            BillingMode: 'PROVISIONED',
            ProvisionedThroughput: { ReadCapacityUnits: 5, WriteCapacityUnits: 5 },
            GlobalSecondaryIndexes: [
              {
                IndexName: 2024,
                KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
                Projection: { ProjectionType: 'ALL' },
                ProvisionedThroughput: { ReadCapacityUnits: '7', WriteCapacityUnits: '3' },
              },
            ],
          },
          {
            TableName: TABLE_NAME,
            BillingMode: 'PROVISIONED',
            ProvisionedThroughput: { ReadCapacityUnits: 5, WriteCapacityUnits: 5 },
            GlobalSecondaryIndexes: [],
          },
          // The masker must really call String.replace, which throws on a non-string; the identity
          // default would hide that failure.
          { maskSecrets: (text: string) => text.replace(/s3cr3t/g, '<redacted>') }
        )
      ).resolves.not.toThrow();

      const calls = findCalls(UpdateTableCommand);
      expect(opCapacity(calls, 'Create')).toEqual({
        ReadCapacityUnits: 7,
        WriteCapacityUnits: 3,
      });
    });

    it('the ZERO-CAPACITY refusal survives a NUMERIC IndexName too (go-to-k/cdkd#3380 security m1)', async () => {
      primeGeneric({ billingMode: 'PROVISIONED' });
      const numericGsi = (capacity: Record<string, unknown>) => ({
        IndexName: 2024,
        KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
        Projection: { ProjectionType: 'ALL' },
        ProvisionedThroughput: capacity,
      });
      await expect(
        provider.update(
          'L',
          TABLE_NAME,
          RESOURCE_TYPE,
          {
            TableName: TABLE_NAME,
            BillingMode: 'PROVISIONED',
            ProvisionedThroughput: { ReadCapacityUnits: 5, WriteCapacityUnits: 5 },
            GlobalSecondaryIndexes: [
              numericGsi({ ReadCapacityUnits: 0, WriteCapacityUnits: 0 }),
            ],
          },
          {
            TableName: TABLE_NAME,
            BillingMode: 'PROVISIONED',
            ProvisionedThroughput: { ReadCapacityUnits: 5, WriteCapacityUnits: 5 },
            GlobalSecondaryIndexes: [
              numericGsi({ ReadCapacityUnits: 3, WriteCapacityUnits: 3 }),
            ],
          },
          // replayingState is required: only state-borne bags reach this skip, as the template
          // path refuses at pre-flight.
          {
            maskSecrets: (text: string) => text.replace(/s3cr3t/g, '<redacted>'),
            replayingState: true,
          }
        )
      ).resolves.not.toThrow();

      expect(warnings()).toContain('on-demand placeholder');
      expect(warnings()).toContain('<unnamed>');
      expect(
        findCalls(UpdateTableCommand).flatMap((c) => c.input.GlobalSecondaryIndexUpdates ?? [])
      ).toEqual([]);
    });
  });

  describe('the OnDemandThroughput ceilings at all SIX send sites (#3265, #3287)', () => {
    const ON_DEMAND = 'OnDemandThroughput.MaxReadRequestUnits';

    // Rejected spellings need REPLAY: the template path refuses them before any call.
    const REPLAY = { replayingState: true } as const;

    const runOnDemandCreate = async (
      properties: Record<string, unknown>,
      context?: { replayingState?: boolean }
    ): Promise<CreateTableCommand | undefined> => {
      primeGeneric();
      await provider.create(
        'L',
        RESOURCE_TYPE,
        {
          TableName: TABLE_NAME,
          KeySchema: KEY_SCHEMA,
          AttributeDefinitions: ATTRIBUTE_DEFINITIONS,
          BillingMode: 'PAY_PER_REQUEST',
          ...properties,
        },
        context
      );
      return findCalls(CreateTableCommand)[0];
    };

    const CEILING_MATRIX: ReadonlyArray<{
      readonly value: unknown;
      readonly sent: unknown;
      readonly warned: boolean;
      readonly before: string;
    }> = [
      { value: '100', sent: 100, warned: false, before: "the string '100'" },
      { value: '+8', sent: 8, warned: false, before: "the string '+8'" },
      { value: '010', sent: 10, warned: false, before: "the string '010'" },
      // `-1` is DynamoDB's sentinel for removing an existing maximum.
      { value: '-1', sent: -1, warned: false, before: "the string '-1'" },
      { value: 100, sent: 100, warned: false, before: '100' },
      { value: ABSENT, sent: ABSENT, warned: false, before: 'absent' },
      { value: ' 100 ', sent: ABSENT, warned: true, before: "the string ' 100 '" },
      { value: '100 ', sent: ABSENT, warned: true, before: "the string '100 '" },
      { value: '', sent: ABSENT, warned: true, before: "the string ''" },
      { value: '0x64', sent: ABSENT, warned: true, before: "the string '0x64'" },
      { value: '1e2', sent: ABSENT, warned: true, before: "the string '1e2'" },
      { value: '6.5', sent: ABSENT, warned: true, before: "the string '6.5'" },
      { value: 'abc', sent: ABSENT, warned: true, before: "the string 'abc'" },
      { value: 6.5, sent: ABSENT, warned: true, before: '6.5' },
      { value: true, sent: ABSENT, warned: true, before: 'true' },
      { value: null, sent: ABSENT, warned: true, before: 'null' },
      { value: { Ref: 'Unset' }, sent: ABSENT, warned: true, before: '{"Ref":"Unset"}' },
    ];

    it('keeps its per-outcome row counts', () => {
      const dropped = CEILING_MATRIX.filter((r) => r.sent === ABSENT && r.warned);
      const forwarded = CEILING_MATRIX.filter((r) => r.sent !== ABSENT);
      expect(CEILING_MATRIX.length).toBe(17);
      expect(dropped.length).toBe(11);
      expect(forwarded.length).toBe(5);
      expect(forwarded.every((r) => !r.warned)).toBe(true);
      expect(
        CEILING_MATRIX.filter((r) => r.sent === ABSENT && r.value !== ABSENT).every((r) => r.warned)
      ).toBe(true);
      expect(CEILING_MATRIX.filter((r) => r.sent === ABSENT && !r.warned).length).toBe(1);
      expect(forwarded.filter((r) => typeof r.value === 'string').length).toBe(4);
      expect(CEILING_MATRIX.some((r) => r.value === '-1' && r.sent === -1)).toBe(true);
    });

    for (const row of CEILING_MATRIX) {
      it(`site 1 create (table): MaxReadRequestUnits ${label(row.value)} -> ${label(row.sent)} (was: ${row.before})`, async () => {
        const create = await runOnDemandCreate(
          {
            OnDemandThroughput: {
              ...(row.value === ABSENT ? {} : { MaxReadRequestUnits: row.value }),
              MaxWriteRequestUnits: 3,
            },
          },
          REPLAY
        );

        const sent = create?.input.OnDemandThroughput as Record<string, unknown> | undefined;
        if (row.sent === ABSENT) {
          expect(sent && 'MaxReadRequestUnits' in sent).toBe(false);
        } else {
          expect(sent?.['MaxReadRequestUnits']).toBe(row.sent);
        }
        expect(sent?.['MaxWriteRequestUnits']).toBe(3);
        expect(warnings().includes(ON_DEMAND)).toBe(row.warned);
      });
    }

    it('site 1 create (table): drops the MEMBER and keeps its legal sibling', async () => {
      const create = await runOnDemandCreate(
        { OnDemandThroughput: { MaxReadRequestUnits: '0x64', MaxWriteRequestUnits: '11' } },
        REPLAY
      );
      expect(create?.input.OnDemandThroughput).toEqual({ MaxWriteRequestUnits: 11 });
      expect(warnings()).toContain(ON_DEMAND);
      expect(warnings()).not.toContain('OnDemandThroughput.MaxWriteRequestUnits');
    });

    it('site 1 create (table): sends an EMPTY block, naming both, when NEITHER member is usable', async () => {
      const create = await runOnDemandCreate(
        { OnDemandThroughput: { MaxReadRequestUnits: ' 1 ', MaxWriteRequestUnits: 'abc' } },
        REPLAY
      );
      expect(create?.input.OnDemandThroughput).toEqual({});
      expect(warnings()).toContain(ON_DEMAND);
      expect(warnings()).toContain('OnDemandThroughput.MaxWriteRequestUnits');
    });

    it('site 1 create (table): preserves an UNRESOLVED INTRINSIC, which is a plain OBJECT', async () => {
      const create = await runOnDemandCreate({ OnDemandThroughput: { Ref: 'Unset' } });
      expect(create?.input.OnDemandThroughput).toEqual({ Ref: 'Unset' });
      expect(warnings()).not.toContain('OnDemandThroughput.');
    });

    for (const block of ['100', 42, [{ MaxReadRequestUnits: 1 }]] as const) {
      it(`site 1 create (table): forwards a genuinely NON-OBJECT block (${JSON.stringify(block)}) verbatim`, async () => {
        const create = await runOnDemandCreate({ OnDemandThroughput: block });
        expect(create?.input.OnDemandThroughput).toEqual(block);
        expect(warnings()).not.toContain('OnDemandThroughput.');
      });
    }

    it('site 1 create (table): MASKS a secret-bearing ceiling value BEFORE stringifying it', async () => {
      // The secret needs a JSON-escaped character, or the message-level mask hides a missing leaf
      // mask.
      const SECRET = 's3c"r3t';
      primeGeneric();
      await provider.create(
        'L',
        RESOURCE_TYPE,
        {
          TableName: TABLE_NAME,
          KeySchema: KEY_SCHEMA,
          AttributeDefinitions: ATTRIBUTE_DEFINITIONS,
          BillingMode: 'PAY_PER_REQUEST',
          OnDemandThroughput: { MaxReadRequestUnits: SECRET, MaxWriteRequestUnits: 3 },
        },
        // Literal replace, like maskSecretsInText; a regex could match the escaped form by
        // accident.
        { ...REPLAY, maskSecrets: (text: string) => text.split(SECRET).join('<redacted>') }
      );

      const text = warnings();
      expect(text).toContain(ON_DEMAND);
      expect(text).toContain('<redacted>');
      // Assert on the prefix: a leak appears JSON-escaped, which `not.toContain(SECRET)` would
      // miss.
      expect(text).not.toContain('s3c');
    });

    it('the ProvisionedThroughput twin masks its leaf the same way (sibling of the case above)', async () => {
      const SECRET = 'r3ad"cap';
      primeGeneric();
      await provider.create(
        'L',
        RESOURCE_TYPE,
        {
          TableName: TABLE_NAME,
          KeySchema: KEY_SCHEMA,
          AttributeDefinitions: ATTRIBUTE_DEFINITIONS,
          BillingMode: 'PROVISIONED',
          ProvisionedThroughput: { ReadCapacityUnits: SECRET, WriteCapacityUnits: 5 },
        },
        { maskSecrets: (text: string) => text.split(SECRET).join('<redacted>') }
      );

      const text = warnings();
      expect(text).toContain('ProvisionedThroughput.ReadCapacityUnits');
      expect(text).toContain('<redacted>');
      expect(text).not.toContain('r3ad');
    });

    it('site 1 create (table): leaves an already-numeric block untouched, by IDENTITY', async () => {
      const block = { MaxReadRequestUnits: 100, MaxWriteRequestUnits: 3 };
      const create = await runOnDemandCreate({ OnDemandThroughput: block });
      expect(create?.input.OnDemandThroughput).toBe(block);
      expect(warnings()).not.toContain('OnDemandThroughput.');
    });

    it('site 1 create (table): announces the OPTIONALITY, NOT the capacity sentence', async () => {
      await runOnDemandCreate({ OnDemandThroughput: { MaxReadRequestUnits: ' 100 ' } }, REPLAY);
      const text = warnings();
      expect(text).toContain('NO ceiling was substituted for it');
      expect(text).toContain('OPTIONAL');
      expect(text).toContain('cdkd drift');
      expect(text).not.toContain('will reject the request naming this one');
    });

    it('site 1 create (table): does NOT promise success either, and splits the outcome per PATH', async () => {
      await runOnDemandCreate({ OnDemandThroughput: { MaxReadRequestUnits: ' 100 ' } }, REPLAY);
      const text = warnings();
      expect(text).toContain('an UPDATE KEEPS whatever maximum the table already carries');
      expect(text).toContain('only an explicit -1 removes one');
      expect(text).toContain('the block is sent EMPTY, which AWS ACCEPTS');
      expect(text).toContain('the deploy SUCCEEDS with no ceiling applied');
      expect(text).not.toContain('expect that request to fail');
      expect(text).not.toContain('AWS documents as invalid');
    });

    it('site 2 create (per-index): coerces the ceiling of a GSI entry, and names the INDEX', async () => {
      const create = await runOnDemandCreate(
        {
          GlobalSecondaryIndexes: [
            {
              IndexName: 'bad-index',
              KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
              Projection: { ProjectionType: 'ALL' },
              OnDemandThroughput: { MaxReadRequestUnits: ' 100 ', MaxWriteRequestUnits: '7' },
            },
            {
              IndexName: 'good-index',
              KeySchema: [{ AttributeName: 'sk', KeyType: 'HASH' }],
              Projection: { ProjectionType: 'ALL' },
              OnDemandThroughput: { MaxReadRequestUnits: '9', MaxWriteRequestUnits: 4 },
            },
          ],
        },
        REPLAY
      );

      const sentFor = (name: string): unknown =>
        (create?.input.GlobalSecondaryIndexes ?? []).find((g) => g.IndexName === name)
          ?.OnDemandThroughput;
      expect(sentFor('bad-index')).toEqual({ MaxWriteRequestUnits: 7 });
      expect(sentFor('good-index')).toEqual({ MaxReadRequestUnits: 9, MaxWriteRequestUnits: 4 });
      expect(warnings()).toContain('bad-index');
      expect(warnings()).not.toContain('good-index');
    });

    it('site 2 create (per-index): leaves an entry declaring NO throughput block untouched', async () => {
      const entry = {
        IndexName: 'gsi1',
        KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
        Projection: { ProjectionType: 'ALL' },
      };
      const create = await runOnDemandCreate({ GlobalSecondaryIndexes: [entry] });
      expect(create?.input.GlobalSecondaryIndexes?.[0]).toBe(entry);
    });

    it("site 2 create (per-index): does not mutate the caller's entry", async () => {
      const entry = {
        IndexName: 'gsi1',
        KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
        Projection: { ProjectionType: 'ALL' },
        OnDemandThroughput: { MaxReadRequestUnits: '100', MaxWriteRequestUnits: ' 7 ' },
      };
      const create = await runOnDemandCreate({ GlobalSecondaryIndexes: [entry] }, REPLAY);
      expect(entry.OnDemandThroughput).toEqual({
        MaxReadRequestUnits: '100',
        MaxWriteRequestUnits: ' 7 ',
      });
      expect(create?.input.GlobalSecondaryIndexes?.[0]?.OnDemandThroughput).toEqual({
        MaxReadRequestUnits: 100,
      });
    });

    it('site 3 update (table): coerces a quoted ceiling on the UpdateTable', async () => {
      primeGeneric({ billingMode: 'PAY_PER_REQUEST' });
      await provider.update(
        'L',
        TABLE_NAME,
        RESOURCE_TYPE,
        {
          TableName: TABLE_NAME,
          BillingMode: 'PAY_PER_REQUEST',
          OnDemandThroughput: { MaxReadRequestUnits: '100', MaxWriteRequestUnits: ' 7 ' },
        },
        {
          TableName: TABLE_NAME,
          BillingMode: 'PAY_PER_REQUEST',
          OnDemandThroughput: { MaxReadRequestUnits: 50, MaxWriteRequestUnits: 7 },
        },
        REPLAY
      );

      const call = findCalls(UpdateTableCommand).find((c) => c.input.OnDemandThroughput);
      expect(call?.input.OnDemandThroughput).toEqual({ MaxReadRequestUnits: 100 });
      expect(warnings()).toContain('OnDemandThroughput.MaxWriteRequestUnits');
    });

    it('site 3 update (table): sends the EMPTY block when NEITHER member is usable', async () => {
      primeGeneric({ billingMode: 'PAY_PER_REQUEST' });
      await provider.update(
        'L',
        TABLE_NAME,
        RESOURCE_TYPE,
        {
          TableName: TABLE_NAME,
          BillingMode: 'PAY_PER_REQUEST',
          OnDemandThroughput: { MaxReadRequestUnits: ' 1 ', MaxWriteRequestUnits: '0x64' },
        },
        {
          TableName: TABLE_NAME,
          BillingMode: 'PAY_PER_REQUEST',
          OnDemandThroughput: { MaxReadRequestUnits: 50, MaxWriteRequestUnits: 7 },
        },
        REPLAY
      );

      const call = findCalls(UpdateTableCommand).find(
        (c) => c.input.OnDemandThroughput !== undefined
      );
      expect(call?.input.OnDemandThroughput).toEqual({});
      expect(warnings()).toContain(ON_DEMAND);
      expect(warnings()).toContain('OnDemandThroughput.MaxWriteRequestUnits');
    });

    it('site 3 update (table): the change DETECTOR reads RAW, so a re-spelled ceiling still fires', async () => {
      primeGeneric({ billingMode: 'PAY_PER_REQUEST' });
      await provider.update(
        'L',
        TABLE_NAME,
        RESOURCE_TYPE,
        {
          TableName: TABLE_NAME,
          BillingMode: 'PAY_PER_REQUEST',
          OnDemandThroughput: { MaxReadRequestUnits: '100' },
        },
        {
          TableName: TABLE_NAME,
          BillingMode: 'PAY_PER_REQUEST',
          OnDemandThroughput: { MaxReadRequestUnits: 100 },
        }
      );

      const call = findCalls(UpdateTableCommand).find(
        (c) => c.input.OnDemandThroughput !== undefined
      );
      expect(call?.input.OnDemandThroughput).toEqual({ MaxReadRequestUnits: 100 });
      expect(warnings()).not.toContain('OnDemandThroughput.');
    });

    /**
     * Index arrays must differ: update() skips the GSI branch when their JSON matches, making "no
     * op" assertions vacuous.
     */
    const gsiCeilingOps = async (
      desiredIndexes: unknown[],
      previousIndexes: unknown[],
      live?: { indexes?: unknown[] },
      context?: { replayingState?: boolean }
    ) => {
      primeGeneric({
        billingMode: 'PAY_PER_REQUEST',
        ...(live?.indexes ? { indexes: live.indexes } : {}),
      });
      await provider.update(
        'L',
        TABLE_NAME,
        RESOURCE_TYPE,
        {
          TableName: TABLE_NAME,
          BillingMode: 'PAY_PER_REQUEST',
          GlobalSecondaryIndexes: desiredIndexes,
        },
        {
          TableName: TABLE_NAME,
          BillingMode: 'PAY_PER_REQUEST',
          GlobalSecondaryIndexes: previousIndexes,
        },
        context
      );
      return findCalls(UpdateTableCommand)
        .flatMap((c) => c.input.GlobalSecondaryIndexUpdates ?? [])
        .map((op) => op.Update)
        .filter((a): a is NonNullable<typeof a> => a !== undefined);
    };

    const ppRequestGsi = (name: string, ceiling?: unknown) => ({
      IndexName: name,
      KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
      Projection: { ProjectionType: 'ALL' },
      ...(ceiling === undefined ? {} : { OnDemandThroughput: ceiling }),
    });

    it('site 5 update (SAME-NAME GSI Update action): carries the COERCED ceiling (go-to-k/cdkd#3287, arm 1)', async () => {
      const updates = await gsiCeilingOps(
        [ppRequestGsi('gsi1', { MaxReadRequestUnits: '200' })],
        [ppRequestGsi('gsi1', { MaxReadRequestUnits: 50 })]
      );
      expect(updates).toEqual([
        { IndexName: 'gsi1', OnDemandThroughput: { MaxReadRequestUnits: 200 } },
      ]);
    });

    it('site 5 update (SAME-NAME GSI Update action): an UNCHANGED ceiling adds no member', async () => {
      const updates = await gsiCeilingOps(
        [
          ppRequestGsi('gsi1', { MaxReadRequestUnits: 200 }),
          ppRequestGsi('gsi2', { MaxReadRequestUnits: 90 }),
        ],
        [
          ppRequestGsi('gsi1', { MaxReadRequestUnits: 200 }),
          ppRequestGsi('gsi2', { MaxReadRequestUnits: 50 }),
        ]
      );
      expect(updates).toEqual([
        { IndexName: 'gsi2', OnDemandThroughput: { MaxReadRequestUnits: 90 } },
      ]);
    });

    it('site 5 update (SAME-NAME GSI Update action): a LOSSLESS re-spelling adds no member', async () => {
      const updates = await gsiCeilingOps(
        [ppRequestGsi('gsi1', { MaxReadRequestUnits: '200' })],
        [ppRequestGsi('gsi1', { MaxReadRequestUnits: 200 })]
      );
      expect(updates).toEqual([]);
    });

    it('site 5 update (SAME-NAME GSI Update action): a RECORD holding the non-canonical spelling adds no member', async () => {
      const updates = await gsiCeilingOps(
        [ppRequestGsi('gsi1', { MaxReadRequestUnits: 200 })],
        [ppRequestGsi('gsi1', { MaxReadRequestUnits: '200' })]
      );
      expect(updates).toEqual([]);
    });

    it('site 5 update: two DIFFERENT rejected spellings still WARN, because a drop falls back to the RAW compare (go-to-k/cdkd#3380 Drift 2)', async () => {
      const updates = await gsiCeilingOps(
        [ppRequestGsi('gsi1', { MaxReadRequestUnits: ' 30 ', MaxWriteRequestUnits: 15 })],
        [ppRequestGsi('gsi1', { MaxReadRequestUnits: ' 25 ', MaxWriteRequestUnits: 15 })],
        undefined,
        REPLAY
      );
      expect(warnings()).toContain(ON_DEMAND);
      expect(updates).toEqual([
        { IndexName: 'gsi1', OnDemandThroughput: { MaxWriteRequestUnits: 15 } },
      ]);
    });

    it('site 5 update: an UNEDITED malformed ceiling does NOT re-warn when another index changes', async () => {
      const updates = await gsiCeilingOps(
        [
          ppRequestGsi('gsi1', { MaxReadRequestUnits: ' 25 ' }),
          ppRequestGsi('gsi2', { MaxReadRequestUnits: 90 }),
        ],
        [
          ppRequestGsi('gsi1', { MaxReadRequestUnits: ' 25 ' }),
          ppRequestGsi('gsi2', { MaxReadRequestUnits: 50 }),
        ]
      );
      expect(updates).toEqual([
        { IndexName: 'gsi2', OnDemandThroughput: { MaxReadRequestUnits: 90 } },
      ]);
      expect(warnings()).not.toContain(ON_DEMAND);
    });

    it('site 5 update (SAME-NAME GSI Update action): a REMOVED ceiling sends the -1 sentinel (go-to-k/cdkd#3373)', async () => {
      const updates = await gsiCeilingOps(
        [ppRequestGsi('gsi1')],
        [ppRequestGsi('gsi1', { MaxReadRequestUnits: 200 })],
        { indexes: [{ ...LIVE_GSI('gsi1'), OnDemandThroughput: { MaxReadRequestUnits: 200 } }] }
      );
      expect(updates).toEqual([
        { IndexName: 'gsi1', OnDemandThroughput: { MaxReadRequestUnits: -1 } },
      ]);
    });

    it('site 5 update: a SINGLE-MEMBER removal keeps the sibling the template still declares (go-to-k/cdkd#3373)', async () => {
      const updates = await gsiCeilingOps(
        [ppRequestGsi('gsi1', { MaxReadRequestUnits: 50 })],
        [ppRequestGsi('gsi1', { MaxReadRequestUnits: 50, MaxWriteRequestUnits: 60 })],
        {
          indexes: [
            {
              ...LIVE_GSI('gsi1'),
              OnDemandThroughput: { MaxReadRequestUnits: 50, MaxWriteRequestUnits: 60 },
            },
          ],
        }
      );
      expect(updates).toEqual([
        {
          IndexName: 'gsi1',
          OnDemandThroughput: { MaxReadRequestUnits: 50, MaxWriteRequestUnits: -1 },
        },
      ]);
    });

    it('site 5 update: does NOT reset on a deploy that FLIPS the table to PROVISIONED (go-to-k/cdkd#3401 M0)', async () => {
      primeGeneric({
        billingMode: 'PAY_PER_REQUEST',
        indexes: [{ ...LIVE_GSI('gsi1'), OnDemandThroughput: { MaxReadRequestUnits: 200 } }],
      });
      await provider.update(
        'L',
        TABLE_NAME,
        RESOURCE_TYPE,
        {
          TableName: TABLE_NAME,
          BillingMode: 'PROVISIONED',
          ProvisionedThroughput: { ReadCapacityUnits: 3, WriteCapacityUnits: 4 },
          GlobalSecondaryIndexes: [ppRequestGsi('gsi1')],
        },
        {
          TableName: TABLE_NAME,
          BillingMode: 'PAY_PER_REQUEST',
          GlobalSecondaryIndexes: [ppRequestGsi('gsi1', { MaxReadRequestUnits: 200 })],
        }
      );
      const ceilingOps = findCalls(UpdateTableCommand)
        .flatMap((c) => c.input.GlobalSecondaryIndexUpdates ?? [])
        .filter((op) => op.Update?.OnDemandThroughput !== undefined);
      expect(ceilingOps).toEqual([]);
      expect(
        findCalls(UpdateTableCommand).filter((c) => c.input.BillingMode === 'PROVISIONED')
      ).toHaveLength(1);
    });

    it('site 5 update: does NOT reset a member AWS is not observed to hold (go-to-k/cdkd#3373)', async () => {
      const updates = await gsiCeilingOps(
        [ppRequestGsi('gsi1')],
        [ppRequestGsi('gsi1', { MaxReadRequestUnits: 200 })],
        { indexes: [LIVE_GSI('gsi1')] }
      );
      expect(updates).toEqual([]);
    });

    it('site 5 update: does NOT reset a member ABSENT from a live block that EXISTS (go-to-k/cdkd#3373)', async () => {
      // The READ ceiling changes so an op is emitted either way; the assertion is on its shape.
      const updates = await gsiCeilingOps(
        [ppRequestGsi('gsi1', { MaxReadRequestUnits: 90 })],
        [ppRequestGsi('gsi1', { MaxReadRequestUnits: 50, MaxWriteRequestUnits: 60 })],
        { indexes: [{ ...LIVE_GSI('gsi1'), OnDemandThroughput: { MaxReadRequestUnits: 50 } }] }
      );
      expect(updates).toEqual([
        { IndexName: 'gsi1', OnDemandThroughput: { MaxReadRequestUnits: 90 } },
      ]);
    });

    it('site 5 update: does NOT reset a member the RECORD holds in a spelling cdkd REFUSED (go-to-k/cdkd#3373)', async () => {
      const updates = await gsiCeilingOps(
        [ppRequestGsi('gsi1')],
        [ppRequestGsi('gsi1', { MaxReadRequestUnits: ' 200 ' })],
        { indexes: [{ ...LIVE_GSI('gsi1'), OnDemandThroughput: { MaxReadRequestUnits: 90 } }] }
      );
      expect(updates).toEqual([]);
    });

    it('site 5 update: does NOT reset a member the DESIRED side declares but cdkd REJECTED (go-to-k/cdkd#1440)', async () => {
      const updates = await gsiCeilingOps(
        [ppRequestGsi('gsi1', { MaxReadRequestUnits: ' 200 ', MaxWriteRequestUnits: 70 })],
        [ppRequestGsi('gsi1', { MaxReadRequestUnits: 200, MaxWriteRequestUnits: 60 })],
        {
          indexes: [
            {
              ...LIVE_GSI('gsi1'),
              OnDemandThroughput: { MaxReadRequestUnits: 200, MaxWriteRequestUnits: 60 },
            },
          ],
        },
        REPLAY
      );
      expect(updates).toEqual([
        { IndexName: 'gsi1', OnDemandThroughput: { MaxWriteRequestUnits: 70 } },
      ]);
    });

    it('site 5 update: a POLLUTED Object.prototype cannot manufacture a removal (go-to-k/cdkd#3401 security nit)', async () => {
      // Desired stays absent so pollution is asymmetric; non-enumerable keeps spreads clean, and
      // `finally` must delete the key.
      Object.defineProperty(Object.prototype, 'MaxWriteRequestUnits', {
        value: 999,
        configurable: true,
        enumerable: false,
        writable: true,
      });
      try {
        const updates = await gsiCeilingOps(
          [ppRequestGsi('gsi1')],
          [ppRequestGsi('gsi1', { MaxReadRequestUnits: 50 })],
          {
            indexes: [
              {
                ...LIVE_GSI('gsi1'),
                OnDemandThroughput: { MaxReadRequestUnits: 50, MaxWriteRequestUnits: 60 },
              },
            ],
          }
        );
        expect(updates).toEqual([
          { IndexName: 'gsi1', OnDemandThroughput: { MaxReadRequestUnits: -1 } },
        ]);
      } finally {
        delete (Object.prototype as unknown as Record<string, unknown>)[
          'MaxWriteRequestUnits'
        ];
      }
      expect('MaxWriteRequestUnits' in {}).toBe(false);
    });

    it('site 5 update: does NOT write the -1 sentinel back into the declared GSI block (go-to-k/cdkd#3401 finding 1)', async () => {
      const declaredCeiling: Record<string, unknown> = { MaxReadRequestUnits: 50 };
      primeGeneric({
        billingMode: 'PAY_PER_REQUEST',
        indexes: [
          {
            ...LIVE_GSI('gsi1'),
            OnDemandThroughput: { MaxReadRequestUnits: 50, MaxWriteRequestUnits: 60 },
          },
        ],
      });
      await provider.update(
        'L',
        TABLE_NAME,
        RESOURCE_TYPE,
        {
          TableName: TABLE_NAME,
          BillingMode: 'PAY_PER_REQUEST',
          GlobalSecondaryIndexes: [ppRequestGsi('gsi1', declaredCeiling)],
        },
        {
          TableName: TABLE_NAME,
          BillingMode: 'PAY_PER_REQUEST',
          GlobalSecondaryIndexes: [
            ppRequestGsi('gsi1', { MaxReadRequestUnits: 50, MaxWriteRequestUnits: 60 }),
          ],
        }
      );

      const ops = findCalls(UpdateTableCommand)
        .flatMap((c) => c.input.GlobalSecondaryIndexUpdates ?? [])
        .map((op) => op.Update)
        .filter((a): a is NonNullable<typeof a> => a !== undefined);
      expect(ops).toEqual([
        {
          IndexName: 'gsi1',
          OnDemandThroughput: { MaxReadRequestUnits: 50, MaxWriteRequestUnits: -1 },
        },
      ]);
      expect(declaredCeiling).toEqual({ MaxReadRequestUnits: 50 });
      expect(Object.keys(declaredCeiling)).toEqual(['MaxReadRequestUnits']);
    });

    it('site 5 update: a DECLARED null resets nothing -- only an ABSENT key is a removal (go-to-k/cdkd#3401 finding 4)', async () => {
      const updates = await gsiCeilingOps(
        [ppRequestGsi('gsi1', null)],
        [ppRequestGsi('gsi1', { MaxReadRequestUnits: 200 })],
        { indexes: [{ ...LIVE_GSI('gsi1'), OnDemandThroughput: { MaxReadRequestUnits: 200 } }] }
      );
      expect(updates).toEqual([]);
    });

    it('site 5 update: an UNREADABLE desired block resets NOTHING, even though it declares no member (go-to-k/cdkd#3373)', async () => {
      const updates = await gsiCeilingOps(
        [ppRequestGsi('gsi1', { Ref: 'Unset' })],
        [ppRequestGsi('gsi1', { MaxReadRequestUnits: 200 })],
        { indexes: [{ ...LIVE_GSI('gsi1'), OnDemandThroughput: { MaxReadRequestUnits: 200 } }] }
      );
      expect(updates).toEqual([]);
      expect(warnings()).toContain('no member DynamoDB accepts');
    });

    it('site 5 update: the ADOPTED-index arm has no previous side, so it removes nothing (go-to-k/cdkd#3373)', async () => {
      const updates = await gsiCeilingOps(
        [ppRequestGsi('gsi1'), ppRequestGsi('gsi2', { MaxReadRequestUnits: 90 })],
        [ppRequestGsi('gsi2', { MaxReadRequestUnits: 50 })],
        {
          indexes: [
            { ...LIVE_GSI('gsi1'), OnDemandThroughput: { MaxReadRequestUnits: 200 } },
            { ...LIVE_GSI('gsi2'), OnDemandThroughput: { MaxReadRequestUnits: 50 } },
          ],
        }
      );
      expect(updates).toEqual([
        { IndexName: 'gsi2', OnDemandThroughput: { MaxReadRequestUnits: 90 } },
      ]);
    });

    it('site 5 update: survives a NUMERIC IndexName with a masker in play', async () => {
      primeGeneric({ billingMode: 'PAY_PER_REQUEST', indexes: [LIVE_GSI('2024')] });
      const desired = {
        IndexName: 2024,
        KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
        Projection: { ProjectionType: 'ALL' },
      };
      await expect(
        provider.update(
          'L',
          TABLE_NAME,
          RESOURCE_TYPE,
          {
            TableName: TABLE_NAME,
            BillingMode: 'PAY_PER_REQUEST',
            GlobalSecondaryIndexes: [
              { ...desired, OnDemandThroughput: { MaxReadRequestUnits: ' 200 ' } },
            ],
          },
          {
            TableName: TABLE_NAME,
            BillingMode: 'PAY_PER_REQUEST',
            GlobalSecondaryIndexes: [
              { ...desired, OnDemandThroughput: { MaxReadRequestUnits: 50 } },
            ],
          },
          // The masker must really call String.replace, which throws on a non-string; the identity
          // default would hide that failure.
          { ...REPLAY, maskSecrets: (text: string) => text.replace(/s3cr3t/g, '<redacted>') }
        )
      ).resolves.not.toThrow();
      expect(warnings()).toContain('<unnamed>');
      expect(warnings()).toContain(ON_DEMAND);
    });

    it('site 5 update (SAME-NAME GSI Update action): an ALL-REJECTED ceiling emits no op at all', async () => {
      const updates = await gsiCeilingOps(
        [ppRequestGsi('gsi1', { MaxReadRequestUnits: ' 200 ', MaxWriteRequestUnits: 'abc' })],
        [ppRequestGsi('gsi1')],
        undefined,
        REPLAY
      );
      expect(updates).toEqual([]);
      expect(warnings()).toContain(ON_DEMAND);
      expect(warnings()).toContain('OnDemandThroughput.MaxWriteRequestUnits');
      expect(warnings()).not.toContain('Check the member names');
    });

    it('site 5 update: an OnDemandThroughput whose known member is present-but-undefined is DROPPED and named (go-to-k/cdkd#3380 C5)', async () => {
      const updates = await gsiCeilingOps(
        [
          ppRequestGsi('gsi1', {
            MaxReadRequestUnits: undefined,
            MaxWriteRequestUnits: 15,
          }),
        ],
        [ppRequestGsi('gsi1', { MaxReadRequestUnits: 50, MaxWriteRequestUnits: 15 })]
      );
      expect(updates).toEqual([
        { IndexName: 'gsi1', OnDemandThroughput: { MaxWriteRequestUnits: 15 } },
      ]);
      expect(warnings()).toContain(ON_DEMAND);
    });

    it('site 5 update: a CEILING-ONLY edit under PAY_PER_REQUEST now fires its own op (go-to-k/cdkd#3287, the headline shape)', async () => {
      primeGeneric({ billingMode: 'PAY_PER_REQUEST', indexes: [LIVE_GSI('gsi1')] });
      const desired = {
        IndexName: 'gsi1',
        KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
        Projection: { ProjectionType: 'ALL' },
      };
      await provider.update(
        'L',
        TABLE_NAME,
        RESOURCE_TYPE,
        {
          TableName: TABLE_NAME,
          BillingMode: 'PAY_PER_REQUEST',
          GlobalSecondaryIndexes: [
            { ...desired, OnDemandThroughput: { MaxReadRequestUnits: '200' } },
          ],
        },
        {
          TableName: TABLE_NAME,
          BillingMode: 'PAY_PER_REQUEST',
          GlobalSecondaryIndexes: [
            { ...desired, OnDemandThroughput: { MaxReadRequestUnits: 50 } },
          ],
        }
      );
      const ops = findCalls(UpdateTableCommand).flatMap(
        (c) => c.input.GlobalSecondaryIndexUpdates ?? []
      );
      expect(ops).toEqual([
        { Update: { IndexName: 'gsi1', OnDemandThroughput: { MaxReadRequestUnits: 200 } } },
      ]);
    });

    it('site 5 update: the live ceiling is consulted, so an op AWS already applied is not re-emitted (#1630 class)', async () => {
      primeGeneric({
        billingMode: 'PAY_PER_REQUEST',
        indexes: [{ ...LIVE_GSI('gsi1'), OnDemandThroughput: { MaxReadRequestUnits: 200 } }],
      });
      const desired = {
        IndexName: 'gsi1',
        KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
        Projection: { ProjectionType: 'ALL' },
      };
      await provider.update(
        'L',
        TABLE_NAME,
        RESOURCE_TYPE,
        {
          TableName: TABLE_NAME,
          BillingMode: 'PAY_PER_REQUEST',
          GlobalSecondaryIndexes: [{ ...desired, OnDemandThroughput: { MaxReadRequestUnits: 200 } }],
        },
        {
          TableName: TABLE_NAME,
          BillingMode: 'PAY_PER_REQUEST',
          GlobalSecondaryIndexes: [{ ...desired, OnDemandThroughput: { MaxReadRequestUnits: 50 } }],
        }
      );
      expect(
        findCalls(UpdateTableCommand).flatMap((c) => c.input.GlobalSecondaryIndexUpdates ?? [])
      ).toEqual([]);
    });

    it('site 5 update: a live ceiling that DIFFERS fails the guard open and the op is emitted', async () => {
      primeGeneric({
        billingMode: 'PAY_PER_REQUEST',
        indexes: [{ ...LIVE_GSI('gsi1'), OnDemandThroughput: { MaxReadRequestUnits: 50 } }],
      });
      const desired = {
        IndexName: 'gsi1',
        KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
        Projection: { ProjectionType: 'ALL' },
      };
      await provider.update(
        'L',
        TABLE_NAME,
        RESOURCE_TYPE,
        {
          TableName: TABLE_NAME,
          BillingMode: 'PAY_PER_REQUEST',
          GlobalSecondaryIndexes: [{ ...desired, OnDemandThroughput: { MaxReadRequestUnits: 200 } }],
        },
        {
          TableName: TABLE_NAME,
          BillingMode: 'PAY_PER_REQUEST',
          GlobalSecondaryIndexes: [{ ...desired, OnDemandThroughput: { MaxReadRequestUnits: 50 } }],
        }
      );
      expect(
        findCalls(UpdateTableCommand).flatMap((c) => c.input.GlobalSecondaryIndexUpdates ?? [])
      ).toEqual([
        { Update: { IndexName: 'gsi1', OnDemandThroughput: { MaxReadRequestUnits: 200 } } },
      ]);
    });

    it('site 5 update: a PLAIN-OBJECT block of UNKNOWN members is WITHHELD, because AWS would never see the name (go-to-k/cdkd#3380 m2)', async () => {
      primeGeneric({
        billingMode: 'PAY_PER_REQUEST',
        indexes: [{ ...LIVE_GSI('gsi1'), OnDemandThroughput: { MaxReadRequestUnits: 200 } }],
      });
      const desired = {
        IndexName: 'gsi1',
        KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
        Projection: { ProjectionType: 'ALL' },
      };
      await provider.update(
        'L',
        TABLE_NAME,
        RESOURCE_TYPE,
        {
          TableName: TABLE_NAME,
          BillingMode: 'PAY_PER_REQUEST',
          GlobalSecondaryIndexes: [{ ...desired, OnDemandThroughput: { Ref: 'Unset' } }],
        },
        {
          TableName: TABLE_NAME,
          BillingMode: 'PAY_PER_REQUEST',
          GlobalSecondaryIndexes: [{ ...desired, OnDemandThroughput: { MaxReadRequestUnits: 50 } }],
        }
      );
      expect(
        findCalls(UpdateTableCommand).flatMap((c) => c.input.GlobalSecondaryIndexUpdates ?? [])
      ).toEqual([]);
      expect(warnings()).toContain('no member DynamoDB accepts');
    });

    it('site 5 update: a NON-OBJECT ceiling is forwarded VERBATIM, so AWS rejects it by shape', async () => {
      const updates = await gsiCeilingOps(
        [ppRequestGsi('gsi1', '100')],
        [ppRequestGsi('gsi1', { MaxReadRequestUnits: 50 })]
      );
      expect(updates).toEqual([{ IndexName: 'gsi1', OnDemandThroughput: '100' }]);
    });

    it('site 5 update: a live ceiling covering only the OTHER member does not suppress the op', async () => {
      primeGeneric({
        billingMode: 'PAY_PER_REQUEST',
        indexes: [{ ...LIVE_GSI('gsi1'), OnDemandThroughput: { MaxWriteRequestUnits: 200 } }],
      });
      const desired = {
        IndexName: 'gsi1',
        KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
        Projection: { ProjectionType: 'ALL' },
      };
      await provider.update(
        'L',
        TABLE_NAME,
        RESOURCE_TYPE,
        {
          TableName: TABLE_NAME,
          BillingMode: 'PAY_PER_REQUEST',
          GlobalSecondaryIndexes: [{ ...desired, OnDemandThroughput: { MaxReadRequestUnits: 200 } }],
        },
        {
          TableName: TABLE_NAME,
          BillingMode: 'PAY_PER_REQUEST',
          GlobalSecondaryIndexes: [{ ...desired, OnDemandThroughput: { MaxReadRequestUnits: 50 } }],
        }
      );
      expect(
        findCalls(UpdateTableCommand).flatMap((c) => c.input.GlobalSecondaryIndexUpdates ?? [])
      ).toEqual([
        { Update: { IndexName: 'gsi1', OnDemandThroughput: { MaxReadRequestUnits: 200 } } },
      ]);
    });

    it('site 6 update (ADOPTED-REPAIR action): carries the COERCED ceiling (go-to-k/cdkd#3287, arm 2)', async () => {
      const adopted = await gsiCeilingOps(
        [ppRequestGsi('gsi1', { MaxReadRequestUnits: '200' })],
        [],
        { indexes: [{ IndexName: 'gsi1', IndexStatus: 'ACTIVE' }] }
      );
      expect(warnings()).toContain('already exists in AWS');
      expect(adopted).toEqual([
        { IndexName: 'gsi1', OnDemandThroughput: { MaxReadRequestUnits: 200 } },
      ]);
    });

    it('site 6 update (ADOPTED-REPAIR action): withholds a ceiling the LIVE index already carries', async () => {
      const adopted = await gsiCeilingOps(
        [ppRequestGsi('gsi1', { MaxReadRequestUnits: '200' })],
        [],
        {
          indexes: [
            {
              IndexName: 'gsi1',
              IndexStatus: 'ACTIVE',
              OnDemandThroughput: { MaxReadRequestUnits: 200 },
            },
          ],
        }
      );
      expect(adopted).toEqual([]);
    });

    it('site 4 update (GSI Create action): coerces the ceiling of a newly added index', async () => {
      primeGeneric({ billingMode: 'PAY_PER_REQUEST' });
      await provider.update(
        'L',
        TABLE_NAME,
        RESOURCE_TYPE,
        {
          TableName: TABLE_NAME,
          BillingMode: 'PAY_PER_REQUEST',
          GlobalSecondaryIndexes: [
            {
              IndexName: 'gsi2',
              KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
              Projection: { ProjectionType: 'ALL' },
              OnDemandThroughput: { MaxReadRequestUnits: '100', MaxWriteRequestUnits: '0x7' },
            },
          ],
        },
        { TableName: TABLE_NAME, BillingMode: 'PAY_PER_REQUEST', GlobalSecondaryIndexes: [] },
        REPLAY
      );

      const actions = findCalls(UpdateTableCommand).flatMap(
        (c) => c.input.GlobalSecondaryIndexUpdates ?? []
      );
      const created = actions.find((op) => op.Create)?.Create;
      expect(created?.OnDemandThroughput).toEqual({ MaxReadRequestUnits: 100 });
      expect(warnings()).toContain('OnDemandThroughput.MaxWriteRequestUnits');
      expect(warnings()).toContain('gsi2');
    });

    it('site 4 update (GSI Create action): survives a NUMERIC IndexName with a masker in play', async () => {
      primeGeneric({ billingMode: 'PAY_PER_REQUEST' });
      await expect(
        provider.update(
          'L',
          TABLE_NAME,
          RESOURCE_TYPE,
          {
            TableName: TABLE_NAME,
            BillingMode: 'PAY_PER_REQUEST',
            GlobalSecondaryIndexes: [
              {
                IndexName: 2024,
                KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
                Projection: { ProjectionType: 'ALL' },
                OnDemandThroughput: { MaxReadRequestUnits: ' 100 ' },
              },
            ],
          },
          { TableName: TABLE_NAME, BillingMode: 'PAY_PER_REQUEST', GlobalSecondaryIndexes: [] },
          { ...REPLAY, maskSecrets: (text: string) => text.replace(/s3cr3t/g, '<redacted>') }
        )
      ).resolves.not.toThrow();
      expect(warnings()).toContain('<unnamed>');
      expect(warnings()).toContain(ON_DEMAND);
    });
  });

  describe('a ceiling member CloudFormation rejects is REFUSED on the template path (#3286)', () => {
    const REFUSAL = 'must be an Integer CloudFormation accepts';

    const createWith = (properties: Record<string, unknown>, context?: Record<string, unknown>) => {
      primeGeneric();
      return provider.create(
        'L',
        RESOURCE_TYPE,
        {
          TableName: TABLE_NAME,
          KeySchema: KEY_SCHEMA,
          AttributeDefinitions: ATTRIBUTE_DEFINITIONS,
          BillingMode: 'PAY_PER_REQUEST',
          ...properties,
        },
        context
      );
    };

    const updateWith = (
      desired: Record<string, unknown>,
      previous: Record<string, unknown>,
      context?: Record<string, unknown>
    ) => {
      primeGeneric({ billingMode: 'PAY_PER_REQUEST' });
      return provider.update(
        'L',
        TABLE_NAME,
        RESOURCE_TYPE,
        { TableName: TABLE_NAME, BillingMode: 'PAY_PER_REQUEST', ...desired },
        { TableName: TABLE_NAME, BillingMode: 'PAY_PER_REQUEST', ...previous },
        context
      );
    };

    const gsi = (name: string, ceiling?: unknown) => ({
      IndexName: name,
      KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
      Projection: { ProjectionType: 'ALL' },
      ...(ceiling === undefined ? {} : { OnDemandThroughput: ceiling }),
    });

    const SPELLINGS: ReadonlyArray<{ readonly value: unknown; readonly shape?: string }> = [
      { value: ' 100 ', shape: 'a string' },
      { value: '100 ', shape: 'a string' },
      { value: '0x64', shape: 'a string' },
      { value: '1e2', shape: 'a string' },
      { value: '6.5', shape: 'a string' },
      { value: 'abc', shape: 'a string' },
      { value: 6.5, shape: 'a number that is not an integer' },
      { value: true, shape: 'a boolean' },
      { value: null, shape: 'null' },
      { value: [100], shape: 'an array' },
      { value: { Ref: 'Unset' }, shape: 'an object' },
      { value: 100 },
      { value: '100' },
      { value: '+8' },
      { value: '010' },
      { value: -1 },
      { value: '-1' },
      // CloudFormation MAY accept these, so they are not refused; they are left to warn-and-drop.
      { value: '' },
      { value: '   ' },
      { value: '99999999999999999999' },
      { value: 2 ** 60 },
      { value: undefined },
    ];

    it('keeps its per-outcome row counts', () => {
      expect(SPELLINGS.length).toBe(22);
      expect(SPELLINGS.filter((r) => r.shape !== undefined).length).toBe(11);
      expect(SPELLINGS.filter((r) => r.value === -1 || r.value === '-1').every((r) => !r.shape)).toBe(
        true
      );
    });

    for (const row of SPELLINGS) {
      const verdict = row.shape === undefined ? 'creates' : `refuses (${row.shape})`;
      it(`create (table): MaxReadRequestUnits ${label(row.value)} ${verdict}`, async () => {
        const run = createWith({
          OnDemandThroughput: { MaxReadRequestUnits: row.value, MaxWriteRequestUnits: 3 },
        });
        if (row.shape === undefined) {
          await expect(run).resolves.toBeDefined();
          expect(findCalls(CreateTableCommand)).toHaveLength(1);
          return;
        }
        await expect(run).rejects.toThrow(
          `L: OnDemandThroughput.MaxReadRequestUnits ${REFUSAL}`
        );
        await expect(run).rejects.toThrow(`(got ${row.shape})`);
        expect(mockSend).not.toHaveBeenCalled();
      });
    }

    it('create (per-index): names the index by POSITION and the member, and sends nothing', async () => {
      const run = createWith({
        GlobalSecondaryIndexes: [
          gsi('good-index', { MaxReadRequestUnits: 9 }),
          gsi('s3cr3t-index', { MaxReadRequestUnits: 9, MaxWriteRequestUnits: ' 7 ' }),
        ],
      });
      await expect(run).rejects.toThrow(
        `GlobalSecondaryIndexes[1].OnDemandThroughput.MaxWriteRequestUnits ${REFUSAL}`
      );
      await expect(run).rejects.not.toThrow('s3cr3t');
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('never puts the VALUE in the message', async () => {
      const run = createWith({ OnDemandThroughput: { MaxReadRequestUnits: 's3cr3t-value' } });
      await expect(run).rejects.toThrow(REFUSAL);
      await expect(run).rejects.not.toThrow('s3cr3t');
    });

    it('a NON-OBJECT block is not refused here (forwarded verbatim, as before)', async () => {
      await expect(createWith({ OnDemandThroughput: 'abc' })).resolves.toBeDefined();
      expect(findCalls(CreateTableCommand)[0]?.input.OnDemandThroughput).toBe('abc');
    });

    it('a REPLAYED create keeps the warn-and-drop', async () => {
      await expect(
        createWith({ OnDemandThroughput: { MaxReadRequestUnits: ' 100 ' } }, { replayingState: true })
      ).resolves.toBeDefined();
      expect(findCalls(CreateTableCommand)[0]?.input.OnDemandThroughput).toEqual({});
      expect(warnings()).toContain('OnDemandThroughput.MaxReadRequestUnits');
    });

    it('update (table): a CHANGED rejected spelling is refused before any call', async () => {
      const run = updateWith(
        { OnDemandThroughput: { MaxReadRequestUnits: 30, MaxWriteRequestUnits: ' 25 ' } },
        { OnDemandThroughput: { MaxReadRequestUnits: 30 } }
      );
      await expect(run).rejects.toThrow(
        `L: OnDemandThroughput.MaxWriteRequestUnits ${REFUSAL}`
      );
      await expect(run).rejects.toThrow('Nothing was applied to the table');
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('update (table): an UNCHANGED rejected spelling sends nothing, so it is not refused', async () => {
      const block = { MaxReadRequestUnits: 30, MaxWriteRequestUnits: ' 25 ' };
      await expect(
        updateWith(
          { OnDemandThroughput: block, Tags: [{ Key: 'k', Value: 'v' }] },
          { OnDemandThroughput: { ...block } }
        )
      ).resolves.toBeDefined();
      expect(findCalls(UpdateTableCommand).some((c) => c.input.OnDemandThroughput)).toBe(false);
    });

    it('update (table): the -1 removal sentinel and a quoted integer still go out', async () => {
      await expect(
        updateWith(
          { OnDemandThroughput: { MaxReadRequestUnits: '-1', MaxWriteRequestUnits: '40' } },
          { OnDemandThroughput: { MaxReadRequestUnits: 30, MaxWriteRequestUnits: 20 } }
        )
      ).resolves.toBeDefined();
      const call = findCalls(UpdateTableCommand).find((c) => c.input.OnDemandThroughput);
      expect(call?.input.OnDemandThroughput).toEqual({
        MaxReadRequestUnits: -1,
        MaxWriteRequestUnits: 40,
      });
    });

    it('update (per-index): a CHANGED ceiling on a live index is refused before any call', async () => {
      const run = updateWith(
        { GlobalSecondaryIndexes: [gsi('gsi1', { MaxReadRequestUnits: '6.5' })] },
        { GlobalSecondaryIndexes: [gsi('gsi1', { MaxReadRequestUnits: 6 })] }
      );
      await expect(run).rejects.toThrow(
        `GlobalSecondaryIndexes[0].OnDemandThroughput.MaxReadRequestUnits ${REFUSAL}`
      );
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('update (per-index): a NEW index carrying a rejected ceiling is refused', async () => {
      const run = updateWith(
        {
          GlobalSecondaryIndexes: [
            gsi('gsi1', { MaxReadRequestUnits: 6 }),
            gsi('gsi2', { MaxWriteRequestUnits: null }),
          ],
        },
        { GlobalSecondaryIndexes: [gsi('gsi1', { MaxReadRequestUnits: 6 })] }
      );
      await expect(run).rejects.toThrow(
        `GlobalSecondaryIndexes[1].OnDemandThroughput.MaxWriteRequestUnits ${REFUSAL}`
      );
      await expect(run).rejects.toThrow('(got null)');
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('update (per-index): an UNCHANGED rejected ceiling is not refused when ANOTHER index changes', async () => {
      await expect(
        updateWith(
          {
            GlobalSecondaryIndexes: [
              gsi('gsi1', { MaxReadRequestUnits: ' 25 ' }),
              gsi('gsi2', { MaxReadRequestUnits: 90 }),
            ],
          },
          {
            GlobalSecondaryIndexes: [
              gsi('gsi1', { MaxReadRequestUnits: ' 25 ' }),
              gsi('gsi2', { MaxReadRequestUnits: 80 }),
            ],
          }
        )
      ).resolves.toBeDefined();
      expect(
        findCalls(UpdateTableCommand).some((c) => (c.input.GlobalSecondaryIndexUpdates ?? []).length)
      ).toBe(true);
    });

    for (const context of [{ replayingState: true }, { desiredFromAwsReadback: true }]) {
      it(`update: a state-borne bag (${Object.keys(context)[0]}) is not refused`, async () => {
        await expect(
          updateWith(
            { OnDemandThroughput: { MaxReadRequestUnits: 30, MaxWriteRequestUnits: ' 25 ' } },
            { OnDemandThroughput: { MaxReadRequestUnits: 30 } },
            context
          )
        ).resolves.toBeDefined();
      });
    }
  });
});
