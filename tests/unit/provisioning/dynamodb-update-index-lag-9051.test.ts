import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const { mockSend } = vi.hoisted(() => ({ mockSend: vi.fn() }));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    dynamoDB: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));
vi.mock('@aws-sdk/client-dynamodb', async () => ({
  ...(await vi.importActual<typeof import('@aws-sdk/client-dynamodb')>('@aws-sdk/client-dynamodb')),
  DynamoDBClient: vi.fn(() => ({
    send: mockSend,
    config: { region: () => Promise.resolve('us-east-1') },
  })),
}));
vi.mock('@aws-sdk/client-application-auto-scaling', async () => ({
  ...(await vi.importActual<typeof import('@aws-sdk/client-application-auto-scaling')>(
    '@aws-sdk/client-application-auto-scaling'
  )),
  ApplicationAutoScalingClient: vi.fn(() => ({ send: vi.fn(async () => ({})) })),
}));

import { DynamoDBGlobalTableProvider } from '../../../src/provisioning/providers/dynamodb-globaltable-provider.js';
import { DynamoDBTableProvider } from '../../../src/provisioning/providers/dynamodb-table-provider.js';

/**
 * go-to-k/cdkd#9051: after a `TableClass` change the table turns ACTIVE before
 * its indexes do, and DynamoDB refuses an `UpdateTable` sent in between. The
 * fake below behaves that way after EVERY `UpdateTable`, so any send that does
 * not wait for the indexes fails here.
 */
const TABLE = 'lag-9051';
const ARN = `arn:aws:dynamodb:us-east-1:123456789012:table/${TABLE}`;
const capacity = (n: number) => ({ ReadCapacityUnits: n, WriteCapacityUnits: n });
const index = (extra: Record<string, unknown> = {}) => ({
  IndexName: 'gs1',
  KeySchema: [{ AttributeName: 'a1', KeyType: 'HASH' }],
  Projection: { ProjectionType: 'ALL' },
  ...extra,
});

/** Polls that still read the index UPDATING after the table reads ACTIVE. */
let lagPolls = 0;
let indexStatus = 'UPDATING';
let updates: Array<Record<string, unknown>> = [];

const fakeDynamoDB = (billing: string): void => {
  let remaining = 0;
  let live = billing;
  mockSend.mockImplementation(
    async (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
      switch (command.constructor.name) {
        case 'DescribeTableCommand': {
          const lagging = remaining > 0;
          if (lagging) remaining--;
          return {
            Table: {
              TableName: TABLE,
              TableArn: ARN,
              TableId: 'id',
              TableStatus: 'ACTIVE',
              BillingModeSummary: { BillingMode: live },
              ProvisionedThroughput: capacity(live === 'PROVISIONED' ? 1 : 0),
              GlobalSecondaryIndexes: [
                index({
                  IndexStatus: lagging ? indexStatus : 'ACTIVE',
                  ProvisionedThroughput: capacity(live === 'PROVISIONED' ? 1 : 0),
                }),
              ],
            },
          };
        }
        case 'UpdateTableCommand':
          if (remaining > 0 && indexStatus === 'UPDATING') {
            throw Object.assign(
              new Error('Attempt to change a resource which is still in use: One of the indexes'),
              { name: 'ResourceInUseException' }
            );
          }
          updates.push(command.input);
          if (typeof command.input['BillingMode'] === 'string') live = command.input['BillingMode'];
          remaining = lagPolls;
          return {};
        default:
          return {};
      }
    }
  );
};

/** Run to completion, letting every wait's timers pass. */
const settle = async <T>(work: Promise<T>): Promise<T> => {
  let done = false;
  const tracked = work.finally(() => {
    done = true;
  });
  tracked.catch(() => undefined);
  for (let i = 0; i < 2000 && !done; i++) await vi.advanceTimersByTimeAsync(1000);
  return tracked;
};

const common = {
  TableName: TABLE,
  KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
  AttributeDefinitions: [
    { AttributeName: 'pk', AttributeType: 'S' },
    { AttributeName: 'a1', AttributeType: 'S' },
  ],
};
const IA = 'STANDARD_INFREQUENT_ACCESS';
type Bag = Record<string, unknown>;

const tableBase = (mode: string): Bag => ({
  ...common,
  BillingMode: mode,
  ...(mode === 'PROVISIONED' ? { ProvisionedThroughput: capacity(1) } : {}),
  GlobalSecondaryIndexes: [
    index(mode === 'PROVISIONED' ? { ProvisionedThroughput: capacity(1) } : {}),
  ],
});
const globalBase = (mode: string, replica: Bag = {}): Bag => ({
  ...common,
  BillingMode: mode,
  ...(mode === 'PROVISIONED'
    ? {
        WriteProvisionedThroughputSettings: {
          WriteCapacityAutoScalingSettings: {
            MinCapacity: 1,
            MaxCapacity: 4,
            SeedCapacity: 1,
            TargetTrackingScalingPolicyConfiguration: { TargetValue: 70 },
          },
        },
      }
    : {}),
  GlobalSecondaryIndexes: [index()],
  Replicas: [
    {
      Region: 'us-east-1',
      ...(mode === 'PROVISIONED'
        ? { ReadProvisionedThroughputSettings: { ReadCapacityUnits: 1 } }
        : {}),
      ...replica,
    },
  ],
});

const ON_DEMAND = 'PAY_PER_REQUEST';
/** [label, live billing mode, previous, next]: a class change beside each other `UpdateTable`. */
const TABLE_CASES: Array<[string, string, Bag, Bag]> = [
  [
    'the billing mode',
    ON_DEMAND,
    tableBase(ON_DEMAND),
    { ...tableBase('PROVISIONED'), TableClass: IA },
  ],
  [
    'the on-demand limits',
    ON_DEMAND,
    tableBase(ON_DEMAND),
    {
      ...tableBase(ON_DEMAND),
      TableClass: IA,
      OnDemandThroughput: { MaxReadRequestUnits: 5, MaxWriteRequestUnits: 5 },
    },
  ],
  [
    'the stream',
    ON_DEMAND,
    tableBase(ON_DEMAND),
    {
      ...tableBase(ON_DEMAND),
      TableClass: IA,
      StreamSpecification: { StreamViewType: 'KEYS_ONLY' },
    },
  ],
  [
    'the deletion protection',
    ON_DEMAND,
    tableBase(ON_DEMAND),
    { ...tableBase(ON_DEMAND), TableClass: IA, DeletionProtectionEnabled: true },
  ],
  [
    'an index',
    ON_DEMAND,
    tableBase(ON_DEMAND),
    {
      ...tableBase(ON_DEMAND),
      TableClass: IA,
      GlobalSecondaryIndexes: [index(), index({ IndexName: 'gs2' })],
    },
  ],
];
const GLOBAL_CASES: Array<[string, string, Bag, Bag]> = [
  [
    'the billing mode, to on-demand',
    'PROVISIONED',
    globalBase('PROVISIONED'),
    globalBase(ON_DEMAND, { TableClass: IA }),
  ],
  [
    'the billing mode, to provisioned',
    ON_DEMAND,
    globalBase(ON_DEMAND),
    globalBase('PROVISIONED', { TableClass: IA }),
  ],
  [
    'an index',
    ON_DEMAND,
    globalBase(ON_DEMAND),
    {
      ...globalBase(ON_DEMAND, { TableClass: IA }),
      GlobalSecondaryIndexes: [index(), index({ IndexName: 'gs2' })],
    },
  ],
];

describe('a table class change beside another table change (go-to-k/cdkd#9051)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockSend.mockReset();
    updates = [];
    lagPolls = 2;
    indexStatus = 'UPDATING';
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(TABLE_CASES)('AWS::DynamoDB::Table: with %s', async (_label, live, previous, next) => {
    fakeDynamoDB(live);
    const provider = new DynamoDBTableProvider();
    await settle(provider.update('T', TABLE, 'AWS::DynamoDB::Table', next, previous));
    expect(updates).toContainEqual({ TableName: TABLE, TableClass: IA });
    expect(updates.length).toBeGreaterThan(1);
  });

  it.each(GLOBAL_CASES)(
    'AWS::DynamoDB::GlobalTable: with %s',
    async (_label, live, previous, next) => {
      fakeDynamoDB(live);
      const provider = new DynamoDBGlobalTableProvider();
      await settle(provider.update('T', TABLE, 'AWS::DynamoDB::GlobalTable', next, previous));
      expect(updates).toContainEqual({ TableName: TABLE, TableClass: IA });
      expect(updates.length).toBeGreaterThan(1);
    }
  );

  it.each([
    ['AWS::DynamoDB::Table', tableBase(ON_DEMAND), { ...tableBase(ON_DEMAND), TableClass: IA }],
    ['AWS::DynamoDB::GlobalTable', globalBase(ON_DEMAND), globalBase(ON_DEMAND, { TableClass: IA })],
  ])('%s: a class change alone does not wait for an index still being built', async (type, previous, next) => {
    fakeDynamoDB(ON_DEMAND);
    lagPolls = 1000;
    indexStatus = 'CREATING';
    const provider =
      type === 'AWS::DynamoDB::Table'
        ? new DynamoDBTableProvider()
        : new DynamoDBGlobalTableProvider();
    const started = Date.now();
    await settle((provider as DynamoDBTableProvider).update('T', TABLE, type, next, previous));
    expect(updates).toEqual([{ TableName: TABLE, TableClass: IA }]);
    expect(Date.now() - started).toBeLessThan(30_000);
  });

  it('an index that stays UPDATING does not fail the change that already landed', async () => {
    fakeDynamoDB(ON_DEMAND);
    lagPolls = 100_000;
    const provider = new DynamoDBTableProvider();
    await settle(
      provider.update(
        'T',
        TABLE,
        'AWS::DynamoDB::Table',
        { ...tableBase(ON_DEMAND), TableClass: IA },
        tableBase(ON_DEMAND)
      )
    );
    expect(updates).toEqual([{ TableName: TABLE, TableClass: IA }]);
  });

  it.each([
    ['ACTIVE', 'UPDATING'],
    ['UPDATING', 'UPDATING'],
    ['UPDATING', 'ACTIVE'],
  ])(
    'a retry over a table still changing (table %s, index %s) waits, then compares with a fresh read',
    async (tableStatus, indexStatus) => {
      let polls = 0;
      let sentAt: number | undefined;
      mockSend.mockImplementation(
        async (command: { constructor: { name: string }; input: Bag }) => {
          if (command.constructor.name === 'UpdateTableCommand') {
            sentAt ??= polls;
            updates.push(command.input);
            return {};
          }
          if (command.constructor.name !== 'DescribeTableCommand') return {};
          // The earlier attempt's index capacity shows only once the change has settled.
          const settled = ++polls > 3;
          return {
            Table: {
              TableName: TABLE,
              TableArn: ARN,
              TableStatus: settled ? 'ACTIVE' : tableStatus,
              BillingModeSummary: { BillingMode: 'PROVISIONED' },
              ProvisionedThroughput: capacity(1),
              ...(settled ? { TableClassSummary: { TableClass: IA } } : {}),
              GlobalSecondaryIndexes: [
                index({
                  IndexStatus: settled ? 'ACTIVE' : indexStatus,
                  ProvisionedThroughput: capacity(settled ? 5 : 1),
                }),
              ],
            },
          };
        }
      );
      const previous = tableBase('PROVISIONED');
      const next = {
        ...previous,
        TableClass: IA,
        DeletionProtectionEnabled: true,
        GlobalSecondaryIndexes: [index({ ProvisionedThroughput: capacity(5) })],
      };
      await settle(
        new DynamoDBTableProvider().update('T', TABLE, 'AWS::DynamoDB::Table', next, previous)
      );
      expect(sentAt).toBeGreaterThan(3);
      expect(updates).toEqual([{ TableName: TABLE, DeletionProtectionEnabled: true }]);
    }
  );

  describe('the waits themselves', () => {
    const table = (over: Bag = {}): Bag => ({
      Table: { TableName: TABLE, TableStatus: 'ACTIVE', Replicas: [], ...over },
    });
    const busy = { GlobalSecondaryIndexes: [index({ IndexStatus: 'UPDATING' })] };
    const mask = (text: string): string => text;

    it('a table that goes back to UPDATING until the end is a timeout, not a success', async () => {
      let polls = 0;
      mockSend.mockImplementation(async () =>
        polls++ === 0 ? table(busy) : table({ ...busy, TableStatus: 'UPDATING' })
      );
      await expect(
        settle(new DynamoDBTableProvider().waitForTableActiveAfterUpdate(TABLE, mask))
      ).rejects.toThrow('did not reach ACTIVE');
      polls = 0;
      await expect(
        settle(new DynamoDBGlobalTableProvider().waitForTableActiveAfterUpdate(TABLE, 'T'))
      ).rejects.toThrow('did not reach ACTIVE');
    });

    it.each([
      ['a global secondary index', busy],
      ['a vector index', { VectorIndexes: [{ IndexName: 'v', IndexStatus: 'UPDATING' }] }],
    ])("waits for %s of the replica's own table", async (_label, state) => {
      const provider = new DynamoDBGlobalTableProvider();
      let regionalPolls = 0;
      vi.spyOn(provider, 'getRegionalClient').mockReturnValue({
        send: async () => table(regionalPolls++ < 3 ? state : {}),
      } as never);
      mockSend.mockImplementation(async () => table());
      await settle(
        provider.waitForGlobalTableSettled(TABLE, 'T', mask, 'ends-on-interrupt', { region: 'eu-west-1' })
      );
      expect(regionalPolls).toBe(4);
    });

    it('a protection restore does not wait for indexes', async () => {
      const provider = new DynamoDBGlobalTableProvider();
      mockSend.mockImplementation(async () => table(busy));
      await settle(
        provider.waitForGlobalTableSettled(TABLE, 'T', mask, 'finishes', { ignoreIndexes: true })
      );
      expect(mockSend).toHaveBeenCalledTimes(1);
    });
  });

  /**
   * Property twin of `CdkdGlobalTableCapacity.tla`'s `NextSendAccepted`: whatever order the table
   * and its indexes settle in, no `UpdateTable` goes out while one of them is still UPDATING.
   */
  it('no order of settling lets an UpdateTable out early', async () => {
    const polls = fc.nat({ max: 5 });
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('AWS::DynamoDB::Table', 'AWS::DynamoDB::GlobalTable'),
        fc.array(fc.record({ table: polls, indexes: fc.tuple(polls, polls) }), {
          minLength: 4,
          maxLength: 4,
        }),
        async (type, settles) => {
          let live = ON_DEMAND;
          let sends = 0;
          let early = false;
          let table = 0;
          let indexes = [0, 0];
          mockSend.mockImplementation(
            async (command: { constructor: { name: string }; input: Bag }) => {
              if (command.constructor.name === 'UpdateTableCommand') {
                early ||= table > 0 || indexes.some((left) => left > 0);
                const next = settles[sends++ % settles.length]!;
                table = next.table;
                indexes = [...next.indexes];
                live = (command.input['BillingMode'] as string | undefined) ?? live;
                return {};
              }
              if (command.constructor.name !== 'DescribeTableCommand') return {};
              const status = (left: number): string => (left > 0 ? 'UPDATING' : 'ACTIVE');
              const response = {
                Table: {
                  TableName: TABLE,
                  TableArn: ARN,
                  TableStatus: status(table),
                  BillingModeSummary: { BillingMode: live },
                  ProvisionedThroughput: capacity(live === 'PROVISIONED' ? 1 : 0),
                  GlobalSecondaryIndexes: indexes.map((left, n) => ({
                    ...index({ IndexName: `gs${n + 1}` }),
                    IndexStatus: status(left),
                    ProvisionedThroughput: capacity(live === 'PROVISIONED' ? 1 : 0),
                  })),
                },
              };
              table = Math.max(0, table - 1);
              indexes = indexes.map((left) => Math.max(0, left - 1));
              return response;
            }
          );
          const isTable = type === 'AWS::DynamoDB::Table';
          const both = { GlobalSecondaryIndexes: [index(), index({ IndexName: 'gs2' })] };
          const previous = { ...(isTable ? tableBase : globalBase)(ON_DEMAND), ...both };
          const next = isTable
            ? { ...previous, TableClass: IA, StreamSpecification: { StreamViewType: 'KEYS_ONLY' } }
            : { ...globalBase('PROVISIONED', { TableClass: IA }), ...both };
          const provider = isTable
            ? new DynamoDBTableProvider()
            : new DynamoDBGlobalTableProvider();
          await settle(
            (provider as DynamoDBTableProvider).update('T', TABLE, type, next, previous)
          );
          expect(sends).toBeGreaterThan(1);
          expect(early).toBe(false);
        }
      ),
      { numRuns: 60 }
    );
  });
});
