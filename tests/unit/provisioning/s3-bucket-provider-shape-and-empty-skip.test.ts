import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  PutBucketInventoryConfigurationCommand,
  PutBucketLifecycleConfigurationCommand,
  GetBucketLifecycleConfigurationCommand,
  GetBucketCorsCommand,
  DeleteBucketLifecycleCommand,
  PutBucketCorsCommand,
  DeleteBucketCorsCommand,
  PutBucketEncryptionCommand,
  DeleteBucketEncryptionCommand,
  PutBucketOwnershipControlsCommand,
  DeleteBucketOwnershipControlsCommand,
  PutBucketWebsiteCommand,
  DeleteBucketWebsiteCommand,
  PutBucketReplicationCommand,
  DeleteBucketReplicationCommand,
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
const BUCKET = 'shape-and-empty-skip-bucket';
const DEST_ARN = 'arn:aws:s3:::inventory-dest';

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

function at(value: unknown, ...path: Array<string | number>): unknown {
  let current: unknown = value;
  for (const segment of path) {
    if (current === null || current === undefined) return undefined;
    current = (current as Record<string | number, unknown>)[segment];
  }
  return current;
}

const inventoryItem = (extra: Record<string, unknown>) => ({
  Id: 'i1',
  Enabled: true,
  IncludedObjectVersions: 'All',
  Destination: { BucketArn: DEST_ARN, Format: 'CSV', Prefix: 'live/' },
  ...extra,
});

const LIVE_INVENTORY = inventoryItem({ ScheduleFrequency: 'Weekly' });

const MALFORMED = ['   ', null, 1, ['Daily'], { 'Fn::If': ['C', 'Daily', 'Weekly'] }];

async function updateInventory(
  desired: Record<string, unknown>,
  context?: Record<string, unknown>
) {
  const properties = { BucketName: BUCKET, InventoryConfigurations: [desired] };
  const result = await provider.update(
    'B',
    BUCKET,
    RESOURCE_TYPE,
    properties,
    { BucketName: BUCKET, InventoryConfigurations: [LIVE_INVENTORY] },
    context
  );
  return { result, properties };
}

const STATE_REPLAY = { replayingState: true } as const;

describe('#1686 UPDATE: inventory schedule is recorded in the CFn spelling', () => {
  it('records ScheduleFrequency and DROPS Schedule when only the SDK spelling is declared', async () => {
    const desired = inventoryItem({ Schedule: { Frequency: 'Daily' } });
    const { result } = await updateInventory(desired);

    const sent = sentCommands(PutBucketInventoryConfigurationCommand);
    expect(sent).toHaveLength(1);
    expect(at(sent[0]!.input, 'InventoryConfiguration', 'Schedule', 'Frequency')).toBe('Daily');

    const recorded = at(result.effectiveProperties?.['InventoryConfigurations'], 0) as Record<
      string,
      unknown
    >;
    expect(recorded['ScheduleFrequency']).toBe('Daily');
    expect('Schedule' in recorded).toBe(false);
  });

  for (const value of MALFORMED) {
    it(`drops Schedule alongside the fall-through value (ScheduleFrequency=${JSON.stringify(value)})`, async () => {
      const desired = inventoryItem({
        ScheduleFrequency: value,
        Schedule: { Frequency: 'Daily' },
      });
      const { result } = await updateInventory(desired, STATE_REPLAY);

      const sent = sentCommands(PutBucketInventoryConfigurationCommand);
      expect(sent).toHaveLength(1);
      const onTheWire = at(sent[0]!.input, 'InventoryConfiguration', 'Schedule', 'Frequency');
      expect(onTheWire).toBe('Daily');

      const recorded = at(result.effectiveProperties?.['InventoryConfigurations'], 0) as Record<
        string,
        unknown
      >;
      expect(recorded['ScheduleFrequency']).toBe(onTheWire);
      expect('Schedule' in recorded).toBe(false);
    });
  }

  it('drops a redundant Schedule even when ScheduleFrequency is well-formed and wins', async () => {
    const desired = inventoryItem({
      ScheduleFrequency: 'Daily',
      Schedule: { Frequency: 'Weekly' },
    });
    const { result } = await updateInventory(desired);

    const sent = sentCommands(PutBucketInventoryConfigurationCommand);
    expect(at(sent[0]!.input, 'InventoryConfiguration', 'Schedule', 'Frequency')).toBe('Daily');

    const recorded = at(result.effectiveProperties?.['InventoryConfigurations'], 0) as Record<
      string,
      unknown
    >;
    expect(recorded['ScheduleFrequency']).toBe('Daily');
    expect('Schedule' in recorded).toBe(false);
  });

  it('answers NO effectiveProperties for an ordinary CFn-spelled item', async () => {
    const desired = inventoryItem({ ScheduleFrequency: 'Daily' });
    const { result } = await updateInventory(desired);

    expect(sentCommands(PutBucketInventoryConfigurationCommand)).toHaveLength(1);
    expect(result.effectiveProperties).toBeUndefined();
  });

  it('does NOT mutate the caller-supplied desired bag', async () => {
    const desired = inventoryItem({ Schedule: { Frequency: 'Daily' } });
    const before = JSON.parse(JSON.stringify(desired));
    const { properties } = await updateInventory(desired);

    expect(properties['InventoryConfigurations']).toEqual([before]);
    expect(at(properties, 'InventoryConfigurations', 0, 'Schedule', 'Frequency')).toBe('Daily');
  });

  it('converges: the recorded item matches a readback-shaped snapshot', async () => {
    const desired = inventoryItem({ Schedule: { Frequency: 'Daily' } });
    const { result } = await updateInventory(desired);

    // The snapshot needs `Enabled`: the readback always emits it, and a differing key count reads
    // as drift.
    const awsCurrent = {
      BucketName: BUCKET,
      InventoryConfigurations: [
        {
          Id: 'i1',
          Enabled: true,
          IncludedObjectVersions: 'All',
          Destination: { BucketArn: DEST_ARN, Format: 'CSV', Prefix: 'live/' },
          ScheduleFrequency: 'Daily',
        },
      ],
    };

    const drifts = calculateResourceDrift(
      result.effectiveProperties as Record<string, unknown>,
      awsCurrent
    );
    expect(drifts).toEqual([]);
  });
});

describe('#1671 UPDATE: an empty rules collection skips the Put and records the previous value', () => {
  const LIVE_LIFECYCLE = {
    Rules: [{ Id: 'expire-30', Status: 'Enabled', Prefix: 'logs/', ExpirationInDays: 30 }],
  };
  const LIVE_CORS = {
    CorsRules: [{ Id: 'cors-a', AllowedMethods: ['GET'], AllowedOrigins: ['https://example.com'] }],
  };

  it('lifecycle: no Put, no Delete, and the PREVIOUS configuration is recorded', async () => {
    const properties = { BucketName: BUCKET, LifecycleConfiguration: { Rules: [] } };
    const result = await provider.update('B', BUCKET, RESOURCE_TYPE, properties, {
      BucketName: BUCKET,
      LifecycleConfiguration: LIVE_LIFECYCLE,
    });

    expect(sentCommands(PutBucketLifecycleConfigurationCommand)).toHaveLength(0);
    expect(sentCommands(DeleteBucketLifecycleCommand)).toHaveLength(0);

    expect(result.effectiveProperties?.['LifecycleConfiguration']).toEqual(LIVE_LIFECYCLE);
    expect(at(result.effectiveProperties, 'LifecycleConfiguration', 'Rules')).toHaveLength(1);
  });

  it('CORS: no Put, no Delete, and the PREVIOUS configuration is recorded', async () => {
    const properties = { BucketName: BUCKET, CorsConfiguration: { CorsRules: [] } };
    const result = await provider.update('B', BUCKET, RESOURCE_TYPE, properties, {
      BucketName: BUCKET,
      CorsConfiguration: LIVE_CORS,
    });

    expect(sentCommands(PutBucketCorsCommand)).toHaveLength(0);
    expect(sentCommands(DeleteBucketCorsCommand)).toHaveLength(0);

    expect(result.effectiveProperties?.['CorsConfiguration']).toEqual(LIVE_CORS);
  });

  it('announces the skip, naming the property and the remedy', async () => {
    const properties = { BucketName: BUCKET, LifecycleConfiguration: { Rules: [] } };
    await provider.update('B', BUCKET, RESOURCE_TYPE, properties, {
      BucketName: BUCKET,
      LifecycleConfiguration: LIVE_LIFECYCLE,
    });

    const warned = childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toContain('LifecycleConfiguration.Rules');
    expect(warned).toMatch(/declares no rules/i);
    expect(warned).toContain('recording the previously-applied value');
    expect(warned).toContain('remove the whole LifecycleConfiguration property');
  });

  it('announces the CORS skip with its OWN joined path literal', async () => {
    const properties = { BucketName: BUCKET, CorsConfiguration: { CorsRules: [] } };
    await provider.update('B', BUCKET, RESOURCE_TYPE, properties, {
      BucketName: BUCKET,
      CorsConfiguration: LIVE_CORS,
    });

    const warned = childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toContain('CorsConfiguration.CorsRules');
    expect(warned).not.toContain('LifecycleConfiguration');
  });

  it('says nothing was applied before when the previous side declared none', async () => {
    const properties = { BucketName: BUCKET, LifecycleConfiguration: { Rules: [] } };
    await provider.update('B', BUCKET, RESOURCE_TYPE, properties, { BucketName: BUCKET });

    const warned = childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toContain('nothing was applied before');
    expect(warned).not.toContain('recording the previously-applied value');
  });

  it('CORS: says nothing was applied before when ITS previous side declared none', async () => {
    const properties = { BucketName: BUCKET, CorsConfiguration: { CorsRules: [] } };
    const result = await provider.update('B', BUCKET, RESOURCE_TYPE, properties, {
      BucketName: BUCKET,
    });

    const warned = childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toContain('CorsConfiguration.CorsRules');
    expect(warned).toContain('nothing was applied before');
    expect(result.effectiveProperties?.['CorsConfiguration']).toBeUndefined();
  });

  it('also fires for an ABSENT / non-array collection, without claiming "empty array"', async () => {
    const properties = {
      BucketName: BUCKET,
      LifecycleConfiguration: { Rules: { 'Fn::If': ['C', [], []] } } as unknown as {
        Rules: Array<Record<string, unknown>>;
      },
    };
    const result = await provider.update('B', BUCKET, RESOURCE_TYPE, properties, {
      BucketName: BUCKET,
      LifecycleConfiguration: LIVE_LIFECYCLE,
    });

    expect(sentCommands(PutBucketLifecycleConfigurationCommand)).toHaveLength(0);
    expect(sentCommands(DeleteBucketLifecycleCommand)).toHaveLength(0);
    expect(result.effectiveProperties?.['LifecycleConfiguration']).toEqual(LIVE_LIFECYCLE);
    const warned = childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toMatch(/declares no rules/i);
    expect(warned).not.toMatch(/empty array/i);
  });

  it('records the key as REMOVED when the previous side declared none', async () => {
    const properties = { BucketName: BUCKET, LifecycleConfiguration: { Rules: [] } };
    const result = await provider.update('B', BUCKET, RESOURCE_TYPE, properties, {
      BucketName: BUCKET,
    });

    expect(sentCommands(PutBucketLifecycleConfigurationCommand)).toHaveLength(0);
    expect(sentCommands(DeleteBucketLifecycleCommand)).toHaveLength(0);
    expect(result.effectiveProperties).toBeDefined();
    expect(result.effectiveProperties?.['LifecycleConfiguration']).toBeUndefined();
  });

  it('control: a NON-empty rules array is still applied, with no override recorded', async () => {
    const properties = {
      BucketName: BUCKET,
      LifecycleConfiguration: {
        Rules: [{ Id: 'expire-1', Status: 'Enabled', Prefix: 'tmp/', ExpirationInDays: 1 }],
      },
    };
    const result = await provider.update('B', BUCKET, RESOURCE_TYPE, properties, {
      BucketName: BUCKET,
      LifecycleConfiguration: LIVE_LIFECYCLE,
    });

    expect(sentCommands(PutBucketLifecycleConfigurationCommand)).toHaveLength(1);
    expect(result.effectiveProperties?.['LifecycleConfiguration']).toBeUndefined();
  });

  it('control: REMOVING the property entirely still Deletes the configuration', async () => {
    const properties = { BucketName: BUCKET };
    await provider.update('B', BUCKET, RESOURCE_TYPE, properties, {
      BucketName: BUCKET,
      LifecycleConfiguration: LIVE_LIFECYCLE,
    });

    expect(sentCommands(DeleteBucketLifecycleCommand)).toHaveLength(1);
    expect(sentCommands(PutBucketLifecycleConfigurationCommand)).toHaveLength(0);
  });
});

describe('#1713 UPDATE: an empty BucketEncryption / OwnershipControls collection skips instead of DELETING', () => {
  const LIVE_ENCRYPTION = {
    ServerSideEncryptionConfiguration: [
      {
        ServerSideEncryptionByDefault: {
          SSEAlgorithm: 'aws:kms',
          KMSMasterKeyID: 'arn:aws:kms:us-east-1:123456789012:key/abc',
        },
      },
    ],
  };
  const LIVE_OWNERSHIP = { Rules: [{ ObjectOwnership: 'BucketOwnerPreferred' }] };

  it('encryption: no Put, NO DeleteBucketEncryption, and the PREVIOUS configuration is recorded', async () => {
    const properties = {
      BucketName: BUCKET,
      BucketEncryption: { ServerSideEncryptionConfiguration: [] },
    };
    const result = await provider.update('B', BUCKET, RESOURCE_TYPE, properties, {
      BucketName: BUCKET,
      BucketEncryption: LIVE_ENCRYPTION,
    });

    expect(sentCommands(DeleteBucketEncryptionCommand)).toHaveLength(0);
    expect(sentCommands(PutBucketEncryptionCommand)).toHaveLength(0);
    expect(result.effectiveProperties?.['BucketEncryption']).toEqual(LIVE_ENCRYPTION);
  });

  it('ownership: no Put, NO DeleteBucketOwnershipControls, and the PREVIOUS configuration is recorded', async () => {
    const properties = { BucketName: BUCKET, OwnershipControls: { Rules: [] } };
    const result = await provider.update('B', BUCKET, RESOURCE_TYPE, properties, {
      BucketName: BUCKET,
      OwnershipControls: LIVE_OWNERSHIP,
    });

    expect(sentCommands(DeleteBucketOwnershipControlsCommand)).toHaveLength(0);
    expect(sentCommands(PutBucketOwnershipControlsCommand)).toHaveLength(0);
    expect(result.effectiveProperties?.['OwnershipControls']).toEqual(LIVE_OWNERSHIP);
  });

  it('drift --revert: the SAME empty bag DELETES, because it is an AWS readback', async () => {
    mockSend.mockImplementation(sendAnsweringNoBucket);
    const properties = {
      BucketName: BUCKET,
      BucketEncryption: { ServerSideEncryptionConfiguration: [] },
      OwnershipControls: { Rules: [] },
    };
    const result = await provider.update(
      'B',
      BUCKET,
      RESOURCE_TYPE,
      properties,
      {
        BucketName: BUCKET,
        BucketEncryption: LIVE_ENCRYPTION,
        OwnershipControls: LIVE_OWNERSHIP,
      },
      { desiredFromAwsReadback: true }
    );

    expect(sentCommands(DeleteBucketEncryptionCommand)).toHaveLength(1);
    expect(sentCommands(DeleteBucketOwnershipControlsCommand)).toHaveLength(1);
    expect(result.effectiveProperties?.['BucketEncryption']).toBeUndefined();
    expect(result.effectiveProperties?.['OwnershipControls']).toBeUndefined();
  });

  it('drift --revert also removes an out-of-band LIFECYCLE / CORS rule', async () => {
    mockSend.mockImplementation(sendAnsweringNoBucket);
    const properties = {
      BucketName: BUCKET,
      LifecycleConfiguration: { Rules: [] },
      CorsConfiguration: { CorsRules: [] },
    };
    const result = await provider.update(
      'B',
      BUCKET,
      RESOURCE_TYPE,
      properties,
      {
        BucketName: BUCKET,
        LifecycleConfiguration: {
          Rules: [{ Id: 'expire-30', Status: 'Enabled', Prefix: 'logs/', ExpirationInDays: 30 }],
        },
        CorsConfiguration: {
          CorsRules: [{ Id: 'cors-a', AllowedMethods: ['GET'], AllowedOrigins: ['https://x.test'] }],
        },
      },
      { desiredFromAwsReadback: true }
    );

    expect(sentCommands(DeleteBucketLifecycleCommand)).toHaveLength(1);
    expect(sentCommands(DeleteBucketCorsCommand)).toHaveLength(1);
    expect(sentCommands(PutBucketLifecycleConfigurationCommand)).toHaveLength(0);
    expect(sentCommands(PutBucketCorsCommand)).toHaveLength(0);
    expect(result.effectiveProperties?.['LifecycleConfiguration']).toBeUndefined();
    expect(result.effectiveProperties?.['CorsConfiguration']).toBeUndefined();
  });

  it('drift --revert removes an out-of-band WEBSITE / REPLICATION recorded as {} (#8568)', async () => {
    mockSend.mockImplementation(sendAnsweringNoBucket);
    await provider.update(
      'B',
      BUCKET,
      RESOURCE_TYPE,
      { BucketName: BUCKET, WebsiteConfiguration: {}, ReplicationConfiguration: {} },
      {
        BucketName: BUCKET,
        WebsiteConfiguration: { IndexDocument: 'index.html' },
        ReplicationConfiguration: {
          Role: 'arn:aws:iam::123456789012:role/r',
          Rules: [{ Status: 'Enabled', Destination: { Bucket: 'arn:aws:s3:::dest' } }],
        },
      },
      { desiredFromAwsReadback: true }
    );
    expect(sentCommands(DeleteBucketWebsiteCommand)).toHaveLength(1);
    expect(sentCommands(DeleteBucketReplicationCommand)).toHaveLength(1);
    expect(sentCommands(PutBucketWebsiteCommand)).toHaveLength(0);
    expect(sentCommands(PutBucketReplicationCommand)).toHaveLength(0);
  });

  it('control: a template-path {} website is not turned into a Delete (#8568)', async () => {
    mockSend.mockImplementation(sendAnsweringNoBucket);
    await provider
      .update(
        'B',
        BUCKET,
        RESOURCE_TYPE,
        { BucketName: BUCKET, WebsiteConfiguration: {} },
        { BucketName: BUCKET, WebsiteConfiguration: { IndexDocument: 'index.html' } }
      )
      .catch(() => undefined);
    expect(sentCommands(DeleteBucketWebsiteCommand)).toHaveLength(0);
  });

  it('control: REMOVING the property entirely still Deletes both configurations', async () => {
    const properties = { BucketName: BUCKET };
    await provider.update('B', BUCKET, RESOURCE_TYPE, properties, {
      BucketName: BUCKET,
      BucketEncryption: LIVE_ENCRYPTION,
      OwnershipControls: LIVE_OWNERSHIP,
    });

    expect(sentCommands(DeleteBucketEncryptionCommand)).toHaveLength(1);
    expect(sentCommands(DeleteBucketOwnershipControlsCommand)).toHaveLength(1);
  });

  it('control: the readCurrentState placeholder round-trip still issues NO call', async () => {
    const placeholder = {
      BucketName: BUCKET,
      BucketEncryption: { ServerSideEncryptionConfiguration: [] },
      OwnershipControls: { Rules: [] },
    };
    const result = await provider.update('B', BUCKET, RESOURCE_TYPE, placeholder, placeholder);

    expect(sentCommands(DeleteBucketEncryptionCommand)).toHaveLength(0);
    expect(sentCommands(PutBucketEncryptionCommand)).toHaveLength(0);
    expect(sentCommands(DeleteBucketOwnershipControlsCommand)).toHaveLength(0);
    expect(sentCommands(PutBucketOwnershipControlsCommand)).toHaveLength(0);
    expect(result.effectiveProperties?.['BucketEncryption']).toBeUndefined();
  });

  it('control: a MALFORMED block is not read as empty and still reaches the applier', async () => {
    const properties = {
      BucketName: BUCKET,
      BucketEncryption: { ServerSideEncryptionConfiguration: 'not-an-array' },
    };
    await expect(
      provider.update('B', BUCKET, RESOURCE_TYPE, properties, {
        BucketName: BUCKET,
        BucketEncryption: LIVE_ENCRYPTION,
      })
    ).rejects.toThrow();

    expect(sentCommands(DeleteBucketEncryptionCommand)).toHaveLength(0);
  });
});

describe('#1718 CREATE: an empty rules collection skips the Put and SAYS SO', () => {
  const emptyLifecycleWarnings = () =>
    childLogger.warn.mock.calls
      .map((c) => String(c[0]))
      .filter((m) => m.includes('LifecycleConfiguration.Rules declares no rules'));
  const emptyCorsWarnings = () =>
    childLogger.warn.mock.calls
      .map((c) => String(c[0]))
      .filter((m) => m.includes('CorsConfiguration.CorsRules declares no rules'));

  it('lifecycle: no Put, no Delete, and a warning naming the property', async () => {
    const properties = { BucketName: BUCKET, LifecycleConfiguration: { Rules: [] } };

    const result = await provider.create('B', RESOURCE_TYPE, properties);

    expect(sentCommands(PutBucketLifecycleConfigurationCommand)).toHaveLength(0);
    expect(sentCommands(DeleteBucketLifecycleCommand)).toHaveLength(0);
    expect(emptyLifecycleWarnings()).toHaveLength(1);
    expect(emptyLifecycleWarnings()[0]).toMatch(/Creating the bucket WITHOUT the declared/);
    expect(result.effectiveProperties).toBeUndefined();
  });

  it('CORS: no Put, no Delete, and a warning naming the property', async () => {
    const properties = { BucketName: BUCKET, CorsConfiguration: { CorsRules: [] } };

    const result = await provider.create('B', RESOURCE_TYPE, properties);

    expect(sentCommands(PutBucketCorsCommand)).toHaveLength(0);
    expect(sentCommands(DeleteBucketCorsCommand)).toHaveLength(0);
    expect(emptyCorsWarnings()).toHaveLength(1);
    expect(result.effectiveProperties).toBeUndefined();
  });

  it('converges: the record matches what the REAL readCurrentState emits', async () => {
    // Use the real readCurrentState: comparing against a copy of `properties` would be
    // tautological.
    const properties = {
      BucketName: BUCKET,
      LifecycleConfiguration: { Rules: [] },
      CorsConfiguration: { CorsRules: [] },
    };
    const result = await provider.create('B', RESOURCE_TYPE, properties);
    const recorded = result.effectiveProperties ?? properties;

    mockSend.mockImplementation((cmd: unknown) => {
      if (cmd instanceof GetBucketLifecycleConfigurationCommand) {
        return Promise.reject(Object.assign(new Error('no lifecycle'), {
          name: 'NoSuchLifecycleConfiguration',
        }));
      }
      if (cmd instanceof GetBucketCorsCommand) {
        return Promise.reject(Object.assign(new Error('no cors'), {
          name: 'NoSuchCORSConfiguration',
        }));
      }
      return Promise.resolve({});
    });
    const awsCurrent = (await provider.readCurrentState(BUCKET, 'B', RESOURCE_TYPE)) as Record<string, unknown> | undefined;

    expect(awsCurrent?.['LifecycleConfiguration']).toEqual({ Rules: [] });
    expect(awsCurrent?.['CorsConfiguration']).toEqual({ CorsRules: [] });
    expect(
      calculateResourceDrift(recorded, awsCurrent as Record<string, unknown>)
    ).toEqual([]);
    // calculateResourceDrift walks state keys only, so a dropped key looks converged; assert the
    // keys are kept.
    expect(recorded).toHaveProperty('LifecycleConfiguration');
    expect(recorded).toHaveProperty('CorsConfiguration');
    expect((recorded as Record<string, unknown>)['LifecycleConfiguration']).toEqual({ Rules: [] });
    expect((recorded as Record<string, unknown>)['CorsConfiguration']).toEqual({ CorsRules: [] });
    expect((recorded as Record<string, unknown>)['LifecycleConfiguration']).toEqual(
      awsCurrent?.['LifecycleConfiguration']
    );
    expect((recorded as Record<string, unknown>)['CorsConfiguration']).toEqual(
      awsCurrent?.['CorsConfiguration']
    );
  });

  it('control: a NON-empty collection applies and warns nothing', async () => {
    const properties = {
      BucketName: BUCKET,
      LifecycleConfiguration: { Rules: [{ Id: 'r1', Status: 'Enabled', ExpirationInDays: 30 }] },
      CorsConfiguration: {
        CorsRules: [{ AllowedMethods: ['GET'], AllowedOrigins: ['*'] }],
      },
    };

    await provider.create('B', RESOURCE_TYPE, properties);

    expect(sentCommands(PutBucketLifecycleConfigurationCommand)).toHaveLength(1);
    expect(sentCommands(PutBucketCorsCommand)).toHaveLength(1);
    expect(emptyLifecycleWarnings()).toHaveLength(0);
    expect(emptyCorsWarnings()).toHaveLength(0);
  });

  it('control: an ABSENT collection is the ordinary no-configuration path, not a skip', async () => {
    await provider.create('B', RESOURCE_TYPE, { BucketName: BUCKET });

    expect(sentCommands(PutBucketLifecycleConfigurationCommand)).toHaveLength(0);
    expect(emptyLifecycleWarnings()).toHaveLength(0);
    expect(emptyCorsWarnings()).toHaveLength(0);
  });
});

describe('#1707 UPDATE: a substituted destination Format converges after the fold', () => {
  it('a malformed Format records the CSV the wire sent', async () => {
    const desired = {
      Id: 'i1',
      Enabled: true,
      IncludedObjectVersions: 'All',
      ScheduleFrequency: 'Weekly',
      Destination: { BucketArn: DEST_ARN, Format: 42, Prefix: 'live/' },
    };
    const { result } = await updateInventory(desired, STATE_REPLAY);

    const sent = sentCommands(PutBucketInventoryConfigurationCommand);
    expect(
      at(sent[0]!.input, 'InventoryConfiguration', 'Destination', 'S3BucketDestination', 'Format')
    ).toBe('CSV');

    const awsCurrent = {
      BucketName: BUCKET,
      InventoryConfigurations: [
        {
          Id: 'i1',
          Enabled: true,
          IncludedObjectVersions: 'All',
          ScheduleFrequency: 'Weekly',
          Destination: { BucketArn: DEST_ARN, Format: 'CSV', Prefix: 'live/' },
        },
      ],
    };
    expect(
      calculateResourceDrift(result.effectiveProperties as Record<string, unknown>, awsCurrent)
    ).toEqual([]);
  });

  it('the DECLARED spelling does NOT converge — the row above has teeth', async () => {
    const desired = {
      Id: 'i1',
      Enabled: true,
      IncludedObjectVersions: 'All',
      ScheduleFrequency: 'Weekly',
      Destination: { BucketArn: DEST_ARN, Format: 42, Prefix: 'live/' },
    };
    const awsCurrent = {
      BucketName: BUCKET,
      InventoryConfigurations: [
        {
          Id: 'i1',
          Enabled: true,
          IncludedObjectVersions: 'All',
          ScheduleFrequency: 'Weekly',
          Destination: { BucketArn: DEST_ARN, Format: 'CSV', Prefix: 'live/' },
        },
      ],
    };

    const drifts = calculateResourceDrift(
      { BucketName: BUCKET, InventoryConfigurations: [desired] },
      awsCurrent
    );
    expect(drifts).not.toEqual([]);
  });
});
