/**
 * go-to-k/cdkd#7460: a PROVISIONED `TableV2` with a GSI and a cross-region
 * replica overriding read capacity never settled after a failed update.
 *
 * - `readUnsettled` read no capacity at all: DynamoDB reports no
 *   `BillingModeSummary` for a table created PROVISIONED, and the read gated
 *   every capacity member on a reported `PROVISIONED`. It also never read a
 *   cross-region replica's per-index read override.
 * - The previous side then differed from the template, so `update()` planned
 *   the index capacity and sent an `Update` equal to what AWS holds, which
 *   DynamoDB refuses ("The provisioned throughput for the index byG will not
 *   change").
 *
 * The shapes below are the live repro's (`CdkdBughuntr01543068Gt4`).
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { UpdateTableCommand } from '@aws-sdk/client-dynamodb';

const { mockSend, mockAutoScalingSend, warnSpy } = vi.hoisted(() => ({
  mockSend: vi.fn(),
  mockAutoScalingSend: vi.fn(),
  warnSpy: vi.fn(),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    dynamoDB: {
      send: (command: unknown) => mockSend(command, 'us-east-1'),
      config: { region: () => Promise.resolve('us-east-1') },
    },
  }),
}));
vi.mock('@aws-sdk/client-dynamodb', async () => {
  const actual = await vi.importActual<typeof import('@aws-sdk/client-dynamodb')>(
    '@aws-sdk/client-dynamodb'
  );
  return {
    ...actual,
    DynamoDBClient: vi.fn((cfg: { region?: string } | undefined) => ({
      send: (command: unknown) => mockSend(command, cfg?.region ?? 'us-east-1'),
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
    ApplicationAutoScalingClient: vi.fn((cfg: { region?: string } | undefined) => ({
      send: (command: unknown) => mockAutoScalingSend(command, cfg?.region ?? 'us-east-1'),
    })),
  };
});
vi.mock('../../../src/utils/logger.js', () => {
  const child = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: warnSpy,
    error: vi.fn(),
    child: vi.fn((): unknown => child),
  };
  return { getLogger: () => ({ ...child, child: () => child }) };
});

import { DynamoDBGlobalTableProvider } from '../../../src/provisioning/providers/dynamodb-globaltable-provider.js';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';
import { completeCapacityBaseline } from '../../../src/provisioning/providers/dynamodb-globaltable/capacity-baseline.js';

const TYPE = 'AWS::DynamoDB::GlobalTable';
const TABLE = 'gt4';
const ARN = `arn:aws:dynamodb:us-east-1:123456789012:table/${TABLE}`;
const WRITE_AUTOSCALING = {
  MaxCapacity: 2,
  MinCapacity: 1,
  TargetTrackingScalingPolicyConfiguration: { TargetValue: 70 },
};

/** The record and template of the live repro (`cdk synth` of the issue's app). */
const RECORD: Record<string, unknown> = {
  TableName: TABLE,
  BillingMode: 'PROVISIONED',
  KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
  AttributeDefinitions: [
    { AttributeName: 'pk', AttributeType: 'S' },
    { AttributeName: 'g', AttributeType: 'S' },
  ],
  GlobalSecondaryIndexes: [
    {
      IndexName: 'byG',
      KeySchema: [{ AttributeName: 'g', KeyType: 'HASH' }],
      Projection: { ProjectionType: 'ALL' },
      WriteProvisionedThroughputSettings: { WriteCapacityAutoScalingSettings: WRITE_AUTOSCALING },
    },
  ],
  Replicas: [
    {
      Region: 'us-west-2',
      GlobalSecondaryIndexes: [
        { IndexName: 'byG', ReadProvisionedThroughputSettings: { ReadCapacityUnits: 2 } },
      ],
      ReadProvisionedThroughputSettings: { ReadCapacityUnits: 2 },
    },
    {
      Region: 'us-east-1',
      GlobalSecondaryIndexes: [
        { IndexName: 'byG', ReadProvisionedThroughputSettings: { ReadCapacityUnits: 1 } },
      ],
      ReadProvisionedThroughputSettings: { ReadCapacityUnits: 1 },
      Tags: [{ Key: 'fixture', Value: 'gt4' }],
    },
  ],
  WriteProvisionedThroughputSettings: { WriteCapacityAutoScalingSettings: WRITE_AUTOSCALING },
};

interface Live {
  /** The local index's live throughput (the repro: read 1, write 1). */
  localIndex?: { read: number; write: number };
  /** The us-west-2 index read is auto-scaled in its own region. */
  remoteIndexReadAutoScaled?: boolean;
  /** A second live index `byH` the template declares no replica override for. */
  undeclaredIndex?: boolean;
  /** go-to-k/cdkd#7462: the local table's read capacity (the template: 1). */
  tableRead?: number;
  /** go-to-k/cdkd#7462: the us-west-2 index read override (the template: 2). */
  remoteIndexRead?: number;
  /** go-to-k/cdkd#7462: the auto-scaled write maximum (the template: 2). */
  writeMax?: number;
  /**
   * go-to-k/cdkd#7471 review: the table switched to PAY_PER_REQUEST out of
   * band: the summary reports it, every throughput reads 0 and no auto-scaling
   * or replica override remains.
   */
  onDemand?: boolean;
}

/** `table` as an on-demand table reports it (see `Live.onDemand`). */
function asOnDemand(table: Record<string, unknown>): Record<string, unknown> {
  const zero = { ReadCapacityUnits: 0, WriteCapacityUnits: 0 };
  return {
    ...table,
    BillingModeSummary: { BillingMode: 'PAY_PER_REQUEST' },
    ProvisionedThroughput: zero,
    GlobalSecondaryIndexes: (table['GlobalSecondaryIndexes'] as Array<Record<string, unknown>>).map(
      (gsi) => ({ ...gsi, ProvisionedThroughput: zero })
    ),
    ...(Array.isArray(table['Replicas'])
      ? {
          Replicas: (table['Replicas'] as Array<Record<string, unknown>>).map((r) => ({
            RegionName: r['RegionName'],
            ReplicaStatus: r['ReplicaStatus'],
          })),
        }
      : {}),
  };
}

function serve(live: Live = {}): void {
  serveProvisioned(live);
  if (live.onDemand !== true) return;
  const provisioned = mockSend.getMockImplementation()!;
  let onDemand = true;
  mockSend.mockImplementation(async (cmd: { constructor: { name: string } }, region: string) => {
    if (cmd instanceof UpdateTableCommand && cmd.input.BillingMode === 'PROVISIONED') onDemand = false;
    const answer = (await provisioned(cmd, region)) as { Table?: Record<string, unknown> };
    return onDemand && cmd.constructor.name === 'DescribeTableCommand' && answer.Table
      ? { Table: asOnDemand(answer.Table) }
      : answer;
  });
  mockAutoScalingSend.mockImplementation(async () => ({ ScalableTargets: [], ScalingPolicies: [] }));
}

function serveProvisioned(live: Live): void {
  const localIndex = live.localIndex ?? { read: 1, write: 1 };
  mockSend.mockImplementation(async (cmd: { constructor: { name: string } }, region: string) => {
    switch (cmd.constructor.name) {
      case 'DescribeTableCommand':
        if (region === 'us-west-2') {
          return {
            Table: {
              TableName: TABLE,
              TableStatus: 'ACTIVE',
              ProvisionedThroughput: { ReadCapacityUnits: 2, WriteCapacityUnits: 1 },
              GlobalSecondaryIndexes: [
                {
                  IndexName: 'byG',
                  IndexStatus: 'ACTIVE',
                  ProvisionedThroughput: {
                    ReadCapacityUnits: live.remoteIndexRead ?? 2,
                    WriteCapacityUnits: 1,
                  },
                },
                ...(live.undeclaredIndex === true
                  ? [
                      {
                        IndexName: 'byH',
                        IndexStatus: 'ACTIVE',
                        ProvisionedThroughput: { ReadCapacityUnits: 3, WriteCapacityUnits: 1 },
                      },
                    ]
                  : []),
              ],
              DeletionProtectionEnabled: false,
            },
          };
        }
        // No `BillingModeSummary`: what DynamoDB reports for a table created
        // PROVISIONED (measured on the repro table).
        return {
          Table: {
            TableName: TABLE,
            TableArn: ARN,
            TableStatus: 'ACTIVE',
            KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
            AttributeDefinitions: [
              { AttributeName: 'pk', AttributeType: 'S' },
              { AttributeName: 'g', AttributeType: 'S' },
            ],
            ProvisionedThroughput: { ReadCapacityUnits: live.tableRead ?? 1, WriteCapacityUnits: 1 },
            DeletionProtectionEnabled: false,
            GlobalSecondaryIndexes: [
              {
                IndexName: 'byG',
                IndexStatus: 'ACTIVE',
                KeySchema: [{ AttributeName: 'g', KeyType: 'HASH' }],
                Projection: { ProjectionType: 'ALL' },
                ProvisionedThroughput: {
                  ReadCapacityUnits: localIndex.read,
                  WriteCapacityUnits: localIndex.write,
                },
              },
              ...(live.undeclaredIndex === true
                ? [
                    {
                      IndexName: 'byH',
                      IndexStatus: 'ACTIVE',
                      KeySchema: [{ AttributeName: 'h', KeyType: 'HASH' }],
                      Projection: { ProjectionType: 'ALL' },
                      ProvisionedThroughput: { ReadCapacityUnits: 3, WriteCapacityUnits: 1 },
                    },
                  ]
                : []),
            ],
            Replicas: [
              {
                RegionName: 'us-west-2',
                ReplicaStatus: 'ACTIVE',
                ProvisionedThroughputOverride: { ReadCapacityUnits: 2 },
                GlobalSecondaryIndexes: [
                  { IndexName: 'byG', ProvisionedThroughputOverride: { ReadCapacityUnits: 2 } },
                ],
              },
            ],
          },
        };
      case 'ListTagsOfResourceCommand':
        return { Tags: region === 'us-east-1' ? [{ Key: 'fixture', Value: 'gt4' }] : [] };
      case 'DescribeTimeToLiveCommand':
        return { TimeToLiveDescription: { TimeToLiveStatus: 'DISABLED' } };
      case 'DescribeContributorInsightsCommand':
        return { ContributorInsightsStatus: 'DISABLED' };
      case 'DescribeContinuousBackupsCommand':
        return {
          ContinuousBackupsDescription: {
            PointInTimeRecoveryDescription: { PointInTimeRecoveryStatus: 'DISABLED' },
          },
        };
      case 'DescribeKinesisStreamingDestinationCommand':
        return { KinesisDataStreamDestinations: [] };
      default:
        return {};
    }
  });
  mockAutoScalingSend.mockImplementation(
    async (
      cmd: { constructor: { name: string }; input: { ScalableDimension?: string } },
      region: string
    ) => {
      const dimension = cmd.input.ScalableDimension ?? '';
      const autoScaled =
        (region === 'us-east-1' && dimension.endsWith('WriteCapacityUnits')) ||
        (region === 'us-west-2' &&
          live.remoteIndexReadAutoScaled === true &&
          dimension === 'dynamodb:index:ReadCapacityUnits');
      if (!autoScaled) return { ScalableTargets: [], ScalingPolicies: [] };
      return cmd.constructor.name === 'DescribeScalableTargetsCommand'
        ? { ScalableTargets: [{ MinCapacity: 1, MaxCapacity: live.writeMax ?? 2 }] }
        : {
            ScalingPolicies: [
              {
                PolicyType: 'TargetTrackingScaling',
                TargetTrackingScalingPolicyConfiguration: { TargetValue: 70 },
              },
            ],
          };
    }
  );
}

const byRegion = (replicas: unknown): Record<string, Record<string, unknown>> =>
  Object.fromEntries(
    (replicas as Array<Record<string, unknown>>).map((r) => [r['Region'] as string, r])
  );

describe('GlobalTable unsettled capacity on a PROVISIONED table (go-to-k/cdkd#7460)', () => {
  let provider: DynamoDBGlobalTableProvider;
  beforeEach(() => {
    mockSend.mockReset();
    mockAutoScalingSend.mockReset();
    warnSpy.mockReset();
    provider = new DynamoDBGlobalTableProvider();
  });

  it('readUnsettled reads every replica and index capacity the template declares when AWS reports no BillingModeSummary', async () => {
    serve();
    const live = (await provider.readUnsettled(
      TABLE,
      'T',
      TYPE,
      new Set(['Replicas', 'GlobalSecondaryIndexes', 'WriteProvisionedThroughputSettings']),
      RECORD,
      RECORD
    )) as Record<string, unknown>;

    expect(byRegion(live['Replicas'])).toEqual(byRegion(RECORD['Replicas']));
    expect(live['GlobalSecondaryIndexes']).toEqual(RECORD['GlobalSecondaryIndexes']);
    expect(live['WriteProvisionedThroughputSettings']).toEqual(
      RECORD['WriteProvisionedThroughputSettings']
    );
  });

  it("readUnsettled reads a cross-region replica's auto-scaled index read in its own region", async () => {
    serve({ remoteIndexReadAutoScaled: true });
    const desired = structuredClone(RECORD);
    const remote = (desired['Replicas'] as Array<Record<string, unknown>>)[0]!;
    remote['GlobalSecondaryIndexes'] = [
      {
        IndexName: 'byG',
        ReadProvisionedThroughputSettings: { ReadCapacityAutoScalingSettings: WRITE_AUTOSCALING },
      },
    ];
    const live = (await provider.readUnsettled(
      TABLE,
      'T',
      TYPE,
      new Set(['Replicas']),
      desired,
      desired
    )) as Record<string, unknown>;

    expect(byRegion(live['Replicas'])['us-west-2']!['GlobalSecondaryIndexes']).toEqual(
      remote['GlobalSecondaryIndexes']
    );
  });

  it('readUnsettled reports only the replica indexes the record or template declares, and warns about none', async () => {
    // A hand-written template declaring a replica override for byG only: byH
    // is a real index, and the convergence must not tell the user to delete it.
    serve({ undeclaredIndex: true });
    const declared = structuredClone(RECORD);
    (declared['GlobalSecondaryIndexes'] as unknown[]).push({
      IndexName: 'byH',
      KeySchema: [{ AttributeName: 'h', KeyType: 'HASH' }],
      Projection: { ProjectionType: 'ALL' },
      WriteProvisionedThroughputSettings: { WriteCapacityAutoScalingSettings: WRITE_AUTOSCALING },
    });
    const live = (await provider.readUnsettled(
      TABLE,
      'T',
      TYPE,
      new Set(['Replicas']),
      declared,
      declared
    )) as Record<string, unknown>;

    expect(byRegion(live['Replicas'])).toEqual(byRegion(RECORD['Replicas']));
    expect(warnSpy.mock.calls.map((c) => String(c[0])).join('\n')).not.toMatch(/byH|neither/);
  });

  it('the plain readCurrentState reads the same capacity and the mode PROVISIONED (go-to-k/cdkd#7462)', async () => {
    serve();
    const live = (await provider.readCurrentState(TABLE, 'T', TYPE, RECORD)) as Record<
      string,
      unknown
    >;
    expect(live['BillingMode']).toBe('PROVISIONED');
    expect(live['WriteProvisionedThroughputSettings']).toEqual(
      RECORD['WriteProvisionedThroughputSettings']
    );
    expect(live['GlobalSecondaryIndexes']).toEqual(RECORD['GlobalSecondaryIndexes']);
    const replicas = byRegion(live['Replicas']);
    for (const [region, declared] of Object.entries(byRegion(RECORD['Replicas']))) {
      expect(replicas[region]!['ReadProvisionedThroughputSettings']).toEqual(
        declared['ReadProvisionedThroughputSettings']
      );
      expect(replicas[region]!['GlobalSecondaryIndexes']).toEqual(
        declared['GlobalSecondaryIndexes']
      );
    }
  });

  describe('update() sends no index throughput AWS already holds', () => {
    // The previous side a capacity-blind read produced: the replicas carry no
    // read capacity, so the index reads as modified.
    const blindPrevious = (): Record<string, unknown> => {
      const previous = structuredClone(RECORD);
      previous['Replicas'] = [{ Region: 'us-west-2' }, { Region: 'us-east-1', Tags: [{ Key: 'fixture', Value: 'gt4' }] }];
      return previous;
    };
    const indexUpdates = () =>
      mockSend.mock.calls
        .map((c) => c[0])
        .filter(
          (c): c is UpdateTableCommand =>
            c instanceof UpdateTableCommand &&
            (c.input.GlobalSecondaryIndexUpdates ?? []).some((u) => u.Update !== undefined)
        );

    it('skips the index Update whose throughput equals the live index, without the recreate warning', async () => {
      serve();
      await provider.update('T', TABLE, TYPE, RECORD, blindPrevious());

      expect(indexUpdates()).toEqual([]);
      expect(warnSpy.mock.calls.map((c) => String(c[0])).join('\n')).not.toMatch(
        /Recreate the index/
      );
    });

    it('still sends it when the live index differs (negative control)', async () => {
      serve({ localIndex: { read: 3, write: 1 } });
      await provider.update('T', TABLE, TYPE, RECORD, blindPrevious());

      expect(indexUpdates().map((c) => c.input.GlobalSecondaryIndexUpdates)).toEqual([
        [
          {
            Update: {
              IndexName: 'byG',
              ProvisionedThroughput: { ReadCapacityUnits: 1, WriteCapacityUnits: 1 },
            },
          },
        ],
      ]);
    });
  });
});

/**
 * go-to-k/cdkd#7462: `cdkd drift` on the same table. The plain read now reads
 * the capacity too, and a baseline the earlier read captured (measured on the
 * live repro: no `BillingMode`, `WriteProvisionedThroughputSettings: {}`, no
 * index or replica capacity) is completed from the template, so an untouched
 * table reports nothing and an out-of-band capacity change is reported.
 */
describe('GlobalTable provisioned capacity drift (go-to-k/cdkd#7462)', () => {
  let provider: DynamoDBGlobalTableProvider;
  beforeEach(() => {
    mockSend.mockReset();
    mockAutoScalingSend.mockReset();
    warnSpy.mockReset();
    provider = new DynamoDBGlobalTableProvider();
  });

  /** The baseline the read before #7462 captured from `read`. */
  const preFixBaseline = (read: Record<string, unknown>): Record<string, unknown> => {
    const out = structuredClone(read);
    delete out['BillingMode'];
    out['WriteProvisionedThroughputSettings'] = {};
    for (const gsi of out['GlobalSecondaryIndexes'] as Array<Record<string, unknown>>) {
      delete gsi['WriteProvisionedThroughputSettings'];
    }
    for (const replica of out['Replicas'] as Array<Record<string, unknown>>) {
      delete replica['ReadProvisionedThroughputSettings'];
      delete replica['GlobalSecondaryIndexes'];
    }
    return out;
  };

  const read = async (live: Live = {}): Promise<Record<string, unknown>> => {
    serve(live);
    return (await provider.readCurrentState(TABLE, 'T', TYPE, RECORD)) as Record<string, unknown>;
  };

  const drift = async (baseline: Record<string, unknown>, aws: Record<string, unknown>) => {
    const pair = await provider.canonicalizeDriftPair(TYPE, baseline, aws, RECORD);
    return calculateResourceDrift(pair.baseline, pair.aws, {
      ignorePaths: provider.getDriftUnknownPaths(TYPE, RECORD),
      unorderedPaths: provider.getDriftUnorderedPaths(TYPE),
      unionWalkObjects: true,
      resourceType: TYPE,
    });
  };

  it('reports no drift for an untouched table against a baseline captured before the fix', async () => {
    const captured = preFixBaseline(await read());
    expect(await drift(captured, await read())).toEqual([]);
  });

  it('reports no drift for an untouched table against a baseline the current read captured', async () => {
    expect(await drift(await read(), await read())).toEqual([]);
  });

  // The comparator reports `Replicas` whole (an unordered list of objects), so
  // `at` picks the changed member out of each side of the reported value.
  const replica = (region: string) => (v: unknown) => byRegion(v)[region];
  for (const [name, change, paths, at, before, after] of [
    [
      'the table read capacity',
      { tableRead: 2 },
      ['Replicas'],
      (v: unknown) => replica('us-east-1')(v)?.['ReadProvisionedThroughputSettings'],
      { ReadCapacityUnits: 1 },
      { ReadCapacityUnits: 2 },
    ],
    [
      'a cross-region replica index read override',
      { remoteIndexRead: 3 },
      ['Replicas'],
      (v: unknown) => replica('us-west-2')(v)?.['GlobalSecondaryIndexes'],
      [{ IndexName: 'byG', ReadProvisionedThroughputSettings: { ReadCapacityUnits: 2 } }],
      [{ IndexName: 'byG', ReadProvisionedThroughputSettings: { ReadCapacityUnits: 3 } }],
    ],
    [
      'the auto-scaled write maximum',
      // The mock raises every write dimension, the index's too.
      { writeMax: 4 },
      [
        'GlobalSecondaryIndexes',
        'WriteProvisionedThroughputSettings.WriteCapacityAutoScalingSettings.MaxCapacity',
      ],
      (v: unknown) => v,
      2,
      4,
    ],
  ] as const) {
    it(`reports ${name} changed out of band, against either baseline`, async () => {
      const current = await read();
      const changed = await read(change);
      for (const baseline of [preFixBaseline(current), current]) {
        const drifts = await drift(baseline, changed);
        expect(drifts.map((d) => d.path)).toEqual(paths);
        const reported = drifts.find((d) => d.path === paths[paths.length - 1])!;
        expect(at(reported.stateValue)).toEqual(before);
        expect(at(reported.awsValue)).toEqual(after);
      }
    });
  }

  it('compares a pre-fix baseline against the DECLARED capacity, not a live value', async () => {
    const captured = preFixBaseline(await read());
    const pair = await provider.canonicalizeDriftPair(
      TYPE,
      captured,
      await read({ tableRead: 2, remoteIndexRead: 3, writeMax: 4 }),
      RECORD
    );
    expect(pair.baseline['BillingMode']).toBe('PROVISIONED');
    expect(pair.baseline['WriteProvisionedThroughputSettings']).toEqual(
      RECORD['WriteProvisionedThroughputSettings']
    );
    expect(pair.baseline['GlobalSecondaryIndexes']).toEqual(RECORD['GlobalSecondaryIndexes']);
    const replicas = byRegion(pair.baseline['Replicas']);
    for (const [region, declared] of Object.entries(byRegion(RECORD['Replicas']))) {
      expect(replicas[region]!['ReadProvisionedThroughputSettings']).toEqual(
        declared['ReadProvisionedThroughputSettings']
      );
      expect(replicas[region]!['GlobalSecondaryIndexes']).toEqual(
        declared['GlobalSecondaryIndexes']
      );
    }
  });

  it('drift --revert of a pre-fix baseline sends the declared table read capacity', async () => {
    // What `runRevert` sends: the completed baseline as desired, the readback
    // as previous. Without the completed `BillingMode`, `update()` read the
    // bag as on-demand and sent no capacity (measured: "not applied by AWS").
    const changed = await read({ tableRead: 2 });
    const pair = await provider.canonicalizeDriftPair(
      TYPE,
      preFixBaseline(await read()),
      changed,
      RECORD
    );
    serve({ tableRead: 2 });
    mockSend.mockClear();
    await provider.update('T', TABLE, TYPE, pair.baseline, changed);
    const sent = mockSend.mock.calls
      .map((c) => c[0])
      .filter((c): c is UpdateTableCommand => c instanceof UpdateTableCommand)
      .map((c) => c.input);
    expect(sent).toEqual([
      {
        TableName: TABLE,
        ReplicaUpdates: [
          {
            Update: { RegionName: 'us-east-1', ProvisionedThroughputOverride: { ReadCapacityUnits: 1 } },
          },
        ],
      },
    ]);
  });

  it('completes no capacity on a baseline recorded on demand (a move to provisioned stays reported)', () => {
    const aws = { BillingMode: 'PROVISIONED', WriteProvisionedThroughputSettings: { WriteCapacityUnits: 5 } };
    const baseline = { BillingMode: 'PAY_PER_REQUEST', WriteProvisionedThroughputSettings: {} };
    expect(completeCapacityBaseline(baseline, aws, RECORD)).toBe(baseline);
  });

  it('preserves accepted replica reads even if they match the source (#8348)', async () => {
    const replica = (Region: string, units: number) => ({
      Region,
      ReadProvisionedThroughputSettings: { ReadCapacityUnits: units },
      GlobalSecondaryIndexes: [
        { IndexName: 'byG', ReadProvisionedThroughputSettings: { ReadCapacityUnits: units } },
      ],
    });
    const bag = (remote: number) => ({
      BillingMode: 'PROVISIONED',
      Replicas: [replica('us-east-1', 1), replica('us-west-2', remote)],
    });
    const saved = bag(1);
    const actual = bag(2);
    // A past --accept and an early capture from an older release can
    // produce identical observations. The live value matching the template
    // is still a change from an explicitly accepted observation.
    for (const [table, index] of [[1, 1], [1, 2], [2, 1], [7, 7]] as const) {
      const accepted = bag(table);
      accepted.Replicas[1]!.GlobalSecondaryIndexes[0]!.ReadProvisionedThroughputSettings.ReadCapacityUnits = index;
      const expected = structuredClone(accepted);
      const pair = await provider.canonicalizeDriftPair(TYPE, accepted, actual, RECORD);
      expect(pair.baseline['Replicas']).toEqual(expected.Replicas);
      expect(pair.aws).toEqual(bag(2));
    }
    const changed = await provider.canonicalizeDriftPair(TYPE, saved, bag(6), RECORD);
    expect(changed.baseline['Replicas']).toEqual(saved.Replicas);
    expect(changed.aws['Replicas']).toEqual(bag(6).Replicas);
  });

  it('adds a replica index entry only for an index the baseline itself records', () => {
    const aws = {
      BillingMode: 'PROVISIONED',
      Replicas: [
        {
          Region: 'us-east-1',
          GlobalSecondaryIndexes: [
            { IndexName: 'byG', ReadProvisionedThroughputSettings: { ReadCapacityUnits: 1 } },
            { IndexName: 'byNew', ReadProvisionedThroughputSettings: { ReadCapacityUnits: 9 } },
          ],
        },
      ],
    };
    const baseline = {
      BillingMode: 'PROVISIONED',
      GlobalSecondaryIndexes: [{ IndexName: 'byG' }],
      Replicas: [{ Region: 'us-east-1' }],
    };
    const out = completeCapacityBaseline(baseline, aws, RECORD);
    expect(byRegion(out['Replicas'])['us-east-1']!['GlobalSecondaryIndexes']).toEqual([
      { IndexName: 'byG', ReadProvisionedThroughputSettings: { ReadCapacityUnits: 1 } },
    ]);
  });

  describe('review of go-to-k/cdkd#7471', () => {
    const updates = (): Array<Record<string, unknown>> =>
      mockSend.mock.calls
        .map((c) => c[0])
        .filter((c): c is UpdateTableCommand => c instanceof UpdateTableCommand)
        .map((c) => c.input as unknown as Record<string, unknown>);

    // S1: a pre-fix baseline, the table switched to on-demand out of band.
    it('drift --revert of a table switched to on-demand sends the DECLARED capacity with the flip, not 5/5', async () => {
      const captured = preFixBaseline(await read());
      const onDemand = await read({ onDemand: true });
      expect(onDemand['BillingMode']).toBe('PAY_PER_REQUEST');
      const drifts = await drift(captured, onDemand);
      expect(drifts.map((d) => d.path).sort()).toEqual([
        'BillingMode',
        'GlobalSecondaryIndexes',
        'Replicas',
        'WriteProvisionedThroughputSettings.WriteCapacityAutoScalingSettings',
      ]);
      const pair = await provider.canonicalizeDriftPair(TYPE, captured, onDemand, RECORD);
      expect(pair.baseline['WriteProvisionedThroughputSettings']).toEqual(
        RECORD['WriteProvisionedThroughputSettings']
      );
      serve({ onDemand: true });
      mockSend.mockClear();
      await provider.update('T', TABLE, TYPE, pair.baseline, onDemand);
      const flip = updates().find((u) => u['BillingMode'] === 'PROVISIONED');
      expect(flip).toBeDefined();
      expect(flip!['ProvisionedThroughput']).toEqual({ ReadCapacityUnits: 1, WriteCapacityUnits: 1 });
      expect(flip!['GlobalSecondaryIndexUpdates']).toEqual([
        {
          Update: {
            IndexName: 'byG',
            ProvisionedThroughput: { ReadCapacityUnits: 1, WriteCapacityUnits: 1 },
          },
        },
      ]);
    });

    // m2: the mode of a pre-fix baseline is PROVISIONED whatever the template says.
    it('a pre-fix baseline reads as PROVISIONED even when the template declares no mode', async () => {
      const undeclared = structuredClone(RECORD);
      delete undeclared['BillingMode'];
      const captured = preFixBaseline(await read());
      const onDemand = await read({ onDemand: true });
      const pair = await provider.canonicalizeDriftPair(TYPE, captured, onDemand, undeclared);
      expect(pair.baseline['BillingMode']).toBe('PROVISIONED');
      const drifts = await drift(captured, onDemand);
      expect(drifts.map((d) => d.path)).toContain('BillingMode');
    });

    // S2: a record without `observedProperties` compares against its
    // template. One declaring write capacity but no mode is created on
    // demand, and its populated write block is no pre-fix readback.
    it('keeps a template baseline with a write block and no mode on demand: no mode drift, no flip on revert', async () => {
      const template = structuredClone(RECORD);
      delete template['BillingMode'];
      const onDemand = await read({ onDemand: true });
      const pair = await provider.canonicalizeDriftPair(TYPE, template, onDemand, template);
      expect(pair.baseline['BillingMode']).toBe('PAY_PER_REQUEST');
      const drifts = calculateResourceDrift(pair.baseline, pair.aws, {
        ignorePaths: provider.getDriftUnknownPaths(TYPE, template),
        unorderedPaths: provider.getDriftUnorderedPaths(TYPE),
        resourceType: TYPE,
      });
      expect(drifts.map((d) => d.path)).not.toContain('BillingMode');
      serve({ onDemand: true });
      mockSend.mockClear();
      await provider.update('T', TABLE, TYPE, pair.baseline, onDemand);
      expect(updates().filter((u) => u['BillingMode'] !== undefined)).toEqual([]);
    });

    // M1: `SeedCapacity` is write-only; no read returns it.
    it('reports no drift for an untouched table declaring SeedCapacity, against a pre-fix baseline', async () => {
      const seeded = structuredClone(RECORD);
      const write = seeded['WriteProvisionedThroughputSettings'] as Record<string, Record<string, unknown>>;
      write['WriteCapacityAutoScalingSettings'] = { ...WRITE_AUTOSCALING, SeedCapacity: 1 };
      for (const gsi of seeded['GlobalSecondaryIndexes'] as Array<Record<string, unknown>>) {
        gsi['WriteProvisionedThroughputSettings'] = {
          WriteCapacityAutoScalingSettings: { ...WRITE_AUTOSCALING, SeedCapacity: 1 },
        };
      }
      serve();
      const live = (await provider.readCurrentState(TABLE, 'T', TYPE, seeded)) as Record<
        string,
        unknown
      >;
      const pair = await provider.canonicalizeDriftPair(TYPE, preFixBaseline(live), live, seeded);
      expect(
        calculateResourceDrift(pair.baseline, pair.aws, {
          ignorePaths: provider.getDriftUnknownPaths(TYPE, seeded),
          unorderedPaths: provider.getDriftUnorderedPaths(TYPE),
          unionWalkObjects: true,
          resourceType: TYPE,
        })
      ).toEqual([]);
    });
  });
});
