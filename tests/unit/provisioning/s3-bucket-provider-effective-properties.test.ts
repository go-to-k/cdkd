import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  PutBucketIntelligentTieringConfigurationCommand,
  PutBucketLifecycleConfigurationCommand,
  PutBucketVersioningCommand,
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

/**
 * The us-east-1 pre-flight must find no bucket: an existing one under an explicit BucketName is
 * refused.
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

/**
 * Object Lock is proven only by the GetObjectLockConfiguration read-back, not by the
 * ObjectLockEnabled property.
 */
function sendAnsweringLocked(cmd: unknown): Promise<unknown> {
  if (
    (cmd as { constructor: { name: string } }).constructor.name ===
    'GetObjectLockConfigurationCommand'
  ) {
    return Promise.resolve({ ObjectLockConfiguration: { ObjectLockEnabled: 'Enabled' } });
  }
  return sendAnsweringNoBucket(cmd);
}

const RESOURCE_TYPE = 'AWS::S3::Bucket';
const BUCKET = 'effective-properties-bucket';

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

const MALFORMED = ['   ', null, 1, ['Enabled'], { 'Fn::If': ['C', 'Enabled', 'Disabled'] }];

const TIERINGS = [{ AccessTier: 'ARCHIVE_ACCESS', Days: 90 }];

const liveLifecycle = { Rules: [{ Id: 'r1', Status: 'Disabled', ExpirationInDays: 30 }] };
const malformedLifecycle = (value: unknown) => ({
  Rules: [{ Id: 'r1', Status: value, ExpirationInDays: 30 }],
});

const STATE_REPLAY = { replayingState: true } as const;

describe('UPDATE: a skipped WHOLE-Put records the PREVIOUS value', () => {
  for (const value of MALFORMED) {
    it(`lifecycle: retains the previously applied configuration (${JSON.stringify(value)})`, async () => {
      const properties = { BucketName: BUCKET, LifecycleConfiguration: malformedLifecycle(value) };
      const previousProperties = { BucketName: BUCKET, LifecycleConfiguration: liveLifecycle };

      const result = await provider.update(
        'B',
        BUCKET,
        RESOURCE_TYPE,
        properties,
        { ...previousProperties },
        STATE_REPLAY
      );

      expect(sentCommands(PutBucketLifecycleConfigurationCommand)).toHaveLength(0);
      expect(result.effectiveProperties?.['LifecycleConfiguration']).toEqual(liveLifecycle);
      expect(result.effectiveProperties?.['BucketName']).toBe(BUCKET);
    });
  }

  it('lifecycle: an UNRESOLVED INTRINSIC Filter retains the previous configuration', async () => {
    const properties = {
      BucketName: BUCKET,
      LifecycleConfiguration: {
        Rules: [{ Id: 'r1', Status: 'Enabled', ExpirationInDays: 30, Filter: { Ref: 'Scope' } }],
      },
    };
    const previousProperties = { BucketName: BUCKET, LifecycleConfiguration: liveLifecycle };

    const result = await provider.update(
      'B',
      BUCKET,
      RESOURCE_TYPE,
      properties,
      { ...previousProperties },
      STATE_REPLAY
    );

    expect(sentCommands(PutBucketLifecycleConfigurationCommand)).toHaveLength(0);
    expect(result.effectiveProperties?.['LifecycleConfiguration']).toEqual(liveLifecycle);
  });

  it('lifecycle: an ABSENT previous value removes the key rather than recording undefined', async () => {
    const properties = { BucketName: BUCKET, LifecycleConfiguration: malformedLifecycle(1) };

    const result = await provider.update(
      'B',
      BUCKET,
      RESOURCE_TYPE,
      properties,
      { BucketName: BUCKET },
      STATE_REPLAY
    );

    expect(result.effectiveProperties).toBeDefined();
    // `in`, not a value compare: an explicit `undefined` passes a value assertion, but
    // JSON.stringify drops the key.
    expect('LifecycleConfiguration' in result.effectiveProperties!).toBe(false);
  });

  it('versioning: a skipped PutBucketVersioning retains the previous block', async () => {
    const properties = { BucketName: BUCKET, VersioningConfiguration: { Status: ['Enabled'] } };
    const previousProperties = {
      BucketName: BUCKET,
      VersioningConfiguration: { Status: 'Enabled' },
    };

    const result = await provider.update(
      'B',
      BUCKET,
      RESOURCE_TYPE,
      properties,
      { ...previousProperties },
      { replayingState: true }
    );

    expect(sentCommands(PutBucketVersioningCommand)).toHaveLength(0);
    expect(result.effectiveProperties?.['VersioningConfiguration']).toEqual({ Status: 'Enabled' });
  });

  it('versioning: Object Lock blocking a suspend records the still-Enabled previous block', async () => {
    mockSend.mockImplementation(sendAnsweringLocked);
    const previousProperties = {
      BucketName: BUCKET,
      ObjectLockEnabled: true,
      VersioningConfiguration: { Status: 'Enabled' },
    };
    const properties = {
      BucketName: BUCKET,
      ObjectLockEnabled: true,
      VersioningConfiguration: { Status: 'Suspended' },
    };

    const result = await provider.update('B', BUCKET, RESOURCE_TYPE, properties, {
      ...previousProperties,
    });

    expect(sentCommands(PutBucketVersioningCommand)).toHaveLength(0);
    expect(result.effectiveProperties?.['VersioningConfiguration']).toEqual({ Status: 'Enabled' });
  });
});

describe('UPDATE: a skipped PER-ITEM Put substitutes that item IN PLACE', () => {
  it('intelligent tiering: keeps the previous item, in the DESIRED position', async () => {
    // Skipped item first in desired, last in previous: otherwise appending instead of substituting
    // in place would also pass.
    const previousBad = { Id: 'bad', Status: 'Disabled', Tierings: TIERINGS };
    const properties = {
      BucketName: BUCKET,
      IntelligentTieringConfigurations: [
        { Id: 'bad', Status: 1, Tierings: TIERINGS },
        { Id: 'good', Status: 'Enabled', Tierings: TIERINGS },
      ],
    };
    const previousProperties = {
      BucketName: BUCKET,
      IntelligentTieringConfigurations: [
        { Id: 'good', Status: 'Disabled', Tierings: TIERINGS },
        previousBad,
      ],
    };

    const result = await provider.update(
      'B',
      BUCKET,
      RESOURCE_TYPE,
      properties,
      { ...previousProperties },
      STATE_REPLAY
    );

    const sent = sentCommands(PutBucketIntelligentTieringConfigurationCommand);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.input['Id']).toBe('good');

    expect(result.effectiveProperties?.['IntelligentTieringConfigurations']).toEqual([
      previousBad,
      { Id: 'good', Status: 'Enabled', Tierings: TIERINGS },
    ]);
  });

  it('intelligent tiering: a skipped ADD is DROPPED, since AWS holds nothing for that Id', async () => {
    const properties = {
      BucketName: BUCKET,
      IntelligentTieringConfigurations: [
        { Id: 'added', Status: 1, Tierings: TIERINGS },
        { Id: 'good', Status: 'Enabled', Tierings: TIERINGS },
      ],
    };
    const previousProperties = {
      BucketName: BUCKET,
      IntelligentTieringConfigurations: [{ Id: 'good', Status: 'Disabled', Tierings: TIERINGS }],
    };

    const result = await provider.update(
      'B',
      BUCKET,
      RESOURCE_TYPE,
      properties,
      { ...previousProperties },
      STATE_REPLAY
    );

    expect(result.effectiveProperties?.['IntelligentTieringConfigurations']).toEqual([
      { Id: 'good', Status: 'Enabled', Tierings: TIERINGS },
    ]);
  });

  it('intelligent tiering: every item skipped with NO previous array removes the key', async () => {
    const properties = {
      BucketName: BUCKET,
      IntelligentTieringConfigurations: [{ Id: 'added', Status: 1, Tierings: TIERINGS }],
    };

    const result = await provider.update(
      'B',
      BUCKET,
      RESOURCE_TYPE,
      properties,
      { BucketName: BUCKET },
      STATE_REPLAY
    );

    expect(result.effectiveProperties).toBeDefined();
    expect('IntelligentTieringConfigurations' in result.effectiveProperties!).toBe(false);
  });
});

describe('replay-CREATE: a skip DROPS the key, because nothing was ever applied', () => {
  it('lifecycle: the skipped block is absent from the recorded bag', async () => {
    const properties = { BucketName: BUCKET, LifecycleConfiguration: malformedLifecycle(1) };

    const result = await provider.create('B', RESOURCE_TYPE, properties, { replayingState: true });

    expect(sentCommands(PutBucketLifecycleConfigurationCommand)).toHaveLength(0);
    expect(result.effectiveProperties).toBeDefined();
    expect('LifecycleConfiguration' in result.effectiveProperties!).toBe(false);
    expect(result.effectiveProperties?.['BucketName']).toBe(BUCKET);
  });

  it('intelligent tiering: only the skipped ITEM is dropped, the applied ones stay', async () => {
    const properties = {
      BucketName: BUCKET,
      IntelligentTieringConfigurations: [
        { Id: 'bad', Status: 1, Tierings: TIERINGS },
        { Id: 'good', Status: 'Enabled', Tierings: TIERINGS },
      ],
    };

    const result = await provider.create('B', RESOURCE_TYPE, properties, { replayingState: true });

    expect(result.effectiveProperties?.['IntelligentTieringConfigurations']).toEqual([
      { Id: 'good', Status: 'Enabled', Tierings: TIERINGS },
    ]);
  });

  it('versioning: the skipped block is absent, so state does not claim a versioned bucket', async () => {
    const properties = { BucketName: BUCKET, VersioningConfiguration: { Status: null } };

    const result = await provider.create('B', RESOURCE_TYPE, properties, { replayingState: true });

    expect(sentCommands(PutBucketVersioningCommand)).toHaveLength(0);
    expect('VersioningConfiguration' in result.effectiveProperties!).toBe(false);
  });
});

describe('nothing skipped: `effectiveProperties` stays ABSENT', () => {
  it('update: an ordinary configuration change records the desired bag unchanged', async () => {
    const properties = {
      BucketName: BUCKET,
      // Top-level `Prefix` keeps the rule in V1 form, sent verbatim; a scope-less rule gets a
      // folded `Filter` recorded.
      LifecycleConfiguration: {
        Rules: [{ Id: 'r1', Status: 'Enabled', Prefix: 'logs/', ExpirationInDays: 10 }],
      },
    };

    const result = await provider.update('B', BUCKET, RESOURCE_TYPE, properties, {
      BucketName: BUCKET,
      LifecycleConfiguration: liveLifecycle,
    });

    expect(sentCommands(PutBucketLifecycleConfigurationCommand)).toHaveLength(1);
    expect(result.effectiveProperties).toBeUndefined();
  });

  it('template-path create: no downgrade is reachable, so nothing is recorded', async () => {
    const properties = {
      BucketName: BUCKET,
      IntelligentTieringConfigurations: [{ Id: 'good', Status: 'Enabled', Tierings: TIERINGS }],
    };

    const result = await provider.create('B', RESOURCE_TYPE, properties);

    expect(sentCommands(PutBucketIntelligentTieringConfigurationCommand)).toHaveLength(1);
    expect(result.effectiveProperties).toBeUndefined();
  });
});

interface WiringSite {
  readonly name: string;
  readonly key: string;
  readonly previous: unknown;
  readonly desired: unknown;
  readonly expected: unknown;
}

const S3_DEST = { BucketArn: 'arn:aws:s3:::dest', Format: 'CSV' };

const WIRING_SITES: WiringSite[] = [
  {
    name: 'logging (whole Put)',
    key: 'LoggingConfiguration',
    previous: { DestinationBucketName: 'live-logs', LogFilePrefix: 'p/' },
    desired: { DestinationBucketName: 1 },
    expected: { DestinationBucketName: 'live-logs', LogFilePrefix: 'p/' },
  },
  {
    name: 'notification (whole Put, EventBridgeEnabled refusal)',
    key: 'NotificationConfiguration',
    previous: {
      TopicConfigurations: [{ Topic: 'arn:aws:sns:us-east-1:123456789012:t', Event: 's3:ObjectCreated:*' }],
      EventBridgeConfiguration: { EventBridgeEnabled: true },
    },
    desired: {
      TopicConfigurations: [{ Topic: 'arn:aws:sns:us-east-1:123456789012:t', Event: 's3:ObjectCreated:*' }],
      EventBridgeConfiguration: { EventBridgeEnabled: 'yes' },
    },
    expected: {
      TopicConfigurations: [{ Topic: 'arn:aws:sns:us-east-1:123456789012:t', Event: 's3:ObjectCreated:*' }],
      EventBridgeConfiguration: { EventBridgeEnabled: true },
    },
  },
  {
    name: 'object lock (whole Put, DefaultEventHold refusal)',
    key: 'ObjectLockConfiguration',
    previous: {
      ObjectLockEnabled: 'Enabled',
      Rule: { DefaultRetention: { Mode: 'GOVERNANCE', Days: 30, DefaultEventHold: { Days: 3 } } },
    },
    desired: {
      ObjectLockEnabled: 'Enabled',
      Rule: { DefaultRetention: { Mode: 'GOVERNANCE', Days: 30, DefaultEventHold: 'yes' } },
    },
    expected: {
      ObjectLockEnabled: 'Enabled',
      Rule: { DefaultRetention: { Mode: 'GOVERNANCE', Days: 30, DefaultEventHold: { Days: 3 } } },
    },
  },
  {
    name: 'replication (whole Put)',
    key: 'ReplicationConfiguration',
    previous: {
      Role: 'arn:aws:iam::123456789012:role/repl',
      Rules: [{ Id: 'r', Status: 'Enabled', Destination: { Bucket: 'arn:aws:s3:::dest' } }],
    },
    desired: {
      Role: 'arn:aws:iam::123456789012:role/repl',
      Rules: [{ Id: 'r', Status: 1, Destination: { Bucket: 'arn:aws:s3:::dest' } }],
    },
    expected: {
      Role: 'arn:aws:iam::123456789012:role/repl',
      Rules: [{ Id: 'r', Status: 'Enabled', Destination: { Bucket: 'arn:aws:s3:::dest' } }],
    },
  },
  {
    name: 'metrics (per item, TagFilters container guard)',
    key: 'MetricsConfigurations',
    previous: [{ Id: 'm1', Prefix: 'live/' }],
    desired: [{ Id: 'm1', TagFilters: 'not-an-array' }],
    expected: [{ Id: 'm1', Prefix: 'live/' }],
  },
  {
    name: 'analytics (per item, StorageClassAnalysis container guard)',
    key: 'AnalyticsConfigurations',
    previous: [{ Id: 'a1', StorageClassAnalysis: {} }],
    desired: [{ Id: 'a1', StorageClassAnalysis: 'not-an-object' }],
    expected: [{ Id: 'a1', StorageClassAnalysis: {} }],
  },
  {
    name: 'analytics (per item, unusable DataExport destination)',
    key: 'AnalyticsConfigurations',
    previous: [{ Id: 'a1', StorageClassAnalysis: {} }],
    desired: [
      { Id: 'a1', StorageClassAnalysis: { DataExport: { Destination: 'not-an-object' } } },
    ],
    expected: [{ Id: 'a1', StorageClassAnalysis: {} }],
  },
  {
    name: 'inventory (per item, IncludedObjectVersions guard)',
    key: 'InventoryConfigurations',
    previous: [
      { Id: 'i1', IncludedObjectVersions: 'All', Destination: S3_DEST, ScheduleFrequency: 'Daily' },
    ],
    desired: [
      { Id: 'i1', IncludedObjectVersions: 1, Destination: S3_DEST, ScheduleFrequency: 'Daily' },
    ],
    expected: [
      { Id: 'i1', IncludedObjectVersions: 'All', Destination: S3_DEST, ScheduleFrequency: 'Daily' },
    ],
  },
  {
    name: 'inventory (per item, two-source ScheduleFrequency with no fallback)',
    key: 'InventoryConfigurations',
    previous: [
      { Id: 'i1', IncludedObjectVersions: 'All', Destination: S3_DEST, ScheduleFrequency: 'Daily' },
    ],
    desired: [
      { Id: 'i1', IncludedObjectVersions: 'All', Destination: S3_DEST, ScheduleFrequency: 1 },
    ],
    expected: [
      { Id: 'i1', IncludedObjectVersions: 'All', Destination: S3_DEST, ScheduleFrequency: 'Daily' },
    ],
  },
];

// Top-level `Prefix` keeps the sibling in V1 form, so no scope fold changes it.
const UNSKIPPED_SIBLING = {
  Rules: [{ Id: 'keep', Status: 'Enabled', Prefix: 'keep/', ExpirationInDays: 5 }],
};

describe('UPDATE: every applier records under ITS OWN key (wiring fence)', () => {
  for (const site of WIRING_SITES) {
    it(`${site.name}: retains the previous value and leaves the unskipped sibling alone`, async () => {
      const properties = {
        BucketName: BUCKET,
        [site.key]: site.desired,
        LifecycleConfiguration: UNSKIPPED_SIBLING,
      };
      const previousProperties = {
        BucketName: BUCKET,
        [site.key]: site.previous,
        LifecycleConfiguration: UNSKIPPED_SIBLING,
      };

      const result = await provider.update(
        'B',
        BUCKET,
        RESOURCE_TYPE,
        properties,
        { ...previousProperties },
        STATE_REPLAY
      );

      expect(result.effectiveProperties).toBeDefined();
      expect(result.effectiveProperties?.[site.key]).toEqual(site.expected);
      expect(result.effectiveProperties?.['LifecycleConfiguration']).toEqual(UNSKIPPED_SIBLING);
      expect(result.effectiveProperties?.['BucketName']).toBe(BUCKET);
    });
  }
});

describe('replay-CREATE: every applier drops ITS OWN key (wiring fence)', () => {
  for (const site of WIRING_SITES) {
    it(`${site.name}: the skipped block is absent and the sibling survives`, async () => {
      const properties = {
        BucketName: BUCKET,
        [site.key]: site.desired,
        LifecycleConfiguration: UNSKIPPED_SIBLING,
      };

      const result = await provider.create('B', RESOURCE_TYPE, properties, {
        replayingState: true,
      });

      expect(result.effectiveProperties).toBeDefined();
      expect(result.effectiveProperties?.[site.key]).toBeUndefined();
      expect(result.effectiveProperties?.['LifecycleConfiguration']).toEqual(UNSKIPPED_SIBLING);
    });
  }
});

describe('the create-path object-lock skip records what SURVIVES, not nothing', () => {
  it('keeps ObjectLockEnabled when the bucket was created object-lock-enabled', async () => {
    const properties = {
      BucketName: BUCKET,
      ObjectLockEnabled: true,
      ObjectLockConfiguration: {
        ObjectLockEnabled: 'Enabled',
        Rule: { DefaultRetention: { Mode: 'GOVERNANCE', Days: 30, DefaultEventHold: 'yes' } },
      },
      LifecycleConfiguration: UNSKIPPED_SIBLING,
    };

    const result = await provider.create('B', RESOURCE_TYPE, properties, {
      replayingState: true,
    });

    expect(result.effectiveProperties?.['ObjectLockConfiguration']).toEqual({
      ObjectLockEnabled: 'Enabled',
    });
    expect(result.effectiveProperties?.['LifecycleConfiguration']).toEqual(UNSKIPPED_SIBLING);
  });
});

describe('the create-path logging GATE is its own arm', () => {
  it('drops LoggingConfiguration when the GATE refuses, before the applier runs', async () => {
    const properties = {
      BucketName: BUCKET,
      LoggingConfiguration: { DestinationBucketName: 1 },
    };

    const result = await provider.create('B', RESOURCE_TYPE, properties, {
      replayingState: true,
    });

    expect(childLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Skipping the logging configuration')
    );
    expect(result.effectiveProperties).toBeDefined();
    expect('LoggingConfiguration' in result.effectiveProperties!).toBe(false);
  });
});

describe('a NUMERIC Id still records its skip (code review on PR #1660)', () => {
  it('substitutes the previous item when the Id is an unquoted-YAML number', async () => {
    const previousItem = { Id: 1, Status: 'Disabled', Tierings: TIERINGS };
    const properties = {
      BucketName: BUCKET,
      IntelligentTieringConfigurations: [{ Id: 1, Status: 1, Tierings: TIERINGS }],
    };
    const previousProperties = {
      BucketName: BUCKET,
      IntelligentTieringConfigurations: [previousItem],
    };

    const result = await provider.update(
      'B',
      BUCKET,
      RESOURCE_TYPE,
      properties,
      { ...previousProperties },
      STATE_REPLAY
    );

    expect(sentCommands(PutBucketIntelligentTieringConfigurationCommand)).toHaveLength(0);
    expect(result.effectiveProperties?.['IntelligentTieringConfigurations']).toEqual([previousItem]);
  });
});
