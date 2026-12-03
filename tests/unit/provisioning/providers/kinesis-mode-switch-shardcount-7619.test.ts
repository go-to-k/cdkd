import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  CreateStreamCommand,
  UpdateShardCountCommand,
  UpdateStreamModeCommand,
} from '@aws-sdk/client-kinesis';

/**
 * go-to-k/cdkd#7619: CloudFormation fails a PROVISIONED stream without
 * `ShardCount` on every path measured (real CloudFormation A/B, us-east-1,
 * "ShardCount is expected when StreamMode=PROVISIONED", nothing changed):
 * an ON_DEMAND stream updated to `StreamModeDetails: PROVISIONED`, the same
 * stream with `StreamModeDetails` removed (both stayed ON_DEMAND), and a create
 * with `StreamMode: PROVISIONED` or with no `StreamModeDetails` at all. cdkd
 * used to read the missing count as 1 and provision a one-shard stream. The
 * template path now refuses each before any call; a state replay (rollback)
 * and `drift --revert` are not refused.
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
    OpenShardCount: 4,
  },
};

const ON_DEMAND = { Name: 'mystream', StreamModeDetails: { StreamMode: 'ON_DEMAND' } };
const TO_PROVISIONED = { Name: 'mystream', StreamModeDetails: { StreamMode: 'PROVISIONED' } };
const MODE_REMOVED = { Name: 'mystream' };

const modeCalls = () =>
  mockSend.mock.calls
    .map((c) => c[0])
    .filter((c) => c instanceof UpdateShardCountCommand || c instanceof UpdateStreamModeCommand);

async function thrownBy(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  return undefined;
}

describe('Kinesis ON_DEMAND -> PROVISIONED without ShardCount (go-to-k/cdkd#7619)', () => {
  let provider: KinesisStreamProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    mockSend.mockReset();
    mockSend.mockResolvedValue(ACTIVE);
    provider = new KinesisStreamProvider();
  });

  it.each([
    ['StreamModeDetails declared PROVISIONED', TO_PROVISIONED],
    ['StreamModeDetails removed', MODE_REMOVED],
    ['StreamMode removed from the block', { Name: 'mystream', StreamModeDetails: {} }],
  ])('a template update (%s) is refused before any call', async (_label, desired) => {
    const thrown = await thrownBy(() =>
      provider.update('L', 'mystream', 'AWS::Kinesis::Stream', desired, ON_DEMAND)
    );
    expect(String(thrown)).toMatch(
      /switches the stream mode from ON_DEMAND to PROVISIONED without ShardCount, which CloudFormation refuses \(ShardCount is expected when StreamMode=PROVISIONED\)/
    );
    expect(isMarkedNonRetryable(thrown)).toBe(true);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('through the deploy caller (prepareRemovalForUpdate): still refused, nothing sent', async () => {
    const removal = prepareRemovalForUpdate(
      provider,
      'AWS::Kinesis::Stream',
      MODE_REMOVED,
      ON_DEMAND
    );
    await expect(
      provider.update(
        'L',
        'mystream',
        'AWS::Kinesis::Stream',
        removal.properties,
        ON_DEMAND,
        removal.context
      )
    ).rejects.toThrow(/switches the stream mode from ON_DEMAND to PROVISIONED/);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('the switch with ShardCount declared still runs (mode first, then the shard count)', async () => {
    await provider.update(
      'L',
      'mystream',
      'AWS::Kinesis::Stream',
      { ...TO_PROVISIONED, ShardCount: 2 },
      ON_DEMAND
    );
    expect(modeCalls().map((c) => c.constructor.name)).toEqual([
      'UpdateStreamModeCommand',
      'UpdateShardCountCommand',
    ]);
    expect((modeCalls()[1] as UpdateShardCountCommand).input.TargetShardCount).toBe(2);
  });

  it('removing StreamModeDetails with ShardCount declared still switches to PROVISIONED', async () => {
    await provider.update(
      'L',
      'mystream',
      'AWS::Kinesis::Stream',
      { ...MODE_REMOVED, ShardCount: 2 },
      ON_DEMAND
    );
    const [mode, shards] = modeCalls();
    expect((mode as UpdateStreamModeCommand).input.StreamModeDetails?.StreamMode).toBe(
      'PROVISIONED'
    );
    expect((shards as UpdateShardCountCommand).input.TargetShardCount).toBe(2);
  });

  it('an unresolved intrinsic StreamModeDetails is left to the shape guard, not this refusal', async () => {
    const thrown = await thrownBy(() =>
      provider.update(
        'L',
        'mystream',
        'AWS::Kinesis::Stream',
        { Name: 'mystream', StreamModeDetails: { Ref: 'ModeParam' } },
        ON_DEMAND
      )
    );
    expect(thrown).toBeDefined();
    expect(String(thrown)).not.toMatch(/without ShardCount/);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('an ON_DEMAND stream that stays ON_DEMAND is not refused', async () => {
    await provider.update(
      'L',
      'mystream',
      'AWS::Kinesis::Stream',
      { ...ON_DEMAND, Tags: [{ Key: 'k', Value: 'v' }] },
      ON_DEMAND
    );
    expect(modeCalls()).toEqual([]);
  });

  it('a rollback revert (replayingState) keeps converging, without a refusal', async () => {
    await provider.update('L', 'mystream', 'AWS::Kinesis::Stream', MODE_REMOVED, ON_DEMAND, {
      replayingState: true,
    });
    expect(modeCalls().map((c) => c.constructor.name)).toEqual([
      'UpdateStreamModeCommand',
      'UpdateShardCountCommand',
    ]);
  });

  it('a drift --revert (desiredFromAwsReadback) is not refused', async () => {
    await expect(
      provider.update('L', 'mystream', 'AWS::Kinesis::Stream', TO_PROVISIONED, ON_DEMAND, {
        desiredFromAwsReadback: true,
      })
    ).resolves.toBeDefined();
    expect(modeCalls()[0]).toBeInstanceOf(UpdateStreamModeCommand);
  });
});

describe('Kinesis create of a PROVISIONED stream without ShardCount (go-to-k/cdkd#7619)', () => {
  let provider: KinesisStreamProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    mockSend.mockReset();
    mockSend.mockResolvedValue(ACTIVE);
    provider = new KinesisStreamProvider();
  });

  it.each([
    ['StreamMode PROVISIONED', TO_PROVISIONED],
    ['no StreamModeDetails', MODE_REMOVED],
  ])('a template create (%s) is refused before CreateStream', async (_label, desired) => {
    const thrown = await thrownBy(() =>
      provider.create('L', 'AWS::Kinesis::Stream', desired)
    );
    expect(String(thrown)).toMatch(
      /declares a PROVISIONED stream without ShardCount, which CloudFormation refuses \(ShardCount is expected when StreamMode=PROVISIONED\)/
    );
    expect(isMarkedNonRetryable(thrown)).toBe(true);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('an ON_DEMAND create, or a PROVISIONED one with ShardCount, is not refused', async () => {
    await provider.create('L', 'AWS::Kinesis::Stream', ON_DEMAND);
    await provider.create('L', 'AWS::Kinesis::Stream', { ...TO_PROVISIONED, ShardCount: 2 });
    const creates = mockSend.mock.calls
      .map((c) => c[0])
      .filter((c): c is CreateStreamCommand => c instanceof CreateStreamCommand);
    expect(creates.map((c) => c.input.ShardCount)).toEqual([undefined, 2]);
  });

  it('a state replay re-creates with one shard rather than refusing the restore', async () => {
    await provider.create('L', 'AWS::Kinesis::Stream', MODE_REMOVED, { replayingState: true });
    const create = mockSend.mock.calls.map((c) => c[0]).find((c) => c instanceof CreateStreamCommand);
    expect((create as CreateStreamCommand).input.ShardCount).toBe(1);
  });
});
