import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const { mockSend, childLogger } = vi.hoisted(() => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn((): unknown => childLogger),
  };
  return {
    mockSend: vi.fn(),
    childLogger,
  };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    dynamoDB: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

// CreateTable uses a dedicated client in the shared region; route that region to the shared mock.
vi.mock('@aws-sdk/client-dynamodb', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-dynamodb')>();
  const { getAwsClients } = await import('../../../src/utils/aws-clients.js');
  return {
    ...actual,
    DynamoDBClient: vi.fn((cfg: { region?: string } | undefined) =>
      cfg?.region === 'us-east-1' ? getAwsClients().dynamoDB : new actual.DynamoDBClient(cfg ?? {})
    ),
  };
});

// The provider builds its own Application Auto Scaling client, which the aws-clients mock misses;
// unmocked, it calls real AWS.
const autoScalingSend = vi.hoisted(() =>
  vi.fn(async (command: { constructor: { name: string } }) => {
    switch (command.constructor.name) {
      case 'DescribeScalableTargetsCommand':
        return { ScalableTargets: [] };
      case 'DescribeScalingPoliciesCommand':
        return { ScalingPolicies: [] };
      case 'RegisterScalableTargetCommand':
        return {
          ScalableTargetARN:
            'arn:aws:application-autoscaling:us-east-1:123456789012:scalable-target/1234',
        };
      case 'PutScalingPolicyCommand':
        return {
          PolicyARN:
            'arn:aws:autoscaling:us-east-1:123456789012:scalingPolicy:1234:resource/dynamodb/table/my-test-table-xxx:policyName/test',
          Alarms: [],
        };
      case 'DeleteScalingPolicyCommand':
      case 'DeregisterScalableTargetCommand':
        return {};
      default:
        throw new Error(
          `unmocked application-autoscaling command: ${command.constructor.name}`
        );
    }
  })
);

vi.mock('@aws-sdk/client-application-auto-scaling', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@aws-sdk/client-application-auto-scaling')>();
  return {
    ...actual,
    ApplicationAutoScalingClient: vi.fn(() => ({ send: autoScalingSend, destroy: vi.fn() })),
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

import { DynamoDBGlobalTableProvider } from '../../../src/provisioning/providers/dynamodb-globaltable-provider.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';

const RESOURCE_TYPE = 'AWS::DynamoDB::GlobalTable';
const TABLE_NAME = 'my-test-table-xxx';

describe('DynamoDBGlobalTableProvider malformed BillingMode (issue #1513)', () => {
  let provider: DynamoDBGlobalTableProvider;

  beforeEach(() => {
    mockSend.mockReset();
    childLogger.warn.mockReset();
    provider = new DynamoDBGlobalTableProvider();
  });

  const baseProps = {
    TableName: TABLE_NAME,
    KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
    AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
    Replicas: [{ Region: 'us-east-1' }],
  };

  const activeTable = () =>
    mockSend.mockResolvedValue({ Table: { TableName: TABLE_NAME, TableStatus: 'ACTIVE' } });

  const createCommandNames = () => mockSend.mock.calls.map((c) => c[0].constructor.name);

  it.each([
    ['null', null, 'null'],
    ['a blank string', '', 'a blank string'],
    ['a number', 5, 'a number'],
    [
      'an unresolved intrinsic',
      { Ref: 'Unresolved' },
      'an unresolved Ref intrinsic — nothing substituted it before this call',
    ],
    ['an object', { Nested: 'value' }, 'an object'],
    ['an array', ['PROVISIONED'], 'an array'],
  ])(
    'refuses %s on create instead of silently deploying an on-demand table',
    async (_label, value, described) => {
      activeTable();

      await expect(
        provider.create('MyTable', RESOURCE_TYPE, { ...baseProps, BillingMode: value })
      ).rejects.toThrow(
        new RegExp(
          `AWS::DynamoDB::GlobalTable BillingMode must be a non-empty string \\(got ${described}\\)`
        )
      );

      expect(createCommandNames()).not.toContain('CreateTableCommand');
    }
  );

  it('surfaces the create refusal as a ProvisioningError, not a bare Error', async () => {
    activeTable();
    const err = await provider
      .create('MyTable', RESOURCE_TYPE, { ...baseProps, BillingMode: null })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProvisioningError);
    expect(err).toMatchObject({ resourceType: RESOURCE_TYPE, logicalId: 'MyTable' });
  });

  it('names the field and the way out in the message', async () => {
    activeTable();
    await expect(
      provider.create('MyTable', RESOURCE_TYPE, { ...baseProps, BillingMode: null })
    ).rejects.toThrow(/Omit the field entirely to use the default \(PAY_PER_REQUEST\)/);
  });

  it('still defaults an ABSENT BillingMode to PAY_PER_REQUEST', async () => {
    activeTable();

    await provider.create('MyTable', RESOURCE_TYPE, { ...baseProps });

    const createCall = mockSend.mock.calls.find(
      (c) => c[0].constructor.name === 'CreateTableCommand'
    );
    expect(createCall?.[0].input.BillingMode).toBe('PAY_PER_REQUEST');
  });

  it('passes an explicit PROVISIONED through unchanged', async () => {
    activeTable();

    await provider.create('MyTable', RESOURCE_TYPE, {
      ...baseProps,
      BillingMode: 'PROVISIONED',
      WriteProvisionedThroughputSettings: {
        WriteCapacityAutoScalingSettings: { MinCapacity: 1, MaxCapacity: 1 },
      },
      Replicas: [
        {
          Region: 'us-east-1',
          ReadProvisionedThroughputSettings: {
            ReadCapacityAutoScalingSettings: { MinCapacity: 1, MaxCapacity: 1 },
          },
        },
      ],
    });

    const createCall = mockSend.mock.calls.find(
      (c) => c[0].constructor.name === 'CreateTableCommand'
    );
    expect(createCall?.[0].input.BillingMode).toBe('PROVISIONED');
    expect(createCall?.[0].input.ProvisionedThroughput).toBeDefined();
  });

  it('WARNS instead of throwing when the create is a state replay', async () => {
    activeTable();

    await expect(
      provider.create(
        'MyTable',
        RESOURCE_TYPE,
        { ...baseProps, BillingMode: null },
        { replayingState: true }
      )
    ).resolves.toBeDefined();

    const createCall = mockSend.mock.calls.find(
      (c) => c[0].constructor.name === 'CreateTableCommand'
    );
    expect(createCall?.[0].input.BillingMode).toBe('PAY_PER_REQUEST');
    expect(childLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('AWS::DynamoDB::GlobalTable BillingMode must be a non-empty string')
    );
  });

  it('keeps the refusal when the context is present but carries no replay flag', async () => {
    activeTable();

    await expect(
      provider.create('MyTable', RESOURCE_TYPE, { ...baseProps, BillingMode: null }, {})
    ).rejects.toThrow(/AWS::DynamoDB::GlobalTable BillingMode must be a non-empty string/);
  });

  it('passes a non-canonical enum spelling through, by design', async () => {
    activeTable();

    await provider.create('MyTable', RESOURCE_TYPE, {
      ...baseProps,
      BillingMode: 'provisioned',
    });

    const createCall = mockSend.mock.calls.find(
      (c) => c[0].constructor.name === 'CreateTableCommand'
    );
    expect(createCall?.[0].input.BillingMode).toBe('provisioned');
  });

  it('keeps the refusal on an ordinary template-path create that passes a context', async () => {
    activeTable();

    await expect(
      provider.create(
        'MyTable',
        RESOURCE_TYPE,
        { ...baseProps, BillingMode: null },
        { replayingState: false }
      )
    ).rejects.toThrow(/AWS::DynamoDB::GlobalTable BillingMode must be a non-empty string/);
  });

  it('WARNS and falls back on update rather than stranding a rollback replay', async () => {
    activeTable();

    await expect(
      provider.update(
        'MyTable',
        TABLE_NAME,
        RESOURCE_TYPE,
        { ...baseProps, BillingMode: null },
        { ...baseProps, BillingMode: 'PAY_PER_REQUEST' },
        { replayingState: true }
      )
    ).resolves.toBeDefined();

    expect(childLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('AWS::DynamoDB::GlobalTable BillingMode must be a non-empty string')
    );
  });

  it('leaves the PREVIOUS side unguarded, so a malformed state record still deploys', async () => {
    activeTable();

    await expect(
      provider.update(
        'MyTable',
        TABLE_NAME,
        RESOURCE_TYPE,
        { ...baseProps, BillingMode: 'PAY_PER_REQUEST' },
        { ...baseProps, BillingMode: null }
      )
    ).resolves.toBeDefined();

    expect(childLogger.warn).not.toHaveBeenCalledWith(
      expect.stringContaining('AWS::DynamoDB::GlobalTable BillingMode')
    );
  });

  it('an UNUSABLE desired value must NOT flip a live PROVISIONED table to on-demand', async () => {
    activeTable();

    await provider.update(
      'MyTable',
      TABLE_NAME,
      RESOURCE_TYPE,
      { ...baseProps, BillingMode: null },
      { ...baseProps, BillingMode: 'PROVISIONED' },
      { replayingState: true }
    );

    const billingUpdates = mockSend.mock.calls
      .filter((c) => c[0].constructor.name === 'UpdateTableCommand')
      .filter((c) => c[0].input.BillingMode !== undefined);
    expect(billingUpdates).toHaveLength(0);

    expect(childLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('The mode this update compared against (PROVISIONED) is kept')
    );
  });

  it('an ABSENT desired value keeps the live mode, as CloudFormation does (#7538)', async () => {
    activeTable();

    await provider.update('MyTable', TABLE_NAME, RESOURCE_TYPE, { ...baseProps }, {
      ...baseProps,
      BillingMode: 'PROVISIONED',
    });

    const billingUpdates = mockSend.mock.calls
      .filter((c) => c[0].constructor.name === 'UpdateTableCommand')
      .filter((c) => c[0].input.BillingMode !== undefined);
    expect(billingUpdates).toHaveLength(0);
  });

  it('does not warn on a well-formed update', async () => {
    activeTable();

    await provider.update(
      'MyTable',
      TABLE_NAME,
      RESOURCE_TYPE,
      { ...baseProps, BillingMode: 'PAY_PER_REQUEST' },
      { ...baseProps, BillingMode: 'PAY_PER_REQUEST' }
    );

    expect(childLogger.warn).not.toHaveBeenCalledWith(
      expect.stringContaining('AWS::DynamoDB::GlobalTable BillingMode')
    );
  });
});
