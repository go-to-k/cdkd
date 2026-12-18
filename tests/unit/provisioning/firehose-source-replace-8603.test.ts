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
 * go-to-k/cdkd#8603: a delivery stream's source is create-only and no Firehose
 * update call carries it, so a changed source is refused with the class the
 * engine replaces on, before any call, instead of being dropped while the
 * record takes it. A replayed or read-back bag keeps the old behavior.
 */
const TYPE = 'AWS::KinesisFirehose::DeliveryStream';
const STREAM = 'my-stream';
const BUCKET = 'arn:aws:s3:::dest-bucket';
const ROLE = 'arn:aws:iam::123456789012:role/firehose';
const DEST = { ExtendedS3DestinationConfiguration: { BucketARN: BUCKET, RoleARN: ROLE } };
const kinesis = (stream: string): Record<string, unknown> => ({
  DeliveryStreamType: 'KinesisStreamAsSource',
  KinesisStreamSourceConfiguration: {
    KinesisStreamARN: `arn:aws:kinesis:us-east-1:123456789012:stream/${stream}`,
    RoleARN: ROLE,
  },
  ...DEST,
});

const updates = (): Record<string, unknown>[] =>
  mockSend.mock.calls
    .filter((c) => c[0] instanceof UpdateDestinationCommand)
    .map((c) => (c[0] as { input: Record<string, unknown> }).input);

describe('Firehose source changes (go-to-k/cdkd#8603)', () => {
  let provider: FirehoseProvider;

  beforeEach(() => {
    mockSend.mockReset();
    warn.mockReset();
    mockSend.mockImplementation((command: unknown) => {
      if (command instanceof DescribeDeliveryStreamCommand) {
        return Promise.resolve({
          DeliveryStreamDescription: {
            DeliveryStreamARN: `arn:aws:firehose:us-east-1:123456789012:deliverystream/${STREAM}`,
            VersionId: '3',
            Destinations: [{ DestinationId: 'destinationId-000000000001' }],
          },
        });
      }
      return Promise.resolve({});
    });
    provider = new FirehoseProvider();
  });

  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    ['the Kinesis source stream', kinesis('s-b'), kinesis('s-a')],
    [
      'the MSK source cluster',
      { DeliveryStreamType: 'MSKAsSource', MSKSourceConfiguration: { MSKClusterARN: 'b', TopicName: 't' }, ...DEST },
      { DeliveryStreamType: 'MSKAsSource', MSKSourceConfiguration: { MSKClusterARN: 'a', TopicName: 't' }, ...DEST },
    ],
    [
      'the Direct PUT throughput hint',
      { DirectPutSourceConfiguration: { ThroughputHintInMBs: 2 }, ...DEST },
      { DirectPutSourceConfiguration: { ThroughputHintInMBs: 1 }, ...DEST },
    ],
    ['the stream type', { DeliveryStreamType: 'DirectPut', ...DEST }, kinesis('s-a')],
    ['a removed source', { ...DEST }, kinesis('s-a')],
  ])('%s is refused for replacement before any call', async (_l, desired, previous) => {
    await expect(provider.update('F', STREAM, TYPE, desired, previous)).rejects.toBeInstanceOf(
      ResourceUpdateNotSupportedError
    );
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('an unchanged source with a changed destination updates in place', async () => {
    const desired = kinesis('s-a');
    desired['ExtendedS3DestinationConfiguration'] = { BucketARN: BUCKET, RoleARN: ROLE, Prefix: 'v2/' };
    const result = await provider.update('F', STREAM, TYPE, desired, kinesis('s-a'));
    expect(result.wasReplaced).toBe(false);
    expect(updates()).toHaveLength(1);
  });

  it.each([
    ['a rollback replay', { replayingState: true }],
    ['a drift revert', { desiredFromAwsReadback: true }],
  ])('%s is not refused', async (_l, context) => {
    await expect(
      provider.update('F', STREAM, TYPE, kinesis('s-a'), kinesis('s-b'), context)
    ).resolves.toMatchObject({ wasReplaced: false });
  });
});
