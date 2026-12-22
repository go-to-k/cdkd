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

// A removed replica's table and scalable targets are read in its own region; mock both so nothing
// reaches real AWS.
vi.mock('@aws-sdk/client-dynamodb', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-dynamodb')>();
  const { getAwsClients } = await import('../../../src/utils/aws-clients.js');
  const goneReplica = {
    send: () =>
      Promise.reject(
        new actual.ResourceNotFoundException({ message: 'Requested resource not found', $metadata: {} })
      ),
    config: { region: () => Promise.resolve('eu-west-1') },
  };
  return {
    ...actual,
    DynamoDBClient: vi.fn((cfg: { region?: string } | undefined) =>
      cfg?.region === 'us-east-1' ? getAwsClients().dynamoDB : goneReplica
    ),
  };
});
vi.mock('@aws-sdk/client-application-auto-scaling', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-application-auto-scaling')>();
  return {
    ...actual,
    ApplicationAutoScalingClient: vi.fn(() => ({ send: () => Promise.resolve({ ScalableTargets: [] }) })),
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
const TABLE_NAME = 'my-suppressed-flip-table-xxx';
const TABLE_ARN = `arn:aws:dynamodb:us-east-1:0:table/${TABLE_NAME}`;

const KEY_SCHEMA = [{ AttributeName: 'pk', KeyType: 'HASH' }];
const PROJECTION = { ProjectionType: 'ALL' };

/** Declared independently of the provider's own key tables, so deleting an entry there fails a row. */
const PROVISIONED_ONLY_KEYS = {
  table: ['WriteProvisionedThroughputSettings'],
  index: [
    'WriteProvisionedThroughputSettings',
    'ReadProvisionedThroughputSettings',
    'ProvisionedThroughput',
  ],
  replica: ['ReadProvisionedThroughputSettings', 'ProvisionedThroughputOverride'],
  replicaIndex: ['ReadProvisionedThroughputSettings', 'ProvisionedThroughputOverride'],
} as const;

const ON_DEMAND_ONLY_KEYS = {
  table: ['WriteOnDemandThroughputSettings'],
  index: [
    'WriteOnDemandThroughputSettings',
    'ReadOnDemandThroughputSettings',
    'OnDemandThroughput',
  ],
  replica: ['ReadOnDemandThroughputSettings', 'OnDemandThroughputOverride'],
  replicaIndex: ['ReadOnDemandThroughputSettings', 'OnDemandThroughputOverride'],
} as const;

type Level = keyof typeof PROVISIONED_ONLY_KEYS;
const LEVELS: Level[] = ['table', 'index', 'replica', 'replicaIndex'];

const blockFor = (key: string, n: number): Record<string, number> => {
  switch (key) {
    case 'WriteProvisionedThroughputSettings':
      return { WriteCapacityUnits: n };
    case 'ReadProvisionedThroughputSettings':
    case 'ProvisionedThroughputOverride':
      return { ReadCapacityUnits: n };
    case 'ProvisionedThroughput':
      return { ReadCapacityUnits: n, WriteCapacityUnits: n };
    case 'WriteOnDemandThroughputSettings':
      return { MaxWriteRequestUnits: n };
    case 'ReadOnDemandThroughputSettings':
    case 'OnDemandThroughputOverride':
      return { MaxReadRequestUnits: n };
    case 'OnDemandThroughput':
      return { MaxReadRequestUnits: n, MaxWriteRequestUnits: n };
    default:
      throw new Error(`unmapped capacity key ${key}`);
  }
};

const offsetOf = (level: Level, key: string): number => {
  const provisionedIndex = (PROVISIONED_ONLY_KEYS[level] as readonly string[]).indexOf(key);
  const onDemandIndex = (ON_DEMAND_ONLY_KEYS[level] as readonly string[]).indexOf(key);
  const within = provisionedIndex >= 0 ? provisionedIndex : 4 + onDemandIndex;
  return LEVELS.indexOf(level) * 10 + within + 1;
};

const valueOf = (base: number, level: Level, key: string): number => base + offsetOf(level, key);

const blocksAt = (base: number, level: Level): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const key of [...PROVISIONED_ONLY_KEYS[level], ...ON_DEMAND_ONLY_KEYS[level]]) {
    out[key] = blockFor(key, valueOf(base, level, key));
  }
  return out;
};

const bag = (billingMode: unknown, base: number): Record<string, unknown> => ({
  TableName: TABLE_NAME,
  KeySchema: KEY_SCHEMA,
  AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
  ...(billingMode !== undefined && { BillingMode: billingMode }),
  ...blocksAt(base, 'table'),
  GlobalSecondaryIndexes: [
    {
      IndexName: 'g1',
      KeySchema: KEY_SCHEMA,
      Projection: PROJECTION,
      ...blocksAt(base, 'index'),
    },
  ],
  Replicas: [
    {
      Region: 'us-east-1',
      ...blocksAt(base, 'replica'),
      GlobalSecondaryIndexes: [{ IndexName: 'g1', ...blocksAt(base, 'replicaIndex') }],
    },
  ],
});

const readBack = (props: Record<string, unknown> | undefined): Record<string, unknown> => {
  const indexes = (props?.['GlobalSecondaryIndexes'] ?? []) as Array<Record<string, unknown>>;
  const replicas = (props?.['Replicas'] ?? []) as Array<Record<string, unknown>>;
  const replicaIndexes = (replicas[0]?.['GlobalSecondaryIndexes'] ?? []) as Array<
    Record<string, unknown>
  >;
  const containers: Record<Level, Record<string, unknown> | undefined> = {
    table: props,
    index: indexes[0],
    replica: replicas[0],
    replicaIndex: replicaIndexes[0],
  };
  const out: Record<string, unknown> = {};
  for (const level of LEVELS) {
    for (const key of [...PROVISIONED_ONLY_KEYS[level], ...ON_DEMAND_ONLY_KEYS[level]]) {
      out[`${level}.${key}`] = containers[level]?.[key];
    }
  }
  return out;
};

const expectedSplit = (provisionedBase: number, onDemandBase: number): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const level of LEVELS) {
    for (const key of PROVISIONED_ONLY_KEYS[level]) {
      out[`${level}.${key}`] = blockFor(key, valueOf(provisionedBase, level, key));
    }
    for (const key of ON_DEMAND_ONLY_KEYS[level]) {
      out[`${level}.${key}`] = blockFor(key, valueOf(onDemandBase, level, key));
    }
  }
  return out;
};

const DESIRED_BASE = 100;
const PREVIOUS_BASE = 500;

describe('DynamoDBGlobalTableProvider suppressed-flip capacity retention (issue #1738)', () => {
  let provider: DynamoDBGlobalTableProvider;

  beforeEach(() => {
    mockSend.mockReset();
    childLogger.warn.mockReset();
    provider = new DynamoDBGlobalTableProvider();
  });

  /**
   * Live capacity must differ from every fixture value, or the unchanged-value skip suppresses the
   * GSI update used as a control.
   */
  const liveTable = (mode?: string) =>
    mockSend.mockResolvedValue({
      Table: {
        TableName: TABLE_NAME,
        TableArn: TABLE_ARN,
        TableStatus: 'ACTIVE',
        ...(mode !== undefined && { BillingModeSummary: { BillingMode: mode } }),
        Replicas: [{ RegionName: 'us-east-1', ReplicaStatus: 'ACTIVE' }],
        GlobalSecondaryIndexes: [
          {
            IndexName: 'g1',
            IndexStatus: 'ACTIVE',
            ProvisionedThroughput: { ReadCapacityUnits: 1, WriteCapacityUnits: 1 },
          },
        ],
      },
    });

  const updateInputs = (): Array<Record<string, unknown>> =>
    mockSend.mock.calls
      .filter((c) => c[0].constructor.name === 'UpdateTableCommand')
      .map((c) => c[0].input as Record<string, unknown>);

  const gsiUpdateActions = (): Array<Record<string, unknown>> =>
    updateInputs()
      .flatMap((i) => (i['GlobalSecondaryIndexUpdates'] ?? []) as Array<Record<string, unknown>>)
      .map((u) => u['Update'] as Record<string, unknown> | undefined)
      .filter((u): u is Record<string, unknown> => u !== undefined);

  const replicaUpdateActions = (): Array<Record<string, unknown>> =>
    updateInputs()
      .flatMap((i) => (i['ReplicaUpdates'] ?? []) as Array<Record<string, unknown>>)
      .map((u) => u['Update'] as Record<string, unknown> | undefined)
      .filter((u): u is Record<string, unknown> => u !== undefined);

  const sentAnyProvisionedCapacity = (): boolean =>
    updateInputs().some((i) => i['ProvisionedThroughput'] !== undefined) ||
    gsiUpdateActions().some((u) => u['ProvisionedThroughput'] !== undefined) ||
    replicaUpdateActions().some((u) => u['ProvisionedThroughputOverride'] !== undefined);

  const sentAnyOnDemandCapacity = (): boolean =>
    updateInputs().some((i) => i['OnDemandThroughput'] !== undefined) ||
    gsiUpdateActions().some((u) => u['OnDemandThroughput'] !== undefined) ||
    replicaUpdateActions().some((u) => u['OnDemandThroughputOverride'] !== undefined);

  it('retains the PREVIOUS on-demand half and keeps the DESIRED provisioned half when the kept mode is PROVISIONED', async () => {
    liveTable('PROVISIONED');

    const result = await provider.update(
      'MyTable',
      TABLE_NAME,
      RESOURCE_TYPE,
      bag('', DESIRED_BASE),
      bag('PROVISIONED', PREVIOUS_BASE),
      { replayingState: true }
    );

    // The expected value is the legacy `ProvisionedThroughput` block's: an explicit SDK-shaped
    // block is merged over derived members.
    expect(gsiUpdateActions()).toContainEqual(
      expect.objectContaining({
        IndexName: 'g1',
        ProvisionedThroughput: expect.objectContaining({
          WriteCapacityUnits: valueOf(DESIRED_BASE, 'index', 'ProvisionedThroughput'),
        }),
      })
    );
    expect(sentAnyOnDemandCapacity()).toBe(false);

    expect(readBack(result.effectiveProperties)).toEqual(
      expectedSplit(DESIRED_BASE, PREVIOUS_BASE)
    );
  });

  it('retains the PREVIOUS provisioned half and keeps the DESIRED on-demand half when the kept mode is PAY_PER_REQUEST', async () => {
    liveTable('PAY_PER_REQUEST');

    const result = await provider.update(
      'MyTable',
      TABLE_NAME,
      RESOURCE_TYPE,
      bag('', DESIRED_BASE),
      bag('PAY_PER_REQUEST', PREVIOUS_BASE),
      { replayingState: true }
    );

    expect(updateInputs()).toContainEqual(
      expect.objectContaining({
        OnDemandThroughput: {
          MaxReadRequestUnits: valueOf(DESIRED_BASE, 'replica', 'ReadOnDemandThroughputSettings'),
          MaxWriteRequestUnits: valueOf(
            DESIRED_BASE,
            'table',
            'WriteOnDemandThroughputSettings'
          ),
        },
      })
    );
    expect(sentAnyProvisionedCapacity()).toBe(false);

    expect(readBack(result.effectiveProperties)).toEqual(
      expectedSplit(PREVIOUS_BASE, DESIRED_BASE)
    );
  });

  it.each([
    ['PROVISIONED', DESIRED_BASE, PREVIOUS_BASE],
    ['PAY_PER_REQUEST', PREVIOUS_BASE, DESIRED_BASE],
  ])(
    'seeds the kept mode from the live read on an ABSENT recorded BillingMode (live %s)',
    async (liveMode, provisionedBase, onDemandBase) => {
      liveTable(liveMode);
      const previous: Record<string, unknown> = bag(undefined, PREVIOUS_BASE);

      const result = await provider.update(
        'MyTable',
        TABLE_NAME,
        RESOURCE_TYPE,
        bag('', DESIRED_BASE),
        previous,
        { replayingState: true }
      );

      expect('BillingMode' in (result.effectiveProperties ?? {})).toBe(false);
      expect(readBack(result.effectiveProperties)).toEqual(
        expectedSplit(provisionedBase, onDemandBase)
      );
    }
  );

  it('seeds a live table with NO BillingModeSummary as PROVISIONED', async () => {
    liveTable(undefined);

    const result = await provider.update(
      'MyTable',
      TABLE_NAME,
      RESOURCE_TYPE,
      bag('', DESIRED_BASE),
      bag(undefined, PREVIOUS_BASE),
      { replayingState: true }
    );

    expect(readBack(result.effectiveProperties)).toEqual(
      expectedSplit(DESIRED_BASE, PREVIOUS_BASE)
    );
    expect(sentAnyOnDemandCapacity()).toBe(false);
  });

  it.each([
    ['a bare string', 'nope'],
    ['null', null],
    ['an array', [{ MaxWriteRequestUnits: 100 }]],
    ['a number', 7],
  ])('DROPS the key when the previous side is %s', async (_label, previousBlock) => {
    liveTable('PROVISIONED');
    const previous = {
      ...bag('PROVISIONED', PREVIOUS_BASE),
      WriteOnDemandThroughputSettings: previousBlock,
    };

    const result = await provider.update(
      'MyTable',
      TABLE_NAME,
      RESOURCE_TYPE,
      bag('', DESIRED_BASE),
      previous,
      { replayingState: true }
    );

    expect(result.effectiveProperties).toBeDefined();
    expect('WriteOnDemandThroughputSettings' in (result.effectiveProperties ?? {})).toBe(false);
    expect(sentAnyOnDemandCapacity()).toBe(false);
    expect(readBack(result.effectiveProperties)['index.WriteOnDemandThroughputSettings']).toEqual(
      blockFor(
        'WriteOnDemandThroughputSettings',
        valueOf(PREVIOUS_BASE, 'index', 'WriteOnDemandThroughputSettings')
      )
    );
  });

  it('ACCEPTS an intrinsic-only previous block, because the wire read does', async () => {
    liveTable('PROVISIONED');
    const intrinsic = { MaxWriteRequestUnits: { Ref: 'SomeParam' } };
    const previous = {
      ...bag('PROVISIONED', PREVIOUS_BASE),
      WriteOnDemandThroughputSettings: intrinsic,
    };

    const result = await provider.update(
      'MyTable',
      TABLE_NAME,
      RESOURCE_TYPE,
      bag('', DESIRED_BASE),
      previous,
      { replayingState: true }
    );

    expect(result.effectiveProperties?.['WriteOnDemandThroughputSettings']).toEqual(intrinsic);
  });

  it.each([
    ['is not an array', 'oops-not-an-array'],
    ['holds a non-object entry', ['oops']],
    ['holds an entry with a non-string IndexName', [{ IndexName: 42, OnDemandThroughput: {} }]],
  ])('DROPS the per-index keys when the previous GlobalSecondaryIndexes %s', async (
    _label,
    previousIndexes
  ) => {
    liveTable('PROVISIONED');
    const previous = {
      ...bag('PROVISIONED', PREVIOUS_BASE),
      GlobalSecondaryIndexes: previousIndexes,
    };

    const result = await provider.update(
      'MyTable',
      TABLE_NAME,
      RESOURCE_TYPE,
      bag('', DESIRED_BASE),
      previous,
      { replayingState: true }
    );

    const indexes = (result.effectiveProperties?.['GlobalSecondaryIndexes'] ??
      []) as Array<Record<string, unknown>>;
    for (const key of ON_DEMAND_ONLY_KEYS.index) {
      expect(key in (indexes[0] ?? {})).toBe(false);
    }
    expect(indexes[0]?.['IndexName']).toBe('g1');
    expect(indexes[0]?.['Projection']).toEqual(PROJECTION);
  });

  it('DROPS the key when the previous record never declared the block', async () => {
    liveTable('PROVISIONED');
    const previous: Record<string, unknown> = { ...bag('PROVISIONED', PREVIOUS_BASE) };
    delete previous['WriteOnDemandThroughputSettings'];

    const result = await provider.update(
      'MyTable',
      TABLE_NAME,
      RESOURCE_TYPE,
      bag('', DESIRED_BASE),
      previous,
      { replayingState: true }
    );

    expect('WriteOnDemandThroughputSettings' in (result.effectiveProperties ?? {})).toBe(false);
    expect(sentAnyOnDemandCapacity()).toBe(false);
  });

  it('PRUNES a per-replica index husk the drop leaves behind', async () => {
    liveTable('PROVISIONED');
    const previous: Record<string, unknown> = { ...bag('PROVISIONED', PREVIOUS_BASE) };
    previous['Replicas'] = [
      { ...blocksAt(PREVIOUS_BASE, 'replica'), Region: 'us-east-1' },
    ];
    const desired = bag('', DESIRED_BASE);
    (desired['Replicas'] as Array<Record<string, unknown>>)[0]!['GlobalSecondaryIndexes'] = [
      {
        IndexName: 'g1',
        ...Object.fromEntries(
          ON_DEMAND_ONLY_KEYS.replicaIndex.map((k) => [
            k,
            blockFor(k, valueOf(DESIRED_BASE, 'replicaIndex', k)),
          ])
        ),
      },
    ];

    const result = await provider.update('MyTable', TABLE_NAME, RESOURCE_TYPE, desired, previous, {
      replayingState: true,
    });

    const replicas = (result.effectiveProperties?.['Replicas'] ?? []) as Array<
      Record<string, unknown>
    >;
    expect('GlobalSecondaryIndexes' in (replicas[0] ?? {})).toBe(false);
  });

  it('RETAINS a block the template REMOVED, so a later removal stays derivable', async () => {
    liveTable('PROVISIONED');
    const desired: Record<string, unknown> = { ...bag('', DESIRED_BASE) };
    delete desired['WriteOnDemandThroughputSettings'];

    const result = await provider.update(
      'MyTable',
      TABLE_NAME,
      RESOURCE_TYPE,
      desired,
      bag('PROVISIONED', PREVIOUS_BASE),
      { replayingState: true }
    );

    expect(result.effectiveProperties?.['WriteOnDemandThroughputSettings']).toEqual(
      blockFor(
        'WriteOnDemandThroughputSettings',
        valueOf(PREVIOUS_BASE, 'table', 'WriteOnDemandThroughputSettings')
      )
    );
    expect(sentAnyOnDemandCapacity()).toBe(false);
  });

  it('matches the previous entry by IndexName and by Region rather than by position', async () => {
    liveTable('PROVISIONED');
    const gsi = (name: string, n: number) => ({
      IndexName: name,
      KeySchema: KEY_SCHEMA,
      Projection: PROJECTION,
      WriteOnDemandThroughputSettings: { MaxWriteRequestUnits: n },
    });
    const replica = (region: string, n: number) => ({
      Region: region,
      ReadOnDemandThroughputSettings: { MaxReadRequestUnits: n },
      GlobalSecondaryIndexes: [
        { IndexName: 'g1', OnDemandThroughputOverride: { MaxReadRequestUnits: n + 1 } },
        { IndexName: 'g2', OnDemandThroughputOverride: { MaxReadRequestUnits: n + 2 } },
      ],
    });
    const base = {
      TableName: TABLE_NAME,
      KeySchema: KEY_SCHEMA,
      AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
    };
    const desired = {
      ...base,
      BillingMode: '',
      GlobalSecondaryIndexes: [gsi('g1', 1), gsi('g2', 2)],
      Replicas: [replica('us-east-1', 10)],
    };
    const previous = {
      ...base,
      BillingMode: 'PROVISIONED',
      GlobalSecondaryIndexes: [gsi('g2', 22), gsi('g1', 11)],
      Replicas: [replica('eu-west-1', 70), replica('us-east-1', 40)],
    };

    const result = await provider.update('MyTable', TABLE_NAME, RESOURCE_TYPE, desired, previous, {
      replayingState: true,
    });

    const indexes = (result.effectiveProperties?.['GlobalSecondaryIndexes'] ??
      []) as Array<Record<string, unknown>>;
    expect(indexes.map((g) => [g['IndexName'], g['WriteOnDemandThroughputSettings']])).toEqual([
      ['g1', { MaxWriteRequestUnits: 11 }],
      ['g2', { MaxWriteRequestUnits: 22 }],
    ]);

    const replicas = (result.effectiveProperties?.['Replicas'] ?? []) as Array<
      Record<string, unknown>
    >;
    expect(replicas).toHaveLength(1);
    expect(replicas[0]?.['Region']).toBe('us-east-1');
    expect(replicas[0]?.['ReadOnDemandThroughputSettings']).toEqual({ MaxReadRequestUnits: 40 });
    const replicaIndexes = (replicas[0]?.['GlobalSecondaryIndexes'] ?? []) as Array<
      Record<string, unknown>
    >;
    expect(
      replicaIndexes.map((g) => [g['IndexName'], g['OnDemandThroughputOverride']])
    ).toEqual([
      ['g1', { MaxReadRequestUnits: 41 }],
      ['g2', { MaxReadRequestUnits: 42 }],
    ]);
  });

  it('returns a COMPLETE bag, not only the keys it touched', async () => {
    liveTable('PROVISIONED');
    const desired = bag('', DESIRED_BASE);

    const result = await provider.update(
      'MyTable',
      TABLE_NAME,
      RESOURCE_TYPE,
      desired,
      bag('PROVISIONED', PREVIOUS_BASE),
      { replayingState: true }
    );

    expect(result.effectiveProperties?.['TableName']).toBe(TABLE_NAME);
    expect(result.effectiveProperties?.['KeySchema']).toEqual(KEY_SCHEMA);
    expect(result.effectiveProperties?.['AttributeDefinitions']).toEqual([
      { AttributeName: 'pk', AttributeType: 'S' },
    ]);
    const indexes = (result.effectiveProperties?.['GlobalSecondaryIndexes'] ??
      []) as Array<Record<string, unknown>>;
    expect(indexes[0]?.['KeySchema']).toEqual(KEY_SCHEMA);
    expect(indexes[0]?.['Projection']).toEqual(PROJECTION);
    expect(Object.keys(result.effectiveProperties ?? {}).sort()).toEqual(
      Object.keys(desired).sort()
    );
  });

  it('does NOT retain anything when the desired BillingMode is USABLE', async () => {
    liveTable('PROVISIONED');

    const result = await provider.update(
      'MyTable',
      TABLE_NAME,
      RESOURCE_TYPE,
      bag('PROVISIONED', DESIRED_BASE),
      bag('PROVISIONED', PREVIOUS_BASE)
    );

    expect(result.effectiveProperties).toBeUndefined();
  });

  it('does NOT mutate the previous record it retains from', async () => {
    liveTable('PROVISIONED');
    const previous = bag('PROVISIONED', PREVIOUS_BASE);
    const previousSnapshot = structuredClone(previous);

    const result = await provider.update(
      'MyTable',
      TABLE_NAME,
      RESOURCE_TYPE,
      bag('', DESIRED_BASE),
      previous,
      { replayingState: true }
    );

    expect(previous).toEqual(previousSnapshot);
    expect(result.effectiveProperties?.['WriteOnDemandThroughputSettings']).not.toBe(
      previous['WriteOnDemandThroughputSettings']
    );
  });
});
