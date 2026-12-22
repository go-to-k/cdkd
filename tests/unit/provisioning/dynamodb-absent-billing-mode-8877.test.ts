import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  CreateTableCommand,
  DescribeTableCommand,
  UpdateTableCommand,
} from '@aws-sdk/client-dynamodb';

/**
 * go-to-k/cdkd#8877: a template with no `BillingMode` is PROVISIONED, as
 * CloudFormation makes it (measured in us-east-1 on 2026-12-22, table on the
 * PR). An update where neither template declares a mode keeps the live one, so
 * a table an older cdkd created on demand is never switched silently.
 */

const { mockSend, mockAutoScalingSend, warnSpy } = vi.hoisted(() => ({
  mockSend: vi.fn(),
  mockAutoScalingSend: vi.fn(),
  warnSpy: vi.fn(),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    dynamoDB: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

vi.mock('@aws-sdk/client-dynamodb', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-dynamodb')>();
  return {
    ...actual,
    DynamoDBClient: vi.fn((cfg: { region?: string } | undefined) => ({
      send: mockSend,
      config: { region: () => Promise.resolve(cfg?.region ?? 'us-east-1') },
    })),
  };
});

vi.mock('@aws-sdk/client-application-auto-scaling', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-application-auto-scaling')>();
  return {
    ...actual,
    ApplicationAutoScalingClient: vi.fn(() => ({ send: mockAutoScalingSend })),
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

import { DynamoDBGlobalTableProvider } from '../../../src/provisioning/providers/dynamodb-globaltable-provider.js';
import { DynamoDBTableProvider } from '../../../src/provisioning/providers/dynamodb-table-provider.js';
import { replayingStateCreateContext } from '../../../src/deployment/rollback-executor/messages.js';
import { capacityBeforeSwitch } from '../../../src/provisioning/providers/dynamodb-globaltable/undeclared-billing.js';
import { settleUnsettledPrevious } from '../../../src/deployment/unsettled-convergence.js';
import type { CreateContext, UpdateContext } from '../../../src/types/resource.js';

type Rec = Record<string, unknown>;

const GLOBAL = 'AWS::DynamoDB::GlobalTable';
const TABLE = 'absent-mode-table';
const TABLE_ARN = `arn:aws:dynamodb:us-east-1:0:table/${TABLE}`;
const READ = 'ReadProvisionedThroughputSettings';
const WRITE = 'WriteProvisionedThroughputSettings';
const scaling = (min: number): Rec => ({
  WriteCapacityAutoScalingSettings: {
    MinCapacity: min,
    MaxCapacity: 6,
    TargetTrackingScalingPolicyConfiguration: { TargetValue: 70 },
  },
});
const INDEX = {
  IndexName: 'gsi',
  KeySchema: [{ AttributeName: 'gpk', KeyType: 'HASH' }],
  Projection: { ProjectionType: 'ALL' },
};

const bare = (extra: Rec = {}): Rec => ({
  TableName: TABLE,
  KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
  AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
  Replicas: [{ Region: 'us-east-1' }],
  ...extra,
});
/** The issue's template: write auto-scaling, a replica read capacity and no mode. */
const capacity = (min = 3, extra: Rec = {}): Rec =>
  bare({
    Replicas: [{ Region: 'us-east-1', [READ]: { ReadCapacityUnits: 7 } }],
    [WRITE]: scaling(min),
    ...extra,
  });
const without = (bag: Rec, key: string): Rec => {
  const { [key]: _dropped, ...rest } = bag;
  return rest;
};

/** `summary` undefined is how DynamoDB reports a table created PROVISIONED. */
const liveTable = (summary: string | undefined): Rec => ({
  TableName: TABLE,
  TableStatus: 'ACTIVE',
  TableArn: TABLE_ARN,
  ProvisionedThroughput:
    summary === 'PAY_PER_REQUEST'
      ? { ReadCapacityUnits: 0, WriteCapacityUnits: 0 }
      : { ReadCapacityUnits: 7, WriteCapacityUnits: 3 },
  ...(summary !== undefined && { BillingModeSummary: { BillingMode: summary } }),
});
let live: Rec;

const inputs = (command: typeof CreateTableCommand | typeof UpdateTableCommand): Rec[] =>
  mockSend.mock.calls
    .filter((c) => c[0] instanceof command)
    .map((c) => (c[0] as { input: unknown }).input as Rec);
const billingWrites = (): Rec[] =>
  inputs(UpdateTableCommand).filter((i) => i['BillingMode'] !== undefined);
const warned = (pattern: RegExp): boolean =>
  warnSpy.mock.calls.some((c) => pattern.test(String(c[0])));

beforeEach(() => {
  mockSend.mockReset();
  mockAutoScalingSend.mockReset();
  warnSpy.mockReset();
  live = liveTable(undefined);
  mockSend.mockImplementation(async (command: unknown) => {
    if (command instanceof UpdateTableCommand && command.input.ProvisionedThroughput) {
      live = { ...live, ProvisionedThroughput: command.input.ProvisionedThroughput };
    }
    // The other region's table is the same `live`, so its read follows a replica update.
    const read =
      command instanceof UpdateTableCommand
        ? command.input.ReplicaUpdates?.[0]?.Update?.ProvisionedThroughputOverride
        : undefined;
    if (read !== undefined) {
      live = {
        ...live,
        ProvisionedThroughput: { ...(live['ProvisionedThroughput'] as Rec), ...read },
      };
    }
    if (command instanceof DescribeTableCommand) return { Table: live };
    if (command instanceof CreateTableCommand) return { TableDescription: live };
    return {};
  });
  mockAutoScalingSend.mockImplementation(async (command: { input: Rec }) => {
    // Auto Scaling raises the live capacity to a new minimum.
    if (command.constructor.name === 'RegisterScalableTargetCommand') {
      live = {
        ...live,
        ProvisionedThroughput: {
          ...(live['ProvisionedThroughput'] as Rec),
          WriteCapacityUnits: command.input['MinCapacity'],
        },
      };
    }
    return { ScalableTargets: [], ScalingPolicies: [] };
  });
});

describe('AWS::DynamoDB::GlobalTable with no BillingMode (#8877)', () => {
  let provider: DynamoDBGlobalTableProvider;
  beforeEach(() => {
    provider = new DynamoDBGlobalTableProvider();
  });
  const create = (properties: Rec, context?: CreateContext) =>
    provider.create('T', GLOBAL, properties, context);
  const update = (desired: Rec, previous: Rec, context?: UpdateContext) =>
    provider.update('T', TABLE, GLOBAL, desired, previous, context);

  describe('create', () => {
    it('creates the table PROVISIONED with the declared capacity', async () => {
      await create(capacity());

      expect(inputs(CreateTableCommand)).toHaveLength(1);
      expect(inputs(CreateTableCommand)[0]).toMatchObject({
        BillingMode: 'PROVISIONED',
        ProvisionedThroughput: { ReadCapacityUnits: 7, WriteCapacityUnits: 3 },
      });
      expect(
        mockAutoScalingSend.mock.calls.some(
          (c) => c[0].constructor.name === 'RegisterScalableTargetCommand'
        )
      ).toBe(true);
    });

    it.each<[string, Rec, RegExp]>([
      [
        'no throughput at all',
        bare(),
        /needs WriteProvisionedThroughputSettings\.WriteCapacityAutoScalingSettings, Replicas us-east-1 ReadProvisionedThroughputSettings/,
      ],
      [
        'on-demand ceilings only',
        bare({ WriteOnDemandThroughputSettings: { MaxWriteRequestUnits: 11 } }),
        /needs WriteProvisionedThroughputSettings\./,
      ],
      ['no write capacity', without(capacity(), WRITE), /needs WriteProvisionedThroughputSettings\./],
      [
        'no read capacity',
        capacity(3, { Replicas: [{ Region: 'us-east-1' }] }),
        /needs Replicas us-east-1 ReadProvisionedThroughputSettings,/,
      ],
      [
        'an index without capacity',
        capacity(3, { GlobalSecondaryIndexes: [INDEX] }),
        /needs GlobalSecondaryIndexes gsi WriteProvisionedThroughputSettings\.WriteCapacityAutoScalingSettings, Replicas us-east-1 GlobalSecondaryIndexes gsi ReadProvisionedThroughputSettings/,
      ],
    ])('refuses %s before any call, as CloudFormation does', async (_label, properties, names) => {
      const refused = create(properties);
      await expect(refused).rejects.toThrow(names);
      await expect(refused).rejects.toThrow(/declare BillingMode: PAY_PER_REQUEST for an on-demand/);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it.each<[string, Rec, string]>([
      [
        'a table write ceiling',
        capacity(3, { WriteOnDemandThroughputSettings: { MaxWriteRequestUnits: 11 } }),
        'takes no WriteOnDemandThroughputSettings;',
      ],
      [
        'a replica read ceiling',
        capacity(3, {
          Replicas: [
            {
              Region: 'us-east-1',
              [READ]: { ReadCapacityUnits: 7 },
              ReadOnDemandThroughputSettings: { MaxReadRequestUnits: 11 },
            },
          ],
        }),
        'takes no Replicas us-east-1 ReadOnDemandThroughputSettings;',
      ],
    ])('refuses %s beside a full capacity, which PROVISIONED would drop', async (_l, bag, says) => {
      await expect(create(bag)).rejects.toThrow(says);
      expect(inputs(CreateTableCommand)).toEqual([]);
    });

    const indexed = (index: Rec, replicas: Rec[]): Rec =>
      capacity(3, {
        AttributeDefinitions: [
          { AttributeName: 'pk', AttributeType: 'S' },
          { AttributeName: 'gpk', AttributeType: 'S' },
        ],
        GlobalSecondaryIndexes: [{ ...INDEX, [WRITE]: scaling(3), ...index }],
        Replicas: replicas,
      });
    const local = { Region: 'us-east-1', [READ]: { ReadCapacityUnits: 7 } };
    const remote = { Region: 'us-west-2', [READ]: { ReadCapacityUnits: 7 } };

    it.each<[string, Rec]>([
      ['an index-level read', { [READ]: { ReadCapacityUnits: 4 } }],
      [
        'an SDK-shaped index throughput',
        { ProvisionedThroughput: { ReadCapacityUnits: 4, WriteCapacityUnits: 4 }, [WRITE]: undefined },
      ],
    ])('takes %s for the deploy region, and refuses it for another', async (_l, index) => {
      await create(indexed(index, [local]));
      expect(inputs(CreateTableCommand)).toHaveLength(1);
      mockSend.mockClear();
      await expect(
        provider.refuseCreateAfterReads('T', GLOBAL, indexed(index, [local, remote]), {})
      ).rejects.toThrow(
        'needs Replicas us-west-2 GlobalSecondaryIndexes gsi ReadProvisionedThroughputSettings,'
      );
      expect(inputs(CreateTableCommand)).toEqual([]);
    });

    it.each<[string, Rec]>([
      [
        'GlobalSecondaryIndexes gsi WriteOnDemandThroughputSettings',
        indexed(
          {
            [READ]: { ReadCapacityUnits: 4 },
            WriteOnDemandThroughputSettings: { MaxWriteRequestUnits: 11 },
          },
          [local]
        ),
      ],
      [
        'Replicas us-east-1 GlobalSecondaryIndexes gsi ReadOnDemandThroughputSettings',
        indexed({}, [
          {
            ...local,
            GlobalSecondaryIndexes: [
              {
                IndexName: 'gsi',
                [READ]: { ReadCapacityUnits: 4 },
                ReadOnDemandThroughputSettings: { MaxReadRequestUnits: 11 },
              },
            ],
          },
        ]),
      ],
    ])('refuses the ceiling %s', (path, bag) => {
      expect(() => provider.refuseCreate('T', GLOBAL, bag, {})).toThrow(`takes no ${path};`);
    });

    it('refuses an emptied read block and leaves an unresolved one to its own diagnostic', () => {
      const read = (block: unknown): Rec =>
        capacity(3, { Replicas: [{ Region: 'us-east-1', [READ]: block }] });
      expect(() => provider.refuseCreate('T', GLOBAL, read({}), {})).toThrow(/needs Replicas us-east-1/);
      expect(() => provider.refuseCreate('T', GLOBAL, read('unresolved'), {})).not.toThrow(
        /no BillingMode is declared/
      );
    });

    it('accepts an index whose write and replica read capacity are declared', async () => {
      await create(
        capacity(3, {
          AttributeDefinitions: [
            { AttributeName: 'pk', AttributeType: 'S' },
            { AttributeName: 'gpk', AttributeType: 'S' },
          ],
          GlobalSecondaryIndexes: [{ ...INDEX, [WRITE]: scaling(4) }],
          Replicas: [
            {
              Region: 'us-east-1',
              [READ]: { ReadCapacityUnits: 7 },
              GlobalSecondaryIndexes: [{ IndexName: 'gsi', [READ]: { ReadCapacityUnits: 5 } }],
            },
          ],
        })
      );
      expect(inputs(CreateTableCommand)[0]?.['BillingMode']).toBe('PROVISIONED');
    });

    it('leaves a declared mode alone', async () => {
      await create(bare({ BillingMode: 'PAY_PER_REQUEST' }));
      expect(inputs(CreateTableCommand)[0]?.['BillingMode']).toBe('PAY_PER_REQUEST');
      expect(inputs(CreateTableCommand)[0]?.['ProvisionedThroughput']).toBeUndefined();
    });

    it('refuses in the replacement pre-flight, before the old table is deleted', () => {
      expect(() => provider.refuseCreate('T', GLOBAL, bare(), {})).toThrow(
        /no BillingMode is declared, which means PROVISIONED/
      );
      expect(() => provider.refuseCreate('T', GLOBAL, capacity(), {})).not.toThrow();
    });
  });

  describe('update where neither template declares a mode', () => {
    it('keeps a table an older cdkd created on demand, and says the capacity is not in effect', async () => {
      live = liveTable('PAY_PER_REQUEST');
      await update(capacity(3, { TimeToLiveSpecification: { AttributeName: 'ttl', Enabled: true } }), capacity());

      expect(billingWrites()).toEqual([]);
      expect(warned(/declares provisioned capacity but no BillingMode, and the live table is PAY_PER_REQUEST/)).toBe(true);
    });

    it('refuses a changed capacity there, which would otherwise be dropped', async () => {
      live = liveTable('PAY_PER_REQUEST');
      await expect(update(capacity(4), capacity(3))).rejects.toThrow(
        /Declare BillingMode: PROVISIONED to switch it and apply the capacity/
      );
      expect(inputs(UpdateTableCommand)).toEqual([]);
    });

    it('compares an unsettled capacity with the record, not with the reading of an on-demand table', async () => {
      live = liveTable('PAY_PER_REQUEST');
      const context: UpdateContext = {
        unsettledProperties: new Set(['Replicas']),
        unsettledRecordedValues: { Replicas: capacity()['Replicas'] },
      };
      // What the engine hands over: the live reading in place of the unsettled member.
      const reading = await settleUnsettledPrevious({
        provider,
        physicalId: TABLE,
        logicalId: 'T',
        resourceType: GLOBAL,
        names: new Set(['Replicas']),
        previous: capacity(),
        desired: capacity(),
        recordedProperties: capacity(),
      });
      expect(JSON.stringify(reading['Replicas'])).not.toContain('"ReadCapacityUnits":7');
      await update(capacity(), reading, context);
      expect(billingWrites()).toEqual([]);
      expect(warned(/that capacity is not in effect/)).toBe(true);
    });

    const full = (read: number, indexWrite: number, indexRead: number): Rec =>
      capacity(3, {
        AttributeDefinitions: [
          { AttributeName: 'pk', AttributeType: 'S' },
          { AttributeName: 'gpk', AttributeType: 'S' },
        ],
        GlobalSecondaryIndexes: [{ ...INDEX, [WRITE]: scaling(indexWrite) }],
        Replicas: [
          {
            Region: 'us-east-1',
            [READ]: { ReadCapacityUnits: read },
            GlobalSecondaryIndexes: [{ IndexName: 'gsi', [READ]: { ReadCapacityUnits: indexRead } }],
          },
        ],
      });
    it.each<[string, Rec]>([
      ['a replica read', full(8, 3, 5)],
      ['an index write', full(7, 4, 5)],
      ['a replica index read', full(7, 3, 6)],
    ])('refuses a change of %s there too', async (_label, desired) => {
      live = liveTable('PAY_PER_REQUEST');
      await expect(update(desired, full(7, 3, 5))).rejects.toThrow(/that capacity is not in effect/);
      expect(inputs(UpdateTableCommand)).toEqual([]);
    });

    it('refuses an index added without capacity to a PROVISIONED table, as a create does', async () => {
      await expect(
        update(
          capacity(3, {
            AttributeDefinitions: [
              { AttributeName: 'pk', AttributeType: 'S' },
              { AttributeName: 'gpk', AttributeType: 'S' },
            ],
            GlobalSecondaryIndexes: [INDEX],
          }),
          capacity()
        )
      ).rejects.toThrow(/needs GlobalSecondaryIndexes gsi WriteProvisionedThroughputSettings/);
      expect(inputs(UpdateTableCommand)).toEqual([]);
    });

    it('refuses a changed on-demand ceiling on a PROVISIONED table and passes an unchanged one', async () => {
      const ceiling = (units: number): Rec =>
        capacity(3, { WriteOnDemandThroughputSettings: { MaxWriteRequestUnits: units } });
      await expect(update(ceiling(12), ceiling(11))).rejects.toThrow(
        /takes no WriteOnDemandThroughputSettings/
      );
      expect(inputs(UpdateTableCommand)).toEqual([]);
      await expect(update(ceiling(11), ceiling(11))).resolves.toBeDefined();
    });

    it('refuses a removed PAY_PER_REQUEST with no capacity on a table switched by hand', async () => {
      await expect(update(bare(), bare({ BillingMode: 'PAY_PER_REQUEST' }))).rejects.toThrow(
        /a PROVISIONED table needs/
      );
    });

    it('a drift revert restores a recorded on-demand reading over a PROVISIONED table', async () => {
      await update(bare({ BillingMode: 'PAY_PER_REQUEST' }), bare({ BillingMode: 'PROVISIONED' }), {
        desiredFromAwsReadback: true,
      });
      expect(billingWrites().map((i) => i['BillingMode'])).toEqual(['PAY_PER_REQUEST']);
    });

    it('refuses an index whose only read is index-level beside another region', async () => {
      const replica = (Region: string): Rec => ({ Region, [READ]: { ReadCapacityUnits: 7 } });
      const two = capacity(3, { Replicas: [replica('us-east-1'), replica('us-west-2')] });
      await expect(
        update(
          {
            ...two,
            AttributeDefinitions: [
              { AttributeName: 'pk', AttributeType: 'S' },
              { AttributeName: 'gpk', AttributeType: 'S' },
            ],
            GlobalSecondaryIndexes: [
              { ...INDEX, [WRITE]: scaling(3), [READ]: { ReadCapacityUnits: 4 } },
            ],
          },
          two
        )
      ).rejects.toThrow('needs Replicas us-west-2 GlobalSecondaryIndexes gsi');
    });

    it('takes a gap as known from the record, not from the reading of an unsettled member', async () => {
      const gap = capacity(3, { Replicas: [{ Region: 'us-east-1' }] });
      const context: UpdateContext = {
        unsettledProperties: new Set(['Replicas']),
        unsettledRecordedValues: { Replicas: gap['Replicas'] },
      };
      await expect(update(gap, capacity(), context)).resolves.toBeDefined();
    });

    it('keeps deploying a PROVISIONED table whose record already had the gap', async () => {
      await expect(update(bare(), bare({ BillingMode: 'PROVISIONED' }))).resolves.toBeDefined();
      expect(billingWrites()).toEqual([]);
    });

    it('refuses a capacity added to a table that declared none', async () => {
      live = liveTable('PAY_PER_REQUEST');
      await expect(update(capacity(), bare())).rejects.toThrow(/that capacity is not in effect/);
      expect(inputs(UpdateTableCommand)).toEqual([]);
    });

    it('is silent on an on-demand table that declares no capacity', async () => {
      live = liveTable('PAY_PER_REQUEST');
      await update(bare({ Tags: [] }), bare());
      expect(billingWrites()).toEqual([]);
      expect(warned(/provisioned capacity|PROVISIONED/)).toBe(false);
    });

    it('keeps a PROVISIONED table and applies its changed capacity', async () => {
      await update(capacity(4), capacity(3));
      expect(billingWrites()).toEqual([]);
      expect(
        mockAutoScalingSend.mock.calls.some(
          (c) =>
            c[0].constructor.name === 'RegisterScalableTargetCommand' &&
            c[0].input.MinCapacity === 4
        )
      ).toBe(true);
    });

    it.each<[string, UpdateContext]>([
      ['a rollback replay', { replayingState: true }],
      ['a drift revert', { desiredFromAwsReadback: true }],
    ])('%s warns and does not refuse or switch the mode', async (_label, context) => {
      live = liveTable('PAY_PER_REQUEST');
      await update(capacity(4), capacity(3), context);
      expect(billingWrites()).toEqual([]);
      expect(warned(/that capacity is not in effect/)).toBe(true);
    });
  });

  describe('update that adds or removes a declared mode', () => {
    it('a declared PROVISIONED switches the old on-demand table and applies the capacity', async () => {
      live = liveTable('PAY_PER_REQUEST');
      await update(capacity(3, { BillingMode: 'PROVISIONED' }), capacity());
      expect(billingWrites()).toEqual([
        expect.objectContaining({
          BillingMode: 'PROVISIONED',
          ProvisionedThroughput: { ReadCapacityUnits: 7, WriteCapacityUnits: 3 },
        }),
      ]);
    });

    it("the switch sends another region's declared read capacity, though the record holds it already", async () => {
      live = {
        ...liveTable('PAY_PER_REQUEST'),
        Replicas: [
          {
            RegionName: 'us-west-2',
            ReplicaStatus: 'ACTIVE',
            ProvisionedThroughputOverride: { ReadCapacityUnits: 20 },
          },
        ],
      };
      const replicas = [
        { Region: 'us-east-1', [READ]: { ReadCapacityUnits: 7 } },
        { Region: 'us-west-2', [READ]: { ReadCapacityUnits: 20 } },
      ];
      await update(
        capacity(3, { Replicas: replicas, BillingMode: 'PROVISIONED' }),
        capacity(3, { Replicas: replicas })
      );
      const sent = inputs(UpdateTableCommand).flatMap(
        (i) => (i['ReplicaUpdates'] as Rec[] | undefined) ?? []
      );
      expect(sent).toEqual([
        {
          Update: expect.objectContaining({
            RegionName: 'us-west-2',
            ProvisionedThroughputOverride: { ReadCapacityUnits: 20 },
          }),
        },
      ]);
    });

    it.each<[string, number, string | undefined, number[]]>([
      ['an unchanged update', 6, undefined, []],
      ['a changed bound', 8, undefined, [8, 8]],
      ['the retry of a switch', 6, 'BillingMode', [6]],
      ['the retry of a bounds change', 6, WRITE, [6]],
    ])('write targets registered across two regions by %s', async (_label, max, unsettled, expected) => {
      live = {
        ...liveTable('PROVISIONED'),
        Replicas: [{ RegionName: 'us-west-2', ReplicaStatus: 'ACTIVE' }],
      };
      const scaled = capacity(3, {
        BillingMode: 'PROVISIONED',
        Replicas: ['us-east-1', 'us-west-2'].map((Region) => ({
          Region,
          [READ]: { ReadCapacityUnits: 7 },
        })),
      });
      const aws = [
        {
          ResourceId: `table/${TABLE}`,
          ScalableDimension: 'dynamodb:table:WriteCapacityUnits',
          PolicyName: `DynamoDBWriteCapacityUtilization:table/${TABLE}`,
          PolicyType: 'TargetTrackingScaling',
        },
      ];
      mockAutoScalingSend.mockResolvedValue({ ScalableTargets: aws, ScalingPolicies: aws });
      const desired = {
        ...scaled,
        [WRITE]: {
          WriteCapacityAutoScalingSettings: {
            ...(scaling(3)['WriteCapacityAutoScalingSettings'] as Rec),
            MaxCapacity: max,
          },
        },
      };
      await update(desired, scaled, {
        ...(unsettled !== undefined && { unsettledProperties: new Set([unsettled]) }),
      });
      expect(
        mockAutoScalingSend.mock.calls
          .filter((c) => c[0].constructor.name === 'RegisterScalableTargetCommand')
          .map((c) => c[0].input.MaxCapacity)
      ).toEqual(expected);
    });

    it("a failure right after the switch leaves another region's read to retry", async () => {
      live = {
        ...liveTable('PAY_PER_REQUEST'),
        Replicas: [{ RegionName: 'us-west-2', ReplicaStatus: 'ACTIVE' }],
      };
      const replicas = [
        { Region: 'us-east-1', [READ]: { ReadCapacityUnits: 7 } },
        { Region: 'us-west-2', [READ]: { ReadCapacityUnits: 20 } },
      ];
      vi.spyOn(provider, 'waitForTableActiveAfterUpdate').mockImplementation(async () => {
        if (billingWrites().length > 0) throw new Error('timed out');
      });
      const marked: string[] = [];
      await expect(
        update(
          capacity(3, { Replicas: replicas, BillingMode: 'PROVISIONED' }),
          capacity(3, { Replicas: replicas }),
          { markUnsettled: (key) => void marked.push(key) }
        )
      ).rejects.toThrow(/timed out/);
      expect(billingWrites()).toHaveLength(1);
      expect(marked).toContain('Replicas');
    });

    it('a mode the template declares equal to the live one is not announced', async () => {
      await update(capacity(3, { BillingMode: 'PROVISIONED' }), capacity());
      expect(warned(/declares no BillingMode/)).toBe(false);
    });

    it('a removed PAY_PER_REQUEST with an on-demand ceiling left is refused', async () => {
      live = liveTable('PAY_PER_REQUEST');
      const ceiling = { WriteOnDemandThroughputSettings: { MaxWriteRequestUnits: 11 } };
      await expect(
        update(capacity(3, ceiling), bare({ BillingMode: 'PAY_PER_REQUEST', ...ceiling }))
      ).rejects.toThrow(/takes no WriteOnDemandThroughputSettings/);
      expect(inputs(UpdateTableCommand)).toEqual([]);
    });

    it('a rollback to a recorded PROVISIONED reading never refuses for missing capacity', async () => {
      live = liveTable('PAY_PER_REQUEST');
      await update(bare(), bare({ BillingMode: 'PAY_PER_REQUEST' }), {
        replayingState: true,
        restoredObservedProperties: { BillingMode: 'PROVISIONED' },
      });
      expect(billingWrites().map((i) => i['BillingMode'])).toEqual(['PROVISIONED']);
    });

    it('the switch refuses a literal write capacity with a region added', async () => {
      live = liveTable('PAY_PER_REQUEST');
      const replica = (Region: string): Rec => ({ Region, [READ]: { ReadCapacityUnits: 7 } });
      await expect(
        update(
          bare({
            Replicas: [replica('us-east-1'), replica('us-west-2')],
            [WRITE]: { WriteCapacityUnits: 5 },
          }),
          bare({ BillingMode: 'PAY_PER_REQUEST' })
        )
      ).rejects.toThrow(/an auto-scaled write side/);
      expect(inputs(UpdateTableCommand)).toEqual([]);
    });

    it.each([false, true])('the previous side of a switch holds no capacity (replicated: %s)', (replicated) => {
      const aws = (side: 'Read' | 'Write'): Rec =>
        replicated ? { [`${side}CapacityAutoScalingSettings`]: {} } : {};
      const read = { [READ]: { ReadCapacityUnits: 7 } };
      const heldRead = replicated ? { [READ]: aws('Read') } : {};
      const heldWrite = replicated ? { [WRITE]: aws('Write') } : {};
      const own = { Region: 'us-west-2', Tags: [{ Key: 'k', Value: 'v' }] };
      expect(
        capacityBeforeSwitch(
          capacity(3, {
            ...read,
            GlobalSecondaryIndexes: [{ ...INDEX, [WRITE]: scaling(3), ...read }],
            Replicas: [
              { ...own, ...read, GlobalSecondaryIndexes: [{ IndexName: 'gsi', ...read }] },
            ],
          }),
          replicated
        )
      ).toEqual(
        bare({
          ...heldWrite,
          GlobalSecondaryIndexes: [{ ...INDEX, ...heldWrite }],
          Replicas: [
            { ...own, ...heldRead, GlobalSecondaryIndexes: [{ IndexName: 'gsi', ...heldRead }] },
          ],
        })
      );
    });

    it("a replicated switch removes DynamoDB's own read target in each region with a fixed read", async () => {
      live = {
        ...liveTable('PAY_PER_REQUEST'),
        Replicas: [{ RegionName: 'us-west-2', ReplicaStatus: 'ACTIVE' }],
      };
      const scaled = capacity(3, {
        Replicas: ['us-east-1', 'us-west-2'].map((Region) => ({
          Region,
          [READ]: { ReadCapacityUnits: 7 },
        })),
      });
      await update({ ...scaled, BillingMode: 'PROVISIONED' }, scaled);
      const calls = (name: string): unknown[] =>
        mockAutoScalingSend.mock.calls
          .filter((c) => c[0].constructor.name === name)
          .map((c) => c[0].input.ScalableDimension);
      // The deploy region's and the replica's.
      expect(calls('RegisterScalableTargetCommand')).toEqual([
        'dynamodb:table:WriteCapacityUnits',
        'dynamodb:table:WriteCapacityUnits',
      ]);
      expect(calls('DeregisterScalableTargetCommand')).toEqual([
        'dynamodb:table:ReadCapacityUnits',
        'dynamodb:table:ReadCapacityUnits',
      ]);
    });

    it("the switch registers the declared bounds over DynamoDB's own targets, though the record holds them", async () => {
      live = liveTable('PAY_PER_REQUEST');
      const read = {
        ReadCapacityAutoScalingSettings: {
          MinCapacity: 2,
          MaxCapacity: 9,
          TargetTrackingScalingPolicyConfiguration: { TargetValue: 70 },
        },
      };
      const scaled = capacity(3, { Replicas: [{ Region: 'us-east-1', [READ]: read }] });
      const aws = ['Read', 'Write'].map((side) => ({
        ResourceId: `table/${TABLE}`,
        ScalableDimension: `dynamodb:table:${side}CapacityUnits`,
        PolicyName: `DynamoDB${side}CapacityUtilization:table/${TABLE}`,
        PolicyType: 'TargetTrackingScaling',
        MinCapacity: 3,
        MaxCapacity: 40000,
      }));
      mockAutoScalingSend.mockResolvedValue({ ScalableTargets: aws, ScalingPolicies: aws });
      await update({ ...scaled, BillingMode: 'PROVISIONED' }, scaled);
      const registered = mockAutoScalingSend.mock.calls
        .filter((c) => c[0].constructor.name === 'RegisterScalableTargetCommand')
        .map((c) => [c[0].input.ScalableDimension, c[0].input.MinCapacity, c[0].input.MaxCapacity]);
      expect(registered).toEqual([
        ['dynamodb:table:WriteCapacityUnits', 3, 6],
        ['dynamodb:table:ReadCapacityUnits', 2, 9],
      ]);
    });

    it('the switch refuses a literal write capacity beside a cross-region replica', async () => {
      live = {
        ...liveTable('PAY_PER_REQUEST'),
        Replicas: [{ RegionName: 'us-west-2', ReplicaStatus: 'ACTIVE' }],
      };
      const replicas = ['us-east-1', 'us-west-2'].map((Region) => ({
        Region,
        [READ]: { ReadCapacityUnits: 7 },
      }));
      await expect(
        update(
          bare({ Replicas: replicas, [WRITE]: { WriteCapacityUnits: 5 } }),
          bare({ Replicas: replicas, BillingMode: 'PAY_PER_REQUEST' })
        )
      ).rejects.toThrow(/an auto-scaled write side/);
      expect(inputs(UpdateTableCommand)).toEqual([]);
    });

    it('a declared PAY_PER_REQUEST on the old on-demand table sends no billing write', async () => {
      live = liveTable('PAY_PER_REQUEST');
      await update(bare({ BillingMode: 'PAY_PER_REQUEST' }), bare());
      expect(billingWrites()).toEqual([]);
    });

    it('a removed PAY_PER_REQUEST switches to PROVISIONED at MinCapacity', async () => {
      live = liveTable('PAY_PER_REQUEST');
      await update(capacity(), bare({ BillingMode: 'PAY_PER_REQUEST' }));
      expect(billingWrites()).toEqual([
        expect.objectContaining({
          BillingMode: 'PROVISIONED',
          ProvisionedThroughput: { ReadCapacityUnits: 7, WriteCapacityUnits: 3 },
        }),
      ]);
    });

    it('a removed PAY_PER_REQUEST with no capacity is refused before any write', async () => {
      live = liveTable('PAY_PER_REQUEST');
      await expect(update(bare(), bare({ BillingMode: 'PAY_PER_REQUEST' }))).rejects.toThrow(
        /a PROVISIONED table needs WriteProvisionedThroughputSettings\./
      );
      expect(inputs(UpdateTableCommand)).toEqual([]);
    });

    // The previous side of an unsettled name is a reading of AWS; only the
    // record says whether a template declared it.
    it.each<[string, UpdateContext['unsettledRecordedValues'], string[]]>([
      ['the record declared it: the unfinished switch is retried', { BillingMode: 'PAY_PER_REQUEST' }, ['PROVISIONED']],
      ['the record declared none: the live mode stays', {}, []],
    ])('unsettled mode, %s', async (_label, unsettledRecordedValues, modes) => {
      live = liveTable('PAY_PER_REQUEST');
      await update(capacity(), capacity(3, { BillingMode: 'PAY_PER_REQUEST' }), {
        unsettledProperties: new Set(['BillingMode']),
        unsettledRecordedValues,
      });
      expect(billingWrites().map((i) => i['BillingMode'])).toEqual(modes);
    });
  });

  describe('rollback re-create from a record with no mode', () => {
    it.each(['PAY_PER_REQUEST', 'PROVISIONED'])(
      'restores the recorded reading %s and keeps the record whole',
      async (mode) => {
        const result = await create(
          capacity(),
          replayingStateCreateContext(new Map(), undefined, undefined, { BillingMode: mode })
        );
        expect(inputs(CreateTableCommand)[0]?.['BillingMode']).toBe(mode);
        expect(result.effectiveProperties).toBeUndefined();
        expect(warned(/holds no reading/)).toBe(false);
      }
    );

    // Only an older cdkd can have made a table from a template a create now refuses.
    it.each<[string, Rec, string]>([
      ['a full capacity is PROVISIONED', capacity(), 'PROVISIONED'],
      ['no capacity is PAY_PER_REQUEST', bare(), 'PAY_PER_REQUEST'],
      [
        'a write capacity without a read is PAY_PER_REQUEST',
        capacity(3, { Replicas: [{ Region: 'us-east-1' }] }),
        'PAY_PER_REQUEST',
      ],
      [
        'one table-level read for two regions is PAY_PER_REQUEST',
        capacity(3, {
          [READ]: { ReadCapacityUnits: 7 },
          Replicas: [{ Region: 'us-east-1' }, { Region: 'us-west-2' }],
        }),
        'PAY_PER_REQUEST',
      ],
    ])('with no reading, %s, with a warning and a whole record', async (_label, record, mode) => {
      live = { ...live, Replicas: [{ RegionName: 'us-west-2', ReplicaStatus: 'ACTIVE' }] };
      const result = await create(record, replayingStateCreateContext(new Map()));
      expect(inputs(CreateTableCommand)[0]?.['BillingMode']).toBe(mode);
      expect(result.effectiveProperties ?? record).toMatchObject(record);
      expect(warned(new RegExp(`this replay creates the table ${mode}`))).toBe(true);
    });

    it('a blank recorded mode over a full capacity records PROVISIONED and keeps the capacity', async () => {
      const result = await create(
        capacity(3, { BillingMode: '' }),
        replayingStateCreateContext(new Map())
      );
      expect(result.effectiveProperties).toEqual(capacity(3, { BillingMode: 'PROVISIONED' }));
    });
  });

  it('drift compares a table-level read block the record declares with no mode', () => {
    const unknown = (bag: Rec): boolean => provider.getDriftUnknownPaths(GLOBAL, bag).includes(READ);
    expect(unknown(bare({ [READ]: { ReadCapacityUnits: 7 } }))).toBe(false);
    expect(unknown(bare())).toBe(true);
    expect(
      unknown(bare({ BillingMode: 'PAY_PER_REQUEST', [READ]: { ReadCapacityUnits: 7 } }))
    ).toBe(true);
  });
});

describe('AWS::DynamoDB::Table with no BillingMode', () => {
  const TYPE = 'AWS::DynamoDB::Table';
  const table = (extra: Rec = {}): Rec => ({ ...without(bare(), 'Replicas'), ...extra });
  const throughput = { ReadCapacityUnits: 7, WriteCapacityUnits: 3 };

  it('creates the table PROVISIONED with the declared throughput', async () => {
    await new DynamoDBTableProvider().create('T', TYPE, table({ ProvisionedThroughput: throughput }));
    expect(inputs(CreateTableCommand)[0]).toMatchObject({
      BillingMode: 'PROVISIONED',
      ProvisionedThroughput: throughput,
    });
  });

  it('a removed PAY_PER_REQUEST switches to PROVISIONED', async () => {
    live = liveTable('PAY_PER_REQUEST');
    await new DynamoDBTableProvider().update(
      'T',
      TABLE,
      TYPE,
      table({ ProvisionedThroughput: throughput }),
      table({ BillingMode: 'PAY_PER_REQUEST' })
    );
    expect(billingWrites()).toEqual([
      expect.objectContaining({ BillingMode: 'PROVISIONED', ProvisionedThroughput: throughput }),
    ]);
  });
});
