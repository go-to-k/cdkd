import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';

// go-to-k/cdkd#8458: the SDK read maps a Firehose Snowflake destination. Real
// `cdkd drift`, real Firehose provider, a mocked Firehose client answering as
// AWS did (us-east-1, 2026-12-17, throwaway streams with a placeholder
// Snowflake account): the description carries no credential; an
// `UpdateDestination` of the Snowflake destination without `PrivateKey` is
// taken and changes only what it names; a destination-type change to or from
// Snowflake is refused. No fixture can reach a live Snowflake destination, so
// this is the proof of detection and revert on the SDK route.

const logged = vi.hoisted(() => ({ lines: [] as string[] }));
vi.mock('../../../src/utils/logger.js', () => {
  const log = (...args: unknown[]) => {
    logged.lines.push(args.map(String).join(' '));
  };
  const logger = {
    setLevel: vi.fn(),
    getLevel: () => 'info',
    debug: log,
    info: log,
    warn: log,
    error: log,
  };
  return { reserveStdoutForPayload: vi.fn(), getLogger: () => ({ ...logger, child: () => logger }) };
});
vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(() => ({
    get s3() {
      return {};
    },
    get iam() {
      return { send: vi.fn() };
    },
    clientsForRegion: () => ({}),
    destroy: vi.fn(),
  })),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (_clients: unknown, fn: () => unknown) => fn(),
  getAwsClients: () => ({ clientsForRegion: () => ({}) }),
}));

const mockGetState = vi.fn<() => Promise<{ state: StackState; etag: string } | null>>();
const saved = vi.hoisted(() => vi.fn());
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getState: mockGetState,
    listStacks: vi.fn(async () => [{ stackName: 'TestStack', region: 'us-east-1' }]),
    verifyBucketExists: vi.fn(async () => undefined),
    saveState: (...args: unknown[]) => saved(...args),
  })),
}));
vi.mock('../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    acquireLock: vi.fn(async () => true),
    getLockInfo: vi.fn(async () => undefined),
    releaseLock: vi.fn(async () => undefined),
  })),
}));

const registry = vi.hoisted(() => ({ provider: undefined as unknown }));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProvider: () => registry.provider,
    getProviderFor: () => ({ provider: registry.provider, provisionedBy: 'sdk' }),
    shouldSkipResource: () => false,
    setCustomResourceResponseBucket: vi.fn(),
  })),
}));
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: vi.fn(() => ({ readCurrentState: vi.fn(async () => undefined) })),
}));
vi.mock('../../../src/provisioning/write-only-properties.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/provisioning/write-only-properties.js')>();
  return {
    ...actual,
    tryGetTopLevelWriteOnlyProperties: vi.fn(async (type: string) =>
      actual.getSnapshotTopLevelWriteOnlyProperties(type)
    ),
  };
});

const firehoseSend = vi.hoisted(() => vi.fn());
vi.mock('@aws-sdk/client-firehose', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-firehose')>()),
  FirehoseClient: function FirehoseClient() {
    return { send: firehoseSend, config: { region: async () => 'us-east-1' } };
  },
}));
vi.mock('@aws-sdk/client-sts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-sts')>()),
  STSClient: function STSClient() {
    return { send: async () => ({ Account: '000000000000' }), config: {} };
  },
}));

import { InvalidArgumentException } from '@aws-sdk/client-firehose';
import { createDriftCommand } from '../../../src/cli/commands/drift.js';
import { clearWriteOnlyDriftPathsCache } from '../../../src/cli/commands/drift/baseline-keys.js';
import { FirehoseProvider } from '../../../src/provisioning/providers/firehose-provider.js';
import { stampCcUnsetKeysAtCapture } from '../../../src/provisioning/cc-unset-at-capture.js';

const TYPE = 'AWS::KinesisFirehose::DeliveryStream';
const ROLE = 'arn:aws:iam::000000000000:role/firehose';
const BUCKET = 'arn:aws:s3:::backup';
const PRIVATE_KEY = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC-template-key-8458';
const PASSPHRASE = 'template-passphrase-8458';
const SECRET_TEXT = /template-key-8458|template-passphrase-8458|PrivateKey|KeyPassphrase/;

/** The measured description (no credential), the S3 backup as AWS reported it. */
const snowflakeDescription = () => ({
  AccountUrl: 'https://xy12345.us-east-1.snowflakecomputing.com',
  User: 'probeuser',
  Database: 'PROBEDB',
  Schema: 'PUBLIC',
  Table: 'T1',
  SnowflakeRoleConfiguration: { Enabled: false },
  DataLoadingOption: 'JSON_MAPPING',
  CloudWatchLoggingOptions: { Enabled: false },
  RoleARN: ROLE,
  RetryOptions: { DurationInSeconds: 60 },
  S3BackupMode: 'FailedDataOnly',
  S3DestinationDescription: {
    RoleARN: ROLE,
    BucketARN: BUCKET,
    BufferingHints: { SizeInMBs: 5, IntervalInSeconds: 300 },
    CompressionFormat: 'UNCOMPRESSED',
    EncryptionConfiguration: { NoEncryptionConfig: 'NoEncryption' },
    CloudWatchLoggingOptions: { Enabled: false },
  },
  BufferingHints: { SizeInMBs: 128, IntervalInSeconds: 0 },
});
const extendedS3Description = () => ({
  RoleARN: ROLE,
  BucketARN: BUCKET,
  BufferingHints: { SizeInMBs: 5, IntervalInSeconds: 300 },
  CompressionFormat: 'UNCOMPRESSED',
  EncryptionConfiguration: { NoEncryptionConfig: 'NoEncryption' },
  CloudWatchLoggingOptions: { Enabled: false },
  S3BackupMode: 'Disabled',
});

const live = vi.hoisted(() => ({
  version: 1,
  destination: {} as Record<string, unknown>,
}));

const DESCRIPTION_OF: Record<string, string> = {
  SnowflakeDestinationUpdate: 'SnowflakeDestinationDescription',
  ExtendedS3DestinationUpdate: 'ExtendedS3DestinationDescription',
};

function updateDestination(input: Record<string, unknown>): Record<string, unknown> {
  const [updateKey] = Object.keys(input).filter((k) => k.endsWith('DestinationUpdate'));
  const descriptionKey = DESCRIPTION_OF[updateKey!]!;
  const current = live.destination[descriptionKey] as Record<string, unknown> | undefined;
  if (current === undefined) {
    // Measured both ways on a Snowflake / ExtendedS3 pair.
    throw new InvalidArgumentException({
      message: 'Changing the destination type to or from Snowflake is not supported at this time.',
      $metadata: {},
    });
  }
  // Same destination type: the members sent are merged (measured: an update
  // without PrivateKey changed only Table, then only User + BufferingHints).
  const { S3Update, ...members } = input[updateKey!] as Record<string, unknown>;
  const merged: Record<string, unknown> = { ...current, ...structuredClone(members) };
  if (S3Update !== undefined) {
    merged['S3DestinationDescription'] = {
      ...(current['S3DestinationDescription'] as Record<string, unknown>),
      ...structuredClone(S3Update as Record<string, unknown>),
    };
  }
  // AWS never reads a credential back.
  delete merged['PrivateKey'];
  delete merged['KeyPassphrase'];
  live.destination = { [descriptionKey]: merged };
  live.version++;
  return {};
}

async function runDrift(args: string[]): Promise<string> {
  const original = process.stdout.write.bind(process.stdout);
  let out = '';
  process.stdout.write = ((chunk: string | Uint8Array) => {
    out += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  try {
    const cmd = createDriftCommand();
    cmd.exitOverride();
    await cmd.parseAsync(['TestStack', '--state-bucket', 'b', '--region', 'us-east-1', ...args], {
      from: 'user',
    });
  } catch {
    // drift exits through the stubbed process.exit
  } finally {
    process.stdout.write = original;
  }
  return out;
}

const sent = (name: string) =>
  firehoseSend.mock.calls
    .map(([cmd]) => cmd as { constructor: { name: string }; input: Record<string, unknown> })
    .filter((cmd) => cmd.constructor.name === name)
    .map((cmd) => cmd.input);
const WRITES = [
  'UpdateDestinationCommand',
  'TagDeliveryStreamCommand',
  'UntagDeliveryStreamCommand',
  'StartDeliveryStreamEncryptionCommand',
  'StopDeliveryStreamEncryptionCommand',
];
const writes = () => WRITES.flatMap((name) => sent(name));

let exitSpy: ReturnType<typeof vi.spyOn>;
const exitCode = (): number | undefined => {
  const calls = exitSpy.mock.calls;
  return calls.length === 0 ? 0 : (calls[calls.length - 1]![0] as number | undefined);
};
const driftedPaths = (out: string): string[] => {
  const [report] = JSON.parse(out) as Array<{ drifted: Array<{ changes: Array<{ path: string }> }> }>;
  return report!.drifted.flatMap((d) => d.changes.map((c) => c.path)).sort();
};
const lastSaved = (): StackState => {
  const calls = saved.mock.calls;
  return structuredClone(calls[calls.length - 1]![2] as StackState);
};

/** A template declaring the Snowflake destination, credentials included. */
const snowflakeTemplate = () => ({
  DeliveryStreamName: 'stream',
  DeliveryStreamType: 'DirectPut',
  SnowflakeDestinationConfiguration: {
    AccountUrl: 'https://xy12345.us-east-1.snowflakecomputing.com',
    PrivateKey: PRIVATE_KEY,
    KeyPassphrase: PASSPHRASE,
    User: 'probeuser',
    Database: 'PROBEDB',
    Schema: 'PUBLIC',
    Table: 'T1',
    RoleARN: ROLE,
    DataLoadingOption: 'JSON_MAPPING',
    S3BackupMode: 'FailedDataOnly',
    S3Configuration: { RoleARN: ROLE, BucketARN: BUCKET },
  },
});
const extendedS3Template = () => ({
  DeliveryStreamName: 'stream',
  DeliveryStreamType: 'DirectPut',
  ExtendedS3DestinationConfiguration: { RoleARN: ROLE, BucketARN: BUCKET },
});

function stack(resource: ResourceState) {
  return {
    state: {
      version: 3,
      stackName: 'TestStack',
      region: 'us-east-1',
      resources: { R: resource },
      outputs: {},
      lastModified: 0,
    } as StackState,
    etag: '"etag-1"',
  };
}

/** A record as the SDK route's deploy (or import) captures it: the read now, its unset keys listed. */
async function captured(properties: Record<string, unknown>): Promise<ResourceState> {
  const provider = registry.provider as FirehoseProvider;
  const record: ResourceState = {
    physicalId: 'stream',
    resourceType: TYPE,
    properties,
    attributes: {},
    dependencies: [],
    provisionedBy: 'sdk',
    observedProperties: (await provider.readCurrentState('stream', 'R', TYPE, properties)) as Record<
      string,
      unknown
    >,
  };
  stampCcUnsetKeysAtCapture(record, provider);
  firehoseSend.mockClear();
  return record;
}

const templateRecord = (properties: Record<string, unknown>): ResourceState => ({
  physicalId: 'stream',
  resourceType: TYPE,
  properties,
  attributes: {},
  dependencies: [],
  provisionedBy: 'sdk',
});

beforeEach(() => {
  logged.lines.length = 0;
  live.version = 1;
  live.destination = { SnowflakeDestinationDescription: snowflakeDescription() };
  clearWriteOnlyDriftPathsCache();
  registry.provider = new FirehoseProvider();
  saved.mockReset().mockResolvedValue('"etag-2"');
  firehoseSend.mockReset().mockImplementation(
    async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
      switch (cmd.constructor.name) {
        case 'DescribeDeliveryStreamCommand':
          return {
            DeliveryStreamDescription: {
              DeliveryStreamName: 'stream',
              DeliveryStreamARN: 'arn:aws:firehose:us-east-1:000000000000:deliverystream/stream',
              DeliveryStreamStatus: 'ACTIVE',
              DeliveryStreamType: 'DirectPut',
              DeliveryStreamEncryptionConfiguration: { Status: 'DISABLED' },
              VersionId: String(live.version),
              Destinations: [
                { DestinationId: 'destinationId-000000000001', ...structuredClone(live.destination) },
              ],
              HasMoreDestinations: false,
            },
          };
        case 'ListTagsForDeliveryStreamCommand':
          return { Tags: [], HasMoreTags: false };
        case 'UpdateDestinationCommand':
          return updateDestination(cmd.input);
        default:
          return {};
      }
    }
  );
  exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
    throw new Error('__exit__');
  }) as never);
});
afterEach(() => {
  exitSpy.mockRestore();
});

const liveSnowflake = () =>
  live.destination['SnowflakeDestinationDescription'] as Record<string, unknown>;

describe('a Snowflake stream the SDK route manages (go-to-k/cdkd#8458)', () => {
  // Pre-#8458 `cdkd import` recorded such a stream `sdk` (it now routes by the
  // template, as a deploy does).
  for (const label of ['a template baseline', 'an observed baseline'] as const) {
    const record = async () =>
      label === 'a template baseline'
        ? templateRecord(snowflakeTemplate())
        : await captured(snowflakeTemplate());

    it(`${label}: nothing changed is clean, and --json prints no credential`, async () => {
      mockGetState.mockResolvedValue(stack(await record()));
      const out = await runDrift(['--json']);
      expect(driftedPaths(out)).toEqual([]);
      expect(out).not.toMatch(SECRET_TEXT);
    });

    it(`${label}: a table changed out of band is drift`, async () => {
      const resource = await record();
      liveSnowflake()['Table'] = 'OTHER';
      mockGetState.mockResolvedValue(stack(resource));
      const out = await runDrift(['--json']);
      expect(driftedPaths(out)).toEqual(['SnowflakeDestinationConfiguration.Table']);
      expect(out).not.toMatch(SECRET_TEXT);
    });

    it(`${label}: its revert sends the table back and no credential`, async () => {
      const resource = await record();
      liveSnowflake()['Table'] = 'OTHER';
      mockGetState.mockResolvedValue(stack(resource));
      await runDrift(['--revert', '--yes']);
      expect(liveSnowflake()['Table']).toBe('T1');
      const updates = sent('UpdateDestinationCommand');
      expect(updates).toHaveLength(1);
      expect(JSON.stringify(updates)).not.toMatch(SECRET_TEXT);
      expect(logged.lines.join('\n')).not.toMatch(SECRET_TEXT);
      expect(exitCode()).toBe(0);
    });
  }

  it('a template baseline: the revert plan prints no credential and writes nothing', async () => {
    mockGetState.mockResolvedValue(stack(templateRecord(snowflakeTemplate())));
    liveSnowflake()['Table'] = 'OTHER';
    const out = await runDrift(['--revert', '--dry-run']);
    expect(out + logged.lines.join('\n')).not.toMatch(SECRET_TEXT);
    expect(out + logged.lines.join('\n')).toMatch(/SnowflakeDestinationConfiguration.Table/);
    expect(writes()).toEqual([]);
  });

  it('a revert sends the read-shaped update AWS took (measured), without PrivateKey', async () => {
    mockGetState.mockResolvedValue(stack(await captured(snowflakeTemplate())));
    liveSnowflake()['Table'] = 'OTHER';
    await runDrift(['--revert', '--yes']);
    const [update] = sent('UpdateDestinationCommand');
    const { S3DestinationDescription: s3, ...members } = snowflakeDescription();
    expect(update?.['SnowflakeDestinationUpdate']).toEqual({ ...members, S3Update: s3 });
  });

  it('--accept records the new table and never a credential', async () => {
    mockGetState.mockResolvedValue(stack(templateRecord(snowflakeTemplate())));
    liveSnowflake()['Table'] = 'OTHER';
    await runDrift(['--accept', '--yes']);
    const resource = lastSaved().resources['R']!;
    expect(
      (resource.observedProperties?.['SnowflakeDestinationConfiguration'] as Record<string, unknown>)[
        'Table'
      ]
    ).toBe('OTHER');
    expect(JSON.stringify(resource.observedProperties)).not.toMatch(SECRET_TEXT);
  });
});

describe('a Snowflake destination appearing on an SDK-managed stream (go-to-k/cdkd#8458)', () => {
  // Firehose refuses a destination-type change to or from Snowflake, so the
  // block appears only on a same-named stream re-created out of band.
  beforeEach(() => {
    live.destination = { ExtendedS3DestinationDescription: extendedS3Description() };
  });

  it('a record captured since #8458 lists the key, and reports the block that appears', async () => {
    const resource = await captured(extendedS3Template());
    expect(resource.ccUnsetKeysAtCapture).toContain('SnowflakeDestinationConfiguration');
    live.destination = { SnowflakeDestinationDescription: snowflakeDescription() };
    mockGetState.mockResolvedValue(stack(resource));
    const out = await runDrift(['--json']);
    expect(driftedPaths(out)).toEqual([
      'ExtendedS3DestinationConfiguration',
      'SnowflakeDestinationConfiguration',
    ]);
    expect(out).not.toMatch(SECRET_TEXT);
  });

  it('its revert is refused before any write, naming why (a switch from Snowflake is refused)', async () => {
    const resource = await captured(extendedS3Template());
    live.destination = { SnowflakeDestinationDescription: snowflakeDescription() };
    mockGetState.mockResolvedValue(stack(resource));
    await runDrift(['--revert', '--yes']);
    expect(writes()).toEqual([]);
    // The integ arm's needle (drift-revert-firehose Phase 9f).
    expect(logged.lines.join('\n')).toContain('could not revert');
    expect(logged.lines.join('\n')).toContain('to or from Snowflake');
    expect(live.destination['SnowflakeDestinationDescription']).toBeDefined();
    expect(exitCode()).toBe(2);
  });

  it('an unchanged stream stays clean', async () => {
    mockGetState.mockResolvedValue(stack(await captured(extendedS3Template())));
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
  });
});
