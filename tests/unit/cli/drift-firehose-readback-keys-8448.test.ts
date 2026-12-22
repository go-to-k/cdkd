import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';

// go-to-k/cdkd#8448: six schema write-only Firehose blocks the SDK read reports
// whenever set are declared read back (`getDriftReadbackKeys`), so a capture
// lists them unset and drift reports one that appears. Real `cdkd drift`, real
// Firehose provider, a mocked Firehose client answering as AWS did (us-east-1,
// 2026-12-17, throwaway Direct PUT streams):
// - every S3 stream, created with S3DestinationConfiguration or with
//   ExtendedS3DestinationConfiguration, is described with BOTH an
//   `S3DestinationDescription` and an `ExtendedS3DestinationDescription`, so
//   `S3DestinationConfiguration` is never declared, and reported (in place of
//   the extended key) only for a record declaring it (go-to-k/cdkd#8848);
// - UpdateDestination from an ExtendedS3 stream to Elasticsearch /
//   Amazonopensearchservice / AmazonOpenSearchServerless / Iceberg is refused,
//   and no call changes a stream's source, so each block appears only on a
//   same-named stream re-created out of band, and its revert is refused.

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

import { createDriftCommand } from '../../../src/cli/commands/drift.js';
import { clearWriteOnlyDriftPathsCache } from '../../../src/cli/commands/drift/baseline-keys.js';
import { FirehoseProvider } from '../../../src/provisioning/providers/firehose-provider.js';
import { stampCcUnsetKeysAtCapture } from '../../../src/provisioning/cc-unset-at-capture.js';

const TYPE = 'AWS::KinesisFirehose::DeliveryStream';
const ROLE = 'arn:aws:iam::000000000000:role/firehose';
const BUCKET = 'arn:aws:s3:::backup';

/** The S3 description AWS returned for a stream created with only a role and a bucket. */
const s3Description = () => ({
  RoleARN: ROLE,
  BucketARN: BUCKET,
  BufferingHints: { SizeInMBs: 5, IntervalInSeconds: 300 },
  CompressionFormat: 'UNCOMPRESSED',
  EncryptionConfiguration: { NoEncryptionConfig: 'NoEncryption' },
  CloudWatchLoggingOptions: { Enabled: false },
});
const extendedS3Description = () => ({ ...s3Description(), S3BackupMode: 'Disabled' });
/** Every S3 stream, legacy- or extended-declared (measured). */
const s3Destinations = () => ({
  S3DestinationDescription: s3Description(),
  ExtendedS3DestinationDescription: extendedS3Description(),
});

const live = vi.hoisted(() => ({
  version: 1,
  type: 'DirectPut',
  source: undefined as Record<string, unknown> | undefined,
  destination: {} as Record<string, unknown>,
}));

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

const WRITES = [
  'CreateDeliveryStreamCommand',
  'DeleteDeliveryStreamCommand',
  'UpdateDestinationCommand',
  'TagDeliveryStreamCommand',
  'UntagDeliveryStreamCommand',
  'StartDeliveryStreamEncryptionCommand',
  'StopDeliveryStreamEncryptionCommand',
];
const writes = () =>
  firehoseSend.mock.calls
    .map(([cmd]) => (cmd as { constructor: { name: string } }).constructor.name)
    .filter((name) => WRITES.includes(name));

let exitSpy: ReturnType<typeof vi.spyOn>;
const exitCode = (): number | undefined => {
  const calls = exitSpy.mock.calls;
  return calls.length === 0 ? 0 : (calls[calls.length - 1]![0] as number | undefined);
};
const driftedPaths = (out: string): string[] => {
  const [report] = JSON.parse(out) as Array<{ drifted: Array<{ changes: Array<{ path: string }> }> }>;
  return report!.drifted.flatMap((d) => d.changes.map((c) => c.path)).sort();
};

const extendedS3Template = () => ({
  DeliveryStreamName: 'stream',
  DeliveryStreamType: 'DirectPut',
  ExtendedS3DestinationConfiguration: { RoleARN: ROLE, BucketARN: BUCKET },
});
const s3Template = () => ({
  DeliveryStreamName: 'stream',
  DeliveryStreamType: 'DirectPut',
  S3DestinationConfiguration: { RoleARN: ROLE, BucketARN: BUCKET },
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

/** A record as the SDK route's deploy captures it: the read now, its unset keys listed. */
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

beforeEach(() => {
  live.version = 1;
  live.type = 'DirectPut';
  live.source = undefined;
  live.destination = s3Destinations();
  logged.lines.length = 0;
  clearWriteOnlyDriftPathsCache();
  registry.provider = new FirehoseProvider();
  saved.mockReset().mockResolvedValue('"etag-2"');
  firehoseSend.mockReset().mockImplementation(async (cmd: { constructor: { name: string } }) => {
    switch (cmd.constructor.name) {
      case 'DescribeDeliveryStreamCommand':
        return {
          DeliveryStreamDescription: {
            DeliveryStreamName: 'stream',
            DeliveryStreamARN: 'arn:aws:firehose:us-east-1:000000000000:deliverystream/stream',
            DeliveryStreamStatus: 'ACTIVE',
            DeliveryStreamType: live.type,
            DeliveryStreamEncryptionConfiguration: { Status: 'DISABLED' },
            VersionId: String(live.version),
            ...(live.source !== undefined && { Source: structuredClone(live.source) }),
            Destinations: [
              { DestinationId: 'destinationId-000000000001', ...structuredClone(live.destination) },
            ],
            HasMoreDestinations: false,
          },
        };
      case 'ListTagsForDeliveryStreamCommand':
        return { Tags: [], HasMoreTags: false };
      default:
        return {};
    }
  });
  exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
    throw new Error('__exit__');
  }) as never);
});
afterEach(() => {
  exitSpy.mockRestore();
});

const OPENSEARCH_REFUSAL =
  'between the Elasticsearch / Amazonopensearchservice / AmazonOpenSearchServerless family and a destination outside it (measured); a switch within the family was not measured and is refused regardless';
const SOURCE_REFUSAL = "no call that changes a delivery stream's source";

/**
 * Each declared block, the live stream re-created out of band with it, the
 * paths drift reports then, and the refusal its revert names.
 */
const APPEARING: ReadonlyArray<{
  key: string;
  recreate: () => void;
  paths: readonly string[];
  refusal: string;
}> = [
  {
    key: 'ElasticsearchDestinationConfiguration',
    recreate: () => {
      live.destination = {
        ElasticsearchDestinationDescription: {
          RoleARN: ROLE,
          DomainARN: 'arn:aws:es:us-east-1:000000000000:domain/d',
          IndexName: 'logs',
          S3DestinationDescription: s3Description(),
        },
      };
    },
    paths: ['ElasticsearchDestinationConfiguration', 'ExtendedS3DestinationConfiguration'],
    refusal: OPENSEARCH_REFUSAL,
  },
  {
    key: 'AmazonopensearchserviceDestinationConfiguration',
    recreate: () => {
      live.destination = {
        AmazonopensearchserviceDestinationDescription: {
          RoleARN: ROLE,
          DomainARN: 'arn:aws:es:us-east-1:000000000000:domain/d',
          IndexName: 'logs',
          S3DestinationDescription: s3Description(),
        },
      };
    },
    paths: ['AmazonopensearchserviceDestinationConfiguration', 'ExtendedS3DestinationConfiguration'],
    refusal: OPENSEARCH_REFUSAL,
  },
  {
    key: 'AmazonOpenSearchServerlessDestinationConfiguration',
    recreate: () => {
      live.destination = {
        AmazonOpenSearchServerlessDestinationDescription: {
          RoleARN: ROLE,
          CollectionEndpoint: 'https://abc.us-east-1.aoss.amazonaws.com',
          IndexName: 'logs',
          S3DestinationDescription: s3Description(),
        },
      };
    },
    paths: [
      'AmazonOpenSearchServerlessDestinationConfiguration',
      'ExtendedS3DestinationConfiguration',
    ],
    refusal: OPENSEARCH_REFUSAL,
  },
  {
    key: 'IcebergDestinationConfiguration',
    recreate: () => {
      live.destination = {
        IcebergDestinationDescription: {
          RoleARN: ROLE,
          CatalogConfiguration: { CatalogARN: 'arn:aws:glue:us-east-1:000000000000:catalog' },
          DestinationTableConfigurationList: [
            { DestinationDatabaseName: 'db', DestinationTableName: 't1' },
          ],
          S3DestinationDescription: s3Description(),
        },
      };
    },
    paths: ['ExtendedS3DestinationConfiguration', 'IcebergDestinationConfiguration'],
    refusal: 'to or from Iceberg',
  },
  {
    key: 'KinesisStreamSourceConfiguration',
    recreate: () => {
      live.type = 'KinesisStreamAsSource';
      live.source = {
        KinesisStreamSourceDescription: {
          KinesisStreamARN: 'arn:aws:kinesis:us-east-1:000000000000:stream/src',
          RoleARN: ROLE,
          DeliveryStartTimestamp: new Date(Date.UTC(2026, 11, 17)),
        },
      };
    },
    paths: ['DeliveryStreamType', 'KinesisStreamSourceConfiguration'],
    refusal: SOURCE_REFUSAL,
  },
  {
    key: 'MSKSourceConfiguration',
    recreate: () => {
      live.type = 'MSKAsSource';
      live.source = {
        MSKSourceDescription: {
          MSKClusterARN: 'arn:aws:kafka:us-east-1:000000000000:cluster/c/1',
          TopicName: 'topic',
          AuthenticationConfiguration: { RoleARN: ROLE, Connectivity: 'PRIVATE' },
          DeliveryStartTimestamp: new Date(Date.UTC(2026, 11, 17)),
        },
      };
    },
    paths: ['DeliveryStreamType', 'MSKSourceConfiguration'],
    refusal: SOURCE_REFUSAL,
  },
];

describe('a declared write-only block appearing on an SDK-managed stream (go-to-k/cdkd#8448)', () => {
  it('the population: the six blocks, each declared', () => {
    expect(APPEARING.map((c) => c.key).sort()).toEqual([
      'AmazonOpenSearchServerlessDestinationConfiguration',
      'AmazonopensearchserviceDestinationConfiguration',
      'ElasticsearchDestinationConfiguration',
      'IcebergDestinationConfiguration',
      'KinesisStreamSourceConfiguration',
      'MSKSourceConfiguration',
    ]);
    const declared = new FirehoseProvider().getDriftReadbackKeys(TYPE);
    for (const { key } of APPEARING) expect(declared).toContain(key);
  });

  for (const { key, recreate, paths, refusal } of APPEARING) {
    it(`${key}: the read reports it whenever set`, async () => {
      recreate();
      const observed = (await (registry.provider as FirehoseProvider).readCurrentState(
        'stream',
        'R',
        TYPE,
        {}
      )) as Record<string, unknown>;
      expect(observed[key]).toBeDefined();
    });

    it(`${key}: a capture lists it, and drift reports the block that appears`, async () => {
      const resource = await captured(extendedS3Template());
      expect(resource.ccUnsetKeysAtCapture).toContain(key);
      recreate();
      mockGetState.mockResolvedValue(stack(resource));
      expect(driftedPaths(await runDrift(['--json']))).toEqual(paths);
    });

    it(`${key}: its revert is refused before any write, naming why`, async () => {
      const resource = await captured(extendedS3Template());
      recreate();
      mockGetState.mockResolvedValue(stack(resource));
      await runDrift(['--revert', '--yes']);
      expect(writes()).toEqual([]);
      expect(logged.lines.join('\n')).toContain('could not revert');
      expect(logged.lines.join('\n')).toContain(refusal);
      expect(exitCode()).toBe(2);
    });
  }

  it('an unchanged stream stays clean', async () => {
    mockGetState.mockResolvedValue(stack(await captured(extendedS3Template())));
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
  });
});

describe('S3DestinationConfiguration is never declared (go-to-k/cdkd#8448)', () => {
  it('a stream declared with it reads back under it alone (AWS describes both, measured)', async () => {
    const resource = await captured(s3Template());
    expect(resource.observedProperties).toHaveProperty('S3DestinationConfiguration');
    expect(resource.observedProperties).not.toHaveProperty('ExtendedS3DestinationConfiguration');
    expect(new FirehoseProvider().getDriftReadbackKeys(TYPE)).not.toContain(
      'S3DestinationConfiguration'
    );
    mockGetState.mockResolvedValue(stack(resource));
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
  });

  it('an ExtendedS3-declared stream never reports it, though AWS describes the S3 block too', async () => {
    const resource = await captured(extendedS3Template());
    expect(resource.ccUnsetKeysAtCapture).not.toContain('S3DestinationConfiguration');
    mockGetState.mockResolvedValue(stack(resource));
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
  });
});

describe('a record captured before go-to-k/cdkd#8448', () => {
  /** The list a capture stamped before the six keys were declared. */
  const legacy = async (): Promise<ResourceState> => {
    const resource = await captured(extendedS3Template());
    const declaredNow = new Set(APPEARING.map((c) => c.key));
    resource.ccUnsetKeysAtCapture = resource.ccUnsetKeysAtCapture!.filter(
      (key) => !declaredNow.has(key)
    );
    return resource;
  };

  it('an unchanged stream stays clean', async () => {
    mockGetState.mockResolvedValue(stack(await legacy()));
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
  });

  it('a block appearing is not compared on its absence (its list never proved it unset)', async () => {
    const resource = await legacy();
    APPEARING.find((c) => c.key === 'IcebergDestinationConfiguration')!.recreate();
    mockGetState.mockResolvedValue(stack(resource));
    expect(driftedPaths(await runDrift(['--json']))).toEqual(['ExtendedS3DestinationConfiguration']);
  });
});
