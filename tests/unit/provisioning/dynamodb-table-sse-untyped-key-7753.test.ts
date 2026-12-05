import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { CreateTableCommand, UpdateTableCommand } from '@aws-sdk/client-dynamodb';

/**
 * go-to-k/cdkd#7753 (maintainer decision). An `AWS::DynamoDB::Table` update
 * whose `SSESpecification` names a NEW `KMSMasterKeyId` without `SSEType`:
 * CloudFormation sends `{ Enabled: true }` alone and silently keeps the old
 * key (CloudTrail, us-east-1, 2026-12-05). cdkd refuses it on the template
 * path before any call; a rollback replay or `drift --revert` sends the key
 * with `SSEType: KMS`, so AWS lands on the key the record names.
 */


const { mockSend, warnSpy } = vi.hoisted(() => ({ mockSend: vi.fn(), warnSpy: vi.fn() }));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    dynamoDB: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

vi.mock('@aws-sdk/client-dynamodb', async () => {
  const actual = await vi.importActual<typeof import('@aws-sdk/client-dynamodb')>(
    '@aws-sdk/client-dynamodb'
  );
  return {
    ...actual,
    DynamoDBClient: vi.fn((cfg: { region?: string } | undefined) => ({
      send: mockSend,
      config: { region: () => Promise.resolve(cfg?.region ?? 'us-east-1') },
    })),
  };
});

vi.mock('@aws-sdk/client-application-auto-scaling', async () => {
  const actual = await vi.importActual<
    typeof import('@aws-sdk/client-application-auto-scaling')
  >('@aws-sdk/client-application-auto-scaling');
  return {
    ...actual,
    ApplicationAutoScalingClient: vi.fn(() => ({
      send: vi.fn().mockResolvedValue({ ScalableTargets: [], ScalingPolicies: [] }),
    })),
  };
});

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: warnSpy,
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn: warnSpy,
      error: vi.fn(),
    }),
  };
});


import { DynamoDBTableProvider } from '../../../src/provisioning/providers/dynamodb-table-provider.js';

const TB = 'AWS::DynamoDB::Table';
const K1 = 'arn:aws:kms:us-east-1:123456789012:key/11111111-2222-3333-4444-555555555555';
const K2 = 'arn:aws:kms:us-east-1:123456789012:key/99999999-2222-3333-4444-555555555555';

const props = (sse: Record<string, unknown>): Record<string, unknown> => ({
  TableName: 'tb',
  AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
  KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
  BillingMode: 'PAY_PER_REQUEST',
  SSESpecification: sse,
});
const sseSends = (): unknown[] =>
  mockSend.mock.calls
    .map((c) => c[0] as unknown)
    .filter((c): c is UpdateTableCommand => c instanceof UpdateTableCommand)
    .map((c) => c.input.SSESpecification)
    .filter((s) => s !== undefined);

beforeEach(() => {
  mockSend.mockReset();
  warnSpy.mockReset();
  mockSend.mockResolvedValue({
    Table: {
      TableName: 'tb',
      TableStatus: 'ACTIVE',
      SSEDescription: { Status: 'ENABLED', SSEType: 'KMS', KMSMasterKeyArn: K2 },
    },
  });
});

describe('Table SSE key change without SSEType (go-to-k/cdkd#7753)', () => {
  const typedK2 = props({ SSEEnabled: true, SSEType: 'KMS', KMSMasterKeyId: K2 });
  const untypedK1 = props({ SSEEnabled: true, KMSMasterKeyId: K1 });

  it('refuses it on the template path before any call, naming SSEType: KMS', async () => {
    await expect(
      new DynamoDBTableProvider().update('T', 'tb', TB, untypedK1, typedK2)
    ).rejects.toThrow(/names a new KMSMasterKeyId without SSEType.*Declare SSEType: KMS/);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('refuses a key added without SSEType where none was recorded', async () => {
    await expect(
      new DynamoDBTableProvider().update('T', 'tb', TB, untypedK1, props({ SSEEnabled: true }))
    ).rejects.toThrow(/without SSEType/);
  });

  it.each([{ replayingState: true }, { desiredFromAwsReadback: true }])(
    'on %o sends the recorded key with SSEType KMS',
    async (context) => {
      await new DynamoDBTableProvider().update('T', 'tb', TB, untypedK1, typedK2, context);
      expect(sseSends()).toEqual([{ Enabled: true, SSEType: 'KMS', KMSMasterKeyId: K1 }]);
    }
  );

  it('still applies a typed key change as declared', async () => {
    await new DynamoDBTableProvider().update(
      'T',
      'tb',
      TB,
      props({ SSEEnabled: true, SSEType: 'KMS', KMSMasterKeyId: K1 }),
      typedK2
    );
    expect(sseSends()).toEqual([{ Enabled: true, SSEType: 'KMS', KMSMasterKeyId: K1 }]);
  });

  it('does not refuse the same key re-spelled from its ARN to its bare key id', async () => {
    await expect(
      new DynamoDBTableProvider().update(
        'T',
        'tb',
        TB,
        props({ SSEEnabled: true, KMSMasterKeyId: K2.slice(K2.lastIndexOf('/') + 1) }),
        props({ SSEEnabled: true, KMSMasterKeyId: K2 })
      )
    ).resolves.toBeDefined();
    expect(sseSends()).toEqual([]);
  });

  it('refuses two key ARNs that share only the key id (another region or account)', async () => {
    await expect(
      new DynamoDBTableProvider().update(
        'T',
        'tb',
        TB,
        props({ SSEEnabled: true, KMSMasterKeyId: K2.replace('us-east-1', 'us-west-2') }),
        props({ SSEEnabled: true, KMSMasterKeyId: K2 })
      )
    ).rejects.toThrow(/without SSEType/);
  });

  it('does not refuse an untyped key the edit keeps, and sends it with SSEType KMS', async () => {
    mockSend.mockResolvedValue({
      Table: { TableName: 'tb', TableStatus: 'ACTIVE', SSEDescription: { Status: 'ENABLED', SSEType: 'KMS', KMSMasterKeyArn: K2 } },
    });
    await new DynamoDBTableProvider().update(
      'T',
      'tb',
      TB,
      props({ SSEEnabled: true, KMSMasterKeyId: 'alias/k' }),
      props({ SSEEnabled: 'true', KMSMasterKeyId: 'alias/k' })
    );
    expect(sseSends()).toEqual([{ Enabled: true, SSEType: 'KMS', KMSMasterKeyId: 'alias/k' }]);
  });

  it.each([
    [{ replayingState: true }, { Enabled: true, SSEType: 'KMS', KMSMasterKeyId: K1 }],
    [undefined, { Enabled: true, KMSMasterKeyId: K1 }],
  ])('a create with context %o sends %o', async (context, expected) => {
    mockSend.mockResolvedValue({ Table: { TableName: 'tb', TableStatus: 'ACTIVE' } });
    await new DynamoDBTableProvider()
      .create('T', TB, untypedK1, context as never)
      .catch(() => undefined);
    const create = mockSend.mock.calls
      .map((c) => c[0] as unknown)
      .find((c): c is CreateTableCommand => c instanceof CreateTableCommand);
    expect(create?.input.SSESpecification).toEqual(expected);
  });
});
