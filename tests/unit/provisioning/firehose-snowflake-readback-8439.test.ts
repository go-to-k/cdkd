import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

// go-to-k/cdkd#8439: `DescribeDeliveryStream`'s `SnowflakeDestinationDescription`
// is mapped to CloudFormation's `SnowflakeDestinationConfiguration`, member by
// member; the key material it never carries stays drift-unknown.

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

import { FirehoseProvider } from '../../../src/provisioning/providers/firehose-provider.js';

const ROLE = 'arn:aws:iam::000000000000:role/firehose';
const BUCKET = 'arn:aws:s3:::backup';
const S3 = {
  RoleARN: ROLE,
  BucketARN: BUCKET,
  Prefix: 'p/',
  BufferingHints: { SizeInMBs: 5, IntervalInSeconds: 300 },
  CompressionFormat: 'UNCOMPRESSED',
  EncryptionConfiguration: { NoEncryptionConfig: 'NoEncryption' },
  CloudWatchLoggingOptions: { Enabled: false },
};

function describeWith(snowflake: Record<string, unknown>) {
  mockSend.mockImplementation((cmd: { constructor: { name: string } }) =>
    Promise.resolve(
      cmd.constructor.name === 'DescribeDeliveryStreamCommand'
        ? {
            DeliveryStreamDescription: {
              DeliveryStreamName: 's',
              DeliveryStreamType: 'DirectPut',
              Destinations: [{ DestinationId: 'd-1', SnowflakeDestinationDescription: snowflake }],
            },
          }
        : { Tags: [] }
    )
  );
}

describe('Firehose Snowflake destination read (go-to-k/cdkd#8439)', () => {
  beforeEach(() => {
    mockSend.mockReset();
  });

  it('maps the description to the CloudFormation shape, S3 under S3Configuration', async () => {
    describeWith({
      AccountUrl: 'https://acct.snowflakecomputing.com',
      User: 'loader',
      Database: 'DB',
      Schema: 'PUBLIC',
      Table: 'EVENTS',
      SnowflakeRoleConfiguration: { Enabled: true, SnowflakeRole: 'LOADER' },
      DataLoadingOption: 'JSON_MAPPING',
      SnowflakeVpcConfiguration: { PrivateLinkVpceId: 'com.amazonaws.vpce.us-east-1.vpce-svc-1' },
      RoleARN: ROLE,
      RetryOptions: { DurationInSeconds: 60 },
      S3BackupMode: 'FailedDataOnly',
      BufferingHints: { SizeInMBs: 1, IntervalInSeconds: 0 },
      CloudWatchLoggingOptions: { Enabled: false },
      S3DestinationDescription: S3,
    });
    const read = (await new FirehoseProvider().readCurrentState('s', 'S', 'AWS::KinesisFirehose::DeliveryStream')) as Record<
      string,
      unknown
    >;
    expect(read['SnowflakeDestinationConfiguration']).toEqual({
      AccountUrl: 'https://acct.snowflakecomputing.com',
      User: 'loader',
      Database: 'DB',
      Schema: 'PUBLIC',
      Table: 'EVENTS',
      SnowflakeRoleConfiguration: { Enabled: true, SnowflakeRole: 'LOADER' },
      DataLoadingOption: 'JSON_MAPPING',
      SnowflakeVpcConfiguration: { PrivateLinkVpceId: 'com.amazonaws.vpce.us-east-1.vpce-svc-1' },
      RoleARN: ROLE,
      RetryOptions: { DurationInSeconds: 60 },
      S3BackupMode: 'FailedDataOnly',
      BufferingHints: { SizeInMBs: 1, IntervalInSeconds: 0 },
      CloudWatchLoggingOptions: { Enabled: false },
      S3Configuration: S3,
    });
  });

  it('carries no member outside the CloudFormation input, a key-shaped one included', async () => {
    describeWith({
      AccountUrl: 'https://acct.snowflakecomputing.com',
      Database: 'DB',
      Schema: 'PUBLIC',
      Table: 'EVENTS',
      RoleARN: ROLE,
      PrivateKey: 'never-returned-but-not-carried',
      FutureMember: 'x',
      S3DestinationDescription: S3,
    });
    const read = (await new FirehoseProvider().readCurrentState('s', 'S', 'AWS::KinesisFirehose::DeliveryStream')) as Record<
      string,
      unknown
    >;
    const block = read['SnowflakeDestinationConfiguration'] as Record<string, unknown>;
    expect(Object.keys(block).sort()).toEqual(['AccountUrl', 'Database', 'RoleARN', 'S3Configuration', 'Schema', 'Table']);
    expect(JSON.stringify(read)).not.toContain('never-returned');
  });

  it('reports the block whenever set (drift readback key)', () => {
    expect(new FirehoseProvider().getDriftReadbackKeys('AWS::KinesisFirehose::DeliveryStream')).toContain(
      'SnowflakeDestinationConfiguration'
    );
  });

  it('declares the key material drift-unknown', () => {
    expect(new FirehoseProvider().getDriftUnknownPaths()).toEqual(
      expect.arrayContaining([
        'SnowflakeDestinationConfiguration.PrivateKey',
        'SnowflakeDestinationConfiguration.KeyPassphrase',
      ])
    );
  });
});
