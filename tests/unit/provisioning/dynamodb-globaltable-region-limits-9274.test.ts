/**
 * go-to-k/cdkd#9274: after every kind of update each Region holds the read limits the template
 * declares for its replica, and an update that changes no limit sends none.
 *
 * The fake follows measured tables. A read limit sent for the table or an index replaces the limit
 * of every Region. One sent as the override of a Region's replica, the deploy Region's included,
 * moves that Region alone; `-1` clears it. AWS lists no override where the two Regions are equal.
 */
import { describe, expect, it, vi } from 'vite-plus/test';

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

import { DynamoDBGlobalTableProvider } from '../../../src/provisioning/providers/dynamodb-globaltable-provider.js';

type Bag = Record<string, unknown>;
type Command = { constructor: { name: string }; input: Bag };
interface Limits {
  table?: number | undefined;
  /** By index name. */
  indexes: Record<string, number | undefined>;
}

const TYPE = 'AWS::DynamoDB::GlobalTable';
const TABLE = 'gt';
const HERE = 'us-east-1';
const THERE = 'eu-west-1';
const THIRD = 'ap-south-1';

/** What a template declares; an absent number is an absent member. */
interface Declared {
  table?: number;
  index?: number;
  write?: number;
  indexWrite?: number;
  /** Another Region's replica; `entry` keeps an index entry that names nothing but itself. */
  there?: { table?: number; index?: number; newIndex?: number; entry?: boolean } | false;
  third?: { table?: number; index?: number };
  indexes?: string[];
  ttl?: boolean;
}

const read = (units?: number): Bag =>
  units === undefined ? {} : { ReadOnDemandThroughputSettings: { MaxReadRequestUnits: units } };
const write = (units?: number): Bag =>
  units === undefined ? {} : { WriteOnDemandThroughputSettings: { MaxWriteRequestUnits: units } };

function template(declared: Declared): Bag {
  const names = declared.indexes ?? ['byG'];
  const replica = (region: string, limits: NonNullable<Declared['there']>): Bag => {
    const own = limits as { table?: number; index?: number; newIndex?: number; entry?: boolean };
    const entries = [
      ...(names.includes('byG') && (own.index !== undefined || own.entry)
        ? [{ IndexName: 'byG', ...read(own.index) }]
        : []),
      ...(names.includes('byN') && own.newIndex !== undefined
        ? [{ IndexName: 'byN', ...read(own.newIndex) }]
        : []),
    ];
    return {
      Region: region,
      ...read(own.table),
      ...(entries.length > 0 && { GlobalSecondaryIndexes: entries }),
    };
  };
  const { there = {}, third } = declared;
  return {
    TableName: TABLE,
    BillingMode: 'PAY_PER_REQUEST',
    ...write(declared.write),
    KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
    AttributeDefinitions: ['pk', 'g'].map((name) => ({ AttributeName: name, AttributeType: 'S' })),
    StreamSpecification: { StreamViewType: 'NEW_AND_OLD_IMAGES' },
    ...(declared.ttl && { TimeToLiveSpecification: { Enabled: true, AttributeName: 'ttl' } }),
    ...(names.length > 0 && {
      GlobalSecondaryIndexes: names.map((name) => ({
        IndexName: name,
        KeySchema: [{ AttributeName: 'g', KeyType: 'HASH' }],
        Projection: { ProjectionType: 'ALL' },
        ...write(declared.indexWrite),
      })),
    }),
    Replicas: [
      replica(HERE, {
        ...(declared.table !== undefined && { table: declared.table }),
        ...(declared.index !== undefined && { index: declared.index, newIndex: declared.index }),
      }),
      ...(there === false ? [] : [replica(THERE, there)]),
      ...(third ? [replica(THIRD, third)] : []),
    ],
  };
}

/** The limits each Region must end with: its own replica's, and none where it declares none. */
function expected(declared: Declared): Map<string, Limits> {
  const names = declared.indexes ?? ['byG'];
  const of = (limits: { table?: number; index?: number; newIndex?: number }): Limits => ({
    table: limits.table,
    indexes: Object.fromEntries(
      names.map((name) => [name, name === 'byN' ? limits.newIndex : limits.index])
    ),
  });
  const { there = {}, third } = declared;
  const here = { table: declared.table, index: declared.index, newIndex: declared.index };
  return new Map([
    [HERE, of(here as { table?: number })],
    ...(there === false ? [] : [[THERE, of(there)] as const]),
    ...(third ? [[THIRD, of(third)] as const] : []),
  ]);
}

class FakeTable {
  readonly regions: Map<string, Limits>;
  readonly calls: string[] = [];
  mode = 'PAY_PER_REQUEST';
  /** Reads of a Region until its last change is done; AWS refuses the next one before. */
  private busy = new Map<string, number>();
  /** Reads until a new index is built; AWS answers HTTP 500 for a replica read of it before. */
  private building = 0;
  private write: number | undefined;
  private indexWrite: number | undefined;

  constructor(regions: Map<string, Limits>, declared: Declared) {
    this.regions = structuredClone(regions);
    this.write = declared.write;
    this.indexWrite = declared.indexWrite;
  }

  describe(region: string): Bag {
    const own = this.regions.get(region);
    this.building -= 1;
    this.busy.set(region, (this.busy.get(region) ?? 0) - 1);
    if (own === undefined) throw Object.assign(new Error('no'), { name: 'ResourceNotFoundException' });
    const throughput = (units?: number, writes?: number): Bag => ({
      OnDemandThroughput: {
        ...(units !== undefined && { MaxReadRequestUnits: units }),
        ...(writes !== undefined && { MaxWriteRequestUnits: writes }),
      },
    });
    const override = (theirs?: number, mine?: number): Bag =>
      theirs === mine ? {} : { OnDemandThroughputOverride: { MaxReadRequestUnits: theirs ?? -1 } };
    return {
      TableName: TABLE,
      TableArn: `arn:aws:dynamodb:${region}:123456789012:table/${TABLE}`,
      TableStatus: this.busy.get(region)! > 0 ? 'UPDATING' : 'ACTIVE',
      BillingModeSummary: { BillingMode: this.mode },
      ...(this.mode === 'PROVISIONED' && {
        ProvisionedThroughput: { ReadCapacityUnits: 5, WriteCapacityUnits: 5 },
      }),
      StreamSpecification: { StreamEnabled: true, StreamViewType: 'NEW_AND_OLD_IMAGES' },
      ...throughput(own.table, this.write),
      GlobalSecondaryIndexes: Object.entries(own.indexes).map(([IndexName, units]) => ({
        IndexName,
        IndexStatus: IndexName === 'byN' && this.building > 0 ? 'CREATING' : 'ACTIVE',
        KeySchema: [{ AttributeName: 'g', KeyType: 'HASH' }],
        Projection: { ProjectionType: 'ALL' },
        ...throughput(units, this.indexWrite),
      })),
      Replicas: [...this.regions]
        .filter(([name]) => name !== region)
        .map(([RegionName, theirs]) => ({
          RegionName,
          ReplicaStatus: 'ACTIVE',
          ...override(theirs.table, own.table),
          GlobalSecondaryIndexes: Object.entries(theirs.indexes).map(([IndexName, units]) => ({
            IndexName,
            ...override(units, own.indexes[IndexName]),
          })),
        })),
    };
  }

  update(input: Bag): void {
    if ([...this.busy.values()].some((reads) => reads > 0)) {
      throw Object.assign(new Error('busy'), { name: 'ResourceInUseException' });
    }
    this.busy.set(HERE, 3);
    const units = (block: unknown): number | undefined => {
      const value = (block as Bag | undefined)?.['MaxReadRequestUnits'] as number | undefined;
      return value === -1 ? undefined : value;
    };
    const writes = (block: unknown): number | undefined => {
      const value = (block as Bag | undefined)?.['MaxWriteRequestUnits'] as number | undefined;
      return value === -1 ? undefined : value;
    };
    const has = (block: unknown, key: string): boolean => (block as Bag)?.[key] !== undefined;
    const replicas = input['ReplicaUpdates'] as Record<string, Bag>[] | undefined;
    if (replicas !== undefined) {
      expect(Object.keys(input).sort()).toEqual(['ReplicaUpdates', 'TableName']);
      expect(replicas).toHaveLength(1);
      const [action, body] = Object.entries(replicas[0]!)[0]!;
      const region = body['RegionName'] as string;
      this.calls.push(`${action} ${region}`);
      if (action === 'Delete') {
        this.regions.delete(region);
        return;
      }
      if (action === 'Create') this.regions.set(region, structuredClone(this.regions.get(HERE)!));
      if (action === 'Update') this.busy.set(region, 5);
      const own = this.regions.get(region)!;
      if (action === 'Update') expect(Object.keys(body).length).toBeGreaterThan(1);
      if (body['OnDemandThroughputOverride']) own.table = units(body['OnDemandThroughputOverride']);
      const indexes = (body['GlobalSecondaryIndexes'] ?? []) as Bag[];
      expect(new Set(indexes.map((index) => index['IndexName'])).size).toBe(indexes.length);
      for (const index of indexes) {
        expect(own.indexes).toHaveProperty(index['IndexName'] as string);
        expect(index).toHaveProperty('OnDemandThroughputOverride');
        expect(index['IndexName'] === 'byN' && this.building > 0).toBe(false);
        own.indexes[index['IndexName'] as string] = units(index['OnDemandThroughputOverride']);
      }
      return;
    }
    if (input['BillingMode'] !== undefined) {
      this.mode = input['BillingMode'] as string;
      this.calls.push(this.mode);
    }
    const table = input['OnDemandThroughput'];
    if (table !== undefined) {
      expect(Object.keys(table as Bag).length).toBeGreaterThan(0);
      this.calls.push('table');
      if (has(table, 'MaxReadRequestUnits')) {
        for (const own of this.regions.values()) own.table = units(table);
      }
      if (has(table, 'MaxWriteRequestUnits')) this.write = writes(table);
    }
    for (const change of (input['GlobalSecondaryIndexUpdates'] ?? []) as Record<string, Bag>[]) {
      const [action, body] = Object.entries(change)[0]!;
      const name = body['IndexName'] as string;
      this.calls.push(`index ${action} ${name}`);
      const limits = body['OnDemandThroughput'];
      for (const own of this.regions.values()) {
        if (action === 'Delete') delete own.indexes[name];
        else if (action === 'Create') own.indexes[name] = units(limits);
        else if (has(limits, 'MaxReadRequestUnits')) own.indexes[name] = units(limits);
      }
      if (action === 'Create') this.building = 20;
      if (has(limits, 'MaxWriteRequestUnits')) this.indexWrite = writes(limits);
    }
  }
}

let world: FakeTable;
const answer = (cmd: Command, region = HERE): unknown => {
  switch (cmd.constructor.name) {
    case 'DescribeTableCommand':
      return { Table: world.describe(region) };
    case 'UpdateTableCommand':
      world.update(cmd.input);
      return {};
    default:
      return {};
  }
};

type Context = Parameters<DynamoDBGlobalTableProvider['update']>[5];
async function update(desired: Bag, previous: Bag, context?: Context): Promise<string[]> {
  mockSend.mockReset();
  mockSend.mockImplementation(async (cmd: Command, region?: string) => answer(cmd, region));
  vi.useFakeTimers();
  try {
    const done = new DynamoDBGlobalTableProvider().update(
      'T',
      TABLE,
      TYPE,
      desired,
      previous,
      context
    );
    done.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(600_000);
    await done;
  } finally {
    vi.useRealTimers();
  }
  return world.calls;
}

const BASE: Declared = { table: 50, index: 50, write: 60, indexWrite: 60 };
const OWN = `Update ${HERE}`;
const OTHER = `Update ${THERE}`;

/** Each route from `BASE`, and the calls it takes when the other replica declares its limits. */
const ROUTES: [string, (from: Declared) => Declared, string[], back?: string[]][] = [
  ['no limit', (d) => ({ ...d, ttl: true }), []],
  ["the table's read limit", (d) => ({ ...d, table: 55 }), [OWN]],
  ["an index's read limit", (d) => ({ ...d, index: 55 }), [OWN]],
  ['both read limits', (d) => ({ ...d, table: 55, index: 55 }), [OWN, OWN]],
  ["the table's write limit", (d) => ({ ...d, write: 65 }), ['table']],
  ["an index's write limit", (d) => ({ ...d, indexWrite: 65 }), ['index Update byG']],
  ['a read and a write limit', (d) => ({ ...d, table: 55, write: 65 }), ['table', OWN]],
  [
    'a read and a write limit of an index',
    (d) => ({ ...d, index: 55, indexWrite: 65 }),
    ['index Update byG', OWN],
  ],
  ["the removal of the table's read limit", ({ table: _t, ...d }) => d, [OWN]],
  ["the removal of an index's read limit", ({ index: _i, ...d }) => d, [OWN]],
  [
    'an added index',
    (d) => ({ ...d, indexes: ['byG', 'byN'], ...(d.there && d.there.table !== undefined && { there: { ...d.there, newIndex: 25 } }) }),
    // A changed replica entry sends every limit it declares.
    [OTHER, 'index Create byN', OWN, OTHER],
    [OTHER, 'index Delete byN'],
  ],
  [
    'an added third replica',
    (d) => ({ ...d, third: {} }),
    [`Create ${THIRD}`],
    [`Delete ${THIRD}`],
  ],
  [
    'an added third replica with limits, and both read limits',
    (d) => ({ ...d, table: 55, index: 55, third: { table: 30, index: 35 } }),
    [OWN, `Create ${THIRD}`, OWN],
    [OWN, `Delete ${THIRD}`, OWN],
  ],
];

const REPLICAS: [string, Declared['there']][] = [
  ['declares its own', { table: 20, index: 15 }],
  ['declares the same limits', { table: 50, index: 50 }],
  ['declares none', {}],
];

describe.each(REPLICAS)('an update of a table whose other replica %s', (_what, there) => {
  const from: Declared = { ...BASE, there: there! };

  it.each(ROUTES)('changes %s, and back', async (_route, change, calls, back = calls) => {
    const to = change(from);
    const declares = (there as Bag)['table'] !== undefined;
    const sent = (list: string[]): string[] =>
      declares ? list : list.filter((call) => call !== OTHER);
    world = new FakeTable(expected(from), from);
    expect(await update(template(to), template(from))).toEqual(sent(calls));
    expect(world.regions).toEqual(expected(to));

    // A failed deploy rolls back with the sides swapped.
    world = new FakeTable(expected(to), to);
    expect(await update(template(from), template(to), { replayingState: true })).toEqual(sent(back));
    expect(world.regions).toEqual(expected(from));
  });

  it.each(ROUTES)('that changes %s ends right after a failure at any request', async (_r, change) => {
    const to = change(from);
    for (let failAt = 0; failAt < 4; failAt++) {
      for (const [goal, was, context] of [
        [to, from, undefined],
        [from, to, { replayingState: true }],
      ] as const) {
        world = new FakeTable(expected(from), from);
        const apply = world.update.bind(world);
        let left = failAt;
        world.update = (input) => {
          if (left-- === 0) throw Object.assign(new Error('stop'), { name: 'LimitExceededException' });
          apply(input);
        };
        const marked = new Set<string>();
        await update(template(to), template(from), {
          markUnsettled: (key) => void marked.add(key),
        }).catch(() => undefined);
        world.update = apply;
        await update(template(goal), template(was), { ...context, unsettledProperties: marked });
        expect(world.regions).toEqual(expected(goal));
      }
    }
  });
});

describe("an update of the other replica's own limits", () => {
  const from: Declared = { ...BASE, there: { table: 20, index: 15 } };
  it.each<[string, Declared, string[]]>([
    ['changed', { ...from, there: { table: 25, index: 10 } }, [OTHER]],
    ["the table's removed", { ...from, there: { index: 15 } }, [OTHER]],
    ["the index's removed", { ...from, there: { table: 20, entry: true } }, [OTHER]],
    ['the index entry removed', { ...from, there: { table: 20 } }, [OTHER]],
    ['both removed', { ...from, there: {} }, [OTHER]],
    [
      "both removed, and the deploy Region's changed",
      { ...from, table: 55, index: 55, there: {} },
      [OWN, OTHER, OWN],
    ],
    [
      "one removed, and the index's changed in both",
      { ...from, index: 55, there: { index: 10 } },
      [OTHER, OWN],
    ],
    [
      'the index removed with its entry',
      { ...from, indexes: [], there: { table: 20 } },
      ['Update eu-west-1', 'index Delete byG'],
    ],
  ])('%s', async (_what, to, calls) => {
    world = new FakeTable(expected(from), from);
    expect(await update(template(to), template(from))).toEqual(calls);
    expect(world.regions).toEqual(expected(to));

    world = new FakeTable(expected(to), to);
    await update(template(from), template(to), { replayingState: true });
    expect(world.regions).toEqual(expected(from));
  });

  it('changes one index limit and drops another in one request', async () => {
    const two: Declared = { ...BASE, indexes: ['byG', 'byN'], there: { index: 15, newIndex: 25 } };
    const to: Declared = { ...two, there: { index: 10 } };
    world = new FakeTable(expected(two), two);
    expect(await update(template(to), template(two))).toEqual([OTHER]);
    expect(world.regions).toEqual(expected(to));
  });

  it('starts a new replica with one index limit and no other', async () => {
    const to: Declared = { ...BASE, indexes: ['byG', 'byN'], there: { index: 15 } };
    const alone: Declared = { ...to, there: false };
    world = new FakeTable(expected(alone), alone);
    expect(await update(template(to), template(alone))).toEqual([`Create ${THERE}`]);
    expect(world.regions).toEqual(expected(to));
  });

  it('sends one reset for a limit equal to the changed one', async () => {
    const same: Declared = { ...BASE, there: { table: 50, index: 50 } };
    const to: Declared = { ...BASE, table: 55, index: 55, there: {} };
    world = new FakeTable(expected(same), same);
    expect(await update(template(to), template(same))).toEqual([OWN, OTHER, OWN]);
    expect(world.regions).toEqual(expected(to));
  });

  it('sends no limit of an index the update removes', async () => {
    const only: Declared = { ...BASE, there: { index: 15 } };
    const to: Declared = { ...BASE, indexes: [], there: {} };
    world = new FakeTable(expected(only), only);
    expect(await update(template(to), template(only))).toEqual(['index Delete byG']);
  });

  it('sends nothing for a limit that already asked for none', async () => {
    const none: Declared = { ...BASE, there: { index: -1 } };
    world = new FakeTable(expected({ ...BASE, there: {} }), none);
    expect(await update(template({ ...BASE, there: {} }), template(none))).toEqual([]);
  });

  it('leaves a limit cdkd cannot read alone', async () => {
    const to = template(from);
    const entry = (to['Replicas'] as Bag[])[1]!;
    entry['GlobalSecondaryIndexes'] = [
      { IndexName: 'byG', ReadOnDemandThroughputSettings: { MaxReadRequestUnits: 'x' } },
    ];
    world = new FakeTable(expected(from), from);
    await update(to, template(from));
    expect(world.regions.get(THERE)!.indexes).toEqual({ byG: 15 });
  });
});

describe('a table whose other replica took the limits of the deploy Region over', () => {
  // An earlier cdkd created the replica without an override.
  const taken: Declared = { ...BASE, there: { table: 50, index: 50 } };
  const from: Declared = { ...BASE, there: {} };

  it.each<[string, Declared, string[]]>([
    ['the read limits', { ...from, table: 55, index: 55 }, [OTHER, OWN, OTHER, OWN]],
    ['only the index', { ...from, index: 55 }, [OTHER, OWN]],
    [
      'the read limits and its own entry',
      { ...from, table: 55, index: 55, there: { entry: true } },
      [OTHER, OWN, OTHER, OWN],
    ],
    [
      'the removal of the read limits',
      { write: 60, indexWrite: 60, there: {} },
      [OTHER, OWN, OTHER, OWN],
    ],
  ])('loses them on a change of %s', async (_what, to, calls) => {
    world = new FakeTable(expected(taken), from);
    expect(await update(template(to), template(from))).toEqual(calls);
    const want = expected(to);
    // The table's was not part of a change of the index.
    if (to.table === 50) want.get(THERE)!.table = 50;
    expect(world.regions).toEqual(want);
  });

  it('takes the limits it now declares, not a reset', async () => {
    const to: Declared = { ...from, table: 55, index: 55, there: { table: 20, index: 15 } };
    world = new FakeTable(expected(taken), from);
    await update(template(to), template(from));
    expect(world.regions).toEqual(expected(to));
  });

  it('loses them on the retry too, when the change failed in between', async () => {
    const to: Declared = { ...from, table: 55, index: 55 };
    world = new FakeTable(expected(taken), from);
    const apply = world.update.bind(world);
    let left = 1;
    world.update = (input) => {
      if (left-- === 0) throw Object.assign(new Error('stop'), { name: 'LimitExceededException' });
      apply(input);
    };
    await expect(update(template(to), template(from))).rejects.toThrow('stop');
    world.update = apply;
    await update(template(to), template(from));
    expect(world.regions).toEqual(expected(to));
  });

  it('is left alone by an update that changes no limit', async () => {
    world = new FakeTable(expected(taken), from);
    expect(await update(template({ ...from, ttl: true }), template(from))).toEqual([]);
    expect(world.regions).toEqual(expected(taken));
  });
});

describe('drift --revert, over what AWS answers', () => {
  const declared: Declared = { ...BASE, there: { table: 20, index: 15 } };
  it.each<[string, Declared, string[]]>([
    [
      'a table-wide change, which moved both Regions',
      { ...declared, table: 25, index: 25, there: { table: 25, index: 25 } },
      [OWN, OTHER, OWN],
    ],
    ['the other Region alone', { ...declared, there: { table: 25, index: 15 } }, [OTHER]],
    ['the deploy Region alone', { ...declared, table: 25 }, [OWN]],
  ])('puts back %s', async (_what, moved, calls) => {
    world = new FakeTable(expected(moved), moved);
    expect(
      await update(template(declared), template(moved), { desiredFromAwsReadback: true })
    ).toEqual(calls);
    expect(world.regions).toEqual(expected(declared));
  });
});

/** What a read of AWS gives a revert where the record holds the other replica's limits as secrets. */
const HIDDEN: Declared = { ...BASE, there: { entry: true } };

describe('a drift --revert of a table-wide change', () => {
  const both: Declared = { ...BASE, table: 60, index: 60, there: { table: 60, index: 60 } };
  const recorded = (there: Bag): Context => ({
    desiredFromAwsReadback: true,
    revertTemplateProperties: { Replicas: [{ Region: HERE }, { Region: THERE, ...there }] },
  });
  const secret = { MaxReadRequestUnits: '***' };
  const own = [OWN, OWN];

  it.each<[string, Context, string[]]>([
    ['the record declares none', recorded({}), [OTHER, OWN, OTHER, OWN]],
    [
      'the record holds the limits as secrets',
      recorded({
        ReadOnDemandThroughputSettings: secret,
        GlobalSecondaryIndexes: [{ IndexName: 'byG', ReadOnDemandThroughputSettings: secret }],
      }),
      own,
    ],
    [
      'the record holds the index name as a secret',
      recorded({
        ReadOnDemandThroughputSettings: { MaxReadRequestUnits: 60 },
        GlobalSecondaryIndexes: [{ IndexName: '***', ReadOnDemandThroughputSettings: secret }],
      }),
      own,
    ],
    ['the record is unsettled', { desiredFromAwsReadback: true }, own],
  ])('clears the limits only where %s', async (_what, context, calls) => {
    world = new FakeTable(expected(both), both);
    const moved = { ...HIDDEN, table: 60, index: 60 };
    expect(await update(template(HIDDEN), template(moved), context)).toEqual(calls);
  });

  it('leaves an index limit alone that only the read-back lacks', async () => {
    const moved: Declared = { ...BASE, there: { index: 60 } };
    world = new FakeTable(expected(moved), moved);
    const context = recorded({ GlobalSecondaryIndexes: '***' });
    await update(template(HIDDEN), template(moved), context);
    expect(world.regions).toEqual(expected(moved));
  });

  it('makes a deleted replica again without clearing a limit it may declare', async () => {
    const gone: Declared = { ...BASE, there: false };
    for (const [there, want] of [
      [{}, undefined],
      [{ ReadOnDemandThroughputSettings: secret, GlobalSecondaryIndexes: '***' }, 50],
    ] as const) {
      world = new FakeTable(expected(gone), gone);
      await update(template(HIDDEN), template(gone), recorded(there));
      expect(world.regions.get(THERE)).toEqual({ table: want, indexes: { byG: want } });
    }
  });
});

describe("a replica's limit that the template", () => {
  const from: Declared = { ...BASE, there: { table: 20, index: 15 } };
  const settings = { MaxReadRequestUnits: 10 };
  it.each<[string, unknown, number | undefined]>([
    ['empties, for an index', [{ IndexName: 'byG', ReadOnDemandThroughputSettings: {} }], undefined],
    ['hides with the list', '***', 15],
    ['hides with the name', [{ IndexName: '***', ReadOnDemandThroughputSettings: settings }], 15],
  ])('%s', async (_what, list, want) => {
    const to = template(from);
    (to['Replicas'] as Bag[])[1]!['GlobalSecondaryIndexes'] = list;
    world = new FakeTable(expected(from), from);
    // A hidden index name fails elsewhere in the update; the limit must survive that too.
    await update(to, template(from)).catch(() => undefined);
    expect(world.regions.get(THERE)!.indexes['byG']).toBe(want);
  });

  it('empties, for the table', async () => {
    const to = template(from);
    (to['Replicas'] as Bag[])[1]!['ReadOnDemandThroughputSettings'] = {};
    world = new FakeTable(expected(from), from);
    await update(to, template(from));
    expect(world.regions.get(THERE)!.table).toBeUndefined();
  });
});

it.each(['the index', 'the replica', 'the table'])(
  'records the read limit declared on %s as sent when a later step fails',
  async (where) => {
    const bag = (units: number, ttl: boolean): Bag => {
      const moved = where === 'the table' ? { table: units } : { index: units };
      const out = template({ ...BASE, ...moved, ttl, there: {} });
      if (where === 'the index') {
        delete (out['Replicas'] as Bag[])[0]!['GlobalSecondaryIndexes'];
        Object.assign((out['GlobalSecondaryIndexes'] as Bag[])[0]!, read(units));
      }
      return out;
    };
    world = new FakeTable(expected({ ...BASE, there: {} }), BASE);
    const marked = new Set<string>();
    const describe = world.describe.bind(world);
    world.describe = (region) => {
      if (world.calls.includes(OWN)) throw Object.assign(new Error('later'), { name: 'Later' });
      return describe(region);
    };
    await expect(
      update(bag(55, true), bag(50, false), { markUnsettled: (key) => void marked.add(key) })
    ).rejects.toThrow();
    const table = where === 'the table';
    expect(world.regions.get(HERE)).toEqual({
      table: table ? 55 : 50,
      indexes: { byG: table ? 50 : 55 },
    });
    const key = table ? 'ReadOnDemandThroughputSettings' : 'GlobalSecondaryIndexes';
    expect([...marked]).toEqual(expect.arrayContaining([key, 'Replicas']));
  }
);

describe('a table that switches to on-demand', () => {
  const scaling = {
    MinCapacity: 5,
    MaxCapacity: 10,
    TargetTrackingScalingPolicyConfiguration: { TargetValue: 60 },
  };
  const capacity = {
    WriteProvisionedThroughputSettings: { WriteCapacityAutoScalingSettings: scaling },
  };
  it.each<[string, Declared['there']]>([
    ['declares its own', { table: 20, index: 15 }],
    ['declares none', {}],
  ])('and whose other replica %s', async (_what, there) => {
    const to: Declared = { ...BASE, there: there! };
    const none: Declared = { there: {} };
    const provisioned = template(none);
    Object.assign(provisioned, { BillingMode: 'PROVISIONED' }, capacity);
    Object.assign((provisioned['GlobalSecondaryIndexes'] as Bag[])[0]!, capacity);
    world = new FakeTable(expected(none), none);
    world.mode = 'PROVISIONED';
    const calls = await update(template(to), provisioned);
    expect(calls.indexOf('PAY_PER_REQUEST')).toBeLessThan(calls.indexOf(OWN));
    expect(calls).toContain('PAY_PER_REQUEST');
    expect(world.regions).toEqual(expected(to));

    world = new FakeTable(expected(to), to);
    expect(await update(provisioned, template(to), { replayingState: true })).not.toContain(OWN);
  });
});

describe('a table of one Region', () => {
  it('sends its limits for the table and the index, in one call each', async () => {
    const from: Declared = { ...BASE, there: false };
    const to: Declared = { ...from, table: 55, write: 65, index: 55, indexWrite: 65 };
    world = new FakeTable(expected(from), from);
    expect(await update(template(to), template(from))).toEqual(['table', 'index Update byG']);
    expect(world.regions).toEqual(expected(to));
  });

  it.each<[string, NonNullable<Declared['there']>]>([
    ['with limits', { table: 20, index: 15 }],
    ['without', {}],
  ])('gains a replica %s in the update that changes its own', async (_what, there) => {
    const from: Declared = { ...BASE, there: false };
    const to: Declared = { ...from, table: 55, index: 55, there };
    world = new FakeTable(expected(from), from);
    expect(await update(template(to), template(from))).toEqual(['table', `Create ${THERE}`, OWN]);
    expect(world.regions).toEqual(expected(to));
  });
});

it.each<[string, NonNullable<Declared['there']>]>([
  ['declares its own', { table: 20, index: 15 }],
  ['declares none', {}],
])('a created table whose other replica %s', async (_what, there) => {
  const declared: Declared = { ...BASE, there };
  mockSend.mockReset();
  mockSend.mockImplementation(async (cmd: Command, region?: string) => {
    if (cmd.constructor.name !== 'CreateTableCommand') return answer(cmd, region);
    world = new FakeTable(expected({ ...declared, there: false }), declared);
    return { TableDescription: { TableId: 'id' } };
  });
  vi.useFakeTimers();
  const done = new DynamoDBGlobalTableProvider().create('T', TYPE, template(declared));
  done.catch(() => undefined);
  await vi.advanceTimersByTimeAsync(600_000);
  await done;
  vi.useRealTimers();
  expect(world.calls).toEqual([`Create ${THERE}`]);
  expect(world.regions).toEqual(expected(declared));
});
