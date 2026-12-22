import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { UpdateTableCommand } from '@aws-sdk/client-dynamodb';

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

function findCalls<T>(ctor: new (...args: never[]) => T): T[] {
  return mockSend.mock.calls.filter((c) => c[0] instanceof ctor).map((c) => c[0] as T);
}

function gsiUpdates(): unknown[] {
  return findCalls(UpdateTableCommand).flatMap((c) => c.input.GlobalSecondaryIndexUpdates ?? []);
}

const cfnGsi = (name: string, read: number, write: number) => ({
  IndexName: name,
  KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
  Projection: { ProjectionType: 'ALL' },
  ProvisionedThroughput: { ReadCapacityUnits: read, WriteCapacityUnits: write },
});

const liveGsi = (name: string, read: number, write: number) => ({
  IndexName: name,
  IndexStatus: 'ACTIVE',
  ProvisionedThroughput: {
    ReadCapacityUnits: read,
    WriteCapacityUnits: write,
    // Extra members mimic a real readback, so a structural compare with the desired object never
    // matches.
    NumberOfDecreasesToday: 0,
    LastIncreaseDateTime: new Date(0),
  },
});

let provider: DynamoDBTableProvider;

beforeEach(() => {
  // mockReset, because clearAllMocks leaves the `mockResolvedValueOnce` queue for later tests.
  mockSend.mockReset();
  vi.clearAllMocks();
  provider = new DynamoDBTableProvider();
});

function primeDescribeTable(liveMode: string, indexes: unknown[]): void {
  mockSend.mockResolvedValueOnce({
    Table: {
      TableName: TABLE_NAME,
      TableArn: TABLE_ARN,
      TableStatus: 'ACTIVE',
      BillingModeSummary: { BillingMode: liveMode },
      ...(indexes.length > 0 && { GlobalSecondaryIndexes: indexes }),
    },
  });
}

describe('GSI Create arm is idempotent (#1630)', () => {
  it('skips the Create for an index AWS already has but state does not record', async () => {
    primeDescribeTable('PROVISIONED', [liveGsi('gsi1', 5, 5), liveGsi('gsi2', 3, 3)]);

    await provider.update(
      'L',
      TABLE_NAME,
      RESOURCE_TYPE,
      {
        BillingMode: 'PROVISIONED',
        GlobalSecondaryIndexes: [cfnGsi('gsi1', 5, 5), cfnGsi('gsi2', 3, 3)],
      },
      { BillingMode: 'PROVISIONED', GlobalSecondaryIndexes: [cfnGsi('gsi1', 5, 5)] }
    );

    expect(gsiUpdates()).toEqual([]);
  });

  it('WARNS when it skips, because state and AWS disagreeing is worth surfacing', async () => {
    primeDescribeTable('PROVISIONED', [liveGsi('gsi1', 5, 5), liveGsi('gsi2', 3, 3)]);

    await provider.update(
      'L',
      TABLE_NAME,
      RESOURCE_TYPE,
      {
        BillingMode: 'PROVISIONED',
        GlobalSecondaryIndexes: [cfnGsi('gsi1', 5, 5), cfnGsi('gsi2', 3, 3)],
      },
      { BillingMode: 'PROVISIONED', GlobalSecondaryIndexes: [cfnGsi('gsi1', 5, 5)] }
    );

    expect(childLogger.warn).toHaveBeenCalledWith(expect.stringContaining('gsi2'));
  });

  it('STILL creates an index AWS genuinely does not have', async () => {
    primeDescribeTable('PROVISIONED', [liveGsi('gsi1', 5, 5)]);
    mockSend.mockResolvedValueOnce({});
    mockSend.mockResolvedValueOnce({
      Table: { TableName: TABLE_NAME, TableStatus: 'ACTIVE' },
    });

    await provider.update(
      'L',
      TABLE_NAME,
      RESOURCE_TYPE,
      {
        BillingMode: 'PROVISIONED',
        GlobalSecondaryIndexes: [cfnGsi('gsi1', 5, 5), cfnGsi('gsi2', 3, 3)],
      },
      { BillingMode: 'PROVISIONED', GlobalSecondaryIndexes: [cfnGsi('gsi1', 5, 5)] }
    );

    expect(gsiUpdates()).toEqual([
      {
        Create: {
          IndexName: 'gsi2',
          KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
          Projection: { ProjectionType: 'ALL' },
          ProvisionedThroughput: { ReadCapacityUnits: 3, WriteCapacityUnits: 3 },
        },
      },
    ]);
  });
});

describe('GSI throughput Update arm is idempotent (#1630)', () => {
  it('skips the Update when AWS already carries the requested capacity', async () => {
    primeDescribeTable('PROVISIONED', [liveGsi('gsi1', 9, 9)]);

    await provider.update(
      'L',
      TABLE_NAME,
      RESOURCE_TYPE,
      { BillingMode: 'PROVISIONED', GlobalSecondaryIndexes: [cfnGsi('gsi1', 9, 9)] },
      { BillingMode: 'PROVISIONED', GlobalSecondaryIndexes: [cfnGsi('gsi1', 3, 3)] }
    );

    expect(gsiUpdates()).toEqual([]);
  });

  it('STILL issues the Update when the live capacity differs', async () => {
    primeDescribeTable('PROVISIONED', [liveGsi('gsi1', 3, 3)]);
    mockSend.mockResolvedValueOnce({});
    mockSend.mockResolvedValueOnce({
      Table: { TableName: TABLE_NAME, TableStatus: 'ACTIVE' },
    });

    await provider.update(
      'L',
      TABLE_NAME,
      RESOURCE_TYPE,
      { BillingMode: 'PROVISIONED', GlobalSecondaryIndexes: [cfnGsi('gsi1', 9, 9)] },
      { BillingMode: 'PROVISIONED', GlobalSecondaryIndexes: [cfnGsi('gsi1', 3, 3)] }
    );

    expect(gsiUpdates()).toEqual([
      { Update: { IndexName: 'gsi1', ProvisionedThroughput: { ReadCapacityUnits: 9, WriteCapacityUnits: 9 } } },
    ]);
  });

  it('issues the Update when only ONE of the two capacities already matches', async () => {
    primeDescribeTable('PROVISIONED', [liveGsi('gsi1', 9, 3)]);
    mockSend.mockResolvedValueOnce({});
    mockSend.mockResolvedValueOnce({
      Table: { TableName: TABLE_NAME, TableStatus: 'ACTIVE' },
    });

    await provider.update(
      'L',
      TABLE_NAME,
      RESOURCE_TYPE,
      { BillingMode: 'PROVISIONED', GlobalSecondaryIndexes: [cfnGsi('gsi1', 9, 9)] },
      { BillingMode: 'PROVISIONED', GlobalSecondaryIndexes: [cfnGsi('gsi1', 3, 3)] }
    );

    expect(gsiUpdates()).toHaveLength(1);
  });

  it('issues the Update for an index the live snapshot has no entry for', async () => {
    primeDescribeTable('PROVISIONED', [liveGsi('other', 9, 9)]);
    mockSend.mockResolvedValueOnce({});
    mockSend.mockResolvedValueOnce({
      Table: { TableName: TABLE_NAME, TableStatus: 'ACTIVE' },
    });

    await provider.update(
      'L',
      TABLE_NAME,
      RESOURCE_TYPE,
      { BillingMode: 'PROVISIONED', GlobalSecondaryIndexes: [cfnGsi('gsi1', 9, 9)] },
      { BillingMode: 'PROVISIONED', GlobalSecondaryIndexes: [cfnGsi('gsi1', 3, 3)] }
    );

    expect(gsiUpdates()).toHaveLength(1);
  });
});

describe('the PAY_PER_REQUEST gate — the whole risk of the change (#1571 trap)', () => {
  it('does NOT consult live capacity on an on-demand table', async () => {
    // Live capacity equals the request so only the billing-mode gate can keep the Update; a {0,0}
    // request is refused.
    primeDescribeTable('PAY_PER_REQUEST', [liveGsi('gsi1', 5, 5)]);
    mockSend.mockResolvedValueOnce({});
    mockSend.mockResolvedValueOnce({
      Table: { TableName: TABLE_NAME, TableStatus: 'ACTIVE' },
    });

    await provider.update(
      'L',
      TABLE_NAME,
      RESOURCE_TYPE,
      { GlobalSecondaryIndexes: [cfnGsi('gsi1', 5, 5)] },
      { GlobalSecondaryIndexes: [cfnGsi('gsi1', 3, 3)] }
    );

    expect(gsiUpdates()).toEqual([
      { Update: { IndexName: 'gsi1', ProvisionedThroughput: { ReadCapacityUnits: 5, WriteCapacityUnits: 5 } } },
    ]);
  });

  it('the Create skip stays active on an on-demand table', async () => {
    primeDescribeTable('PAY_PER_REQUEST', [liveGsi('gsi1', 0, 0), liveGsi('gsi2', 0, 0)]);

    await provider.update(
      'L',
      TABLE_NAME,
      RESOURCE_TYPE,
      {
        GlobalSecondaryIndexes: [
          { IndexName: 'gsi1', KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }], Projection: { ProjectionType: 'ALL' } },
          { IndexName: 'gsi2', KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }], Projection: { ProjectionType: 'ALL' } },
        ],
      },
      {
        GlobalSecondaryIndexes: [
          { IndexName: 'gsi1', KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }], Projection: { ProjectionType: 'ALL' } },
        ],
      }
    );

    expect(gsiUpdates()).toEqual([]);
  });
});

describe('a RECOVERED index that also CHANGED is repaired, not silently adopted (#1642 review)', () => {
  it('emits the throughput Update when the live capacity differs from desired', async () => {
    primeDescribeTable('PROVISIONED', [liveGsi('gsi1', 5, 5), liveGsi('gsi2', 3, 3)]);
    mockSend.mockResolvedValueOnce({});
    mockSend.mockResolvedValueOnce({ Table: { TableName: TABLE_NAME, TableStatus: 'ACTIVE' } });

    await provider.update(
      'L',
      TABLE_NAME,
      RESOURCE_TYPE,
      {
        BillingMode: 'PROVISIONED',
        GlobalSecondaryIndexes: [cfnGsi('gsi1', 5, 5), cfnGsi('gsi2', 9, 9)],
      },
      { BillingMode: 'PROVISIONED', GlobalSecondaryIndexes: [cfnGsi('gsi1', 5, 5)] }
    );

    expect(gsiUpdates()).toEqual([
      { Update: { IndexName: 'gsi2', ProvisionedThroughput: { ReadCapacityUnits: 9, WriteCapacityUnits: 9 } } },
    ]);
  });

  it('emits NOTHING when the recovered index already matches', async () => {
    primeDescribeTable('PROVISIONED', [liveGsi('gsi1', 5, 5), liveGsi('gsi2', 3, 3)]);

    await provider.update(
      'L',
      TABLE_NAME,
      RESOURCE_TYPE,
      {
        BillingMode: 'PROVISIONED',
        GlobalSecondaryIndexes: [cfnGsi('gsi1', 5, 5), cfnGsi('gsi2', 3, 3)],
      },
      { BillingMode: 'PROVISIONED', GlobalSecondaryIndexes: [cfnGsi('gsi1', 5, 5)] }
    );

    expect(gsiUpdates()).toEqual([]);
  });

  it('a DELETING index does NOT count as live, so its Create still fires', async () => {
    primeDescribeTable('PROVISIONED', [
      liveGsi('gsi1', 5, 5),
      { ...liveGsi('gsi2', 3, 3), IndexStatus: 'DELETING' },
    ]);
    mockSend.mockResolvedValueOnce({});
    mockSend.mockResolvedValueOnce({ Table: { TableName: TABLE_NAME, TableStatus: 'ACTIVE' } });

    await provider.update(
      'L',
      TABLE_NAME,
      RESOURCE_TYPE,
      {
        BillingMode: 'PROVISIONED',
        GlobalSecondaryIndexes: [cfnGsi('gsi1', 5, 5), cfnGsi('gsi2', 3, 3)],
      },
      { BillingMode: 'PROVISIONED', GlobalSecondaryIndexes: [cfnGsi('gsi1', 5, 5)] }
    );

    expect(gsiUpdates()).toEqual([
      {
        Create: {
          IndexName: 'gsi2',
          KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
          Projection: { ProjectionType: 'ALL' },
          ProvisionedThroughput: { ReadCapacityUnits: 3, WriteCapacityUnits: 3 },
        },
      },
    ]);
  });

  it('a template missing KeySchema still THROWS even when the index is recovered', async () => {
    primeDescribeTable('PROVISIONED', [liveGsi('gsi1', 5, 5), liveGsi('gsi2', 3, 3)]);

    await expect(
      provider.update(
        'L',
        TABLE_NAME,
        RESOURCE_TYPE,
        {
          BillingMode: 'PROVISIONED',
          GlobalSecondaryIndexes: [
            cfnGsi('gsi1', 5, 5),
            { IndexName: 'gsi2', Projection: { ProjectionType: 'ALL' } },
          ],
        },
        { BillingMode: 'PROVISIONED', GlobalSecondaryIndexes: [cfnGsi('gsi1', 5, 5)] }
      )
    ).rejects.toThrow(/missing KeySchema/);
  });
});

describe('capacityNumber rejects the coercion traps (#1642 review)', () => {
  it.each([[null], [''], [[]], [false], [{}], [undefined]])(
    'does not treat %p as a capacity that matches a live 0',
    async (bogus) => {
      primeDescribeTable('PROVISIONED', [liveGsi('gsi1', 0, 0)]);
      mockSend.mockResolvedValueOnce({});
      mockSend.mockResolvedValueOnce({ Table: { TableName: TABLE_NAME, TableStatus: 'ACTIVE' } });

      await provider.update(
        'L',
        TABLE_NAME,
        RESOURCE_TYPE,
        {
          BillingMode: 'PROVISIONED',
          GlobalSecondaryIndexes: [
            {
              ...cfnGsi('gsi1', 1, 1),
              ProvisionedThroughput: { ReadCapacityUnits: bogus, WriteCapacityUnits: bogus },
            },
          ],
        },
        { BillingMode: 'PROVISIONED', GlobalSecondaryIndexes: [cfnGsi('gsi1', 3, 3)] }
      );

      expect(gsiUpdates()).toHaveLength(1);
    }
  );
});
