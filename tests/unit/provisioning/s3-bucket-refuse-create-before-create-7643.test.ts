import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

/**
 * go-to-k/cdkd#7643: `AWS::S3::Bucket`'s `create()` sent `CreateBucket` first
 * and only then refused a malformed sub-configuration inside its `apply*`
 * helpers, so a destroy-then-create replacement deleted the old bucket, made a
 * new one and refused, leaving a half-configured bucket in its place; and
 * `refuseCreate` (go-to-k/cdkd#7627) could not mirror those refusals.
 *
 * Each family's refusal now runs in the pre-flight `create()` and
 * `refuseCreate` share. Per family: `create()` refuses with NO AWS call (it
 * used to send `CreateBucket` first), `refuseCreate` throws the very same
 * message, and a state replay (`replayingState`, the rollback's delete-first
 * reversal) keeps its downgrade, so `refuseCreate` lets it through.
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

interface FamilyCase {
  family: string;
  /** The sub-configuration members, beside an explicit `BucketName`. */
  bag: Record<string, unknown>;
  says: RegExp;
  /** The family has a state-replay downgrade (all but two do). */
  replayDowngrades: boolean;
}

const DEST = { BucketArn: 'arn:aws:s3:::dest', Format: 'CSV' };

const CASES: FamilyCase[] = [
  {
    family: 'VersioningConfiguration',
    bag: { VersioningConfiguration: { Status: 5 } },
    says: /AWS::S3::Bucket VersioningConfiguration\.Status/,
    replayDowngrades: true,
  },
  {
    family: 'OwnershipControls',
    bag: { OwnershipControls: { Rules: 'BucketOwnerEnforced' } },
    says: /OwnershipControls\.Rules must be an array \(got string\)/,
    replayDowngrades: false,
  },
  {
    family: 'BucketEncryption',
    bag: { BucketEncryption: { ServerSideEncryptionConfiguration: 'AES256' } },
    says: /BucketEncryption\.ServerSideEncryptionConfiguration must be an array \(got string\)/,
    replayDowngrades: false,
  },
  {
    family: 'NotificationConfiguration',
    bag: { NotificationConfiguration: { EventBridgeConfiguration: { EventBridgeEnabled: 'yes' } } },
    says: /EventBridgeEnabled[\s\S]*Omit the block entirely to leave EventBridge delivery disabled/,
    replayDowngrades: true,
  },
  {
    family: 'LifecycleConfiguration',
    bag: { LifecycleConfiguration: { Rules: [{ Status: 'Enabled', Filter: 'logs/' }] } },
    says: /LifecycleConfiguration\.Rules\[\]\.Filter/,
    replayDowngrades: true,
  },
  {
    family: 'LoggingConfiguration (the create gate)',
    bag: { LoggingConfiguration: { DestinationBucketName: 5 } },
    says: /AWS::S3::Bucket LoggingConfiguration\.DestinationBucketName/,
    replayDowngrades: true,
  },
  {
    family: 'LoggingConfiguration (the applier)',
    bag: { LoggingConfiguration: { DestinationBucketName: 'logs', LogFilePrefix: 5 } },
    says: /AWS::S3::Bucket LoggingConfiguration\.LogFilePrefix/,
    replayDowngrades: true,
  },
  {
    family: 'MetricsConfigurations',
    bag: { MetricsConfigurations: [{ Id: 'm', TagFilters: 'x' }] },
    says: /MetricsConfigurations\[\]\.TagFilters/,
    replayDowngrades: true,
  },
  {
    family: 'AnalyticsConfigurations',
    bag: { AnalyticsConfigurations: [{ Id: 'a', StorageClassAnalysis: 'x' }] },
    says: /AnalyticsConfigurations\[\]\.StorageClassAnalysis/,
    replayDowngrades: true,
  },
  {
    family: 'IntelligentTieringConfigurations',
    bag: {
      IntelligentTieringConfigurations: [
        { Id: 'i', Status: 5, Tierings: [{ AccessTier: 'ARCHIVE_ACCESS', Days: 90 }] },
      ],
    },
    says: /IntelligentTieringConfigurations\[\]\.Status/,
    replayDowngrades: true,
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
    says: /InventoryConfigurations\[\]\.Enabled[\s\S]*Omit the field entirely to use the default/,
    replayDowngrades: true,
  },
  {
    family: 'ReplicationConfiguration',
    bag: {
      ReplicationConfiguration: {
        Role: 'arn:aws:iam::123456789012:role/r',
        Rules: [{ Status: 'Enabled', Filter: 'x', Destination: { Bucket: 'arn:aws:s3:::d' } }],
      },
    },
    says: /ReplicationConfiguration\.Rules\[\]\.Filter/,
    replayDowngrades: true,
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
    says: /ObjectLockConfiguration\.Rule\.DefaultRetention\.DefaultEventHold/,
    replayDowngrades: true,
  },
];

const bagOf = (c: FamilyCase): Record<string, unknown> => ({
  BucketName: 'bucket-7643',
  ...structuredClone(c.bag),
});

/** What `create()` throws, or `undefined` when it resolves. */
async function createMessage(
  provider: S3BucketProvider,
  bag: Record<string, unknown>
): Promise<string | undefined> {
  try {
    await provider.create(LOGICAL_ID, RESOURCE_TYPE, bag);
    return undefined;
  } catch (error) {
    return (error as Error).message;
  }
}

/** What `refuseCreate` throws, or `undefined` when it lets the bag through. */
function refuseCreateMessage(
  provider: S3BucketProvider,
  bag: Record<string, unknown>,
  replayingState = false
): string | undefined {
  try {
    provider.refuseCreate(
      LOGICAL_ID,
      RESOURCE_TYPE,
      bag,
      replayingState ? { replayingState: true } : undefined
    );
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

describe('S3 bucket sub-configuration refusals run before CreateBucket (go-to-k/cdkd#7643)', () => {
  it.each(CASES)(
    '$family: create() refuses with no AWS call, and refuseCreate throws the same',
    async (c) => {
      const message = await createMessage(provider, bagOf(c));
      expect(message).toMatch(c.says);
      expect(message).toMatch(new RegExp(`^Failed to create S3 bucket ${LOGICAL_ID}: `));
      // The old create sent `CreateBucket` (and, on the refusal, a cleanup
      // `DeleteBucket`) before this message existed.
      expect(mockSend).not.toHaveBeenCalled();

      expect(refuseCreateMessage(provider, bagOf(c))).toBe(message);
      expect(mockSend).not.toHaveBeenCalled();
    }
  );

  it.each(CASES.filter((c) => c.replayDowngrades))(
    '$family: a state replay keeps its downgrade, so refuseCreate lets it through',
    (c) => {
      expect(refuseCreateMessage(provider, bagOf(c), true)).toBeUndefined();
      expect(mockSend).not.toHaveBeenCalled();
      // The downgrade is held for create() to announce after CreateBucket
      // (s3-bucket-create-plan-order-7643.test.ts), never printed here.
      const { plan } = provider.refuseCreate(LOGICAL_ID, RESOURCE_TYPE, bagOf(c), {
        replayingState: true,
      });
      expect(plan.deferredWarnings.length).toBeGreaterThan(0);
      expect(childLogger.warn).not.toHaveBeenCalled();
    }
  );

  it.each(CASES.filter((c) => !c.replayDowngrades))(
    '$family: no replay downgrade exists, so a replay is refused as create() refuses it',
    async (c) => {
      const message = await createMessage(provider, bagOf(c));
      mockSend.mockClear();
      expect(refuseCreateMessage(provider, bagOf(c), true)).toBe(message);
      expect(mockSend).not.toHaveBeenCalled();
    }
  );

  it('a well-formed bag passes the pre-flight and reaches CreateBucket', async () => {
    const bag = {
      BucketName: 'bucket-7643',
      VersioningConfiguration: { Status: 'Enabled' },
      LifecycleConfiguration: { Rules: [{ Status: 'Enabled', ExpirationInDays: 30 }] },
      MetricsConfigurations: [{ Id: 'm', Prefix: 'p/' }],
    };
    expect(refuseCreateMessage(provider, structuredClone(bag))).toBeUndefined();
    expect(await createMessage(provider, structuredClone(bag))).toBeUndefined();
    const sent = mockSend.mock.calls.map(
      ([command]) => (command as { constructor: { name: string } }).constructor.name
    );
    expect(sent[0]).toBe('CreateBucketCommand');
    expect(sent).toEqual(
      expect.arrayContaining([
        'PutBucketVersioningCommand',
        'PutBucketLifecycleConfigurationCommand',
        'PutBucketMetricsConfigurationCommand',
      ])
    );
  });
});

// A resolved secret the refusals quote (an inventory / analytics Destination
// of the wrong kind) is masked BEFORE it is stringified (#2178): JSON escapes
// a `"` or `\` out of reach of a message-level mask. refuseCreate runs on the
// same masked view create() does.
describe('refuseCreate masks a quoted resolved value like create() (go-to-k/cdkd#7643)', () => {
  const SECRET = 'SeCrEt"q\\x';
  const maskSecrets = (text: string): string => text.split(SECRET).join('***');
  const bags = {
    inventory: {
      InventoryConfigurations: [
        { Id: 'v', Enabled: true, IncludedObjectVersions: 'All', ScheduleFrequency: 'Daily', Destination: SECRET },
      ],
    },
    analytics: {
      AnalyticsConfigurations: [{ Id: 'a', StorageClassAnalysis: { DataExport: { OutputSchemaVersion: 'V_1', Destination: SECRET } } }],
    },
  };

  it.each(Object.entries(bags))('%s Destination', async (_name, bag) => {
    let fromRefuse = '';
    try {
      provider.refuseCreate('B', 'AWS::S3::Bucket', structuredClone(bag), { maskSecrets });
    } catch (error) {
      fromRefuse = (error as Error).message;
    }
    let fromCreate = '';
    try {
      await provider.create('B', 'AWS::S3::Bucket', structuredClone(bag), { maskSecrets });
    } catch (error) {
      fromCreate = (error as Error).message;
    }
    expect(fromRefuse).toMatch(/must be an object/);
    expect(fromRefuse).toBe(fromCreate);
    expect(fromRefuse).not.toContain('SeCrEt');
    expect(mockSend).not.toHaveBeenCalled();
  });
});
