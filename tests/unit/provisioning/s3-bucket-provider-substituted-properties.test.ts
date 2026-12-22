import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  ListBucketAnalyticsConfigurationsCommand,
  PutBucketAnalyticsConfigurationCommand,
  PutBucketInventoryConfigurationCommand,
  PutBucketMetricsConfigurationCommand,
  PutBucketIntelligentTieringConfigurationCommand,
} from '@aws-sdk/client-s3';

const { mockSend, childLogger } = vi.hoisted(() => ({
  mockSend: vi.fn(),
  childLogger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn((): unknown => childLogger),
  },
}));

// CreateBucket goes through its own S3Client, so it is forwarded to the shared double.
vi.mock('@aws-sdk/client-s3', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-s3')>()),
  ...(await import('./s3-create-client-forward.js')).forwardedS3Client(),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    s3: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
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

import { NoSuchBucket } from '@aws-sdk/client-s3';
import { S3BucketProvider } from '../../../src/provisioning/providers/s3-bucket-provider.js';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';
import type { ResourceProvider } from '../../../src/types/resource.js';

/**
 * GetBucketLocation must find no bucket: one found under an explicit `BucketName` is refused as
 * already held.
 */
function sendAnsweringNoBucket(cmd: unknown): Promise<unknown> {
  if ((cmd as { constructor: { name: string } }).constructor.name === 'GetBucketLocationCommand') {
    return Promise.reject(
      new NoSuchBucket({
        message: 'The specified bucket does not exist',
        $metadata: { httpStatusCode: 404 },
      })
    );
  }
  return Promise.resolve({});
}

const RESOURCE_TYPE = 'AWS::S3::Bucket';
const BUCKET = 'substituted-properties-bucket';

let provider: S3BucketProvider;

beforeEach(() => {
  vi.clearAllMocks();
  childLogger.child.mockReturnValue(childLogger);
  provider = new S3BucketProvider();
  mockSend.mockImplementation(sendAnsweringNoBucket);
});

function sentCommands<T>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  commandType: new (...args: any[]) => T
): T[] {
  return mockSend.mock.calls.map((c) => c[0]).filter((c) => c instanceof commandType) as T[];
}

const MALFORMED = ['   ', null, 1, ['CSV'], { 'Fn::If': ['C', 'CSV', 'ORC'] }];

const DEST_ARN = 'arn:aws:s3:::analytics-dest';

function at(value: unknown, ...path: Array<string | number>): unknown {
  let current: unknown = value;
  for (const segment of path) {
    if (current === null || current === undefined) return undefined;
    current = (current as Record<string | number, unknown>)[segment];
  }
  return current;
}

const analyticsItem = (dataExport: Record<string, unknown>) => ({
  Id: 'a1',
  StorageClassAnalysis: { DataExport: dataExport },
});

const LIVE_ANALYTICS = analyticsItem({
  OutputSchemaVersion: 'V_1',
  Destination: { BucketArn: DEST_ARN, Format: 'CSV', Prefix: 'live/' },
});

const inventoryItem = (destination: Record<string, unknown>) => ({
  Id: 'i1',
  IncludedObjectVersions: 'All',
  ScheduleFrequency: 'Daily',
  Destination: destination,
});

/**
 * `inventoryItem` omits `Enabled` on purpose: the provider sends and must record the default
 * `true`.
 */
const recordedInventoryItem = (destination: Record<string, unknown>) => ({
  ...inventoryItem(destination),
  Enabled: true,
});

const LIVE_INVENTORY = inventoryItem({ BucketArn: DEST_ARN, Format: 'CSV', Prefix: 'live/' });

// Only a state-replay update substitutes or skips; a template-path update refuses the malformed
// value before any call.
const STATE_REPLAY = { replayingState: true } as const;

describe('UPDATE: analytics OutputSchemaVersion records the SUBSTITUTED value', () => {
  for (const value of MALFORMED) {
    it(`records V_1, the value actually sent (${JSON.stringify(value)})`, async () => {
      const desired = analyticsItem({
        OutputSchemaVersion: value,
        Destination: { BucketArn: DEST_ARN, Format: 'CSV', Prefix: 'live/' },
      });
      const properties = { BucketName: BUCKET, AnalyticsConfigurations: [desired] };

      const result = await provider.update(
        'B',
        BUCKET,
        RESOURCE_TYPE,
        properties,
        { BucketName: BUCKET, AnalyticsConfigurations: [LIVE_ANALYTICS] },
        STATE_REPLAY
      );

      const sent = sentCommands(PutBucketAnalyticsConfigurationCommand);
      expect(sent).toHaveLength(1);
      const onTheWire = at(
        sent[0]!.input,
        'AnalyticsConfiguration',
        'StorageClassAnalysis',
        'DataExport',
        'OutputSchemaVersion'
      );
      expect(onTheWire).toBe('V_1');

      const recorded = at(
        result.effectiveProperties?.['AnalyticsConfigurations'],
        0,
        'StorageClassAnalysis',
        'DataExport',
        'OutputSchemaVersion'
      );
      expect(recorded).toBe(onTheWire);
      expect(recorded).toBe('V_1');
      expect(recorded).not.toEqual(value);
    });
  }

  it('keeps the rest of the item, its position, and the sibling properties', async () => {
    const desired = analyticsItem({
      OutputSchemaVersion: 1,
      Destination: { BucketArn: DEST_ARN, Format: 'CSV', Prefix: 'live/' },
    });
    const clean = {
      Id: 'a2',
      StorageClassAnalysis: {
        DataExport: {
          OutputSchemaVersion: 'V_1',
          Destination: { BucketArn: DEST_ARN, Format: 'CSV' },
        },
      },
    };
    const properties = {
      BucketName: BUCKET,
      AnalyticsConfigurations: [desired, clean],
      InventoryConfigurations: [LIVE_INVENTORY],
    };

    const result = await provider.update(
      'B',
      BUCKET,
      RESOURCE_TYPE,
      properties,
      {
        BucketName: BUCKET,
        AnalyticsConfigurations: [LIVE_ANALYTICS],
        InventoryConfigurations: [LIVE_INVENTORY],
      },
      STATE_REPLAY
    );

    expect(result.effectiveProperties?.['AnalyticsConfigurations']).toEqual([
      analyticsItem({
        OutputSchemaVersion: 'V_1',
        Destination: { BucketArn: DEST_ARN, Format: 'CSV', Prefix: 'live/' },
      }),
      clean,
    ]);
    expect(result.effectiveProperties?.['InventoryConfigurations']).toEqual([LIVE_INVENTORY]);
    expect(result.effectiveProperties?.['BucketName']).toBe(BUCKET);
  });

  it('does NOT mutate the desired bag it was handed', async () => {
    const properties = {
      BucketName: BUCKET,
      AnalyticsConfigurations: [
        analyticsItem({
          OutputSchemaVersion: 1,
          Destination: { BucketArn: DEST_ARN, Format: 'CSV' },
        }),
      ],
    };
    const snapshot = JSON.stringify(properties);

    await provider.update(
      'B',
      BUCKET,
      RESOURCE_TYPE,
      properties,
      { BucketName: BUCKET, AnalyticsConfigurations: [LIVE_ANALYTICS] },
      STATE_REPLAY
    );

    expect(JSON.stringify(properties)).toBe(snapshot);
  });
});

describe('UPDATE: the destination records in the FLATTENED CFn spelling (#1707)', () => {
  it('analytics, FLATTENED destination', async () => {
    const properties = {
      BucketName: BUCKET,
      AnalyticsConfigurations: [
        analyticsItem({
          OutputSchemaVersion: 'V_1',
          Destination: { BucketArn: DEST_ARN, Format: 1, Prefix: 'live/' },
        }),
      ],
    };

    const result = await provider.update(
      'B',
      BUCKET,
      RESOURCE_TYPE,
      properties,
      { BucketName: BUCKET, AnalyticsConfigurations: [LIVE_ANALYTICS] },
      STATE_REPLAY
    );

    const recordedDest = at(
      result.effectiveProperties?.['AnalyticsConfigurations'],
      0,
      'StorageClassAnalysis',
      'DataExport',
      'Destination'
    );
    expect(recordedDest).toEqual({ BucketArn: DEST_ARN, Format: 'CSV', Prefix: 'live/' });
    expect(
      at(
        sentCommands(PutBucketAnalyticsConfigurationCommand)[0]!.input,
        'AnalyticsConfiguration',
        'StorageClassAnalysis',
        'DataExport',
        'Destination',
        'S3BucketDestination',
        'Format'
      )
    ).toBe('CSV');
  });

  it('inventory, FLATTENED destination', async () => {
    const properties = {
      BucketName: BUCKET,
      InventoryConfigurations: [
        inventoryItem({ BucketArn: DEST_ARN, Format: ['CSV'], Prefix: 'live/' }),
      ],
    };

    const result = await provider.update(
      'B',
      BUCKET,
      RESOURCE_TYPE,
      properties,
      { BucketName: BUCKET, InventoryConfigurations: [LIVE_INVENTORY] },
      STATE_REPLAY
    );

    const sent = sentCommands(PutBucketInventoryConfigurationCommand);
    expect(sent).toHaveLength(1);
    expect(
      at(sent[0]!.input, 'InventoryConfiguration', 'Destination', 'S3BucketDestination', 'Format')
    ).toBe('CSV');
    expect(result.effectiveProperties?.['InventoryConfigurations']).toEqual([
      recordedInventoryItem({ BucketArn: DEST_ARN, Format: 'CSV', Prefix: 'live/' }),
    ]);
  });
});

describe('UPDATE: the SDK destination spellings are no longer read (#3602)', () => {
  const cases: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
    [
      'analytics, NESTED destination',
      {
        AnalyticsConfigurations: [
          analyticsItem({
            OutputSchemaVersion: 'V_1',
            Destination: { S3BucketDestination: { BucketArn: DEST_ARN, Format: 'CSV' } },
          }),
        ],
      },
      { AnalyticsConfigurations: [LIVE_ANALYTICS] },
    ],
    [
      'inventory, NESTED destination',
      {
        InventoryConfigurations: [
          inventoryItem({ S3BucketDestination: { BucketArn: DEST_ARN, Format: 'CSV' } }),
        ],
      },
      { InventoryConfigurations: [LIVE_INVENTORY] },
    ],
    [
      'inventory, the `Bucket` alias',
      { InventoryConfigurations: [inventoryItem({ Bucket: DEST_ARN, Format: 'ORC' })] },
      { InventoryConfigurations: [LIVE_INVENTORY] },
    ],
  ];

  for (const [label, desired, previous] of cases) {
    it(`${label}: warns and sends no Put`, async () => {
      await provider.update(
        'B',
        BUCKET,
        RESOURCE_TYPE,
        { BucketName: BUCKET, ...desired },
        { BucketName: BUCKET, ...previous },
        STATE_REPLAY
      );

      expect(sentCommands(PutBucketAnalyticsConfigurationCommand)).toHaveLength(0);
      expect(sentCommands(PutBucketInventoryConfigurationCommand)).toHaveLength(0);
      expect(
        childLogger.warn.mock.calls
          .map((c) => String(c[0]))
          .some((m) => m.includes('has no destination bucket (BucketArn)'))
      ).toBe(true);
    });
  }
});

describe('UPDATE: two substitutions in ONE item are both recorded', () => {
  it('OutputSchemaVersion and Format together', async () => {
    const properties = {
      BucketName: BUCKET,
      AnalyticsConfigurations: [
        analyticsItem({
          OutputSchemaVersion: 1,
          Destination: { BucketArn: DEST_ARN, Format: 2 },
        }),
      ],
    };

    const result = await provider.update(
      'B',
      BUCKET,
      RESOURCE_TYPE,
      properties,
      { BucketName: BUCKET, AnalyticsConfigurations: [LIVE_ANALYTICS] },
      STATE_REPLAY
    );

    expect(result.effectiveProperties?.['AnalyticsConfigurations']).toEqual([
      analyticsItem({
        OutputSchemaVersion: 'V_1',
        Destination: { BucketArn: DEST_ARN, Format: 'CSV' },
      }),
    ]);
  });
});

describe('UPDATE: a SUBSTITUTED item and a SKIPPED item coexist', () => {
  it('substitutes one in place and retains the previous of the other', async () => {
    const substituting = analyticsItem({
      OutputSchemaVersion: 1,
      Destination: { BucketArn: DEST_ARN, Format: 'CSV' },
    });
    const skipping = { Id: 'a2', StorageClassAnalysis: 'not-an-object' };
    const liveA2 = { Id: 'a2', StorageClassAnalysis: {} };
    const properties = {
      BucketName: BUCKET,
      AnalyticsConfigurations: [substituting, skipping],
    };

    const result = await provider.update(
      'B',
      BUCKET,
      RESOURCE_TYPE,
      properties,
      { BucketName: BUCKET, AnalyticsConfigurations: [LIVE_ANALYTICS, liveA2] },
      STATE_REPLAY
    );

    expect(result.effectiveProperties?.['AnalyticsConfigurations']).toEqual([
      analyticsItem({
        OutputSchemaVersion: 'V_1',
        Destination: { BucketArn: DEST_ARN, Format: 'CSV' },
      }),
      liveA2,
    ]);
  });
});

describe('replay-CREATE: a substituted item is KEPT as sent, not dropped', () => {
  it('analytics: the item stays with V_1, unlike a skip which drops it', async () => {
    const properties = {
      BucketName: BUCKET,
      AnalyticsConfigurations: [
        analyticsItem({
          OutputSchemaVersion: 1,
          Destination: { BucketArn: DEST_ARN, Format: 'CSV' },
        }),
      ],
    };

    const result = await provider.create('B', RESOURCE_TYPE, properties, { replayingState: true });

    const sent = sentCommands(PutBucketAnalyticsConfigurationCommand);
    expect(sent).toHaveLength(1);
    expect(
      at(
        sent[0]!.input,
        'AnalyticsConfiguration',
        'StorageClassAnalysis',
        'DataExport',
        'OutputSchemaVersion'
      )
    ).toBe('V_1');
    expect(result.effectiveProperties?.['AnalyticsConfigurations']).toEqual([
      analyticsItem({
        OutputSchemaVersion: 'V_1',
        Destination: { BucketArn: DEST_ARN, Format: 'CSV' },
      }),
    ]);
  });

  it('inventory: the destination Format is recorded as sent', async () => {
    const properties = {
      BucketName: BUCKET,
      InventoryConfigurations: [inventoryItem({ BucketArn: DEST_ARN, Format: 1 })],
    };

    const result = await provider.create('B', RESOURCE_TYPE, properties, { replayingState: true });

    const sent = sentCommands(PutBucketInventoryConfigurationCommand);
    expect(sent).toHaveLength(1);
    expect(
      at(sent[0]!.input, 'InventoryConfiguration', 'Destination', 'S3BucketDestination', 'Format')
    ).toBe('CSV');
    expect(result.effectiveProperties?.['InventoryConfigurations']).toEqual([
      recordedInventoryItem({ BucketArn: DEST_ARN, Format: 'CSV' }),
    ]);
  });

  it('records the substituted item at ITS OWN index, behind a skipped and a clean one', async () => {
    const clean = {
      Id: 'a0',
      StorageClassAnalysis: {
        DataExport: {
          OutputSchemaVersion: 'V_1',
          Destination: { BucketArn: DEST_ARN, Format: 'CSV' },
        },
      },
    };
    const skipping = { Id: 'a1', StorageClassAnalysis: 'not-an-object' };
    const substituting = {
      Id: 'a2',
      StorageClassAnalysis: {
        DataExport: {
          OutputSchemaVersion: 1,
          Destination: { BucketArn: DEST_ARN, Format: 'CSV' },
        },
      },
    };
    const properties = {
      BucketName: BUCKET,
      AnalyticsConfigurations: [clean, skipping, substituting],
    };

    const result = await provider.create('B', RESOURCE_TYPE, properties, { replayingState: true });

    // The substituted item must stay LAST, after a clean and a skipped one, so a hardcoded record
    // index fails.
    expect(result.effectiveProperties?.['AnalyticsConfigurations']).toEqual([
      clean,
      {
        Id: 'a2',
        StorageClassAnalysis: {
          DataExport: {
            OutputSchemaVersion: 'V_1',
            Destination: { BucketArn: DEST_ARN, Format: 'CSV' },
          },
        },
      },
    ]);
  });
});

describe('inventory ScheduleFrequency: the FALL-THROUGH is a substitution too', () => {
  it('records the Schedule.Frequency it fell back to, not the malformed declared value', async () => {
    const desired = {
      Id: 'i1',
      IncludedObjectVersions: 'All',
      ScheduleFrequency: '   ',
      Schedule: { Frequency: 'Daily' },
      Destination: { BucketArn: DEST_ARN, Format: 'CSV' },
    };
    const properties = { BucketName: BUCKET, InventoryConfigurations: [desired] };

    const result = await provider.update(
      'B',
      BUCKET,
      RESOURCE_TYPE,
      properties,
      { BucketName: BUCKET, InventoryConfigurations: [LIVE_INVENTORY] },
      STATE_REPLAY
    );

    const sent = sentCommands(PutBucketInventoryConfigurationCommand);
    expect(sent).toHaveLength(1);
    expect(at(sent[0]!.input, 'InventoryConfiguration', 'Schedule', 'Frequency')).toBe('Daily');
    expect(at(result.effectiveProperties?.['InventoryConfigurations'], 0, 'ScheduleFrequency')).toBe(
      'Daily'
    );
    const { Schedule: _sdkSpelling, ...withoutSdkSpelling } = desired;
    expect(result.effectiveProperties?.['InventoryConfigurations']).toEqual([
      { ...withoutSdkSpelling, ScheduleFrequency: 'Daily', Enabled: true },
    ]);
  });

  it('a usable ScheduleFrequency records only the dropped SDK spelling', async () => {
    const properties = {
      BucketName: BUCKET,
      InventoryConfigurations: [
        {
          Id: 'i1',
          IncludedObjectVersions: 'All',
          ScheduleFrequency: 'Weekly',
          Schedule: { Frequency: 'Daily' },
          Destination: { BucketArn: DEST_ARN, Format: 'CSV' },
        },
      ],
    };

    const result = await provider.update('B', BUCKET, RESOURCE_TYPE, properties, {
      BucketName: BUCKET,
      InventoryConfigurations: [LIVE_INVENTORY],
    });

    const sent = sentCommands(PutBucketInventoryConfigurationCommand);
    expect(at(sent[0]!.input, 'InventoryConfiguration', 'Schedule', 'Frequency')).toBe('Weekly');
    const recorded = at(result.effectiveProperties?.['InventoryConfigurations'], 0) as Record<
      string,
      unknown
    >;
    expect(recorded['ScheduleFrequency']).toBe('Weekly');
    expect('Schedule' in recorded).toBe(false);
  });

  it('an UNUSABLE second source SKIPS the item instead — the #1605 arm is unchanged', async () => {
    const properties = {
      BucketName: BUCKET,
      InventoryConfigurations: [
        {
          Id: 'i1',
          IncludedObjectVersions: 'All',
          ScheduleFrequency: '   ',
          Schedule: { Frequency: 1 },
          Destination: { BucketArn: DEST_ARN, Format: 'CSV' },
        },
      ],
    };

    const result = await provider.update(
      'B',
      BUCKET,
      RESOURCE_TYPE,
      properties,
      { BucketName: BUCKET, InventoryConfigurations: [LIVE_INVENTORY] },
      STATE_REPLAY
    );

    expect(sentCommands(PutBucketInventoryConfigurationCommand)).toHaveLength(0);
    expect(result.effectiveProperties?.['InventoryConfigurations']).toEqual([LIVE_INVENTORY]);
  });
});

describe('round trip: effective record vs readCurrentState', () => {
  it('a substituted analytics Format converges — the comparator sees no drift', async () => {
    const properties = {
      BucketName: BUCKET,
      AnalyticsConfigurations: [
        analyticsItem({
          OutputSchemaVersion: 1,
          Destination: { BucketArn: DEST_ARN, Format: ['CSV'], Prefix: 'live/' },
        }),
      ],
    };

    const result = await provider.update(
      'B',
      BUCKET,
      RESOURCE_TYPE,
      properties,
      { BucketName: BUCKET, AnalyticsConfigurations: [LIVE_ANALYTICS] },
      STATE_REPLAY
    );
    const recorded = result.effectiveProperties!;

    const put = sentCommands(PutBucketAnalyticsConfigurationCommand)[0]!.input as {
      AnalyticsConfiguration: unknown;
    };
    mockSend.mockImplementation((cmd: unknown) =>
      Promise.resolve(
        cmd instanceof ListBucketAnalyticsConfigurationsCommand
          ? { AnalyticsConfigurationList: [put.AnalyticsConfiguration] }
          : {}
      )
    );

    const current = (await provider.readCurrentState(BUCKET, 'B', RESOURCE_TYPE)) as Record<string, unknown>;

    expect(current['AnalyticsConfigurations']).toEqual([
      analyticsItem({
        OutputSchemaVersion: 'V_1',
        Destination: { BucketArn: DEST_ARN, Format: 'CSV', Prefix: 'live/' },
      }),
    ]);
    const drifts = calculateResourceDrift(
      { AnalyticsConfigurations: recorded['AnalyticsConfigurations'] },
      { AnalyticsConfigurations: current['AnalyticsConfigurations'] }
    );
    expect(drifts).toEqual([]);
  });

  it('the DECLARED malformed value does NOT converge — the row above has teeth', async () => {
    const declared = analyticsItem({
      OutputSchemaVersion: 1,
      Destination: { BucketArn: DEST_ARN, Format: ['CSV'], Prefix: 'live/' },
    });

    mockSend.mockImplementation((cmd: unknown) =>
      Promise.resolve(
        cmd instanceof ListBucketAnalyticsConfigurationsCommand
          ? {
              AnalyticsConfigurationList: [
                {
                  Id: 'a1',
                  StorageClassAnalysis: {
                    DataExport: {
                      OutputSchemaVersion: 'V_1',
                      Destination: {
                        S3BucketDestination: {
                          Bucket: DEST_ARN,
                          Format: 'CSV',
                          Prefix: 'live/',
                        },
                      },
                    },
                  },
                },
              ],
            }
          : {}
      )
    );

    const current = (await provider.readCurrentState(BUCKET, 'B', RESOURCE_TYPE)) as Record<string, unknown>;

    const drifts = calculateResourceDrift(
      { AnalyticsConfigurations: [declared] },
      { AnalyticsConfigurations: current['AnalyticsConfigurations'] }
    );
    expect(drifts.length).toBeGreaterThan(0);
  });
});

describe('the WELL-FORMED polarity: nothing is recorded and nothing changes', () => {
  it('update: a valid analytics change records no effectiveProperties at all', async () => {
    const properties = {
      BucketName: BUCKET,
      AnalyticsConfigurations: [
        analyticsItem({
          OutputSchemaVersion: 'V_1',
          Destination: { BucketArn: DEST_ARN, Format: 'ORC' },
        }),
      ],
    };

    const result = await provider.update('B', BUCKET, RESOURCE_TYPE, properties, {
      BucketName: BUCKET,
      AnalyticsConfigurations: [LIVE_ANALYTICS],
    });

    expect(sentCommands(PutBucketAnalyticsConfigurationCommand)).toHaveLength(1);
    expect(result.effectiveProperties).toBeUndefined();
  });

  it('update: a FULLY declared inventory item records no effectiveProperties at all', async () => {
    const properties = {
      BucketName: BUCKET,
      InventoryConfigurations: [
        {
          ...inventoryItem({ BucketArn: DEST_ARN, Format: 'ORC' }),
          Enabled: true,
        },
      ],
    };

    const result = await provider.update('B', BUCKET, RESOURCE_TYPE, properties, {
      BucketName: BUCKET,
      InventoryConfigurations: [LIVE_INVENTORY],
    });

    expect(sentCommands(PutBucketInventoryConfigurationCommand)).toHaveLength(1);
    expect(result.effectiveProperties).toBeUndefined();
  });

  it('update: an ABSENT defaulted field takes the default on the wire AND is recorded', async () => {
    const properties = {
      BucketName: BUCKET,
      InventoryConfigurations: [inventoryItem({ BucketArn: DEST_ARN })],
    };

    const result = await provider.update('B', BUCKET, RESOURCE_TYPE, properties, {
      BucketName: BUCKET,
      InventoryConfigurations: [LIVE_INVENTORY],
    });

    expect(
      at(
        sentCommands(PutBucketInventoryConfigurationCommand)[0]!.input,
        'InventoryConfiguration',
        'Destination',
        'S3BucketDestination',
        'Format'
      )
    ).toBe('CSV');
    expect(result.effectiveProperties?.['InventoryConfigurations']).toEqual([
      { ...recordedInventoryItem({ BucketArn: DEST_ARN, Format: 'CSV' }) },
    ]);
  });

  it('template-path create: a malformed value still REFUSES, it is not substituted', async () => {
    const properties = {
      BucketName: BUCKET,
      AnalyticsConfigurations: [
        analyticsItem({
          OutputSchemaVersion: 1,
          Destination: { BucketArn: DEST_ARN, Format: 'CSV' },
        }),
      ],
    };

    await expect(provider.create('B', RESOURCE_TYPE, properties)).rejects.toThrow(
      /OutputSchemaVersion must be a non-empty string/
    );
  });
});

describe('the canonicalizeDesiredProperties twin', () => {
  it('is declared on the ResourceProvider interface', () => {
    const asProvider: ResourceProvider = provider;
    expect(typeof asProvider.canonicalizeDesiredProperties).toBe('function');
  });

  it('folds the SDK Schedule spelling, so a record and its template compare EQUAL', () => {
    const template = {
      BucketName: BUCKET,
      InventoryConfigurations: [
        {
          Id: 'i1',
          Enabled: true,
          IncludedObjectVersions: 'All',
          Schedule: { Frequency: 'Daily' },
          Destination: { BucketArn: DEST_ARN, Format: 'CSV' },
        },
      ],
    };
    const recorded = {
      BucketName: BUCKET,
      InventoryConfigurations: [
        {
          Id: 'i1',
          Enabled: true,
          IncludedObjectVersions: 'All',
          ScheduleFrequency: 'Daily',
          Destination: { BucketArn: DEST_ARN, Format: 'CSV' },
        },
      ],
    };

    const canonicalTemplate = provider.canonicalizeDesiredProperties(RESOURCE_TYPE, template);
    const canonicalRecord = provider.canonicalizeDesiredProperties(RESOURCE_TYPE, recorded);

    expect(canonicalTemplate).toEqual(canonicalRecord);
    expect(canonicalTemplate).not.toEqual(template);
    expect(canonicalRecord).toEqual(recorded);
  });

  it('defaults the SENT members, so an under-declared template converges too', () => {
    const canonical = provider.canonicalizeDesiredProperties(RESOURCE_TYPE, {
      InventoryConfigurations: [{ Id: 'i1', Destination: { BucketArn: DEST_ARN } }],
    });

    expect(canonical['InventoryConfigurations']).toEqual([
      {
        Id: 'i1',
        Enabled: true,
        IncludedObjectVersions: 'All',
        ScheduleFrequency: 'Weekly',
        Destination: { BucketArn: DEST_ARN, Format: 'CSV' },
      },
    ]);
  });

  it('folds the analytics data-export schema version and destination Format defaults', () => {
    const canonical = provider.canonicalizeDesiredProperties(RESOURCE_TYPE, {
      AnalyticsConfigurations: [
        analyticsItem({
          Destination: { BucketArn: DEST_ARN },
        }),
      ],
    });

    expect(canonical['AnalyticsConfigurations']).toEqual([
      analyticsItem({
        OutputSchemaVersion: 'V_1',
        Destination: { BucketArn: DEST_ARN, Format: 'CSV' },
      }),
    ]);
  });

  it('does NOT conceal a malformed value — the #1670 finding still holds', () => {
    const canonical = provider.canonicalizeDesiredProperties(RESOURCE_TYPE, {
      InventoryConfigurations: [
        {
          Id: 'i1',
          Enabled: true,
          IncludedObjectVersions: 'All',
          ScheduleFrequency: 'Daily',
          Destination: { BucketArn: DEST_ARN, Format: ['CSV'] },
        },
      ],
    });

    expect(at(canonical['InventoryConfigurations'], 0, 'Destination', 'Format')).toEqual(['CSV']);
  });

  it('identity-returns another resource type and an untouched bag', () => {
    const other = { Foo: 1 };
    expect(provider.canonicalizeDesiredProperties('AWS::SQS::Queue', other)).toBe(other);
    const noItems = { BucketName: BUCKET };
    expect(provider.canonicalizeDesiredProperties(RESOURCE_TYPE, noItems)).toBe(noItems);
    const declared = {
      InventoryConfigurations: [
        {
          Id: 'i1',
          Enabled: false,
          IncludedObjectVersions: 'Current',
          ScheduleFrequency: 'Daily',
          Destination: { BucketArn: DEST_ARN, Format: 'CSV' },
        },
      ],
    };
    expect(provider.canonicalizeDesiredProperties(RESOURCE_TYPE, declared)).toBe(declared);
  });

  it('leaves a malformed list or element ALONE rather than reshaping it', () => {
    const malformedList = { InventoryConfigurations: 'not-an-array' };
    expect(provider.canonicalizeDesiredProperties(RESOURCE_TYPE, malformedList)).toBe(
      malformedList
    );
    const malformedElement = { InventoryConfigurations: ['not-an-object'] };
    expect(provider.canonicalizeDesiredProperties(RESOURCE_TYPE, malformedElement)).toBe(
      malformedElement
    );
    const skipped = { AnalyticsConfigurations: [{ Id: 'a1', StorageClassAnalysis: 'nope' }] };
    expect(provider.canonicalizeDesiredProperties(RESOURCE_TYPE, skipped)).toBe(skipped);
  });
});

describe('#1718 the sibling per-item appliers', () => {
  const LIVE_TIERING = {
    Id: 't1',
    Status: 'Enabled',
    Tierings: [{ AccessTier: 'ARCHIVE_ACCESS', Days: 90 }],
  };

  it('intelligent tiering: an omitted Status is sent AND recorded', async () => {
    const properties = {
      BucketName: BUCKET,
      IntelligentTieringConfigurations: [
        { Id: 't1', Tierings: [{ AccessTier: 'ARCHIVE_ACCESS', Days: 120 }] },
      ],
    };

    const result = await provider.update('B', BUCKET, RESOURCE_TYPE, properties, {
      BucketName: BUCKET,
      IntelligentTieringConfigurations: [LIVE_TIERING],
    });

    expect(result.effectiveProperties?.['IntelligentTieringConfigurations']).toEqual([
      { Id: 't1', Tierings: [{ AccessTier: 'ARCHIVE_ACCESS', Days: 120 }], Status: 'Enabled' },
    ]);
  });

  it('intelligent tiering: a declared Status records nothing', async () => {
    const properties = {
      BucketName: BUCKET,
      IntelligentTieringConfigurations: [
        { Id: 't1', Status: 'Disabled', Tierings: [{ AccessTier: 'ARCHIVE_ACCESS', Days: 120 }] },
      ],
    };

    const result = await provider.update('B', BUCKET, RESOURCE_TYPE, properties, {
      BucketName: BUCKET,
      IntelligentTieringConfigurations: [LIVE_TIERING],
    });

    expect(result.effectiveProperties).toBeUndefined();
  });

  it('metrics: the WIRE carries no defaulted member, which is why it needs no fold', async () => {
    const properties = {
      BucketName: BUCKET,
      MetricsConfigurations: [{ Id: 'm1', Prefix: 'logs/' }],
    };

    const result = await provider.update('B', BUCKET, RESOURCE_TYPE, properties, {
      BucketName: BUCKET,
      MetricsConfigurations: [{ Id: 'm1', Prefix: 'old/' }],
    });

    const sent = sentCommands(PutBucketMetricsConfigurationCommand);
    expect(sent).toHaveLength(1);
    const sentConfig = at(sent[0]!.input, 'MetricsConfiguration') as Record<string, unknown>;
    expect(Object.keys(sentConfig).sort()).toEqual(['Filter', 'Id']);
    expect(result.effectiveProperties).toBeUndefined();
  });

  it('intelligent tiering: a MALFORMED Status skips the item, and the fold adds nothing', async () => {
    const properties = {
      BucketName: BUCKET,
      IntelligentTieringConfigurations: [
        { Id: 't1', Status: null, Tierings: [{ AccessTier: 'ARCHIVE_ACCESS', Days: 120 }] },
      ],
    };
    const live = {
      Id: 't1',
      Status: 'Enabled',
      Tierings: [{ AccessTier: 'ARCHIVE_ACCESS', Days: 90 }],
    };

    const result = await provider.update(
      'B',
      BUCKET,
      RESOURCE_TYPE,
      properties,
      { BucketName: BUCKET, IntelligentTieringConfigurations: [live] },
      STATE_REPLAY
    );

    expect(sentCommands(PutBucketIntelligentTieringConfigurationCommand)).toHaveLength(0);
    expect(
      childLogger.warn.mock.calls
        .map((c) => String(c[0]))
        .filter((m) => m.includes('Skipping this intelligent tiering configuration'))
    ).toHaveLength(1);
    expect(result.effectiveProperties?.['IntelligentTieringConfigurations']).toEqual([live]);
  });

  it('the twin folds intelligent tiering too, so the diff converges', () => {
    const canonical = provider.canonicalizeDesiredProperties(RESOURCE_TYPE, {
      IntelligentTieringConfigurations: [{ Id: 't1', Tierings: [] }],
    });

    expect(canonical['IntelligentTieringConfigurations']).toEqual([
      { Id: 't1', Tierings: [], Status: 'Enabled' },
    ]);
  });
});

/**
 * Keep these values nullish: a fold using `??` treats them as absent yet passes every non-nullish
 * malformed case.
 */
describe('the twin must not conceal a DECLARED-but-malformed value', () => {
  for (const [label, path, item] of [
    [
      'inventory destination Format: null',
      ['InventoryConfigurations', 0, 'Destination', 'Format'],
      {
        InventoryConfigurations: [
          {
            Id: 'i1',
            Enabled: true,
            IncludedObjectVersions: 'All',
            ScheduleFrequency: 'Daily',
            Destination: { BucketArn: DEST_ARN, Format: null },
          },
        ],
      },
    ],
    [
      'analytics OutputSchemaVersion: null',
      ['AnalyticsConfigurations', 0, 'StorageClassAnalysis', 'DataExport', 'OutputSchemaVersion'],
      {
        AnalyticsConfigurations: [
          analyticsItem({
            OutputSchemaVersion: null,
            Destination: { BucketArn: DEST_ARN, Format: 'CSV' },
          }),
        ],
      },
    ],
    [
      'inventory ScheduleFrequency: null (must NOT fall through to Schedule)',
      ['InventoryConfigurations', 0, 'ScheduleFrequency'],
      {
        InventoryConfigurations: [
          {
            Id: 'i1',
            Enabled: true,
            IncludedObjectVersions: 'All',
            ScheduleFrequency: null,
            Schedule: { Frequency: 'Daily' },
            Destination: { BucketArn: DEST_ARN, Format: 'CSV' },
          },
        ],
      },
    ],
  ] as Array<[string, Array<string | number>, Record<string, unknown>]>) {
    it(`keeps ${label} visible on the desired side`, () => {
      const canonical = provider.canonicalizeDesiredProperties(RESOURCE_TYPE, item);
      expect(at(canonical, ...path)).toBeNull();
    });
  }

  it('...while an ABSENT key still takes the default — the two are not the same case', () => {
    const canonical = provider.canonicalizeDesiredProperties(RESOURCE_TYPE, {
      InventoryConfigurations: [
        { Id: 'i1', Enabled: true, IncludedObjectVersions: 'All', ScheduleFrequency: 'Daily',
          Destination: { BucketArn: DEST_ARN } },
      ],
    });

    expect(at(canonical, 'InventoryConfigurations', 0, 'Destination', 'Format')).toBe('CSV');
  });

  it('an absent ScheduleFrequency DOES fall through to the SDK spelling', () => {
    const canonical = provider.canonicalizeDesiredProperties(RESOURCE_TYPE, {
      InventoryConfigurations: [
        { Id: 'i1', Enabled: true, IncludedObjectVersions: 'All',
          Schedule: { Frequency: 'Daily' }, Destination: { BucketArn: DEST_ARN, Format: 'CSV' } },
      ],
    });

    expect(at(canonical, 'InventoryConfigurations', 0, 'ScheduleFrequency')).toBe('Daily');
    expect('Schedule' in (at(canonical, 'InventoryConfigurations', 0) as object)).toBe(false);
  });
});

describe('the Schedule container fold mirrors the WIRE, shape by shape', () => {
  // Mirrors `configStringRefusal` / `readConfigString`: `null` and `{}` are sent, but `{
  // Frequency: null }` is skipped.
  const SKIPS = ['Weekly', [], 42, { Frequency: null }, { Frequency: '   ' }] as const;
  const SENDS = [null, {}, { Frequency: 'Daily' }] as const;

  const foldOne = (schedule: unknown) =>
    at(
      provider.canonicalizeDesiredProperties(RESOURCE_TYPE, {
        InventoryConfigurations: [
          {
            Id: 'i1',
            Enabled: true,
            IncludedObjectVersions: 'All',
            Schedule: schedule,
            Destination: { BucketArn: DEST_ARN, Format: 'CSV' },
          },
        ],
      }),
      'InventoryConfigurations',
      0
    ) as Record<string, unknown>;

  for (const schedule of SKIPS) {
    it(`leaves Schedule: ${JSON.stringify(schedule)} ALONE — the wire skips the item`, () => {
      const folded = foldOne(schedule);
      expect('Schedule' in folded).toBe(true);
      expect(folded['Schedule']).toEqual(schedule);
      expect('ScheduleFrequency' in folded).toBe(false);
    });
  }

  for (const schedule of SENDS) {
    it(`FOLDS Schedule: ${JSON.stringify(schedule)} — the wire sends a cadence`, () => {
      const folded = foldOne(schedule);
      expect('Schedule' in folded).toBe(false);
      expect(folded['ScheduleFrequency']).toBe(
        isPlainObjectWithFrequency(schedule) ? schedule.Frequency : 'Weekly'
      );
    });
  }

  it('a REFUSED ScheduleFrequency is not folded even when the container would carry it', () => {
    const folded = at(
      provider.canonicalizeDesiredProperties(RESOURCE_TYPE, {
        InventoryConfigurations: [
          {
            Id: 'i1',
            Enabled: true,
            IncludedObjectVersions: 'All',
            ScheduleFrequency: '   ',
            Schedule: { Frequency: 'Daily' },
            Destination: { BucketArn: DEST_ARN, Format: 'CSV' },
          },
        ],
      }),
      'InventoryConfigurations',
      0
    ) as Record<string, unknown>;

    expect(folded['ScheduleFrequency']).toBe('   ');
    expect(folded['Schedule']).toEqual({ Frequency: 'Daily' });
  });

  it('a USABLE ScheduleFrequency wins and drops even a malformed container', () => {
    const folded = at(
      provider.canonicalizeDesiredProperties(RESOURCE_TYPE, {
        InventoryConfigurations: [
          {
            Id: 'i1',
            Enabled: true,
            IncludedObjectVersions: 'All',
            ScheduleFrequency: 'Daily',
            Schedule: 'Weekly',
            Destination: { BucketArn: DEST_ARN, Format: 'CSV' },
          },
        ],
      }),
      'InventoryConfigurations',
      0
    ) as Record<string, unknown>;

    expect(folded['ScheduleFrequency']).toBe('Daily');
    expect('Schedule' in folded).toBe(false);
  });

  it('the APPLIER still records the fold when it actually sent a cadence', async () => {
    const properties = {
      BucketName: BUCKET,
      InventoryConfigurations: [
        {
          Id: 'i1',
          Enabled: true,
          IncludedObjectVersions: 'All',
          Schedule: { Frequency: 'Daily' },
          Destination: { BucketArn: DEST_ARN, Format: 'CSV' },
        },
      ],
    };

    const result = await provider.update('B', BUCKET, RESOURCE_TYPE, properties, {
      BucketName: BUCKET,
      InventoryConfigurations: [LIVE_INVENTORY],
    });

    const recorded = at(result.effectiveProperties?.['InventoryConfigurations'], 0) as Record<
      string,
      unknown
    >;
    expect(recorded['ScheduleFrequency']).toBe('Daily');
    expect('Schedule' in recorded).toBe(false);
  });

  it('converges: a SENDS-shaped container folds to the same thing the applier records', async () => {
    for (const schedule of SENDS) {
      mockSend.mockClear();
      const properties = {
        BucketName: BUCKET,
        InventoryConfigurations: [
          {
            Id: 'i1',
            Enabled: true,
            IncludedObjectVersions: 'All',
            Schedule: schedule,
            Destination: { BucketArn: DEST_ARN, Format: 'CSV' },
          },
        ],
      };
      const result = await provider.update('B', BUCKET, RESOURCE_TYPE, properties, {
        BucketName: BUCKET,
        InventoryConfigurations: [LIVE_INVENTORY],
      });
      // Without this assertion the loop could pass on a shape the applier silently skipped.
      expect(sentCommands(PutBucketInventoryConfigurationCommand)).toHaveLength(1);
      const recorded = at(result.effectiveProperties?.['InventoryConfigurations'], 0);
      const canonicalTemplate = at(
        provider.canonicalizeDesiredProperties(RESOURCE_TYPE, properties),
        'InventoryConfigurations',
        0
      );

      expect(canonicalTemplate).toEqual(recorded);
    }
  });
});

function isPlainObjectWithFrequency(v: unknown): v is { Frequency: string } {
  return typeof v === 'object' && v !== null && !Array.isArray(v) && 'Frequency' in v;
}

describe('the destination Bucket alias is no longer read', () => {
  it('leaves a Bucket-spelled block unfolded (the wire refuses it)', () => {
    const canonical = provider.canonicalizeDesiredProperties(RESOURCE_TYPE, {
      InventoryConfigurations: [
        {
          Id: 'i1',
          Enabled: true,
          IncludedObjectVersions: 'All',
          ScheduleFrequency: 'Daily',
          Destination: { Bucket: DEST_ARN, Format: 'CSV' },
        },
      ],
    });

    expect(at(canonical, 'InventoryConfigurations', 0, 'Destination')).toEqual({
      Bucket: DEST_ARN,
      Format: 'CSV',
    });
  });

  it('omits BucketArn entirely when the block carries no bucket', () => {
    const canonical = provider.canonicalizeDesiredProperties(RESOURCE_TYPE, {
      InventoryConfigurations: [
        {
          Id: 'i1',
          Enabled: true,
          IncludedObjectVersions: 'All',
          ScheduleFrequency: 'Daily',
          Destination: { Format: 'CSV' },
        },
      ],
    });
    const dest = at(canonical, 'InventoryConfigurations', 0, 'Destination') as Record<
      string,
      unknown
    >;

    expect('BucketArn' in dest).toBe(false);
    expect(dest).toEqual({ Format: 'CSV' });
  });
});

describe('the fold declines where the WIRE declines', () => {
  it('a destination with no BucketArn is left alone', () => {
    const item = {
      Id: 'i1',
      Enabled: true,
      IncludedObjectVersions: 'All',
      ScheduleFrequency: 'Daily',
      Destination: { BucketAccountId: '123456789012' },
    };
    const canonical = provider.canonicalizeDesiredProperties(RESOURCE_TYPE, {
      InventoryConfigurations: [item],
    });

    expect(at(canonical, 'InventoryConfigurations', 0, 'Destination')).toEqual({
      BucketAccountId: '123456789012',
    });
  });

  it('...while a destination WITH a bucket still folds', () => {
    const canonical = provider.canonicalizeDesiredProperties(RESOURCE_TYPE, {
      InventoryConfigurations: [
        {
          Id: 'i1',
          Enabled: true,
          IncludedObjectVersions: 'All',
          ScheduleFrequency: 'Daily',
          Destination: { BucketAccountId: '123456789012', BucketArn: DEST_ARN },
        },
      ],
    });

    expect(at(canonical, 'InventoryConfigurations', 0, 'Destination')).toEqual({
      BucketArn: DEST_ARN,
      BucketAccountId: '123456789012',
      Format: 'CSV',
    });
  });
});

describe('issue #1751: a declared but unusable inventory Enabled', () => {
  const inventoryWithEnabled = (enabled: unknown) => ({
    Id: 'i1',
    Enabled: enabled,
    IncludedObjectVersions: 'All',
    ScheduleFrequency: 'Daily',
    Destination: { BucketArn: DEST_ARN, Format: 'CSV' },
  });

  // Keep `null`: it is the one shape a `??` read treats as absent.
  for (const value of [null, '', '   ', 'yes', 1, [], {}]) {
    it(`skips the item and warns on UPDATE (${JSON.stringify(value)})`, async () => {
      const properties = {
        BucketName: BUCKET,
        InventoryConfigurations: [inventoryWithEnabled(value)],
      };

      const result = await provider.update(
        'B',
        BUCKET,
        RESOURCE_TYPE,
        properties,
        { BucketName: BUCKET, InventoryConfigurations: [LIVE_INVENTORY] },
        STATE_REPLAY
      );

      expect(sentCommands(PutBucketInventoryConfigurationCommand)).toHaveLength(0);
      expect(at(result.effectiveProperties, 'InventoryConfigurations')).toEqual([LIVE_INVENTORY]);
      const warnings = childLogger.warn.mock.calls
        .map((c) => String(c[0]))
        .filter((m) => m.includes('Enabled'));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('must be a boolean');
      expect(warnings[0]).toContain('Skipping this inventory configuration');
    });

    it(`REFUSES on a template-path create (${JSON.stringify(value)})`, async () => {
      await expect(
        provider.create('B', RESOURCE_TYPE, {
          BucketName: BUCKET,
          InventoryConfigurations: [inventoryWithEnabled(value)],
        })
      ).rejects.toThrow(/InventoryConfigurations\[\]\.Enabled must be a boolean/);
    });
  }

  for (const [declared, sent] of [
    ['false', false],
    ['False', false],
    ['true', true],
    [false, false],
    [true, true],
  ] as const) {
    it(`sends and records the COERCED value for ${JSON.stringify(declared)}`, async () => {
      const properties = {
        BucketName: BUCKET,
        InventoryConfigurations: [inventoryWithEnabled(declared)],
      };

      const result = await provider.update('B', BUCKET, RESOURCE_TYPE, properties, {
        BucketName: BUCKET,
        InventoryConfigurations: [LIVE_INVENTORY],
      });

      expect(
        at(
          sentCommands(PutBucketInventoryConfigurationCommand)[0]!.input,
          'InventoryConfiguration',
          'IsEnabled'
        )
      ).toBe(sent);
      const recordedEnabled = at(
        result.effectiveProperties ?? properties,
        'InventoryConfigurations',
        0,
        'Enabled'
      );
      expect(recordedEnabled).toBe(sent);
      expect(
        at(
          provider.canonicalizeDesiredProperties(RESOURCE_TYPE, properties),
          'InventoryConfigurations',
          0,
          'Enabled'
        )
      ).toBe(sent);
      expect(at(properties['InventoryConfigurations'], 0, 'Enabled')).toBe(declared);
      expect(
        childLogger.warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('Enabled'))
      ).toHaveLength(0);
    });
  }

  for (const value of [null, '', '   ', 'yes', 1, [], {}]) {
    it(`the twin leaves an unusable value untouched (${JSON.stringify(value)})`, () => {
      expect(
        at(
          provider.canonicalizeDesiredProperties(RESOURCE_TYPE, {
            InventoryConfigurations: [inventoryWithEnabled(value)],
          }),
          'InventoryConfigurations',
          0,
          'Enabled'
        )
      ).toEqual(value);
    });
  }
});
