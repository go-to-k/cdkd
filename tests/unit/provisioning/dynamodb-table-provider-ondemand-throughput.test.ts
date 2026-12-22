import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import {
  CreateTableCommand,
  DescribeTableCommand,
  ListTagsOfResourceCommand,
  UpdateTableCommand,
} from '@aws-sdk/client-dynamodb';

const mockSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    dynamoDB: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

// CreateTable uses a dedicated client in the shared client's region; route it to the shared double
// so `mockSend` sees it.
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

function bagOf(
  r: Record<string, unknown> | typeof RESOURCE_NOT_FOUND | undefined
): Record<string, unknown> | undefined {
  expect(r).not.toBe(RESOURCE_NOT_FOUND);
  return r as Record<string, unknown> | undefined;
}

describe('DynamoDBTableProvider OnDemandThroughput wiring', () => {
  let provider: DynamoDBTableProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    // Unscripted follow-up reads must answer `{}`: an `undefined` response rejects the whole read
    // with a TypeError.
    mockSend.mockResolvedValue({});
    provider = new DynamoDBTableProvider();
  });

  describe('handledProperties', () => {
    it('declares OnDemandThroughput', () => {
      const handled = provider.handledProperties.get(RESOURCE_TYPE);
      expect(handled?.has('OnDemandThroughput')).toBe(true);
    });
  });

  describe('create', () => {
    it('passes OnDemandThroughput through to CreateTable when present', async () => {
      mockSend.mockResolvedValueOnce({});
      mockSend.mockResolvedValueOnce({
        Table: { TableName: TABLE_NAME, TableArn: TABLE_ARN, TableStatus: 'ACTIVE' },
      });

      await provider.create('L', RESOURCE_TYPE, {
        TableName: TABLE_NAME,
        KeySchema: KEY_SCHEMA,
        AttributeDefinitions: ATTRIBUTE_DEFINITIONS,
        BillingMode: 'PAY_PER_REQUEST',
        OnDemandThroughput: { MaxReadRequestUnits: 10, MaxWriteRequestUnits: 5 },
      });

      const createCalls = findCalls(CreateTableCommand);
      expect(createCalls).toHaveLength(1);
      expect(createCalls[0]!.input.OnDemandThroughput).toEqual({
        MaxReadRequestUnits: 10,
        MaxWriteRequestUnits: 5,
      });
    });

    it('omits OnDemandThroughput from CreateTable when not specified', async () => {
      mockSend.mockResolvedValueOnce({});
      mockSend.mockResolvedValueOnce({
        Table: { TableName: TABLE_NAME, TableArn: TABLE_ARN, TableStatus: 'ACTIVE' },
      });

      await provider.create('L', RESOURCE_TYPE, {
        KeySchema: KEY_SCHEMA,
        AttributeDefinitions: ATTRIBUTE_DEFINITIONS,
        BillingMode: 'PAY_PER_REQUEST',
      });

      const createCall = findCalls(CreateTableCommand)[0]!;
      expect(createCall.input).not.toHaveProperty('OnDemandThroughput');
    });
  });

  describe('update', () => {
    function primeDescribeTable(): void {
      mockSend.mockResolvedValueOnce({
        Table: { TableName: TABLE_NAME, TableArn: TABLE_ARN, TableStatus: 'ACTIVE' },
      });
    }

    it('issues UpdateTable with the new OnDemandThroughput when it changes', async () => {
      primeDescribeTable();
      mockSend.mockResolvedValueOnce({});
      primeDescribeTable();

      await provider.update(
        'L',
        TABLE_NAME,
        RESOURCE_TYPE,
        { OnDemandThroughput: { MaxReadRequestUnits: 20, MaxWriteRequestUnits: 10 } },
        { OnDemandThroughput: { MaxReadRequestUnits: 10, MaxWriteRequestUnits: 5 } }
      );

      const updateCalls = findCalls(UpdateTableCommand);
      expect(updateCalls).toHaveLength(1);
      expect(updateCalls[0]!.input.TableName).toBe(TABLE_NAME);
      expect(updateCalls[0]!.input.OnDemandThroughput).toEqual({
        MaxReadRequestUnits: 20,
        MaxWriteRequestUnits: 10,
      });
    });

    it('issues UpdateTable when OnDemandThroughput is newly added', async () => {
      primeDescribeTable();
      mockSend.mockResolvedValueOnce({});
      primeDescribeTable();

      await provider.update(
        'L',
        TABLE_NAME,
        RESOURCE_TYPE,
        { OnDemandThroughput: { MaxReadRequestUnits: 10, MaxWriteRequestUnits: 5 } },
        {}
      );

      const updateCalls = findCalls(UpdateTableCommand);
      expect(updateCalls).toHaveLength(1);
      expect(updateCalls[0]!.input.OnDemandThroughput).toEqual({
        MaxReadRequestUnits: 10,
        MaxWriteRequestUnits: 5,
      });
    });

    it('makes no UpdateTable call when OnDemandThroughput is unchanged', async () => {
      primeDescribeTable();

      const props = { OnDemandThroughput: { MaxReadRequestUnits: 10, MaxWriteRequestUnits: 5 } };
      await provider.update('L', TABLE_NAME, RESOURCE_TYPE, props, props);

      expect(findCalls(UpdateTableCommand)).toHaveLength(0);
    });

    it('sends the -1 removal sentinel when the template drops the block (go-to-k/cdkd#3373)', async () => {
      mockSend.mockResolvedValueOnce({
        Table: {
          TableName: TABLE_NAME,
          TableArn: TABLE_ARN,
          TableStatus: 'ACTIVE',
          BillingModeSummary: { BillingMode: 'PAY_PER_REQUEST' },
          OnDemandThroughput: { MaxReadRequestUnits: 10, MaxWriteRequestUnits: 5 },
        },
      });
      mockSend.mockResolvedValueOnce({});
      primeDescribeTable();

      await provider.update(
        'L',
        TABLE_NAME,
        RESOURCE_TYPE,
        {},
        { OnDemandThroughput: { MaxReadRequestUnits: 10, MaxWriteRequestUnits: 5 } }
      );

      const updateCalls = findCalls(UpdateTableCommand);
      expect(updateCalls).toHaveLength(1);
      expect(updateCalls[0]!.input.OnDemandThroughput).toEqual({
        MaxReadRequestUnits: -1,
        MaxWriteRequestUnits: -1,
      });
    });

    it('removes ONLY the member the template dropped, keeping the one it still declares', async () => {
      mockSend.mockResolvedValueOnce({
        Table: {
          TableName: TABLE_NAME,
          TableArn: TABLE_ARN,
          TableStatus: 'ACTIVE',
          BillingModeSummary: { BillingMode: 'PAY_PER_REQUEST' },
          OnDemandThroughput: { MaxReadRequestUnits: 10, MaxWriteRequestUnits: 5 },
        },
      });
      mockSend.mockResolvedValueOnce({});
      primeDescribeTable();

      await provider.update(
        'L',
        TABLE_NAME,
        RESOURCE_TYPE,
        { OnDemandThroughput: { MaxReadRequestUnits: 10 } },
        { OnDemandThroughput: { MaxReadRequestUnits: 10, MaxWriteRequestUnits: 5 } }
      );

      const updateCalls = findCalls(UpdateTableCommand);
      expect(updateCalls).toHaveLength(1);
      expect(updateCalls[0]!.input.OnDemandThroughput).toEqual({
        MaxReadRequestUnits: 10,
        MaxWriteRequestUnits: -1,
      });
    });

    it('does NOT write the -1 sentinel back into the caller\'s properties bag (go-to-k/cdkd#3401 finding 1)', async () => {
      const desiredCeiling: Record<string, unknown> = { MaxReadRequestUnits: 10 };
      const desired = { OnDemandThroughput: desiredCeiling };

      mockSend.mockResolvedValueOnce({
        Table: {
          TableName: TABLE_NAME,
          TableArn: TABLE_ARN,
          TableStatus: 'ACTIVE',
          BillingModeSummary: { BillingMode: 'PAY_PER_REQUEST' },
          OnDemandThroughput: { MaxReadRequestUnits: 10, MaxWriteRequestUnits: 5 },
        },
      });
      mockSend.mockResolvedValueOnce({});
      primeDescribeTable();

      await provider.update('L', TABLE_NAME, RESOURCE_TYPE, desired, {
        OnDemandThroughput: { MaxReadRequestUnits: 10, MaxWriteRequestUnits: 5 },
      });

      expect(findCalls(UpdateTableCommand)[0]!.input.OnDemandThroughput).toEqual({
        MaxReadRequestUnits: 10,
        MaxWriteRequestUnits: -1,
      });
      // `toEqual` ignores an `undefined`-valued key, so the key set is asserted too.
      expect(desiredCeiling).toEqual({ MaxReadRequestUnits: 10 });
      expect(Object.keys(desiredCeiling)).toEqual(['MaxReadRequestUnits']);
    });

    it('makes NO removal call on a deploy that FLIPS the table to PROVISIONED (go-to-k/cdkd#3401 M0)', async () => {
      mockSend.mockResolvedValueOnce({
        Table: {
          TableName: TABLE_NAME,
          TableArn: TABLE_ARN,
          TableStatus: 'ACTIVE',
          BillingModeSummary: { BillingMode: 'PAY_PER_REQUEST' },
          OnDemandThroughput: { MaxReadRequestUnits: 10, MaxWriteRequestUnits: 5 },
        },
      });
      mockSend.mockResolvedValueOnce({});
      primeDescribeTable();

      await provider.update(
        'L',
        TABLE_NAME,
        RESOURCE_TYPE,
        {
          BillingMode: 'PROVISIONED',
          ProvisionedThroughput: { ReadCapacityUnits: 3, WriteCapacityUnits: 4 },
        },
        {
          BillingMode: 'PAY_PER_REQUEST',
          OnDemandThroughput: { MaxReadRequestUnits: 10, MaxWriteRequestUnits: 5 },
        }
      );

      const ceilingCalls = findCalls(UpdateTableCommand).filter(
        (c) => c.input.OnDemandThroughput !== undefined
      );
      expect(ceilingCalls).toHaveLength(0);
      expect(
        findCalls(UpdateTableCommand).filter((c) => c.input.BillingMode === 'PROVISIONED')
      ).toHaveLength(1);
    });

    it('makes NO call on the removal path when AWS is not observed to hold the maximum', async () => {
      primeDescribeTable();

      await provider.update(
        'L',
        TABLE_NAME,
        RESOURCE_TYPE,
        {},
        { OnDemandThroughput: { MaxReadRequestUnits: 10, MaxWriteRequestUnits: 5 } }
      );

      expect(findCalls(UpdateTableCommand)).toHaveLength(0);
    });
  });

  describe('readCurrentState', () => {
    function primeTtlPitrEmpty(): void {
      mockSend.mockResolvedValueOnce({});
      mockSend.mockResolvedValueOnce({});
    }

    it('emits OnDemandThroughput when DescribeTable returns it', async () => {
      mockSend.mockResolvedValueOnce({
        Table: {
          TableName: TABLE_NAME,
          TableArn: TABLE_ARN,
          BillingModeSummary: { BillingMode: 'PAY_PER_REQUEST' },
          OnDemandThroughput: {
            MaxReadRequestUnits: 10,
            MaxWriteRequestUnits: 5,
          },
        },
      });
      mockSend.mockResolvedValueOnce({ Tags: [] });
      primeTtlPitrEmpty();

      const result = bagOf(await provider.readCurrentState(TABLE_NAME, 'L', RESOURCE_TYPE));

      expect(mockSend.mock.calls[0]?.[0]).toBeInstanceOf(DescribeTableCommand);
      expect(mockSend.mock.calls[1]?.[0]).toBeInstanceOf(ListTagsOfResourceCommand);
      expect(result?.OnDemandThroughput).toEqual({
        MaxReadRequestUnits: 10,
        MaxWriteRequestUnits: 5,
      });
    });

    it('omits OnDemandThroughput when DescribeTable does not return it', async () => {
      mockSend.mockResolvedValueOnce({
        Table: {
          TableName: TABLE_NAME,
          TableArn: TABLE_ARN,
          BillingModeSummary: { BillingMode: 'PAY_PER_REQUEST' },
        },
      });
      mockSend.mockResolvedValueOnce({ Tags: [] });
      primeTtlPitrEmpty();

      const result = bagOf(await provider.readCurrentState(TABLE_NAME, 'L', RESOURCE_TYPE));

      expect(result).toBeDefined();
      expect(result).not.toHaveProperty('OnDemandThroughput');
    });

    it('emits only the caps AWS actually reports (partial OnDemandThroughput)', async () => {
      mockSend.mockResolvedValueOnce({
        Table: {
          TableName: TABLE_NAME,
          TableArn: TABLE_ARN,
          BillingModeSummary: { BillingMode: 'PAY_PER_REQUEST' },
          OnDemandThroughput: { MaxReadRequestUnits: 10 },
        },
      });
      mockSend.mockResolvedValueOnce({ Tags: [] });
      primeTtlPitrEmpty();

      const result = bagOf(await provider.readCurrentState(TABLE_NAME, 'L', RESOURCE_TYPE));

      expect(result?.OnDemandThroughput).toEqual({ MaxReadRequestUnits: 10 });
    });
  });
});
