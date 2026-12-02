import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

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

const warn = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn,
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
  };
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

import { DescribeDeliveryStreamCommand, UpdateDestinationCommand } from '@aws-sdk/client-firehose';
import { FirehoseProvider } from '../../../src/provisioning/providers/firehose-provider.js';
import { ResourceUpdateNotSupportedError } from '../../../src/utils/error-handler.js';

/**
 * go-to-k/cdkd#7538: CloudFormation updates a delivery stream in place when
 * the template switches `ExtendedS3DestinationConfiguration` ↔
 * `S3DestinationConfiguration` (real CloudFormation A/B: UPDATE_COMPLETE,
 * same stream). Firehose holds both as one S3 destination, and
 * `UpdateDestination` accepts the new shape's update on either stream
 * (measured us-east-1). A switch to or from HttpEndpoint CloudFormation
 * refuses, and the other switches are unmeasured: both stay refused.
 */
const TYPE = 'AWS::KinesisFirehose::DeliveryStream';
const STREAM = 'my-stream';
const BUCKET = 'arn:aws:s3:::dest-bucket';
const ROLE = 'arn:aws:iam::111122223333:role/firehose';

const updates = (): Record<string, unknown>[] =>
  mockSend.mock.calls
    .filter((c) => c[0] instanceof UpdateDestinationCommand)
    .map((c) => (c[0] as { input: Record<string, unknown> }).input);

describe('Firehose S3 ↔ ExtendedS3 destination switch (go-to-k/cdkd#7538)', () => {
  let provider: FirehoseProvider;

  beforeEach(() => {
    mockSend.mockReset();
    warn.mockReset();
    mockSend.mockImplementation((command: unknown) => {
      if (command instanceof DescribeDeliveryStreamCommand) {
        return Promise.resolve({
          DeliveryStreamDescription: {
            DeliveryStreamARN: `arn:aws:firehose:us-east-1:111122223333:deliverystream/${STREAM}`,
            VersionId: '3',
            Destinations: [{ DestinationId: 'destinationId-000000000001' }],
          },
        });
      }
      return Promise.resolve({});
    });
    provider = new FirehoseProvider();
  });

  it('ExtendedS3 → S3 updates in place with an S3DestinationUpdate', async () => {
    const result = await provider.update(
      'F',
      STREAM,
      TYPE,
      { S3DestinationConfiguration: { BucketARN: BUCKET, RoleARN: ROLE, Prefix: 'sw/' } },
      { ExtendedS3DestinationConfiguration: { BucketARN: BUCKET, RoleARN: ROLE } }
    );
    expect(result.wasReplaced).toBe(false);
    expect(updates()).toEqual([
      {
        DeliveryStreamName: STREAM,
        CurrentDeliveryStreamVersionId: '3',
        DestinationId: 'destinationId-000000000001',
        S3DestinationUpdate: { BucketARN: BUCKET, RoleARN: ROLE, Prefix: 'sw/' },
      },
    ]);
  });

  it('S3 → ExtendedS3 updates in place with an ExtendedS3DestinationUpdate', async () => {
    const result = await provider.update(
      'F',
      STREAM,
      TYPE,
      {
        ExtendedS3DestinationConfiguration: {
          BucketARN: BUCKET,
          RoleARN: ROLE,
          CompressionFormat: 'GZIP',
        },
      },
      { S3DestinationConfiguration: { BucketARN: BUCKET, RoleARN: ROLE } }
    );
    expect(result.wasReplaced).toBe(false);
    const sent = updates();
    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toHaveProperty('S3DestinationUpdate');
    expect(sent[0]!['ExtendedS3DestinationUpdate']).toMatchObject({
      BucketARN: BUCKET,
      RoleARN: ROLE,
      CompressionFormat: 'GZIP',
    });
  });

  it('ExtendedS3 → S3 warns naming each extended-only member left in effect', async () => {
    await provider.update(
      'F',
      STREAM,
      TYPE,
      { S3DestinationConfiguration: { BucketARN: BUCKET, RoleARN: ROLE } },
      {
        ExtendedS3DestinationConfiguration: {
          BucketARN: BUCKET,
          RoleARN: ROLE,
          ProcessingConfiguration: { Enabled: true },
          DataFormatConversionConfiguration: { Enabled: false },
          S3BackupMode: 'Disabled',
        },
      }
    );
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain('ProcessingConfiguration, S3BackupMode');
  });

  it('a switch carrying only legacy-shape members warns nothing', async () => {
    await provider.update(
      'F',
      STREAM,
      TYPE,
      { S3DestinationConfiguration: { BucketARN: BUCKET, RoleARN: ROLE, Prefix: 'p/' } },
      { ExtendedS3DestinationConfiguration: { BucketARN: BUCKET, RoleARN: ROLE, Prefix: 'q/' } }
    );
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ['ExtendedS3 → S3', 'ExtendedS3DestinationConfiguration', 'S3DestinationConfiguration'],
    ['S3 → ExtendedS3', 'S3DestinationConfiguration', 'ExtendedS3DestinationConfiguration'],
  ])('%s with the same block sends no UpdateDestination, as CloudFormation', async (_l, from, to) => {
    await provider.update(
      'F',
      STREAM,
      TYPE,
      { [to]: { BucketARN: BUCKET, RoleARN: ROLE } },
      { [from]: { BucketARN: BUCKET, RoleARN: ROLE } }
    );
    expect(updates()).toEqual([]);
  });

  it.each([
    ['ExtendedS3 → HttpEndpoint', 'ExtendedS3DestinationConfiguration', 'HttpEndpointDestinationConfiguration'],
    ['HttpEndpoint → ExtendedS3', 'HttpEndpointDestinationConfiguration', 'ExtendedS3DestinationConfiguration'],
    ['S3 → HttpEndpoint', 'S3DestinationConfiguration', 'HttpEndpointDestinationConfiguration'],
    ['ExtendedS3 → Redshift (unmeasured)', 'ExtendedS3DestinationConfiguration', 'RedshiftDestinationConfiguration'],
    ['S3 → Splunk (unmeasured)', 'S3DestinationConfiguration', 'SplunkDestinationConfiguration'],
  ])('%s stays refused before any call', async (_l, from, to) => {
    await expect(
      provider.update('F', STREAM, TYPE, { [to]: { RoleARN: ROLE } }, { [from]: { RoleARN: ROLE } })
    ).rejects.toBeInstanceOf(ResourceUpdateNotSupportedError);
    expect(mockSend).not.toHaveBeenCalled();
  });
});
