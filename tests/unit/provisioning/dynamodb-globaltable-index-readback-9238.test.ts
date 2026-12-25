/**
 * go-to-k/cdkd#9238: a global table's local secondary indexes read back without the counters AWS
 * computes, and a replica index's declared `ContributorInsightsSpecification` read back at all.
 */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const { mockSend, warn } = vi.hoisted(() => ({ mockSend: vi.fn(), warn: vi.fn() }));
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
      send: (command: unknown) => mockSend(command, cfg?.region ?? 'us-east-1'),
      config: { region: () => Promise.resolve(cfg?.region ?? 'us-east-1') },
    })),
  };
});
vi.mock('@aws-sdk/client-application-auto-scaling', async () => {
  const actual = await vi.importActual<typeof import('@aws-sdk/client-application-auto-scaling')>(
    '@aws-sdk/client-application-auto-scaling'
  );
  return {
    ...actual,
    ApplicationAutoScalingClient: vi.fn(() => ({ send: vi.fn(async () => ({})) })),
  };
});
vi.mock('../../../src/utils/logger.js', () => {
  const child = {
    debug: vi.fn(),
    info: vi.fn(),
    warn,
    error: vi.fn(),
    child: vi.fn((): unknown => child),
  };
  return { getLogger: () => ({ ...child, child: () => child }) };
});

import { ResourceNotFoundException } from '@aws-sdk/client-dynamodb';
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { REFUSED_IN_PLACE_UPDATES } from '../../../src/deployment/refused-in-place-update-rows.js';
import { DynamoDBGlobalTableProvider } from '../../../src/provisioning/providers/dynamodb-globaltable-provider.js';
import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import { SECRET_MASK } from '../../../src/deployment/secret-redaction.js';
import { withUnreadFromBaseline } from '../../../src/provisioning/unread-keys.js';
import type { ReadCurrentStateContext } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

type Bag = Record<string, unknown>;
type Command = { constructor: { name: string }; input: Bag };

const TYPE = 'AWS::DynamoDB::GlobalTable';
const TABLE = 'gt';
const REGIONS = ['us-east-1', 'eu-west-1'];
const UNREAD = 'Replicas (index ContributorInsightsSpecification, eu-west-1)';

const LSI = {
  IndexName: 'byL',
  KeySchema: [
    { AttributeName: 'pk', KeyType: 'HASH' },
    { AttributeName: 'l', KeyType: 'RANGE' },
  ],
  Projection: { ProjectionType: 'ALL' },
};
const rawLsi = (itemCount: number): Bag => ({
  ...LSI,
  IndexSizeBytes: itemCount * 100,
  ItemCount: itemCount,
  IndexArn: 'arn:aws:dynamodb:us-east-1:123456789012:table/gt/index/byL',
});
const gsi = (name: string): Bag => ({
  IndexName: name,
  KeySchema: [{ AttributeName: 'g', KeyType: 'HASH' }],
  Projection: { ProjectionType: 'ALL' },
});

const CAPACITY = { ReadCapacityUnits: 3, WriteCapacityUnits: 4 };

interface World {
  lsi: Bag[];
  gsiNames: string[];
  provisioned?: boolean;
  /** Per `<region>/<index>`: a status, a status and a mode, or the failure to answer with. */
  insights: Record<string, string | { status: string; mode: string } | Error>;
}
let world: World;

function serve(): void {
  mockSend.mockImplementation(async (cmd: Command, region = 'us-east-1') => {
    switch (cmd.constructor.name) {
      case 'DescribeTableCommand':
        return {
          Table: {
            TableName: TABLE,
            TableArn: `arn:aws:dynamodb:${region}:123456789012:table/${TABLE}`,
            TableStatus: 'ACTIVE',
            KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
            AttributeDefinitions: ['pk', 'l', 'g'].map((name) => ({
              AttributeName: name,
              AttributeType: 'S',
            })),
            BillingModeSummary: {
              BillingMode: world.provisioned ? 'PROVISIONED' : 'PAY_PER_REQUEST',
            },
            ...(world.provisioned && { ProvisionedThroughput: CAPACITY }),
            DeletionProtectionEnabled: false,
            Replicas: [{ RegionName: 'eu-west-1', ReplicaStatus: 'ACTIVE' }],
            LocalSecondaryIndexes: world.lsi,
            GlobalSecondaryIndexes: world.gsiNames.map((name) => ({
              ...gsi(name),
              IndexStatus: 'ACTIVE',
              ...(world.provisioned && { ProvisionedThroughput: CAPACITY }),
            })),
          },
        };
      case 'ListTagsOfResourceCommand':
        return { Tags: [] };
      case 'DescribeTimeToLiveCommand':
        return { TimeToLiveDescription: { TimeToLiveStatus: 'DISABLED' } };
      case 'DescribeContributorInsightsCommand': {
        const index = cmd.input['IndexName'];
        if (index === undefined) return { ContributorInsightsStatus: 'DISABLED' };
        const answer = world.insights[`${region}/${String(index)}`] ?? 'DISABLED';
        if (answer instanceof Error) throw answer;
        return typeof answer === 'string'
          ? { ContributorInsightsStatus: answer }
          : { ContributorInsightsStatus: answer.status, ContributorInsightsMode: answer.mode };
      }
      case 'UpdateContributorInsightsCommand':
        world.insights[`${region}/${String(cmd.input['IndexName'])}`] = 'ENABLED';
        return { ContributorInsightsStatus: 'ENABLING' };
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
}

function template(spec: unknown = { Enabled: true }, indexes = ['byG']): Bag {
  return {
    TableName: TABLE,
    BillingMode: 'PAY_PER_REQUEST',
    KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
    AttributeDefinitions: ['pk', 'l', 'g'].map((name) => ({
      AttributeName: name,
      AttributeType: 'S',
    })),
    LocalSecondaryIndexes: [LSI],
    GlobalSecondaryIndexes: ['byG', 'byH'].map(gsi),
    Replicas: REGIONS.map((region) => ({
      Region: region,
      GlobalSecondaryIndexes: indexes.map((name) => ({
        IndexName: name,
        ContributorInsightsSpecification: spec,
      })),
    })),
  };
}

const read = async (properties: Bag, context?: ReadCurrentStateContext): Promise<Bag> =>
  (await new DynamoDBGlobalTableProvider().readCurrentState(
    TABLE,
    'T',
    TYPE,
    properties,
    context
  )) as Bag;

/** What `cdkd drift` reports for a record, by path, with what it could not read. */
async function drift(
  properties: Bag,
  observed?: Bag,
  /** What the command compares: the baseline with its secret references resolved. */
  baseline = observed ?? properties
): Promise<{ paths: string[]; unread: string[]; secret?: string[] }> {
  const unreadKeys = new Set<string>();
  const secretKeys = new Set<string>();
  const context: ReadCurrentStateContext = {
    unreadKeys,
    secretKeys,
    ...(observed && { driftBaseline: observed }),
  };
  const aws = withUnreadFromBaseline(await read(properties, context), baseline, unreadKeys);
  const changes = await computeDriftChanges({
    resource: {
      physicalId: TABLE,
      resourceType: TYPE,
      properties,
      ...(observed && { observedProperties: observed }),
    } as ResourceState,
    logicalId: 'T',
    provider: new DynamoDBGlobalTableProvider(),
    comparisonBaseline: baseline,
    aws,
    readContext: context,
    resolvePrincipalUniqueId: async () => undefined,
  });
  return {
    paths: changes.map((change) => change.path),
    unread: [...unreadKeys].sort(),
    ...(secretKeys.size > 0 && { secret: [...secretKeys].sort() }),
  };
}

const insightReads = (): string[] =>
  mockSend.mock.calls
    .map(([cmd, region]) => [cmd as Command, String(region ?? 'us-east-1')] as const)
    .filter(
      ([cmd]) =>
        cmd.constructor.name === 'DescribeContributorInsightsCommand' &&
        cmd.input['IndexName'] !== undefined
    )
    .map(([cmd, region]) => `${region}/${String(cmd.input['IndexName'])}`)
    .sort();

const insightsOf = (bag: Bag, region: string): unknown[] =>
  ((bag['Replicas'] as Bag[]).find((r) => r['Region'] === region)!['GlobalSecondaryIndexes'] as
    | Bag[]
    | undefined) ?? [];

/** A snapshot as a cdkd without the fix wrote it. */
async function olderSnapshot(properties: Bag): Promise<Bag> {
  const observed = structuredClone(await read(properties));
  observed['LocalSecondaryIndexes'] = [rawLsi(1)];
  for (const replica of observed['Replicas'] as Bag[]) delete replica['GlobalSecondaryIndexes'];
  return observed;
}

const denied = (): Error => Object.assign(new Error('no'), { name: 'AccessDeniedException' });
const setInsights = (answer: World['insights'][string]): void => {
  world.insights = Object.fromEntries(REGIONS.map((region) => [`${region}/byG`, answer]));
};

beforeEach(() => {
  mockSend.mockReset();
  warn.mockReset();
  world = { lsi: [rawLsi(1)], gsiNames: ['byG', 'byH'], insights: {} };
  setInsights('ENABLED');
  serve();
});

describe('local secondary indexes', () => {
  it('reads only the members a template can declare', async () => {
    expect((await read(template()))['LocalSecondaryIndexes']).toEqual([LSI]);
  });

  it.each([
    ['no snapshot', () => Promise.resolve(undefined)],
    ['a snapshot', () => read(template())],
    ['a snapshot holding the counters', () => olderSnapshot(template())],
  ])('is no drift after items are written, with %s', async (_name, snapshot) => {
    const observed = await snapshot();
    world.lsi = [rawLsi(50)];
    expect(await drift(template(), observed)).toEqual({ paths: [], unread: [] });
  });

  it('is no drift when AWS lists two indexes in another order', async () => {
    const second = { ...LSI, IndexName: 'byA' };
    const declared = { ...template(), LocalSecondaryIndexes: [LSI, second] };
    world.lsi = [second, LSI];
    expect((await drift(declared)).paths).toEqual([]);
  });

  it('still reports another projection', async () => {
    const observed = await olderSnapshot(template());
    world.lsi = [{ ...rawLsi(1), Projection: { ProjectionType: 'KEYS_ONLY' } }];
    expect((await drift(template(), observed)).paths).toEqual([
      expect.stringMatching(/^LocalSecondaryIndexes/),
    ]);
  });

  it('is not refused as an immutable change against a record holding the counters', async () => {
    const recorded = { ...template(), LocalSecondaryIndexes: [rawLsi(1)] };
    await expect(
      new DynamoDBGlobalTableProvider().update('T', TABLE, TYPE, template(), recorded)
    ).resolves.toBeDefined();
    await expect(
      new DynamoDBGlobalTableProvider().update('T', TABLE, TYPE, recorded, template())
    ).resolves.toBeDefined();
    const other = { ...template(), LocalSecondaryIndexes: [{ ...LSI, IndexName: 'byZ' }] };
    await expect(
      new DynamoDBGlobalTableProvider().update('T', TABLE, TYPE, other, recorded)
    ).rejects.toThrow(/LocalSecondaryIndexes is immutable/);
  });

  it('the plan judges that record the same way', async () => {
    const row = REFUSED_IN_PLACE_UPDATES.get(TYPE)!.find(
      ({ property }) => property === 'LocalSecondaryIndexes'
    )!;
    const recorded = { LocalSecondaryIndexes: [rawLsi(1)] };
    expect(await row.judge({ LocalSecondaryIndexes: [LSI] }, recorded, TABLE)).toBeUndefined();
    expect(await row.judge(recorded, { LocalSecondaryIndexes: [LSI] }, TABLE)).toBeUndefined();
    for (const desired of [{}, { LocalSecondaryIndexes: [{ ...LSI, IndexName: 'byZ' }] }]) {
      expect(await row.judge(desired, recorded, TABLE)).toEqual({
        member: 'LocalSecondaryIndexes',
      });
    }
  });
});

describe('replica index ContributorInsightsSpecification', () => {
  it('reads a declared index once per replica and no other index', async () => {
    const live = await read(template());
    expect(insightReads()).toEqual(['eu-west-1/byG', 'us-east-1/byG']);
    for (const region of REGIONS) {
      expect(insightsOf(live, region)).toEqual([
        { IndexName: 'byG', ContributorInsightsSpecification: { Enabled: true } },
      ]);
    }
  });

  it('makes no call for a template without the block, or an index the table lacks', async () => {
    await read({ ...template(), Replicas: REGIONS.map((region) => ({ Region: region })) });
    await read(template(null));
    world.gsiNames = ['byH'];
    await read(template());
    expect(insightReads()).toEqual([]);
  });

  it.each([
    ['true', { Enabled: true }, 'ENABLED'],
    ["the string 'true'", { Enabled: 'true' }, 'ENABLED'],
    ['true, still enabling', { Enabled: true }, 'ENABLING'],
    ['false', { Enabled: false }, 'DISABLED'],
    ['false beside a mode', { Enabled: false, Mode: 'THROTTLED_KEYS' }, 'DISABLED'],
    [
      'a mode',
      { Enabled: true, Mode: 'THROTTLED_KEYS' },
      { status: 'ENABLED', mode: 'THROTTLED_KEYS' },
    ],
    [
      'no mode while AWS answers its default',
      { Enabled: true },
      { status: 'ENABLED', mode: 'ACCESSED_AND_THROTTLED_KEYS' },
    ],
  ])('Enabled %s: no drift with any baseline', async (_name, spec, answer) => {
    setInsights(answer);
    const declared = template(spec);
    for (const observed of [undefined, await read(declared), await olderSnapshot(declared)]) {
      expect(await drift(declared, observed)).toEqual({ paths: [], unread: [] });
    }
  });

  it.each([
    ['disabled outside', { Enabled: true }, 'ENABLED', 'DISABLED'],
    ['failed since', { Enabled: true }, 'ENABLED', 'FAILED'],
    ['enabled outside', { Enabled: false }, 'DISABLED', 'ENABLED'],
    [
      'moved to another mode outside',
      { Enabled: true, Mode: 'THROTTLED_KEYS' },
      { status: 'ENABLED', mode: 'THROTTLED_KEYS' },
      { status: 'ENABLED', mode: 'ACCESSED_AND_THROTTLED_KEYS' },
    ],
  ])('%s: reported with any baseline', async (_name, spec, before, after) => {
    setInsights(before);
    const declared = template(spec);
    const baselines = [undefined, await read(declared), await olderSnapshot(declared)];
    world.insights['eu-west-1/byG'] = after;
    for (const observed of baselines) {
      expect((await drift(declared, observed)).paths).toEqual([
        expect.stringMatching(/^Replicas/),
      ]);
    }
  });

  it('is no drift for an index a replica lists by its name alone, as CDK renders it', async () => {
    for (const insights of [undefined, { ContributorInsightsSpecification: { Enabled: true } }]) {
      const declared = template();
      for (const replica of declared['Replicas'] as Bag[]) {
        replica['GlobalSecondaryIndexes'] = [{ IndexName: 'byG', ...insights }, { IndexName: 'byH' }];
      }
      for (const observed of [undefined, await read(declared), await olderSnapshot(declared)]) {
        expect((await drift(declared, observed)).paths).toEqual([]);
      }
    }
  });

  it('is no drift for a replica whose own disabled block names a mode', async () => {
    const declared = template();
    for (const replica of declared['Replicas'] as Bag[]) {
      replica['ContributorInsightsSpecification'] = { Enabled: false, Mode: 'THROTTLED_KEYS' };
    }
    expect((await drift(declared)).paths).toEqual([]);
  });

  it('is no drift when the template lists two indexes in another order than AWS', async () => {
    const declared = template({ Enabled: false }, ['byH', 'byG']);
    setInsights('DISABLED');
    const observed = await read(template({ Enabled: false }, ['byG', 'byH']));
    expect((await drift(declared)).paths).toEqual([]);
    expect((await drift(declared, observed)).paths).toEqual([]);
  });

  it.each([
    ['a denied call', denied()],
    ['a throttle', Object.assign(new Error('no'), { name: 'ThrottlingException' })],
    [
      'a not-found answer for an index the table lists',
      new ResourceNotFoundException({ message: 'no', $metadata: {} }),
    ],
  ])('%s is reported as not compared, never as a change', async (_name, failure) => {
    for (const spec of [{ Enabled: true }, { Enabled: 'true' }]) {
      setInsights('ENABLED');
      const declared = template(spec);
      const baselines = [undefined, await read(declared), await olderSnapshot(declared)];
      world.insights['eu-west-1/byG'] = failure;
      for (const observed of baselines) {
        expect(await drift(declared, observed)).toEqual({ paths: [], unread: [UNREAD] });
      }
    }
    const printed = warn.mock.calls.flat().join('\n');
    expect(printed).toContain('eu-west-1 replica of gt was not read');
    expect(printed).not.toContain('byG');
  });

  it('a failed read keeps the value of the snapshot, not of the template', async () => {
    const declared = template();
    setInsights('DISABLED');
    const accepted = await read(declared);
    setInsights(denied());
    expect((await drift(declared, accepted)).paths).toEqual([]);
  });

  it('a failure once the deadline of the operation has passed stops the read', async () => {
    setInsights(denied());
    const serveNow = mockSend.getMockImplementation()!;
    mockSend.mockImplementation(async (cmd: Command, region?: string) => {
      if (cmd.input['IndexName'] !== undefined) await new Promise((r) => setTimeout(r, 60));
      return serveNow(cmd, region);
    });
    let inner: Promise<Bag> | undefined;
    await withResourceDeadline(() => (inner = read(template(), { unreadKeys: new Set() })), {
      warnAfterMs: 5,
      timeoutMs: 20,
      onWarn: () => {},
      onTimeout: () => new Error('timed out'),
    }).catch(() => undefined);
    await expect(inner).rejects.toThrow('no');
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ['the index name', SECRET_MASK, { Enabled: true }],
    ['the switch', 'byG', { Enabled: SECRET_MASK }],
    ['the index name', '{{resolve:secretsmanager:x}}', { Enabled: true }],
    ['the switch', 'byG', { Enabled: '{{resolve:secretsmanager:x}}' }],
    ['the mode', 'byG', { Enabled: true, Mode: '{{resolve:secretsmanager:x}}' }],
  ])('is not compared where the record keeps %s as %s', async (_what, name, spec) => {
    const resolved = template();
    const recorded = template(spec, [name]);
    const snapshot = await read(resolved);
    for (const replica of snapshot['Replicas'] as Bag[]) {
      replica['GlobalSecondaryIndexes'] = [
        { IndexName: name, ContributorInsightsSpecification: spec },
      ];
    }
    const secret = [UNREAD, UNREAD.replace('eu-west-1', 'us-east-1')];
    mockSend.mockClear();
    for (const [observed, compared] of [
      [undefined, resolved],
      [snapshot, await read(resolved)],
      [await olderSnapshot(resolved), undefined],
    ] as const) {
      mockSend.mockClear();
      expect(await drift(recorded, observed, compared)).toEqual({
        paths: [],
        unread: [],
        secret,
      });
      expect(insightReads()).toEqual([]);
    }
    expect(warn.mock.calls.flat().join('\n')).toContain('keeps the name or the block of one as a');
  });

  it('still compares the capacity of an index whose insights the record keeps as a secret', async () => {
    world.provisioned = true;
    const recorded = template({ Enabled: SECRET_MASK });
    const observed = await read(template());
    const at = (units: number): Bag => {
      const bag = structuredClone(observed);
      for (const replica of bag['Replicas'] as Bag[]) {
        for (const index of replica['GlobalSecondaryIndexes'] as Bag[]) {
          index['ReadProvisionedThroughputSettings'] = { ReadCapacityUnits: units };
        }
      }
      return bag;
    };
    expect((await drift(recorded, at(3))).paths).toEqual([]);
    expect((await drift(recorded, at(9))).paths).toEqual([expect.stringMatching(/^Replicas/)]);
  });

  it('records the sent value when the status right after its own write is FAILED', async () => {
    setInsights('FAILED');
    const live = await read(template(), { afterOwnWrite: true, unreadKeys: new Set() });
    expect(insightsOf(live, 'eu-west-1')).toEqual([
      { IndexName: 'byG', ContributorInsightsSpecification: { Enabled: true } },
    ]);
  });

  it('keeps the capacity a replica index holds beside its insights', async () => {
    world.provisioned = true;
    const capacity = { ReadProvisionedThroughputSettings: { ReadCapacityUnits: 3 } };
    const write = { WriteCapacityUnits: 4 };
    const declared: Bag = {
      ...template(),
      BillingMode: 'PROVISIONED',
      WriteProvisionedThroughputSettings: write,
      GlobalSecondaryIndexes: ['byG', 'byH'].map((name) => ({
        ...gsi(name),
        WriteProvisionedThroughputSettings: write,
      })),
      Replicas: REGIONS.map((region) => ({
        Region: region,
        ...capacity,
        GlobalSecondaryIndexes: [
          {
            IndexName: 'byG',
            ...capacity,
            ContributorInsightsSpecification: { Enabled: true },
          },
          { IndexName: 'byH', ...capacity },
        ],
      })),
    };
    const snapshot = await read(declared);
    const older = structuredClone(snapshot);
    for (const replica of older['Replicas'] as Bag[]) {
      for (const index of replica['GlobalSecondaryIndexes'] as Bag[]) {
        delete index['ContributorInsightsSpecification'];
      }
    }
    for (const observed of [undefined, snapshot, older]) {
      expect((await drift(declared, observed)).paths).toEqual([]);
    }
    setInsights('DISABLED');
    for (const observed of [undefined, snapshot, older]) {
      expect((await drift(declared, observed)).paths).toEqual([
        expect.stringMatching(/^Replicas/),
      ]);
    }
  });

  it('a failed read hides nothing else on the replica', async () => {
    const declared = template();
    const observed = await read(declared);
    (observed['Replicas'] as Bag[])[1]!['TableClass'] = 'STANDARD_INFREQUENT_ACCESS';
    world.insights['eu-west-1/byG'] = denied();
    expect((await drift(declared, observed)).paths).toEqual([expect.stringMatching(/^Replicas/)]);
  });

  it('records the sent value when the read after its own write fails', async () => {
    setInsights(denied());
    const unreadKeys = new Set<string>();
    const live = await read(template({ Enabled: 'true' }), { afterOwnWrite: true, unreadKeys });
    expect(insightsOf(live, 'eu-west-1')).toEqual([
      { IndexName: 'byG', ContributorInsightsSpecification: { Enabled: true } },
    ]);
    expect([...unreadKeys]).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('a revert turns the index insights back on from what the read answered', async () => {
    const declared = template();
    const recorded = await read(declared);
    world.insights['eu-west-1/byG'] = 'DISABLED';
    const live = await read(declared, { driftBaseline: recorded });
    mockSend.mockClear();
    vi.useFakeTimers();
    try {
      const reverted = new DynamoDBGlobalTableProvider().update('T', TABLE, TYPE, recorded, live);
      await vi.advanceTimersByTimeAsync(120_000);
      await reverted;
    } finally {
      vi.useRealTimers();
    }
    const sent = mockSend.mock.calls.filter(
      ([cmd]) => (cmd as Command).constructor.name === 'UpdateContributorInsightsCommand'
    );
    expect(sent.map(([cmd, region]) => [region, (cmd as Command).input])).toEqual([
      [
        'eu-west-1',
        { TableName: TABLE, IndexName: 'byG', ContributorInsightsAction: 'ENABLE' },
      ],
    ]);
  });
});
