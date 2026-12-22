import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  CreateTableCommand,
  DescribeTableCommand,
  UpdateTableCommand,
} from '@aws-sdk/client-dynamodb';

/** With no `BillingMode`: PROVISIONED on create, the live mode on an update that declares none. */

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

import { DynamoDBGlobalTableProvider } from '../../../src/provisioning/providers/dynamodb-globaltable-provider.js';
import { DynamoDBTableProvider } from '../../../src/provisioning/providers/dynamodb-table-provider.js';
import { replayingStateCreateContext } from '../../../src/deployment/rollback-executor/messages.js';
import {
  settleRegionalTargets,
  withoutReplicaReads,
} from '../../../src/provisioning/providers/dynamodb-globaltable/scalable-target-regions.js';
import {
  InterruptedWaitError,
  interruptWatchTestSeam,
  resetInterruptWatchLatch,
} from '../../../src/provisioning/interrupt-watch.js';
import {
  isResourceDeadlineStop,
  withResourceDeadline,
} from '../../../src/deployment/resource-deadline.js';
import { autoScalingRetryDelays } from '../../../src/provisioning/providers/dynamodb-globaltable/capacity.js';
import { settleUnsettledPrevious } from '../../../src/deployment/unsettled-convergence.js';
import type { CreateContext, UpdateContext } from '../../../src/types/resource.js';

type Rec = Record<string, unknown>;

const GLOBAL = 'AWS::DynamoDB::GlobalTable';
const TABLE = 'absent-mode-table';
const DYNAMODB_ROLE = 'AWSServiceRoleForApplicationAutoScaling_DynamoDBTable';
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

    it("drops every region's reads from the previous side of a switch, and nothing else", () => {
      const read = { [READ]: { ReadCapacityUnits: 7 } };
      const own = { Region: 'us-west-2', Tags: [{ Key: 'k', Value: 'v' }] };
      expect(
        withoutReplicaReads(
          capacity(3, {
            Replicas: [{ ...own, ...read, GlobalSecondaryIndexes: [{ IndexName: 'gsi', ...read }] }],
          }),
          new Set(['us-west-2'])
        )
      ).toEqual(capacity(3, { Replicas: [{ ...own, GlobalSecondaryIndexes: [{ IndexName: 'gsi' }] }] }));
    });

    /** `<verb> <region> <dimension>[ gsi][ <min>-<max>]`, sorted. */
    const targetCalls = (): string[] =>
      mockAutoScalingSend.mock.calls
        .filter(([c]) => /^(Der|R)egisterScalableTarget/.test(c.constructor.name))
        .map(([c, region]) =>
          [
            c.constructor.name.startsWith('Der') ? 'drop' : 'put',
            region,
            c.input.ScalableDimension.replace('dynamodb:', '').replace('CapacityUnits', ''),
            ...(c.input.ResourceId.includes('/index/') ? ['gsi'] : []),
            ...(c.input.MinCapacity === undefined
              ? []
              : [`${c.input.MinCapacity}-${c.input.MaxCapacity}`]),
          ].join(' ')
        )
        .filter((call, at, all) => all.indexOf(call) === at)
        .sort();
    const REGIONS = ['us-east-1', 'us-west-2'];
    const scalingTo = (max: number): Rec => ({
      WriteCapacityAutoScalingSettings: {
        ...(scaling(3)['WriteCapacityAutoScalingSettings'] as Rec),
        MaxCapacity: max,
      },
    });
    const replicated = (tableMax: number, indexMax: number, extra: Rec = {}): Rec =>
      capacity(3, {
        AttributeDefinitions: [
          { AttributeName: 'pk', AttributeType: 'S' },
          { AttributeName: 'gpk', AttributeType: 'S' },
        ],
        [WRITE]: scalingTo(tableMax),
        GlobalSecondaryIndexes: [{ ...INDEX, [WRITE]: scalingTo(indexMax) }],
        Replicas: REGIONS.map((Region) => ({
          Region,
          [READ]: { ReadCapacityUnits: 7 },
          GlobalSecondaryIndexes: [{ IndexName: 'gsi', [READ]: { ReadCapacityUnits: 7 } }],
        })),
        ...extra,
      });
    /** Both regions, each index at the capacity the template wants, and DynamoDB's own targets. */
    const liveReplicated = (mode: string): void => {
      live = {
        ...liveTable(mode),
        Replicas: [{ RegionName: 'us-west-2', ReplicaStatus: 'ACTIVE' }],
        GlobalSecondaryIndexes: [
          {
            IndexName: 'gsi',
            IndexStatus: 'ACTIVE',
            KeySchema: INDEX.KeySchema,
            Projection: INDEX.Projection,
            ProvisionedThroughput: { ReadCapacityUnits: 7, WriteCapacityUnits: 3 },
          },
        ],
      };
      const own = ['table', 'index'].flatMap((scope) =>
        ['Read', 'Write'].map((side) => {
          const id = `table/${TABLE}${scope === 'index' ? '/index/gsi' : ''}`;
          return {
            ResourceId: id,
            ScalableDimension: `dynamodb:${scope}:${side}CapacityUnits`,
            PolicyName: `DynamoDB${side}CapacityUtilization:${id}`,
            PolicyType: 'TargetTrackingScaling',
            MinCapacity: side === 'Read' ? 7 : 3,
            MaxCapacity: 40000,
            RoleARN: `arn:aws:iam::0:role/aws-service-role/dynamodb/${DYNAMODB_ROLE}`,
          };
        })
      );
      mockAutoScalingSend.mockResolvedValue({ ScalableTargets: own, ScalingPolicies: own });
    };
    const SETTLED = REGIONS.flatMap((region) => [
      `drop ${region} index:Read gsi`,
      `drop ${region} table:Read`,
      `put ${region} index:Write gsi 3-6`,
      `put ${region} table:Write 3-6`,
    ]).sort();

    it.each<[string, Rec]>([
      ['holds the same capacity', replicated(6, 6)],
      [
        'lists no index entry for its replicas',
        replicated(6, 6, { Replicas: REGIONS.map((Region) => ({ Region })) }),
      ],
    ])("a switch replaces DynamoDB's own targets in both regions when the record %s", async (_l, record) => {
      liveReplicated('PAY_PER_REQUEST');
      await update(replicated(6, 6, { BillingMode: 'PROVISIONED' }), record);
      expect(targetCalls()).toEqual(SETTLED);
    });

    it('so does the retry of a switch that failed right after it', async () => {
      liveReplicated('PROVISIONED');
      const desired = replicated(6, 6, { BillingMode: 'PROVISIONED' });
      await update(desired, desired, { unsettledProperties: new Set(['BillingMode']) });
      expect(targetCalls()).toEqual(SETTLED);
    });

    it('a switch keeps a declared read scaling in each region', async () => {
      liveReplicated('PAY_PER_REQUEST');
      const read = (max: number): Rec => ({
        ReadCapacityAutoScalingSettings: {
          MinCapacity: 2,
          MaxCapacity: max,
          TargetTrackingScalingPolicyConfiguration: { TargetValue: 70 },
        },
      });
      const desired = replicated(6, 6, {
        Replicas: REGIONS.map((Region, at) => ({
          Region,
          [READ]: read(8 + at),
          GlobalSecondaryIndexes: [{ IndexName: 'gsi', [READ]: { ReadCapacityUnits: 7 } }],
        })),
      });
      await update({ ...desired, BillingMode: 'PROVISIONED' }, desired);
      expect(targetCalls().filter((call) => call.includes('table:Read'))).toEqual([
        'put us-east-1 table:Read 2-8',
        'put us-west-2 table:Read 2-9',
      ]);
    });

    it.each<[string, Rec, string[], string[]]>([
      ['an unchanged update', replicated(6, 6), [], []],
      [
        'a changed table bound',
        replicated(8, 6),
        [],
        ['put us-east-1 table:Write 3-8', 'put us-west-2 table:Write 3-8'],
      ],
      [
        'a changed index bound',
        replicated(6, 8),
        [],
        ['put us-east-1 index:Write gsi 3-8', 'put us-west-2 index:Write gsi 3-8'],
      ],
      [
        "the retry of a table bound the deploy region took",
        replicated(6, 6),
        [WRITE],
        ['put us-west-2 index:Write gsi 3-6', 'put us-west-2 table:Write 3-6'],
      ],
      [
        'the retry of an index bound the deploy region took',
        replicated(6, 6),
        ['GlobalSecondaryIndexes'],
        ['put us-west-2 index:Write gsi 3-6', 'put us-west-2 table:Write 3-6'],
      ],
    ])('targets on a PROVISIONED table after %s', async (_l, desired, unsettled, expected) => {
      liveReplicated('PROVISIONED');
      const mode = { BillingMode: 'PROVISIONED' };
      const result = await update({ ...desired, ...mode }, { ...replicated(6, 6), ...mode }, {
        ...(unsettled.length > 0 && { unsettledProperties: new Set(unsettled) }),
      });
      expect(targetCalls()).toEqual(expected);
      expect(result.leftUnsettled).toBeUndefined();
    });

    it.each<[string, string, UpdateContext]>([
      ['a switch to on demand', 'PROVISIONED', {}],
      [
        'the retry of one that failed right after it',
        'PAY_PER_REQUEST',
        { unsettledProperties: new Set(['BillingMode']) },
      ],
    ])('%s leaves no write target, and none at all in another region', async (_l, liveMode, context) => {
      liveReplicated(liveMode);
      await update(
        replicated(6, 6, { BillingMode: 'PAY_PER_REQUEST' }),
        // The engine reads a retry's previous side from AWS.
        replicated(6, 6, { BillingMode: liveMode }),
        context
      );
      expect(targetCalls().filter((call) => call.includes('us-west-2'))).toEqual([
        'drop us-west-2 index:Read gsi',
        'drop us-west-2 index:Write gsi',
        'drop us-west-2 table:Read',
        'drop us-west-2 table:Write',
      ]);
      expect(targetCalls().filter((call) => call.startsWith('put'))).toEqual([]);
      expect(targetCalls()).toEqual(
        expect.arrayContaining(['drop us-east-1 index:Write gsi', 'drop us-east-1 table:Write'])
      );
    });

    it('a single-region switch to on demand leaves no replica read to retry', async () => {
      live = liveTable('PROVISIONED');
      mockAutoScalingSend.mockResolvedValue({ ScalableTargets: [], ScalingPolicies: [] });
      const marked: string[] = [];
      await update(
        capacity(3, { BillingMode: 'PAY_PER_REQUEST' }),
        capacity(3, { BillingMode: 'PROVISIONED' }),
        { markUnsettled: (key) => void marked.push(key) }
      );
      expect(marked).toContain('BillingMode');
      expect(marked).not.toContain('Replicas');
    });

    it('a single-region switch registers the index target the record already declares', async () => {
      liveReplicated('PAY_PER_REQUEST');
      delete live['Replicas'];
      mockAutoScalingSend.mockResolvedValue({ ScalableTargets: [], ScalingPolicies: [] });
      const own = replicated(6, 6);
      const desired = { ...own, Replicas: (own['Replicas'] as Rec[]).slice(0, 1) };
      await update({ ...desired, BillingMode: 'PROVISIONED' }, desired);
      expect(targetCalls()).toEqual([
        'put us-east-1 index:Write gsi 3-6',
        'put us-east-1 table:Write 3-6',
      ]);
    });

    it('an on-demand update and a single-region switch touch no other region', async () => {
      liveReplicated('PAY_PER_REQUEST');
      const onDemand = replicated(6, 6, { BillingMode: 'PAY_PER_REQUEST' });
      await update({ ...onDemand, TableClass: 'STANDARD_INFREQUENT_ACCESS' }, onDemand);
      expect(targetCalls()).toEqual([]);
      live = liveTable('PAY_PER_REQUEST');
      mockAutoScalingSend.mockResolvedValue({ ScalableTargets: [], ScalingPolicies: [] });
      await update(capacity(3, { BillingMode: 'PROVISIONED' }), capacity());
      expect(targetCalls()).toEqual(['put us-east-1 table:Write 3-6']);
    });

    it('a bound another region did not take is left to the next deploy, with the name masked', async () => {
      liveReplicated('PROVISIONED');
      const taken = mockAutoScalingSend.getMockImplementation()!;
      mockAutoScalingSend.mockImplementation(async (command: unknown, region: string) => {
        if (
          region === 'us-west-2' &&
          (command as object).constructor.name === 'RegisterScalableTargetCommand'
        ) {
          throw new Error(`refused for ${TABLE}`);
        }
        return taken(command, region);
      });
      const mode = { BillingMode: 'PROVISIONED' };
      const result = await update({ ...replicated(8, 8), ...mode }, { ...replicated(6, 6), ...mode }, {
        maskSecrets: (text) => text.replaceAll(TABLE, '***'),
      });
      expect([...(result.leftUnsettled ?? [])].sort()).toEqual(['GlobalSecondaryIndexes', WRITE]);
      expect(warned(/Could not register auto-scaling target/)).toBe(true);
      expect(warned(new RegExp(TABLE))).toBe(false);
    });

    it('a removed index leaves no target in another region', async () => {
      liveReplicated('PROVISIONED');
      const mode = { BillingMode: 'PROVISIONED' };
      const had: Rec = { ...replicated(6, 6), ...mode };
      const desired: Rec = {
        ...without(had, 'GlobalSecondaryIndexes'),
        Replicas: (had['Replicas'] as Rec[]).map((entry) => without(entry, 'GlobalSecondaryIndexes')),
      };
      await update(desired, had);
      expect(targetCalls().filter((call) => call.includes('us-west-2'))).toEqual([
        'drop us-west-2 index:Read gsi',
        'drop us-west-2 index:Write gsi',
      ]);
    });

    it.each(['PAY_PER_REQUEST', 'PROVISIONED'])(
      'a switch to %s touches no region where the table has no replica now',
      async (to) => {
        const from = to === 'PROVISIONED' ? 'PAY_PER_REQUEST' : 'PROVISIONED';
        liveReplicated(from);
        live['Replicas'] = [{ RegionName: 'eu-west-1', ReplicaStatus: 'ACTIVE' }];
        await update(replicated(6, 6, { BillingMode: to }), replicated(6, 6, { BillingMode: from }));
        expect(targetCalls().filter((call) => call.includes('us-west-2'))).toEqual([]);
      }
    );

    it('a switch settles a region the same deploy adds', async () => {
      liveReplicated('PAY_PER_REQUEST');
      const send = mockSend.getMockImplementation()!;
      mockSend.mockImplementation(async (command: unknown) => {
        const region =
          command instanceof UpdateTableCommand
            ? command.input.ReplicaUpdates?.[0]?.Create?.RegionName
            : undefined;
        if (region !== undefined) {
          live = {
            ...live,
            Replicas: [
              ...(live['Replicas'] as Rec[]),
              { RegionName: region, ReplicaStatus: 'ACTIVE' },
            ],
          };
        }
        return send(command);
      });
      const had = replicated(6, 6);
      const added = { ...(had['Replicas'] as Rec[])[1], Region: 'eu-west-1' };
      await update(
        { ...had, BillingMode: 'PROVISIONED', Replicas: [...(had['Replicas'] as Rec[]), added] },
        had
      );
      expect(targetCalls().filter((call) => call.includes('eu-west-1'))).toEqual([
        'drop eu-west-1 index:Read gsi',
        'drop eu-west-1 table:Read',
        'put eu-west-1 index:Write gsi 3-6',
        'put eu-west-1 table:Write 3-6',
      ]);
    });

    it('a switch that removes an index clears its target in both regions', async () => {
      liveReplicated('PAY_PER_REQUEST');
      const had = replicated(6, 6);
      const desired: Rec = {
        ...without(had, 'GlobalSecondaryIndexes'),
        BillingMode: 'PROVISIONED',
        Replicas: REGIONS.map((Region) => ({ Region, [READ]: { ReadCapacityUnits: 7 } })),
      };
      await update(desired, had);
      expect(targetCalls().filter((call) => call.includes('index:Write'))).toEqual([
        'drop us-east-1 index:Write gsi',
        'drop us-west-2 index:Write gsi',
      ]);
    });

    it('the retry after an index was deleted clears its target in both regions', async () => {
      liveReplicated('PROVISIONED');
      delete live['GlobalSecondaryIndexes'];
      const had = { ...replicated(6, 6), BillingMode: 'PROVISIONED' };
      const desired: Rec = {
        ...without(had, 'GlobalSecondaryIndexes'),
        Replicas: REGIONS.map((Region) => ({ Region, [READ]: { ReadCapacityUnits: 7 } })),
      };
      await update(desired, desired, {
        unsettledProperties: new Set(['GlobalSecondaryIndexes']),
        unsettledRecordedValues: { GlobalSecondaryIndexes: had['GlobalSecondaryIndexes' as never] },
      });
      expect(targetCalls().filter((call) => call.startsWith('drop'))).toEqual([
        'drop us-east-1 index:Read gsi',
        'drop us-east-1 index:Write gsi',
        'drop us-west-2 index:Read gsi',
        'drop us-west-2 index:Write gsi',
      ]);
    });

    it('an unusable index list in a restored record removes no target', async () => {
      liveReplicated('PROVISIONED');
      const had: Rec = { ...replicated(6, 6), BillingMode: 'PROVISIONED' };
      await update({ ...had, GlobalSecondaryIndexes: 'junk' }, had, { replayingState: true });
      expect(targetCalls().filter((call) => call.startsWith('drop'))).toEqual([]);
    });

    it('the retry of a single-region switch to on demand clears its targets', async () => {
      live = liveTable('PAY_PER_REQUEST');
      const desired = capacity(3, { BillingMode: 'PAY_PER_REQUEST' });
      await update(desired, desired, { unsettledProperties: new Set(['BillingMode']) });
      // A read target no template declares is the user's own.
      expect(targetCalls()).toEqual(['drop us-east-1 table:Write']);
    });

    it.each(['PAY_PER_REQUEST', 'PROVISIONED'])(
      'a single-region retry on a %s table leaves an undeclared read target alone',
      async (mode) => {
        liveReplicated(mode);
        delete live['Replicas'];
        const all = replicated(6, 6, { BillingMode: mode });
        const own = { ...all, Replicas: (all['Replicas'] as Rec[]).slice(0, 1) };
        await update(own, own, { unsettledProperties: new Set(['BillingMode']) });
        expect(targetCalls().filter((call) => call.includes(':Read'))).toEqual([]);
        expect(targetCalls()).toHaveLength(2);
      }
    );

    it('a switch over an unusable index list leaves the live index targets alone', async () => {
      liveReplicated('PROVISIONED');
      const had: Rec = { ...replicated(6, 6), BillingMode: 'PROVISIONED' };
      const junk: Rec = {
        ...had,
        GlobalSecondaryIndexes: 'junk',
        Replicas: REGIONS.map((Region) => ({ Region, [READ]: { ReadCapacityUnits: 7 } })),
      };
      await update(junk, had, {
        replayingState: true,
        unsettledProperties: new Set(['BillingMode']),
      });
      expect(targetCalls().filter((call) => call.includes('index:'))).toEqual([]);
    });

    it('a retry clears the write target only the record still names', async () => {
      live = liveTable('PAY_PER_REQUEST');
      const onDemand = bare({ BillingMode: 'PAY_PER_REQUEST' });
      await update(onDemand, onDemand, {
        unsettledProperties: new Set(['BillingMode']),
        unsettledRecordedValues: { [WRITE]: scaling(3) },
      });
      expect(targetCalls()).toEqual(['drop us-east-1 table:Write']);
    });

    it('a first region added to a settled PROVISIONED table sends no unchanged bound', async () => {
      liveReplicated('PROVISIONED');
      delete live['Replicas'];
      const send = mockSend.getMockImplementation()!;
      mockSend.mockImplementation(async (command: unknown) => {
        if (
          command instanceof UpdateTableCommand &&
          command.input.ReplicaUpdates?.[0]?.Create !== undefined
        ) {
          live = { ...live, Replicas: [{ RegionName: 'us-west-2', ReplicaStatus: 'ACTIVE' }] };
        }
        return send(command);
      });
      const desired = replicated(6, 6, { BillingMode: 'PROVISIONED' });
      const had = { ...desired, Replicas: (desired['Replicas'] as Rec[]).slice(0, 1) };
      await update(desired, had);
      expect(targetCalls()).toEqual([]);
    });

    it('a switch that only first declares its own region leaves an undeclared read target alone', async () => {
      live = liveTable('PAY_PER_REQUEST');
      await update(capacity(3, { BillingMode: 'PROVISIONED' }), without(capacity(), 'Replicas'));
      expect(targetCalls()).toEqual(['put us-east-1 table:Write 3-6']);
    });

    it('a first region added over an unusable index list registers nothing for the live index', async () => {
      liveReplicated('PROVISIONED');
      delete live['Replicas'];
      const send = mockSend.getMockImplementation()!;
      mockSend.mockImplementation(async (command: unknown) => {
        if (
          command instanceof UpdateTableCommand &&
          command.input.ReplicaUpdates?.[0]?.Create !== undefined
        ) {
          live = { ...live, Replicas: [{ RegionName: 'us-west-2', ReplicaStatus: 'ACTIVE' }] };
        }
        return send(command);
      });
      const had = replicated(6, 6, { BillingMode: 'PROVISIONED' });
      await update(
        {
          ...had,
          GlobalSecondaryIndexes: 'junk',
          Replicas: REGIONS.map((Region) => ({ Region, [READ]: { ReadCapacityUnits: 7 } })),
        },
        { ...had, Replicas: (had['Replicas'] as Rec[]).slice(0, 1) },
        { replayingState: true, unsettledProperties: new Set(['BillingMode']) }
      );
      expect(targetCalls().filter((call) => call.includes('index:'))).toEqual([]);
    });

    it('a single-region switch registers its write bounds once', async () => {
      live = liveTable('PAY_PER_REQUEST');
      await update(capacity(3, { BillingMode: 'PROVISIONED' }), capacity());
      const registered = mockAutoScalingSend.mock.calls.filter(
        ([c]) => c.constructor.name === 'RegisterScalableTargetCommand'
      );
      expect(registered).toHaveLength(1);
    });

    const BOTH = ['put us-east-1 index:Write gsi 3-6', 'put us-east-1 table:Write 3-6'];
    it.each<[string, string, string[]]>([
      ['with its index', 'kept', BOTH],
      ['on the retry after the switch landed', 'retry', BOTH],
      ['with an index the update removes', 'removed', BOTH],
      ['with a removed index the record gives no bounds', 'removed-bare', BOTH],
    ])('a switch registers the write bounds before the first replica, %s', async (_l, index, expected) => {
      liveReplicated(index === 'retry' ? 'PROVISIONED' : 'PAY_PER_REQUEST');
      delete live['Replicas'];
      const own = mockAutoScalingSend.getMockImplementation()!;
      mockAutoScalingSend.mockResolvedValue({ ScalableTargets: [], ScalingPolicies: [] });
      const send = mockSend.getMockImplementation()!;
      let beforeReplica: string[] | undefined;
      mockSend.mockImplementation(async (command: unknown) => {
        if (
          command instanceof UpdateTableCommand &&
          command.input.ReplicaUpdates?.[0]?.Create !== undefined
        ) {
          beforeReplica = targetCalls();
          mockAutoScalingSend.mockImplementation(own);
          live = {
            ...live,
            Replicas: [{ RegionName: 'us-west-2', ReplicaStatus: 'ACTIVE' }],
          };
        }
        return send(command);
      });
      const full = replicated(6, 6, { BillingMode: 'PROVISIONED' });
      const desired: Rec =
        index.startsWith('removed')
          ? {
              ...without(full, 'GlobalSecondaryIndexes'),
              Replicas: REGIONS.map((Region) => ({ Region, [READ]: { ReadCapacityUnits: 7 } })),
            }
          : full;
      const had: Rec = {
        ...without(full, index === 'retry' ? '' : 'BillingMode'),
        Replicas: (full['Replicas'] as Rec[]).slice(0, 1),
      };
      if (index === 'removed-bare') had['GlobalSecondaryIndexes'] = [INDEX];
      await update(
        desired,
        had,
        index === 'retry' ? { unsettledProperties: new Set(['BillingMode']) } : {}
      );
      expect(beforeReplica).toEqual(expected);
      expect(targetCalls().filter((call) => call.includes('us-west-2'))).toEqual(
        index.startsWith('removed')
          ? [
              'drop us-west-2 index:Read gsi',
              'drop us-west-2 index:Write gsi',
              'drop us-west-2 table:Read',
              'put us-west-2 table:Write 3-6',
            ]
          : SETTLED.filter((call) => call.includes('us-west-2'))
      );
    });

    /** The target calls made before the update asks for its first replica, where it stops. */
    const callsBeforeReplica = async (
      desired: Rec,
      previous: Rec,
      context: UpdateContext = {}
    ): Promise<string[]> => {
      const send = mockSend.getMockImplementation()!;
      mockSend.mockImplementation(async (command: unknown) => {
        if (
          command instanceof UpdateTableCommand &&
          command.input.ReplicaUpdates?.[0]?.Create !== undefined
        ) {
          throw new Error('stopped at the replica');
        }
        return send(command);
      });
      await expect(update(desired, previous, context)).rejects.toThrow(/stopped at the replica/);
      return targetCalls();
    };

    // The rest of this deploy fails: the replica's index read is sent before the index exists.
    it('a switch registers nothing before the first replica for an index still to be created', async () => {
      liveReplicated('PAY_PER_REQUEST');
      delete live['Replicas'];
      delete live['GlobalSecondaryIndexes'];
      mockAutoScalingSend.mockResolvedValue({ ScalableTargets: [], ScalingPolicies: [] });
      const desired = replicated(6, 6, { BillingMode: 'PROVISIONED' });
      const had = {
        ...without(replicated(6, 6), 'GlobalSecondaryIndexes'),
        Replicas: [{ Region: 'us-east-1', [READ]: { ReadCapacityUnits: 7 } }],
      };
      expect(await callsBeforeReplica(desired, had)).toEqual(['put us-east-1 table:Write 3-6']);
    });

    // AWS refuses the switch itself while an index it holds gets no capacity, so only a retry gets here.
    it('a retry that adds the first region leaves a hand-made index its own bounds', async () => {
      liveReplicated('PROVISIONED');
      delete live['Replicas'];
      mockAutoScalingSend.mockResolvedValue({ ScalableTargets: [], ScalingPolicies: [] });
      const reads = REGIONS.map((Region) => ({ Region, [READ]: { ReadCapacityUnits: 7 } }));
      const desired: Rec = {
        ...without(replicated(6, 6), 'GlobalSecondaryIndexes'),
        BillingMode: 'PROVISIONED',
        Replicas: reads,
      };
      const calls = await callsBeforeReplica(
        desired,
        { ...desired, Replicas: reads.slice(0, 1) },
        {
          unsettledProperties: new Set(['BillingMode']),
          unsettledRecordedValues: { BillingMode: 'PAY_PER_REQUEST' },
        }
      );
      expect(calls.filter((call) => call.includes('index:'))).toEqual([]);
    });

    const scaledRead = (max: number): Rec => ({
      [READ]: {
        ReadCapacityAutoScalingSettings: {
          MinCapacity: 2,
          MaxCapacity: max,
          TargetTrackingScalingPolicyConfiguration: { TargetValue: 70 },
        },
      },
    });
    /** us-east-1 reads fixed, us-west-2 scales its table read to `max` and its index read. */
    const westScaled = (mode: string, max = 9, extra: Rec = {}): Rec => {
      const bag = replicated(6, 6, { BillingMode: mode });
      const [east, west] = bag['Replicas'] as Rec[];
      return {
        ...bag,
        Replicas: [
          east,
          {
            ...west,
            ...scaledRead(max),
            GlobalSecondaryIndexes: [{ IndexName: 'gsi', ...scaledRead(9) }],
          },
        ],
        ...extra,
      };
    };

    it.each<[string, string, Rec, Rec]>([
      [
        'a switch with the replica unchanged',
        'PAY_PER_REQUEST',
        westScaled('PROVISIONED'),
        westScaled('PAY_PER_REQUEST'),
      ],
      ['an unrelated change', 'PROVISIONED', westScaled('PROVISIONED', 9, { TableClass: 'STANDARD_INFREQUENT_ACCESS' }), westScaled('PROVISIONED')],
      [
        'a switch to on demand',
        'PROVISIONED',
        replicated(6, 6, { BillingMode: 'PAY_PER_REQUEST' }),
        westScaled('PROVISIONED'),
      ],
    ])('%s makes no scaling call where AWS lists no replica, and says so once', async (_l, mode, desired, had) => {
      liveReplicated(mode);
      delete live['Replicas'];
      mockAutoScalingSend.mockResolvedValue({ ScalableTargets: [], ScalingPolicies: [] });
      await update(desired, had);
      expect(mockAutoScalingSend.mock.calls.filter(([, region]) => region === 'us-west-2')).toEqual([]);
      const said = warnSpy.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('no replica'));
      expect(said).toEqual([expect.stringMatching(/us-west-2.*update-table.*Create=.RegionName=us-west-2/)]);
      expect(inputs(UpdateTableCommand).filter((i) => i['ReplicaUpdates'] !== undefined)).toEqual([]);
    });

    it.each<[string, Rec, string]>([
      ['a changed read bound', westScaled('PROVISIONED', 12), 'Update'],
      ['a read made fixed', replicated(6, 6, { BillingMode: 'PROVISIONED' }), 'Update'],
      [
        'a removed region',
        {
          ...westScaled('PROVISIONED'),
          Replicas: (westScaled('PROVISIONED')['Replicas'] as Rec[]).slice(0, 1),
        },
        'Delete',
      ],
    ])('%s of a replica AWS does not list fails before any scaling call there', async (_l, desired, action) => {
      liveReplicated('PROVISIONED');
      delete live['Replicas'];
      const send = mockSend.getMockImplementation()!;
      mockSend.mockImplementation(async (command: unknown) => {
        if (command instanceof UpdateTableCommand && command.input.ReplicaUpdates !== undefined) {
          expect(Object.keys(command.input.ReplicaUpdates[0]!)).toEqual([action]);
          throw new Error('no such replica');
        }
        return send(command);
      });
      await expect(update(desired, westScaled('PROVISIONED'))).rejects.toThrow(/no such replica/);
      expect(mockAutoScalingSend.mock.calls.filter(([, region]) => region === 'us-west-2')).toEqual([]);
    });

    it('an on-demand retry removes a read target only in the region that declared it', async () => {
      liveReplicated('PAY_PER_REQUEST');
      delete live['Replicas'];
      const own = await mockAutoScalingSend();
      // The user's own target on the fixed read of us-east-1.
      const user = { ...own.ScalableTargets[0], MaxCapacity: 50 };
      mockAutoScalingSend.mockReset().mockResolvedValue({ ScalableTargets: [user, own.ScalableTargets[2]], ScalingPolicies: [] });
      const desired = {
        ...replicated(6, 6, { BillingMode: 'PAY_PER_REQUEST' }),
        Replicas: [{ Region: 'us-east-1' }],
      };
      await update(desired, desired, {
        unsettledProperties: new Set(['BillingMode', 'Replicas']),
        unsettledRecordedValues: {
          BillingMode: 'PROVISIONED',
          Replicas: westScaled('PROVISIONED')['Replicas'],
        },
      });
      expect(targetCalls()).toEqual([
        'drop us-east-1 index:Read gsi',
        'drop us-east-1 index:Write gsi',
        'drop us-east-1 table:Write',
      ]);
    });

    it('an on-demand update says nothing of a replica AWS does not list', async () => {
      liveReplicated('PAY_PER_REQUEST');
      delete live['Replicas'];
      const onDemand = replicated(6, 6, { BillingMode: 'PAY_PER_REQUEST' });
      await update({ ...onDemand, TableClass: 'STANDARD_INFREQUENT_ACCESS' }, onDemand);
      expect(warned(/lists no replica/)).toBe(false);
    });

    it('a switch reads every page of a region\'s targets', async () => {
      liveReplicated('PAY_PER_REQUEST');
      const own = await mockAutoScalingSend();
      mockAutoScalingSend.mockReset().mockImplementation(async (command: { input: Rec }) =>
        command.constructor.name !== 'DescribeScalableTargetsCommand'
          ? { ScalingPolicies: [] }
          : command.input['NextToken'] === undefined
            ? { ScalableTargets: [], NextToken: 'next' }
            : own
      );
      await update(replicated(6, 6, { BillingMode: 'PROVISIONED' }), replicated(6, 6));
      expect(targetCalls()).toEqual(SETTLED);
    });

    it.each<[string, Rec, boolean]>([
      ["DynamoDB's own shape", {}, true],
      ['another maximum', { MaxCapacity: 50 }, false],
      ['another minimum', { MinCapacity: 6 }, false],
      ['another role', { RoleARN: 'arn:aws:iam::0:role/mine' }, false],
      ['scaling suspended', { SuspendedState: { DynamicScalingInSuspended: true } }, false],
    ])('a switch clears a target on a fixed read only when it has %s', async (_l, change, cleared) => {
      liveReplicated('PAY_PER_REQUEST');
      const own = await mockAutoScalingSend();
      mockAutoScalingSend.mockReset().mockResolvedValue({
        ...own,
        ScalableTargets: own.ScalableTargets.map((target: Rec) => ({ ...target, ...change })),
      });
      await update(replicated(6, 6, { BillingMode: 'PROVISIONED' }), replicated(6, 6));
      expect(targetCalls().filter((call) => call.includes(':Read'))).toEqual(
        cleared ? SETTLED.filter((call) => call.includes(':Read')) : []
      );
    });

    it("a switch to on demand clears DynamoDB's own read targets in every region, not the user's", async () => {
      liveReplicated('PROVISIONED');
      const own = await mockAutoScalingSend();
      const targets = own.ScalableTargets.map((target: Rec) =>
        target['ScalableDimension'] === 'dynamodb:table:ReadCapacityUnits'
          ? { ...target, MaxCapacity: 50 }
          : target
      );
      mockAutoScalingSend.mockReset().mockResolvedValue({ ...own, ScalableTargets: targets });
      await update(
        replicated(6, 6, { BillingMode: 'PAY_PER_REQUEST' }),
        replicated(6, 6, { BillingMode: 'PROVISIONED' })
      );
      expect(targetCalls().filter((call) => call.includes(':Read'))).toEqual([
        'drop us-east-1 index:Read gsi',
        'drop us-west-2 index:Read gsi',
      ]);
    });

    it('a switch takes a read declared on the table or the index itself as where its target starts', async () => {
      liveReplicated('PAY_PER_REQUEST');
      const bag = replicated(6, 6);
      const [index] = bag['GlobalSecondaryIndexes'] as Rec[];
      const [east, west] = bag['Replicas'] as Rec[];
      const record = {
        ...bag,
        GlobalSecondaryIndexes: [{ ...index, [READ]: { ReadCapacityUnits: 7 } }],
        [READ]: { ReadCapacityUnits: 7 },
        Replicas: [{ Region: east!['Region'] }, west],
      };
      await update({ ...record, BillingMode: 'PROVISIONED' }, record, { replayingState: true });
      expect(targetCalls()).toEqual(SETTLED);
    });

    it.each<[string, UpdateContext, Rec, string[]]>([
      ['a switch', {}, {}, []],
      [
        'its retry',
        { unsettledProperties: new Set(['BillingMode']) },
        { BillingMode: 'PROVISIONED' },
        ['drop us-east-1 table:Read', 'drop us-west-2 table:Read'],
      ],
    ])('%s takes the previous read as a start only when a failed switch may have sent it', async (_l, context, mode, expected) => {
      liveReplicated(mode['BillingMode'] === undefined ? 'PAY_PER_REQUEST' : 'PROVISIONED');
      const reads = (units: number): Rec => ({
        Replicas: (replicated(6, 6)['Replicas'] as Rec[]).map((replica) => ({
          ...replica,
          [READ]: { ReadCapacityUnits: units },
        })),
      });
      await update(
        replicated(6, 6, { BillingMode: 'PROVISIONED', ...reads(9) }),
        replicated(6, 6, { ...mode, ...reads(7) }),
        context
      );
      expect(targetCalls().filter((call) => call.includes('table:Read'))).toEqual(expected);
    });

    it('a switch that adds no region registers nothing for an index it removes', async () => {
      liveReplicated('PAY_PER_REQUEST');
      delete live['Replicas'];
      mockAutoScalingSend.mockResolvedValue({ ScalableTargets: [], ScalingPolicies: [] });
      const had: Rec = { ...replicated(6, 6), GlobalSecondaryIndexes: [INDEX] };
      const desired: Rec = {
        ...without(had, 'GlobalSecondaryIndexes'),
        BillingMode: 'PROVISIONED',
        Replicas: REGIONS.map((Region) => ({ Region, [READ]: { ReadCapacityUnits: 7 } })),
      };
      await update(desired, had, { replayingState: true });
      expect(targetCalls().filter((call) => call.startsWith('put') && call.includes('index:'))).toEqual([]);
    });

    it('a switch takes the default capacity as the start of a read nothing declares', async () => {
      liveReplicated('PAY_PER_REQUEST');
      const own = await mockAutoScalingSend();
      mockAutoScalingSend.mockReset().mockResolvedValue({
        ...own,
        ScalableTargets: own.ScalableTargets.map((target: Rec) =>
          target['ScalableDimension'] === 'dynamodb:index:ReadCapacityUnits'
            ? { ...target, MinCapacity: 5 }
            : target
        ),
      });
      const record = replicated(6, 6, {
        Replicas: REGIONS.map((Region) => ({ Region, [READ]: { ReadCapacityUnits: 7 } })),
      });
      await update({ ...record, BillingMode: 'PROVISIONED' }, record, { replayingState: true });
      expect(targetCalls()).toEqual(SETTLED);
    });

    /** Runs the switch under a deadline that passes at the first call `at` answers true for. */
    const switchPast = async (at: (name: string, region: string) => boolean, refuse?: Error) => {
      liveReplicated('PAY_PER_REQUEST');
      const own = mockAutoScalingSend.getMockImplementation()!;
      let passed = false;
      const after: string[] = [];
      mockAutoScalingSend.mockImplementation(async (command: unknown, region: string) => {
        const name = (command as object).constructor.name;
        if (passed) after.push(`${name} ${region}`);
        else if (at(name, region)) {
          passed = true;
          await new Promise((resolve) => setTimeout(resolve, 400));
          if (refuse) throw refuse;
        }
        return own(command, region);
      });
      let work: Promise<unknown> | undefined;
      const outcome = await withResourceDeadline(
        () => (work = update(replicated(6, 6, { BillingMode: 'PROVISIONED' }), replicated(6, 6))),
        {
          warnAfterMs: 100,
          timeoutMs: 300,
          onTimeout: () => new Error('timed out'),
        }
      ).catch((error: unknown) => error);
      expect(String(outcome)).toContain('timed out');
      return { stopped: await work!.catch((error: unknown) => error), after };
    };

    it('no region is settled past --resource-timeout', async () => {
      const { stopped, after } = await switchPast(
        (name, region) => name === 'PutScalingPolicyCommand' && region === 'us-east-1'
      );
      expect(isResourceDeadlineStop(stopped)).toBe(true);
      expect(after.filter((call) => /Register|Deregister|Put|Delete/.test(call))).toEqual([]);
    });

    it('a listing --resource-timeout stopped is not asked again and not a warning', async () => {
      const { stopped, after } = await switchPast(
        (name, region) => name === 'DescribeScalableTargetsCommand' && region === 'us-west-2',
        Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' })
      );
      expect(String(stopped)).toContain('Rate exceeded');
      expect(after).toEqual([]);
      expect(warned(/Could not list the auto-scaling targets/)).toBe(false);
    });

    it('Ctrl-C ends the wait of a throttled listing', async () => {
      liveReplicated('PAY_PER_REQUEST');
      const own = mockAutoScalingSend.getMockImplementation()!;
      autoScalingRetryDelays.sleep = async () => {
        process.emit('SIGINT');
      };
      let listed = 0;
      mockAutoScalingSend.mockImplementation(async (command: unknown, region: string) => {
        if ((command as object).constructor.name === 'DescribeScalableTargetsCommand' && region === 'us-west-2') {
          listed++;
          throw Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' });
        }
        return own(command, region);
      });
      interruptWatchTestSeam.commandOwnsInterrupts = () => true;
      const keep = (): void => {};
      process.on('SIGINT', keep);
      try {
        await expect(
          update(replicated(6, 6, { BillingMode: 'PROVISIONED' }), replicated(6, 6))
        ).rejects.toMatchObject({ cause: expect.any(InterruptedWaitError) });
      } finally {
        delete interruptWatchTestSeam.commandOwnsInterrupts;
        process.off('SIGINT', keep);
        delete autoScalingRetryDelays.sleep;
        resetInterruptWatchLatch();
      }
      expect(listed).toBe(2);
      expect(warned(/Could not list the auto-scaling targets/)).toBe(false);
    });

    it('a throttled listing is asked again', async () => {
      liveReplicated('PAY_PER_REQUEST');
      const own = mockAutoScalingSend.getMockImplementation()!;
      autoScalingRetryDelays.sleep = async () => {};
      const throttled = new Set<string>();
      mockAutoScalingSend.mockImplementation(async (command: unknown, region: string) => {
        if (
          (command as object).constructor.name === 'DescribeScalableTargetsCommand' &&
          region === 'us-west-2' &&
          !throttled.has(region)
        ) {
          throttled.add(region);
          throw Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' });
        }
        return own(command, region);
      });
      try {
        await update(replicated(6, 6, { BillingMode: 'PROVISIONED' }), replicated(6, 6));
      } finally {
        delete autoScalingRetryDelays.sleep;
      }
      expect([...throttled]).toEqual(['us-west-2']);
      expect(targetCalls()).toEqual(SETTLED);
    });

    it('a region whose targets cannot be listed keeps them and says so', async () => {
      liveReplicated('PAY_PER_REQUEST');
      const own = mockAutoScalingSend.getMockImplementation()!;
      mockAutoScalingSend.mockImplementation(async (command: unknown, region: string) => {
        if (
          region === 'us-west-2' &&
          (command as object).constructor.name === 'DescribeScalableTargetsCommand'
        ) {
          throw new Error('denied');
        }
        return own(command, region);
      });
      await update(replicated(6, 6, { BillingMode: 'PROVISIONED' }), replicated(6, 6));
      expect(targetCalls().filter((call) => /us-west-2 .*Read/.test(call))).toEqual([]);
      expect(warned(/Could not list the auto-scaling targets .* us-west-2/)).toBe(true);
    });

    it('an ordinary update of a replicated table lists no extra targets', async () => {
      liveReplicated('PROVISIONED');
      const mode = { BillingMode: 'PROVISIONED' };
      await update({ ...replicated(8, 6), ...mode }, { ...replicated(6, 6), ...mode });
      const listed = mockAutoScalingSend.mock.calls.filter(
        ([c]) => c.constructor.name === 'DescribeScalableTargetsCommand'
      );
      expect(listed.map(([, region]) => region)).toEqual(['us-east-1']);
    });

    it('a drift revert sends the write bounds to the other region again', async () => {
      liveReplicated('PROVISIONED');
      const same = replicated(6, 6, { BillingMode: 'PROVISIONED' });
      await update(same, same, { desiredFromAwsReadback: true });
      expect(targetCalls()).toEqual([
        'put us-west-2 index:Write gsi 3-6',
        'put us-west-2 table:Write 3-6',
      ]);
    });

    it('names the write side a region refused, and treats each index on its own', async () => {
      const read = { ReadCapacityAutoScalingSettings: { MinCapacity: 2, MaxCapacity: 9 } };
      const desired = {
        [WRITE]: scaling(3),
        GlobalSecondaryIndexes: [{ IndexName: 'a' }, { IndexName: 'b' }],
        Replicas: [
          {
            Region: 'us-east-1',
            GlobalSecondaryIndexes: [{ IndexName: 'a', [READ]: { ReadCapacityUnits: 4 } }],
          },
          {
            Region: 'us-west-2',
            GlobalSecondaryIndexes: [{ IndexName: 'b', [READ]: read }],
          },
        ],
      };
      const calls: string[] = [];
      let reply: { minCapacity: number; maxCapacity: number } | undefined;
      const fake = {
        logger: { warn: warnSpy },
        autoScalingClientForRegion: async (region: string) => ({
          region,
          send: async () => ({
            ScalableTargets: [
              {
                ResourceId: `table/${TABLE}/index/a`,
                ScalableDimension: 'dynamodb:index:ReadCapacityUnits',
                MinCapacity: 4,
                MaxCapacity: 40000,
                RoleARN: `x/${DYNAMODB_ROLE}`,
              },
            ],
          }),
        }),
        applyAutoScalingDiff: async (...args: unknown[]) => {
          calls.push(`${(args[4] as { region: string }).region} ${args[1]} ${args[5]} ${args[3] === undefined ? 'drop' : 'put'}`);
          return reply;
        },
      } as unknown as DynamoDBGlobalTableProvider;
      const settle = (mode: 'switched' | 'on-demand', previousProperties: Rec) =>
        settleRegionalTargets(fake, mode, {
          physicalId: TABLE,
          properties: desired,
          previousProperties,
          recorded: {},
          retry: false,
          everReplicated: true,
          currentRegion: 'us-east-1',
          liveRegions: new Set(['us-west-2']),
          maskSecrets: (text) => text,
        });
      expect(await settle('switched', {})).toEqual([WRITE, 'Replicas']);
      reply = { minCapacity: 1, maxCapacity: 2 };
      expect(await settle('switched', {})).toEqual([]);
      reply = undefined;
      calls.splice(0, calls.length / 2);
      expect(calls.filter((call) => call.startsWith('us-west-2 dynamodb:index:Read'))).toEqual([
        'us-west-2 dynamodb:index:ReadCapacityUnits b put',
        'us-west-2 dynamodb:index:ReadCapacityUnits a drop',
      ]);
      calls.length = 0;
      expect(await settle('on-demand', { GlobalSecondaryIndexes: [{ IndexName: 'gone' }] })).toEqual(
        []
      );
      expect(calls).toContain('us-west-2 dynamodb:index:WriteCapacityUnits gone drop');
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
      [
        'an index read that reaches only the deploy region is PAY_PER_REQUEST',
        capacity(3, {
          [READ]: { ReadCapacityUnits: 7 },
          GlobalSecondaryIndexes: [
            { ...INDEX, [WRITE]: scaling(3), [READ]: { ReadCapacityUnits: 4 } },
          ],
          Replicas: [
            {
              Region: 'us-east-1',
              [READ]: { ReadCapacityUnits: 7 },
              GlobalSecondaryIndexes: [{ IndexName: 'gsi', [READ]: { ReadCapacityUnits: 4 } }],
            },
            { Region: 'us-west-2', [READ]: { ReadCapacityUnits: 7 } },
          ],
        }),
        'PAY_PER_REQUEST',
      ],
    ])('with no reading, %s, with a warning and a whole record', async (_label, record, mode) => {
      live = { ...live, Replicas: [{ RegionName: 'us-west-2', ReplicaStatus: 'ACTIVE' }] };
      const result = await create(record, replayingStateCreateContext(new Map()));
      expect(inputs(CreateTableCommand)[0]?.['BillingMode']).toBe(mode);
      expect(result.effectiveProperties ?? record).toMatchObject(record);
      expect(warned(new RegExp(`this replay creates the table ${mode}`))).toBe(true);
      if (mode === 'PAY_PER_REQUEST') {
        const registered = mockAutoScalingSend.mock.calls.filter(
          ([c]) => c.constructor.name === 'RegisterScalableTargetCommand'
        );
        expect(registered).toEqual([]);
      }
    });

    it("a blank recorded mode says so when the region changes the mode already announced", async () => {
      const chosen = /this replay creates the table PAY_PER_REQUEST/;
      await create(bare({ BillingMode: '' }), replayingStateCreateContext(new Map()));
      expect(warned(chosen)).toBe(false);
      live = { ...live, Replicas: [{ RegionName: 'us-west-2', ReplicaStatus: 'ACTIVE' }] };
      await create(
        capacity(3, {
          BillingMode: '',
          [READ]: { ReadCapacityUnits: 7 },
          Replicas: [{ Region: 'us-east-1' }, { Region: 'us-west-2' }],
        }),
        replayingStateCreateContext(new Map())
      );
      expect(warned(chosen)).toBe(true);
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
