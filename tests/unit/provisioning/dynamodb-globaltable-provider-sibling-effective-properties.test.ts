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

// CreateTable uses a dedicated client in the shared client's region; route it to the shared mock.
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

const RESOURCE_TYPE = 'AWS::DynamoDB::GlobalTable';
const TABLE_NAME = 'my-sibling-table-xxx';

const baseProps = {
  TableName: TABLE_NAME,
  KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
  AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
  BillingMode: 'PAY_PER_REQUEST',
  Replicas: [{ Region: 'us-east-1' }],
};

const VALID_GSI = [
  {
    IndexName: 'byThing',
    KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
    Projection: { ProjectionType: 'ALL' },
  },
];

describe('DynamoDBGlobalTableProvider sibling effectiveProperties arms (issue #1683)', () => {
  let provider: DynamoDBGlobalTableProvider;

  beforeEach(() => {
    mockSend.mockReset();
    childLogger.warn.mockReset();
    childLogger.info.mockReset();
    mockSend.mockResolvedValue({
      Table: {
        TableName: TABLE_NAME,
        TableStatus: 'ACTIVE',
        TableArn: `arn:aws:dynamodb:us-east-1:0:table/${TABLE_NAME}`,
        BillingModeSummary: { BillingMode: 'PAY_PER_REQUEST' },
        // Both replicas must report ACTIVE, or multi-replica creates sit in the replica-settle
        // poll.
        Replicas: [
          { RegionName: 'us-east-1', ReplicaStatus: 'ACTIVE' },
          { RegionName: 'eu-west-1', ReplicaStatus: 'ACTIVE' },
        ],
        GlobalSecondaryIndexes: [{ IndexName: 'byThing', IndexStatus: 'ACTIVE' }],
      },
    });
    provider = new DynamoDBGlobalTableProvider();
  });

  const createInput = (): Record<string, unknown> =>
    mockSend.mock.calls.find((c) => c[0].constructor.name === 'CreateTableCommand')?.[0]
      .input as Record<string, unknown>;

  /**
   * The default mock's PAY_PER_REQUEST equals the create-path fallback, so it cannot tell a live
   * reading from the default.
   */
  const provisionedTableResponse = (): Record<string, unknown> => ({
    Table: {
      TableName: TABLE_NAME,
      TableStatus: 'ACTIVE',
      TableArn: `arn:aws:dynamodb:us-east-1:0:table/${TABLE_NAME}`,
      BillingModeSummary: { BillingMode: 'PROVISIONED' },
      Replicas: [{ RegionName: 'us-east-1', ReplicaStatus: 'ACTIVE' }],
    },
  });

  const updateInputs = (): Array<Record<string, unknown>> =>
    mockSend.mock.calls
      .filter((c) => c[0].constructor.name === 'UpdateTableCommand')
      .map((c) => c[0].input as Record<string, unknown>);

  it('records the SUBSTITUTED BillingMode on a replay create', async () => {
    const desired = { ...baseProps, BillingMode: '' };

    const result = await provider.create('MyTable', RESOURCE_TYPE, desired, {
      replayingState: true,
    });

    expect(createInput()['BillingMode']).toBe('PAY_PER_REQUEST');
    expect(result.effectiveProperties?.['BillingMode']).toBe('PAY_PER_REQUEST');
    expect(childLogger.warn).not.toHaveBeenCalledWith(
      expect.stringContaining('declares no usable BillingMode')
    );
    expect(result.effectiveProperties).toEqual({ ...desired, BillingMode: 'PAY_PER_REQUEST' });
    expect(childLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('AWS::DynamoDB::GlobalTable BillingMode')
    );
  });

  it.each([
    ['null', null],
    ['a blank string', '  '],
    ['an array', []],
    ['an unresolved intrinsic', { Ref: 'SomeParam' }],
  ])('records the substitution when BillingMode is %s', async (_label, billingMode) => {
    const result = await provider.create(
      'MyTable',
      RESOURCE_TYPE,
      { ...baseProps, BillingMode: billingMode },
      { replayingState: true }
    );

    expect(result.effectiveProperties?.['BillingMode']).toBe('PAY_PER_REQUEST');
  });

  it('answers with NO effectiveProperties for a VALID BillingMode on a replay create', async () => {
    const result = await provider.create(
      'MyTable',
      RESOURCE_TYPE,
      { ...baseProps, BillingMode: 'PAY_PER_REQUEST' },
      { replayingState: true }
    );

    expect(result.effectiveProperties).toBeUndefined();
  });

  it('keeps the template-path BillingMode REFUSAL rather than substituting and recording', async () => {
    await expect(
      provider.create('MyTable', RESOURCE_TYPE, { ...baseProps, BillingMode: '' })
    ).rejects.toThrow(/AWS::DynamoDB::GlobalTable BillingMode/);
    expect(mockSend.mock.calls.map((c) => c[0].constructor.name)).not.toContain(
      'CreateTableCommand'
    );
  });

  it('answers with NO effectiveProperties when the template DECLARES the stream', async () => {
    const result = await provider.create('MyTable', RESOURCE_TYPE, {
      ...baseProps,
      Replicas: [{ Region: 'us-east-1' }, { Region: 'eu-west-1' }],
      StreamSpecification: { StreamViewType: 'NEW_AND_OLD_IMAGES' },
    });

    expect(result.effectiveProperties).toBeUndefined();
  });

  it('answers with NO effectiveProperties for a single LOCAL replica and no stream', async () => {
    const result = await provider.create('MyTable', RESOURCE_TYPE, baseProps);

    expect(createInput()['StreamSpecification']).toBeUndefined();
    expect(result.effectiveProperties).toBeUndefined();
  });

  it('ANNOUNCES an ABSENT BillingMode on a replay create, but stays silent on a template create', async () => {
    const absent: Record<string, unknown> = { ...baseProps };
    delete absent['BillingMode'];

    await provider.create('MyTable', RESOURCE_TYPE, absent, { replayingState: true });
    expect(childLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('declares no usable BillingMode')
    );

    childLogger.warn.mockReset();
    await provider.create('MyTable', RESOURCE_TYPE, {
      ...absent,
      WriteProvisionedThroughputSettings: { WriteCapacityUnits: 5 },
      Replicas: [
        { Region: 'us-east-1', ReadProvisionedThroughputSettings: { ReadCapacityUnits: 5 } },
      ],
    });
    expect(childLogger.warn).not.toHaveBeenCalledWith(
      expect.stringContaining('declares no usable BillingMode')
    );
  });

  it('STRIPS the PROVISIONED-only capacity blocks the substitution never sent (issue #1726)', async () => {
    const throughput = { WriteCapacityUnits: 5 };
    const desired = {
      ...baseProps,
      BillingMode: '',
      WriteProvisionedThroughputSettings: throughput,
    };

    const result = await provider.create('MyTable', RESOURCE_TYPE, desired, {
      replayingState: true,
      restoredObservedProperties: { BillingMode: 'PAY_PER_REQUEST' },
    });

    expect(createInput()['ProvisionedThroughput']).toBeUndefined();
    expect('WriteProvisionedThroughputSettings' in result.effectiveProperties!).toBe(false);
    expect(result.effectiveProperties?.['BillingMode']).toBe('PAY_PER_REQUEST');
  });

  it('COMPOSES the two REPLAY-CREATE arms rather than letting one erase the other', async () => {
    const desired = {
      ...baseProps,
      BillingMode: '',
      StreamSpecification: '',
      Replicas: [{ Region: 'us-east-1' }, { Region: 'eu-west-1' }],
    };

    const result = await provider.create('MyTable', RESOURCE_TYPE, desired, {
      replayingState: true,
    });

    expect(result.effectiveProperties?.['BillingMode']).toBe('PAY_PER_REQUEST');
    expect(result.effectiveProperties?.['StreamSpecification']).toEqual({
      StreamViewType: 'NEW_AND_OLD_IMAGES',
    });
  });

  it('COMPOSES all THREE UPDATE-path arms rather than letting one erase another', async () => {
    const desired = {
      ...baseProps,
      BillingMode: '',
      StreamSpecification: '',
      GlobalSecondaryIndexes: 'oops-not-an-array',
    };
    const previousStream = { StreamViewType: 'KEYS_ONLY' };

    const result = await provider.update('MyTable', TABLE_NAME, RESOURCE_TYPE, desired, {
      ...baseProps,
      BillingMode: 'PROVISIONED',
      StreamSpecification: previousStream,
      GlobalSecondaryIndexes: VALID_GSI,
    }, { replayingState: true });

    expect(result.effectiveProperties).toEqual({
      ...desired,
      BillingMode: 'PROVISIONED',
      StreamSpecification: previousStream,
      GlobalSecondaryIndexes: VALID_GSI,
    });
  });

  it('records the PREVIOUS BillingMode when an unusable desired value suppresses the flip', async () => {
    const desired = { ...baseProps, BillingMode: '' };

    const result = await provider.update('MyTable', TABLE_NAME, RESOURCE_TYPE, desired, {
      ...baseProps,
      BillingMode: 'PROVISIONED',
    }, { replayingState: true });

    expect(updateInputs().some((i) => i['BillingMode'] === 'PAY_PER_REQUEST')).toBe(false);
    expect(result.effectiveProperties?.['BillingMode']).toBe('PROVISIONED');
    expect(result.effectiveProperties).toEqual({ ...desired, BillingMode: 'PROVISIONED' });
    // The integ test greps the logicalId prefix and this phrase; match both on one call.
    expect(childLogger.warn).toHaveBeenCalledWith(
      expect.stringMatching(
        /AWS::DynamoDB::GlobalTable MyTable: .*BillingMode.*\(PROVISIONED\) is kept for this update/s
      )
    );
  });

  it('DROPS the key when the recorded previous is ABSENT', async () => {
    mockSend.mockReset();
    mockSend.mockResolvedValue(provisionedTableResponse());
    const previous: Record<string, unknown> = { ...baseProps };
    delete previous['BillingMode'];

    const result = await provider.update(
      'MyTable',
      TABLE_NAME,
      RESOURCE_TYPE,
      { ...baseProps, BillingMode: '' },
      previous,
      { replayingState: true }
    );

    expect(result.effectiveProperties).toBeDefined();
    expect('BillingMode' in (result.effectiveProperties ?? {})).toBe(false);
  });

  it.each([
    ['blank', ''],
    ['null', null],
    // Not ['PROVISIONED']: it stringifies to the live mode and could pass vacuously.
    ['an array', ['PAY_PER_REQUEST']],
  ])(
    'RESTORES the live mode when the recorded previous is %s (present but UNUSABLE)',
    async (_label, previousMode) => {
      mockSend.mockReset();
      mockSend.mockResolvedValue(provisionedTableResponse());

      const result = await provider.update(
        'MyTable',
        TABLE_NAME,
        RESOURCE_TYPE,
        { ...baseProps, BillingMode: '' },
        { ...baseProps, BillingMode: previousMode },
        { replayingState: true }
      );

      expect(result.effectiveProperties?.['BillingMode']).toBe('PROVISIONED');
    }
  );

  it('does NOT overwrite a recorded mode that AWS has drifted away from', async () => {
    const result = await provider.update(
      'MyTable',
      TABLE_NAME,
      RESOURCE_TYPE,
      { ...baseProps, BillingMode: '' },
      { ...baseProps, BillingMode: 'PROVISIONED' },
      { replayingState: true }
    );

    expect(result.effectiveProperties?.['BillingMode']).toBe('PROVISIONED');
  });

  it('answers with NO effectiveProperties for a VALID BillingMode on the update path', async () => {
    const result = await provider.update(
      'MyTable',
      TABLE_NAME,
      RESOURCE_TYPE,
      { ...baseProps, BillingMode: 'PAY_PER_REQUEST' },
      { ...baseProps, BillingMode: 'PAY_PER_REQUEST' }
    );

    expect(result.effectiveProperties).toBeUndefined();
  });

  it('records the PREVIOUS GlobalSecondaryIndexes when the update SUPPRESSES the diff', async () => {
    const desired = { ...baseProps, GlobalSecondaryIndexes: 'oops-not-an-array' };

    const result = await provider.update('MyTable', TABLE_NAME, RESOURCE_TYPE, desired, {
      ...baseProps,
      GlobalSecondaryIndexes: VALID_GSI,
    }, { replayingState: true });

    expect(result.effectiveProperties?.['GlobalSecondaryIndexes']).toEqual(VALID_GSI);
    expect(result.effectiveProperties).toEqual({
      ...desired,
      GlobalSecondaryIndexes: VALID_GSI,
    });

    expect(updateInputs().some((i) => 'GlobalSecondaryIndexUpdates' in i)).toBe(false);

    expect(childLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('GlobalSecondaryIndexes')
    );
  });

  it('COPIES the previous index list rather than aliasing the previous bag', async () => {
    const previousIndexes = [...VALID_GSI];

    const result = await provider.update(
      'MyTable',
      TABLE_NAME,
      RESOURCE_TYPE,
      { ...baseProps, GlobalSecondaryIndexes: 'oops-not-an-array' },
      { ...baseProps, GlobalSecondaryIndexes: previousIndexes },
      { replayingState: true }
    );

    expect(result.effectiveProperties?.['GlobalSecondaryIndexes']).toEqual(previousIndexes);
    expect(result.effectiveProperties?.['GlobalSecondaryIndexes']).not.toBe(previousIndexes);
  });

  it.each([
    ['a bare string', 'also-not-an-array'],
    ['an object', { IndexName: 'byThing' }],
    ['a number', 7],
  ])(
    'DROPS the key when the PREVIOUS GlobalSecondaryIndexes is %s',
    async (_label, previousIndexes) => {
      const result = await provider.update(
        'MyTable',
        TABLE_NAME,
        RESOURCE_TYPE,
        { ...baseProps, GlobalSecondaryIndexes: 'oops-not-an-array' },
        { ...baseProps, GlobalSecondaryIndexes: previousIndexes },
        { replayingState: true }
      );

      expect(result.effectiveProperties).toBeDefined();
      expect('GlobalSecondaryIndexes' in (result.effectiveProperties ?? {})).toBe(false);
      expect(result.effectiveProperties).toEqual(baseProps);
    }
  );

  it('DROPS the key when the previous side declares NO indexes at all', async () => {
    const result = await provider.update(
      'MyTable',
      TABLE_NAME,
      RESOURCE_TYPE,
      { ...baseProps, GlobalSecondaryIndexes: 'oops-not-an-array' },
      { ...baseProps },
      { replayingState: true }
    );

    expect(result.effectiveProperties).toBeDefined();
    expect('GlobalSecondaryIndexes' in (result.effectiveProperties ?? {})).toBe(false);
  });

  it('RETAINS a previous EMPTY index list, which is a legitimate recorded value', async () => {
    const result = await provider.update(
      'MyTable',
      TABLE_NAME,
      RESOURCE_TYPE,
      { ...baseProps, GlobalSecondaryIndexes: 'oops-not-an-array' },
      { ...baseProps, GlobalSecondaryIndexes: [] },
      { replayingState: true }
    );

    expect(result.effectiveProperties?.['GlobalSecondaryIndexes']).toEqual([]);
  });

  it('answers with NO effectiveProperties when the desired index list is VALID', async () => {
    const result = await provider.update(
      'MyTable',
      TABLE_NAME,
      RESOURCE_TYPE,
      { ...baseProps, GlobalSecondaryIndexes: VALID_GSI },
      { ...baseProps, GlobalSecondaryIndexes: VALID_GSI }
    );

    expect(result.effectiveProperties).toBeUndefined();
  });
});
