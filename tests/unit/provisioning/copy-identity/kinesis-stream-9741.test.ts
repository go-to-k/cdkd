import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockSend = vi.hoisted(() => vi.fn());
const region = vi.hoisted(() => ({ value: 'us-east-1' }));

vi.mock('@aws-sdk/client-kinesis', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-kinesis')>();
  return {
    ...actual,
    KinesisClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve(region.value) },
    })),
  };
});

import {
  CreateStreamCommand,
  DescribeStreamSummaryCommand,
  ResourceNotFoundException,
} from '@aws-sdk/client-kinesis';
import { KinesisStreamProvider } from '../../../../src/provisioning/providers/kinesis-provider.js';
import { RESOURCE_NOT_FOUND } from '../../../../src/types/resource.js';

const TYPE = 'AWS::Kinesis::Stream';
const CREATED = new Date('2026-01-02T03:04:05.678Z');
const summary = {
  StreamDescriptionSummary: {
    StreamName: 's1',
    StreamStatus: 'ACTIVE',
    StreamARN: 'arn:aws:kinesis:us-east-1:123456789012:stream/s1',
    StreamCreationTimestamp: CREATED,
  },
};

function sentNames(): string[] {
  return mockSend.mock.calls.map(([command]) => (command as object).constructor.name);
}

describe('Kinesis stream copy identity (#9741)', () => {
  beforeEach(() => {
    mockSend.mockReset();
    region.value = 'us-east-1';
  });

  it('create returns the creation time from the wait it already makes', async () => {
    mockSend.mockImplementation((command: unknown) =>
      Promise.resolve(command instanceof DescribeStreamSummaryCommand ? summary : {})
    );
    const result = await new KinesisStreamProvider().create('S', TYPE, {
      Name: 's1',
      ShardCount: 1,
    });
    expect(result.copyIdentity).toBe('2026-01-02T03:04:05Z');
    expect(result.attributes).not.toHaveProperty('StreamCreationTimestamp');
    expect(sentNames()).toEqual([CreateStreamCommand.name, DescribeStreamSummaryCommand.name]);
  });

  it('recreatedCopyIdentity reads the same value back', async () => {
    mockSend.mockResolvedValueOnce(summary);
    const live = await new KinesisStreamProvider().recreatedCopyIdentity('s1', TYPE, {
      expectedRegion: 'us-east-1',
    });
    expect(live).toBe('2026-01-02T03:04:05Z');
    expect(sentNames()).toEqual([DescribeStreamSummaryCommand.name]);
  });

  it('recreatedCopyIdentity answers not-found when the stream is gone', async () => {
    mockSend.mockRejectedValueOnce(
      new ResourceNotFoundException({ message: 'gone', $metadata: {} })
    );
    const live = await new KinesisStreamProvider().recreatedCopyIdentity('s1', TYPE, {
      expectedRegion: 'us-east-1',
    });
    expect(live).toBe(RESOURCE_NOT_FOUND);
  });

  it('recreatedCopyIdentity cannot tell through a client in another region', async () => {
    region.value = 'eu-west-1';
    const live = await new KinesisStreamProvider().recreatedCopyIdentity('s1', TYPE, {
      expectedRegion: 'us-east-1',
    });
    expect(live).toBeUndefined();
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('resourceIdentity keeps its arn@ms token', async () => {
    mockSend.mockResolvedValueOnce(summary);
    const token = await new KinesisStreamProvider().resourceIdentity('s1', TYPE, {
      expectedRegion: 'us-east-1',
    });
    expect(token).toBe(`arn:aws:kinesis:us-east-1:123456789012:stream/s1@${CREATED.getTime()}`);
  });
});
