import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { UpdateShardCountCommand, UpdateStreamModeCommand } from '@aws-sdk/client-kinesis';

/**
 * go-to-k/cdkd#7538: removing `ShardCount` from a PROVISIONED stream fails on
 * CloudFormation before any change (real CloudFormation A/B, us-east-1:
 * "ShardCount is expected when StreamMode=PROVISIONED", with
 * `StreamModeDetails` declared and with it absent; the stream kept its two
 * shards). cdkd used to reshard the stream to one shard. A template-path
 * update now refuses it before any call; a state replay converges as before.
 */

const mockSend = vi.fn();

vi.mock('@aws-sdk/client-kinesis', async () => {
  const actual = await vi.importActual<typeof import('@aws-sdk/client-kinesis')>(
    '@aws-sdk/client-kinesis'
  );
  return {
    ...actual,
    KinesisClient: vi.fn(() => ({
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

import { KinesisStreamProvider } from '../../../../src/provisioning/providers/kinesis-provider.js';
import { prepareRemovalForUpdate } from '../../../../src/provisioning/update-removal.js';
import { isMarkedNonRetryable } from '../../../../src/deployment/retryable-errors.js';

const ACTIVE = {
  StreamDescription: { StreamName: 'mystream', StreamStatus: 'ACTIVE', StreamARN: 'arn:s' },
  StreamDescriptionSummary: {
    StreamName: 'mystream',
    StreamStatus: 'ACTIVE',
    StreamARN: 'arn:s',
    OpenShardCount: 2,
  },
};

const MODE = { StreamModeDetails: { StreamMode: 'PROVISIONED' } };
const WITH_SHARDS = { Name: 'mystream', ...MODE, ShardCount: 2 };
const WITHOUT_SHARDS = { Name: 'mystream', ...MODE };

const reshardCalls = () =>
  mockSend.mock.calls
    .map((c) => c[0])
    .filter((c) => c instanceof UpdateShardCountCommand || c instanceof UpdateStreamModeCommand);

describe('Kinesis ShardCount removal on a PROVISIONED stream (go-to-k/cdkd#7538)', () => {
  let provider: KinesisStreamProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    mockSend.mockReset();
    mockSend.mockResolvedValue(ACTIVE);
    provider = new KinesisStreamProvider();
  });

  it('a template removal is refused before any call (StreamModeDetails declared)', async () => {
    let thrown: unknown;
    try {
      await provider.update('L', 'mystream', 'AWS::Kinesis::Stream', WITHOUT_SHARDS, WITH_SHARDS);
    } catch (error) {
      thrown = error;
    }
    expect(String(thrown)).toMatch(/removes ShardCount while the stream mode is PROVISIONED/);
    expect(isMarkedNonRetryable(thrown)).toBe(true);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('a template removal is refused with StreamModeDetails absent on both sides', async () => {
    await expect(
      provider.update(
        'L',
        'mystream',
        'AWS::Kinesis::Stream',
        { Name: 'mystream' },
        { Name: 'mystream', ShardCount: 2 }
      )
    ).rejects.toThrow(/removes ShardCount/);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('through the deploy caller (prepareRemovalForUpdate): still refused, nothing sent', async () => {
    const removal = prepareRemovalForUpdate(
      provider,
      'AWS::Kinesis::Stream',
      WITHOUT_SHARDS,
      WITH_SHARDS
    );
    expect(removal.properties).not.toHaveProperty('ShardCount');
    await expect(
      provider.update(
        'L',
        'mystream',
        'AWS::Kinesis::Stream',
        removal.properties,
        WITH_SHARDS,
        removal.context
      )
    ).rejects.toThrow(/removes ShardCount/);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('removing ShardCount while switching to ON_DEMAND is not refused', async () => {
    await provider.update(
      'L',
      'mystream',
      'AWS::Kinesis::Stream',
      { Name: 'mystream', StreamModeDetails: { StreamMode: 'ON_DEMAND' } },
      WITH_SHARDS
    );
    expect(reshardCalls().map((c) => c.constructor.name)).toEqual(['UpdateStreamModeCommand']);
  });

  it('a record that never declared ShardCount is not a removal: no refusal, no reshard', async () => {
    mockSend.mockResolvedValue({
      ...ACTIVE,
      StreamDescriptionSummary: { ...ACTIVE.StreamDescriptionSummary, OpenShardCount: 1 },
    });
    await provider.update(
      'L',
      'mystream',
      'AWS::Kinesis::Stream',
      { ...WITHOUT_SHARDS, Tags: [{ Key: 'k', Value: 'v' }] },
      WITHOUT_SHARDS
    );
    expect(reshardCalls()).toEqual([]);
  });

  it('a rollback revert (replayingState) keeps converging, without a refusal', async () => {
    await provider.update('L', 'mystream', 'AWS::Kinesis::Stream', WITHOUT_SHARDS, WITH_SHARDS, {
      replayingState: true,
    });
    const sent = reshardCalls().map(
      (c) => (c as UpdateShardCountCommand).input.TargetShardCount
    );
    expect(sent).toEqual([1]);
  });

  it('a drift --revert (desiredFromAwsReadback) is not refused', async () => {
    await expect(
      provider.update('L', 'mystream', 'AWS::Kinesis::Stream', WITHOUT_SHARDS, WITH_SHARDS, {
        desiredFromAwsReadback: true,
      })
    ).resolves.toBeDefined();
  });
});
