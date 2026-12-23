import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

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

const RESOURCE_TYPE = 'AWS::DynamoDB::Table';
const TABLE_NAME = 'my-test-table-xxx';
const TABLE_ARN = 'arn:aws:dynamodb:us-east-1:123:table/my-test-table-xxx';

describe('DynamoDBTableProvider BillingMode removal resets to PROVISIONED (issue #1553)', () => {
  let provider: DynamoDBTableProvider;

  beforeEach(() => {
    mockSend.mockReset();
    childLogger.warn.mockReset();
    provider = new DynamoDBTableProvider();
    mockSend.mockResolvedValue({
      Table: { TableName: TABLE_NAME, TableArn: TABLE_ARN, TableStatus: 'ACTIVE' },
    });
  });

  const baseProps = {
    TableName: TABLE_NAME,
    KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
    AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
  };

  const updateInputs = (): Array<Record<string, unknown>> =>
    mockSend.mock.calls
      .filter((c) => c[0].constructor.name === 'UpdateTableCommand')
      .map((c) => c[0].input as Record<string, unknown>);

  it('flips a PAY_PER_REQUEST table to PROVISIONED with the declared capacity', async () => {
    await provider.update(
      'MyTable',
      TABLE_NAME,
      RESOURCE_TYPE,
      { ...baseProps, ProvisionedThroughput: { ReadCapacityUnits: 3, WriteCapacityUnits: 4 } },
      { ...baseProps, BillingMode: 'PAY_PER_REQUEST' }
    );

    expect(updateInputs()).toHaveLength(1);
    expect(updateInputs()[0]).toMatchObject({
      TableName: TABLE_NAME,
      BillingMode: 'PROVISIONED',
      ProvisionedThroughput: { ReadCapacityUnits: 3, WriteCapacityUnits: 4 },
    });
  });

  it('never emits an UpdateTable carrying no mutable field', async () => {
    await provider.update(
      'MyTable',
      TABLE_NAME,
      RESOURCE_TYPE,
      { ...baseProps },
      { ...baseProps, BillingMode: 'PAY_PER_REQUEST' }
    );

    expect(updateInputs()).toHaveLength(1);
    expect(updateInputs()[0]).toEqual({ TableName: TABLE_NAME, BillingMode: 'PROVISIONED' });
  });

  it('gives a BillingMode FLIP the long ACTIVE-wait budget, and waits on the INDEXES', async () => {
    vi.useFakeTimers();
    try {
      let describeCalls = 0;
      mockSend.mockImplementation((command: { constructor: { name: string } }) => {
        if (command.constructor.name === 'DescribeTableCommand') {
          describeCalls += 1;
          return Promise.resolve({
            Table: {
              TableName: TABLE_NAME,
              TableArn: TABLE_ARN,
              // The first DescribeTable is update()'s own read of a settled table; UPDATING must
              // then outlast the 60-poll default.
              TableStatus: describeCalls === 1 || describeCalls > 90 ? 'ACTIVE' : 'UPDATING',
              BillingModeSummary: { BillingMode: 'PAY_PER_REQUEST' },
              // A table can report ACTIVE before its indexes do after a billing-mode flip.
              GlobalSecondaryIndexes: [
                { IndexName: 'gsi', IndexStatus:
                    describeCalls === 1 || describeCalls > 95 ? 'ACTIVE' : 'UPDATING',
                },
              ],
            },
          });
        }
        return Promise.resolve({});
      });

      const pending = provider.update(
        'MyTable',
        TABLE_NAME,
        RESOURCE_TYPE,
        { ...baseProps, ProvisionedThroughput: { ReadCapacityUnits: 3, WriteCapacityUnits: 4 } },
        { ...baseProps, BillingMode: 'PAY_PER_REQUEST' }
      );
      await vi.advanceTimersByTimeAsync(200_000);
      await expect(pending).resolves.toBeDefined();

      expect(describeCalls).toBeGreaterThan(95);
    } finally {
      vi.useRealTimers();
    }
  });

  it('is a NO-OP when the previous side never recorded a BillingMode either', async () => {
    await provider.update('MyTable', TABLE_NAME, RESOURCE_TYPE, { ...baseProps }, { ...baseProps });

    expect(updateInputs()).toHaveLength(0);
  });

  it('is a NO-OP when the previous side recorded PROVISIONED', async () => {
    await provider.update(
      'MyTable',
      TABLE_NAME,
      RESOURCE_TYPE,
      { ...baseProps },
      { ...baseProps, BillingMode: 'PROVISIONED' }
    );

    expect(updateInputs()).toHaveLength(0);
  });

  it('does NOT suppress an EXPLICIT flip against an unrecorded previous mode', async () => {
    mockSend.mockResolvedValue({
      Table: {
        TableName: TABLE_NAME,
        TableArn: TABLE_ARN,
        TableStatus: 'ACTIVE',
        BillingModeSummary: { BillingMode: 'PAY_PER_REQUEST' },
      },
    });

    await provider.update(
      'MyTable',
      TABLE_NAME,
      RESOURCE_TYPE,
      {
        ...baseProps,
        BillingMode: 'PROVISIONED',
        ProvisionedThroughput: { ReadCapacityUnits: 3, WriteCapacityUnits: 4 },
      },
      { ...baseProps }
    );

    expect(updateInputs()).toHaveLength(1);
    expect(updateInputs()[0]).toMatchObject({ BillingMode: 'PROVISIONED' });
  });

  it('sends the resolved mode alongside a capacity change when BOTH sides are absent', async () => {
    await provider.update(
      'MyTable',
      TABLE_NAME,
      RESOURCE_TYPE,
      { ...baseProps, ProvisionedThroughput: { ReadCapacityUnits: 9, WriteCapacityUnits: 9 } },
      { ...baseProps, ProvisionedThroughput: { ReadCapacityUnits: 3, WriteCapacityUnits: 4 } }
    );

    expect(updateInputs()).toHaveLength(1);
    expect(updateInputs()[0]).toMatchObject({
      BillingMode: 'PROVISIONED',
      ProvisionedThroughput: { ReadCapacityUnits: 9, WriteCapacityUnits: 9 },
    });
  });

  it('REFUSES a flip to PROVISIONED that still declares OnDemandThroughput, before any call', async () => {
    await expect(
      provider.update(
        'MyTable',
        TABLE_NAME,
        RESOURCE_TYPE,
        {
          ...baseProps,
          ProvisionedThroughput: { ReadCapacityUnits: 3, WriteCapacityUnits: 4 },
          OnDemandThroughput: { MaxReadRequestUnits: 50 },
        },
        { ...baseProps, BillingMode: 'PAY_PER_REQUEST' }
      )
    ).rejects.toThrow(/still declaring OnDemandThroughput/);

    expect(updateInputs()).toHaveLength(0);
  });

  it('leaves the pre-existing always-absent-BillingMode + OnDemandThroughput shape alone', async () => {
    await expect(
      provider.update(
        'MyTable',
        TABLE_NAME,
        RESOURCE_TYPE,
        { ...baseProps, OnDemandThroughput: { MaxReadRequestUnits: 50 } },
        { ...baseProps }
      )
    ).resolves.toBeDefined();

    expect(updateInputs()).toHaveLength(1);
    expect(updateInputs()[0]?.['OnDemandThroughput']).toEqual({ MaxReadRequestUnits: 50 });
  });

  it('does not re-assert throughput or BillingMode for a TableClass-only change', async () => {
    await provider.update(
      'MyTable',
      TABLE_NAME,
      RESOURCE_TYPE,
      {
        ...baseProps,
        BillingMode: 'PROVISIONED',
        ProvisionedThroughput: { ReadCapacityUnits: 3, WriteCapacityUnits: 4 },
        TableClass: 'STANDARD_INFREQUENT_ACCESS',
      },
      {
        ...baseProps,
        BillingMode: 'PROVISIONED',
        ProvisionedThroughput: { ReadCapacityUnits: 3, WriteCapacityUnits: 4 },
      }
    );

    expect(updateInputs()).toHaveLength(1);
    expect(updateInputs()[0]).toEqual({
      TableName: TABLE_NAME,
      TableClass: 'STANDARD_INFREQUENT_ACCESS',
    });
  });

  it('still flips INTO PAY_PER_REQUEST from an unrecorded previous mode', async () => {
    await provider.update(
      'MyTable',
      TABLE_NAME,
      RESOURCE_TYPE,
      { ...baseProps, BillingMode: 'PAY_PER_REQUEST' },
      { ...baseProps }
    );

    expect(updateInputs()).toHaveLength(1);
    expect(updateInputs()[0]).toMatchObject({ BillingMode: 'PAY_PER_REQUEST' });
    expect(updateInputs()[0]['ProvisionedThroughput']).toBeUndefined();
  });

  it('does not forward ProvisionedThroughput when the reset target is PAY_PER_REQUEST', async () => {
    await provider.update(
      'MyTable',
      TABLE_NAME,
      RESOURCE_TYPE,
      {
        ...baseProps,
        BillingMode: 'PAY_PER_REQUEST',
        ProvisionedThroughput: { ReadCapacityUnits: 3, WriteCapacityUnits: 4 },
      },
      { ...baseProps, BillingMode: 'PROVISIONED' }
    );

    expect(updateInputs()).toHaveLength(1);
    expect(updateInputs()[0]['ProvisionedThroughput']).toBeUndefined();
  });
});
