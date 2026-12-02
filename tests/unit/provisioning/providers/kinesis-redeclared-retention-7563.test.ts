import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  DecreaseStreamRetentionPeriodCommand,
  DescribeStreamSummaryCommand,
  IncreaseStreamRetentionPeriodCommand,
} from '@aws-sdk/client-kinesis';

/**
 * go-to-k/cdkd#7563: since #7545 a template removal of RetentionPeriodHours
 * keeps the live value and the record omits it. A record without a usable
 * retention says nothing about what AWS holds, so a declared retention is
 * compared against the LIVE value (one DescribeStreamSummary), never a guessed
 * 24: declare 48 -> remove (48 kept) -> declare 24 used to send nothing.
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

/** A fake stream whose retention the Increase / Decrease calls move. */
function serve(initialHours: number | undefined): { live: () => number | undefined } {
  let hours = initialHours;
  mockSend.mockImplementation(async (cmd: unknown) => {
    if (
      cmd instanceof IncreaseStreamRetentionPeriodCommand ||
      cmd instanceof DecreaseStreamRetentionPeriodCommand
    ) {
      hours = cmd.input.RetentionPeriodHours;
      return {};
    }
    if (cmd instanceof DescribeStreamSummaryCommand) {
      return {
        StreamDescriptionSummary: {
          StreamName: 'mystream',
          StreamStatus: 'ACTIVE',
          StreamARN: 'arn:s',
          OpenShardCount: 1,
          ...(hours !== undefined && { RetentionPeriodHours: hours }),
          EnhancedMonitoring: [{ ShardLevelMetrics: [] }],
        },
      };
    }
    return {};
  });
  return { live: () => hours };
}

const names = (): string[] =>
  mockSend.mock.calls.map((c) => (c[0] as { constructor: { name: string } }).constructor.name);

/** The retention calls sent, as `[direction, hours]`. */
const retentionCalls = () =>
  mockSend.mock.calls
    .map((c) => c[0])
    .filter(
      (c) =>
        c instanceof IncreaseStreamRetentionPeriodCommand ||
        c instanceof DecreaseStreamRetentionPeriodCommand
    )
    .map((c) => [
      c instanceof IncreaseStreamRetentionPeriodCommand ? 'increase' : 'decrease',
      (c as { input: { RetentionPeriodHours?: number } }).input.RetentionPeriodHours,
    ]);

describe('Kinesis RetentionPeriodHours re-declared after a kept removal (go-to-k/cdkd#7563)', () => {
  let provider: KinesisStreamProvider;

  beforeEach(() => {
    mockSend.mockReset();
    provider = new KinesisStreamProvider();
  });

  it('declare 48 -> remove (kept) -> declare 24 leaves the stream at 24', async () => {
    const stream = serve(24);
    const NAME = { Name: 'mystream' };
    // 1. declare 48 over a record created without it.
    await provider.update('L', 'mystream', TYPE, { ...NAME, RetentionPeriodHours: 48 }, NAME);
    expect(stream.live()).toBe(48);
    // 2. remove it: CloudFormation keeps 48 (#7545), nothing sent.
    mockSend.mockClear();
    await provider.update('L', 'mystream', TYPE, NAME, { ...NAME, RetentionPeriodHours: 48 });
    expect(retentionCalls()).toEqual([]);
    expect(stream.live()).toBe(48);
    // 3. declare AWS's default over the record that now lacks it.
    mockSend.mockClear();
    await provider.update('L', 'mystream', TYPE, { ...NAME, RetentionPeriodHours: 24 }, NAME);
    expect(retentionCalls()).toEqual([['decrease', 24]]);
    expect(stream.live()).toBe(24);
  });

  it('a declared value the live stream already holds sends nothing', async () => {
    serve(48);
    await provider.update('L', 'mystream', TYPE, { RetentionPeriodHours: 48 }, {});
    expect(retentionCalls()).toEqual([]);
  });

  it('a declared value above the live one increases it', async () => {
    serve(48);
    await provider.update('L', 'mystream', TYPE, { RetentionPeriodHours: 72 }, {});
    expect(retentionCalls()).toEqual([['increase', 72]]);
  });

  it('an unusable recorded retention is unknown too: the live one is compared', async () => {
    serve(48);
    await provider.update(
      'L',
      'mystream',
      TYPE,
      { RetentionPeriodHours: 24 },
      { RetentionPeriodHours: 'junk' }
    );
    expect(retentionCalls()).toEqual([['decrease', 24]]);
  });

  it('a recorded retention needs no read: the ordinary path sends no extra call', async () => {
    serve(48);
    await provider.update(
      'L',
      'mystream',
      TYPE,
      { RetentionPeriodHours: 24 },
      { RetentionPeriodHours: 48 }
    );
    // No read precedes the write: the record's 48 is the previous side.
    expect(names()[0]).toBe('DecreaseStreamRetentionPeriodCommand');
  });

  it('an undeclared retention adds no read and sends nothing', async () => {
    serve(48);
    await provider.update('L', 'mystream', TYPE, { RetentionPeriodHours: 48 }, { RetentionPeriodHours: 48 });
    const baseline = names();
    mockSend.mockClear();
    await provider.update('L', 'mystream', TYPE, { ShardCount: 1 }, { ShardCount: 1 });
    expect(names()).toEqual(baseline);
    expect(retentionCalls()).toEqual([]);
  });

  it('a rollback revert over a failed deploy that removed the retention sends nothing', async () => {
    // Raised to 168 out of band, then a deploy removed the retention (kept)
    // and failed: lowering to the restored 48 would delete records.
    const stream = serve(168);
    await provider.update('L', 'mystream', TYPE, { RetentionPeriodHours: 48 }, {}, {
      replayingState: true,
    });
    expect(retentionCalls()).toEqual([]);
    expect(stream.live()).toBe(168);
  });

  it('a rollback revert of an UNSETTLED retention the record lacks still converges', async () => {
    serve(72);
    await provider.update('L', 'mystream', TYPE, { RetentionPeriodHours: 48 }, {}, {
      replayingState: true,
      unsettledProperties: new Set(['RetentionPeriodHours']),
    });
    expect(retentionCalls()).toEqual([['decrease', 48]]);
  });

  it('a live reading with no retention fails the update rather than guessing 24', async () => {
    serve(undefined);
    await expect(
      provider.update('L', 'mystream', TYPE, { RetentionPeriodHours: 24 }, {})
    ).rejects.toThrow(/no RetentionPeriodHours/);
    expect(retentionCalls()).toEqual([]);
  });
});
