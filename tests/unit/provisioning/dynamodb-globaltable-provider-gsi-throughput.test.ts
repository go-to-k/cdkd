import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { CreateTableCommand, UpdateTableCommand } from '@aws-sdk/client-dynamodb';

const { mockSend, mockAutoScalingSend, warnSpy, debugSpy } = vi.hoisted(() => ({
  mockSend: vi.fn(),
  mockAutoScalingSend: vi.fn(),
  warnSpy: vi.fn(),
  debugSpy: vi.fn(),
}));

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
      send: mockSend,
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
    ApplicationAutoScalingClient: vi.fn(() => ({
      send: mockAutoScalingSend,
    })),
  };
});

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: debugSpy,
    info: vi.fn(),
    warn: warnSpy,
    error: vi.fn(),
    child: vi.fn(function (this: unknown) { return this; }),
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

import {
  DynamoDBGlobalTableProvider,
  derivePerCallProvisionedThroughput,
  deriveReadCapacityUnits,
  deriveWriteCapacityUnits,
  toSdkGlobalSecondaryIndexes,
  toSdkReplicaGlobalSecondaryIndexes,
} from '../../../src/provisioning/providers/dynamodb-globaltable-provider.js';

const RESOURCE_TYPE = 'AWS::DynamoDB::GlobalTable';
const TABLE_ARN = 'arn:aws:dynamodb:us-east-1:123:table/prov-table';

/**
 * Verbatim `cdk synth` shape: per-GSI read capacity sits on the local replica's index entry. Keep
 * as emitted.
 */
const PROVISIONED_TABLE_PROPS: Record<string, unknown> = {
  AttributeDefinitions: [
    { AttributeName: 'pk', AttributeType: 'S' },
    { AttributeName: 'sk', AttributeType: 'S' },
    { AttributeName: 'g1pk', AttributeType: 'S' },
  ],
  BillingMode: 'PROVISIONED',
  GlobalSecondaryIndexes: [
    {
      IndexName: 'gsi1',
      KeySchema: [{ AttributeName: 'g1pk', KeyType: 'HASH' }],
      Projection: { ProjectionType: 'ALL' },
      WriteProvisionedThroughputSettings: {
        WriteCapacityAutoScalingSettings: {
          MaxCapacity: 20,
          MinCapacity: 2,
          SeedCapacity: 3,
          TargetTrackingScalingPolicyConfiguration: { TargetValue: 60 },
        },
      },
    },
  ],
  KeySchema: [
    { AttributeName: 'pk', KeyType: 'HASH' },
    { AttributeName: 'sk', KeyType: 'RANGE' },
  ],
  Replicas: [
    {
      GlobalSecondaryIndexes: [
        { IndexName: 'gsi1', ReadProvisionedThroughputSettings: { ReadCapacityUnits: 7 } },
      ],
      ReadProvisionedThroughputSettings: { ReadCapacityUnits: 5 },
      Region: 'us-east-1',
    },
  ],
  WriteProvisionedThroughputSettings: {
    WriteCapacityAutoScalingSettings: {
      MaxCapacity: 10,
      MinCapacity: 1,
      TargetTrackingScalingPolicyConfiguration: { TargetValue: 70 },
    },
  },
};

const ON_DEMAND_TABLE_PROPS: Record<string, unknown> = {
  AttributeDefinitions: [
    { AttributeName: 'pk', AttributeType: 'S' },
    { AttributeName: 'g2pk', AttributeType: 'S' },
  ],
  BillingMode: 'PAY_PER_REQUEST',
  GlobalSecondaryIndexes: [
    {
      IndexName: 'gsi2',
      KeySchema: [{ AttributeName: 'g2pk', KeyType: 'HASH' }],
      Projection: { ProjectionType: 'ALL' },
      WriteOnDemandThroughputSettings: { MaxWriteRequestUnits: 60 },
    },
  ],
  KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
  Replicas: [
    {
      GlobalSecondaryIndexes: [
        { IndexName: 'gsi2', ReadOnDemandThroughputSettings: { MaxReadRequestUnits: 50 } },
      ],
      ReadOnDemandThroughputSettings: { MaxReadRequestUnits: 100 },
      Region: 'us-east-1',
    },
  ],
  WriteOnDemandThroughputSettings: { MaxWriteRequestUnits: 200 },
};

describe('DynamoDBGlobalTable GSI throughput translation (issue #1387)', () => {
  let provider: DynamoDBGlobalTableProvider;

  beforeEach(() => {
    mockSend.mockReset();
    mockAutoScalingSend.mockReset();
    warnSpy.mockReset();
    mockAutoScalingSend.mockResolvedValue({ ScalableTargets: [], ScalingPolicies: [] });
    mockSend.mockResolvedValue({
      Table: {
        TableName: 'prov-table',
        TableArn: TABLE_ARN,
        TableId: 'tid-1',
        TableStatus: 'ACTIVE',
        Replicas: [{ RegionName: 'eu-west-1', ReplicaStatus: 'ACTIVE' }],
      },
    });
    provider = new DynamoDBGlobalTableProvider();
  });

  describe('capacity derivation helpers', () => {
    // CloudFormation creates autoscaled PROVISIONED capacity at MinCapacity; SeedCapacity is only
    // for the flip from PAY_PER_REQUEST.
    it('takes MinCapacity over SeedCapacity by default (the create context)', () => {
      expect(
        deriveWriteCapacityUnits({
          WriteCapacityAutoScalingSettings: { MinCapacity: 2, MaxCapacity: 20, SeedCapacity: 3 },
        })
      ).toBe(2);
    });

    it("takes SeedCapacity before MinCapacity when the source is 'seed' (the billing flip)", () => {
      expect(
        deriveWriteCapacityUnits(
          {
            WriteCapacityAutoScalingSettings: { MinCapacity: 2, MaxCapacity: 20, SeedCapacity: 3 },
          },
          'seed'
        )
      ).toBe(3);
    });

    it("falls back to SeedCapacity under the 'min' source when MinCapacity is absent", () => {
      expect(
        deriveWriteCapacityUnits({
          WriteCapacityAutoScalingSettings: { MaxCapacity: 20, SeedCapacity: 3 },
        })
      ).toBe(3);
    });

    it("falls back to MinCapacity under the 'seed' source when SeedCapacity is absent", () => {
      expect(
        deriveWriteCapacityUnits(
          { WriteCapacityAutoScalingSettings: { MinCapacity: 2, MaxCapacity: 20 } },
          'seed'
        )
      ).toBe(2);
    });

    it('applies the source to the TABLE-level write block, not just per-GSI', () => {
      const props = {
        WriteProvisionedThroughputSettings: {
          WriteCapacityAutoScalingSettings: { MinCapacity: 4, MaxCapacity: 40, SeedCapacity: 31 },
        },
        Replicas: [
          {
            Region: 'us-east-1',
            ReadProvisionedThroughputSettings: {
              ReadCapacityAutoScalingSettings: { MinCapacity: 6, MaxCapacity: 60, SeedCapacity: 22 },
            },
          },
        ],
      };
      expect(derivePerCallProvisionedThroughput(props, 'us-east-1')).toEqual({
        ReadCapacityUnits: 6,
        WriteCapacityUnits: 4,
      });
      expect(derivePerCallProvisionedThroughput(props, 'us-east-1', 'seed')).toEqual({
        ReadCapacityUnits: 22,
        WriteCapacityUnits: 31,
      });
    });

    it('takes MinCapacity over SeedCapacity on the read side too', () => {
      expect(
        deriveReadCapacityUnits({
          ReadCapacityAutoScalingSettings: { MinCapacity: 4, MaxCapacity: 40, SeedCapacity: 11 },
        })
      ).toBe(4);
      expect(
        deriveReadCapacityUnits(
          { ReadCapacityAutoScalingSettings: { MinCapacity: 4, MaxCapacity: 40, SeedCapacity: 11 } },
          'seed'
        )
      ).toBe(11);
    });

    it('falls back to MinCapacity when no SeedCapacity is present', () => {
      expect(
        deriveWriteCapacityUnits({
          WriteCapacityAutoScalingSettings: { MinCapacity: 2, MaxCapacity: 20 },
        })
      ).toBe(2);
    });

    it('honors a literal WriteCapacityUnits over auto-scaling settings', () => {
      expect(
        deriveWriteCapacityUnits({
          WriteCapacityUnits: 42,
          WriteCapacityAutoScalingSettings: { MinCapacity: 2, MaxCapacity: 20 },
        })
      ).toBe(42);
    });

    it('reads the per-replica flat ReadCapacityUnits shape', () => {
      expect(deriveReadCapacityUnits({ ReadCapacityUnits: 7 })).toBe(7);
      expect(
        deriveReadCapacityUnits({
          ReadCapacityAutoScalingSettings: { MinCapacity: 4, MaxCapacity: 40 },
        })
      ).toBe(4);
    });

    it('returns undefined (not NaN / 0) for absent or unusable settings', () => {
      expect(deriveWriteCapacityUnits(undefined)).toBeUndefined();
      expect(deriveWriteCapacityUnits({})).toBeUndefined();
      expect(deriveReadCapacityUnits({ ReadCapacityUnits: 'not-a-number' })).toBeUndefined();
    });
  });

  describe('toSdkGlobalSecondaryIndexes', () => {
    it('maps the PROVISIONED CDK shape to SDK ProvisionedThroughput (write from the GSI, read from the local replica)', () => {
      const [gsi] = toSdkGlobalSecondaryIndexes(
        PROVISIONED_TABLE_PROPS,
        'us-east-1',
        'PROVISIONED'
      );
      expect(gsi).toBeDefined();
      expect(gsi!.ProvisionedThroughput).toEqual({
        ReadCapacityUnits: 7,
        WriteCapacityUnits: 2,
      });
      expect(gsi!.IndexName).toBe('gsi1');
      expect(gsi!.KeySchema).toEqual([{ AttributeName: 'g1pk', KeyType: 'HASH' }]);
      expect(gsi!.Projection).toEqual({ ProjectionType: 'ALL' });
      expect(gsi).not.toHaveProperty('WriteProvisionedThroughputSettings');
      expect(gsi!.OnDemandThroughput).toBeUndefined();
    });

    // CFn docs claim a cross-region max for GSI read capacity, but real CFn uses only the local
    // replica's MinCapacity; never take a max.
    it('does NOT raise the local read capacity to a higher REMOTE replica value (issue #1452)', () => {
      const [gsi] = toSdkGlobalSecondaryIndexes(
        {
          BillingMode: 'PROVISIONED',
          GlobalSecondaryIndexes: [
            {
              IndexName: 'myGSI',
              KeySchema: [{ AttributeName: 'gsipk', KeyType: 'HASH' }],
              Projection: { ProjectionType: 'KEYS_ONLY' },
              WriteProvisionedThroughputSettings: {
                WriteCapacityAutoScalingSettings: { MinCapacity: 1, MaxCapacity: 10 },
              },
            },
          ],
          Replicas: [
            {
              Region: 'us-east-1',
              GlobalSecondaryIndexes: [
                {
                  IndexName: 'myGSI',
                  ReadProvisionedThroughputSettings: {
                    ReadCapacityAutoScalingSettings: {
                      MinCapacity: 1,
                      MaxCapacity: 100,
                      SeedCapacity: 10,
                    },
                  },
                },
              ],
            },
            {
              Region: 'us-west-2',
              GlobalSecondaryIndexes: [
                {
                  IndexName: 'myGSI',
                  ReadProvisionedThroughputSettings: { ReadCapacityUnits: 20 },
                },
              ],
            },
          ],
        },
        'us-east-1',
        'PROVISIONED'
      );
      expect(gsi!.ProvisionedThroughput).toEqual({
        ReadCapacityUnits: 1,
        WriteCapacityUnits: 1,
      });
    });

    it('maps the on-demand CDK shape to SDK OnDemandThroughput (both directions)', () => {
      const [gsi] = toSdkGlobalSecondaryIndexes(
        ON_DEMAND_TABLE_PROPS,
        'us-east-1',
        'PAY_PER_REQUEST'
      );
      expect(gsi!.OnDemandThroughput).toEqual({
        MaxReadRequestUnits: 50,
        MaxWriteRequestUnits: 60,
      });
      expect(gsi!.ProvisionedThroughput).toBeUndefined();
      expect(gsi).not.toHaveProperty('WriteOnDemandThroughputSettings');
    });

    it('defaults PROVISIONED capacity to 5/5 when the template carries no GSI throughput at all', () => {
      const [gsi] = toSdkGlobalSecondaryIndexes(
        {
          BillingMode: 'PROVISIONED',
          GlobalSecondaryIndexes: [
            {
              IndexName: 'bare',
              KeySchema: [{ AttributeName: 'g', KeyType: 'HASH' }],
              Projection: { ProjectionType: 'KEYS_ONLY' },
            },
          ],
        },
        'us-east-1',
        'PROVISIONED'
      );
      expect(gsi!.ProvisionedThroughput).toEqual({
        ReadCapacityUnits: 5,
        WriteCapacityUnits: 5,
      });
    });

    it('honors the GSI-level ReadProvisionedThroughputSettings fallback for hand-authored L1 templates', () => {
      const [gsi] = toSdkGlobalSecondaryIndexes(
        {
          GlobalSecondaryIndexes: [
            {
              IndexName: 'l1',
              KeySchema: [{ AttributeName: 'g', KeyType: 'HASH' }],
              Projection: { ProjectionType: 'ALL' },
              ReadProvisionedThroughputSettings: { ReadCapacityUnits: 9 },
              WriteProvisionedThroughputSettings: {
                WriteCapacityAutoScalingSettings: { MinCapacity: 8, MaxCapacity: 80 },
              },
            },
          ],
        },
        'us-east-1',
        'PROVISIONED'
      );
      expect(gsi!.ProvisionedThroughput).toEqual({
        ReadCapacityUnits: 9,
        WriteCapacityUnits: 8,
      });
    });

    it('passes an already-SDK-shaped ProvisionedThroughput through untouched', () => {
      const [gsi] = toSdkGlobalSecondaryIndexes(
        {
          GlobalSecondaryIndexes: [
            {
              IndexName: 'sdk-shaped',
              KeySchema: [{ AttributeName: 'g', KeyType: 'HASH' }],
              Projection: { ProjectionType: 'ALL' },
              ProvisionedThroughput: { ReadCapacityUnits: 11, WriteCapacityUnits: 12 },
            },
          ],
        },
        'us-east-1',
        'PROVISIONED'
      );
      expect(gsi!.ProvisionedThroughput).toEqual({
        ReadCapacityUnits: 11,
        WriteCapacityUnits: 12,
      });
    });

    it('forwards WarmThroughput verbatim (same spelling on both sides)', () => {
      const [gsi] = toSdkGlobalSecondaryIndexes(
        {
          GlobalSecondaryIndexes: [
            {
              IndexName: 'warm',
              KeySchema: [{ AttributeName: 'g', KeyType: 'HASH' }],
              Projection: { ProjectionType: 'ALL' },
              WarmThroughput: { ReadUnitsPerSecond: 12000, WriteUnitsPerSecond: 4000 },
            },
          ],
        },
        'us-east-1',
        'PAY_PER_REQUEST'
      );
      expect(gsi!.WarmThroughput).toEqual({
        ReadUnitsPerSecond: 12000,
        WriteUnitsPerSecond: 4000,
      });
      // AWS rejects an empty `OnDemandThroughput: {}`, so the members must be asserted absent.
      expect(gsi!.OnDemandThroughput).toBeUndefined();
      expect(gsi!.ProvisionedThroughput).toBeUndefined();
    });

    it('returns an empty array when the template declares no GSIs', () => {
      expect(toSdkGlobalSecondaryIndexes({}, 'us-east-1', 'PROVISIONED')).toEqual([]);
    });

    it('surfaces a non-array GlobalSecondaryIndexes from create() as a ProvisioningError', async () => {
      await expect(
        provider.create('Prov', RESOURCE_TYPE, {
          ...PROVISIONED_TABLE_PROPS,
          GlobalSecondaryIndexes: null,
        })
      ).rejects.toThrow(/GlobalSecondaryIndexes must be an array/);
    });

    it('throws on a non-array GlobalSecondaryIndexes instead of deploying a table with none', () => {
      expect(() =>
        toSdkGlobalSecondaryIndexes(
          { GlobalSecondaryIndexes: { 'Fn::If': ['UseGsi', [], []] } },
          'us-east-1',
          'PROVISIONED'
        )
      ).toThrow(/GlobalSecondaryIndexes must be an array/);
    });
  });

  describe('toSdkReplicaGlobalSecondaryIndexes', () => {
    it('maps per-replica read settings to the SDK Override members (PROVISIONED)', () => {
      const result = toSdkReplicaGlobalSecondaryIndexes(
        [
          { IndexName: 'gsi1', ReadProvisionedThroughputSettings: { ReadCapacityUnits: 7 } },
          { IndexName: 'gsi2', ReadOnDemandThroughputSettings: { MaxReadRequestUnits: 50 } },
        ],
        'PROVISIONED'
      );
      expect(result).toEqual([
        { IndexName: 'gsi1', ProvisionedThroughputOverride: { ReadCapacityUnits: 7 } },
      ]);
    });

    it('maps per-replica read settings to the SDK Override members (PAY_PER_REQUEST)', () => {
      const result = toSdkReplicaGlobalSecondaryIndexes(
        [
          { IndexName: 'gsi1', ReadProvisionedThroughputSettings: { ReadCapacityUnits: 7 } },
          { IndexName: 'gsi2', ReadOnDemandThroughputSettings: { MaxReadRequestUnits: 50 } },
        ],
        'PAY_PER_REQUEST'
      );
      expect(result).toEqual([
        { IndexName: 'gsi2', OnDemandThroughputOverride: { MaxReadRequestUnits: 50 } },
      ]);
    });

    it('sends nothing for a replica entry that carries no throughput override', () => {
      expect(toSdkReplicaGlobalSecondaryIndexes([{ IndexName: 'plain' }], 'PAY_PER_REQUEST')).toBeUndefined();
    });

    it('returns undefined for an absent / empty list so the SDK field stays unset', () => {
      expect(toSdkReplicaGlobalSecondaryIndexes(undefined, 'PAY_PER_REQUEST')).toBeUndefined();
      expect(toSdkReplicaGlobalSecondaryIndexes([], 'PAY_PER_REQUEST')).toBeUndefined();
    });
  });

  describe('create()', () => {
    it('sends per-GSI ProvisionedThroughput on CreateTable for a PROVISIONED GlobalTable', async () => {

      await provider.create('Prov', RESOURCE_TYPE, {
        ...PROVISIONED_TABLE_PROPS,
        TableName: 'prov-table',
      });

      const create = mockSend.mock.calls[0]?.[0] as CreateTableCommand;
      expect(create).toBeInstanceOf(CreateTableCommand);
      expect(create.input.GlobalSecondaryIndexes).toEqual([
        {
          IndexName: 'gsi1',
          KeySchema: [{ AttributeName: 'g1pk', KeyType: 'HASH' }],
          Projection: { ProjectionType: 'ALL' },
          ProvisionedThroughput: { ReadCapacityUnits: 7, WriteCapacityUnits: 2 },
        },
      ]);
      expect(create.input.ProvisionedThroughput).toEqual({
        ReadCapacityUnits: 5,
        WriteCapacityUnits: 1,
      });
    });

    it('sends per-GSI OnDemandThroughput on CreateTable for an on-demand GlobalTable', async () => {

      await provider.create('OnDemand', RESOURCE_TYPE, {
        ...ON_DEMAND_TABLE_PROPS,
        TableName: 'od-table',
      });

      const create = mockSend.mock.calls[0]?.[0] as CreateTableCommand;
      expect(create.input.GlobalSecondaryIndexes?.[0]?.OnDemandThroughput).toEqual({
        MaxReadRequestUnits: 50,
        MaxWriteRequestUnits: 60,
      });
      expect(create.input.ProvisionedThroughput).toBeUndefined();
    });

    it('translates a cross-region replica GSI override on the replica-add UpdateTable', async () => {

      await provider.create('OnDemand', RESOURCE_TYPE, {
        ...ON_DEMAND_TABLE_PROPS,
        TableName: 'od-table',
        Replicas: [
          ...(ON_DEMAND_TABLE_PROPS['Replicas'] as unknown[]),
          {
            Region: 'eu-west-1',
            GlobalSecondaryIndexes: [
              { IndexName: 'gsi2', ReadOnDemandThroughputSettings: { MaxReadRequestUnits: 25 } },
            ],
          },
        ],
      });

      const replicaAdd = mockSend.mock.calls[2]?.[0] as UpdateTableCommand;
      expect(replicaAdd).toBeInstanceOf(UpdateTableCommand);
      expect(replicaAdd.input.ReplicaUpdates?.[0]?.Create?.GlobalSecondaryIndexes).toEqual([
        { IndexName: 'gsi2', OnDemandThroughputOverride: { MaxReadRequestUnits: 25 } },
      ]);
    });
  });

  describe('update()', () => {
    it('resets a REMOVED per-GSI on-demand limit with -1 instead of no-oping (issue #1423)', async () => {
      const previous = structuredClone(ON_DEMAND_TABLE_PROPS) as Record<string, unknown>;
      const next = structuredClone(ON_DEMAND_TABLE_PROPS) as Record<string, unknown>;
      delete (next['GlobalSecondaryIndexes'] as Record<string, unknown>[])[0]![
        'WriteOnDemandThroughputSettings'
      ];
      delete (
        (next['Replicas'] as Record<string, unknown>[])[0]!['GlobalSecondaryIndexes'] as Record<
          string,
          unknown
        >[]
      )[0]!['ReadOnDemandThroughputSettings'];

      await provider.update('OnDemand', 'od-table', RESOURCE_TYPE, next, previous);

      const gsiUpdates = mockSend.mock.calls
        .map((c) => c[0])
        .filter(
          (c): c is UpdateTableCommand =>
            c instanceof UpdateTableCommand &&
            (c.input.GlobalSecondaryIndexUpdates ?? []).some((u) => u.Update !== undefined)
        );
      expect(gsiUpdates).toHaveLength(1);
      expect(gsiUpdates[0]!.input.GlobalSecondaryIndexUpdates).toEqual([
        {
          Update: {
            IndexName: 'gsi2',
            OnDemandThroughput: { MaxReadRequestUnits: -1, MaxWriteRequestUnits: -1 },
          },
        },
      ]);
      // The dynamodb-globaltable integ test reads this exact log line.
      expect(debugSpy.mock.calls.map((c) => String(c[0]))).toContain(
        'Sending UpdateTable GlobalSecondaryIndexUpdates Update for index gsi2 on od-table'
      );
    });

    it('resets the DROPPED member while KEEPING the one still declared (partial removal)', async () => {
      const previous = structuredClone(ON_DEMAND_TABLE_PROPS) as Record<string, unknown>;
      const next = structuredClone(ON_DEMAND_TABLE_PROPS) as Record<string, unknown>;
      delete (next['GlobalSecondaryIndexes'] as Record<string, unknown>[])[0]![
        'WriteOnDemandThroughputSettings'
      ];

      await provider.update('OnDemand', 'od-table', RESOURCE_TYPE, next, previous);

      const gsiUpdates = mockSend.mock.calls
        .map((c) => c[0])
        .filter(
          (c): c is UpdateTableCommand =>
            c instanceof UpdateTableCommand &&
            (c.input.GlobalSecondaryIndexUpdates ?? []).some((u) => u.Update !== undefined)
        );
      expect(gsiUpdates).toHaveLength(1);
      expect(
        gsiUpdates[0]!.input.GlobalSecondaryIndexUpdates?.[0]?.Update?.OnDemandThroughput
      ).toEqual({ MaxReadRequestUnits: 50, MaxWriteRequestUnits: -1 });
    });

    it('resets ONLY the member that was actually set before', async () => {
      const previous = structuredClone(ON_DEMAND_TABLE_PROPS) as Record<string, unknown>;
      delete (
        (previous['Replicas'] as Record<string, unknown>[])[0]![
          'GlobalSecondaryIndexes'
        ] as Record<string, unknown>[]
      )[0]!['ReadOnDemandThroughputSettings'];
      const next = structuredClone(previous) as Record<string, unknown>;
      delete (next['GlobalSecondaryIndexes'] as Record<string, unknown>[])[0]![
        'WriteOnDemandThroughputSettings'
      ];

      await provider.update('OnDemand', 'od-table', RESOURCE_TYPE, next, previous);

      const gsiUpdates = mockSend.mock.calls
        .map((c) => c[0])
        .filter(
          (c): c is UpdateTableCommand =>
            c instanceof UpdateTableCommand &&
            (c.input.GlobalSecondaryIndexUpdates ?? []).some((u) => u.Update !== undefined)
        );
      expect(gsiUpdates[0]!.input.GlobalSecondaryIndexUpdates?.[0]?.Update?.OnDemandThroughput).toEqual(
        { MaxWriteRequestUnits: -1 }
      );
    });

    it('does NOT emit a reset when the index simply had no limits before', async () => {
      const previous = structuredClone(ON_DEMAND_TABLE_PROPS) as Record<string, unknown>;
      delete (previous['GlobalSecondaryIndexes'] as Record<string, unknown>[])[0]![
        'WriteOnDemandThroughputSettings'
      ];
      delete (
        (previous['Replicas'] as Record<string, unknown>[])[0]![
          'GlobalSecondaryIndexes'
        ] as Record<string, unknown>[]
      )[0]!['ReadOnDemandThroughputSettings'];
      const next = structuredClone(previous) as Record<string, unknown>;
      next['TableClass'] = 'STANDARD_INFREQUENT_ACCESS';

      await provider.update('OnDemand', 'od-table', RESOURCE_TYPE, next, previous);

      const resets = mockSend.mock.calls
        .map((c) => c[0])
        .filter(
          (c): c is UpdateTableCommand =>
            c instanceof UpdateTableCommand &&
            (c.input.GlobalSecondaryIndexUpdates ?? []).some(
              (u) => u.Update?.OnDemandThroughput !== undefined
            )
        );
      expect(resets).toHaveLength(0);
    });

    it('carries ProvisionedThroughput on a GSI Create action (added index)', async () => {

      const previous = { ...PROVISIONED_TABLE_PROPS, GlobalSecondaryIndexes: [] };
      await provider.update(
        'Prov',
        'prov-table',
        RESOURCE_TYPE,
        PROVISIONED_TABLE_PROPS,
        previous
      );

      const gsiCall = mockSend.mock.calls
        .map((c) => c[0])
        .find(
          (c): c is UpdateTableCommand =>
            c instanceof UpdateTableCommand && c.input.GlobalSecondaryIndexUpdates !== undefined
        );
      expect(gsiCall?.input.GlobalSecondaryIndexUpdates).toEqual([
        {
          Create: {
            IndexName: 'gsi1',
            KeySchema: [{ AttributeName: 'g1pk', KeyType: 'HASH' }],
            Projection: { ProjectionType: 'ALL' },
            ProvisionedThroughput: { ReadCapacityUnits: 7, WriteCapacityUnits: 2 },
          },
        },
      ]);
      // The integ test reads these exact log lines.
      const debugLines = debugSpy.mock.calls.map((c) => String(c[0]));
      expect(debugLines).toContain(
        'Sending UpdateTable GlobalSecondaryIndexUpdates Create for index gsi1 on prov-table'
      );
      debugSpy.mockClear();
      await provider.update('Prov', 'prov-table', RESOURCE_TYPE, previous, PROVISIONED_TABLE_PROPS);
      expect(debugSpy.mock.calls.map((c) => String(c[0]))).toContain(
        'Sending UpdateTable GlobalSecondaryIndexUpdates Delete for index gsi1 on prov-table'
      );
    });

    it('carries WarmThroughput on a GSI Create action, matching what create() sends', async () => {
      const next = structuredClone(PROVISIONED_TABLE_PROPS) as Record<string, unknown>;
      (next['GlobalSecondaryIndexes'] as Array<Record<string, unknown>>)[0]!['WarmThroughput'] = {
        ReadUnitsPerSecond: 12000,
        WriteUnitsPerSecond: 4000,
      };
      const previous = { ...PROVISIONED_TABLE_PROPS, GlobalSecondaryIndexes: [] };

      await provider.update('Prov', 'prov-table', RESOURCE_TYPE, next, previous);

      const gsiCall = mockSend.mock.calls
        .map((c) => c[0])
        .find(
          (c): c is UpdateTableCommand =>
            c instanceof UpdateTableCommand && c.input.GlobalSecondaryIndexUpdates !== undefined
        );
      expect(gsiCall?.input.GlobalSecondaryIndexUpdates?.[0]?.Create?.WarmThroughput).toEqual({
        ReadUnitsPerSecond: 12000,
        WriteUnitsPerSecond: 4000,
      });
    });

    it('carries ProvisionedThroughput on a GSI Update action when the per-replica read capacity changes', async () => {

      const next = structuredClone(PROVISIONED_TABLE_PROPS) as Record<string, unknown>;
      (
        (next['Replicas'] as Array<Record<string, unknown>>)[0]![
          'GlobalSecondaryIndexes'
        ] as Array<Record<string, unknown>>
      )[0]!['ReadProvisionedThroughputSettings'] = { ReadCapacityUnits: 15 };

      await provider.update('Prov', 'prov-table', RESOURCE_TYPE, next, PROVISIONED_TABLE_PROPS);

      const gsiCall = mockSend.mock.calls
        .map((c) => c[0])
        .find(
          (c): c is UpdateTableCommand =>
            c instanceof UpdateTableCommand && c.input.GlobalSecondaryIndexUpdates !== undefined
        );
      expect(gsiCall?.input.GlobalSecondaryIndexUpdates).toEqual([
        {
          Update: {
            IndexName: 'gsi1',
            ProvisionedThroughput: { ReadCapacityUnits: 15, WriteCapacityUnits: 2 },
          },
        },
      ]);
    });

    it('issues NO GSI UpdateTable for an auto-scaling-only edit DynamoDB cannot express', async () => {

      const next = structuredClone(PROVISIONED_TABLE_PROPS) as Record<string, unknown>;
      const gsi = (next['GlobalSecondaryIndexes'] as Array<Record<string, unknown>>)[0]!;
      (
        (gsi['WriteProvisionedThroughputSettings'] as Record<string, unknown>)[
          'WriteCapacityAutoScalingSettings'
        ] as Record<string, unknown>
      )['MaxCapacity'] = 30;

      await provider.update('Prov', 'prov-table', RESOURCE_TYPE, next, PROVISIONED_TABLE_PROPS);

      const gsiCalls = mockSend.mock.calls
        .map((c) => c[0])
        .filter(
          (c) => c instanceof UpdateTableCommand && c.input.GlobalSecondaryIndexUpdates !== undefined
        );
      expect(gsiCalls).toHaveLength(0);
    });

    it('on a rollback replay, warns and skips a modified GSI that yields no throughput at all, instead of sending an empty Update action', async () => {
      const previous = structuredClone(ON_DEMAND_TABLE_PROPS) as Record<string, unknown>;
      const prevGsi = (previous['GlobalSecondaryIndexes'] as Array<Record<string, unknown>>)[0]!;
      delete prevGsi['ReadOnDemandThroughputSettings'];
      delete prevGsi['WriteOnDemandThroughputSettings'];
      for (const replica of previous['Replicas'] as Array<Record<string, unknown>>) {
        for (const rGsi of (replica['GlobalSecondaryIndexes'] ?? []) as Array<
          Record<string, unknown>
        >) {
          delete rGsi['ReadOnDemandThroughputSettings'];
          delete rGsi['ReadProvisionedThroughputSettings'];
        }
      }

      const next = structuredClone(previous) as Record<string, unknown>;
      ((next['GlobalSecondaryIndexes'] as Array<Record<string, unknown>>)[0]! as Record<
        string,
        unknown
      >)['Projection'] = { ProjectionType: 'KEYS_ONLY' };

      // The template path refuses this shape before any call, so only a replay reaches the guard.
      await provider.update('OnDemand', 'ondemand-table', RESOURCE_TYPE, next, previous, {
        replayingState: true,
      });

      const gsiCalls = mockSend.mock.calls
        .map((c) => c[0])
        .filter(
          (c) => c instanceof UpdateTableCommand && c.input.GlobalSecondaryIndexUpdates !== undefined
        );
      expect(gsiCalls).toHaveLength(0);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('UpdateTable cannot express'));
    });

    it('takes the TABLE-level SeedCapacity in the flip call, not MinCapacity (issue #1435)', async () => {
      const next = structuredClone(PROVISIONED_TABLE_PROPS) as Record<string, unknown>;
      (next['WriteProvisionedThroughputSettings'] as Record<string, unknown>)[
        'WriteCapacityAutoScalingSettings'
      ] = { MinCapacity: 1, MaxCapacity: 10, SeedCapacity: 17 };
      const previous = { ...next, BillingMode: 'PAY_PER_REQUEST' };

      await provider.update('Prov', 'prov-table', RESOURCE_TYPE, next, previous);

      const flip = mockSend.mock.calls
        .map((c) => c[0])
        .find(
          (c): c is UpdateTableCommand =>
            c instanceof UpdateTableCommand && c.input.BillingMode !== undefined
        );
      expect(flip?.input.ProvisionedThroughput?.WriteCapacityUnits).toBe(17);
    });

    it('includes per-GSI ProvisionedThroughput in the PAY_PER_REQUEST -> PROVISIONED flip call', async () => {

      const previous: Record<string, unknown> = {
        ...PROVISIONED_TABLE_PROPS,
        BillingMode: 'PAY_PER_REQUEST',
      };

      await provider.update(
        'Prov',
        'prov-table',
        RESOURCE_TYPE,
        PROVISIONED_TABLE_PROPS,
        previous
      );

      const flip = mockSend.mock.calls
        .map((c) => c[0])
        .find(
          (c): c is UpdateTableCommand =>
            c instanceof UpdateTableCommand && c.input.BillingMode !== undefined
        );
      expect(flip?.input.GlobalSecondaryIndexUpdates).toEqual([
        {
          Update: {
            IndexName: 'gsi1',
            ProvisionedThroughput: { ReadCapacityUnits: 7, WriteCapacityUnits: 3 },
          },
        },
      ]);
      // The integ test reads this exact log line.
      expect(debugSpy.mock.calls.map((c) => String(c[0]))).toContain(
        'Sending UpdateTable GlobalSecondaryIndexUpdates Update for index gsi1 on prov-table (with the billing mode change)'
      );
      const standaloneGsiCalls = mockSend.mock.calls
        .map((c) => c[0])
        .filter(
          (c) =>
            c instanceof UpdateTableCommand &&
            c.input.GlobalSecondaryIndexUpdates !== undefined &&
            c.input.BillingMode === undefined
        );
      expect(standaloneGsiCalls).toHaveLength(0);
    });

    it('gives an index this deploy REMOVES throughput in the flip call, since its Delete is issued later', async () => {
      const doomed = {
        IndexName: 'gsiDoomed',
        KeySchema: [{ AttributeName: 'dpk', KeyType: 'HASH' }],
        Projection: { ProjectionType: 'ALL' },
        WriteProvisionedThroughputSettings: {
          WriteCapacityAutoScalingSettings: { MinCapacity: 2, MaxCapacity: 20, SeedCapacity: 9 },
        },
      };
      const previous = structuredClone(PROVISIONED_TABLE_PROPS) as Record<string, unknown>;
      previous['BillingMode'] = 'PAY_PER_REQUEST';
      (previous['GlobalSecondaryIndexes'] as unknown[]).push(doomed);
      (
        (previous['Replicas'] as Array<Record<string, unknown>>)[0]![
          'GlobalSecondaryIndexes'
        ] as unknown[]
      ).push({
        IndexName: 'gsiDoomed',
        ReadProvisionedThroughputSettings: { ReadCapacityUnits: 4 },
      });

      await provider.update('Prov', 'prov-table', RESOURCE_TYPE, PROVISIONED_TABLE_PROPS, previous);

      const flip = mockSend.mock.calls
        .map((c) => c[0])
        .find(
          (c): c is UpdateTableCommand =>
            c instanceof UpdateTableCommand && c.input.BillingMode !== undefined
        );
      // Not `arrayContaining`, which passes even if the surviving index is dropped; sorted because
      // order is irrelevant.
      const flipUpdates = [...(flip?.input.GlobalSecondaryIndexUpdates ?? [])].sort((a, b) =>
        (a.Update?.IndexName ?? '').localeCompare(b.Update?.IndexName ?? '')
      );
      expect(flipUpdates).toEqual([
        {
          Update: {
            IndexName: 'gsi1',
            ProvisionedThroughput: { ReadCapacityUnits: 7, WriteCapacityUnits: 3 },
          },
        },
        {
          Update: {
            IndexName: 'gsiDoomed',
            ProvisionedThroughput: { ReadCapacityUnits: 4, WriteCapacityUnits: 9 },
          },
        },
      ]);
      const deletes = mockSend.mock.calls
        .map((c) => c[0])
        .filter(
          (c): c is UpdateTableCommand =>
            c instanceof UpdateTableCommand &&
            (c.input.GlobalSecondaryIndexUpdates ?? []).some((u) => u.Delete !== undefined)
        );
      expect(deletes).toHaveLength(1);
      expect(deletes[0]!.input.GlobalSecondaryIndexUpdates).toEqual([
        { Delete: { IndexName: 'gsiDoomed' } },
      ]);
    });

    it('refuses the flip with a NAMED error on a non-array previous GlobalSecondaryIndexes', async () => {
      const previous = structuredClone(PROVISIONED_TABLE_PROPS) as Record<string, unknown>;
      previous['BillingMode'] = 'PAY_PER_REQUEST';
      previous['GlobalSecondaryIndexes'] = { 'Fn::If': ['UseGsi', [], []] };

      await expect(
        provider.update('Prov', 'prov-table', RESOURCE_TYPE, PROVISIONED_TABLE_PROPS, previous)
      ).rejects.toThrow(/Cannot flip .* to PROVISIONED while its GlobalSecondaryIndexes/);

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringMatching(/GlobalSecondaryIndexes must be an array/)
      );
    });

    it('carries a changed WarmThroughput in the PAY_PER_REQUEST -> PROVISIONED flip call', async () => {
      const previous = structuredClone(PROVISIONED_TABLE_PROPS) as Record<string, unknown>;
      previous['BillingMode'] = 'PAY_PER_REQUEST';
      (previous['GlobalSecondaryIndexes'] as Array<Record<string, unknown>>)[0]!['WarmThroughput'] =
        { ReadUnitsPerSecond: 12000, WriteUnitsPerSecond: 4000 };

      const next = structuredClone(PROVISIONED_TABLE_PROPS) as Record<string, unknown>;
      (next['GlobalSecondaryIndexes'] as Array<Record<string, unknown>>)[0]!['WarmThroughput'] = {
        ReadUnitsPerSecond: 24000,
        WriteUnitsPerSecond: 4000,
      };

      await provider.update('Prov', 'prov-table', RESOURCE_TYPE, next, previous);

      const flip = mockSend.mock.calls
        .map((c) => c[0])
        .find(
          (c): c is UpdateTableCommand =>
            c instanceof UpdateTableCommand && c.input.BillingMode !== undefined
        );
      expect(flip?.input.GlobalSecondaryIndexUpdates?.[0]?.Update?.WarmThroughput).toEqual({
        ReadUnitsPerSecond: 24000,
        WriteUnitsPerSecond: 4000,
      });
    });

    it('does not re-send an unchanged WarmThroughput on an unrelated capacity edit', async () => {
      const previous = structuredClone(PROVISIONED_TABLE_PROPS) as Record<string, unknown>;
      (previous['GlobalSecondaryIndexes'] as Array<Record<string, unknown>>)[0]!['WarmThroughput'] =
        { ReadUnitsPerSecond: 12000, WriteUnitsPerSecond: 4000 };
      const next = structuredClone(previous) as Record<string, unknown>;
      (
        (next['Replicas'] as Array<Record<string, unknown>>)[0]![
          'GlobalSecondaryIndexes'
        ] as Array<Record<string, unknown>>
      )[0]!['ReadProvisionedThroughputSettings'] = { ReadCapacityUnits: 19 };

      await provider.update('Prov', 'prov-table', RESOURCE_TYPE, next, previous);

      const gsiCall = mockSend.mock.calls
        .map((c) => c[0])
        .find(
          (c): c is UpdateTableCommand =>
            c instanceof UpdateTableCommand && c.input.GlobalSecondaryIndexUpdates !== undefined
        );
      expect(gsiCall?.input.GlobalSecondaryIndexUpdates?.[0]?.Update?.ProvisionedThroughput).toEqual(
        { ReadCapacityUnits: 19, WriteCapacityUnits: 2 }
      );
      expect(gsiCall?.input.GlobalSecondaryIndexUpdates?.[0]?.Update?.WarmThroughput).toBe(
        undefined
      );
    });

    it('still applies per-GSI on-demand limits when the BillingMode flips PROVISIONED -> PAY_PER_REQUEST', async () => {
      const next = structuredClone(PROVISIONED_TABLE_PROPS) as Record<string, unknown>;
      next['BillingMode'] = 'PAY_PER_REQUEST';
      const nextGsi = (next['GlobalSecondaryIndexes'] as Array<Record<string, unknown>>)[0]!;
      delete nextGsi['WriteProvisionedThroughputSettings'];
      nextGsi['WriteOnDemandThroughputSettings'] = { MaxWriteRequestUnits: 88 };
      for (const replica of next['Replicas'] as Array<Record<string, unknown>>) {
        for (const rGsi of (replica['GlobalSecondaryIndexes'] ?? []) as Array<
          Record<string, unknown>
        >) {
          delete rGsi['ReadProvisionedThroughputSettings'];
          rGsi['ReadOnDemandThroughputSettings'] = { MaxReadRequestUnits: 77 };
        }
      }

      await provider.update('Prov', 'prov-table', RESOURCE_TYPE, next, PROVISIONED_TABLE_PROPS);

      const gsiCall = mockSend.mock.calls
        .map((c) => c[0])
        .find(
          (c): c is UpdateTableCommand =>
            c instanceof UpdateTableCommand &&
            c.input.GlobalSecondaryIndexUpdates !== undefined &&
            c.input.BillingMode === undefined
        );
      expect(gsiCall?.input.GlobalSecondaryIndexUpdates).toEqual([
        {
          Update: {
            IndexName: 'gsi1',
            OnDemandThroughput: { MaxReadRequestUnits: 77, MaxWriteRequestUnits: 88 },
          },
        },
      ]);
      expect(gsiCall?.input.GlobalSecondaryIndexUpdates?.[0]?.Update?.ProvisionedThroughput).toBe(
        undefined
      );
    });

    it('does not emit the immutable-field warning when the BillingMode flipped PROVISIONED -> PAY_PER_REQUEST', async () => {
      const next = structuredClone(PROVISIONED_TABLE_PROPS) as Record<string, unknown>;
      next['BillingMode'] = 'PAY_PER_REQUEST';

      await provider.update('Prov', 'prov-table', RESOURCE_TYPE, next, PROVISIONED_TABLE_PROPS);

      expect(warnSpy).not.toHaveBeenCalledWith(
        expect.stringContaining('UpdateTable cannot express')
      );
    });

    it('translates the per-replica GSI override on a cross-region UpdateReplica', async () => {

      const euReplica = (override: number): Record<string, unknown> => ({
        Region: 'eu-west-1',
        GlobalSecondaryIndexes: [
          {
            IndexName: 'gsi2',
            ReadOnDemandThroughputSettings: { MaxReadRequestUnits: override },
          },
        ],
      });
      const previous: Record<string, unknown> = {
        ...ON_DEMAND_TABLE_PROPS,
        Replicas: [...(ON_DEMAND_TABLE_PROPS['Replicas'] as unknown[]), euReplica(25)],
      };
      const next: Record<string, unknown> = {
        ...ON_DEMAND_TABLE_PROPS,
        Replicas: [...(ON_DEMAND_TABLE_PROPS['Replicas'] as unknown[]), euReplica(35)],
      };

      await provider.update('OnDemand', 'od-table', RESOURCE_TYPE, next, previous);

      const replicaUpdate = mockSend.mock.calls
        .map((c) => c[0])
        .find(
          (c): c is UpdateTableCommand =>
            c instanceof UpdateTableCommand &&
            c.input.ReplicaUpdates?.[0]?.Update?.RegionName === 'eu-west-1'
        );
      expect(replicaUpdate?.input.ReplicaUpdates?.[0]?.Update?.GlobalSecondaryIndexes).toEqual([
        { IndexName: 'gsi2', OnDemandThroughputOverride: { MaxReadRequestUnits: 35 } },
      ]);
    });
  });

  describe('table-level on-demand ceiling reset (issue #1434)', () => {
    // The baseline is AWS's observed ceiling, so DescribeTable must report the two values
    // ON_DEMAND_TABLE_PROPS declares.
    beforeEach(() => {
      mockSend.mockResolvedValue({
        Table: {
          TableName: 'prov-table',
          TableArn: TABLE_ARN,
          TableId: 'tid-1',
          TableStatus: 'ACTIVE',
          Replicas: [{ RegionName: 'eu-west-1', ReplicaStatus: 'ACTIVE' }],
          OnDemandThroughput: { MaxReadRequestUnits: 100, MaxWriteRequestUnits: 200 },
        },
      });
    });

    const flatUpdate = (): UpdateTableCommand | undefined =>
      mockSend.mock.calls
        .map((c) => c[0])
        .find(
          (c): c is UpdateTableCommand =>
            c instanceof UpdateTableCommand &&
            c.input.GlobalSecondaryIndexUpdates === undefined &&
            c.input.ReplicaUpdates === undefined
        );

    it('resets a REMOVED table-level write ceiling with -1 instead of no-oping', async () => {
      const previous = structuredClone(ON_DEMAND_TABLE_PROPS) as Record<string, unknown>;
      const next = structuredClone(ON_DEMAND_TABLE_PROPS) as Record<string, unknown>;
      delete next['WriteOnDemandThroughputSettings'];

      await provider.update('OnDemand', 'od-table', RESOURCE_TYPE, next, previous);

      expect(flatUpdate()?.input.OnDemandThroughput).toEqual({ MaxWriteRequestUnits: -1 });
    });

    it('resets when the block survives but its member was dropped (partial removal)', async () => {
      const previous = structuredClone(ON_DEMAND_TABLE_PROPS) as Record<string, unknown>;
      const next = structuredClone(ON_DEMAND_TABLE_PROPS) as Record<string, unknown>;
      next['WriteOnDemandThroughputSettings'] = {};

      await provider.update('OnDemand', 'od-table', RESOURCE_TYPE, next, previous);

      expect(flatUpdate()?.input.OnDemandThroughput).toEqual({ MaxWriteRequestUnits: -1 });
    });

    it('sends the NEW value (never the sentinel) when the ceiling merely changed', async () => {
      const previous = structuredClone(ON_DEMAND_TABLE_PROPS) as Record<string, unknown>;
      const next = structuredClone(ON_DEMAND_TABLE_PROPS) as Record<string, unknown>;
      next['WriteOnDemandThroughputSettings'] = { MaxWriteRequestUnits: 500 };

      await provider.update('OnDemand', 'od-table', RESOURCE_TYPE, next, previous);

      expect(flatUpdate()?.input.OnDemandThroughput).toEqual({ MaxWriteRequestUnits: 500 });
    });

    it('coerces the stringly-typed CFn number rather than passing it through', async () => {
      const previous = structuredClone(ON_DEMAND_TABLE_PROPS) as Record<string, unknown>;
      const next = structuredClone(ON_DEMAND_TABLE_PROPS) as Record<string, unknown>;
      next['WriteOnDemandThroughputSettings'] = { MaxWriteRequestUnits: '500' };

      await provider.update('OnDemand', 'od-table', RESOURCE_TYPE, next, previous);

      expect(flatUpdate()?.input.OnDemandThroughput).toEqual({ MaxWriteRequestUnits: 500 });
    });

    it('does NOT reset a PRESENT-but-unresolvable value, and says why (issue #1444 A)', async () => {
      const previous = structuredClone(ON_DEMAND_TABLE_PROPS) as Record<string, unknown>;
      const next = structuredClone(ON_DEMAND_TABLE_PROPS) as Record<string, unknown>;
      next['WriteOnDemandThroughputSettings'] = {
        MaxWriteRequestUnits: { Ref: 'SomeUnresolvedParameter' },
      };

      await provider.update('OnDemand', 'od-table', RESOURCE_TYPE, next, previous);

      expect(flatUpdate()?.input.OnDemandThroughput?.MaxWriteRequestUnits).toBeUndefined();
      const warned = warnSpy.mock.calls.map((c) => String(c[0]));
      expect(
        warned.some(
          (m) => m.includes('MaxWriteRequestUnits') && m.includes('did not resolve to a number')
        )
      ).toBe(true);
    });

    it('does NOT reset on a PROVISIONED -> PROVISIONED drop (no flip, but no live ceiling either)', async () => {
      const previous = structuredClone(ON_DEMAND_TABLE_PROPS) as Record<string, unknown>;
      previous['BillingMode'] = 'PROVISIONED';
      const next = structuredClone(previous) as Record<string, unknown>;
      delete next['WriteOnDemandThroughputSettings'];

      await provider.update('OnDemand', 'od-table', RESOURCE_TYPE, next, previous);

      expect(flatUpdate()?.input.OnDemandThroughput).toBeUndefined();
    });

    it('does NOT reset while the billing mode is flipping to PROVISIONED', async () => {
      const previous = structuredClone(ON_DEMAND_TABLE_PROPS) as Record<string, unknown>;
      const next = structuredClone(ON_DEMAND_TABLE_PROPS) as Record<string, unknown>;
      delete next['WriteOnDemandThroughputSettings'];
      next['BillingMode'] = 'PROVISIONED';

      await provider.update('OnDemand', 'od-table', RESOURCE_TYPE, next, previous);

      expect(flatUpdate()?.input.OnDemandThroughput).toBeUndefined();
    });

    it('emits no on-demand field at all on a no-change redeploy', async () => {
      const previous = structuredClone(ON_DEMAND_TABLE_PROPS) as Record<string, unknown>;
      const next = structuredClone(ON_DEMAND_TABLE_PROPS) as Record<string, unknown>;

      await provider.update('OnDemand', 'od-table', RESOURCE_TYPE, next, previous);

      expect(flatUpdate()?.input.OnDemandThroughput).toBeUndefined();
    });
  });

  describe('per-GSI on-demand reset reads RAW key presence (issue #1440)', () => {
    const gsiUpdateAction = (): Record<string, unknown> | undefined => {
      const cmd = mockSend.mock.calls
        .map((c) => c[0])
        .find(
          (c): c is UpdateTableCommand =>
            c instanceof UpdateTableCommand &&
            (c.input.GlobalSecondaryIndexUpdates ?? []).some((u) => u.Update !== undefined)
        );
      return cmd?.input.GlobalSecondaryIndexUpdates?.[0]?.Update as
        | Record<string, unknown>
        | undefined;
    };

    it('does NOT reset the WRITE limit when the template sets an unresolved intrinsic', async () => {
      const previous = structuredClone(ON_DEMAND_TABLE_PROPS) as Record<string, unknown>;
      const next = structuredClone(ON_DEMAND_TABLE_PROPS) as Record<string, unknown>;
      (next['GlobalSecondaryIndexes'] as Record<string, unknown>[])[0]![
        'WriteOnDemandThroughputSettings'
      ] = { MaxWriteRequestUnits: { Ref: 'SomeUnresolvedParameter' } };

      await provider.update('OnDemand', 'od-table', RESOURCE_TYPE, next, previous);

      const onDemand = gsiUpdateAction()?.['OnDemandThroughput'] as
        | Record<string, unknown>
        | undefined;
      expect(onDemand?.['MaxWriteRequestUnits']).not.toBe(-1);
    });

    it('does NOT reset the READ limit when the replica entry sets an unresolved intrinsic', async () => {
      const previous = structuredClone(ON_DEMAND_TABLE_PROPS) as Record<string, unknown>;
      const next = structuredClone(ON_DEMAND_TABLE_PROPS) as Record<string, unknown>;
      (
        (next['Replicas'] as Record<string, unknown>[])[0]!['GlobalSecondaryIndexes'] as Record<
          string,
          unknown
        >[]
      )[0]!['ReadOnDemandThroughputSettings'] = {
        MaxReadRequestUnits: { Ref: 'SomeUnresolvedParameter' },
      };

      await provider.update('OnDemand', 'od-table', RESOURCE_TYPE, next, previous);

      const onDemand = gsiUpdateAction()?.['OnDemandThroughput'] as
        | Record<string, unknown>
        | undefined;
      expect(onDemand?.['MaxReadRequestUnits']).not.toBe(-1);
    });

    it('honors the GSI-level read spelling as a declaration (hand-authored fallback)', async () => {
      const previous = structuredClone(ON_DEMAND_TABLE_PROPS) as Record<string, unknown>;
      const next = structuredClone(ON_DEMAND_TABLE_PROPS) as Record<string, unknown>;
      delete (
        (next['Replicas'] as Record<string, unknown>[])[0]!['GlobalSecondaryIndexes'] as Record<
          string,
          unknown
        >[]
      )[0]!['ReadOnDemandThroughputSettings'];
      (next['GlobalSecondaryIndexes'] as Record<string, unknown>[])[0]![
        'ReadOnDemandThroughputSettings'
      ] = { MaxReadRequestUnits: { Ref: 'SomeUnresolvedParameter' } };

      await provider.update('OnDemand', 'od-table', RESOURCE_TYPE, next, previous);

      const onDemand = gsiUpdateAction()?.['OnDemandThroughput'] as
        | Record<string, unknown>
        | undefined;
      expect(onDemand?.['MaxReadRequestUnits']).not.toBe(-1);
    });

    it('WARNS that the limit was left unchanged, naming the member (not "recreate the index")', async () => {
      const previous = structuredClone(ON_DEMAND_TABLE_PROPS) as Record<string, unknown>;
      const next = structuredClone(ON_DEMAND_TABLE_PROPS) as Record<string, unknown>;
      (next['GlobalSecondaryIndexes'] as Record<string, unknown>[])[0]![
        'WriteOnDemandThroughputSettings'
      ] = { MaxWriteRequestUnits: { Ref: 'SomeUnresolvedParameter' } };

      await provider.update('OnDemand', 'od-table', RESOURCE_TYPE, next, previous);

      const warned = warnSpy.mock.calls.map((c) => String(c[0]));
      expect(
        warned.some(
          (m) => m.includes('MaxWriteRequestUnits') && m.includes('left unchanged')
        )
      ).toBe(true);
      expect(warned.some((m) => m.includes('unresolved intrinsic'))).toBe(true);
    });

    it('does NOT also print the misleading "recreate the index" advice', async () => {
      const previous = structuredClone(ON_DEMAND_TABLE_PROPS) as Record<string, unknown>;
      const next = structuredClone(ON_DEMAND_TABLE_PROPS) as Record<string, unknown>;
      delete (
        (next['Replicas'] as Record<string, unknown>[])[0]!['GlobalSecondaryIndexes'] as Record<
          string,
          unknown
        >[]
      )[0]!['ReadOnDemandThroughputSettings'];
      delete (
        (previous['Replicas'] as Record<string, unknown>[])[0]!['GlobalSecondaryIndexes'] as Record<
          string,
          unknown
        >[]
      )[0]!['ReadOnDemandThroughputSettings'];
      (next['GlobalSecondaryIndexes'] as Record<string, unknown>[])[0]![
        'WriteOnDemandThroughputSettings'
      ] = { MaxWriteRequestUnits: { Ref: 'SomeUnresolvedParameter' } };

      await provider.update('OnDemand', 'od-table', RESOURCE_TYPE, next, previous);

      const warned = warnSpy.mock.calls.map((c) => String(c[0]));
      expect(warned.some((m) => m.includes('left unchanged'))).toBe(true);
      expect(warned.some((m) => m.includes('Recreate the index under a new name'))).toBe(false);
    });

    it('MERGES an explicit SDK-shaped OnDemandThroughput with the derived spellings (issue #1428)', async () => {
      const previous = structuredClone(ON_DEMAND_TABLE_PROPS) as Record<string, unknown>;
      const next = structuredClone(ON_DEMAND_TABLE_PROPS) as Record<string, unknown>;
      const gsi = (next['GlobalSecondaryIndexes'] as Record<string, unknown>[])[0]!;
      gsi['OnDemandThroughput'] = { MaxReadRequestUnits: 41 };

      await provider.update('OnDemand', 'od-table', RESOURCE_TYPE, next, previous);

      const onDemand = gsiUpdateAction()?.['OnDemandThroughput'] as
        | Record<string, unknown>
        | undefined;
      expect(onDemand?.['MaxReadRequestUnits']).toBe(41);
      expect(onDemand?.['MaxWriteRequestUnits']).toBe(60);
    });

    it('treats a BLOCK-level unresolved intrinsic as declared, not as a removal', async () => {
      const previous = structuredClone(ON_DEMAND_TABLE_PROPS) as Record<string, unknown>;
      const next = structuredClone(ON_DEMAND_TABLE_PROPS) as Record<string, unknown>;
      (next['GlobalSecondaryIndexes'] as Record<string, unknown>[])[0]![
        'WriteOnDemandThroughputSettings'
      ] = { 'Fn::If': ['SomeCondition', { MaxWriteRequestUnits: 60 }, { Ref: 'AWS::NoValue' }] };

      await provider.update('OnDemand', 'od-table', RESOURCE_TYPE, next, previous);

      const onDemand = gsiUpdateAction()?.['OnDemandThroughput'] as
        | Record<string, unknown>
        | undefined;
      expect(onDemand?.['MaxWriteRequestUnits']).not.toBe(-1);
    });

    it('does not treat a REAL block that merely lacks the member as an intrinsic', async () => {
      const previous = structuredClone(ON_DEMAND_TABLE_PROPS) as Record<string, unknown>;
      const next = structuredClone(ON_DEMAND_TABLE_PROPS) as Record<string, unknown>;
      (next['GlobalSecondaryIndexes'] as Record<string, unknown>[])[0]![
        'WriteOnDemandThroughputSettings'
      ] = {};

      await provider.update('OnDemand', 'od-table', RESOURCE_TYPE, next, previous);

      const onDemand = gsiUpdateAction()?.['OnDemandThroughput'] as
        | Record<string, unknown>
        | undefined;
      expect(onDemand?.['MaxWriteRequestUnits']).toBe(-1);
    });

    it('STILL resets a genuinely removed member (the #1423 behavior is intact)', async () => {
      const previous = structuredClone(ON_DEMAND_TABLE_PROPS) as Record<string, unknown>;
      const next = structuredClone(ON_DEMAND_TABLE_PROPS) as Record<string, unknown>;
      delete (next['GlobalSecondaryIndexes'] as Record<string, unknown>[])[0]![
        'WriteOnDemandThroughputSettings'
      ];

      await provider.update('OnDemand', 'od-table', RESOURCE_TYPE, next, previous);

      const onDemand = gsiUpdateAction()?.['OnDemandThroughput'] as
        | Record<string, unknown>
        | undefined;
      expect(onDemand?.['MaxWriteRequestUnits']).toBe(-1);
    });
  });
});

describe('GSI modify check ignores object key order (issue #3775)', () => {
  let provider: DynamoDBGlobalTableProvider;

  beforeEach(() => {
    mockSend.mockReset();
    mockAutoScalingSend.mockReset();
    warnSpy.mockReset();
    mockAutoScalingSend.mockResolvedValue({ ScalableTargets: [], ScalingPolicies: [] });
    mockSend.mockResolvedValue({
      Table: {
        TableName: 'od-table',
        TableArn: TABLE_ARN,
        TableStatus: 'ACTIVE',
        BillingModeSummary: { BillingMode: 'PAY_PER_REQUEST' },
      },
    });
    provider = new DynamoDBGlobalTableProvider();
  });

  const withProjection = (projection: Record<string, unknown>): Record<string, unknown> => {
    const props = structuredClone(ON_DEMAND_TABLE_PROPS);
    (props['GlobalSecondaryIndexes'] as Record<string, unknown>[])[0]!['Projection'] = projection;
    return props;
  };
  // Key order matters here: `aws-cdk-lib` renders NonKeyAttributes first, an SDK readback renders
  // ProjectionType first.
  const TEMPLATE_ORDER = { NonKeyAttributes: ['a', 'b'], ProjectionType: 'INCLUDE' };
  const READBACK_ORDER = { ProjectionType: 'INCLUDE', NonKeyAttributes: ['a', 'b'] };

  const gsiUpdates = (): unknown[] =>
    mockSend.mock.calls
      .map((c) => c[0])
      .filter((c): c is UpdateTableCommand => c instanceof UpdateTableCommand)
      .flatMap((c) => c.input.GlobalSecondaryIndexUpdates ?? []);

  it('sends no GSI Update for an unchanged INCLUDE index whose Projection differs only in key order', async () => {
    await provider.update(
      'OnDemand',
      'od-table',
      RESOURCE_TYPE,
      withProjection(READBACK_ORDER),
      withProjection(TEMPLATE_ORDER),
      { desiredFromAwsReadback: true }
    );

    expect(gsiUpdates()).toEqual([]);
  });

  it('does not advise recreating an unchanged INCLUDE index with no on-demand ceiling', async () => {
    // No ceilings: a misclassified index then has nothing to send and reaches the "Recreate the
    // index" warning.
    const withoutCeilings = (projection: Record<string, unknown>): Record<string, unknown> => {
      const props = withProjection(projection);
      delete (props['GlobalSecondaryIndexes'] as Record<string, unknown>[])[0]![
        'WriteOnDemandThroughputSettings'
      ];
      delete (props['Replicas'] as Record<string, unknown>[])[0]!['GlobalSecondaryIndexes'];
      return props;
    };

    await provider.update(
      'OnDemand',
      'od-table',
      RESOURCE_TYPE,
      withoutCeilings(READBACK_ORDER),
      withoutCeilings(TEMPLATE_ORDER),
      { desiredFromAwsReadback: true }
    );

    const warned = warnSpy.mock.calls.map((c) => String(c[0]));
    expect(warned.some((m) => m.includes('Recreate the index under a new name'))).toBe(false);
    expect(gsiUpdates()).toEqual([]);
  });

  it('still classifies a real Projection change as modified (NonKeyAttributes differ)', async () => {
    await provider.update(
      'OnDemand',
      'od-table',
      RESOURCE_TYPE,
      withProjection({ ProjectionType: 'INCLUDE', NonKeyAttributes: ['a', 'c'] }),
      withProjection(TEMPLATE_ORDER),
      { desiredFromAwsReadback: true }
    );

    expect(gsiUpdates()).toEqual([
      expect.objectContaining({ Update: expect.objectContaining({ IndexName: 'gsi2' }) }),
    ]);
  });
});
