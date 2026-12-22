import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import {
  DescribeTableCommand,
  ListTagsOfResourceCommand,
  TagResourceCommand,
  UntagResourceCommand,
} from '@aws-sdk/client-dynamodb';

const mockSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    dynamoDB: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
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

import { DynamoDBTableProvider } from '../../../src/provisioning/providers/dynamodb-table-provider.js';

const TABLE_NAME = 'my-table';
const TABLE_ARN = 'arn:aws:dynamodb:us-east-1:123:table/my-table';

function bagOf(
  r: Record<string, unknown> | typeof RESOURCE_NOT_FOUND | undefined
): Record<string, unknown> | undefined {
  expect(r).not.toBe(RESOURCE_NOT_FOUND);
  return r as Record<string, unknown> | undefined;
}

describe('DynamoDBTableProvider read-update round-trip', () => {
  let provider: DynamoDBTableProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    // Unscripted follow-up reads must answer `{}`: an `undefined` response rejects the whole read
    // with a TypeError.
    mockSend.mockResolvedValue({});
    provider = new DynamoDBTableProvider();
  });

  function mockDescribeTable(tableExtras: Record<string, unknown> = {}): void {
    mockSend.mockImplementationOnce(async (cmd: unknown) => {
      if (cmd instanceof DescribeTableCommand) {
        return {
          Table: {
            TableName: TABLE_NAME,
            TableArn: TABLE_ARN,
            ...tableExtras,
          },
        };
      }
      throw new Error(`unexpected command: ${cmd?.constructor.name}`);
    });
  }

  it('round-trip on no-drift snapshot is a logical no-op (no TagResource / UntagResource)', async () => {
    mockDescribeTable();

    const observed = {
      TableName: TABLE_NAME,
      KeySchema: [{ AttributeName: 'id', KeyType: 'HASH' }],
      AttributeDefinitions: [{ AttributeName: 'id', AttributeType: 'S' }],
      BillingMode: 'PAY_PER_REQUEST',
      Tags: [{ Key: 'k', Value: 'v' }],
    };

    await provider.update('L', TABLE_NAME, 'AWS::DynamoDB::Table', observed, observed);

    const tagMutations = mockSend.mock.calls.filter(
      (c) => c[0] instanceof TagResourceCommand || c[0] instanceof UntagResourceCommand
    );
    expect(tagMutations).toHaveLength(0);
  });

  it('Class 2 — table without GSI / LSI: readCurrentState omits empty-array placeholders', async () => {
    mockSend.mockResolvedValueOnce({
      Table: {
        TableName: TABLE_NAME,
        TableArn: TABLE_ARN,
      },
    });
    mockSend.mockResolvedValueOnce({ Tags: [] });

    const result = bagOf(await provider.readCurrentState(TABLE_NAME, 'L', 'AWS::DynamoDB::Table'));

    expect(result).toBeDefined();
    expect(result).not.toHaveProperty('GlobalSecondaryIndexes');
    expect(result).not.toHaveProperty('LocalSecondaryIndexes');
  });

  it('Class 1 — table without SSE: readCurrentState omits SSESpecification placeholder', async () => {
    mockSend.mockResolvedValueOnce({
      Table: {
        TableName: TABLE_NAME,
        TableArn: TABLE_ARN,
      },
    });
    mockSend.mockResolvedValueOnce({ Tags: [] });

    const result = bagOf(await provider.readCurrentState(TABLE_NAME, 'L', 'AWS::DynamoDB::Table'));

    expect(result).toBeDefined();
    expect(result).not.toHaveProperty('SSESpecification');
  });

  it('Class 1 — table with SSEDescription.Status=DISABLED also omits SSESpecification', async () => {
    mockSend.mockResolvedValueOnce({
      Table: {
        TableName: TABLE_NAME,
        TableArn: TABLE_ARN,
        SSEDescription: { Status: 'DISABLED' },
      },
    });
    mockSend.mockResolvedValueOnce({ Tags: [] });

    const result = bagOf(await provider.readCurrentState(TABLE_NAME, 'L', 'AWS::DynamoDB::Table'));

    expect(result).toBeDefined();
    expect(result).not.toHaveProperty('SSESpecification');
  });

  it('Class 1 — table without streams: readCurrentState omits StreamSpecification placeholder', async () => {
    mockSend.mockResolvedValueOnce({
      Table: {
        TableName: TABLE_NAME,
        TableArn: TABLE_ARN,
        StreamSpecification: { StreamEnabled: false },
      },
    });
    mockSend.mockResolvedValueOnce({ Tags: [] });

    const result = bagOf(await provider.readCurrentState(TABLE_NAME, 'L', 'AWS::DynamoDB::Table'));

    expect(result).toBeDefined();
    expect(result).not.toHaveProperty('StreamSpecification');
  });

  it('Class 1 — enabled stream is still surfaced (positive control)', async () => {
    mockSend.mockResolvedValueOnce({
      Table: {
        TableName: TABLE_NAME,
        TableArn: TABLE_ARN,
        StreamSpecification: { StreamEnabled: true, StreamViewType: 'NEW_AND_OLD_IMAGES' },
      },
    });
    mockSend.mockResolvedValueOnce({ Tags: [] });

    const result = bagOf(await provider.readCurrentState(TABLE_NAME, 'L', 'AWS::DynamoDB::Table'));

    expect(result?.StreamSpecification).toEqual({
      StreamEnabled: true,
      StreamViewType: 'NEW_AND_OLD_IMAGES',
    });
  });

  it('Class 1 — enabled SSE is still surfaced (positive control)', async () => {
    mockSend.mockResolvedValueOnce({
      Table: {
        TableName: TABLE_NAME,
        TableArn: TABLE_ARN,
        SSEDescription: {
          Status: 'ENABLED',
          KMSMasterKeyArn: 'arn:aws:kms:us-east-1:123:key/abc',
          SSEType: 'KMS',
        },
      },
    });
    mockSend.mockResolvedValueOnce({ Tags: [] });

    const result = bagOf(await provider.readCurrentState(TABLE_NAME, 'L', 'AWS::DynamoDB::Table'));

    expect(result?.SSESpecification).toEqual({
      SSEEnabled: true,
      KMSMasterKeyId: 'arn:aws:kms:us-east-1:123:key/abc',
      SSEType: 'KMS',
    });
  });

  it('Class 2 — populated GSI is still surfaced (positive control)', async () => {
    mockSend.mockResolvedValueOnce({
      Table: {
        TableName: TABLE_NAME,
        TableArn: TABLE_ARN,
        GlobalSecondaryIndexes: [{ IndexName: 'gsi1' }],
      },
    });
    mockSend.mockResolvedValueOnce({ Tags: [] });

    const result = bagOf(await provider.readCurrentState(TABLE_NAME, 'L', 'AWS::DynamoDB::Table'));

    expect(result?.GlobalSecondaryIndexes).toEqual([{ IndexName: 'gsi1' }]);
    expect(result).not.toHaveProperty('LocalSecondaryIndexes');
  });

  it('round-trip on a tableless-of-everything observed (GSI/SSE/Stream all absent) is a no-op', async () => {
    mockSend.mockResolvedValueOnce({
      Table: {
        TableName: TABLE_NAME,
        TableArn: TABLE_ARN,
      },
    });
    mockSend.mockResolvedValueOnce({ Tags: [] });

    const observed = bagOf(await provider.readCurrentState(TABLE_NAME, 'L', 'AWS::DynamoDB::Table'));
    expect(observed).toBeDefined();

    vi.clearAllMocks();
    mockDescribeTable();

    await provider.update(
      'L',
      TABLE_NAME,
      'AWS::DynamoDB::Table',
      observed as Record<string, unknown>,
      observed as Record<string, unknown>
    );

    const tagMutations = mockSend.mock.calls.filter(
      (c) => c[0] instanceof TagResourceCommand || c[0] instanceof UntagResourceCommand
    );
    expect(tagMutations).toHaveLength(0);

    expect(mockSend.mock.calls[0]?.[0]).toBeInstanceOf(DescribeTableCommand);
    expect(
      mockSend.mock.calls.some((c) => c[0] instanceof ListTagsOfResourceCommand)
    ).toBe(false);
  });
});
