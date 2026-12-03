import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

/**
 * go-to-k/cdkd#7643: the ORDER guarantees around `parseCreatePlan`.
 *
 * - `create()` sends what its pre-flight parsed, so a state replay's downgrade
 *   warns ONCE (a send side that re-parsed would warn a second time), and only
 *   after `CreateBucket` succeeds: a replay whose `CreateBucket` fails warns
 *   about no bucket.
 * - The configuration stage (versioning / ownership / encryption) is parsed
 *   before the sub-configuration stage, so with both malformed the
 *   configuration refusal is the one reported, as the old create reached it
 *   first after `CreateBucket`.
 * - `update()`'s per-item appliers keep parse-then-Put per item: an earlier
 *   well-formed item is Put before a later malformed one refuses.
 */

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

// CreateBucket goes through its own S3Client (issue #4639); forward it to the
// shared double below, so every S3 call this file could reach is counted.
vi.mock('@aws-sdk/client-s3', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-s3')>()),
  ...(await import('./s3-create-client-forward.js')).forwardedS3Client(),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    s3: { send: mockSend, config: { region: () => Promise.resolve('eu-west-1') } },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    child: () => childLogger,
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

import { S3BucketProvider } from '../../../src/provisioning/providers/s3-bucket-provider.js';

const RESOURCE_TYPE = 'AWS::S3::Bucket';
const LOGICAL_ID = 'Bucket';
const DEST = { BucketArn: 'arn:aws:s3:::dest', Format: 'CSV' };

interface ReplayCase {
  family: string;
  bag: Record<string, unknown>;
  /** The family's Put, which the replay downgrade skips. */
  put: string;
  /** Matches that family's downgrade warning. */
  warns: RegExp;
}

// The `replayDowngrades: true` cases of s3-bucket-refuse-create-before-create-7643.test.ts.
const REPLAY_CASES: ReplayCase[] = [
  {
    family: 'VersioningConfiguration',
    bag: { VersioningConfiguration: { Status: 5 } },
    put: 'PutBucketVersioningCommand',
    warns: /VersioningConfiguration\.Status/,
  },
  {
    family: 'NotificationConfiguration',
    bag: { NotificationConfiguration: { EventBridgeConfiguration: { EventBridgeEnabled: 'yes' } } },
    put: 'PutBucketNotificationConfigurationCommand',
    warns: /EventBridgeEnabled/,
  },
  {
    family: 'LifecycleConfiguration',
    bag: { LifecycleConfiguration: { Rules: [{ Status: 'Enabled', Filter: 'logs/' }] } },
    put: 'PutBucketLifecycleConfigurationCommand',
    warns: /LifecycleConfiguration\.Rules\[\]\.Filter/,
  },
  {
    family: 'LoggingConfiguration (the create gate)',
    bag: { LoggingConfiguration: { DestinationBucketName: 5 } },
    put: 'PutBucketLoggingCommand',
    warns: /LoggingConfiguration\.DestinationBucketName/,
  },
  {
    family: 'LoggingConfiguration (the applier)',
    bag: { LoggingConfiguration: { DestinationBucketName: 'logs', LogFilePrefix: 5 } },
    put: 'PutBucketLoggingCommand',
    warns: /LoggingConfiguration\.LogFilePrefix/,
  },
  {
    family: 'MetricsConfigurations',
    bag: { MetricsConfigurations: [{ Id: 'm', TagFilters: 'x' }] },
    put: 'PutBucketMetricsConfigurationCommand',
    warns: /MetricsConfigurations\[\]\.TagFilters/,
  },
  {
    family: 'AnalyticsConfigurations',
    bag: { AnalyticsConfigurations: [{ Id: 'a', StorageClassAnalysis: 'x' }] },
    put: 'PutBucketAnalyticsConfigurationCommand',
    warns: /AnalyticsConfigurations\[\]\.StorageClassAnalysis/,
  },
  {
    family: 'IntelligentTieringConfigurations',
    bag: {
      IntelligentTieringConfigurations: [
        { Id: 'i', Status: 5, Tierings: [{ AccessTier: 'ARCHIVE_ACCESS', Days: 90 }] },
      ],
    },
    put: 'PutBucketIntelligentTieringConfigurationCommand',
    warns: /IntelligentTieringConfigurations\[\]\.Status/,
  },
  {
    family: 'InventoryConfigurations',
    bag: {
      InventoryConfigurations: [
        {
          Id: 'v',
          Enabled: 'maybe',
          IncludedObjectVersions: 'All',
          ScheduleFrequency: 'Daily',
          Destination: DEST,
        },
      ],
    },
    put: 'PutBucketInventoryConfigurationCommand',
    warns: /InventoryConfigurations\[\]\.Enabled/,
  },
  {
    family: 'ReplicationConfiguration',
    bag: {
      ReplicationConfiguration: {
        Role: 'arn:aws:iam::123456789012:role/r',
        Rules: [{ Status: 'Enabled', Filter: 'x', Destination: { Bucket: 'arn:aws:s3:::d' } }],
      },
    },
    put: 'PutBucketReplicationCommand',
    warns: /ReplicationConfiguration\.Rules\[\]\.Filter/,
  },
  {
    family: 'ObjectLockConfiguration',
    bag: {
      ObjectLockEnabled: true,
      ObjectLockConfiguration: {
        ObjectLockEnabled: 'Enabled',
        Rule: { DefaultRetention: { Mode: 'GOVERNANCE', Days: 1, DefaultEventHold: 'x' } },
      },
    },
    put: 'PutObjectLockConfigurationCommand',
    warns: /ObjectLockConfiguration\.Rule\.DefaultRetention\.DefaultEventHold/,
  },
];

const sentNames = (): string[] =>
  mockSend.mock.calls.map(
    ([command]) => (command as { constructor: { name: string } }).constructor.name
  );

const warnsMatching = (re: RegExp): number =>
  childLogger.warn.mock.calls.filter(([message]) => re.test(String(message))).length;

async function messageOf(run: () => unknown): Promise<string | undefined> {
  try {
    await run();
    return undefined;
  } catch (error) {
    return (error as Error).message;
  }
}

let provider: S3BucketProvider;

beforeEach(() => {
  vi.clearAllMocks();
  childLogger.child.mockReturnValue(childLogger);
  mockSend.mockResolvedValue({});
  provider = new S3BucketProvider();
});

describe('create() sends its pre-flight plan (go-to-k/cdkd#7643)', () => {
  it.each(REPLAY_CASES)(
    '$family: a replayed create sends CreateBucket, skips the Put, and warns once',
    async (c) => {
      await provider.create(
        LOGICAL_ID,
        RESOURCE_TYPE,
        { BucketName: 'bucket-7643', ...structuredClone(c.bag) },
        { replayingState: true }
      );
      const sent = sentNames();
      expect(sent[0]).toBe('CreateBucketCommand');
      expect(sent).not.toContain(c.put);
      // A send side that re-parsed instead of taking the plan warns twice.
      expect(warnsMatching(c.warns)).toBe(1);
    }
  );
});

describe("a replayed create's downgrade warnings wait for CreateBucket (go-to-k/cdkd#7643)", () => {
  const replay = (c: ReplayCase): Promise<unknown> =>
    provider.create(
      LOGICAL_ID,
      RESOURCE_TYPE,
      { BucketName: 'bucket-7643', ...structuredClone(c.bag) },
      { replayingState: true }
    );

  it.each(REPLAY_CASES)(
    '$family: a CreateBucket that fails leaves no warning about the bucket',
    async (c) => {
      mockSend.mockImplementation(async (command: { constructor: { name: string } }) => {
        if (command.constructor.name === 'CreateBucketCommand') {
          throw Object.assign(new Error('The specified bucket is not valid.'), {
            name: 'InvalidBucketName',
          });
        }
        return {};
      });
      expect(await messageOf(() => replay(c))).toBeDefined();
      expect(sentNames()).toContain('CreateBucketCommand');
      expect(warnsMatching(c.warns)).toBe(0);
    }
  );

  it.each(REPLAY_CASES)(
    '$family: a CreateBucket that succeeds is followed by the warning, once',
    async (c) => {
      await replay(c);
      const createIndex = sentNames().indexOf('CreateBucketCommand');
      expect(createIndex).toBeGreaterThanOrEqual(0);
      const createOrder = mockSend.mock.invocationCallOrder[createIndex]!;
      const warnOrders = childLogger.warn.mock.calls.flatMap(([message], index) =>
        c.warns.test(String(message)) ? [childLogger.warn.mock.invocationCallOrder[index]!] : []
      );
      expect(warnOrders).toHaveLength(1);
      expect(warnOrders[0]).toBeGreaterThan(createOrder);
    }
  );

  it('the warnings print in parse order', async () => {
    await provider.create(
      LOGICAL_ID,
      RESOURCE_TYPE,
      {
        BucketName: 'bucket-7643',
        VersioningConfiguration: { Status: 5 },
        MetricsConfigurations: [{ Id: 'm', TagFilters: 'x' }],
      },
      { replayingState: true }
    );
    const messages = childLogger.warn.mock.calls.map(([message]) => String(message));
    const versioning = messages.findIndex((m) => /VersioningConfiguration\.Status/.test(m));
    const metrics = messages.findIndex((m) => /MetricsConfigurations\[\]\.TagFilters/.test(m));
    expect(versioning).toBeGreaterThanOrEqual(0);
    expect(metrics).toBeGreaterThan(versioning);
  });
});

describe('the configuration stage is parsed before the sub-configuration stage (go-to-k/cdkd#7643)', () => {
  const bag = (): Record<string, unknown> => ({
    BucketName: 'bucket-7643',
    VersioningConfiguration: { Status: 5 },
    MetricsConfigurations: [{ Id: 'm', TagFilters: 'x' }],
  });

  it('create() and refuseCreate report the versioning refusal, with no AWS call', async () => {
    const fromCreate = await messageOf(() => provider.create(LOGICAL_ID, RESOURCE_TYPE, bag()));
    expect(fromCreate).toMatch(/VersioningConfiguration\.Status/);
    expect(fromCreate).not.toMatch(/MetricsConfigurations/);
    expect(mockSend).not.toHaveBeenCalled();

    const fromRefuse = await messageOf(() =>
      provider.refuseCreate(LOGICAL_ID, RESOURCE_TYPE, bag())
    );
    expect(fromRefuse).toBe(fromCreate);
    expect(mockSend).not.toHaveBeenCalled();
  });
});

describe('update() keeps per-item parse-then-Put (go-to-k/cdkd#7643)', () => {
  const metrics = (): Array<Record<string, unknown>> => [
    { Id: 'good', Prefix: 'p/' },
    { Id: 'bad', TagFilters: 'x' },
  ];
  const metricsPuts = (): unknown[] =>
    mockSend.mock.calls
      .map(([command]) => command as { constructor: { name: string }; input: { Id?: string } })
      .filter((command) => command.constructor.name === 'PutBucketMetricsConfigurationCommand')
      .map((command) => command.input.Id);

  it('the update diff Puts the first item before the second item refuses', async () => {
    // `refuseUnusable`: the template-path arm, where an applier throws
    // instead of warn-skipping. update() runs it on a no-write probe first,
    // so the order is only observable on the provider's real client.
    const message = await messageOf(() =>
      provider.applySubConfigDiffs(
        'bucket-7643',
        { BucketName: 'bucket-7643', MetricsConfigurations: metrics() },
        { BucketName: 'bucket-7643' },
        undefined,
        true
      )
    );
    expect(message).toMatch(/MetricsConfigurations\[\]\.TagFilters/);
    expect(metricsPuts()).toEqual(['good']);
  });

  it("update()'s metrics applier Puts the first item before the second item refuses", async () => {
    const message = await messageOf(() =>
      provider.applyMetricsConfigurations('bucket-7643', metrics())
    );
    expect(message).toMatch(/MetricsConfigurations\[\]\.TagFilters/);
    expect(metricsPuts()).toEqual(['good']);
  });

  it('a replayed update() Puts the first item and warn-skips the second', async () => {
    // The state-region guard reads the bucket's region first ({} = us-east-1).
    mockSend.mockImplementation(async (command: { constructor: { name: string } }) =>
      command.constructor.name === 'GetBucketLocationCommand'
        ? { LocationConstraint: 'eu-west-1' }
        : {}
    );
    await provider.update(
      LOGICAL_ID,
      'bucket-7643',
      RESOURCE_TYPE,
      { BucketName: 'bucket-7643', MetricsConfigurations: metrics() },
      { BucketName: 'bucket-7643' },
      { replayingState: true }
    );
    expect(metricsPuts()).toEqual(['good']);
    expect(warnsMatching(/MetricsConfigurations\[\]\.TagFilters/)).toBe(1);
  });
});
