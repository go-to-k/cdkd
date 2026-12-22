import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

/** Replica reads of a new index, a replica deleted by hand, and targets AWS would not remove. */

const { mockSend, mockAutoScalingSend, warnSpy } = vi.hoisted(() => ({
  mockSend: vi.fn(),
  mockAutoScalingSend: vi.fn(),
  warnSpy: vi.fn(),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    dynamoDB: { send: (c: unknown) => mockSend(c, 'us-east-1'), config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

vi.mock('@aws-sdk/client-dynamodb', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-dynamodb')>();
  return {
    ...actual,
    DynamoDBClient: vi.fn((cfg: { region?: string } | undefined) => ({
      send: (c: unknown) => mockSend(c, cfg?.region ?? 'us-east-1'),
      config: { region: () => Promise.resolve(cfg?.region ?? 'us-east-1') },
    })),
  };
});

vi.mock('@aws-sdk/client-application-auto-scaling', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-application-auto-scaling')>();
  return {
    ...actual,
    ApplicationAutoScalingClient: vi.fn((cfg: { region?: string } | undefined) => ({
      send: (command: unknown) => mockAutoScalingSend(command, cfg?.region ?? 'us-east-1'),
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

import fc from 'fast-check';
import { ResourceNotFoundException } from '@aws-sdk/client-dynamodb';
import { DynamoDBGlobalTableProvider } from '../../../src/provisioning/providers/dynamodb-globaltable-provider.js';
import { autoScalingRetryDelays } from '../../../src/provisioning/providers/dynamodb-globaltable/capacity.js';
import {
  interruptWatchTestSeam,
  resetInterruptWatchLatch,
  startInterruptWatch,
} from '../../../src/provisioning/interrupt-watch.js';
import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import { recordAfterRollbackUpdate } from '../../../src/deployment/rollback-executor/replay-retry.js';
import {
  owedDeleteContext,
  unsettledContextOf,
  unsettledItemsOf,
} from '../../../src/state/unsettled-properties.js';
import { recordedStarts } from '../../../src/provisioning/providers/dynamodb-globaltable/scaling-leftovers.js';
import type { ResourceUpdateResult, SecretMasker, UpdateContext } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

type Rec = Record<string, unknown>;
const GLOBAL = 'AWS::DynamoDB::GlobalTable';
const TABLE = 'replica-scaling-table';
const EAST = 'us-east-1';
const WEST = 'us-west-2';
const READ = 'ReadProvisionedThroughputSettings';
const WRITE = 'WriteProvisionedThroughputSettings';
const CEILING = 'ReadOnDemandThroughputSettings';
const auto = (min: number, max: number): Rec => ({
  MinCapacity: min,
  MaxCapacity: max,
  TargetTrackingScalingPolicyConfiguration: { TargetValue: 70 },
});
const fixed = (units: number): Rec => ({ [READ]: { ReadCapacityUnits: units } });
const scaled = (min: number, max: number): Rec => ({
  [READ]: { ReadCapacityAutoScalingSettings: auto(min, max) },
});
const INDEX = {
  IndexName: 'gsi',
  KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
  Projection: { ProjectionType: 'ALL' },
};
/** `west` undefined: one region. `index`: the index's read, per region. */
const template = (west?: Rec, index?: { east: Rec; west?: Rec }, extra: Rec = {}): Rec => ({
  TableName: TABLE,
  BillingMode: 'PROVISIONED',
  KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
  AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
  [WRITE]: { WriteCapacityAutoScalingSettings: auto(3, 6) },
  ...(index && {
    GlobalSecondaryIndexes: [
      { ...INDEX, [WRITE]: { WriteCapacityAutoScalingSettings: auto(3, 6) } },
    ],
  }),
  Replicas: [
    {
      Region: EAST,
      ...fixed(7),
      ...(index && { GlobalSecondaryIndexes: [{ IndexName: 'gsi', ...index.east }] }),
    },
    ...(west
      ? [
          {
            Region: WEST,
            ...west,
            ...(index && { GlobalSecondaryIndexes: [{ IndexName: 'gsi', ...index.west }] }),
          },
        ]
      : []),
  ],
  ...extra,
});

interface Regional {
  read: number;
  write: number;
  indexes: Record<string, { read: number; write: number }>;
}
interface Aws {
  mode: string;
  tables: Record<string, Regional>;
  /** `<region> <index|table> <Read|Write>` to `<min>-<max>`. */
  targets: Map<string, string>;
}
let aws: Aws;
/** What an auto-scaling call answers with instead, by `<command> <target key>`. */
let refuse: (call: string) => Error | undefined;
let sent: string[];

const named = (name: string, message = name): Error => Object.assign(new Error(message), { name });
const denied = (): Error => named('AccessDeniedException', 'not authorized');

const describeTable = (region: string): Rec => {
  const own = aws.tables[region];
  if (own === undefined) throw new ResourceNotFoundException({ message: 'none', $metadata: {} });
  const others = Object.keys(aws.tables).filter((name) => name !== EAST);
  return {
    TableName: TABLE,
    TableStatus: 'ACTIVE',
    TableArn: `arn:aws:dynamodb:${region}:0:table/${TABLE}`,
    BillingModeSummary: { BillingMode: aws.mode },
    ProvisionedThroughput: { ReadCapacityUnits: own.read, WriteCapacityUnits: own.write },
    Replicas: others.map((RegionName) => ({ RegionName, ReplicaStatus: 'ACTIVE' })),
    GlobalSecondaryIndexes: Object.entries(own.indexes).map(([IndexName, units]) => ({
      ...INDEX,
      IndexName,
      IndexStatus: 'ACTIVE',
      ProvisionedThroughput: { ReadCapacityUnits: units.read, WriteCapacityUnits: units.write },
    })),
  };
};

const applyReplica = (verb: string, action: Rec): void => {
  const region = action['RegionName'] as string;
  const indexes = (action['GlobalSecondaryIndexes'] ?? []) as Rec[];
  sent.push([verb, region, ...indexes.map((index) => String(index['IndexName']))].join(' '));
  if (verb === 'Create') {
    // Measured: an override on a Create is taken and dropped.
    aws.tables[region] = structuredClone(aws.tables[EAST]!);
  }
  const table = aws.tables[region];
  if (table === undefined) throw named('ValidationException', `no replica in ${region}`);
  for (const index of indexes) {
    const own = table.indexes[index['IndexName'] as string];
    // Measured: HTTP 500 for an index the table does not have yet.
    if (own === undefined) throw named('ValidationException', 'InternalServerError');
    if (verb === 'Update') {
      own.read =
        (index['ProvisionedThroughputOverride'] as Rec | undefined)?.['ReadCapacityUnits'] as number ??
        own.read;
    }
  }
  if (verb === 'Update') {
    const units = (action['ProvisionedThroughputOverride'] as Rec | undefined)?.['ReadCapacityUnits'];
    if (units !== undefined) table.read = units as number;
  }
  if (verb === 'Delete') delete aws.tables[region];
};

beforeEach(() => {
  sent = [];
  refuse = () => undefined;
  aws = {
    mode: 'PROVISIONED',
    tables: { [EAST]: { read: 7, write: 3, indexes: {} } },
    targets: new Map(),
  };
  warnSpy.mockReset();
  mockSend.mockReset().mockImplementation(async (command: { input: Rec }, region: string) => {
    if (command.constructor.name === 'DescribeTableCommand') return { Table: describeTable(region) };
    if (command.constructor.name === 'DeleteTableCommand') {
      describeTable(region);
      delete aws.tables[region];
    }
    if (command.constructor.name !== 'UpdateTableCommand') return {};
    for (const entry of (command.input['ReplicaUpdates'] ?? []) as Rec[]) {
      for (const [verb, action] of Object.entries(entry)) applyReplica(verb, action as Rec);
    }
    for (const entry of (command.input['GlobalSecondaryIndexUpdates'] ?? []) as Rec[]) {
      for (const [verb, action] of Object.entries(entry) as [string, Rec][]) {
        const name = action['IndexName'] as string;
        sent.push(`${verb} index ${name}`);
        const units = action['ProvisionedThroughput'] as Record<string, number> | undefined;
        for (const table of Object.values(aws.tables)) {
          if (verb === 'Create') {
            table.indexes[name] = {
              read: units?.['ReadCapacityUnits'] ?? 0,
              write: units?.['WriteCapacityUnits'] ?? 0,
            };
          }
          if (verb === 'Delete') delete table.indexes[name];
        }
      }
    }
    return {};
  });
  mockAutoScalingSend
    .mockReset()
    .mockImplementation(async (command: { input: Rec }, region: string) => {
      const name = command.constructor.name.replace('Command', '');
      const { input } = command;
      if (name.startsWith('Describe')) {
        const refused = refuse(`${name} ${region}`);
        if (refused) throw refused;
        const found = [...aws.targets]
          .filter(([key]) => key.startsWith(`${region} `))
          .map(([key, bounds]) => {
            const [, scope, side] = key.split(' ');
            const id = `table/${TABLE}${scope === 'table' ? '' : `/index/${scope}`}`;
            const [min, max] = bounds.split('-').map(Number);
            return {
              ResourceId: id,
              ScalableDimension: `dynamodb:${scope === 'table' ? 'table' : 'index'}:${side}CapacityUnits`,
              MinCapacity: min,
              MaxCapacity: max,
              PolicyName: `DynamoDB${side}CapacityUtilization:${id}`,
              PolicyType: 'TargetTrackingScaling',
              RoleARN:
                'arn:aws:iam::0:role/x/AWSServiceRoleForApplicationAutoScaling_DynamoDBTable',
            };
          })
          .filter(
            ({ ResourceId }) =>
              input['ResourceIds'] === undefined ||
              (input['ResourceIds'] as string[]).includes(ResourceId)
          );
        return { ScalableTargets: found, ScalingPolicies: found };
      }
      const scope = String(input['ResourceId']).split('/index/')[1] ?? 'table';
      const side = String(input['ScalableDimension']).includes('Read') ? 'Read' : 'Write';
      const key = `${region} ${scope} ${side}`;
      sent.push(`${name} ${key}`);
      const refused = refuse(`${name} ${key}`);
      if (refused) throw refused;
      if (name === 'RegisterScalableTarget') {
        aws.targets.set(key, `${input['MinCapacity']}-${input['MaxCapacity']}`);
      }
      if (name === 'DeregisterScalableTarget' && !aws.targets.delete(key)) {
        throw named('ObjectNotFoundException');
      }
      return {};
    });
});

const update = (desired: Rec, previous: Rec, context?: UpdateContext) =>
  new DynamoDBGlobalTableProvider().update('T', TABLE, GLOBAL, desired, previous, context);
const twoRegions = (indexes: Regional['indexes'] = {}): void => {
  aws.tables[EAST]!.indexes = structuredClone(indexes);
  aws.tables[WEST] = { read: 9, write: 3, indexes: structuredClone(indexes) };
};
const GSI = { gsi: { read: 7, write: 3 } };
const warned = (pattern: RegExp): number =>
  warnSpy.mock.calls.filter((c) => pattern.test(String(c[0]))).length;

/** The record `result` leaves, as the engine and a rollback write it, given to the next update. */
const nextContext = (properties: Rec, result: ResourceUpdateResult): UpdateContext => {
  const record = recordAfterRollbackUpdate(
    { physicalId: TABLE, resourceType: GLOBAL, properties, attributes: {} } as ResourceState,
    result
  );
  return unsettledContextOf(JSON.parse(JSON.stringify(record)));
};

describe('a new index whose replicas declare a read (#8889)', () => {
  it.each<[string, Rec, number]>([
    ['a fixed read', fixed(5), 5],
    ['a scaled read', scaled(8, 12), 8],
  ])('%s is sent after the index exists', async (_l, read, units) => {
    twoRegions();
    await update(template(fixed(9), { east: fixed(6), west: read }), template(fixed(9)));

    expect(sent.filter((call) => /index gsi|^Update /.test(call))).toEqual([
      'Update us-west-2',
      'Create index gsi',
      'Update us-west-2 gsi',
    ]);
    expect(aws.tables[WEST]!.indexes['gsi']!.read).toBe(units);
    expect(aws.tables[EAST]!.indexes['gsi']!.read).toBe(6);
  });

  it('so is one of a region the same update adds', async () => {
    await update(template(fixed(9), { east: fixed(6), west: fixed(5) }), template());

    expect(sent.filter((call) => /index gsi|^(Create|Update) us/.test(call))).toEqual([
      'Create us-west-2',
      'Update us-west-2',
      'Create index gsi',
      'Update us-west-2 gsi',
    ]);
    expect(aws.tables[WEST]).toMatchObject({ read: 9, indexes: { gsi: { read: 5 } } });
  });

  it('on demand, a read ceiling takes the same order', async () => {
    twoRegions();
    aws.mode = 'PAY_PER_REQUEST';
    const onDemand = (index: boolean): Rec => ({
      ...template(),
      BillingMode: 'PAY_PER_REQUEST',
      [WRITE]: undefined,
      ...(index && { GlobalSecondaryIndexes: [INDEX] }),
      Replicas: [EAST, WEST].map((Region) => ({
        Region,
        ...(index &&
          Region === WEST && {
            GlobalSecondaryIndexes: [{ IndexName: 'gsi', [CEILING]: { MaxReadRequestUnits: 11 } }],
          }),
      })),
    });
    await update(onDemand(true), onDemand(false));
    expect(sent.filter((call) => /gsi/.test(call))).toEqual([
      'Create index gsi',
      'Update us-west-2 gsi',
    ]);
  });

  it('an index deleted by hand does not fail an unrelated change', async () => {
    twoRegions();
    const had = template(fixed(9), { east: fixed(6), west: fixed(5) });
    await update({ ...had, [WRITE]: { WriteCapacityAutoScalingSettings: auto(3, 8) } }, had);
    expect(sent.filter((call) => /^(Create|Update) /.test(call))).toEqual([]);
  });

  it('nor does a tag of the replica', async () => {
    twoRegions();
    const had = template(fixed(9), { east: fixed(6), west: fixed(5) });
    const tagged = template(
      { ...fixed(9), Tags: [{ Key: 'k', Value: 'v' }] },
      { east: fixed(6), west: fixed(5) }
    );
    await update(tagged, had);
    expect(sent.filter((call) => /^(Create|Update) /.test(call))).toEqual(["Update us-west-2"]);
  });

  it('a changed read of an index deleted by hand fails, not in silence', async () => {
    twoRegions();
    const reads = (west: number) => template(fixed(9), { east: fixed(6), west: fixed(west) });
    await expect(update(reads(8), reads(5))).rejects.toThrow();
    expect(sent).toContain('Update us-west-2 gsi');
  });

  it('an existing index keeps its one replica update', async () => {
    twoRegions(GSI);
    const reads = (west: number) => template(fixed(9), { east: fixed(7), west: fixed(west) });
    await update(reads(8), reads(7));
    expect(sent.filter((call) => /^Update us/.test(call))).toEqual(['Update us-west-2 gsi']);
  });
});

describe('a replica deleted by hand (#8889)', () => {
  it('can be taken out of the template, and its region is left alone', async () => {
    aws.targets.set(`${WEST} table Read`, '5-10');
    const result = await update(template(), template(scaled(5, 10)));

    expect(sent.filter((call) => call.includes(WEST))).toEqual([]);
    expect(aws.targets.get(`${WEST} table Read`)).toBe('5-10');
    expect(warned(/lists no replica of .* in us-west-2.*has no replica to delete/)).toBe(1);
    expect(warned(/To make the replica again/)).toBe(0);
    expect(result.leftUnsettled).toBeUndefined();
  });

  it('a new index read there is refused before the index is made', async () => {
    await expect(
      update(template(fixed(9), { east: fixed(6), west: fixed(5) }), template(fixed(9)))
    ).rejects.toThrow(/lists no replica/);
    expect(sent).toEqual([]);
  });

  it.each<[string, Rec]>([
    ['a changed tag alone', { ...fixed(9), Tags: [{ Key: 'k', Value: 'v' }] }],
    ['a tag beside a changed read', { ...fixed(8), Tags: [{ Key: 'k', Value: 'v' }] }],
  ])('%s never reaches a table of the same name there', async (_l, west) => {
    await expect(update(template(west), template(fixed(9)))).rejects.toThrow(
      /lists no replica .*Nothing was applied to the table; remove us-west-2 from Replicas/
    );
    expect(sent).toEqual([]);
    expect(mockSend.mock.calls.filter(([, region]) => region === WEST)).toEqual([]);
  });

  it('a stack-wide tag is refused before the deploy region takes it', async () => {
    const tagged = (value: string): Rec => {
      const bag = template(fixed(9));
      const Tags = [{ Key: 'k', Value: value }];
      return { ...bag, Replicas: (bag['Replicas'] as Rec[]).map((entry) => ({ ...entry, Tags })) };
    };
    const marked: string[] = [];
    await expect(
      update(tagged('b'), tagged('a'), { markUnsettled: (name) => marked.push(name) })
    ).rejects.toThrow(/lists no replica/);
    expect(marked).toEqual([]);
    expect(
      mockSend.mock.calls.filter(([c]) => !c.constructor.name.startsWith('Describe'))
    ).toEqual([]);
  });

  it.each([
    ['DeletionProtectionEnabled', false],
    ['DisassociationProtectionEnabled', true],
  ])('an unchanged %s is not sent to another table of that name', async (member, value) => {
    const answer = mockSend.getMockImplementation()!;
    mockSend.mockImplementation(async (command: { input: Rec }, region: string) =>
      region === WEST && command.constructor.name === 'DescribeTableCommand'
        ? { Table: { TableName: TABLE, TableStatus: 'ACTIVE', [member]: !value } }
        : answer(command, region)
    );
    const had = template({ ...fixed(9), [member]: value });
    await update({ ...had, [WRITE]: { WriteCapacityAutoScalingSettings: auto(3, 8) } }, had);
    const west = mockSend.mock.calls.filter(([, region]) => region === WEST);
    expect(west.map(([command]) => command.constructor.name)).not.toContain('UpdateTableCommand');
  });

  it('its replica settings are not corrected on another table of that name', async () => {
    const answer = mockSend.getMockImplementation()!;
    mockSend.mockImplementation(async (command: { input: Rec }, region: string) =>
      region === WEST && command.constructor.name === 'DescribeTableCommand'
        ? { Table: { TableName: TABLE, TableStatus: 'ACTIVE' } }
        : region === WEST && command.constructor.name === 'DescribeContributorInsightsCommand'
          ? { ContributorInsightsStatus: 'ENABLED' }
          : answer(command, region)
    );
    const off = { ContributorInsightsSpecification: { Enabled: false } };
    const index = {
      IndexName: 'gsi',
      ...off,
    };
    twoRegions(GSI);
    delete aws.tables[WEST];
    const bag = template(fixed(9), { east: {}, west: {} });
    const replicas = bag['Replicas'] as Rec[];
    const had = { ...bag, Replicas: [replicas[0], { ...replicas[1], ...off, GlobalSecondaryIndexes: [index] }] };
    await update({ ...had, [WRITE]: { WriteCapacityAutoScalingSettings: auto(3, 8) } }, had);
    const west = mockSend.mock.calls.filter(([, region]) => region === WEST);
    expect(west.map(([command]) => command.constructor.name)).toEqual([]);
  });

  it('a rollback warns, leaves that region alone and does the rest', async () => {
    const wide = { [WRITE]: { WriteCapacityAutoScalingSettings: auto(3, 8) } };
    await update(template(fixed(8), { east: fixed(6), west: fixed(5) }, wide), template(fixed(9)), {
      replayingState: true,
    });
    expect(warned(/settings cannot be applied; the rest of this update goes on/)).toBe(1);
    expect(aws.targets.get(`${EAST} table Write`)).toBe('3-8');
    expect(sent.filter((call) => call.includes(WEST))).toEqual([]);
  });

  it('on demand, taking it out says so too', async () => {
    aws.mode = 'PAY_PER_REQUEST';
    const onDemand = (regions: string[]): Rec => ({
      ...template(),
      BillingMode: 'PAY_PER_REQUEST',
      [WRITE]: undefined,
      Replicas: regions.map((Region) => ({ Region })),
    });
    await update(onDemand([EAST]), onDemand([EAST, WEST]));
    expect(warned(/lists no replica of .* in us-west-2.*has no replica to delete/)).toBe(1);
  });

  it('a listed one is still deleted', async () => {
    twoRegions();
    await update(template(), template(fixed(9)));
    expect(sent).toContain('Delete us-west-2');
  });
});

describe('a scaling target AWS would not remove (#8894)', () => {
  const both = { east: fixed(7), west: fixed(7) };
  const cases: [string, () => void, Rec, Rec, string, string, string][] = [
    [
      'the target of a removed index',
      () => twoRegions(GSI),
      template(fixed(9)),
      template(fixed(9), both),
      `${EAST} gsi Write`,
      'GlobalSecondaryIndexes',
      'GlobalSecondaryIndexes.ScalableTargets.us-east-1.Write',
    ],
    [
      'the same in another region',
      () => twoRegions(GSI),
      template(fixed(9)),
      template(fixed(9), both),
      `${WEST} gsi Write`,
      'GlobalSecondaryIndexes',
      'GlobalSecondaryIndexes.ScalableTargets.us-west-2.Write',
    ],
    [
      'the read target of a replica',
      () => twoRegions(),
      template(fixed(9)),
      template(scaled(5, 10)),
      `${WEST} table Read`,
      'Replicas',
      'Replicas.ScalableTargets.us-west-2.Read',
    ],
    [
      "the deploy region's read target",
      () => twoRegions(),
      template(fixed(9)),
      template(fixed(9), undefined, {
        Replicas: [
          { Region: EAST, ...scaled(5, 10) },
          { Region: WEST, ...fixed(9) },
        ],
      }),
      `${EAST} table Read`,
      'Replicas',
      'Replicas.ScalableTargets.us-east-1.Read',
    ],
    [
      'the target of a removed replica',
      () => twoRegions(),
      template(),
      template(fixed(9)),
      `${WEST} table Write`,
      'Replicas',
      'Replicas.ScalableTargets.us-west-2.All',
    ],
  ];

  it.each(cases)(
    '%s stays recorded, and the next update removes it',
    async (_l, arrange, desired, previous, target, key, path) => {
      arrange();
      aws.targets.set(target, '5-10');
      refuse = (call) => (call === `DeregisterScalableTarget ${target}` ? denied() : undefined);
      const first = await update(desired, previous);
      expect(aws.targets.has(target)).toBe(true);
      expect(first.leftUnsettled).toContain(key);
      expect(Object.keys(first.leftUnsettledItems ?? {})).toContain(path);

      refuse = () => undefined;
      const second = await update(desired, desired, nextContext(desired, first));
      expect(aws.targets.has(target)).toBe(false);
      expect(second.leftUnsettled).toBeUndefined();
      expect(Object.values(second.leftUnsettledItems ?? {}).flat()).toEqual([]);
    }
  );

  it.each(cases)('%s that is already gone is a success', async (_l, arrange, desired, previous) => {
    arrange();
    const result = await update(desired, previous);
    expect(result.leftUnsettled).toBeUndefined();
  });

  it('a removed index takes a target made by hand with it in every region', async () => {
    twoRegions(GSI);
    for (const region of [EAST, WEST]) aws.targets.set(`${region} gsi Read`, '7-50');
    await update(template(fixed(9)), template(fixed(9), { east: fixed(7), west: fixed(7) }));
    expect([...aws.targets.keys()].filter((key) => key.includes('gsi'))).toEqual([]);
  });

  it('the next update keeps a target the template declares again', async () => {
    twoRegions(GSI);
    const items = new Map([
      ['GlobalSecondaryIndexes.ScalableTargets.us-west-2.Write', new Set(['gsi'])],
    ]);
    const desired = template(fixed(9), both);
    await update(desired, desired, {
      unsettledProperties: new Set(['GlobalSecondaryIndexes']),
      unsettledItems: items,
    });
    expect(sent.filter((call) => call.startsWith('Deregister'))).toEqual([]);
  });

  it('a recorded target in a region without a replica is left alone', async () => {
    aws.targets.set(`${WEST} gsi Write`, '3-6');
    const desired = template();
    await update(desired, desired, {
      unsettledProperties: new Set(['GlobalSecondaryIndexes']),
      unsettledItems: new Map([
        ['GlobalSecondaryIndexes.ScalableTargets.us-west-2.Write', new Set(['gsi'])],
      ]),
    });
    expect(sent.filter((call) => call.includes(WEST))).toEqual([]);
  });

  it('a secret index name is recorded masked', async () => {
    twoRegions(GSI);
    refuse = (call) => (call.startsWith('Deregister') ? denied() : undefined);
    const result = await update(template(fixed(9)), template(fixed(9), both), {
      maskSecrets: (text) => text.replaceAll('gsi', '***'),
    });
    expect(JSON.stringify(result.leftUnsettledItems)).toContain('***');
    expect(JSON.stringify(result.leftUnsettledItems)).not.toContain('gsi');
  });

  it('a masked index name is never used', async () => {
    twoRegions();
    const desired = template(fixed(9));
    await update(desired, desired, {
      unsettledProperties: new Set(['GlobalSecondaryIndexes']),
      unsettledItems: new Map([
        ['GlobalSecondaryIndexes.ScalableTargets.us-west-2.Write', new Set(['***'])],
      ]),
    });
    expect(sent.filter((call) => call.startsWith('Deregister'))).toEqual([]);
  });

  it('a removed replica whose targets could not be listed is looked at again', async () => {
    twoRegions();
    aws.targets.set(`${WEST} table Write`, '3-6');
    refuse = (call) => (call === `DescribeScalableTargets ${WEST}` ? denied() : undefined);
    const first = await update(template(), template(fixed(9)));
    expect(first.leftUnsettled).toEqual(['Replicas']);
    refuse = () => undefined;
    await update(template(), template(), nextContext(template(), first));
    expect(aws.targets.has(`${WEST} table Write`)).toBe(false);
  });

  it('a table made again in that region under the same name ends the retry', async () => {
    twoRegions();
    aws.targets.set(`${WEST} table Write`, '3-6');
    refuse = (call) => (call.startsWith('Deregister') ? denied() : undefined);
    const first = await update(template(), template(fixed(9)));
    const context = nextContext(template(), first);
    refuse = () => undefined;
    const answer = mockSend.getMockImplementation()!;
    mockSend.mockImplementation(async (command: { input: Rec }, region: string) =>
      command.constructor.name === 'DescribeTableCommand' && region === WEST
        ? { Table: { ...describeTable(EAST), Replicas: [] } }
        : answer(command, region)
    );
    const second = await update(template(), template(), context);
    expect(aws.targets.has(`${WEST} table Write`)).toBe(true);
    expect(second.leftUnsettled).toBeUndefined();
  });

  it('a switch whose listing failed in one region looks again on the next update', async () => {
    twoRegions();
    aws.targets.set(`${WEST} table Read`, '7-40000');
    refuse = (call) => (call === `DescribeScalableTargets ${WEST}` ? denied() : undefined);
    const provisioned = template(fixed(9));
    const onDemand = { ...provisioned, BillingMode: 'PAY_PER_REQUEST' };
    const first = await update(onDemand, provisioned);
    expect(first.leftUnsettled).toEqual(['BillingMode']);
    expect(aws.targets.has(`${WEST} table Read`)).toBe(true);
    refuse = () => undefined;
    aws.mode = 'PAY_PER_REQUEST';
    const second = await update(onDemand, onDemand, nextContext(onDemand, first));
    expect(aws.targets.has(`${WEST} table Read`)).toBe(false);
    expect(second.leftUnsettled).toBeUndefined();
  });

  it('that switch still knows the starting read when the template drops it', async () => {
    twoRegions();
    aws.targets.set(`${WEST} table Read`, '7-40000');
    refuse = (call) => (call === `DescribeScalableTargets ${WEST}` ? denied() : undefined);
    const onDemand = {
      ...template(),
      BillingMode: 'PAY_PER_REQUEST',
      [WRITE]: undefined,
      Replicas: [EAST, WEST].map((Region) => ({ Region })),
    };
    const first = await update(onDemand, template(fixed(9)));
    aws.mode = 'PAY_PER_REQUEST';
    const again = await update(onDemand, onDemand, nextContext(onDemand, first));
    expect(again.leftUnsettled).toEqual(['BillingMode']);
    refuse = () => undefined;
    const last = await update(onDemand, onDemand, nextContext(onDemand, again));
    expect(aws.targets.has(`${WEST} table Read`)).toBe(false);
    expect(last.leftUnsettled).toBeUndefined();
  });

  it('a target of the user at the default start is kept when the recorded start differs', async () => {
    twoRegions();
    aws.targets.set(`${WEST} table Read`, '7-40000');
    refuse = (call) => (call === `DescribeScalableTargets ${WEST}` ? denied() : undefined);
    const onDemand = {
      ...template(),
      BillingMode: 'PAY_PER_REQUEST',
      [WRITE]: undefined,
      Replicas: [EAST, WEST].map((Region) => ({ Region })),
    };
    const first = await update(onDemand, template(fixed(9)));
    aws.mode = 'PAY_PER_REQUEST';
    refuse = () => undefined;
    aws.targets.set(`${WEST} table Read`, '5-40000');
    await update(onDemand, onDemand, nextContext(onDemand, first));
    expect(aws.targets.get(`${WEST} table Read`)).toBe('5-40000');
  });

  it('a secret starting read is never written into a path', async () => {
    twoRegions();
    refuse = (call) => (call === `DescribeScalableTargets ${WEST}` ? denied() : undefined);
    const provisioned = template(fixed(9));
    const result = await update({ ...provisioned, BillingMode: 'PAY_PER_REQUEST' }, provisioned, {
      maskSecrets: ((text: string) => (text === '7' ? '***' : text)) as SecretMasker,
    });
    expect(result.leftUnsettled).toEqual(['BillingMode']);
    expect(JSON.stringify(result.leftUnsettledItems ?? {})).not.toContain('Start');
  });

  it('an index name of 255 characters keeps its starting read', () => {
    const name = 'i'.repeat(255);
    const path = 'BillingMode.ScalableTargets.us-west-2.Start.7';
    const record = { unsettledProperties: ['BillingMode'], unsettledItems: { [path]: [name] } };
    const items = unsettledItemsOf(record);
    expect(recordedStarts(items, WEST, name)).toEqual([7]);
    expect(recordedStarts(items, EAST, name)).toEqual([]);
  });

  it('a target whose policy and then whose registration was refused is not forgotten', async () => {
    twoRegions();
    const desired = template(scaled(5, 10));
    refuse = (call) => (call === `PutScalingPolicy ${WEST} table Read` ? denied() : undefined);
    const first = await update(desired, template(fixed(9)));
    refuse = (call) => (call === `RegisterScalableTarget ${WEST} table Read` ? denied() : undefined);
    const second = await update(desired, template(fixed(9)), nextContext(desired, first));
    refuse = () => undefined;
    await update(template(fixed(9)), template(fixed(9)), nextContext(desired, second));
    expect(aws.targets.has(`${WEST} table Read`)).toBe(false);
  });

  it("a target of the user is kept after cdkd's own registration was refused", async () => {
    twoRegions();
    aws.targets.set(`${WEST} table Read`, '2-4');
    refuse = (call) => (call === `RegisterScalableTarget ${WEST} table Read` ? denied() : undefined);
    const wanted = template(scaled(5, 10));
    const first = await update(wanted, template(fixed(9)));
    expect(first.leftUnsettled).toEqual(['Replicas']);
    refuse = () => undefined;
    await update(template(fixed(9)), template(fixed(9)), nextContext(wanted, first));
    expect(aws.targets.get(`${WEST} table Read`)).toBe('2-4');
  });

  it('names one path holds from the record and from a failed attempt are both tried', async () => {
    twoRegions();
    const path = 'GlobalSecondaryIndexes.ScalableTargets.us-west-2.Write';
    aws.targets.set(`${WEST} old Write`, '3-6').set(`${WEST} new Write`, '3-6');
    const provider = new DynamoDBGlobalTableProvider();
    provider.owedByFailedUpdate.set(TABLE, new Map([[path, new Set(['new'])]]));
    const desired = template(fixed(9));
    await provider.update('T', TABLE, GLOBAL, desired, desired, {
      unsettledProperties: new Set(['GlobalSecondaryIndexes']),
      unsettledItems: new Map([[path, new Set(['old'])]]),
    });
    expect([...aws.targets.keys()].filter((key) => / (old|new) /.test(key))).toEqual([]);
  });

  it('a retry in the same run finishes a removal whose update failed later', async () => {
    twoRegions();
    aws.targets.set(`${WEST} table Write`, '3-6');
    refuse = (call) => (call.startsWith('DescribeScalableTargets') ? denied() : undefined);
    const answer = mockSend.getMockImplementation()!;
    let failing = true;
    mockSend.mockImplementation(async (command: { input: Rec }, region: string) => {
      if (failing && command.constructor.name === 'UpdateTimeToLiveCommand') throw denied();
      return answer(command, region);
    });
    const provider = new DynamoDBGlobalTableProvider();
    const attempt = () =>
      provider.update(
        'T',
        TABLE,
        GLOBAL,
        { ...template(), TimeToLiveSpecification: { AttributeName: 'ttl', Enabled: true } },
        template(fixed(9))
      );
    await expect(attempt()).rejects.toThrow();
    expect(aws.targets.has(`${WEST} table Write`)).toBe(true);
    // An attempt that ends before it could look keeps what the first one left.
    mockSend.mockRejectedValueOnce(denied());
    await expect(attempt()).rejects.toThrow();
    failing = false;
    refuse = () => undefined;
    await attempt();
    expect(aws.targets.has(`${WEST} table Write`)).toBe(false);
  });

  it('a target without its policy is removed when the template then drops the scaling', async () => {
    twoRegions();
    refuse = (call) => (call === `PutScalingPolicy ${WEST} table Read` ? denied() : undefined);
    const first = await update(template(scaled(5, 10)), template(fixed(9)));
    expect(aws.targets.get(`${WEST} table Read`)).toBe('5-10');
    refuse = () => undefined;
    // The live read shows a target without its policy as a fixed read.
    await update(template(fixed(9)), template(fixed(9)), nextContext(template(scaled(5, 10)), first));
    expect(aws.targets.has(`${WEST} table Read`)).toBe(false);
  });

  it('a retry reports only what is still left of a path', async () => {
    twoRegions();
    const path = 'GlobalSecondaryIndexes.ScalableTargets.us-west-2.Write';
    aws.targets.set(`${WEST} one Write`, '3-6').set(`${WEST} two Write`, '3-6');
    refuse = (call) => (call === `DeregisterScalableTarget ${WEST} two Write` ? denied() : undefined);
    const desired = template(fixed(9));
    const result = await update(desired, desired, {
      unsettledProperties: new Set(['GlobalSecondaryIndexes']),
      unsettledItems: new Map([[path, new Set(['one', 'two'])]]),
    });
    expect(result.leftUnsettledItems).toEqual({ [path]: ['two'] });
  });

  it('a path a retry finished is reported empty beside one that is still refused', async () => {
    twoRegions();
    const path = (region: string) => `Replicas.ScalableTargets.${region}.Read`;
    aws.targets.set(`${EAST} table Read`, '5-10').set(`${WEST} table Read`, '5-10');
    refuse = (call) => (call === `DeregisterScalableTarget ${EAST} table Read` ? denied() : undefined);
    const desired = template(fixed(9));
    const result = await update(desired, desired, {
      unsettledProperties: new Set(['Replicas']),
      unsettledItems: new Map([EAST, WEST].map((region) => [path(region), new Set(['-'])])),
    });
    expect(result.leftUnsettledItems).toEqual({ [path(EAST)]: ['-'], [path(WEST)]: [] });
  });

  it('an update that fails later does not name a removal that finished', async () => {
    twoRegions();
    aws.targets.set(`${WEST} table Read`, '5-10');
    const answer = mockSend.getMockImplementation()!;
    mockSend.mockImplementation(async (command: { input: Rec }, region: string) => {
      if (command.constructor.name === 'UpdateTimeToLiveCommand') throw denied();
      return answer(command, region);
    });
    const attempted = new Map<string, readonly string[]>();
    const ttl = { TimeToLiveSpecification: { AttributeName: 'ttl', Enabled: true } };
    await expect(
      update({ ...template(fixed(9)), ...ttl }, template(scaled(5, 10)), {
        markAttempted: (path, items) => attempted.set(path, items),
      })
    ).rejects.toThrow();
    expect(aws.targets.has(`${WEST} table Read`)).toBe(false);
    expect([...attempted.keys()].filter((path) => path.includes('ScalableTargets'))).toEqual([]);
  });

  it('a refused removal is named at once, before a later step can time out', async () => {
    twoRegions();
    aws.targets.set(`${WEST} table Read`, '5-10');
    refuse = (call) => (call === `DeregisterScalableTarget ${WEST} table Read` ? denied() : undefined);
    const named = new Set<string>();
    let before: string[] = [];
    const answer = mockSend.getMockImplementation()!;
    mockSend.mockImplementation(async (command: { input: Rec }, region: string) => {
      if (command.constructor.name === 'UpdateTimeToLiveCommand') before = [...named];
      return answer(command, region);
    });
    const ttl = { TimeToLiveSpecification: { AttributeName: 'ttl', Enabled: true } };
    await update({ ...template(fixed(9)), ...ttl }, template(scaled(5, 10)), {
      markAttempted: (path) => void named.add(path),
    });
    expect(before).toEqual(['Replicas.ScalableTargets.us-west-2.Read']);
  });

  it('a Delete of a replica names its targets before it is sent', async () => {
    twoRegions();
    const named = new Set<string>();
    const answer = mockSend.getMockImplementation()!;
    let before: string[] = [];
    mockSend.mockImplementation(async (command: { input: Rec }, region: string) => {
      if (JSON.stringify(command.input).includes('"Delete"')) before = [...named];
      return answer(command, region);
    });
    await update(template(), template(fixed(9)), { markAttempted: (path) => void named.add(path) });
    expect(before).toEqual(['Replicas.ScalableTargets.us-west-2.All']);
  });

  it('an update that fails later still hands over what AWS refused', async () => {
    twoRegions();
    aws.targets.set(`${WEST} table Write`, '3-6');
    refuse = (call) => (call.startsWith('Deregister') ? denied() : undefined);
    const answer = mockSend.getMockImplementation()!;
    mockSend.mockImplementation(async (command: { input: Rec }, region: string) => {
      if (command.constructor.name === 'UpdateTimeToLiveCommand') throw denied();
      return answer(command, region);
    });
    const attempted = new Map<string, readonly string[]>();
    const marked = new Set<string>();
    await expect(
      update(
        { ...template(), TimeToLiveSpecification: { AttributeName: 'ttl', Enabled: true } },
        template(fixed(9)),
        {
          markUnsettled: (name) => marked.add(name),
          markAttempted: (path, items) => attempted.set(path, items),
        }
      )
    ).rejects.toThrow();
    expect(marked).toContain('Replicas');
    expect(attempted.get('Replicas.ScalableTargets.us-west-2.All')).toEqual(['-']);
  });

  it('a refused policy of a declared target is tried again too', async () => {
    twoRegions();
    refuse = (call) => (call === `PutScalingPolicy ${WEST} table Read` ? denied() : undefined);
    const first = await update(template(scaled(5, 10)), template(fixed(9)));
    expect(first.leftUnsettled).toEqual(['Replicas']);
    refuse = () => undefined;
    const desired = template(scaled(5, 10));
    await update(desired, template(fixed(9)), nextContext(desired, first));
    expect(aws.targets.get(`${WEST} table Read`)).toBe('5-10');
    expect(sent.filter((call) => call.startsWith('Deregister'))).toEqual([]);
  });
});

describe('the delete of a table whose record names targets', () => {
  const OLD_READ = 'us-east-1 old Read';
  const OLD_WRITE = 'us-east-1 old Write';
  const destroy = (
    items: Record<string, string[]>,
    provider = new DynamoDBGlobalTableProvider(),
    recorded: Rec = template()
  ): Promise<unknown> =>
    provider.delete(
      'T',
      TABLE,
      GLOBAL,
      recorded,
      {
        expectedRegion: EAST,
        ...owedDeleteContext({
          unsettledProperties: Object.keys(items).map((path) => path.split('.')[0]),
          unsettledItems: items,
        }),
      }
    );
  const calls = (): number => mockSend.mock.calls.length + mockAutoScalingSend.mock.calls.length;

  it.each<[string, Record<string, string[]>, string[], string[]]>([
    ['a removed index, its read', { 'Replicas.ScalableTargets.us-east-1.Read': ['old'] }, [OLD_READ], [OLD_WRITE]],
    ['a removed index, its write', { 'GlobalSecondaryIndexes.ScalableTargets.us-east-1.Write': ['old'] }, [OLD_WRITE], [OLD_READ]],
    ['a switch that listed nothing', { 'BillingMode.ScalableTargets.us-east-1.Start.7': ['old'] }, [OLD_READ, OLD_WRITE], []],
    ['a removed replica', { 'Replicas.ScalableTargets.us-west-2.All': ['-'] }, ['us-west-2 table Read', 'us-west-2 old Read'], [OLD_READ]],
    ['an index of a removed replica', { 'Replicas.ScalableTargets.us-west-2.Read': ['old'] }, ['us-west-2 old Read'], [OLD_READ]],
  ])('%s: its targets go too', async (_l, items, gone, kept) => {
    for (const key of [...gone, ...kept]) aws.targets.set(key, '3-6');
    await destroy(items);
    expect([...aws.targets.keys()]).toEqual(kept);
    expect(aws.tables).toEqual({});
  });

  it.each([
    ['Replicas.ScalableTargets.us-east-1.Read', ['Read']],
    ['WriteProvisionedThroughputSettings.ScalableTargets.us-east-1.Write', ['Write']],
    ['BillingMode.ScalableTargets.us-east-1.Start.7', ['Read', 'Write']],
  ])('%s: so do those of a table that is gone already', async (path, sides) => {
    aws.tables = {};
    for (const side of ['Read', 'Write']) aws.targets.set(`us-east-1 table ${side}`, '3-6');
    await destroy({ [path]: ['-'] });
    expect([...aws.targets.keys()]).toEqual(
      ['Read', 'Write'].filter((side) => !sides.includes(side)).map((side) => `us-east-1 table ${side}`)
    );
  });

  it('they go when the table itself is gone already', async () => {
    aws.tables = {};
    for (const key of [OLD_READ, 'us-west-2 table Read']) aws.targets.set(key, '3-6');
    await destroy({
      'Replicas.ScalableTargets.us-east-1.Read': ['old'],
      'Replicas.ScalableTargets.us-west-2.All': ['-'],
    });
    expect([...aws.targets.keys()]).toEqual([]);
  });

  it('a table that lives in that region under the same name keeps its targets', async () => {
    aws.tables = { [WEST]: { read: 1, write: 1, indexes: {} } };
    aws.targets.set('us-west-2 table Read', '3-6');
    await destroy({ 'Replicas.ScalableTargets.us-west-2.All': ['-'] });
    expect([...aws.targets.keys()]).toEqual(['us-west-2 table Read']);
    expect(warned(/were left registered/)).toBe(1);
  });

  it('a refused removal warns and the delete goes on, as for any other target', async () => {
    aws.targets.set(OLD_READ, '3-6');
    refuse = (call) => (call.endsWith(OLD_READ) ? denied() : undefined);
    await destroy({ 'Replicas.ScalableTargets.us-east-1.Read': ['old'] });
    expect(aws.tables).toEqual({});
    expect(warned(/old|us-east-1/)).toBeGreaterThan(0);
  });

  const indexed = template(undefined, { east: scaled(3, 6) });
  const deregistered = (): string[] =>
    sent.filter((call) => call.startsWith('Deregister')).map((call) => call.split(' ').slice(1).join(' '));

  it('an index deleted by hand loses the targets the template declares, each once', async () => {
    const keys = ['us-east-1 gsi Read', 'us-east-1 gsi Write'];
    for (const key of [...keys, OLD_READ]) aws.targets.set(key, '3-6');
    await destroy({ 'Replicas.ScalableTargets.us-east-1.Read': ['gsi'] }, undefined, indexed);
    expect([...aws.targets.keys()]).toEqual([OLD_READ]);
    expect(deregistered().filter((key) => key.includes('gsi')).sort()).toEqual(keys);
  });

  it('a read declared for another region is not looked for in the deploy region', async () => {
    await destroy({}, undefined, template(fixed(9), { east: fixed(6), west: scaled(5, 10) }));
    expect(sent.join()).toContain('us-east-1 gsi Write');
    expect(sent.join()).not.toContain('us-east-1 gsi Read');
  });

  it('with the table gone too, only the owed ones go, as in CloudFormation', async () => {
    aws.tables = {};
    for (const key of ['us-east-1 gsi Read', 'us-east-1 gsi Write']) aws.targets.set(key, '3-6');
    await destroy({ 'Replicas.ScalableTargets.us-east-1.Read': ['gsi'] }, undefined, indexed);
    expect([...aws.targets.keys()]).toEqual(['us-east-1 gsi Write']);
  });

  it('an index with a fixed capacity or a masked name, or a live one, costs no call', async () => {
    const run = async (recorded: Rec, indexes: Regional['indexes']): Promise<number> => {
      aws.tables = { [EAST]: { read: 7, write: 3, indexes: structuredClone(indexes) } };
      const before = calls();
      await destroy({}, undefined, recorded);
      return calls() - before;
    };
    const base = await run(template(), {});
    const [index] = indexed['GlobalSecondaryIndexes'] as Rec[];
    const only = (entry: Rec): Rec => ({ ...template(), GlobalSecondaryIndexes: [entry] });
    expect(await run(only({ ...index, [WRITE]: { WriteCapacityUnits: 3 } }), {})).toBe(base);
    expect(await run(only({ ...index, IndexName: '***' }), {})).toBe(base);
    expect(await run(indexed, GSI)).toBe(await run(template(), GSI));
    expect(await run(indexed, {})).toBeGreaterThan(base);
  });

  it('a masked name is not used', async () => {
    await destroy({ 'Replicas.ScalableTargets.us-east-1.Read': ['***'] });
    expect(sent.join()).not.toContain('***');
  });

  it('no owed name, or one the table still has, costs no call', async () => {
    const run = async (items: Record<string, string[]>): Promise<number> => {
      aws.tables = { [EAST]: { read: 7, write: 3, indexes: structuredClone(GSI) } };
      const before = calls();
      await destroy(items);
      return calls() - before;
    };
    const base = await run({});
    expect(await run({ Tags: ['k'] })).toBe(base);
    expect(await run({ 'Replicas.ScalableTargets.us-east-1.Read': ['gsi', '-'] })).toBe(base);
    expect(await run({ 'Replicas.ScalableTargets.us-east-1.Read': ['old'] })).toBeGreaterThan(base);
  });

  it('what an update of this run left goes too', async () => {
    twoRegions(GSI);
    const provider = new DynamoDBGlobalTableProvider();
    const key = 'us-east-1 gsi Write';
    aws.targets.set(key, '3-6');
    refuse = (call) => (call === `DeregisterScalableTarget ${key}` ? denied() : undefined);
    const answer = mockSend.getMockImplementation()!;
    mockSend.mockImplementation(async (command: { input: Rec }, region: string) => {
      if (command.constructor.name === 'UpdateTimeToLiveCommand') throw denied();
      return answer(command, region);
    });
    const next = template(fixed(9), undefined, {
      TimeToLiveSpecification: { AttributeName: 'ttl', Enabled: true },
    });
    await expect(
      provider.update('T', TABLE, GLOBAL, next, template(fixed(9), { east: fixed(7), west: fixed(7) }))
    ).rejects.toThrow();
    expect(aws.targets.has(key)).toBe(true);
    expect(aws.tables[EAST]!.indexes).toEqual({});
    refuse = () => undefined;
    await destroy({}, provider);
    expect([...aws.targets.keys()]).toEqual([]);
    expect(provider.owedByFailedUpdate.size).toBe(0);
  });

  it('a table that is gone already ends what an update of this run left', async () => {
    aws.tables = {};
    aws.targets.set(OLD_READ, '3-6');
    const provider = new DynamoDBGlobalTableProvider();
    provider.owedByFailedUpdate.set(
      TABLE,
      new Map([['Replicas.ScalableTargets.us-east-1.Read', new Set(['old'])]])
    );
    await destroy({}, provider);
    expect([...aws.targets.keys()]).toEqual([]);
    expect(provider.owedByFailedUpdate.size).toBe(0);
  });
});

/** The property twin of `specs/tla/replica-scaling`: ReadAfterIndex and NoForgottenTarget. */
describe('any run of updates with refused scaling calls (generated)', () => {
  type Read = 'fixed' | 'scaled';
  interface Shape {
    west: Read;
    index: Read | undefined;
  }
  const readOf = (kind: Read): Rec => (kind === 'scaled' ? scaled(5, 10) : fixed(9));
  const templateOf = ({ west, index }: Shape): Rec =>
    template(readOf(west), index && { east: fixed(6), west: readOf(index) });
  const declared = ({ west, index }: Shape): string[] =>
    [
      `${EAST} table Write`,
      `${WEST} table Write`,
      ...(west === 'scaled' ? [`${WEST} table Read`] : []),
      ...(index ? [`${EAST} gsi Write`, `${WEST} gsi Write`] : []),
      ...(index === 'scaled' ? [`${WEST} gsi Read`] : []),
    ].sort();
  const reads = fc.constantFrom<Read>('fixed', 'scaled');
  const shapes = fc.record({ west: reads, index: fc.option(reads, { nil: undefined }) });

  it('leaves exactly the declared targets once AWS refuses nothing', async () => {
    const reset = mockAutoScalingSend.getMockImplementation()!;
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.tuple(shapes, fc.array(fc.boolean(), { maxLength: 8 })), {
          minLength: 1,
          maxLength: 5,
        }),
        async (steps) => {
          mockAutoScalingSend.mockImplementation(reset);
          aws.targets.clear();
          twoRegions();
          const policies = new Set<string>();
          let refusals: boolean[] = [];
          refuse = (call) => {
            const [name, ...key] = call.split(' ');
            if (refusals.shift()) return denied();
            if (name === 'PutScalingPolicy') policies.add(key.join(' '));
            if (name === 'DeleteScalingPolicy') policies.delete(key.join(' '));
            return undefined;
          };
          const isScaled = (key: string) => aws.targets.has(key) && policies.has(key);
          /** What the engine reads back: a target without its policy is no scaling. */
          const live = (keys: ReadonlySet<string>, recorded: Rec): Rec => {
            const index = aws.tables[EAST]!.indexes['gsi'] && {
              east: fixed(6),
              west: readOf(isScaled(`${WEST} gsi Read`) ? 'scaled' : 'fixed'),
            };
            const now = template(
              readOf(isScaled(`${WEST} table Read`) ? 'scaled' : 'fixed'),
              index || undefined
            );
            const previous = { ...recorded };
            for (const key of keys) {
              if (now[key] === undefined) delete previous[key];
              else previous[key] = now[key];
            }
            return previous;
          };
          let recorded = template(fixed(9));
          let context: UpdateContext = {};
          const run = async (desired: Rec) => {
            const result = await update(
              desired,
              live(context.unsettledProperties ?? new Set(), recorded),
              context
            );
            recorded = desired;
            context = nextContext(desired, result);
          };
          for (const [shape, refused] of steps) {
            refusals = [...refused];
            await run(templateOf(shape));
          }
          refusals = [];
          const last = steps.at(-1)![0];
          if ((context.unsettledProperties?.size ?? 0) > 0) await run(templateOf(last));
          expect(context.unsettledProperties?.size ?? 0).toBe(0);
          const settled = [...aws.targets.keys()].sort();
          // No step makes or drops a table's own write target or a replica: examples above cover them.
          const made = declared(last).filter((key) => !key.endsWith('table Write'));
          expect(settled.filter((key) => !key.endsWith('table Write'))).toEqual(made);
        }
      ),
      {
        seed: Number(process.env['CDKD_PBT_SEED'] ?? 8889),
        numRuns: Number(process.env['CDKD_PBT_RUNS'] ?? 150),
      }
    );
  });
});

describe('a stop between the two writes of one target', () => {
  const keep = (): void => {};
  afterEach(() => {
    delete interruptWatchTestSeam.commandOwnsInterrupts;
    delete autoScalingRetryDelays.sleep;
    process.off('SIGINT', keep);
    resetInterruptWatchLatch();
  });
  const pairs: [string, string, Rec, Rec, string][] = [
    ['register', 'RegisterScalableTarget', template(scaled(5, 10)), template(fixed(9)), 'PutScalingPolicy'],
    ['policy delete', 'DeleteScalingPolicy', template(fixed(9)), template(scaled(5, 10)), 'DeregisterScalableTarget'],
  ];

  it.each(pairs)('Ctrl-C during the %s ends it', async (_l, first, desired, previous, second) => {
    twoRegions();
    interruptWatchTestSeam.commandOwnsInterrupts = () => true;
    process.on('SIGINT', keep);
    refuse = (call) => {
      if (call === `${first} ${WEST} table Read`) process.emit('SIGINT');
      return undefined;
    };
    const attempted = new Map<string, readonly string[]>();
    await expect(
      update(desired, previous, { markAttempted: (path, items) => attempted.set(path, items) })
    ).rejects.toThrow();
    expect(attempted.get('Replicas.ScalableTargets.us-west-2.Read')).toEqual(['-']);
    expect(sent).toContain(`${first} ${WEST} table Read`);
    expect(sent).not.toContain(`${second} ${WEST} table Read`);
  });

  it('Ctrl-C between the two writes of a removed replica leaves its targets for later', async () => {
    twoRegions();
    aws.targets.set(`${WEST} table Write`, '3-6');
    interruptWatchTestSeam.commandOwnsInterrupts = () => true;
    process.on('SIGINT', keep);
    refuse = (call) => {
      if (call === `DeleteScalingPolicy ${WEST} table Write`) process.emit('SIGINT');
      return undefined;
    };
    const attempted = new Map<string, readonly string[]>();
    await expect(
      update(template(), template(fixed(9)), {
        markAttempted: (path, items) => attempted.set(path, items),
      })
    ).rejects.toThrow();
    expect(attempted.get('Replicas.ScalableTargets.us-west-2.All')).toEqual(['-']);
  });

  it('Ctrl-C during the last page of a listing removes nothing', async () => {
    twoRegions();
    aws.targets.set(`${WEST} table Write`, '3-6');
    interruptWatchTestSeam.commandOwnsInterrupts = () => true;
    process.on('SIGINT', keep);
    refuse = (call) => {
      if (call === `DescribeScalableTargets ${WEST}`) process.emit('SIGINT');
      return undefined;
    };
    await expect(update(template(), template(fixed(9)))).rejects.toThrow();
    expect(sent.filter((call) => /^(Delete|Deregister)Scal/.test(call))).toEqual([]);
    expect(aws.targets.has(`${WEST} table Write`)).toBe(true);
  });

  it('a Ctrl-C from before the target keeps its two writes together', async () => {
    interruptWatchTestSeam.commandOwnsInterrupts = () => true;
    process.on('SIGINT', keep);
    startInterruptWatch('an earlier wait').dispose();
    process.emit('SIGINT');
    await new DynamoDBGlobalTableProvider().applyAutoScalingDiff(
      TABLE,
      'dynamodb:table:WriteCapacityUnits',
      {},
      undefined
    );
    expect(sent.map((call) => call.split(' ')[0])).toEqual([
      'DeleteScalingPolicy',
      'DeregisterScalableTarget',
    ]);
  });

  it('--resource-timeout during the listing of a removed replica is no failed listing', async () => {
    twoRegions();
    const answer = mockAutoScalingSend.getMockImplementation()!;
    mockAutoScalingSend.mockImplementation(async (command: { input: Rec }, region: string) => {
      const result = await answer(command, region);
      if (command.constructor.name !== 'DescribeScalableTargetsCommand') return result;
      await new Promise((resolve) => setTimeout(resolve, 400));
      return { ...result, NextToken: 'more' };
    });
    let work: Promise<unknown> | undefined;
    const named = new Set<string>();
    await expect(
      withResourceDeadline(() => (work = update(template(), template(fixed(9)), { markAttempted: (path) => void named.add(path) })), {
        warnAfterMs: 100,
        timeoutMs: 300,
        onTimeout: () => new Error('timed out'),
      })
    ).rejects.toThrow('timed out');
    expect([...named]).toEqual(['Replicas.ScalableTargets.us-west-2.All']);
    await expect(work).rejects.toThrow();
    expect(warned(/listing them failed/)).toBe(0);
  });

  it.each(['Ctrl-C', '--resource-timeout'])('%s between two listing pages ends the switch', async (stop) => {
    twoRegions();
    interruptWatchTestSeam.commandOwnsInterrupts = () => true;
    process.on('SIGINT', keep);
    const answer = mockAutoScalingSend.getMockImplementation()!;
    let pages = 0;
    mockAutoScalingSend.mockImplementation(async (command: { input: Rec }, region: string) => {
      const result = await answer(command, region);
      if (command.constructor.name !== 'DescribeScalableTargetsCommand') return result;
      pages += 1;
      if (stop === 'Ctrl-C') process.emit('SIGINT');
      else await new Promise((resolve) => setTimeout(resolve, 400));
      return { ...result, NextToken: 'more' };
    });
    const provisioned = template(fixed(9));
    let work: Promise<unknown> | undefined;
    await expect(
      withResourceDeadline(
        () => (work = update({ ...provisioned, BillingMode: 'PAY_PER_REQUEST' }, provisioned)),
        { warnAfterMs: 100, timeoutMs: 300, onTimeout: () => new Error('timed out') }
      )
    ).rejects.toThrow();
    await expect(work).rejects.toThrow();
    expect(pages).toBe(1);
  });

  it.each(pairs)('--resource-timeout during the %s ends it', async (_l, first, desired, previous, second) => {
    twoRegions();
    const answer = mockAutoScalingSend.getMockImplementation()!;
    mockAutoScalingSend.mockImplementation(async (command: { input: Rec }, region: string) => {
      const result = await answer(command, region);
      if (sent.at(-1) === `${first} ${WEST} table Read`) {
        await new Promise((resolve) => setTimeout(resolve, 400));
      }
      return result;
    });
    let work: Promise<unknown> | undefined;
    const attempted = new Map<string, readonly string[]>();
    const context = {
      markAttempted: (path: string, items: readonly string[]) => void attempted.set(path, items),
    };
    await expect(
      withResourceDeadline(() => (work = update(desired, previous, context)), {
        warnAfterMs: 100,
        timeoutMs: 300,
        onTimeout: () => new Error('timed out'),
      })
    ).rejects.toThrow('timed out');
    const path = 'Replicas.ScalableTargets.us-west-2.Read';
    await expect(work).rejects.toThrow();
    expect(attempted.get(path)).toEqual(['-']);
    expect(sent).not.toContain(`${second} ${WEST} table Read`);
  });
});
