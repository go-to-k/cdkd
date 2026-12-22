import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  PutBucketAnalyticsConfigurationCommand,
  PutBucketNotificationConfigurationCommand,
  PutBucketVersioningCommand,
  PutBucketLifecycleConfigurationCommand,
  PutBucketReplicationCommand,
  PutObjectLockConfigurationCommand,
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

// eu-west-1: in us-east-1 the create pre-flight reads the catch-all `{}` as "name taken" and
// warns, breaking the no-warn assertions.
vi.mock('@aws-sdk/client-s3', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-s3')>()),
  ...(await import('./s3-create-client-forward.js')).forwardedS3Client(),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    s3: { send: mockSend, config: { region: () => Promise.resolve('eu-west-1') } },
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

import { S3BucketProvider } from '../../../src/provisioning/providers/s3-bucket-provider.js';

const RESOURCE_TYPE = 'AWS::S3::Bucket';
const BUCKET = 'container-shape-bucket';

const FILTER_PATH = 'AWS::S3::Bucket LifecycleConfiguration.Rules[].Filter';
const SCA_PATH = 'AWS::S3::Bucket AnalyticsConfigurations[].StorageClassAnalysis';
const DATA_EXPORT_PATH = `${SCA_PATH}.DataExport`;
const EVENT_HOLD_PATH =
  'AWS::S3::Bucket ObjectLockConfiguration.Rule.DefaultRetention.DefaultEventHold';

const VALID_DATA_EXPORT = {
  OutputSchemaVersion: 'V_1',
  Destination: { BucketArn: 'arn:aws:s3:::analytics-dest', Format: 'CSV' },
};

let provider: S3BucketProvider;

beforeEach(() => {
  vi.clearAllMocks();
  childLogger.child.mockReturnValue(childLogger);
  provider = new S3BucketProvider();
  // GetBucketLocation must report the client's region: `{}` means us-east-1, and the update-path
  // identity guard would then refuse.
  mockSend.mockImplementation((cmd: unknown) =>
    Promise.resolve(
      (cmd as { constructor: { name: string } }).constructor.name === 'GetBucketLocationCommand'
        ? { LocationConstraint: 'eu-west-1' }
        : {}
    )
  );
});

function sentCommands<T>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  commandType: new (...args: any[]) => T
): T[] {
  return mockSend.mock.calls.map((c) => c[0]).filter((c) => c instanceof commandType) as T[];
}

const lifecycleProps = (rule: Record<string, unknown>) => ({
  BucketName: BUCKET,
  LifecycleConfiguration: { Rules: [{ Id: 'probe', Status: 'Enabled', ...rule }] },
});
const analyticsProps = (config: Record<string, unknown>) => ({
  BucketName: BUCKET,
  AnalyticsConfigurations: [{ Id: 'probe', ...config }],
});
const objectLockProps = (hold: unknown) => ({
  BucketName: BUCKET,
  ObjectLockEnabled: true,
  ObjectLockConfiguration: {
    ObjectLockEnabled: 'Enabled',
    Rule: { DefaultRetention: { Mode: 'GOVERNANCE', Days: 30, DefaultEventHold: hold } },
  },
});

// Keep the array and falsy rows: they catch a bare `typeof 'object'` check and a truthiness gate
// in place of `!= null`.
const malformedContainers: Array<[string, unknown]> = [
  ['a string (an unresolved intrinsic collapsed to text)', 'logs/'],
  ['an array', [{ Prefix: 'logs/' }]],
  ['a number', 42],
  ['a blank string (FALSY — the #1493 truthiness-gate shape)', ''],
  ['zero (FALSY — the #1493 truthiness-gate shape)', 0],
  // An unresolved intrinsic is a plain object, so the other rows cannot cover its refusal.
  ['an unresolved intrinsic (a plain OBJECT, so the other rows cannot see it)', { Ref: 'Scope' }],
];

describe('create path: a non-object container is REFUSED, not silently emptied', () => {
  for (const [label, value] of malformedContainers) {
    it(`lifecycle: refuses a Filter that is ${label}, and sends NO lifecycle Put`, async () => {
      await expect(
        provider.create(
          'B',
          RESOURCE_TYPE,
          lifecycleProps({ ExpirationInDays: 30, Filter: value })
        )
      ).rejects.toThrow(`${FILTER_PATH} must be an object`);
      expect(sentCommands(PutBucketLifecycleConfigurationCommand)).toHaveLength(0);
    });

    it(`analytics: refuses a StorageClassAnalysis that is ${label}`, async () => {
      await expect(
        provider.create('B', RESOURCE_TYPE, analyticsProps({ StorageClassAnalysis: value }))
      ).rejects.toThrow(`${SCA_PATH} must be an object`);
      expect(sentCommands(PutBucketAnalyticsConfigurationCommand)).toHaveLength(0);
    });

    it(`object lock: refuses a DefaultEventHold that is ${label}`, async () => {
      await expect(
        provider.create('B', RESOURCE_TYPE, objectLockProps(value))
      ).rejects.toThrow(`${EVENT_HOLD_PATH} must be an object`);
      expect(sentCommands(PutObjectLockConfigurationCommand)).toHaveLength(0);
    });
  }

  it('the refusal fires BEFORE the widened-scope rule can reach S3', async () => {
    await expect(
      provider.create(
        'B',
        RESOURCE_TYPE,
        lifecycleProps({ ExpirationInDays: 30, Filter: 'archive/' })
      )
    ).rejects.toThrow(/must be an object/);
    expect(sentCommands(PutBucketLifecycleConfigurationCommand)).toHaveLength(0);
  });

  it('one malformed rule refuses the WHOLE configuration, not just that rule', async () => {
    await expect(
      provider.create('B', RESOURCE_TYPE, {
        BucketName: BUCKET,
        LifecycleConfiguration: {
          Rules: [
            { Id: 'good', Status: 'Enabled', ExpirationInDays: 10, Filter: { Prefix: 'a/' } },
            { Id: 'bad', Status: 'Enabled', ExpirationInDays: 30, Filter: 'b/' },
          ],
        },
      })
    ).rejects.toThrow(`${FILTER_PATH} must be an object`);
    expect(sentCommands(PutBucketLifecycleConfigurationCommand)).toHaveLength(0);
  });
});

describe('create path: the PRE-EXISTING DataExport refusal is preserved, not new', () => {
  for (const [label, value] of malformedContainers) {
    it(`analytics: still refuses a DataExport that is ${label}`, async () => {
      await expect(
        provider.create(
          'B',
          RESOURCE_TYPE,
          analyticsProps({ StorageClassAnalysis: { DataExport: value } })
        )
      ).rejects.toThrow(`${DATA_EXPORT_PATH} must be an object`);
      expect(sentCommands(PutBucketAnalyticsConfigurationCommand)).toHaveLength(0);
    });
  }
});

describe('replication: the same container class, one applier over', () => {
  const REPLICATION_PATH = 'AWS::S3::Bucket ReplicationConfiguration.Rules[].Filter';
  const replicationProps = (rule: Record<string, unknown>) => ({
    BucketName: BUCKET,
    ReplicationConfiguration: {
      Role: 'arn:aws:iam::123456789012:role/repl',
      Rules: [
        {
          Id: 'probe',
          Status: 'Enabled',
          Destination: { Bucket: 'arn:aws:s3:::repl-dest' },
          ...rule,
        },
      ],
    },
  });

  for (const [label, value] of malformedContainers) {
    it(`refuses a Filter that is ${label}`, async () => {
      await expect(
        provider.create('B', RESOURCE_TYPE, replicationProps({ Filter: value }))
      ).rejects.toThrow(`${REPLICATION_PATH} must be an object`);
      expect(sentCommands(PutBucketReplicationCommand)).toHaveLength(0);
    });
  }

  it('warns and leaves the WHOLE live configuration alone on a replay', async () => {
    await provider.create('B', RESOURCE_TYPE, replicationProps({ Filter: 'logs/' }), {
      replayingState: true,
    });
    expect(childLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining(`${REPLICATION_PATH} must be an object`)
    );
    expect(sentCommands(PutBucketReplicationCommand)).toHaveLength(0);
  });

  it('a valid Filter still replicates the declared subset', async () => {
    await provider.create(
      'B',
      RESOURCE_TYPE,
      replicationProps({ Filter: { Prefix: 'logs/' } })
    );
    const sent = sentCommands(PutBucketReplicationCommand);
    expect(sent).toHaveLength(1);
    const rule = (sent[0]!.input.ReplicationConfiguration?.Rules ?? [])[0] as unknown as Record<
      string,
      unknown
    >;
    expect(rule['Filter']).toEqual({ Prefix: 'logs/' });
    expect(childLogger.warn).not.toHaveBeenCalled();
  });

  it('warns and skips on the UPDATE path (the only wiring nothing else covers)', async () => {
    await provider.update(
      'B',
      BUCKET,
      RESOURCE_TYPE,
      replicationProps({ Filter: 'logs/' }),
      { BucketName: BUCKET },
      { replayingState: true }
    );
    expect(childLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining(`${REPLICATION_PATH} must be an object`)
    );
    expect(sentCommands(PutBucketReplicationCommand)).toHaveLength(0);
  });

  it('an EMPTY Filter object still means "replicate every object" (issue #936)', async () => {
    await provider.create('B', RESOURCE_TYPE, replicationProps({ Filter: {} }));
    const sent = sentCommands(PutBucketReplicationCommand);
    expect(sent).toHaveLength(1);
    const rule = (sent[0]!.input.ReplicationConfiguration?.Rules ?? [])[0] as unknown as Record<
      string,
      unknown
    >;
    expect(rule['Filter']).toEqual({});
  });
});

describe('no false refusal: well-formed and absent containers still apply', () => {
  it('lifecycle: a valid Filter keeps its scope', async () => {
    await provider.create(
      'B',
      RESOURCE_TYPE,
      lifecycleProps({ ExpirationInDays: 30, Filter: { Prefix: 'logs/' } })
    );
    const sent = sentCommands(PutBucketLifecycleConfigurationCommand);
    expect(sent).toHaveLength(1);
    const rule = (sent[0]!.input.LifecycleConfiguration?.Rules ?? [])[0] as unknown as Record<
      string,
      unknown
    >;
    expect(rule['Filter']).toEqual({ Prefix: 'logs/' });
    expect(childLogger.warn).not.toHaveBeenCalled();
  });

  it('lifecycle: an EMPTY Filter object is legitimate (a whole-bucket rule the template asked for)', async () => {
    await provider.create(
      'B',
      RESOURCE_TYPE,
      lifecycleProps({ ExpirationInDays: 30, Filter: {} })
    );
    expect(sentCommands(PutBucketLifecycleConfigurationCommand)).toHaveLength(1);
  });

  it('lifecycle: an explicit NULL Filter means "block omitted" and keeps the V1 Prefix form', async () => {
    await provider.create(
      'B',
      RESOURCE_TYPE,
      lifecycleProps({ ExpirationInDays: 30, Prefix: 'logs/', Filter: null })
    );
    const sent = sentCommands(PutBucketLifecycleConfigurationCommand);
    expect(sent).toHaveLength(1);
    const rule = (sent[0]!.input.LifecycleConfiguration?.Rules ?? [])[0] as unknown as Record<
      string,
      unknown
    >;
    expect(rule['Prefix']).toBe('logs/');
    expect(rule['Filter']).toBeUndefined();
  });

  it('analytics: a valid StorageClassAnalysis.DataExport still reaches S3', async () => {
    await provider.create(
      'B',
      RESOURCE_TYPE,
      analyticsProps({ StorageClassAnalysis: { DataExport: VALID_DATA_EXPORT } })
    );
    const sent = sentCommands(PutBucketAnalyticsConfigurationCommand);
    expect(sent).toHaveLength(1);
    const dataExport = sent[0]!.input.AnalyticsConfiguration?.StorageClassAnalysis?.DataExport;
    expect(dataExport?.OutputSchemaVersion).toBe('V_1');
    expect(dataExport?.Destination?.S3BucketDestination?.Bucket).toBe(
      'arn:aws:s3:::analytics-dest'
    );
    expect(childLogger.warn).not.toHaveBeenCalled();
  });

  it('analytics: an ABSENT StorageClassAnalysis still applies with the empty block', async () => {
    await provider.create('B', RESOURCE_TYPE, analyticsProps({ Prefix: 'logs/' }));
    const sent = sentCommands(PutBucketAnalyticsConfigurationCommand);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.input.AnalyticsConfiguration?.StorageClassAnalysis).toEqual({});
  });

  it('analytics: an EXPLICIT empty StorageClassAnalysis is legitimate, not a refusal', async () => {
    await provider.create('B', RESOURCE_TYPE, analyticsProps({ StorageClassAnalysis: {} }));
    const sent = sentCommands(PutBucketAnalyticsConfigurationCommand);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.input.AnalyticsConfiguration?.StorageClassAnalysis).toEqual({});
    expect(childLogger.warn).not.toHaveBeenCalled();
  });

  it('lifecycle: a VALID Filter is not refused on the REPLAY path either', async () => {
    await provider.create(
      'B',
      RESOURCE_TYPE,
      lifecycleProps({ ExpirationInDays: 30, Filter: { Prefix: 'logs/' } }),
      { replayingState: true }
    );
    expect(sentCommands(PutBucketLifecycleConfigurationCommand)).toHaveLength(1);
    expect(childLogger.warn).not.toHaveBeenCalled();
  });
});

describe('replay create (`replayingState`): warn and skip instead of stranding the rollback', () => {
  it('lifecycle: warns and leaves the WHOLE live configuration alone', async () => {
    await provider.create(
      'B',
      RESOURCE_TYPE,
      lifecycleProps({ ExpirationInDays: 30, Filter: 'logs/' }),
      { replayingState: true }
    );
    expect(childLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining(`${FILTER_PATH} must be an object`)
    );
    expect(sentCommands(PutBucketLifecycleConfigurationCommand)).toHaveLength(0);
  });

  it('lifecycle: an UNRESOLVED INTRINSIC Filter takes the same whole-Put skip', async () => {
    await provider.create(
      'B',
      RESOURCE_TYPE,
      lifecycleProps({ ExpirationInDays: 30, Filter: { Ref: 'ScopeParam' } }),
      { replayingState: true }
    );
    expect(childLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('got an unresolved Ref intrinsic')
    );
    expect(sentCommands(PutBucketLifecycleConfigurationCommand)).toHaveLength(0);
  });

  it('analytics: an UNRESOLVED INTRINSIC item is skipped, the valid sibling still applies', async () => {
    await provider.create(
      'B',
      RESOURCE_TYPE,
      {
        BucketName: BUCKET,
        AnalyticsConfigurations: [
          { Id: 'bad', StorageClassAnalysis: { 'Fn::If': ['C', {}, {}] } },
          { Id: 'good', StorageClassAnalysis: { DataExport: VALID_DATA_EXPORT } },
        ],
      },
      { replayingState: true }
    );
    expect(childLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('got an unresolved Fn::If intrinsic')
    );
    const puts = sentCommands(PutBucketAnalyticsConfigurationCommand);
    expect(puts).toHaveLength(1);
    expect((puts[0] as { input: { Id: string } }).input.Id).toBe('good');
  });

  it('analytics: warns, skips the malformed item, still applies the valid sibling', async () => {
    await provider.create(
      'B',
      RESOURCE_TYPE,
      {
        BucketName: BUCKET,
        AnalyticsConfigurations: [
          { Id: 'bad', StorageClassAnalysis: 'nope' },
          { Id: 'good', StorageClassAnalysis: { DataExport: VALID_DATA_EXPORT } },
        ],
      },
      { replayingState: true }
    );
    expect(childLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining(`${SCA_PATH} must be an object`)
    );
    const sent = sentCommands(PutBucketAnalyticsConfigurationCommand);
    expect(sent.map((c) => c.input.Id)).toEqual(['good']);
  });

  it('analytics: a malformed DataExport no longer HARD-THROWS on a replay', async () => {
    await provider.create(
      'B',
      RESOURCE_TYPE,
      analyticsProps({ StorageClassAnalysis: { DataExport: 'nope' } }),
      { replayingState: true }
    );
    expect(childLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining(`${DATA_EXPORT_PATH} must be an object`)
    );
    expect(sentCommands(PutBucketAnalyticsConfigurationCommand)).toHaveLength(0);
  });
});

describe('update path: warn and skip (the desired bag can be a historical state record)', () => {
  async function update(
    properties: Record<string, unknown>,
    context?: Record<string, unknown>
  ): Promise<void> {
    await provider.update('B', BUCKET, RESOURCE_TYPE, properties, { BucketName: BUCKET }, context);
  }
  const replayUpdate = (properties: Record<string, unknown>): Promise<void> =>
    update(properties, { replayingState: true });

  it('lifecycle: warns and does NOT send the Put', async () => {
    await replayUpdate(lifecycleProps({ ExpirationInDays: 30, Filter: 'logs/' }));
    expect(childLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining(`${FILTER_PATH} must be an object`)
    );
    expect(sentCommands(PutBucketLifecycleConfigurationCommand)).toHaveLength(0);
  });

  it('analytics: warns on a malformed StorageClassAnalysis and does NOT send the Put', async () => {
    await replayUpdate(analyticsProps({ StorageClassAnalysis: 'nope' }));
    expect(childLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining(`${SCA_PATH} must be an object`)
    );
    expect(sentCommands(PutBucketAnalyticsConfigurationCommand)).toHaveLength(0);
  });

  it('analytics: warns on a malformed DataExport and does NOT send the Put', async () => {
    await replayUpdate(analyticsProps({ StorageClassAnalysis: { DataExport: 42 } }));
    expect(childLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining(`${DATA_EXPORT_PATH} must be an object`)
    );
    expect(sentCommands(PutBucketAnalyticsConfigurationCommand)).toHaveLength(0);
  });

  it('versioning: an UNRESOLVED INTRINSIC VersioningConfiguration does NOT suspend a live bucket', async () => {
    await update({
      BucketName: BUCKET,
      VersioningConfiguration: { 'Fn::If': ['C', { Status: 'Enabled' }, { Status: 'Suspended' }] },
    }, { replayingState: true });
    expect(childLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('got an unresolved Fn::If intrinsic')
    );
    expect(sentCommands(PutBucketVersioningCommand)).toHaveLength(0);
  });

  it('notification: an UNRESOLVED INTRINSIC EventBridgeConfiguration is not folded to false', async () => {
    await replayUpdate({
      BucketName: BUCKET,
      NotificationConfiguration: { EventBridgeConfiguration: { Ref: 'EbToggle' } },
    });
    expect(childLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('got an unresolved Ref intrinsic')
    );
    expect(sentCommands(PutBucketNotificationConfigurationCommand)).toHaveLength(0);
  });

  it('analytics: an UNRESOLVED INTRINSIC DataExport is skipped, not sent half-built', async () => {
    await replayUpdate(analyticsProps({ StorageClassAnalysis: { DataExport: { Ref: 'Export' } } }));
    expect(childLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('got an unresolved Ref intrinsic')
    );
    expect(sentCommands(PutBucketAnalyticsConfigurationCommand)).toHaveLength(0);
  });

  it('replication: an UNRESOLVED INTRINSIC Filter skips the whole Put on the update path', async () => {
    await replayUpdate({
      BucketName: BUCKET,
      ReplicationConfiguration: {
        Role: 'arn:aws:iam::123456789012:role/repl',
        Rules: [
          {
            Id: 'probe',
            Status: 'Enabled',
            Destination: { Bucket: 'arn:aws:s3:::repl-dest' },
            Filter: { 'Fn::If': ['C', {}, {}] },
          },
        ],
      },
    });
    expect(childLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('got an unresolved Fn::If intrinsic')
    );
    expect(sentCommands(PutBucketReplicationCommand)).toHaveLength(0);
  });

  it('analytics: the update-path skip unit is the ITEM, not the whole sync', async () => {
    await replayUpdate({
      BucketName: BUCKET,
      AnalyticsConfigurations: [
        { Id: 'bad', StorageClassAnalysis: 'nope' },
        { Id: 'good', StorageClassAnalysis: { DataExport: VALID_DATA_EXPORT } },
      ],
    });
    expect(childLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining(`${SCA_PATH} must be an object`)
    );
    expect(sentCommands(PutBucketAnalyticsConfigurationCommand).map((c) => c.input.Id)).toEqual([
      'good',
    ]);
  });

  it('analytics: a malformed OutputSchemaVersion warns and proceeds with V_1', async () => {
    await replayUpdate(
      analyticsProps({
        StorageClassAnalysis: {
          DataExport: { ...VALID_DATA_EXPORT, OutputSchemaVersion: 42 },
        },
      })
    );
    expect(childLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining(`${DATA_EXPORT_PATH}.OutputSchemaVersion`)
    );
    const sent = sentCommands(PutBucketAnalyticsConfigurationCommand);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.input.AnalyticsConfiguration?.StorageClassAnalysis?.DataExport).toMatchObject({
      OutputSchemaVersion: 'V_1',
    });
  });

  it('a VALID container still applies on the update path (the guard is shape-only)', async () => {
    await update(lifecycleProps({ ExpirationInDays: 30, Filter: { Prefix: 'logs/' } }));
    expect(sentCommands(PutBucketLifecycleConfigurationCommand)).toHaveLength(1);
    expect(childLogger.warn).not.toHaveBeenCalled();
  });
});
