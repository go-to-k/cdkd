import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  PutBucketIntelligentTieringConfigurationCommand,
  PutBucketInventoryConfigurationCommand,
  PutBucketLifecycleConfigurationCommand,
  PutBucketReplicationCommand,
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

const RESOURCE_TYPE = 'AWS::S3::Bucket';
const BUCKET = 'per-item-string-bucket';

let provider: S3BucketProvider;

/**
 * `{}` from GetBucketLocation means the us-east-1 bucket already exists (adopt warning), so answer
 * NoSuchBucket.
 */
function primeSendForNewBucket(): void {
  mockSend.mockImplementation((cmd: unknown) => {
    if ((cmd as { constructor: { name: string } }).constructor.name === 'GetBucketLocationCommand') {
      return Promise.reject(
        new NoSuchBucket({
          message: 'The specified bucket does not exist',
          $metadata: { httpStatusCode: 404 },
        })
      );
    }
    return Promise.resolve({});
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  childLogger.child.mockReturnValue(childLogger);
  provider = new S3BucketProvider();
  primeSendForNewBucket();
});

function sentCommands<T>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  commandType: new (...args: any[]) => T
): T[] {
  return mockSend.mock.calls.map((c) => c[0]).filter((c) => c instanceof commandType) as T[];
}

const malformedValues: Array<[string, unknown]> = [
  ['an array (an unresolved intrinsic collapsed to a list)', ['Enabled']],
  ['an unresolved intrinsic left as an object', { 'Fn::If': ['C', 'Enabled', 'Disabled'] }],
  ['a number', 1],
  ['a whitespace-only string', '   '],
  ['an explicit null', null],
];

const validInventoryFields = {
  Destination: { BucketArn: 'arn:aws:s3:::inv-dest', Format: 'CSV' },
  ScheduleFrequency: 'Daily',
};
const validReplicationFields = {
  Destination: { Bucket: 'arn:aws:s3:::repl-dest' },
};

interface Site {
  readonly name: string;
  readonly path: string;
  readonly skipClause: string;
  readonly unit: 'whole-put' | 'per-id';
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly command: new (...args: any[]) => { input: Record<string, any> };
  readonly one: (value: unknown) => Record<string, unknown>;
  readonly badThenGood: (value: unknown) => Record<string, unknown>;
  readonly goodThenBad: (value: unknown) => Record<string, unknown>;
  readonly validNonDefault: Record<string, unknown>;
  readonly absent: Record<string, unknown>;
  readonly absentDefault: string;
  readonly nonObjectItem: Record<string, unknown>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly readValue: (input: Record<string, any>) => unknown;
}

const lifecycleProps = (rules: Array<Record<string, unknown>>) => ({
  BucketName: BUCKET,
  LifecycleConfiguration: { Rules: rules },
});
const itProps = (configs: Array<Record<string, unknown>>) => ({
  BucketName: BUCKET,
  IntelligentTieringConfigurations: configs,
});
const inventoryProps = (configs: Array<Record<string, unknown>>) => ({
  BucketName: BUCKET,
  InventoryConfigurations: configs,
});
const replicationProps = (rules: Array<Record<string, unknown>>) => ({
  BucketName: BUCKET,
  ReplicationConfiguration: { Role: 'arn:aws:iam::123456789012:role/repl', Rules: rules },
});

const TIERINGS = [{ AccessTier: 'ARCHIVE_ACCESS', Days: 90 }];

const SITES: Site[] = [
  {
    name: 'lifecycle',
    path: 'AWS::S3::Bucket LifecycleConfiguration.Rules[].Status',
    skipClause: 'Leaving the whole lifecycle configuration unapplied here',
    unit: 'whole-put',
    command: PutBucketLifecycleConfigurationCommand,
    one: (v) => lifecycleProps([{ Id: 'bad', Status: v, ExpirationInDays: 30 }]),
    badThenGood: (v) =>
      lifecycleProps([
        { Id: 'bad', Status: v, ExpirationInDays: 30, Filter: { Prefix: 'b/' } },
        { Id: 'good', Status: 'Enabled', ExpirationInDays: 10, Filter: { Prefix: 'a/' } },
      ]),
    goodThenBad: (v) =>
      lifecycleProps([
        { Id: 'good', Status: 'Enabled', ExpirationInDays: 10, Filter: { Prefix: 'a/' } },
        { Id: 'bad', Status: v, ExpirationInDays: 30, Filter: { Prefix: 'b/' } },
      ]),
    validNonDefault: lifecycleProps([{ Id: 'probe', Status: 'Disabled', ExpirationInDays: 30 }]),
    absent: lifecycleProps([{ Id: 'probe', ExpirationInDays: 30 }]),
    absentDefault: 'Enabled',
    nonObjectItem: lifecycleProps(['not-a-rule' as never]),
    readValue: (input) => (input['LifecycleConfiguration']?.Rules ?? [])[0]?.Status,
  },
  {
    name: 'replication',
    path: 'AWS::S3::Bucket ReplicationConfiguration.Rules[].Status',
    skipClause: 'Leaving the whole replication configuration unapplied here',
    unit: 'whole-put',
    command: PutBucketReplicationCommand,
    one: (v) => replicationProps([{ Id: 'bad', Status: v, ...validReplicationFields }]),
    badThenGood: (v) =>
      replicationProps([
        { Id: 'bad', Status: v, ...validReplicationFields },
        { Id: 'good', Status: 'Enabled', ...validReplicationFields },
      ]),
    goodThenBad: (v) =>
      replicationProps([
        { Id: 'good', Status: 'Enabled', ...validReplicationFields },
        { Id: 'bad', Status: v, ...validReplicationFields },
      ]),
    validNonDefault: replicationProps([
      { Id: 'probe', Status: 'Disabled', ...validReplicationFields },
    ]),
    absent: replicationProps([{ Id: 'probe', ...validReplicationFields }]),
    absentDefault: 'Enabled',
    nonObjectItem: replicationProps(['not-a-rule' as never]),
    readValue: (input) => (input['ReplicationConfiguration']?.Rules ?? [])[0]?.Status,
  },
  {
    name: 'intelligent tiering',
    path: 'AWS::S3::Bucket IntelligentTieringConfigurations[].Status',
    skipClause: 'Skipping this intelligent tiering configuration',
    unit: 'per-id',
    command: PutBucketIntelligentTieringConfigurationCommand,
    one: (v) => itProps([{ Id: 'bad', Status: v, Tierings: TIERINGS }]),
    badThenGood: (v) =>
      itProps([
        { Id: 'bad', Status: v, Tierings: TIERINGS },
        { Id: 'good', Status: 'Enabled', Tierings: TIERINGS },
      ]),
    goodThenBad: (v) =>
      itProps([
        { Id: 'good', Status: 'Enabled', Tierings: TIERINGS },
        { Id: 'bad', Status: v, Tierings: TIERINGS },
      ]),
    validNonDefault: itProps([{ Id: 'probe', Status: 'Disabled', Tierings: TIERINGS }]),
    absent: itProps([{ Id: 'probe', Tierings: TIERINGS }]),
    absentDefault: 'Enabled',
    nonObjectItem: itProps(['not-a-config' as never]),
    readValue: (input) => input['IntelligentTieringConfiguration']?.Status,
  },
  {
    name: 'inventory',
    path: 'AWS::S3::Bucket InventoryConfigurations[].IncludedObjectVersions',
    skipClause: 'Skipping this inventory configuration',
    unit: 'per-id',
    command: PutBucketInventoryConfigurationCommand,
    one: (v) => inventoryProps([{ Id: 'bad', IncludedObjectVersions: v, ...validInventoryFields }]),
    badThenGood: (v) =>
      inventoryProps([
        { Id: 'bad', IncludedObjectVersions: v, ...validInventoryFields },
        { Id: 'good', IncludedObjectVersions: 'Current', ...validInventoryFields },
      ]),
    goodThenBad: (v) =>
      inventoryProps([
        { Id: 'good', IncludedObjectVersions: 'Current', ...validInventoryFields },
        { Id: 'bad', IncludedObjectVersions: v, ...validInventoryFields },
      ]),
    validNonDefault: inventoryProps([
      { Id: 'probe', IncludedObjectVersions: 'Current', ...validInventoryFields },
    ]),
    absent: inventoryProps([{ Id: 'probe', ...validInventoryFields }]),
    absentDefault: 'All',
    nonObjectItem: inventoryProps(['not-a-config' as never]),
    readValue: (input) => input['InventoryConfiguration']?.IncludedObjectVersions,
  },
];

const REFUSAL = (site: Site) => `${site.path} must be a non-empty string`;

describe('create path: the refusal still stands (regression fence, NOT the new behavior)', () => {
  for (const site of SITES) {
    for (const [label, value] of malformedValues) {
      it(`${site.name}: refuses a value that is ${label}, and sends NO Put`, async () => {
        await expect(provider.create('B', RESOURCE_TYPE, site.one(value))).rejects.toThrow(
          REFUSAL(site)
        );
        expect(sentCommands(site.command)).toHaveLength(0);
      });
    }
  }
});

describe('replay path (create with replayingState): warn and SKIP, never default', () => {
  for (const site of SITES) {
    for (const [label, value] of malformedValues) {
      it(`${site.name}: warns and sends NO Put for a value that is ${label}`, async () => {
        await provider.create('B', RESOURCE_TYPE, site.one(value), { replayingState: true });
        expect(childLogger.warn).toHaveBeenCalledWith(expect.stringContaining(REFUSAL(site)));
        expect(sentCommands(site.command)).toHaveLength(0);
      });
    }

    it(`${site.name}: the warning names THIS applier's skip, not a sibling's`, async () => {
      await provider.create('B', RESOURCE_TYPE, site.one(1), { replayingState: true });
      const message = childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n');
      expect(message).toContain(site.skipClause);
      expect(message).not.toContain('using the default');
    });
  }
});

describe('the SKIP UNIT matches the API, which is the per-site decision', () => {
  for (const site of SITES) {
    if (site.unit === 'whole-put') {
      it(`${site.name}: a malformed FIRST rule leaves the whole configuration alone`, async () => {
        await provider.create('B', RESOURCE_TYPE, site.badThenGood(1), { replayingState: true });
        expect(sentCommands(site.command)).toHaveLength(0);
      });

      it(`${site.name}: a malformed LAST rule leaves the whole configuration alone`, async () => {
        await provider.create('B', RESOURCE_TYPE, site.goodThenBad(1), { replayingState: true });
        expect(sentCommands(site.command)).toHaveLength(0);
      });
    } else {
      // Malformed item first: with the good one first, an early `return` would pass too.
      it(`${site.name}: a malformed FIRST item still applies the valid sibling`, async () => {
        await provider.create('B', RESOURCE_TYPE, site.badThenGood(1), { replayingState: true });
        const sent = sentCommands(site.command);
        expect(sent).toHaveLength(1);
        expect(sent[0]!.input['Id']).toBe('good');
      });

      it(`${site.name}: a malformed LAST item still applies the valid sibling`, async () => {
        await provider.create('B', RESOURCE_TYPE, site.goodThenBad(1), { replayingState: true });
        const sent = sentCommands(site.command);
        expect(sent).toHaveLength(1);
        expect(sent[0]!.input['Id']).toBe('good');
      });
    }
  }
});

describe('update path: the wiring nothing else covers', () => {
  for (const site of SITES) {
    for (const [label, value] of malformedValues) {
      it(`${site.name}: warns and skips for a value that is ${label}`, async () => {
        await provider.update(
          'B',
          BUCKET,
          RESOURCE_TYPE,
          site.one(value),
          { BucketName: BUCKET },
          { replayingState: true }
        );
        expect(childLogger.warn).toHaveBeenCalledWith(expect.stringContaining(REFUSAL(site)));
        expect(sentCommands(site.command)).toHaveLength(0);
      });
    }
  }
});

describe('no false refusal: valid and ABSENT values keep working', () => {
  for (const site of SITES) {
    it(`${site.name}: a well-formed NON-default value is applied verbatim on a replay`, async () => {
      await provider.create('B', RESOURCE_TYPE, site.validNonDefault, { replayingState: true });
      const sent = sentCommands(site.command);
      expect(sent).toHaveLength(1);
      expect(site.readValue(sent[0]!.input)).toBe(
        site.name === 'inventory' ? 'Current' : 'Disabled'
      );
      expect(childLogger.warn).not.toHaveBeenCalled();
    });
  }

  for (const site of SITES) {
    it(`${site.name}: an ABSENT value still takes the READ's default, with no warning`, async () => {
      await provider.create('B', RESOURCE_TYPE, site.absent);
      const sent = sentCommands(site.command);
      expect(sent).toHaveLength(1);
      expect(site.readValue(sent[0]!.input)).toBe(site.absentDefault);
      expect(childLogger.warn).not.toHaveBeenCalled();
    });
  }
});

describe('the CONTAINER half of the probe is reachable from the provider too', () => {
  for (const site of SITES) {
    it(`${site.name}: a non-object item is refused on create and skipped on a replay`, async () => {
      await expect(provider.create('B', RESOURCE_TYPE, site.nonObjectItem)).rejects.toThrow(
        /must be an object/
      );
      expect(sentCommands(site.command)).toHaveLength(0);

      vi.clearAllMocks();
      childLogger.child.mockReturnValue(childLogger);
      primeSendForNewBucket();

      await provider.create('B', RESOURCE_TYPE, site.nonObjectItem, { replayingState: true });
      expect(childLogger.warn).toHaveBeenCalledWith(expect.stringContaining('must be an object'));
      expect(childLogger.warn).toHaveBeenCalledWith(expect.stringContaining(site.skipClause));
      expect(sentCommands(site.command)).toHaveLength(0);
    });
  }
});
