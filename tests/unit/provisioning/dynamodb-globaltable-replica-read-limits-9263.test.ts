/**
 * go-to-k/cdkd#9263: the on-demand read limits a global table declares for a replica in another
 * Region, on the table and on an index, read back and compared.
 *
 * The answers follow a measured table: the replica's own Region answers its effective limit, and
 * none once a limit was reset; `OnDemandThroughputOverride` in the deploy Region is left out when
 * both Regions have the same limit.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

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

import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import type { PropertyDrift } from '../../../src/analyzer/drift-calculator.js';
import {
  getAtPath,
  setAtPath,
  stillReportedAfterAccept,
} from '../../../src/cli/commands/drift/accept.js';
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { SECRET_MASK } from '../../../src/deployment/secret-redaction.js';
import { DynamoDBGlobalTableProvider } from '../../../src/provisioning/providers/dynamodb-globaltable-provider.js';
import { withUnreadFromBaseline } from '../../../src/provisioning/unread-keys.js';
import type { ReadCurrentStateContext } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

type Bag = Record<string, unknown>;
type Command = { constructor: { name: string }; input: Bag };

const TYPE = 'AWS::DynamoDB::GlobalTable';
const TABLE = 'gt';
const REMOTE = 'eu-west-1';
const TOKEN = '{{resolve:secretsmanager:x}}';
const TABLE_UNREAD = `Replicas (ReadOnDemandThroughputSettings, ${REMOTE})`;
const INDEX_UNREAD = `Replicas (index ReadOnDemandThroughputSettings, ${REMOTE})`;

/** The effective limits of the replica in its own Region; the deploy Region has 50 on both. */
interface World {
  table: number | undefined;
  index: number | undefined;
  billing: string;
  failure?: Error;
}
let world: World;

const limit = (units: unknown): Bag => ({
  ReadOnDemandThroughputSettings: { MaxReadRequestUnits: units },
});
const keySchema = (name: string): Bag[] => [{ AttributeName: name, KeyType: 'HASH' }];
const byG = (): Bag => ({
  IndexName: 'byG',
  KeySchema: keySchema('g'),
  Projection: { ProjectionType: 'ALL' },
});

function serve(): void {
  mockSend.mockImplementation(async (cmd: Command, region = 'us-east-1') => {
    const units =
      region === REMOTE ? { table: world.table, index: world.index } : { table: 50, index: 50 };
    const override = (value: number | undefined): Bag =>
      value === 50 ? {} : { OnDemandThroughputOverride: { MaxReadRequestUnits: value ?? -1 } };
    const own = (value: number | undefined): Bag => ({
      OnDemandThroughput: {
        MaxWriteRequestUnits: 60,
        ...(value !== undefined && { MaxReadRequestUnits: value }),
      },
    });
    switch (cmd.constructor.name) {
      case 'DescribeTableCommand':
        if (region === REMOTE && world.failure) throw world.failure;
        return {
          Table: {
            TableName: TABLE,
            TableArn: `arn:aws:dynamodb:${region}:123456789012:table/${TABLE}`,
            TableStatus: 'ACTIVE',
            KeySchema: keySchema('pk'),
            AttributeDefinitions: ['pk', 'g'].map((name) => ({
              AttributeName: name,
              AttributeType: 'S',
            })),
            BillingModeSummary: { BillingMode: world.billing },
            DeletionProtectionEnabled: false,
            ...own(units.table),
            Replicas: [
              {
                RegionName: region === REMOTE ? 'us-east-1' : REMOTE,
                ReplicaStatus: 'ACTIVE',
                ...override(world.table),
                GlobalSecondaryIndexes: [{ IndexName: 'byG', ...override(world.index) }],
              },
            ],
            GlobalSecondaryIndexes: [{ ...byG(), IndexStatus: 'ACTIVE', ...own(units.index) }],
          },
        };
      case 'ListTagsOfResourceCommand':
        return { Tags: [] };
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
}

/** `undefined` leaves the member out. */
function template(table?: unknown, index?: unknown, indexName = 'byG'): Bag {
  const local = { ...limit(50), GlobalSecondaryIndexes: [{ IndexName: 'byG', ...limit(50) }] };
  return {
    TableName: TABLE,
    BillingMode: 'PAY_PER_REQUEST',
    WriteOnDemandThroughputSettings: { MaxWriteRequestUnits: 60 },
    KeySchema: keySchema('pk'),
    AttributeDefinitions: ['pk', 'g'].map((name) => ({ AttributeName: name, AttributeType: 'S' })),
    GlobalSecondaryIndexes: [
      { ...byG(), WriteOnDemandThroughputSettings: { MaxWriteRequestUnits: 60 } },
    ],
    Replicas: [
      { Region: 'us-east-1', ...local },
      {
        Region: REMOTE,
        ...(table !== undefined && limit(table)),
        ...(index !== undefined && {
          GlobalSecondaryIndexes: [{ IndexName: indexName, ...limit(index) }],
        }),
      },
    ],
  };
}

const provider = (): DynamoDBGlobalTableProvider => new DynamoDBGlobalTableProvider();
const read = async (properties: Bag, context?: ReadCurrentStateContext): Promise<Bag> =>
  (await provider().readCurrentState(TABLE, 'T', TYPE, properties, context)) as Bag;
const remote = (bag: Bag): Bag =>
  (bag['Replicas'] as Bag[]).find((replica) => replica['Region'] === REMOTE)!;

/** A snapshot as a cdkd without the read wrote it. */
async function older(properties: Bag): Promise<Bag> {
  const observed = structuredClone(await read(properties));
  delete remote(observed)['ReadOnDemandThroughputSettings'];
  delete remote(observed)['GlobalSecondaryIndexes'];
  return observed;
}

const BASELINES: [string, (properties: Bag) => Promise<Bag | undefined>][] = [
  ['no snapshot', () => Promise.resolve(undefined)],
  ['a snapshot', (properties) => read(properties)],
  ['an older snapshot', older],
];

async function drift(
  properties: Bag,
  observed?: Bag,
  /** What the command compares: the baseline with its secret references resolved. */
  baseline = observed ?? properties
): Promise<{ changes: PropertyDrift[]; unread: string[]; aws: Bag }> {
  const unreadKeys = new Set<string>();
  const context: ReadCurrentStateContext = {
    unreadKeys,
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
    provider: provider(),
    comparisonBaseline: baseline,
    aws,
    readContext: context,
    resolvePrincipalUniqueId: async () => undefined,
  });
  return { changes, unread: [...unreadKeys].sort(), aws };
}

/** The replica updates one `update()` sends to the deploy Region. */
async function sent(desired: Bag, previous: Bag): Promise<unknown[]> {
  mockSend.mockClear();
  vi.useFakeTimers();
  const done = provider().update('T', TABLE, TYPE, desired, previous);
  done.catch(() => undefined);
  await vi.advanceTimersByTimeAsync(300_000);
  await done;
  vi.useRealTimers();
  return mockSend.mock.calls
    .map(([cmd]) => cmd as Command)
    .filter((cmd) => cmd.constructor.name === 'UpdateTableCommand')
    .flatMap((cmd) => (cmd.input['ReplicaUpdates'] as unknown[] | undefined) ?? [cmd.input]);
}
const updateOf = (table: number | undefined, index: number | undefined): unknown => ({
  Update: {
    RegionName: REMOTE,
    ...(table !== undefined && { OnDemandThroughputOverride: { MaxReadRequestUnits: table } }),
    ...(index !== undefined && {
      GlobalSecondaryIndexes: [
        { IndexName: 'byG', OnDemandThroughputOverride: { MaxReadRequestUnits: index } },
      ],
    }),
  },
});

/** What `--revert` sends: the baseline the pair completed, over what the read answered. */
async function reverted(properties: Bag, observed?: Bag): Promise<unknown[]> {
  const { aws } = await drift(properties, observed);
  const pair = await provider().canonicalizeDriftPair!(
    TYPE,
    observed ?? properties,
    aws,
    properties
  );
  return sent(pair.baseline, aws);
}

beforeEach(() => {
  mockSend.mockReset();
  warn.mockReset();
  world = { table: 20, index: 15, billing: 'PAY_PER_REQUEST' };
  serve();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('the read', () => {
  it('answers the declared limits with no call beyond those of an undeclared one', async () => {
    const bare = await read(template());
    const calls = mockSend.mock.calls.length;
    expect(remote(bare)).not.toHaveProperty('ReadOnDemandThroughputSettings');
    expect(remote(bare)).not.toHaveProperty('GlobalSecondaryIndexes');
    mockSend.mockClear();
    expect(remote(await read(template(20, 15)))).toMatchObject({
      ...limit(20),
      GlobalSecondaryIndexes: [{ IndexName: 'byG', ...limit(15) }],
    });
    expect(mockSend.mock.calls.length).toBe(calls);
  });

  it('answers -1 for a limit AWS no longer holds', async () => {
    world = { ...world, table: undefined, index: undefined };
    expect(remote(await read(template(20, 15)))).toMatchObject({
      ...limit(-1),
      GlobalSecondaryIndexes: [{ IndexName: 'byG', ...limit(-1) }],
    });
  });

  it('answers none for a table that is not on demand', async () => {
    world.billing = 'PROVISIONED';
    expect(remote(await read(template(20, 15)))).not.toHaveProperty(
      'ReadOnDemandThroughputSettings'
    );
  });

  it('answers convergence for either side of the update, and nothing for a limit AWS lacks', async () => {
    const names = new Set(['Replicas']);
    const unsettled = async (recorded: Bag, desired: Bag): Promise<Bag> =>
      remote(
        (await provider().readUnsettled!(TABLE, 'T', TYPE, names, recorded, desired)) as Bag
      );
    for (const [recorded, desired] of [
      [template(20, 15), template()],
      [template(), template(20, 15)],
    ] as const) {
      expect(await unsettled(recorded, desired)).toMatchObject({
        ...limit(20),
        GlobalSecondaryIndexes: [{ IndexName: 'byG', ...limit(15) }],
      });
    }
    world = { ...world, table: undefined, index: undefined };
    const live = await unsettled(template(20, 15), template());
    expect(live).not.toHaveProperty('ReadOnDemandThroughputSettings');
    expect(live).not.toHaveProperty('GlobalSecondaryIndexes');
  });
});

describe.each(BASELINES)('cdkd drift with %s', (_name, snapshot) => {
  it.each([
    ['numbers', 20, 15, 20, 15],
    ['strings', '20', '15', 20, 15],
    ['the limit of the deploy Region', 50, 50, 50, 50],
    ['the table alone', 20, undefined, 20, 15],
    ['the index alone', undefined, 15, 20, 15],
    ['neither', undefined, undefined, 20, 15],
    ['-1', -1, -1, undefined, undefined],
    ["the string '-1'", '-1', '-1', undefined, undefined],
  ])('is clean where the template declares %s', async (_what, table, index, liveT, liveI) => {
    world = { ...world, table: liveT, index: liveI };
    const declared = template(table, index);
    const { changes, unread } = await drift(declared, await snapshot(declared));
    expect({ changes, unread }).toEqual({ changes: [], unread: [] });
  });

  it.each([
    ['the table limit moved', 20, 15, { table: 25 }, updateOf(20, 15)],
    ['the index limit moved', 20, 15, { index: 25 }, updateOf(20, 15)],
    ['the table limit went', 20, undefined, { table: undefined }, updateOf(20, undefined)],
    ['the index limit went', undefined, 15, { index: undefined }, updateOf(undefined, 15)],
    ['a limit came where -1 asks for none', -1, -1, { table: 25, index: 25 }, updateOf(-1, -1)],
  ])(
    'reports that %s, --revert puts it back and --accept settles it',
    async (_what, table, index, change, update) => {
      if (table === -1) world = { ...world, table: undefined, index: undefined };
      const declared = template(table, index);
      const observed = await snapshot(declared);
      world = { ...world, ...change };

      const { changes, aws } = await drift(declared, observed);
      expect(changes.map(({ path }) => path)).toEqual(['Replicas']);
      expect(await reverted(declared, observed)).toEqual([update]);

      const accepted = structuredClone(observed ?? aws);
      setAtPath(accepted, 'Replicas', changes[0]!.awsValue);
      expect(getAtPath(accepted, 'Replicas')).toEqual(changes[0]!.awsValue);
      expect(
        await stillReportedAfterAccept(provider(), TYPE, accepted, aws, declared, ['Replicas'])
      ).toEqual([]);
      expect((await drift(declared, accepted)).changes).toEqual([]);
    }
  );

  it('stays silent for a limit the template does not declare', async () => {
    const declared = template();
    const observed = await snapshot(declared);
    world = { ...world, table: 25, index: 25 };
    expect((await drift(declared, observed)).changes).toEqual([]);
  });

  it.each([
    ['the table limit', SECRET_MASK, 15, 'byG', [TABLE_UNREAD]],
    ['the table limit', TOKEN, 15, 'byG', [TABLE_UNREAD]],
    ['the index limit', 20, SECRET_MASK, 'byG', [INDEX_UNREAD]],
    ['the index limit', 20, TOKEN, 'byG', [INDEX_UNREAD]],
    ['the index name', 20, 15, SECRET_MASK, [INDEX_UNREAD]],
    ['the index name', 20, 15, TOKEN, [INDEX_UNREAD]],
  ])(
    'does not compare, nor send, %s the record keeps as %s',
    async (what, table, index, name, unread) => {
      const resolved = template(20, 15);
      const recorded = template(table, index, name);
      const observed = await snapshot(resolved);
      world = what === 'the table limit' ? { ...world, table: 25 } : { ...world, index: 25 };
      const result = await drift(recorded, observed, observed ?? recorded);
      expect({ changes: result.changes, unread: result.unread }).toEqual({ changes: [], unread });
      expect(warn.mock.calls.flat().join('\n')).toContain('as a secret');
      expect(warn.mock.calls.flat().join('\n')).not.toContain('byG');

      // The other limit of the replica is still compared, and reverted alone.
      world = { ...world, table: 25, index: 25 };
      expect((await drift(recorded, observed, observed ?? recorded)).changes).toHaveLength(1);
      expect(JSON.stringify(await reverted(recorded, observed))).not.toMatch(/\*\*\*|resolve:/);
    }
  );
});

it('a replica that was not read is not compared', async () => {
  const declared = template(20, 15);
  const baselines = [undefined, await read(declared), await older(declared)];
  const serveActive = mockSend.getMockImplementation()!;
  mockSend.mockImplementation(async (cmd: Command, region?: string) => {
    const answer = (await serveActive(cmd, region)) as { Table?: { Replicas: Bag[] } };
    if (answer.Table) answer.Table.Replicas[0]!['ReplicaStatus'] = 'CREATING';
    return answer;
  });
  world.failure = Object.assign(new Error('no'), { name: 'AccessDeniedException' });
  for (const observed of baselines) {
    const { changes, unread } = await drift(declared, observed);
    expect({ changes, unread }).toEqual({ changes: [], unread: [`Replicas[Region=${REMOTE}]`] });
  }
});

describe('the update and cdkd diff, which compare templates', () => {
  it.each([
    ['the same', template(20, 15), template(20, 15), []],
    ['changed', template(30, 35), template(20, 15), [updateOf(30, 35)]],
    ['added', template(30, 35), template(), [updateOf(30, 35)]],
    ['set to -1', template(-1, -1), template(20, 15), [updateOf(-1, -1)]],
    ['removed from the table', template(undefined, 15), template(20, 15), [updateOf(-1, 15)]],
  ])('%s', async (_what, desired, recorded, updates) => {
    expect(await sent(desired, recorded)).toEqual(updates);
    const diff = await new DiffCalculator().calculateDiff(
      {
        version: 1,
        stackName: 'S',
        resources: {
          T: {
            physicalId: TABLE,
            resourceType: TYPE,
            properties: recorded,
            // The snapshot's own spelling of "no limit" never reaches this comparison.
            observedProperties: template(-1, -1),
          },
        },
        outputs: {},
        lastModified: 0,
      } as never,
      { Resources: { T: { Type: TYPE, Properties: desired } } }
    );
    expect(diff.get('T')!.changeType).toBe(updates.length === 0 ? 'NO_CHANGE' : 'UPDATE');
  });
});
