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
import type { ProvisioningError } from '../../../src/utils/error-handler.js';

const RESOURCE_TYPE = 'AWS::DynamoDB::Table';
const TABLE_NAME = 'ceiling-mode-table';
const TABLE_ARN = `arn:aws:dynamodb:us-east-1:123:table/${TABLE_NAME}`;

const KEY_SCHEMA = [{ AttributeName: 'pk', KeyType: 'HASH' }];
const ATTRS = [
  { AttributeName: 'pk', AttributeType: 'S' },
  { AttributeName: 'gsipk', AttributeType: 'S' },
];
const GSI_BASE = {
  IndexName: 'gsi1',
  KeySchema: [{ AttributeName: 'gsipk', KeyType: 'HASH' }],
  Projection: { ProjectionType: 'ALL' },
};
const CEILING = { MaxReadRequestUnits: 10, MaxWriteRequestUnits: 5 };

/**
 * DynamoDB omits `BillingModeSummary` for a table created without an explicit mode; such a table
 * is PROVISIONED.
 */
function primeDescribe(live: 'PROVISIONED' | 'PAY_PER_REQUEST' | 'no-summary'): void {
  mockSend.mockResolvedValue({
    Table: {
      TableName: TABLE_NAME,
      TableArn: TABLE_ARN,
      TableStatus: 'ACTIVE',
      GlobalSecondaryIndexes: [{ IndexName: 'gsi1', IndexStatus: 'ACTIVE' }],
      ...(live === 'no-summary' ? {} : { BillingModeSummary: { BillingMode: live } }),
    },
  });
}

function updateInputs(): Array<Record<string, unknown>> {
  return mockSend.mock.calls
    .filter((c) => c[0] instanceof UpdateTableCommand)
    .map((c) => (c[0] as UpdateTableCommand).input as unknown as Record<string, unknown>);
}

describe('AWS::DynamoDB::Table: per-GSI OnDemandThroughput vs the billing mode (issue #3392)', () => {
  let provider: DynamoDBTableProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new DynamoDBTableProvider();
  });

  it('REFUSES a flip INTO PROVISIONED while a GSI still declares OnDemandThroughput', async () => {
    primeDescribe('PAY_PER_REQUEST');

    await expect(
      provider.update(
        'MyTable',
        TABLE_NAME,
        RESOURCE_TYPE,
        {
          KeySchema: KEY_SCHEMA,
          AttributeDefinitions: ATTRS,
          BillingMode: 'PROVISIONED',
          ProvisionedThroughput: { ReadCapacityUnits: 3, WriteCapacityUnits: 4 },
          GlobalSecondaryIndexes: [{ ...GSI_BASE, OnDemandThroughput: CEILING }],
        },
        {
          KeySchema: KEY_SCHEMA,
          AttributeDefinitions: ATTRS,
          BillingMode: 'PAY_PER_REQUEST',
          GlobalSecondaryIndexes: [GSI_BASE],
        }
      )
    ).rejects.toThrow(/gsi1 declare OnDemandThroughput/);

    expect(updateInputs()).toHaveLength(0);
  });

  it('REFUSES on a steady PROVISIONED table with no BillingMode change at all', async () => {
    primeDescribe('PROVISIONED');

    await expect(
      provider.update(
        'MyTable',
        TABLE_NAME,
        RESOURCE_TYPE,
        {
          KeySchema: KEY_SCHEMA,
          AttributeDefinitions: ATTRS,
          BillingMode: 'PROVISIONED',
          GlobalSecondaryIndexes: [{ ...GSI_BASE, OnDemandThroughput: CEILING }],
        },
        {
          KeySchema: KEY_SCHEMA,
          AttributeDefinitions: ATTRS,
          BillingMode: 'PROVISIONED',
          GlobalSecondaryIndexes: [{ ...GSI_BASE, OnDemandThroughput: { MaxReadRequestUnits: 9 } }],
        }
      )
    ).rejects.toThrow(/billing mode is PROVISIONED/);

    expect(updateInputs()).toHaveLength(0);
  });

  it('says WHICH of the two refusal shapes fired, and what was left untouched', async () => {
    primeDescribe('PROVISIONED');
    const steady = await provider
      .update(
        'MyTable',
        TABLE_NAME,
        RESOURCE_TYPE,
        {
          KeySchema: KEY_SCHEMA,
          AttributeDefinitions: ATTRS,
          GlobalSecondaryIndexes: [{ ...GSI_BASE, OnDemandThroughput: CEILING }],
        },
        { KeySchema: KEY_SCHEMA, AttributeDefinitions: ATTRS }
      )
      .catch((error: unknown) => (error as Error).message);
    expect(steady).toContain('already PROVISIONED in AWS and this update sends no BillingMode');
    expect(steady).toContain('No BillingMode flip and no index change were applied.');
    expect(steady).not.toContain('Nothing was applied');

    vi.clearAllMocks();
    primeDescribe('PAY_PER_REQUEST');
    const flip = await provider
      .update(
        'MyTable',
        TABLE_NAME,
        RESOURCE_TYPE,
        {
          KeySchema: KEY_SCHEMA,
          AttributeDefinitions: ATTRS,
          BillingMode: 'PROVISIONED',
          ProvisionedThroughput: { ReadCapacityUnits: 3, WriteCapacityUnits: 4 },
          GlobalSecondaryIndexes: [{ ...GSI_BASE, OnDemandThroughput: CEILING }],
        },
        {
          KeySchema: KEY_SCHEMA,
          AttributeDefinitions: ATTRS,
          BillingMode: 'PAY_PER_REQUEST',
          GlobalSecondaryIndexes: [GSI_BASE],
        }
      )
      .catch((error: unknown) => (error as Error).message);
    expect(flip).not.toContain('already PROVISIONED in AWS');
  });

  it('renders an UNNAMEABLE index name rather than handing it to the masker', async () => {
    primeDescribe('PROVISIONED');
    const message = await provider
      .update(
        'MyTable',
        TABLE_NAME,
        RESOURCE_TYPE,
        {
          KeySchema: KEY_SCHEMA,
          AttributeDefinitions: ATTRS,
          GlobalSecondaryIndexes: [{ ...GSI_BASE, IndexName: 2024, OnDemandThroughput: CEILING }],
        },
        { KeySchema: KEY_SCHEMA, AttributeDefinitions: ATTRS },
        // The masker must really call `String.replace` (throws on a number), not be the identity.
        { maskSecrets: (text: string) => text.replace(/s3cr3t/g, '<redacted>') }
      )
      .catch((error: unknown) => (error as Error).message);
    expect(message).toContain('<unnamed>');
    expect(message).not.toContain('2024');
  });

  it('REFUSES when the RECORD and the template both say PAY_PER_REQUEST but AWS is PROVISIONED', async () => {
    primeDescribe('PROVISIONED');

    await expect(
      provider.update(
        'MyTable',
        TABLE_NAME,
        RESOURCE_TYPE,
        {
          KeySchema: KEY_SCHEMA,
          AttributeDefinitions: ATTRS,
          BillingMode: 'PAY_PER_REQUEST',
          GlobalSecondaryIndexes: [{ ...GSI_BASE, OnDemandThroughput: CEILING }],
        },
        {
          KeySchema: KEY_SCHEMA,
          AttributeDefinitions: ATTRS,
          BillingMode: 'PAY_PER_REQUEST',
          GlobalSecondaryIndexes: [GSI_BASE],
        }
      )
    ).rejects.toThrow(/billing mode is PROVISIONED/);

    expect(updateInputs()).toHaveLength(0);
  });

  it('ALLOWS a flip INTO PAY_PER_REQUEST that adds a per-GSI ceiling', async () => {
    primeDescribe('PROVISIONED');

    await provider.update(
      'MyTable',
      TABLE_NAME,
      RESOURCE_TYPE,
      {
        KeySchema: KEY_SCHEMA,
        AttributeDefinitions: ATTRS,
        BillingMode: 'PAY_PER_REQUEST',
        GlobalSecondaryIndexes: [{ ...GSI_BASE, OnDemandThroughput: CEILING }],
      },
      {
        KeySchema: KEY_SCHEMA,
        AttributeDefinitions: ATTRS,
        BillingMode: 'PROVISIONED',
        ProvisionedThroughput: { ReadCapacityUnits: 3, WriteCapacityUnits: 4 },
        GlobalSecondaryIndexes: [GSI_BASE],
      }
    );

    const ceilingOps = updateInputs().filter((input) =>
      (
        (input['GlobalSecondaryIndexUpdates'] ?? []) as Array<{
          Update?: { OnDemandThroughput?: unknown };
        }>
      ).some((op) => op.Update?.OnDemandThroughput !== undefined)
    );
    expect(ceilingOps).toHaveLength(1);
  });

  it('ALLOWS a per-GSI ceiling on a live on-demand table whose template omits BillingMode', async () => {
    primeDescribe('PAY_PER_REQUEST');

    await provider.update(
      'MyTable',
      TABLE_NAME,
      RESOURCE_TYPE,
      {
        KeySchema: KEY_SCHEMA,
        AttributeDefinitions: ATTRS,
        GlobalSecondaryIndexes: [{ ...GSI_BASE, OnDemandThroughput: CEILING }],
      },
      {
        KeySchema: KEY_SCHEMA,
        AttributeDefinitions: ATTRS,
        GlobalSecondaryIndexes: [GSI_BASE],
      }
    );

    const ceilingOps = updateInputs().filter((input) =>
      (
        (input['GlobalSecondaryIndexUpdates'] ?? []) as Array<{
          Update?: { OnDemandThroughput?: unknown };
        }>
      ).some((op) => op.Update?.OnDemandThroughput !== undefined)
    );
    expect(ceilingOps).toHaveLength(1);
  });

  it('REFUSES on a table with NO BillingModeSummary, the spelling a real PROVISIONED table produces', async () => {
    primeDescribe('no-summary');

    await expect(
      provider.update(
        'MyTable',
        TABLE_NAME,
        RESOURCE_TYPE,
        {
          KeySchema: KEY_SCHEMA,
          AttributeDefinitions: ATTRS,
          GlobalSecondaryIndexes: [{ ...GSI_BASE, OnDemandThroughput: CEILING }],
        },
        {
          KeySchema: KEY_SCHEMA,
          AttributeDefinitions: ATTRS,
          GlobalSecondaryIndexes: [GSI_BASE],
        }
      )
    ).rejects.toThrow(/billing mode is PROVISIONED/);

    expect(updateInputs()).toHaveLength(0);
  });

  it('names EVERY offending index, and masks the index name', async () => {
    primeDescribe('PROVISIONED');
    const SECRET_NAME = 'gsi-super-secret-name';
    const maskSecrets = (text: string): string => text.split(SECRET_NAME).join('***');

    // Not `.rejects.not.toThrow()`: a negated throw matcher also passes for a promise that
    // resolves.
    let message: string | undefined;
    try {
      await provider.update(
        'MyTable',
        TABLE_NAME,
        RESOURCE_TYPE,
        {
          KeySchema: KEY_SCHEMA,
          AttributeDefinitions: ATTRS,
          GlobalSecondaryIndexes: [
            { ...GSI_BASE, IndexName: SECRET_NAME, OnDemandThroughput: CEILING },
            { ...GSI_BASE, IndexName: 'gsi2', OnDemandThroughput: CEILING },
          ],
        },
        { KeySchema: KEY_SCHEMA, AttributeDefinitions: ATTRS },
        { maskSecrets }
      );
    } catch (error) {
      message = (error as Error).message;
    }

    expect(message).toMatch(/\*\*\*, gsi2/);
    expect(message).not.toContain(SECRET_NAME);
  });

  it('reports the refusal with resourceType and logicalId the right way round', async () => {
    primeDescribe('PROVISIONED');

    const perIndex = await provider
      .update(
        'MyTable',
        TABLE_NAME,
        RESOURCE_TYPE,
        {
          KeySchema: KEY_SCHEMA,
          AttributeDefinitions: ATTRS,
          GlobalSecondaryIndexes: [{ ...GSI_BASE, OnDemandThroughput: CEILING }],
        },
        { KeySchema: KEY_SCHEMA, AttributeDefinitions: ATTRS }
      )
      .catch((error: unknown) => error as ProvisioningError);
    expect(perIndex).toMatchObject({
      resourceType: RESOURCE_TYPE,
      logicalId: 'MyTable',
      physicalId: TABLE_NAME,
    });

    vi.clearAllMocks();
    primeDescribe('PAY_PER_REQUEST');
    const tableLevel = await provider
      .update(
        'MyTable',
        TABLE_NAME,
        RESOURCE_TYPE,
        {
          KeySchema: KEY_SCHEMA,
          AttributeDefinitions: ATTRS,
          BillingMode: 'PROVISIONED',
          ProvisionedThroughput: { ReadCapacityUnits: 3, WriteCapacityUnits: 4 },
          OnDemandThroughput: CEILING,
        },
        { KeySchema: KEY_SCHEMA, AttributeDefinitions: ATTRS, BillingMode: 'PAY_PER_REQUEST' }
      )
      .catch((error: unknown) => error as ProvisioningError);
    expect(tableLevel).toMatchObject({ resourceType: RESOURCE_TYPE, logicalId: 'MyTable' });
  });

  it('DOWNGRADES for `drift --revert` too, whose bag is an AWS readback (go-to-k/cdkd#3401 finding 3)', async () => {
    primeDescribe('PROVISIONED');

    await provider.update(
      'MyTable',
      TABLE_NAME,
      RESOURCE_TYPE,
      {
        KeySchema: KEY_SCHEMA,
        AttributeDefinitions: ATTRS,
        GlobalSecondaryIndexes: [{ ...GSI_BASE, OnDemandThroughput: CEILING }],
      },
      { KeySchema: KEY_SCHEMA, AttributeDefinitions: ATTRS },
      { desiredFromAwsReadback: true }
    );

    const warned = childLogger.warn.mock.calls
      .map((c) => String(c[0]))
      .filter((m) => m.includes('declare OnDemandThroughput'));
    expect(warned).toHaveLength(1);
    expect(warned[0]).toMatch(/did not come from the template/);
  });

  it('still THROWS for the deploy engine, which sets neither flag', async () => {
    primeDescribe('PROVISIONED');

    await expect(
      provider.update(
        'MyTable',
        TABLE_NAME,
        RESOURCE_TYPE,
        {
          KeySchema: KEY_SCHEMA,
          AttributeDefinitions: ATTRS,
          GlobalSecondaryIndexes: [{ ...GSI_BASE, OnDemandThroughput: CEILING }],
        },
        { KeySchema: KEY_SCHEMA, AttributeDefinitions: ATTRS },
        { maskSecrets: (text: string) => text }
      )
    ).rejects.toThrow(/billing mode is PROVISIONED/);
  });

  it('DOWNGRADES to a warning when the desired bag is a replayed state record', async () => {
    primeDescribe('PROVISIONED');

    await provider.update(
      'MyTable',
      TABLE_NAME,
      RESOURCE_TYPE,
      {
        KeySchema: KEY_SCHEMA,
        AttributeDefinitions: ATTRS,
        GlobalSecondaryIndexes: [{ ...GSI_BASE, OnDemandThroughput: CEILING }],
      },
      { KeySchema: KEY_SCHEMA, AttributeDefinitions: ATTRS },
      { replayingState: true }
    );

    const warned = childLogger.warn.mock.calls
      .map((c) => String(c[0]))
      .filter((m) => m.includes('declare OnDemandThroughput'));
    expect(warned).toHaveLength(1);
    expect(warned[0]).toMatch(/did not come from the template/);
  });
});
