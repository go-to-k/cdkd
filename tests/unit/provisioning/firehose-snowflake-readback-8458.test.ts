import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

// go-to-k/cdkd#8458: the SDK read maps a Snowflake destination, never its
// credentials. The description below is the one AWS returned (us-east-1,
// 2026-12-17) for a throwaway stream created with a placeholder Snowflake
// account and a PrivateKey: no credential member, AWS's buffering / retry
// defaults, and the S3 backup as `S3DestinationDescription`.

const mockSend = vi.fn();

vi.mock('@aws-sdk/client-firehose', async () => {
  const actual = await vi.importActual<typeof import('@aws-sdk/client-firehose')>(
    '@aws-sdk/client-firehose'
  );
  return {
    ...actual,
    FirehoseClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
  };
  return {
    getLogger: () => ({ child: () => childLogger, debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  };
});

import { UpdateDestinationCommand } from '@aws-sdk/client-firehose';
import { FirehoseProvider } from '../../../src/provisioning/providers/firehose-provider.js';
import {
  SNOWFLAKE_CREDENTIAL_MEMBERS,
  mapSnowflakeDescriptionToCfn,
  withoutSnowflakeCredentials,
} from '../../../src/provisioning/providers/firehose/snowflake.js';
import { CLOSED_OBJECT_MEMBERS } from '../../../src/provisioning/closed-object-members.generated.js';

const TYPE = 'AWS::KinesisFirehose::DeliveryStream';
const ROLE = 'arn:aws:iam::000000000000:role/firehose';
const BUCKET = 'arn:aws:s3:::backup';

/** The measured `SnowflakeDestinationDescription`. */
const MEASURED_SNOWFLAKE_DESCRIPTION = {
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
};

const MAPPED = {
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
  BufferingHints: { SizeInMBs: 128, IntervalInSeconds: 0 },
  S3Configuration: {
    BucketARN: BUCKET,
    RoleARN: ROLE,
    CompressionFormat: 'UNCOMPRESSED',
    BufferingHints: { SizeInMBs: 5, IntervalInSeconds: 300 },
    EncryptionConfiguration: { NoEncryptionConfig: 'NoEncryption' },
    CloudWatchLoggingOptions: { Enabled: false },
  },
};

function describeWith(destination: Record<string, unknown>) {
  return {
    DeliveryStreamDescription: {
      DeliveryStreamName: 's',
      DeliveryStreamType: 'DirectPut',
      DeliveryStreamStatus: 'ACTIVE',
      VersionId: '1',
      DeliveryStreamEncryptionConfiguration: { Status: 'DISABLED' },
      Destinations: [{ DestinationId: 'destinationId-000000000001', ...destination }],
    },
  };
}

function answer(destination: Record<string, unknown>) {
  mockSend.mockImplementation(async (cmd: { constructor: { name: string } }) => {
    switch (cmd.constructor.name) {
      case 'DescribeDeliveryStreamCommand':
        return describeWith(destination);
      case 'ListTagsForDeliveryStreamCommand':
        return { Tags: [] };
      default:
        return {};
    }
  });
}

const schemaMembers = (): string[] =>
  (JSON.parse(CLOSED_OBJECT_MEMBERS.get(TYPE)!) as Record<string, string[]>)[
    'SnowflakeDestinationConfiguration'
  ]!;

describe('Firehose Snowflake read (go-to-k/cdkd#8458)', () => {
  let provider: FirehoseProvider;
  beforeEach(() => {
    vi.clearAllMocks();
    provider = new FirehoseProvider();
  });

  it('maps the measured description to the CloudFormation block', async () => {
    answer({ SnowflakeDestinationDescription: MEASURED_SNOWFLAKE_DESCRIPTION });
    const read = (await provider.readCurrentState('s', 'R', TYPE)) as Record<string, unknown>;
    expect(read['SnowflakeDestinationConfiguration']).toEqual(MAPPED);
  });

  it('never carries a credential, even one a description returned, nor an unknown member', async () => {
    answer({
      SnowflakeDestinationDescription: {
        ...MEASURED_SNOWFLAKE_DESCRIPTION,
        PrivateKey: 'key-8458',
        KeyPassphrase: 'pass-8458',
        SomeFutureMember: 'x',
      },
    });
    const read = await provider.readCurrentState('s', 'R', TYPE);
    expect(JSON.stringify(read)).not.toMatch(/key-8458|pass-8458|SomeFutureMember/);
  });

  it('reads every schema member but the credentials, under its CloudFormation name', () => {
    const everything = Object.fromEntries(
      Object.keys(MEASURED_SNOWFLAKE_DESCRIPTION).map((k) => [k, (MEASURED_SNOWFLAKE_DESCRIPTION as Record<string, unknown>)[k]])
    );
    // Every description member the SDK model lists, each set.
    const full = {
      ...everything,
      MetaDataColumnName: 'meta',
      ContentColumnName: 'content',
      SnowflakeVpcConfiguration: { PrivateLinkVpceId: 'vpce-1' },
      ProcessingConfiguration: { Enabled: false },
      SecretsManagerConfiguration: { Enabled: true, SecretARN: 'arn:aws:secretsmanager:us-east-1:000000000000:secret:s' },
    };
    const mapped = Object.keys(mapSnowflakeDescriptionToCfn(full)).sort();
    const expected = schemaMembers()
      .filter((m) => !SNOWFLAKE_CREDENTIAL_MEMBERS.includes(m))
      .sort();
    expect(mapped).toEqual(expected);
  });

  it('reports each declared destination key whenever that destination is set (#8234)', async () => {
    const keys = provider
      .getDriftReadbackKeys(TYPE)
      .filter((key) => key.endsWith('DestinationConfiguration'));
    expect(keys).toContain('SnowflakeDestinationConfiguration');
    for (const key of keys) {
      const description = key.replace(/Configuration$/, 'Description');
      answer({ [description]: { RoleARN: ROLE } });
      const read = (await provider.readCurrentState('s', 'R', TYPE)) as Record<string, unknown>;
      expect(Object.keys(read).filter((k) => k.endsWith('DestinationConfiguration')), key).toEqual([key]);
    }
  });

  it('leaves the credentials out of both drift comparison sides', () => {
    const bag = { SnowflakeDestinationConfiguration: { Table: 'T', PrivateKey: 'k', KeyPassphrase: 'p' } };
    expect(provider.canonicalizeDriftProperties(TYPE, bag)).toEqual({
      SnowflakeDestinationConfiguration: { Table: 'T' },
    });
    const none = { SnowflakeDestinationConfiguration: { Table: 'T' } };
    expect(withoutSnowflakeCredentials(none)).toBe(none);
  });
});

describe('Firehose Snowflake update (go-to-k/cdkd#8458)', () => {
  let provider: FirehoseProvider;
  beforeEach(() => {
    vi.clearAllMocks();
    provider = new FirehoseProvider();
    answer({ SnowflakeDestinationDescription: MEASURED_SNOWFLAKE_DESCRIPTION });
  });

  const sentUpdates = () =>
    mockSend.mock.calls
      .map(([cmd]) => cmd)
      .filter((cmd) => cmd instanceof UpdateDestinationCommand)
      .map((cmd) => (cmd as UpdateDestinationCommand).input.SnowflakeDestinationUpdate);

  const desired = { ...MAPPED, Table: 'T2', PrivateKey: 'key-8458', KeyPassphrase: 'pass-8458' };

  it('a revert never sends a credential, even one its desired bag holds', async () => {
    await provider.update('R', 's', TYPE, { SnowflakeDestinationConfiguration: desired }, {
      SnowflakeDestinationConfiguration: MAPPED,
    }, { desiredFromAwsReadback: true });
    const [update] = sentUpdates();
    expect(update?.Table).toBe('T2');
    expect(JSON.stringify(sentUpdates())).not.toMatch(/key-8458|pass-8458|PrivateKey|KeyPassphrase/);
  });

  it('a revert whose only difference is a credential sends nothing', async () => {
    await provider.update('R', 's', TYPE, {
      SnowflakeDestinationConfiguration: { ...MAPPED, PrivateKey: 'key-8458' },
    }, { SnowflakeDestinationConfiguration: MAPPED }, { desiredFromAwsReadback: true });
    expect(sentUpdates()).toEqual([]);
  });

  it('a template update still sends what the template declares', async () => {
    await provider.update('R', 's', TYPE, { SnowflakeDestinationConfiguration: desired }, {
      SnowflakeDestinationConfiguration: MAPPED,
    });
    expect(sentUpdates()[0]?.PrivateKey).toBe('key-8458');
  });
});
