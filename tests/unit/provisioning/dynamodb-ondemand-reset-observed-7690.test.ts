import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import { DescribeTableCommand } from '@aws-sdk/client-dynamodb';

const mockSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    dynamoDB: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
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
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

import { DynamoDBTableProvider } from '../../../src/provisioning/providers/dynamodb-table-provider.js';
import { DynamoDBGlobalTableProvider } from '../../../src/provisioning/providers/dynamodb-globaltable-provider.js';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';

/**
 * go-to-k/cdkd#7690: after an `OnDemandThroughput` member was removed, the
 * post-deploy capture recorded the `-1` reset sentinel the `UpdateTable` sent
 * (`DescribeTable` read right after it), so `cdkd drift` reported `-1` against
 * the live absence on every run. The read-back must never report `-1`, and a
 * record already holding it must not drift.
 */

const TABLE = 'AWS::DynamoDB::Table';
const GLOBAL = 'AWS::DynamoDB::GlobalTable';
const GSI_KEY = [{ AttributeName: 'gsipk', KeyType: 'HASH' }];
const GSI_PROJECTION = { ProjectionType: 'ALL' };

function bagOf(r: Record<string, unknown> | typeof RESOURCE_NOT_FOUND | undefined): Record<string, unknown> {
  expect(r).not.toBe(RESOURCE_NOT_FOUND);
  expect(r).toBeDefined();
  return r as Record<string, unknown>;
}

function primeDescribeTable(table: Record<string, unknown>): void {
  mockSend.mockImplementation((cmd: unknown) => {
    if (cmd instanceof DescribeTableCommand) {
      return Promise.resolve({
        Table: {
          TableName: 'my-table',
          TableArn: 'arn:aws:dynamodb:us-east-1:123456789012:table/my-table',
          BillingModeSummary: { BillingMode: 'PAY_PER_REQUEST' },
          ...table,
        },
      });
    }
    return Promise.resolve({});
  });
}

describe('AWS::DynamoDB::Table OnDemandThroughput reset sentinel (#7690)', () => {
  let provider: DynamoDBTableProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    mockSend.mockReset();
    provider = new DynamoDBTableProvider();
  });

  async function drift(baseline: Record<string, unknown>, aws: Record<string, unknown>) {
    const paired = await provider.canonicalizeDriftPair(
      TABLE,
      provider.canonicalizeDriftProperties(TABLE, baseline),
      provider.canonicalizeDriftProperties(TABLE, aws),
      undefined
    );
    // `cdkd drift` walks both sides' keys on an observed baseline.
    return calculateResourceDrift(paired.baseline, paired.aws, { unionWalkObjects: true }).map(
      (d) => d.path
    );
  }

  describe('readCurrentState', () => {
    it('drops a -1 member at the table level and keeps the other', async () => {
      primeDescribeTable({
        OnDemandThroughput: { MaxReadRequestUnits: -1, MaxWriteRequestUnits: 100 },
      });
      const observed = bagOf(await provider.readCurrentState('my-table', 'T', TABLE));
      expect(observed['OnDemandThroughput']).toEqual({ MaxWriteRequestUnits: 100 });
    });

    it('omits the table-level block when every member is -1', async () => {
      primeDescribeTable({
        OnDemandThroughput: { MaxReadRequestUnits: -1, MaxWriteRequestUnits: -1 },
      });
      const observed = bagOf(await provider.readCurrentState('my-table', 'T', TABLE));
      expect(observed).not.toHaveProperty('OnDemandThroughput');
    });

    it('drops a -1 member on a GSI', async () => {
      primeDescribeTable({
        GlobalSecondaryIndexes: [
          {
            IndexName: 'gsi1',
            KeySchema: GSI_KEY,
            Projection: GSI_PROJECTION,
            OnDemandThroughput: { MaxReadRequestUnits: -1, MaxWriteRequestUnits: 50 },
          },
        ],
      });
      const observed = bagOf(
        await provider.readCurrentState('my-table', 'T', TABLE, {
          GlobalSecondaryIndexes: [
            {
              IndexName: 'gsi1',
              KeySchema: GSI_KEY,
              Projection: GSI_PROJECTION,
              OnDemandThroughput: { MaxWriteRequestUnits: 50 },
            },
          ],
        })
      );
      const indexes = observed['GlobalSecondaryIndexes'] as Array<Record<string, unknown>>;
      expect(indexes[0]!['OnDemandThroughput']).toEqual({ MaxWriteRequestUnits: 50 });
    });

    it('keeps a real ceiling as is', async () => {
      primeDescribeTable({
        OnDemandThroughput: { MaxReadRequestUnits: 100, MaxWriteRequestUnits: 100 },
      });
      const observed = bagOf(await provider.readCurrentState('my-table', 'T', TABLE));
      expect(observed['OnDemandThroughput']).toEqual({
        MaxReadRequestUnits: 100,
        MaxWriteRequestUnits: 100,
      });
    });
  });

  describe('drift over a record that already holds -1', () => {
    it('reports nothing for the table-level member (the #7690 record)', async () => {
      expect(
        await drift(
          { OnDemandThroughput: { MaxReadRequestUnits: -1, MaxWriteRequestUnits: 100 } },
          { OnDemandThroughput: { MaxWriteRequestUnits: 100 } }
        )
      ).toEqual([]);
    });

    it('reports nothing when the whole recorded block is -1 and the table has none', async () => {
      expect(
        await drift({ OnDemandThroughput: { MaxReadRequestUnits: -1, MaxWriteRequestUnits: -1 } }, {})
      ).toEqual([]);
    });

    it('reports nothing for a GSI member', async () => {
      const gsi = (odt: Record<string, unknown>) => ({
        GlobalSecondaryIndexes: [
          { IndexName: 'gsi1', KeySchema: GSI_KEY, Projection: GSI_PROJECTION, OnDemandThroughput: odt },
        ],
      });
      expect(
        await drift(
          gsi({ MaxReadRequestUnits: -1, MaxWriteRequestUnits: 50 }),
          gsi({ MaxWriteRequestUnits: 50 })
        )
      ).toEqual([]);
    });

    it('still reports a real ceiling change beside it', async () => {
      expect(
        await drift(
          { OnDemandThroughput: { MaxReadRequestUnits: -1, MaxWriteRequestUnits: 100 } },
          { OnDemandThroughput: { MaxWriteRequestUnits: 200 } }
        )
      ).toEqual(['OnDemandThroughput.MaxWriteRequestUnits']);
    });

    it('still reports a ceiling added outside cdkd after the removal', async () => {
      expect(
        await drift(
          { OnDemandThroughput: { MaxReadRequestUnits: -1, MaxWriteRequestUnits: 100 } },
          { OnDemandThroughput: { MaxReadRequestUnits: 300, MaxWriteRequestUnits: 100 } }
        )
      ).toEqual(['OnDemandThroughput.MaxReadRequestUnits']);
    });

    // The comparator walks only the RECORDED side's top-level keys, so a
    // recorded block holding nothing but `-1` must not vanish while AWS holds
    // a ceiling there: that would compare nothing and report clean.
    it('reports a ceiling added outside cdkd after the only ceiling was removed', async () => {
      expect(
        await drift(
          { OnDemandThroughput: { MaxReadRequestUnits: -1 } },
          { OnDemandThroughput: { MaxReadRequestUnits: 300 } }
        )
      ).toEqual(['OnDemandThroughput.MaxReadRequestUnits']);
    });

    it('reports nothing when the only recorded member is -1 and the table has none', async () => {
      expect(await drift({ OnDemandThroughput: { MaxReadRequestUnits: -1 } }, {})).toEqual([]);
    });

    it('reports a GSI ceiling added outside cdkd after its only ceiling was removed', async () => {
      const gsi = (odt?: Record<string, unknown>) => ({
        GlobalSecondaryIndexes: [
          {
            IndexName: 'gsi1',
            KeySchema: GSI_KEY,
            Projection: GSI_PROJECTION,
            ...(odt !== undefined && { OnDemandThroughput: odt }),
          },
        ],
      });
      const paths = await drift(
        gsi({ MaxReadRequestUnits: -1 }),
        gsi({ MaxReadRequestUnits: 300 })
      );
      // An index list differs as a whole entry, at the list's path.
      expect(paths).toEqual(['GlobalSecondaryIndexes']);
      expect(await drift(gsi({ MaxReadRequestUnits: -1 }), gsi())).toEqual([]);
    });
  });
});

describe('AWS::DynamoDB::GlobalTable on-demand reset sentinel (#7690)', () => {
  let provider: DynamoDBGlobalTableProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    mockSend.mockReset();
    provider = new DynamoDBGlobalTableProvider();
  });

  it('readCurrentState never reports -1 at any ceiling position', async () => {
    primeDescribeTable({
      Replicas: [{ RegionName: 'us-east-1' }],
      OnDemandThroughput: { MaxReadRequestUnits: -1, MaxWriteRequestUnits: -1 },
      GlobalSecondaryIndexes: [
        {
          IndexName: 'gsi1',
          KeySchema: GSI_KEY,
          Projection: GSI_PROJECTION,
          OnDemandThroughput: { MaxReadRequestUnits: -1, MaxWriteRequestUnits: -1 },
        },
      ],
    });
    const observed = bagOf(
      await provider.readCurrentState('my-table', 'G', GLOBAL, {
        ReadOnDemandThroughputSettings: { MaxReadRequestUnits: 10 },
      })
    );
    expect(JSON.stringify(observed)).not.toMatch(/:-1\b/);
    expect(observed['WriteOnDemandThroughputSettings']).toEqual({});
    expect(observed).not.toHaveProperty('ReadOnDemandThroughputSettings');
  });

  it('drift reports nothing over a record holding -1 at every ceiling position', async () => {
    const baseline = {
      WriteOnDemandThroughputSettings: { MaxWriteRequestUnits: -1 },
      ReadOnDemandThroughputSettings: { MaxReadRequestUnits: -1 },
      GlobalSecondaryIndexes: [
        { IndexName: 'gsi1', WriteOnDemandThroughputSettings: { MaxWriteRequestUnits: -1 } },
      ],
      Replicas: [
        {
          Region: 'us-east-1',
          ReadOnDemandThroughputSettings: { MaxReadRequestUnits: -1 },
          GlobalSecondaryIndexes: [
            { IndexName: 'gsi1', ReadOnDemandThroughputSettings: { MaxReadRequestUnits: -1 } },
          ],
        },
      ],
    };
    const aws = {
      WriteOnDemandThroughputSettings: {},
      GlobalSecondaryIndexes: [{ IndexName: 'gsi1' }],
      Replicas: [{ Region: 'us-east-1', GlobalSecondaryIndexes: [{ IndexName: 'gsi1' }] }],
    };
    const paired = await provider.canonicalizeDriftPair(GLOBAL, baseline, aws, undefined);
    expect(calculateResourceDrift(paired.baseline, paired.aws, { unionWalkObjects: true })).toEqual([]);
  });

  it('drift still reports a real write ceiling beside a -1', async () => {
    const paired = await provider.canonicalizeDriftPair(
      GLOBAL,
      {
        WriteOnDemandThroughputSettings: { MaxWriteRequestUnits: -1 },
        ReadOnDemandThroughputSettings: { MaxReadRequestUnits: -1 },
      },
      { WriteOnDemandThroughputSettings: { MaxWriteRequestUnits: 100 } },
      undefined
    );
    expect(
      calculateResourceDrift(paired.baseline, paired.aws, { unionWalkObjects: true }).map((d) => d.path)
    ).toEqual(['WriteOnDemandThroughputSettings.MaxWriteRequestUnits']);
  });

  // The pairing by `IndexName` / `Region` decides what `drift --revert` sends:
  // nested entries drift as a whole either way, so assert the baseline itself.
  it('keeps a recorded -1 at a GSI and a replica entry only where AWS holds a ceiling there', async () => {
    const recorded = {
      GlobalSecondaryIndexes: [
        { IndexName: 'held', WriteOnDemandThroughputSettings: { MaxWriteRequestUnits: -1 } },
        { IndexName: 'cleared', WriteOnDemandThroughputSettings: { MaxWriteRequestUnits: -1 } },
      ],
      Replicas: [
        { Region: 'us-east-1', ReadOnDemandThroughputSettings: { MaxReadRequestUnits: -1 } },
        { Region: 'us-west-2', ReadOnDemandThroughputSettings: { MaxReadRequestUnits: -1 } },
      ],
    };
    const live = {
      GlobalSecondaryIndexes: [
        { IndexName: 'cleared' },
        { IndexName: 'held', WriteOnDemandThroughputSettings: { MaxWriteRequestUnits: 300 } },
      ],
      Replicas: [
        { Region: 'us-west-2' },
        { Region: 'us-east-1', ReadOnDemandThroughputSettings: { MaxReadRequestUnits: 300 } },
      ],
    };
    const { baseline } = await provider.canonicalizeDriftPair(GLOBAL, recorded, live, undefined);
    expect(baseline['GlobalSecondaryIndexes']).toEqual([
      { IndexName: 'held', WriteOnDemandThroughputSettings: { MaxWriteRequestUnits: -1 } },
      { IndexName: 'cleared' },
    ]);
    const replicas = baseline['Replicas'] as Array<Record<string, unknown>>;
    expect(replicas.find((r) => r['Region'] === 'us-east-1')).toMatchObject({
      ReadOnDemandThroughputSettings: { MaxReadRequestUnits: -1 },
    });
    expect(replicas.find((r) => r['Region'] === 'us-west-2')).not.toHaveProperty(
      'ReadOnDemandThroughputSettings'
    );
  });

  it('drift reports a ceiling added outside cdkd where the record holds only -1', async () => {
    const paired = await provider.canonicalizeDriftPair(
      GLOBAL,
      {
        WriteOnDemandThroughputSettings: {},
        ReadOnDemandThroughputSettings: { MaxReadRequestUnits: -1 },
        Replicas: [{ Region: 'us-east-1', ReadOnDemandThroughputSettings: { MaxReadRequestUnits: -1 } }],
      },
      {
        WriteOnDemandThroughputSettings: {},
        ReadOnDemandThroughputSettings: { MaxReadRequestUnits: 300 },
        Replicas: [{ Region: 'us-east-1', ReadOnDemandThroughputSettings: { MaxReadRequestUnits: 300 } }],
      },
      undefined
    );
    const paths = calculateResourceDrift(paired.baseline, paired.aws, {
      unionWalkObjects: true,
    }).map((d) => d.path);
    expect(paths).toContain('ReadOnDemandThroughputSettings.MaxReadRequestUnits');
    expect(paths).toContain('Replicas');
  });
});
