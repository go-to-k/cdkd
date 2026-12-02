import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  DescribeStreamSummaryCommand,
  DisableEnhancedMonitoringCommand,
  EnableEnhancedMonitoringCommand,
} from '@aws-sdk/client-kinesis';

/**
 * go-to-k/cdkd#7563: a template removal of DesiredShardLevelMetrics keeps the
 * live metrics (#7506) and the record omits the list. CloudFormation A/B
 * (us-east-1): [IncomingBytes] -> removed (kept) -> declared [OutgoingBytes]
 * leaves exactly [OutgoingBytes]; a declared [] there is a no-op. So a
 * NON-EMPTY declared list over a record without one converges to exactly that
 * set against the LIVE metrics, and a declared [] sends nothing. A second A/B:
 * [] at create -> IncomingBytes enabled out of band -> [OutgoingBytes] left
 * both (no DisableEnhancedMonitoring): a recorded list, [] included, is a
 * plain diff against the record.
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

const TYPE = 'AWS::Kinesis::Stream';
const KEY = 'DesiredShardLevelMetrics';

/** A fake stream whose enabled metrics the Enable / Disable calls move. */
function serve(initial: string[]): { live: () => string[] } {
  let metrics = [...initial];
  mockSend.mockImplementation(async (cmd: unknown) => {
    if (cmd instanceof EnableEnhancedMonitoringCommand) {
      const current = [...metrics];
      for (const m of cmd.input.ShardLevelMetrics ?? []) if (!metrics.includes(m)) metrics.push(m);
      return { CurrentShardLevelMetrics: current, DesiredShardLevelMetrics: [...metrics] };
    }
    if (cmd instanceof DisableEnhancedMonitoringCommand) {
      const drop = cmd.input.ShardLevelMetrics ?? [];
      metrics = metrics.filter((m) => !drop.includes(m as never));
      return {};
    }
    if (cmd instanceof DescribeStreamSummaryCommand) {
      return {
        StreamDescriptionSummary: {
          StreamName: 'mystream',
          StreamStatus: 'ACTIVE',
          StreamARN: 'arn:s',
          OpenShardCount: 1,
          RetentionPeriodHours: 24,
          EnhancedMonitoring: [{ ShardLevelMetrics: [...metrics] }],
        },
      };
    }
    return {};
  });
  return { live: () => [...metrics].sort() };
}

const sent = (ctor: new (...args: never[]) => unknown): unknown[][] =>
  mockSend.mock.calls
    .map((c) => c[0])
    .filter((c) => c instanceof ctor)
    .map((c) => (c as { input: { ShardLevelMetrics?: unknown[] } }).input.ShardLevelMetrics ?? []);

describe('Kinesis DesiredShardLevelMetrics re-declared after a kept removal (go-to-k/cdkd#7563)', () => {
  let provider: KinesisStreamProvider;

  beforeEach(() => {
    mockSend.mockReset();
    provider = new KinesisStreamProvider();
  });

  it('[IncomingBytes] -> removed (kept) -> [OutgoingBytes] leaves exactly [OutgoingBytes]', async () => {
    const stream = serve([]);
    await provider.update('L', 'mystream', TYPE, { [KEY]: ['IncomingBytes'] }, { [KEY]: [] });
    expect(stream.live()).toEqual(['IncomingBytes']);
    // Removal: kept, nothing sent (#7506).
    mockSend.mockClear();
    await provider.update('L', 'mystream', TYPE, {}, { [KEY]: ['IncomingBytes'] });
    expect(sent(DisableEnhancedMonitoringCommand)).toEqual([]);
    expect(stream.live()).toEqual(['IncomingBytes']);
    // Re-declared over the record without the list.
    mockSend.mockClear();
    await provider.update('L', 'mystream', TYPE, { [KEY]: ['OutgoingBytes'] }, {});
    expect(sent(DisableEnhancedMonitoringCommand)).toEqual([['IncomingBytes']]);
    expect(sent(EnableEnhancedMonitoringCommand)).toEqual([['OutgoingBytes']]);
    expect(stream.live()).toEqual(['OutgoingBytes']);
  });

  it('a declared [] over a record without the list is a no-op, as on CloudFormation', async () => {
    const stream = serve(['IncomingBytes']);
    await provider.update('L', 'mystream', TYPE, { [KEY]: [] }, {});
    expect(sent(DisableEnhancedMonitoringCommand)).toEqual([]);
    expect(sent(EnableEnhancedMonitoringCommand)).toEqual([]);
    expect(stream.live()).toEqual(['IncomingBytes']);
  });

  it('a recorded [] then [OutgoingBytes] is a plain diff: an out-of-band metric stays', async () => {
    const stream = serve(['IncomingBytes']);
    await provider.update('L', 'mystream', TYPE, { [KEY]: ['OutgoingBytes'] }, { [KEY]: [] });
    expect(sent(DisableEnhancedMonitoringCommand)).toEqual([]);
    expect(sent(EnableEnhancedMonitoringCommand)).toEqual([['OutgoingBytes']]);
    expect(stream.live()).toEqual(['IncomingBytes', 'OutgoingBytes']);
  });

  it('an unusable recorded list reads the live metrics, like an absent one', async () => {
    const stream = serve(['IncomingBytes']);
    await provider.update('L', 'mystream', TYPE, { [KEY]: ['OutgoingBytes'] }, { [KEY]: 'junk' });
    expect(sent(DisableEnhancedMonitoringCommand)).toEqual([['IncomingBytes']]);
    expect(stream.live()).toEqual(['OutgoingBytes']);
  });

  it('a rollback revert over a failed deploy that removed the list sends nothing', async () => {
    // The failed deploy removed the list (kept: nothing sent), so AWS holds
    // what it held before, an out-of-band metric included.
    const stream = serve(['IncomingBytes', 'OutgoingBytes']);
    await provider.update('L', 'mystream', TYPE, { [KEY]: ['IncomingBytes'] }, {}, {
      replayingState: true,
    });
    expect(sent(DisableEnhancedMonitoringCommand)).toEqual([]);
    expect(sent(EnableEnhancedMonitoringCommand)).toEqual([]);
    expect(stream.live()).toEqual(['IncomingBytes', 'OutgoingBytes']);
  });

  it('a rollback revert over a recorded [] re-enables the restored list from the record', async () => {
    const stream = serve(['OutgoingBytes']);
    await provider.update('L', 'mystream', TYPE, { [KEY]: ['IncomingBytes'] }, { [KEY]: [] }, {
      replayingState: true,
    });
    expect(sent(DisableEnhancedMonitoringCommand)).toEqual([]);
    expect(stream.live()).toEqual(['IncomingBytes', 'OutgoingBytes']);
  });

  it('a rollback to a restored [] is a plain diff against the failed record', async () => {
    // CloudFormation rolls back to a template DECLARING [], so it diffs: the
    // failed record's OutgoingBytes is disabled, the snapshot is not read.
    const stream = serve(['IncomingBytes', 'OutgoingBytes']);
    await provider.update('L', 'mystream', TYPE, { [KEY]: [] }, { [KEY]: ['OutgoingBytes'] }, {
      replayingState: true,
      restoredObservedProperties: { [KEY]: ['IncomingBytes', 'OutgoingBytes'] },
    });
    expect(sent(DisableEnhancedMonitoringCommand)).toEqual([['OutgoingBytes']]);
    expect(stream.live()).toEqual(['IncomingBytes']);
  });

  it('a declared list the live stream already holds sends nothing', async () => {
    serve(['IncomingBytes']);
    await provider.update('L', 'mystream', TYPE, { [KEY]: ['IncomingBytes'] }, {});
    expect(sent(DisableEnhancedMonitoringCommand)).toEqual([]);
    expect(sent(EnableEnhancedMonitoringCommand)).toEqual([]);
  });

  it('ALL over a record without the list enables only the live-missing names', async () => {
    const stream = serve(['IncomingBytes']);
    await provider.update('L', 'mystream', TYPE, { [KEY]: ['ALL'] }, {});
    expect(sent(DisableEnhancedMonitoringCommand)).toEqual([]);
    expect(sent(EnableEnhancedMonitoringCommand)[0]).not.toContain('IncomingBytes');
    expect(stream.live()).toHaveLength(7);
  });

  it('a recorded list needs no read before the writes', async () => {
    serve(['IncomingBytes']);
    await provider.update(
      'L',
      'mystream',
      TYPE,
      { [KEY]: ['OutgoingBytes'] },
      { [KEY]: ['IncomingBytes'] }
    );
    expect((mockSend.mock.calls[0]![0] as object).constructor.name).toBe(
      'DisableEnhancedMonitoringCommand'
    );
  });
});
