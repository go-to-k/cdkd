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

import {
  DynamoDBGlobalTableProvider,
  stripProvisionedCapacityKeys,
  withdrawReplicaIndexBlocks,
} from '../../../src/provisioning/providers/dynamodb-globaltable-provider.js';

const RESOURCE_TYPE = 'AWS::DynamoDB::GlobalTable';
const TABLE_NAME = 'my-test-table-xxx';

describe('DynamoDBGlobalTableProvider replay-CREATE effectiveProperties (issues #1724 / #1726)', () => {
  let provider: DynamoDBGlobalTableProvider;

  beforeEach(() => {
    mockSend.mockReset();
    childLogger.warn.mockReset();
    provider = new DynamoDBGlobalTableProvider();
    mockSend.mockResolvedValue({ Table: { TableName: TABLE_NAME, TableStatus: 'ACTIVE' } });
  });

  const createInput = () =>
    mockSend.mock.calls.find((c) => c[0].constructor.name === 'CreateTableCommand')?.[0]
      .input as Record<string, unknown>;

  const baseProps = {
    TableName: TABLE_NAME,
    KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
    AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
    Replicas: [{ Region: 'us-east-1' }],
  };

  const ON_DEMAND_READING = { BillingMode: 'PAY_PER_REQUEST' };
  const replayCreate = (
    props: Record<string, unknown>,
    restoredObservedProperties?: Record<string, unknown>
  ) =>
    provider.create('MyTable', RESOURCE_TYPE, props, {
      replayingState: true,
      restoredObservedProperties,
    });

  it('DROPS GlobalSecondaryIndexes from the effective bag when the block was omitted', async () => {
    const result = await replayCreate({
      ...baseProps,
      BillingMode: 'PAY_PER_REQUEST',
      GlobalSecondaryIndexes: 'bad',
    });

    expect(result.effectiveProperties).toBeDefined();
    expect('GlobalSecondaryIndexes' in result.effectiveProperties!).toBe(false);
    expect(result.effectiveProperties).toMatchObject({
      TableName: TABLE_NAME,
      BillingMode: 'PAY_PER_REQUEST',
    });
  });

  it('also drops the LOCAL replica index block, keeping the rest of the entry', async () => {
    const result = await replayCreate({
      ...baseProps,
      BillingMode: 'PAY_PER_REQUEST',
      GlobalSecondaryIndexes: 'bad',
      Replicas: [
        {
          Region: 'us-east-1',
          Tags: [{ Key: 'k', Value: 'v' }],
          GlobalSecondaryIndexes: [{ IndexName: 'gsi1' }],
        },
      ],
    });

    expect(result.effectiveProperties?.['Replicas']).toEqual([
      { Region: 'us-east-1', Tags: [{ Key: 'k', Value: 'v' }] },
    ]);
  });

  it('reports NO effective bag when the GSI blob is VALID on a replay', async () => {
    const result = await replayCreate({
      ...baseProps,
      BillingMode: 'PAY_PER_REQUEST',
      GlobalSecondaryIndexes: [
        {
          IndexName: 'gsi1',
          KeySchema: [{ AttributeName: 'sk', KeyType: 'HASH' }],
          Projection: { ProjectionType: 'ALL' },
        },
      ],
    });

    expect(result.effectiveProperties).toBeUndefined();
  });

  it('keeps the GSI refusal on a TEMPLATE-path create, recording nothing', async () => {
    await expect(
      provider.create('MyTable', RESOURCE_TYPE, {
        ...baseProps,
        BillingMode: 'PAY_PER_REQUEST',
        GlobalSecondaryIndexes: 'bad',
      })
    ).rejects.toThrow(/GlobalSecondaryIndexes must be an array/);
  });

  /** DynamoDB rejects AttributeDefinitions not referenced by the KeySchema or a created index. */
  const ORPHANING_PROPS = {
    ...baseProps,
    BillingMode: 'PAY_PER_REQUEST',
    AttributeDefinitions: [
      { AttributeName: 'pk', AttributeType: 'S' },
      { AttributeName: 'gsipk', AttributeType: 'S' },
    ],
    GlobalSecondaryIndexes: 'bad',
  };

  it('prunes the omitted indexes key attribute off the CreateTable call', async () => {
    await replayCreate(ORPHANING_PROPS);

    expect(createInput()?.['AttributeDefinitions']).toEqual([
      { AttributeName: 'pk', AttributeType: 'S' },
    ]);
    expect(createInput()?.['GlobalSecondaryIndexes']).toBeUndefined();
  });

  it('records the PRUNED AttributeDefinitions, not the declared list', async () => {
    const result = await replayCreate(ORPHANING_PROPS);

    expect(result.effectiveProperties?.['AttributeDefinitions']).toEqual([
      { AttributeName: 'pk', AttributeType: 'S' },
    ]);
    expect('GlobalSecondaryIndexes' in result.effectiveProperties!).toBe(false);
  });

  it('KEEPS an LSI key attribute, which the same create still sends', async () => {
    const result = await replayCreate({
      ...ORPHANING_PROPS,
      AttributeDefinitions: [
        { AttributeName: 'pk', AttributeType: 'S' },
        { AttributeName: 'gsipk', AttributeType: 'S' },
        { AttributeName: 'lsisk', AttributeType: 'S' },
      ],
      LocalSecondaryIndexes: [
        {
          IndexName: 'lsi1',
          KeySchema: [
            { AttributeName: 'pk', KeyType: 'HASH' },
            { AttributeName: 'lsisk', KeyType: 'RANGE' },
          ],
          Projection: { ProjectionType: 'ALL' },
        },
      ],
    });

    const expected = [
      { AttributeName: 'pk', AttributeType: 'S' },
      { AttributeName: 'lsisk', AttributeType: 'S' },
    ];
    expect(createInput()?.['AttributeDefinitions']).toEqual(expected);
    expect(result.effectiveProperties?.['AttributeDefinitions']).toEqual(expected);
  });

  it('leaves AttributeDefinitions untouched when the omit orphans nothing', async () => {
    const result = await replayCreate({
      ...baseProps,
      BillingMode: 'PAY_PER_REQUEST',
      GlobalSecondaryIndexes: 'bad',
    });

    const declared = [{ AttributeName: 'pk', AttributeType: 'S' }];
    expect(createInput()?.['AttributeDefinitions']).toEqual(declared);
    expect(result.effectiveProperties?.['AttributeDefinitions']).toEqual(declared);
  });

  it('does NOT prune on a create whose GSI block is valid', async () => {
    await replayCreate({
      ...baseProps,
      BillingMode: 'PAY_PER_REQUEST',
      AttributeDefinitions: [
        { AttributeName: 'pk', AttributeType: 'S' },
        { AttributeName: 'gsipk', AttributeType: 'S' },
      ],
      GlobalSecondaryIndexes: [
        {
          IndexName: 'gsi1',
          KeySchema: [{ AttributeName: 'gsipk', KeyType: 'HASH' }],
          Projection: { ProjectionType: 'ALL' },
        },
      ],
    });

    expect(createInput()?.['AttributeDefinitions']).toEqual([
      { AttributeName: 'pk', AttributeType: 'S' },
      { AttributeName: 'gsipk', AttributeType: 'S' },
    ]);
  });

  it('fails OPEN on a NON-ARRAY AttributeDefinitions instead of throwing a raw TypeError', async () => {
    await expect(
      replayCreate({
        ...baseProps,
        BillingMode: 'PAY_PER_REQUEST',
        AttributeDefinitions: 'bad',
        GlobalSecondaryIndexes: 'bad',
      })
    ).resolves.toBeDefined();

    expect(createInput()?.['AttributeDefinitions']).toBe('bad');
  });

  it('leaves a NON-OBJECT definition entry alone rather than silently pruning it', async () => {
    await replayCreate({
      ...ORPHANING_PROPS,
      AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }, 'junk'],
    });

    expect(createInput()?.['AttributeDefinitions']).toEqual([
      { AttributeName: 'pk', AttributeType: 'S' },
      'junk',
    ]);
  });

  /**
   * `addReplica` polls until the replica is ACTIVE; the blanket mock has no `Replicas`, so the
   * waiter would never settle.
   */
  const primeCrossRegionReplica = () =>
    mockSend.mockResolvedValue({
      Table: {
        TableName: TABLE_NAME,
        TableStatus: 'ACTIVE',
        Replicas: [
          { RegionName: 'us-east-1', ReplicaStatus: 'ACTIVE' },
          { RegionName: 'eu-west-1', ReplicaStatus: 'ACTIVE' },
        ],
      },
    });

  const replicaCreateAction = () => {
    const call = mockSend.mock.calls.find(
      (c) =>
        c[0].constructor.name === 'UpdateTableCommand' &&
        Array.isArray(c[0].input?.ReplicaUpdates) &&
        c[0].input.ReplicaUpdates[0]?.Create
    );
    return call?.[0].input.ReplicaUpdates[0].Create as Record<string, unknown> | undefined;
  };

  const CROSS_REGION_OVERRIDE_PROPS = {
    ...baseProps,
    BillingMode: 'PAY_PER_REQUEST',
    GlobalSecondaryIndexes: 'bad',
    Replicas: [
      { Region: 'us-east-1', GlobalSecondaryIndexes: [{ IndexName: 'gsi1' }] },
      {
        Region: 'eu-west-1',
        ReadOnDemandThroughputSettings: { MaxReadRequestUnits: 20 },
        GlobalSecondaryIndexes: [
          { IndexName: 'gsi1', ReadOnDemandThroughputSettings: { MaxReadRequestUnits: 13 } },
        ],
      },
    ],
  };

  it('does NOT send a cross-region index override for an index the omit never built', async () => {
    primeCrossRegionReplica();
    await replayCreate(CROSS_REGION_OVERRIDE_PROPS);

    const action = replicaCreateAction();
    expect(action).toBeDefined();
    expect(action!['RegionName']).toBe('eu-west-1');
    expect('GlobalSecondaryIndexes' in action!).toBe(false);
    expect(action!['OnDemandThroughputOverride']).toEqual({ MaxReadRequestUnits: 20 });
  });

  it('drops the index block of EVERY replica from the record, keeping the rest', async () => {
    primeCrossRegionReplica();
    const result = await replayCreate(CROSS_REGION_OVERRIDE_PROPS);

    expect(result.effectiveProperties?.['Replicas']).toEqual([
      { Region: 'us-east-1' },
      { Region: 'eu-west-1', ReadOnDemandThroughputSettings: { MaxReadRequestUnits: 20 } },
    ]);
  });

  it('announces the withdrawn cross-region override, naming its region', async () => {
    primeCrossRegionReplica();
    await replayCreate(CROSS_REGION_OVERRIDE_PROPS);

    const lines = childLogger.warn.mock.calls.map((c) => String(c[0]));
    const line = lines.find((l) => l.includes('omitting the GlobalSecondaryIndexes overrides'));
    expect(line).toBeDefined();
    expect(line).toContain('eu-west-1');
    expect(line).not.toContain('us-east-1');
  });

  it('does not report a pre-flight diagnostic for a withdrawn override', async () => {
    primeCrossRegionReplica();
    await replayCreate({
      ...CROSS_REGION_OVERRIDE_PROPS,
      Replicas: [
        { Region: 'us-east-1' },
        {
          Region: 'eu-west-1',
          GlobalSecondaryIndexes: [
            { IndexName: 'gsi1', ProvisionedThroughputOverride: { ReadCapacityUnits: 5 } },
          ],
        },
      ],
    });

    const lines = childLogger.warn.mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.includes('ProvisionedThroughputOverride was dropped'))).toBe(false);
  });

  it('STILL sends the cross-region override when the replayed GSI block is valid', async () => {
    primeCrossRegionReplica();
    const desired = {
      ...CROSS_REGION_OVERRIDE_PROPS,
      AttributeDefinitions: [
        { AttributeName: 'pk', AttributeType: 'S' },
        { AttributeName: 'gsipk', AttributeType: 'S' },
      ],
      GlobalSecondaryIndexes: [
        {
          IndexName: 'gsi1',
          KeySchema: [{ AttributeName: 'gsipk', KeyType: 'HASH' }],
          Projection: { ProjectionType: 'ALL' },
        },
      ],
    };
    const result = await replayCreate(desired);

    expect(replicaCreateAction()?.['GlobalSecondaryIndexes']).toEqual([
      { IndexName: 'gsi1', OnDemandThroughputOverride: { MaxReadRequestUnits: 13 } },
    ]);
    expect(result.effectiveProperties).toEqual({
      ...desired,
      StreamSpecification: { StreamViewType: 'NEW_AND_OLD_IMAGES' },
    });
    const lines = childLogger.warn.mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.includes('omitting the GlobalSecondaryIndexes overrides'))).toBe(
      false
    );
  });

  it('does not register a per-index autoscaling target for an index the omit never built', async () => {
    primeCrossRegionReplica();
    const reconcile = vi
      .spyOn(
        provider as unknown as { reconcileAutoScalingTargets: (...a: unknown[]) => Promise<void> },
        'reconcileAutoScalingTargets'
      )
      .mockResolvedValue(undefined);
    const autoscaled = {
      ReadCapacityAutoScalingSettings: {
        MinCapacity: 1,
        MaxCapacity: 10,
        TargetTrackingScalingPolicyConfiguration: { TargetValue: 70 },
      },
    };

    await replayCreate({
      ...baseProps,
      BillingMode: 'PROVISIONED',
      WriteProvisionedThroughputSettings: {
        WriteCapacityAutoScalingSettings: {
          MinCapacity: 1,
          MaxCapacity: 10,
          TargetTrackingScalingPolicyConfiguration: { TargetValue: 70 },
        },
      },
      GlobalSecondaryIndexes: 'bad',
      Replicas: [
        {
          Region: 'us-east-1',
          ReadProvisionedThroughputSettings: autoscaled,
          GlobalSecondaryIndexes: [{ IndexName: 'gsi1', ReadProvisionedThroughputSettings: autoscaled }],
        },
        {
          Region: 'eu-west-1',
          ReadProvisionedThroughputSettings: autoscaled,
          GlobalSecondaryIndexes: [{ IndexName: 'gsi1', ReadProvisionedThroughputSettings: autoscaled }],
        },
      ],
    });

    // Two calls: first the write targets the replica needs, then all targets.
    expect(reconcile).toHaveBeenCalledTimes(2);
    const desired = reconcile.mock.calls[1]![2] as Array<{ dimension: string; region: string }>;
    expect(desired.map((s) => `${s.dimension}@${s.region}`).sort()).toEqual([
      'dynamodb:table:ReadCapacityUnits@eu-west-1',
      'dynamodb:table:ReadCapacityUnits@us-east-1',
      'dynamodb:table:WriteCapacityUnits@us-east-1',
    ]);
  });

  it('COMPOSES with the sibling BillingMode arm on one record', async () => {
    const result = await replayCreate({
      ...ORPHANING_PROPS,
      BillingMode: '',
      WriteProvisionedThroughputSettings: { WriteCapacityUnits: 25 },
    }, ON_DEMAND_READING);

    expect(result.effectiveProperties?.['BillingMode']).toBe('PAY_PER_REQUEST');
    expect(result.effectiveProperties?.['AttributeDefinitions']).toEqual([
      { AttributeName: 'pk', AttributeType: 'S' },
    ]);
    expect('GlobalSecondaryIndexes' in result.effectiveProperties!).toBe(false);
  });

  it('prunes to an EMPTY list when nothing the call keys on is defined', async () => {
    const result = await replayCreate({
      ...ORPHANING_PROPS,
      AttributeDefinitions: [{ AttributeName: 'gsipk', AttributeType: 'S' }],
    });

    expect(createInput()?.['AttributeDefinitions']).toEqual([]);
    expect(result.effectiveProperties?.['AttributeDefinitions']).toEqual([]);
  });

  it('records a DISTINCT array from the one it puts on the wire', async () => {
    const result = await replayCreate(ORPHANING_PROPS);

    const wire = createInput()?.['AttributeDefinitions'];
    const recorded = result.effectiveProperties?.['AttributeDefinitions'];
    expect(recorded).toEqual(wire);
    expect(recorded).not.toBe(wire);
  });

  it('fails OPEN when the KeySchema resolves to no attribute name', async () => {
    await replayCreate({
      ...ORPHANING_PROPS,
      KeySchema: [{ AttributeName: { Ref: 'SomeParam' }, KeyType: 'HASH' }],
    });

    expect(createInput()?.['AttributeDefinitions']).toEqual([
      { AttributeName: 'pk', AttributeType: 'S' },
      { AttributeName: 'gsipk', AttributeType: 'S' },
    ]);
  });

  it('records the SUBSTITUTED BillingMode and strips the top-level provisioned block', async () => {
    const result = await replayCreate({
      ...baseProps,
      BillingMode: '',
      WriteProvisionedThroughputSettings: { WriteCapacityUnits: 25 },
    }, ON_DEMAND_READING);

    expect(result.effectiveProperties?.['BillingMode']).toBe('PAY_PER_REQUEST');
    expect('WriteProvisionedThroughputSettings' in result.effectiveProperties!).toBe(false);
  });

  it('strips the per-replica and per-index provisioned capacity blocks', async () => {
    const result = await replayCreate({
      ...baseProps,
      BillingMode: '',
      GlobalSecondaryIndexes: [
        {
          IndexName: 'gsi1',
          KeySchema: [{ AttributeName: 'sk', KeyType: 'HASH' }],
          Projection: { ProjectionType: 'ALL' },
          WriteProvisionedThroughputSettings: { WriteCapacityUnits: 7 },
        },
      ],
      Replicas: [
        {
          Region: 'us-east-1',
          ReadProvisionedThroughputSettings: { ReadCapacityUnits: 11 },
          GlobalSecondaryIndexes: [
            {
              IndexName: 'gsi1',
              ReadProvisionedThroughputSettings: { ReadCapacityUnits: 13 },
            },
          ],
        },
      ],
    });

    const indexes = result.effectiveProperties?.['GlobalSecondaryIndexes'] as Array<
      Record<string, unknown>
    >;
    expect('WriteProvisionedThroughputSettings' in indexes[0]!).toBe(false);
    expect(indexes[0]).toMatchObject({ IndexName: 'gsi1', Projection: { ProjectionType: 'ALL' } });

    const replicas = result.effectiveProperties?.['Replicas'] as Array<Record<string, unknown>>;
    expect('ReadProvisionedThroughputSettings' in replicas[0]!).toBe(false);
    expect('GlobalSecondaryIndexes' in replicas[0]!).toBe(false);
  });

  it('PRESERVES the on-demand ceilings, which the substituted mode does send', async () => {
    const result = await replayCreate({
      ...baseProps,
      BillingMode: '',
      WriteOnDemandThroughputSettings: { MaxWriteRequestUnits: 100 },
      GlobalSecondaryIndexes: [
        {
          IndexName: 'gsi1',
          KeySchema: [{ AttributeName: 'sk', KeyType: 'HASH' }],
          Projection: { ProjectionType: 'ALL' },
          WriteOnDemandThroughputSettings: { MaxWriteRequestUnits: 50 },
        },
      ],
      Replicas: [
        {
          Region: 'us-east-1',
          ReadOnDemandThroughputSettings: { MaxReadRequestUnits: 200 },
        },
      ],
    });

    expect(result.effectiveProperties?.['WriteOnDemandThroughputSettings']).toEqual({
      MaxWriteRequestUnits: 100,
    });
    const indexes = result.effectiveProperties?.['GlobalSecondaryIndexes'] as Array<
      Record<string, unknown>
    >;
    expect(indexes[0]!['WriteOnDemandThroughputSettings']).toEqual({ MaxWriteRequestUnits: 50 });
    const replicas = result.effectiveProperties?.['Replicas'] as Array<Record<string, unknown>>;
    expect(replicas[0]!['ReadOnDemandThroughputSettings']).toEqual({ MaxReadRequestUnits: 200 });
  });

  it('reports NO effective bag when BillingMode is VALID, even if capacity keys are present', async () => {
    const result = await replayCreate({
      ...baseProps,
      BillingMode: 'PROVISIONED',
      WriteProvisionedThroughputSettings: { WriteCapacityUnits: 25 },
    });

    expect(result.effectiveProperties).toBeUndefined();
  });

  it('sends NO indexes on the wire when the GSI blob was malformed', async () => {
    await replayCreate({
      ...baseProps,
      BillingMode: 'PAY_PER_REQUEST',
      GlobalSecondaryIndexes: 'bad',
    });
    expect(createInput()['GlobalSecondaryIndexes']).toBeUndefined();
  });

  it('sends NO ProvisionedThroughput on the wire when the mode was substituted', async () => {
    await replayCreate({
      ...baseProps,
      BillingMode: '',
      WriteProvisionedThroughputSettings: { WriteCapacityUnits: 25 },
    }, ON_DEMAND_READING);
    expect(createInput()['ProvisionedThroughput']).toBeUndefined();
    expect(createInput()['BillingMode']).toBe('PAY_PER_REQUEST');
  });

  it('strips the LEGACY SDK-shaped capacity spellings a pre-#1387 record carries', async () => {
    const result = await replayCreate({
      ...baseProps,
      BillingMode: '',
      GlobalSecondaryIndexes: [
        {
          IndexName: 'gsi1',
          KeySchema: [{ AttributeName: 'sk', KeyType: 'HASH' }],
          Projection: { ProjectionType: 'ALL' },
          ProvisionedThroughput: { ReadCapacityUnits: 3, WriteCapacityUnits: 3 },
          ReadProvisionedThroughputSettings: { ReadCapacityUnits: 3 },
        },
      ],
      Replicas: [
        {
          Region: 'us-east-1',
          ProvisionedThroughputOverride: { ReadCapacityUnits: 3 },
          GlobalSecondaryIndexes: [
            { IndexName: 'gsi1', ProvisionedThroughputOverride: { ReadCapacityUnits: 3 } },
          ],
        },
      ],
    });

    const gsi = (result.effectiveProperties?.['GlobalSecondaryIndexes'] as Record<
      string,
      unknown
    >[])[0]!;
    expect('ProvisionedThroughput' in gsi).toBe(false);
    expect('ReadProvisionedThroughputSettings' in gsi).toBe(false);
    const replica = (result.effectiveProperties?.['Replicas'] as Record<string, unknown>[])[0]!;
    expect('ProvisionedThroughputOverride' in replica).toBe(false);
    expect('GlobalSecondaryIndexes' in replica).toBe(false);
  });

  it('strips capacity on the ABSENT-BillingMode replay sibling WITHOUT inventing a mode', async () => {
    const desired = {
      ...baseProps,
      Replicas: [
        { Region: 'us-east-1', ReadProvisionedThroughputSettings: { ReadCapacityUnits: 9 } },
      ],
    };
    delete (desired as Record<string, unknown>)['BillingMode'];

    const result = await replayCreate(desired);

    expect(result.effectiveProperties!['Replicas']).toEqual([{ Region: 'us-east-1' }]);
    expect('BillingMode' in result.effectiveProperties!).toBe(false);
    expect(childLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('declares no BillingMode')
    );
  });

  it('reports NO effective bag for an absent BillingMode on a TEMPLATE-path create', async () => {
    const desired = {
      ...baseProps,
      WriteProvisionedThroughputSettings: { WriteCapacityUnits: 9 },
      Replicas: [
        { Region: 'us-east-1', ReadProvisionedThroughputSettings: { ReadCapacityUnits: 9 } },
      ],
    };
    delete (desired as Record<string, unknown>)['BillingMode'];

    const result = await provider.create('MyTable', RESOURCE_TYPE, desired);

    expect(result.effectiveProperties).toBeUndefined();
  });

  it('composes the BillingMode strip and the GSI drop when a record carries both', async () => {
    const result = await replayCreate({
      ...baseProps,
      BillingMode: '',
      WriteProvisionedThroughputSettings: { WriteCapacityUnits: 25 },
      GlobalSecondaryIndexes: 'bad',
    }, ON_DEMAND_READING);

    expect(result.effectiveProperties?.['BillingMode']).toBe('PAY_PER_REQUEST');
    expect('WriteProvisionedThroughputSettings' in result.effectiveProperties!).toBe(false);
    expect('GlobalSecondaryIndexes' in result.effectiveProperties!).toBe(false);
  });
});

describe('stripProvisionedCapacityKeys (issue #1726)', () => {
  it('does NOT mutate the caller bag or its nested containers', () => {
    const replicaIndex = { IndexName: 'gsi1', ReadProvisionedThroughputSettings: { x: 1 } };
    const replica = {
      Region: 'us-east-1',
      ReadProvisionedThroughputSettings: { y: 2 },
      GlobalSecondaryIndexes: [replicaIndex],
    };
    const index = { IndexName: 'gsi1', WriteProvisionedThroughputSettings: { z: 3 } };
    const input = {
      WriteProvisionedThroughputSettings: { w: 4 },
      GlobalSecondaryIndexes: [index],
      Replicas: [replica],
    };

    stripProvisionedCapacityKeys(input);

    expect(input.WriteProvisionedThroughputSettings).toEqual({ w: 4 });
    expect(index.WriteProvisionedThroughputSettings).toEqual({ z: 3 });
    expect(replica.ReadProvisionedThroughputSettings).toEqual({ y: 2 });
    expect(replicaIndex.ReadProvisionedThroughputSettings).toEqual({ x: 1 });
  });

  it('passes non-object array entries through untouched', () => {
    const out = stripProvisionedCapacityKeys({
      GlobalSecondaryIndexes: [null, 'unresolved'],
      Replicas: [null, 42],
    });

    expect(out['GlobalSecondaryIndexes']).toEqual([null, 'unresolved']);
    expect(out['Replicas']).toEqual([null, 42]);
  });

  it('KEEPS a replica index entry that still has members beyond IndexName', () => {
    const out = stripProvisionedCapacityKeys({
      Replicas: [
        {
          Region: 'us-east-1',
          GlobalSecondaryIndexes: [
            {
              IndexName: 'gsi1',
              ReadProvisionedThroughputSettings: { ReadCapacityUnits: 5 },
              ReadOnDemandThroughputSettings: { MaxReadRequestUnits: 50 },
            },
            { IndexName: 'gsi2', ReadProvisionedThroughputSettings: { ReadCapacityUnits: 5 } },
          ],
        },
      ],
    });

    const replica = (out['Replicas'] as Record<string, unknown>[])[0]!;
    const indexes = replica['GlobalSecondaryIndexes'] as Record<string, unknown>[];
    expect(indexes).toEqual([
      { IndexName: 'gsi1', ReadOnDemandThroughputSettings: { MaxReadRequestUnits: 50 } },
    ]);
  });

  it('passes NON-ARRAY containers through untouched', () => {
    const input = { Replicas: 'bad', GlobalSecondaryIndexes: {} };
    const out = stripProvisionedCapacityKeys(input);
    expect(out['Replicas']).toBe('bad');
    expect(out['GlobalSecondaryIndexes']).toEqual({});
  });

  it('leaves a bag with no capacity keys structurally unchanged', () => {
    const input = { TableName: 't', Replicas: [{ Region: 'us-east-1' }] };
    expect(stripProvisionedCapacityKeys(input)).toEqual(input);
  });
});

describe('withdrawReplicaIndexBlocks (issue #1741)', () => {
  it('does NOT mutate the caller array or its entries', () => {
    const replica = { Region: 'eu-west-1', GlobalSecondaryIndexes: [{ IndexName: 'gsi1' }] };
    const input = [replica];

    const out = withdrawReplicaIndexBlocks(input);

    expect(replica.GlobalSecondaryIndexes).toEqual([{ IndexName: 'gsi1' }]);
    expect(input[0]).toBe(replica);
    expect(out.replicas).toEqual([{ Region: 'eu-west-1' }]);
    expect(out.changed).toBe(true);
  });

  it('passes entries WITHOUT the key through by reference', () => {
    const plain = { Region: 'us-east-1', Tags: [] };
    const out = withdrawReplicaIndexBlocks([
      plain,
      { Region: 'eu-west-1', GlobalSecondaryIndexes: [] },
    ]);
    expect((out.replicas as unknown[])[0]).toBe(plain);
  });

  it('returns the SAME array with changed:false when no entry carries the key', () => {
    const input = [{ Region: 'us-east-1' }, null, 'unresolved'];
    const out = withdrawReplicaIndexBlocks(input);
    expect(out.replicas).toBe(input);
    expect(out.changed).toBe(false);
  });

  it('passes a NON-ARRAY container through untouched', () => {
    const out = withdrawReplicaIndexBlocks({ Ref: 'X' });
    expect(out).toEqual({ replicas: { Ref: 'X' }, changed: false, withdrawnRegions: [] });
  });

  it('names only the regions whose block was a sendable NON-EMPTY array', () => {
    const out = withdrawReplicaIndexBlocks([
      { Region: 'eu-west-1', GlobalSecondaryIndexes: [{ IndexName: 'gsi1' }] },
      { Region: 'us-west-2', GlobalSecondaryIndexes: [] },
      { Region: 'ap-northeast-1', GlobalSecondaryIndexes: 'bad' },
      { Region: { Ref: 'R' }, GlobalSecondaryIndexes: [{ IndexName: 'gsi1' }] },
    ]);
    expect(out.withdrawnRegions).toEqual(['eu-west-1']);
    expect(
      (out.replicas as Record<string, unknown>[]).every((r) => !('GlobalSecondaryIndexes' in r))
    ).toBe(true);
  });
});
