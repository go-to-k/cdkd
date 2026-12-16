/**
 * go-to-k/cdkd#8453: the settle proof after an update (`unsettledAfterUpdate`)
 * for a name the template REMOVED. It used to skip every such name before any
 * provider verdict, so a removal AWS did not show yet (S3 lifecycle rules
 * still read back after `DeleteBucketLifecycle`, notification targets after
 * the clearing Put) settled. The provider's verdict now decides; no verdict
 * proves the name by the call, as before.
 *
 * The class check drives the REAL S3 reader over a fake bucket twice, once
 * holding every sub-configuration and once holding none: every key the
 * reader reports must be classified, a removal must settle on the reader's
 * own unset answer, and must not on a held one.
 */
import { describe, it, expect } from 'vite-plus/test';
import { unsettledAfterUpdate } from '../../../src/deployment/unsettled-convergence.js';
import { S3BucketProvider } from '../../../src/provisioning/providers/s3-bucket-provider.js';
import { S3_REMOVAL_VERDICTS } from '../../../src/provisioning/providers/s3-bucket/unsettled-verdict.js';
import { AwsClients, setAwsClients } from '../../../src/utils/aws-clients.js';
import type { ResourceProvider } from '../../../src/types/resource.js';

setAwsClients(new AwsClients({ region: 'us-east-1' }));

type Bag = Record<string, unknown>;

const S3 = 'AWS::S3::Bucket';

function proof(
  provider: ResourceProvider,
  desired: Bag,
  live: Bag,
  names: string[],
  resourceType = S3
): Promise<string[]> {
  return unsettledAfterUpdate({
    provider: Object.assign(Object.create(provider) as ResourceProvider, {
      readCurrentState: async () => live,
    }),
    logicalId: 'B',
    physicalId: 'b',
    resourceType,
    recordedProperties: {},
    names: new Set(names),
    desired,
  });
}

describe('the shared proof asks the provider about a removed name', () => {
  const live = { P: 'still-held' };
  const withVerdict = (verdict: boolean | undefined): ResourceProvider =>
    ({ unsettledValueSettled: () => verdict }) as unknown as ResourceProvider;

  it('keeps it only on a `false` verdict', async () => {
    await expect(proof(withVerdict(false), {}, live, ['P'], 'X::Y::Z')).resolves.toEqual(['P']);
    await expect(proof(withVerdict(true), {}, live, ['P'], 'X::Y::Z')).resolves.toEqual([]);
    await expect(proof(withVerdict(undefined), {}, live, ['P'], 'X::Y::Z')).resolves.toEqual([]);
    await expect(proof({} as ResourceProvider, {}, live, ['P'], 'X::Y::Z')).resolves.toEqual([]);
  });

  it('a name the read does not report is still proven by the call', async () => {
    await expect(proof(withVerdict(false), {}, {}, ['P'], 'X::Y::Z')).resolves.toEqual([]);
  });
});

describe('S3: a removed lifecycle or notification configuration', () => {
  const provider = new S3BucketProvider();
  const rule = { Id: 'r', Status: 'Enabled', Prefix: 'logs/', ExpirationInDays: 30 };
  const queue = { Id: 'gen', Queue: 'arn:aws:sqs:us-east-1:000000000000:q', Event: 's3:ObjectCreated:*' };
  const off = { EventBridgeConfiguration: { EventBridgeEnabled: false } };

  it('LifecycleConfiguration settles only once the read holds no rule', async () => {
    const names = ['LifecycleConfiguration'];
    await expect(
      proof(provider, {}, { LifecycleConfiguration: { Rules: [rule] } }, names)
    ).resolves.toEqual(names);
    await expect(proof(provider, {}, { LifecycleConfiguration: { Rules: [] } }, names)).resolves.toEqual(
      []
    );
  });

  it('NotificationConfiguration settles only with no target and EventBridge off', async () => {
    const names = ['NotificationConfiguration'];
    await expect(
      proof(provider, {}, { NotificationConfiguration: { QueueConfigurations: [queue], ...off } }, names)
    ).resolves.toEqual(names);
    // An L2 `eventBridgeEnabled: true` removed drops the whole block.
    await expect(
      proof(provider, {}, { NotificationConfiguration: { EventBridgeConfiguration: { EventBridgeEnabled: true } } }, names)
    ).resolves.toEqual(names);
    await expect(proof(provider, {}, { NotificationConfiguration: off }, names)).resolves.toEqual([]);
  });

  it('a property whose removal sends nothing is proven by the call', async () => {
    const names = ['AccelerateConfiguration'];
    await expect(
      proof(provider, {}, { AccelerateConfiguration: { AccelerationStatus: 'Enabled' } }, names)
    ).resolves.toEqual([]);
  });

  it('versioning removed from an Object Lock bucket is proven by the call (the suspend is never sent)', async () => {
    const names = ['VersioningConfiguration'];
    const live = { VersioningConfiguration: { Status: 'Enabled' } };
    await expect(proof(provider, {}, live, names)).resolves.toEqual(names);
    // The top-level flag alone proves nothing: the bucket's read decides.
    await expect(
      proof(provider, { ObjectLockEnabled: true }, { ...live, ObjectLockConfiguration: {} }, names)
    ).resolves.toEqual(names);
    await expect(
      proof(
        provider,
        { ObjectLockEnabled: true },
        { ...live, ObjectLockConfiguration: { ObjectLockEnabled: 'Enabled' } },
        names
      )
    ).resolves.toEqual([]);
    await expect(proof(provider, { ObjectLockEnabled: true }, live, names)).resolves.toEqual([]);
    await expect(
      proof(provider, { ObjectLockConfiguration: { ObjectLockEnabled: 'Enabled' } }, live, names)
    ).resolves.toEqual([]);
    // Locked on the bucket though neither side declares it any more.
    await expect(
      proof(provider, {}, { ...live, ObjectLockConfiguration: { ObjectLockEnabled: 'Enabled' } }, names)
    ).resolves.toEqual([]);
  });

  it('an unclassified name stays unsettled', async () => {
    await expect(proof(provider, {}, { SomeNewKey: { X: 1 } }, ['SomeNewKey'])).resolves.toEqual([
      'SomeNewKey',
    ]);
  });
});

// ------------------------------------------------- class check over the reader

const notFound = (name: string): Error => Object.assign(new Error(name), { name });

/** What a bucket holding every sub-configuration answers, per command. */
const HELD: Readonly<Record<string, Bag>> = {
  GetBucketVersioningCommand: { Status: 'Enabled' },
  GetBucketEncryptionCommand: {
    ServerSideEncryptionConfiguration: {
      Rules: [{ ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'aws:kms', KMSMasterKeyID: 'k' }, BucketKeyEnabled: true }],
    },
  },
  GetBucketOwnershipControlsCommand: { OwnershipControls: { Rules: [{ ObjectOwnership: 'BucketOwnerEnforced' }] } },
  GetPublicAccessBlockCommand: { PublicAccessBlockConfiguration: { BlockPublicAcls: true } },
  GetBucketTaggingCommand: { TagSet: [{ Key: 'k', Value: 'v' }] },
  GetBucketLifecycleConfigurationCommand: { Rules: [{ ID: 'r', Status: 'Enabled', Filter: { Prefix: 'p/' }, Expiration: { Days: 3 } }] },
  GetBucketCorsCommand: { CORSRules: [{ AllowedMethods: ['GET'], AllowedOrigins: ['*'] }] },
  GetBucketWebsiteCommand: { IndexDocument: { Suffix: 'index.html' } },
  GetBucketLoggingCommand: { LoggingEnabled: { TargetBucket: 'logs', TargetPrefix: 'p/' } },
  GetBucketNotificationConfigurationCommand: {
    QueueConfigurations: [{ Id: 'gen', QueueArn: 'arn:aws:sqs:us-east-1:000000000000:q', Events: ['s3:ObjectCreated:*'] }],
    EventBridgeConfiguration: {},
  },
  GetBucketReplicationCommand: {
    ReplicationConfiguration: { Role: 'arn:aws:iam::000000000000:role/r', Rules: [{ ID: 'r', Status: 'Enabled', Destination: { Bucket: 'arn:aws:s3:::d' } }] },
  },
  GetObjectLockConfigurationCommand: {
    ObjectLockConfiguration: { ObjectLockEnabled: 'Enabled', Rule: { DefaultRetention: { Mode: 'GOVERNANCE', Days: 1 } } },
  },
  GetBucketAccelerateConfigurationCommand: { Status: 'Enabled' },
  ListBucketMetricsConfigurationsCommand: { MetricsConfigurationList: [{ Id: 'm' }], IsTruncated: false },
  ListBucketAnalyticsConfigurationsCommand: {
    AnalyticsConfigurationList: [{ Id: 'a', StorageClassAnalysis: {} }],
    IsTruncated: false,
  },
  ListBucketIntelligentTieringConfigurationsCommand: {
    IntelligentTieringConfigurationList: [{ Id: 'i', Status: 'Enabled', Tierings: [{ Days: 90, AccessTier: 'ARCHIVE_ACCESS' }] }],
    IsTruncated: false,
  },
  ListBucketInventoryConfigurationsCommand: {
    InventoryConfigurationList: [
      {
        Id: 'v',
        IsEnabled: true,
        IncludedObjectVersions: 'All',
        Schedule: { Frequency: 'Daily' },
        Destination: { S3BucketDestination: { Bucket: 'arn:aws:s3:::d', Format: 'CSV' } },
      },
    ],
    IsTruncated: false,
  },
  GetBucketAbacCommand: { AbacStatus: { Status: 'Enabled' } },
  GetBucketDefaultStorageClassCommand: { DefaultStorageClassConfiguration: { DefaultStorageClass: 'INTELLIGENT_TIERING' } },
  GetBucketMetadataConfigurationCommand: {
    GetBucketMetadataConfigurationResult: {
      MetadataConfigurationResult: {
        DestinationResult: { TableBucketType: 'aws', TableNamespace: 'ns' },
        JournalTableConfigurationResult: { TableStatus: 'ACTIVE', TableName: 'j', RecordExpiration: { Expiration: 'DISABLED' } },
      },
    },
  },
};

/** What a bucket holding none answers: S3's not-configured errors, else an empty response. */
const UNSET_ERRORS: Readonly<Record<string, string>> = {
  GetBucketOwnershipControlsCommand: 'OwnershipControlsNotFoundError',
  GetPublicAccessBlockCommand: 'NoSuchPublicAccessBlockConfiguration',
  GetBucketTaggingCommand: 'NoSuchTagSet',
  GetBucketLifecycleConfigurationCommand: 'NoSuchLifecycleConfiguration',
  GetBucketCorsCommand: 'NoSuchCORSConfiguration',
  GetBucketWebsiteCommand: 'NoSuchWebsiteConfiguration',
  GetBucketReplicationCommand: 'ReplicationConfigurationNotFoundError',
  GetObjectLockConfigurationCommand: 'ObjectLockConfigurationNotFoundError',
  GetBucketMetadataConfigurationCommand: 'MetadataConfigurationNotFound',
};
/** S3's default encryption once `DeleteBucketEncryption` landed. */
const UNSET: Readonly<Record<string, Bag>> = {
  GetBucketEncryptionCommand: {
    ServerSideEncryptionConfiguration: {
      Rules: [{ ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' }, BucketKeyEnabled: false }],
    },
  },
  GetBucketAbacCommand: { AbacStatus: { Status: 'Disabled' } },
};

function bucket(held: boolean): S3BucketProvider {
  const provider = new S3BucketProvider();
  const send = async (command: { constructor: { name: string } }): Promise<unknown> => {
    const name = command.constructor.name;
    if (name === 'HeadBucketCommand') return {};
    if (held) return structuredClone(HELD[name] ?? {});
    const error = UNSET_ERRORS[name];
    if (error !== undefined) throw notFound(error);
    return structuredClone(UNSET[name] ?? {});
  };
  provider.s3Client = { send, config: { region: async () => 'us-east-1' } } as unknown as S3BucketProvider['s3Client'];
  return provider;
}

/** Recorded properties that make the reader report its default-omitted keys. */
const RECORDED: Bag = { AbacStatus: 'Enabled', DefaultStorageClass: 'INTELLIGENT_TIERING' };

async function readBucket(held: boolean): Promise<Bag> {
  const read = await bucket(held).readCurrentState('b', 'B', S3, RECORDED);
  if (read === undefined || !('BucketName' in (read as Bag))) throw new Error('no read');
  return read as Bag;
}

describe('every S3 key the reader reports has a removal verdict (class check)', () => {
  it('the populated read reports a known population, each key classified', async () => {
    const held = await readBucket(true);
    const keys = Object.keys(held).sort();
    // Floor: the population never shrinks out from under the check.
    expect(keys.length).toBeGreaterThanOrEqual(21);
    for (const key of keys) expect(S3_REMOVAL_VERDICTS.has(key), key).toBe(true);
    expect([...S3_REMOVAL_VERDICTS.keys()].sort()).toEqual(keys);
  });

  it('a removal settles on the reader\'s unset answer and not on a held one', async () => {
    const provider = new S3BucketProvider();
    const held = await readBucket(true);
    const unset = await readBucket(false);
    let judged = 0;
    for (const [key, verdict] of S3_REMOVAL_VERDICTS) {
      if (verdict === 'sends-nothing') {
        expect(provider.unsettledValueSettled(S3, key, {}, held[key]), key).toBeUndefined();
        continue;
      }
      judged++;
      if (Object.hasOwn(unset, key)) {
        expect(provider.unsettledValueSettled(S3, key, {}, unset[key]), `${key} unset`).toBe(true);
      }
      expect(provider.unsettledValueSettled(S3, key, {}, held[key]), `${key} held`).toBe(false);
    }
    expect(judged).toBeGreaterThanOrEqual(15);
  });
});

// ------------------------------------------------- class check over the writer

/** The S3 calls that change each property; a removal that sends one is not `sends-nothing`. */
const WRITES: Readonly<Record<string, string>> = {
  PutBucketVersioningCommand: 'VersioningConfiguration',
  DeleteBucketEncryptionCommand: 'BucketEncryption',
  DeleteBucketOwnershipControlsCommand: 'OwnershipControls',
  DeletePublicAccessBlockCommand: 'PublicAccessBlockConfiguration',
  PutPublicAccessBlockCommand: 'PublicAccessBlockConfiguration',
  DeleteBucketTaggingCommand: 'Tags',
  PutBucketTaggingCommand: 'Tags',
  DeleteBucketLifecycleCommand: 'LifecycleConfiguration',
  DeleteBucketCorsCommand: 'CorsConfiguration',
  DeleteBucketWebsiteCommand: 'WebsiteConfiguration',
  PutBucketLoggingCommand: 'LoggingConfiguration',
  PutBucketNotificationConfigurationCommand: 'NotificationConfiguration',
  DeleteBucketReplicationCommand: 'ReplicationConfiguration',
  PutObjectLockConfigurationCommand: 'ObjectLockConfiguration',
  PutBucketAccelerateConfigurationCommand: 'AccelerateConfiguration',
  DeleteBucketMetricsConfigurationCommand: 'MetricsConfigurations',
  DeleteBucketAnalyticsConfigurationCommand: 'AnalyticsConfigurations',
  DeleteBucketIntelligentTieringConfigurationCommand: 'IntelligentTieringConfigurations',
  DeleteBucketInventoryConfigurationCommand: 'InventoryConfigurations',
  PutBucketAbacCommand: 'AbacStatus',
  PutBucketDefaultStorageClassCommand: 'DefaultStorageClass',
  DeleteBucketMetadataConfigurationCommand: 'MetadataConfiguration',
  DeleteBucketMetadataTableConfigurationCommand: 'MetadataConfiguration',
};

describe('a removal the writer sends is judged; one it does not send is not (class check)', () => {
  it('drives the real update from the populated read to a template declaring nothing', async () => {
    const previous = await readBucket(true);
    const sent = new Set<string>();
    const provider = bucket(true);
    const read = provider.s3Client.send.bind(provider.s3Client);
    provider.s3Client = {
      ...provider.s3Client,
      send: async (command: { constructor: { name: string } }) => {
        const key = WRITES[command.constructor.name];
        if (key !== undefined) sent.add(key);
        return /^(Put|Delete)/.test(command.constructor.name) ? {} : read(command as never);
      },
    } as unknown as S3BucketProvider['s3Client'];
    await provider.update('B', 'b', S3, { BucketName: 'b' }, previous).catch(() => undefined);
    // Floor: the writer sent removals for most of the population.
    expect(sent.size).toBeGreaterThanOrEqual(12);
    for (const [key, verdict] of S3_REMOVAL_VERDICTS) {
      if (key === 'Tags' || key === 'BucketName') continue; // the tag comparison / a replacement
      if (verdict === 'sends-nothing') expect(sent.has(key), `${key} is sent`).toBe(false);
      else if (key !== 'VersioningConfiguration' && key !== 'ObjectLockConfiguration') {
        // Versioning is never suspended and the lock rule never cleared on a
        // bucket the read shows locked (the populated read is).
        expect(sent.has(key), `${key} is not sent`).toBe(true);
      }
    }
  });
});

/**
 * The property twin of `SettledShown` (specs/tla/late-apply/CdkdLateApply.tla,
 * SR.cfg): over every S3 property whose removal the writer sends, with the
 * read right after the update still showing the old value or already showing
 * the removal, the proof leaves the name settled only when the read shows
 * what the removal leaves.
 */
describe('generated: a removed unsettled S3 property is settled only when the read shows the removal', () => {
  it('holds over every judged property and both read outcomes', async () => {
    const provider = new S3BucketProvider();
    const held = await readBucket(true);
    const unset = await readBucket(false);
    let cases = 0;
    for (const [name, verdict] of S3_REMOVAL_VERDICTS) {
      if (verdict === 'sends-nothing') continue;
      for (const lagging of [true, false]) {
        const read = lagging ? held : unset;
        if (!Object.hasOwn(read, name)) continue;
        cases++;
        const kept = await proof(provider, {}, { [name]: read[name] }, [name]);
        // Settled (not kept) => the read shows what the removal leaves.
        expect(kept, `${name} lagging=${lagging}`).toEqual(lagging ? [name] : []);
      }
    }
    expect(cases).toBeGreaterThanOrEqual(30);
  });
});
