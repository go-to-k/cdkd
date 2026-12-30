import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockSend = vi.hoisted(() => vi.fn());
const region = vi.hoisted(() => ({ value: 'us-east-1' }));

vi.mock('@aws-sdk/client-firehose', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-firehose')>();
  return {
    ...actual,
    FirehoseClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve(region.value) },
    })),
  };
});

import {
  CreateDeliveryStreamCommand,
  DescribeDeliveryStreamCommand,
  ResourceNotFoundException,
} from '@aws-sdk/client-firehose';
import { FirehoseProvider } from '../../../../src/provisioning/providers/firehose-provider.js';
import { RESOURCE_NOT_FOUND } from '../../../../src/types/resource.js';

const TYPE = 'AWS::KinesisFirehose::DeliveryStream';
const described = {
  DeliveryStreamDescription: {
    DeliveryStreamName: 'ds-1',
    DeliveryStreamStatus: 'ACTIVE',
    CreateTimestamp: new Date('2026-01-02T03:04:05.678Z'),
  },
};

function sentNames(): string[] {
  return mockSend.mock.calls.map(([command]) => (command as object).constructor.name);
}

describe('Firehose delivery stream copy identity (#9741)', () => {
  beforeEach(() => {
    mockSend.mockReset();
    region.value = 'us-east-1';
  });

  it('create returns the creation time from the ACTIVE wait it already makes', async () => {
    mockSend.mockImplementation((command: unknown) =>
      Promise.resolve(
        command instanceof DescribeDeliveryStreamCommand
          ? described
          : { DeliveryStreamARN: 'arn:aws:firehose:us-east-1:123456789012:deliverystream/ds-1' }
      )
    );
    const result = await new FirehoseProvider().create('Ds', TYPE, {
      DeliveryStreamName: 'ds-1',
      S3DestinationConfiguration: {
        BucketArn: 'arn:aws:s3:::my-bucket',
        RoleArn: 'arn:aws:iam::123456789012:role/my-role',
      },
    });
    expect(result.copyIdentity).toBe('2026-01-02T03:04:05Z');
    expect(result.attributes).not.toHaveProperty('CreateTimestamp');
    expect(sentNames()).toEqual([
      CreateDeliveryStreamCommand.name,
      DescribeDeliveryStreamCommand.name,
    ]);
  });

  it('recreatedCopyIdentity reads the same value back', async () => {
    mockSend.mockResolvedValueOnce(described);
    const live = await new FirehoseProvider().recreatedCopyIdentity('ds-1', TYPE, {
      expectedRegion: 'us-east-1',
    });
    expect(live).toBe('2026-01-02T03:04:05Z');
    expect(sentNames()).toEqual([DescribeDeliveryStreamCommand.name]);
  });

  it('recreatedCopyIdentity answers not-found when the stream is gone', async () => {
    mockSend.mockRejectedValueOnce(
      new ResourceNotFoundException({ message: 'gone', $metadata: {} })
    );
    const live = await new FirehoseProvider().recreatedCopyIdentity('ds-1', TYPE, {
      expectedRegion: 'us-east-1',
    });
    expect(live).toBe(RESOURCE_NOT_FOUND);
  });

  it('recreatedCopyIdentity cannot tell through a client in another region', async () => {
    region.value = 'eu-west-1';
    const live = await new FirehoseProvider().recreatedCopyIdentity('ds-1', TYPE, {
      expectedRegion: 'us-east-1',
    });
    expect(live).toBeUndefined();
    expect(mockSend).not.toHaveBeenCalled();
  });
});
