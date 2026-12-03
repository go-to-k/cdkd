import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

/**
 * go-to-k/cdkd#7538: removing a delivery stream's only destination block
 * fails on CloudFormation before any change ("At least one destination or
 * source configuration update must be provided"; real CloudFormation A/B on
 * ExtendedS3DestinationConfiguration and S3DestinationConfiguration). cdkd
 * sent an empty UpdateDestination, which Firehose accepts as a no-op, and
 * recorded a stream with no destination. A template path now refuses it
 * before any call; a state replay does not.
 */

const mockSend = vi.hoisted(() => vi.fn());

vi.mock('@aws-sdk/client-firehose', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-firehose')>();
  return {
    ...actual,
    FirehoseClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

vi.mock('../../../../src/utils/logger.js', () => {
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
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

import { FirehoseProvider } from '../../../../src/provisioning/providers/firehose-provider.js';
import { isMarkedNonRetryable } from '../../../../src/deployment/retryable-errors.js';

const DEST = {
  BucketARN: 'arn:aws:s3:::bucket',
  RoleARN: 'arn:aws:iam::123456789012:role/r',
  Prefix: 'p/',
};
const NAME = 'stream';

describe('Firehose removal of the only destination block (go-to-k/cdkd#7538)', () => {
  let provider: FirehoseProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    mockSend.mockReset();
    mockSend.mockResolvedValue({
      DeliveryStreamDescription: {
        DeliveryStreamName: NAME,
        DeliveryStreamARN: `arn:aws:firehose:us-east-1:123456789012:deliverystream/${NAME}`,
        DeliveryStreamStatus: 'ACTIVE',
        VersionId: '1',
        Destinations: [{ DestinationId: 'destinationId-000000000001' }],
      },
    });
    provider = new FirehoseProvider();
  });

  for (const key of ['ExtendedS3DestinationConfiguration', 'S3DestinationConfiguration']) {
    it(`refuses a template removal of ${key} before any call, non-retryable`, async () => {
      let thrown: unknown;
      try {
        await provider.update(
          'Stream',
          NAME,
          'AWS::KinesisFirehose::DeliveryStream',
          { DeliveryStreamName: NAME },
          { DeliveryStreamName: NAME, [key]: DEST }
        );
      } catch (error) {
        thrown = error;
      }
      expect(String(thrown)).toMatch(
        new RegExp(`removes ${key} and declares no other destination`)
      );
      expect(isMarkedNonRetryable(thrown)).toBe(true);
      expect(mockSend).not.toHaveBeenCalled();
    });
  }

  it('does not refuse a rollback replay or a drift --revert', async () => {
    for (const context of [{ replayingState: true }, { desiredFromAwsReadback: true }]) {
      await expect(
        provider.update(
          'Stream',
          NAME,
          'AWS::KinesisFirehose::DeliveryStream',
          { DeliveryStreamName: NAME },
          { DeliveryStreamName: NAME, ExtendedS3DestinationConfiguration: DEST },
          context
        )
      ).resolves.toBeDefined();
    }
  });

  it('does not refuse an S3-shape switch', async () => {
    await expect(
      provider.update(
        'Stream',
        NAME,
        'AWS::KinesisFirehose::DeliveryStream',
        { DeliveryStreamName: NAME, S3DestinationConfiguration: DEST },
        { DeliveryStreamName: NAME, ExtendedS3DestinationConfiguration: DEST }
      )
    ).resolves.toBeDefined();
  });
});
