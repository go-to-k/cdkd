import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  DescribeTableCommand,
  ResourceNotFoundException,
  UpdateTableCommand,
} from '@aws-sdk/client-dynamodb';

/**
 * go-to-k/cdkd#7538: three `AWS::DynamoDB::GlobalTable` removals, each to the
 * CloudFormation A/B on the issue (us-east-1, + us-west-2 for replicas):
 *
 * - `BillingMode` removed: CloudFormation keeps the live mode, so no billing
 *   `UpdateTable` goes out; a rollback revert restores the mode the failed
 *   deploy changed from the restored record's observed snapshot.
 * - `WriteProvisionedThroughputSettings` removed while the table stays
 *   PROVISIONED: CloudFormation fails the update, so the template path refuses
 *   it before any call; a state-borne bag keeps the live auto-scaling.
 * - `StreamSpecification` removed: CloudFormation disables the stream on a
 *   one-region table, and a two-region table keeps it (CloudFormation and
 *   DynamoDB both refuse the disable there).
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
import { injectiveKey } from '../../../src/state/record-keys.js';
import type { UpdateContext } from '../../../src/types/resource.js';

type Rec = Record<string, unknown>;

const RESOURCE_TYPE = 'AWS::DynamoDB::GlobalTable';
const TABLE = 'removal-keep-table';
const TABLE_ARN = `arn:aws:dynamodb:us-east-1:0:table/${TABLE}`;
const STREAM_ARN = `${TABLE_ARN}/stream/2026-12-02T00:00:00.000`;
const SCALING = {
  MinCapacity: 1,
  MaxCapacity: 5,
  TargetTrackingScalingPolicyConfiguration: { TargetValue: 70 },
};

const base = (extra: Rec = {}): Rec => ({
  TableName: TABLE,
  KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
  AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
  Replicas: [{ Region: 'us-east-1', ReadProvisionedThroughputSettings: { ReadCapacityUnits: 2 } }],
  ...extra,
});
const provisioned = (extra: Rec = {}): Rec =>
  base({
    BillingMode: 'PROVISIONED',
    WriteProvisionedThroughputSettings: { WriteCapacityAutoScalingSettings: SCALING },
    ...extra,
  });
const without = (bag: Rec, key: string): Rec => {
  const { [key]: _dropped, ...rest } = bag;
  return rest;
};

/** The live table. `summary` undefined is how DynamoDB reports a PROVISIONED table. */
let live: Rec;
const liveTable = (summary: string | undefined, extra: Rec = {}): Rec => ({
  TableName: TABLE,
  TableStatus: 'ACTIVE',
  TableArn: TABLE_ARN,
  LatestStreamArn: STREAM_ARN,
  ProvisionedThroughput: { ReadCapacityUnits: 2, WriteCapacityUnits: 1 },
  ...(summary !== undefined && { BillingModeSummary: { BillingMode: summary } }),
  ...extra,
});

const updateInputs = (): Rec[] =>
  mockSend.mock.calls
    .filter((c) => c[0] instanceof UpdateTableCommand)
    .map((c) => (c[0] as UpdateTableCommand).input as unknown as Rec);
const autoScalingCalls = (name: string): unknown[] =>
  mockAutoScalingSend.mock.calls.filter((c) => c[0].constructor.name === name);
const warned = (pattern: RegExp): boolean =>
  warnSpy.mock.calls.some((c) => pattern.test(String(c[0])));

describe('DynamoDBGlobalTableProvider removals (#7538)', () => {
  let provider: DynamoDBGlobalTableProvider;

  beforeEach(() => {
    mockSend.mockReset();
    mockAutoScalingSend.mockReset();
    warnSpy.mockReset();
    provider = new DynamoDBGlobalTableProvider();
    live = liveTable(undefined);
    mockSend.mockImplementation(async (command: { input: Rec }) => {
      if (command instanceof DescribeTableCommand) return { Table: live };
      return {};
    });
    mockAutoScalingSend.mockResolvedValue({ ScalableTargets: [], ScalingPolicies: [] });
  });

  const update = (
    desired: Rec,
    previous: Rec,
    context?: UpdateContext
  ): ReturnType<DynamoDBGlobalTableProvider['update']> =>
    provider.update('T', TABLE, RESOURCE_TYPE, desired, previous, context);

  describe('BillingMode', () => {
    it('a removal keeps a PROVISIONED table PROVISIONED, as CloudFormation does', async () => {
      const result = await update(without(provisioned(), 'BillingMode'), provisioned());

      expect(updateInputs().filter((i) => i['BillingMode'] !== undefined)).toEqual([]);
      // The write auto-scaling is not torn down by a flip that never happens.
      expect(autoScalingCalls('DeregisterScalableTargetCommand')).toEqual([]);
      expect(autoScalingCalls('DeleteScalingPolicyCommand')).toEqual([]);
      expect(result.effectiveProperties?.['BillingMode']).toBeUndefined();
    });

    it('a removal from an on-demand table sends no billing change either', async () => {
      live = liveTable('PAY_PER_REQUEST');
      await update(base(), base({ BillingMode: 'PAY_PER_REQUEST' }));

      expect(updateInputs().filter((i) => i['BillingMode'] !== undefined)).toEqual([]);
    });

    it('a declared flip still goes out', async () => {
      await update(
        without(provisioned({ BillingMode: 'PAY_PER_REQUEST' }), 'WriteProvisionedThroughputSettings'),
        provisioned()
      );

      expect(updateInputs().filter((i) => i['BillingMode'] !== undefined)).toEqual([
        { TableName: TABLE, BillingMode: 'PAY_PER_REQUEST' },
      ]);
    });

    it('a rollback revert restores the observed pre-deploy mode the failed deploy flipped', async () => {
      // The failed deploy declared PAY_PER_REQUEST over a record without a mode,
      // and flipped the table; the restored record declares none.
      live = liveTable('PAY_PER_REQUEST');
      const restored = without(provisioned(), 'BillingMode');
      await update(restored, { ...restored, BillingMode: 'PAY_PER_REQUEST' }, {
        replayingState: true,
        restoredObservedProperties: { BillingMode: 'PROVISIONED' },
      });

      const flips = updateInputs().filter((i) => i['BillingMode'] !== undefined);
      expect(flips).toHaveLength(1);
      expect(flips[0]?.['BillingMode']).toBe('PROVISIONED');
      expect(flips[0]?.['ProvisionedThroughput']).toBeDefined();
    });

    it.each([
      ['no snapshot', undefined],
      ['a redacted snapshot', { BillingMode: '***' }],
      ['an unusable snapshot', { BillingMode: 'ON_DEMAND' }],
    ])('a rollback revert with %s keeps the live mode and says so', async (_label, observed) => {
      live = liveTable('PAY_PER_REQUEST');
      const restored = without(provisioned(), 'BillingMode');
      await update(restored, { ...restored, BillingMode: 'PAY_PER_REQUEST' }, {
        replayingState: true,
        restoredObservedProperties: observed,
      });

      expect(updateInputs().filter((i) => i['BillingMode'] !== undefined)).toEqual([]);
      expect(warned(/declares no BillingMode and cdkd recorded no usable pre-deploy reading/)).toBe(
        true
      );
    });

    it('a rollback revert of a failed deploy that declared no mode sends nothing', async () => {
      const restored = without(provisioned(), 'BillingMode');
      await update(restored, restored, {
        replayingState: true,
        restoredObservedProperties: { BillingMode: 'PAY_PER_REQUEST' },
      });

      expect(updateInputs().filter((i) => i['BillingMode'] !== undefined)).toEqual([]);
      expect(warned(/BillingMode/)).toBe(false);
    });
  });

  describe('a removed BillingMode keeps the PROVISIONED guards', () => {
    it('a table-level read block removed with it is refused, as on a declared PROVISIONED table', async () => {
      const previous = base({
        BillingMode: 'PROVISIONED',
        Replicas: [{ Region: 'us-east-1', GlobalTableSettingsReplicationMode: 'ENABLED' }],
        ReadProvisionedThroughputSettings: { ReadCapacityUnits: 7 },
        WriteProvisionedThroughputSettings: { WriteCapacityUnits: 3 },
      });
      await expect(
        update(without(without(previous, 'BillingMode'), 'ReadProvisionedThroughputSettings'), previous)
      ).rejects.toThrow(/cannot be removed from a PROVISIONED table with no replica declaring its own/);
      expect(mockSend).not.toHaveBeenCalled();
    });

    const literal = (write: number, regions: string[]): Rec =>
      base({
        BillingMode: 'PROVISIONED',
        WriteProvisionedThroughputSettings: { WriteCapacityUnits: write },
        Replicas: regions.map((Region) => ({
          Region,
          ReadProvisionedThroughputSettings: { ReadCapacityUnits: 2 },
        })),
      });

    it('a table-level read block removed where record and template declare no mode is refused', async () => {
      const previous = base({
        Replicas: [{ Region: 'us-east-1', GlobalTableSettingsReplicationMode: 'ENABLED' }],
        ReadProvisionedThroughputSettings: { ReadCapacityUnits: 7 },
        WriteProvisionedThroughputSettings: { WriteCapacityUnits: 3 },
      });
      await expect(
        update(without(previous, 'ReadProvisionedThroughputSettings'), previous)
      ).rejects.toThrow(/cannot be removed from a PROVISIONED table with no replica declaring its own/);
      expect(updateInputs()).toEqual([]);
    });

    it('a region added to a literal write side is refused before any write', async () => {
      await expect(
        update(without(literal(3, ['us-east-1', 'us-west-2']), 'BillingMode'), literal(3, ['us-east-1']))
      ).rejects.toThrow(/auto-scaled write side/);
      expect(updateInputs()).toEqual([]);
    });

    it('a literal write change on a replicated table is refused before any write', async () => {
      live = liveTable(undefined, { Replicas: [{ RegionName: 'us-west-2', ReplicaStatus: 'ACTIVE' }] });
      await expect(
        update(
          without(literal(4, ['us-east-1', 'us-west-2']), 'BillingMode'),
          literal(3, ['us-east-1', 'us-west-2'])
        )
      ).rejects.toThrow(/auto-scaled write side/);
      expect(updateInputs()).toEqual([]);
    });
  });

  describe('WriteProvisionedThroughputSettings', () => {
    it.each([
      ['the block removed', without(provisioned(), 'WriteProvisionedThroughputSettings')],
      ['the block left empty', provisioned({ WriteProvisionedThroughputSettings: {} })],
      [
        'the block and BillingMode removed (the mode is kept)',
        without(without(provisioned(), 'WriteProvisionedThroughputSettings'), 'BillingMode'),
      ],
    ])('refuses %s before any call, as CloudFormation does', async (_label, desired) => {
      await expect(update(desired, provisioned())).rejects.toThrow(
        /T: WriteProvisionedThroughputSettings cannot be removed from a table that stays PROVISIONED.*Nothing was applied to the table/
      );
      expect(mockSend).not.toHaveBeenCalled();
      expect(mockAutoScalingSend).not.toHaveBeenCalled();
    });

    it('a table whose record and template declare no mode reads the live one (PROVISIONED)', async () => {
      // CloudFormation's default mode is PROVISIONED: an imported or migrated
      // L1 table can carry none, and DynamoDB reports no summary for it.
      const previous = without(provisioned(), 'BillingMode');
      await expect(update(without(previous, 'WriteProvisionedThroughputSettings'), previous)).rejects.toThrow(
        /T: WriteProvisionedThroughputSettings cannot be removed from a table that stays PROVISIONED.*Nothing was applied to the table/
      );
      expect(updateInputs()).toEqual([]);
      expect(autoScalingCalls('DeregisterScalableTargetCommand')).toEqual([]);
      expect(autoScalingCalls('DeleteScalingPolicyCommand')).toEqual([]);
      expect(
        mockSend.mock.calls.filter((c) => /TagResource/.test(c[0].constructor.name))
      ).toEqual([]);
    });

    it('the same table, reported on-demand, is no removal', async () => {
      live = liveTable('PAY_PER_REQUEST');
      const previous = without(provisioned(), 'BillingMode');
      await expect(
        update(without(previous, 'WriteProvisionedThroughputSettings'), previous)
      ).resolves.toBeDefined();
    });

    it('a flip to on-demand that drops it is no removal', async () => {
      await expect(
        update(
          without(provisioned({ BillingMode: 'PAY_PER_REQUEST' }), 'WriteProvisionedThroughputSettings'),
          provisioned()
        )
      ).resolves.toBeDefined();
    });

    it('a literal write capacity replacing the auto-scaling is no removal', async () => {
      await expect(
        update(provisioned({ WriteProvisionedThroughputSettings: { WriteCapacityUnits: 3 } }), provisioned())
      ).resolves.toBeDefined();
    });

    it('drift --revert keeps the live write auto-scaling and records it', async () => {
      const result = await update(
        without(provisioned(), 'WriteProvisionedThroughputSettings'),
        provisioned(),
        { desiredFromAwsReadback: true }
      );

      expect(autoScalingCalls('DeregisterScalableTargetCommand')).toEqual([]);
      expect(autoScalingCalls('DeleteScalingPolicyCommand')).toEqual([]);
      expect(warned(/live write auto-scaling is left as it is rather than deregistered/)).toBe(
        true
      );
      expect(result.effectiveProperties?.['WriteProvisionedThroughputSettings']).toEqual({
        WriteCapacityAutoScalingSettings: SCALING,
      });
    });

    it('a rollback revert whose pre-deploy write side was literal tears the added auto-scaling down', async () => {
      mockAutoScalingSend.mockImplementation(async (command: { constructor: { name: string } }) =>
        command.constructor.name === 'DescribeScalableTargetsCommand'
          ? { ScalableTargets: [{ ResourceId: `table/${TABLE}` }] }
          : { ScalingPolicies: [] }
      );
      const result = await update(
        without(provisioned(), 'WriteProvisionedThroughputSettings'),
        provisioned(),
        {
          replayingState: true,
          restoredObservedProperties: {
            BillingMode: 'PROVISIONED',
            WriteProvisionedThroughputSettings: { WriteCapacityUnits: 1 },
          },
        }
      );

      expect(autoScalingCalls('DeregisterScalableTargetCommand').length).toBeGreaterThan(0);
      expect(warned(/live write auto-scaling is left as it is/)).toBe(false);
      expect(result.effectiveProperties?.['WriteProvisionedThroughputSettings']).toBeUndefined();
    });
  });

  describe('StreamSpecification', () => {
    const streamed = (extra: Rec = {}): Rec =>
      base({
        BillingMode: 'PAY_PER_REQUEST',
        StreamSpecification: { StreamViewType: 'NEW_AND_OLD_IMAGES' },
        ...extra,
      });
    const liveStreamed = (extra: Rec = {}): Rec =>
      liveTable('PAY_PER_REQUEST', {
        StreamSpecification: { StreamEnabled: true, StreamViewType: 'NEW_AND_OLD_IMAGES' },
        ...extra,
      });

    it('a removal on a one-region table disables the stream, then waits', async () => {
      live = liveStreamed();
      provider.attributeCache.set(injectiveKey(TABLE, 'StreamArn'), STREAM_ARN);

      const result = await update(without(streamed(), 'StreamSpecification'), streamed());

      expect(updateInputs()).toEqual([
        { TableName: TABLE, StreamSpecification: { StreamEnabled: false } },
      ]);
      const kinds = mockSend.mock.calls.map((c) => c[0].constructor.name);
      const at = kinds.indexOf('UpdateTableCommand');
      expect(kinds[at + 1]).toBe('DescribeTableCommand');
      expect(result.attributes?.['StreamArn']).toBeUndefined();
      expect(provider.attributeCache.has(injectiveKey(TABLE, 'StreamArn'))).toBe(false);
    });

    it('a rollback revert of a failed deploy that added the stream disables it', async () => {
      live = liveStreamed();
      await update(without(streamed(), 'StreamSpecification'), streamed(), {
        replayingState: true,
      });

      expect(updateInputs()).toEqual([
        { TableName: TABLE, StreamSpecification: { StreamEnabled: false } },
      ]);
    });

    it('an already disabled stream gets no call', async () => {
      live = liveTable('PAY_PER_REQUEST', {
        StreamSpecification: { StreamEnabled: false, StreamViewType: 'NEW_AND_OLD_IMAGES' },
      });
      await update(without(streamed(), 'StreamSpecification'), streamed());

      expect(updateInputs()).toEqual([]);
    });

    it.each([
      ['', {}],
      [' (a declared MultiRegionConsistency, which implies no stream)', { MultiRegionConsistency: 'EVENTUAL' }],
    ])('a table that stays two-region keeps its stream%s', async (_label, extra) => {
      const twoRegion = (bag: Rec): Rec => ({
        ...bag,
        ...extra,
        Replicas: [{ Region: 'us-east-1' }, { Region: 'us-west-2' }],
      });
      live = liveStreamed({
        Replicas: [{ RegionName: 'us-west-2', ReplicaStatus: 'ACTIVE' }],
      });
      await update(twoRegion(without(streamed(), 'StreamSpecification')), twoRegion(streamed()));

      expect(updateInputs().filter((i) => i['StreamSpecification'] !== undefined)).toEqual([]);
    });

    it('a live replica the update does not remove keeps the stream, with a warning', async () => {
      // Added out of band: the record and the template are single-region.
      live = liveStreamed({
        Replicas: [{ RegionName: 'us-west-2', ReplicaStatus: 'ACTIVE' }],
      });
      await update(without(streamed(), 'StreamSpecification'), streamed());

      expect(updateInputs().filter((i) => i['StreamSpecification'] !== undefined)).toEqual([]);
      expect(warned(/still has a replica in us-west-2 that this update does not remove/)).toBe(
        true
      );
    });

    it('a deploy dropping the other region with the stream disables it after the replica is gone', async () => {
      live = liveStreamed({
        Replicas: [{ RegionName: 'us-west-2', ReplicaStatus: 'ACTIVE' }],
      });
      mockSend.mockImplementation(async (command: { input: Rec }) => {
        if (command instanceof DescribeTableCommand) {
          if ((live['Replicas'] as Rec[]).length === 0 && command.input['TableName'] !== TABLE) {
            throw new ResourceNotFoundException({ message: 'gone', $metadata: {} });
          }
          return { Table: live };
        }
        if ((command.input['ReplicaUpdates'] as Rec[] | undefined)?.[0]?.['Delete']) {
          live = { ...live, Replicas: [] };
        }
        return {};
      });
      const previous = streamed({ Replicas: [{ Region: 'us-east-1' }, { Region: 'us-west-2' }] });
      await update(base({ BillingMode: 'PAY_PER_REQUEST', Replicas: [{ Region: 'us-east-1' }] }), previous);

      const inputs = updateInputs();
      const removeAt = inputs.findIndex((i) => i['ReplicaUpdates'] !== undefined);
      const disableAt = inputs.findIndex(
        (i) => (i['StreamSpecification'] as Rec | undefined)?.['StreamEnabled'] === false
      );
      expect(removeAt).toBeGreaterThanOrEqual(0);
      expect(disableAt).toBeGreaterThan(removeAt);
    });
  });
});
