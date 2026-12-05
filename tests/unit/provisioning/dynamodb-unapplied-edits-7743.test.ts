import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  CreateTableCommand,
  TagResourceCommand,
  UpdateTableCommand,
  UpdateTimeToLiveCommand,
} from '@aws-sdk/client-dynamodb';

/**
 * go-to-k/cdkd#7743 / #7744. Measured against CloudFormation (us-east-1,
 * 2026-12-05):
 *
 * - a same-named GSI whose `Projection` (or `KeySchema`) changes: CFn fails
 *   "Cannot update a GSI's KeySchema or Projection"; cdkd warned, sent
 *   nothing and reported success;
 * - `TimeToLiveSpecification` `Enabled: true` with no `AttributeName`: CFn
 *   fails it on a GlobalTable create, a Table create and a Table / GlobalTable
 *   update; cdkd sent nothing and reported success;
 * - AWS answers a re-enable of the SAME attribute "TimeToLive is already
 *   enabled" (a different one: "active on a different AttributeName");
 * - GlobalTable `SSESpecification.SSEType` dropped beside a kept replica key:
 *   CFn keeps KMS; cdkd sent the key without `SSEType`, which DynamoDB
 *   refuses ("SSEType KMS is required if KMSMasterKeyId is specified").
 */

const { mockSend, warnSpy } = vi.hoisted(() => ({ mockSend: vi.fn(), warnSpy: vi.fn() }));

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
      send: vi.fn().mockResolvedValue({ ScalableTargets: [], ScalingPolicies: [] }),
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
import {
  gsiImmutableChangeNames,
  gsiImmutableMembersChanged,
} from '../../../src/provisioning/providers/dynamodb-globaltable/gsi-diff.js';
import {
  isTtlAlreadyEnabled,
  ttlEnableWithoutNameRefusal,
} from '../../../src/provisioning/dynamodb-ttl.js';

const GT = 'AWS::DynamoDB::GlobalTable';
const TB = 'AWS::DynamoDB::Table';
const KEY = 'arn:aws:kms:us-east-1:123456789012:key/11111111-2222-3333-4444-555555555555';

function gtProps(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    TableName: 'gt',
    AttributeDefinitions: [
      { AttributeName: 'pk', AttributeType: 'S' },
      { AttributeName: 'gpk', AttributeType: 'S' },
    ],
    KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
    BillingMode: 'PAY_PER_REQUEST',
    Replicas: [{ Region: 'us-east-1' }],
    GlobalSecondaryIndexes: [
      {
        IndexName: 'g1',
        KeySchema: [{ AttributeName: 'gpk', KeyType: 'HASH' }],
        Projection: { ProjectionType: 'INCLUDE', NonKeyAttributes: ['a', 'b'] },
      },
    ],
    ...extra,
  };
}

function withProjection(props: Record<string, unknown>, projection: unknown): Record<string, unknown> {
  const next = structuredClone(props);
  (next['GlobalSecondaryIndexes'] as Array<Record<string, unknown>>)[0]!['Projection'] = projection;
  return next;
}

const sent = <T>(ctor: new (...args: never[]) => T): T[] =>
  mockSend.mock.calls.map((c) => c[0] as unknown).filter((c): c is T => c instanceof ctor);

beforeEach(() => {
  mockSend.mockReset();
  warnSpy.mockReset();
  mockSend.mockResolvedValue({
    Table: {
      TableName: 'gt',
      TableArn: 'arn:aws:dynamodb:us-east-1:123456789012:table/gt',
      TableStatus: 'ACTIVE',
      SSEDescription: { Status: 'ENABLED', SSEType: 'KMS', KMSMasterKeyArn: KEY },
    },
    TimeToLiveDescription: { TimeToLiveStatus: 'ENABLED', AttributeName: 'ttl' },
  });
});

describe('GSI KeySchema / Projection change (go-to-k/cdkd#7743)', () => {
  it('refuses a NonKeyAttributes removal before any call, naming the remedy', async () => {
    const previous = gtProps();
    const desired = withProjection(previous, { ProjectionType: 'INCLUDE', NonKeyAttributes: ['a'] });
    await expect(
      new DynamoDBGlobalTableProvider().update('T', 'gt', GT, desired, previous)
    ).rejects.toThrow(/GlobalSecondaryIndexes g1: KeySchema or Projection changed.*Rename the index/);
    // One read of the live index (the #7743 heal check), and no write.
    expect(mockSend.mock.calls.map((c) => (c[0] as object).constructor.name)).toEqual([
      'DescribeTableCommand',
    ]);
  });

  it('refuses a KeySchema change of a same-named index too', async () => {
    const previous = gtProps();
    const desired = structuredClone(previous);
    (desired['GlobalSecondaryIndexes'] as Array<Record<string, unknown>>)[0]!['KeySchema'] = [
      { AttributeName: 'pk', KeyType: 'HASH' },
    ];
    await expect(
      new DynamoDBGlobalTableProvider().update('T', 'gt', GT, desired, previous)
    ).rejects.toThrow(/KeySchema or Projection changed/);
    expect(mockSend.mock.calls.map((c) => (c[0] as object).constructor.name)).toEqual([
      'DescribeTableCommand',
    ]);
  });

  it('does not refuse a NonKeyAttributes reorder (the schema declares insertionOrder: false)', async () => {
    const previous = gtProps();
    const desired = withProjection(previous, { NonKeyAttributes: ['b', 'a'], ProjectionType: 'INCLUDE' });
    await new DynamoDBGlobalTableProvider().update('T', 'gt', GT, desired, previous);
    expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('UpdateTable cannot express'));
  });

  it('on a rollback replay or a drift revert, warns and sends no index call', async () => {
    const previous = gtProps();
    const desired = withProjection(previous, { ProjectionType: 'KEYS_ONLY' });
    for (const context of [{ replayingState: true }, { desiredFromAwsReadback: true }]) {
      mockSend.mockClear();
      warnSpy.mockClear();
      await new DynamoDBGlobalTableProvider().update('T', 'gt', GT, desired, previous, context);
      expect(
        sent(UpdateTableCommand).filter((c) => c.input.GlobalSecondaryIndexUpdates !== undefined)
      ).toHaveLength(0);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('UpdateTable cannot express'));
    }
  });

  it('heals a record an older cdkd wrote: restoring the shape AWS kept is neither refused nor warned', async () => {
    const live = gtProps();
    const staleRecord = withProjection(live, { ProjectionType: 'INCLUDE', NonKeyAttributes: ['a'] });
    mockSend.mockResolvedValue({
      Table: {
        TableName: 'gt',
        TableStatus: 'ACTIVE',
        GlobalSecondaryIndexes: [
          {
            IndexName: 'g1',
            IndexStatus: 'ACTIVE',
            KeySchema: [{ AttributeName: 'gpk', KeyType: 'HASH' }],
            Projection: { ProjectionType: 'INCLUDE', NonKeyAttributes: ['b', 'a'] },
          },
        ],
      },
    });
    await new DynamoDBGlobalTableProvider().update('T', 'gt', GT, live, staleRecord);
    expect(
      sent(UpdateTableCommand).filter((c) => c.input.GlobalSecondaryIndexUpdates !== undefined)
    ).toHaveLength(0);
    expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('UpdateTable cannot express'));
  });

  it('keeps the refusal when the live table cannot be read', async () => {
    const previous = gtProps();
    const desired = withProjection(previous, { ProjectionType: 'KEYS_ONLY' });
    mockSend.mockRejectedValue(Object.assign(new Error('denied'), { name: 'AccessDeniedException' }));
    await expect(
      new DynamoDBGlobalTableProvider().update('T', 'gt', GT, desired, previous)
    ).rejects.toThrow(/KeySchema or Projection changed/);
  });

  const liveWithG1 = (projection: unknown) => ({
    Table: {
      TableName: 'gt',
      TableStatus: 'ACTIVE',
      GlobalSecondaryIndexes: [
        {
          IndexName: 'g1',
          IndexStatus: 'ACTIVE',
          KeySchema: [{ AttributeName: 'gpk', KeyType: 'HASH' }],
          Projection: projection,
        },
      ],
    },
  });

  it('refuses when AWS lists the index in the OLD shape the template still changes', async () => {
    const previous = gtProps();
    const desired = withProjection(previous, { ProjectionType: 'INCLUDE', NonKeyAttributes: ['a'] });
    mockSend.mockResolvedValue(
      liveWithG1({ ProjectionType: 'INCLUDE', NonKeyAttributes: ['a', 'b'] })
    );
    await expect(
      new DynamoDBGlobalTableProvider().update('T', 'gt', GT, desired, previous)
    ).rejects.toThrow(/GlobalSecondaryIndexes g1: KeySchema or Projection changed/);
    expect(sent(UpdateTableCommand)).toHaveLength(0);
  });

  it('names an unreadable live read in the refusal, still failing closed', async () => {
    const previous = gtProps();
    const desired = withProjection(previous, { ProjectionType: 'KEYS_ONLY' });
    mockSend.mockRejectedValue(
      Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' })
    );
    await expect(
      new DynamoDBGlobalTableProvider().update('T', 'gt', GT, desired, previous)
    ).rejects.toThrow(/KeySchema or Projection changed.*\(live indexes unreadable: .+\)/);
  });

  it('on a rollback replay against a live index still in the previous shape, warns and sends no index call', async () => {
    const previous = gtProps();
    const desired = withProjection(previous, { ProjectionType: 'KEYS_ONLY' });
    mockSend.mockResolvedValue(
      liveWithG1({ ProjectionType: 'INCLUDE', NonKeyAttributes: ['a', 'b'] })
    );
    await new DynamoDBGlobalTableProvider().update('T', 'gt', GT, desired, previous, {
      replayingState: true,
    });
    expect(
      sent(UpdateTableCommand).filter((c) => c.input.GlobalSecondaryIndexUpdates !== undefined)
    ).toHaveLength(0);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('UpdateTable cannot express'));
  });

  it('on a replay, still sends a same-index throughput change and warns about the shape change', async () => {
    const previous = gtProps();
    const desired = withProjection(previous, { ProjectionType: 'KEYS_ONLY' });
    (desired['GlobalSecondaryIndexes'] as Array<Record<string, unknown>>)[0]![
      'WriteOnDemandThroughputSettings'
    ] = { MaxWriteRequestUnits: 77 };
    await new DynamoDBGlobalTableProvider().update('T', 'gt', GT, desired, previous, {
      replayingState: true,
    });
    const indexUpdates = sent(UpdateTableCommand).flatMap((c) => c.input.GlobalSecondaryIndexUpdates ?? []);
    expect(indexUpdates).toEqual([
      { Update: { IndexName: 'g1', OnDemandThroughput: { MaxWriteRequestUnits: 77 } } },
    ]);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('UpdateTable cannot express'));
  });

  it('compares by name, order-free on NonKeyAttributes, and ignores unusable sides', () => {
    const p = { IndexName: 'x', KeySchema: [{ AttributeName: 'k', KeyType: 'HASH' }], Projection: { ProjectionType: 'INCLUDE', NonKeyAttributes: ['a', 'b'] } };
    expect(gsiImmutableMembersChanged(p, { ...p, Projection: { ProjectionType: 'INCLUDE', NonKeyAttributes: ['b', 'a'] } })).toBe(false);
    expect(gsiImmutableMembersChanged(p, { ...p, Projection: { ProjectionType: 'INCLUDE', NonKeyAttributes: ['a'] } })).toBe(true);
    expect(gsiImmutableMembersChanged({ ...p, Projection: { ProjectionType: 'ALL', NonKeyAttributes: [] } }, { ...p, Projection: { ProjectionType: 'ALL' } })).toBe(false);
    expect(gsiImmutableChangeNames([p], [{ ...p, IndexName: 'y', Projection: { ProjectionType: 'ALL' } }])).toEqual([]);
    expect(gsiImmutableChangeNames('junk', [p])).toEqual([]);
    expect(gsiImmutableChangeNames([p], [{ ...p, Projection: { ProjectionType: 'ALL' } }])).toEqual(['x']);
  });
});

describe('TimeToLive enabled without AttributeName (go-to-k/cdkd#7743)', () => {
  const ttlNamed = { TimeToLiveSpecification: { Enabled: true, AttributeName: 'ttl' } };
  const ttlNameless = { TimeToLiveSpecification: { Enabled: true } };

  it('GlobalTable update refuses the AttributeName removal before any call', async () => {
    await expect(
      new DynamoDBGlobalTableProvider().update('T', 'gt', GT, gtProps(ttlNameless), gtProps(ttlNamed))
    ).rejects.toThrow(/TimeToLiveSpecification enables TimeToLive without an AttributeName/);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('GlobalTable update with an unchanged name-less TTL (an older record) is not refused and sends the other change', async () => {
    const tagged = (value: string) =>
      gtProps({
        ...ttlNameless,
        Replicas: [{ Region: 'us-east-1', Tags: [{ Key: 'k', Value: value }] }],
      });
    await new DynamoDBGlobalTableProvider().update('T', 'gt', GT, tagged('2'), tagged('1'));
    expect(sent(UpdateTimeToLiveCommand)).toHaveLength(0);
    expect(sent(TagResourceCommand)).toHaveLength(1);
  });

  it('GlobalTable update on a replay warns and sends no TTL call', async () => {
    await new DynamoDBGlobalTableProvider().update('T', 'gt', GT, gtProps(ttlNameless), gtProps(ttlNamed), {
      replayingState: true,
    });
    expect(sent(UpdateTimeToLiveCommand)).toHaveLength(0);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('TimeToLive was left as it is'));
  });

  it('GlobalTable update on a drift revert warns and sends no TTL call', async () => {
    await new DynamoDBGlobalTableProvider().update('T', 'gt', GT, gtProps(ttlNameless), gtProps(ttlNamed), {
      desiredFromAwsReadback: true,
    });
    expect(sent(UpdateTimeToLiveCommand)).toHaveLength(0);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('TimeToLive was left as it is'));
  });

  it('GlobalTable create on a state replay warns and creates the table without TTL', async () => {
    await new DynamoDBGlobalTableProvider().create('T', GT, gtProps(ttlNameless), { replayingState: true });
    expect(sent(CreateTableCommand)).toHaveLength(1);
    expect(sent(UpdateTimeToLiveCommand)).toHaveLength(0);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('The table is created without TimeToLive'));
  });

  it('GlobalTable does not treat "already enabled" as success for a DISABLE', async () => {
    mockSend.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof UpdateTimeToLiveCommand) {
        throw Object.assign(new Error('TimeToLive is already enabled'), { name: 'ValidationException' });
      }
      return { Table: { TableName: 'gt', TableStatus: 'ACTIVE' } };
    });
    await expect(
      new DynamoDBGlobalTableProvider().update(
        'T',
        'gt',
        GT,
        gtProps({ TimeToLiveSpecification: { Enabled: false } }),
        gtProps(ttlNamed)
      )
    ).rejects.toThrow(/already enabled/);
  });

  it('GlobalTable create refuses before CreateTable', async () => {
    await expect(new DynamoDBGlobalTableProvider().create('T', GT, gtProps(ttlNameless))).rejects.toThrow(
      /without an AttributeName.*Nothing was created/
    );
    expect(sent(CreateTableCommand)).toHaveLength(0);
  });

  it('GlobalTable re-adding the attribute AWS still has enabled succeeds (a record an older cdkd wrote)', async () => {
    mockSend.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof UpdateTimeToLiveCommand) {
        throw Object.assign(new Error('TimeToLive is already enabled'), { name: 'ValidationException' });
      }
      return { Table: { TableName: 'gt', TableStatus: 'ACTIVE' } };
    });
    await expect(
      new DynamoDBGlobalTableProvider().update('T', 'gt', GT, gtProps(ttlNamed), gtProps(ttlNameless))
    ).resolves.toMatchObject({ physicalId: 'gt' });
    expect(sent(UpdateTimeToLiveCommand)).toHaveLength(1);
  });

  const tbProps = (extra: Record<string, unknown>): Record<string, unknown> => ({
    TableName: 'tb',
    AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
    KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
    BillingMode: 'PAY_PER_REQUEST',
    ...extra,
  });

  it('Table update refuses the AttributeName removal before any call', async () => {
    await expect(
      new DynamoDBTableProvider().update('T', 'tb', TB, tbProps(ttlNameless), tbProps(ttlNamed))
    ).rejects.toThrow(/AWS::DynamoDB::Table T TimeToLiveSpecification enables TimeToLive without/);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('Table update with an unchanged name-less TTL (an older record) is not refused and sends the other change', async () => {
    const tagged = (value: string) =>
      tbProps({ ...ttlNameless, Tags: [{ Key: 'k', Value: value }] });
    await new DynamoDBTableProvider().update('T', 'tb', TB, tagged('2'), tagged('1'));
    expect(sent(UpdateTimeToLiveCommand)).toHaveLength(0);
    expect(sent(TagResourceCommand)).toHaveLength(1);
  });

  it('Table re-adding the attribute AWS still has enabled succeeds (a record an older cdkd wrote)', async () => {
    mockSend.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof UpdateTimeToLiveCommand) {
        throw Object.assign(new Error('TimeToLive is already enabled'), { name: 'ValidationException' });
      }
      return { Table: { TableName: 'tb', TableStatus: 'ACTIVE' } };
    });
    await expect(
      new DynamoDBTableProvider().update('T', 'tb', TB, tbProps(ttlNamed), tbProps(ttlNameless))
    ).resolves.toMatchObject({ physicalId: 'tb' });
    expect(sent(UpdateTimeToLiveCommand)).toHaveLength(1);
  });

  it('Table update on a replay or a drift revert warns and sends no TTL call', async () => {
    for (const context of [{ replayingState: true }, { desiredFromAwsReadback: true }]) {
      mockSend.mockClear();
      warnSpy.mockClear();
      await new DynamoDBTableProvider().update('T', 'tb', TB, tbProps(ttlNameless), tbProps(ttlNamed), context);
      expect(sent(UpdateTimeToLiveCommand)).toHaveLength(0);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('TimeToLive was left as it is'));
    }
  });

  it('Table create on a state replay warns and creates the table without TTL', async () => {
    await new DynamoDBTableProvider().create('T', TB, tbProps(ttlNameless), { replayingState: true });
    expect(sent(CreateTableCommand)).toHaveLength(1);
    expect(sent(UpdateTimeToLiveCommand)).toHaveLength(0);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('The table is created without TimeToLive'));
  });

  it('Table does not treat "already enabled" as success for a DISABLE', async () => {
    mockSend.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof UpdateTimeToLiveCommand) {
        throw Object.assign(new Error('TimeToLive is already enabled'), { name: 'ValidationException' });
      }
      return { Table: { TableName: 'tb', TableStatus: 'ACTIVE' } };
    });
    await expect(
      new DynamoDBTableProvider().update(
        'T',
        'tb',
        TB,
        tbProps({ TimeToLiveSpecification: { Enabled: false } }),
        tbProps(ttlNamed)
      )
    ).rejects.toThrow(/already enabled/);
  });

  it('Table create refuses before CreateTable', async () => {
    await expect(new DynamoDBTableProvider().create('T', TB, tbProps(ttlNameless))).rejects.toThrow(
      /without an AttributeName.*Nothing was created/
    );
    expect(sent(CreateTableCommand)).toHaveLength(0);
  });

  it('the shared predicates', () => {
    expect(ttlEnableWithoutNameRefusal({ Enabled: true }, 'P')).toMatch(/^P enables TimeToLive/);
    expect(ttlEnableWithoutNameRefusal({ Enabled: 'true', AttributeName: '' }, 'P')).toBeDefined();
    expect(ttlEnableWithoutNameRefusal({ Enabled: false }, 'P')).toBeUndefined();
    expect(ttlEnableWithoutNameRefusal({ Enabled: true, AttributeName: 'x' }, 'P')).toBeUndefined();
    expect(ttlEnableWithoutNameRefusal(undefined, 'P')).toBeUndefined();
    expect(isTtlAlreadyEnabled('TimeToLive is already enabled')).toBe(true);
    expect(
      isTtlAlreadyEnabled('TimeToLive is active on a different AttributeName: current AttributeName is ttl')
    ).toBe(false);
  });
});

describe('GlobalTable SSEType dropped beside a kept key (go-to-k/cdkd#7744)', () => {
  const sse = (block: Record<string, unknown>): Record<string, unknown> =>
    gtProps({
      SSESpecification: block,
      Replicas: [{ Region: 'us-east-1', SSESpecification: { KMSMasterKeyId: KEY } }],
    });

  it('sends no SSE call, as CloudFormation keeps the key', async () => {
    await new DynamoDBGlobalTableProvider().update(
      'T',
      'gt',
      GT,
      sse({ SSEEnabled: true }),
      sse({ SSEEnabled: true, SSEType: 'KMS' })
    );
    expect(sent(UpdateTableCommand).filter((c) => c.input.SSESpecification !== undefined)).toHaveLength(0);
  });

  it('sends a key change made beside the SSEType drop with SSEType KMS, as CloudFormation does', async () => {
    const OTHER = KEY.replace('11111111', '99999999');
    const desired = gtProps({
      SSESpecification: { SSEEnabled: true },
      Replicas: [{ Region: 'us-east-1', SSESpecification: { KMSMasterKeyId: OTHER } }],
    });
    await new DynamoDBGlobalTableProvider().update('T', 'gt', GT, desired, sse({ SSEEnabled: true, SSEType: 'KMS' }));
    expect(
      sent(UpdateTableCommand)
        .map((c) => c.input.SSESpecification)
        .filter((s) => s !== undefined)
    ).toEqual([{ Enabled: true, SSEType: 'KMS', KMSMasterKeyId: OTHER }]);
  });

  it('sends an SSE block added where none was recorded', async () => {
    const previous = gtProps({ Replicas: [{ Region: 'us-east-1', SSESpecification: { KMSMasterKeyId: KEY } }] });
    await new DynamoDBGlobalTableProvider().update('T', 'gt', GT, sse({ SSEEnabled: true }), previous);
    expect(
      sent(UpdateTableCommand)
        .map((c) => c.input.SSESpecification)
        .filter((s) => s !== undefined)
    ).toEqual([{ Enabled: true, SSEType: 'KMS', KMSMasterKeyId: KEY }]);
  });

  it('still sends a real change (encryption turned off)', async () => {
    await new DynamoDBGlobalTableProvider().update(
      'T',
      'gt',
      GT,
      sse({ SSEEnabled: false }),
      sse({ SSEEnabled: true, SSEType: 'KMS' })
    );
    expect(
      sent(UpdateTableCommand)
        .map((c) => c.input.SSESpecification)
        .filter((s) => s !== undefined)
    ).toEqual([expect.objectContaining({ Enabled: false })]);
  });
});
