import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  DisableEnhancedMonitoringCommand,
  EnableEnhancedMonitoringCommand,
} from '@aws-sdk/client-kinesis';

/**
 * go-to-k/cdkd#7506: removing `DesiredShardLevelMetrics` from a template keeps
 * the live metrics enabled, as CloudFormation does (real CloudFormation A/B:
 * IncomingBytes and OutgoingBytes stayed enabled). Only a rollback revert
 * converges an absent side, to the list AWS reported after the restored
 * record's deploy; with no usable reading it keeps the live metrics and warns.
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

const { warnSpy } = vi.hoisted(() => ({ warnSpy: vi.fn() }));

vi.mock('../../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: warnSpy,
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
      warn: warnSpy,
      error: vi.fn(),
    }),
  };
});

import { KinesisStreamProvider } from '../../../../src/provisioning/providers/kinesis-provider.js';
import type { UpdateContext } from '../../../../src/types/resource.js';

const ACTIVE = {
  StreamDescription: { StreamName: 'mystream', StreamStatus: 'ACTIVE', StreamARN: 'arn:s' },
  StreamDescriptionSummary: {
    StreamName: 'mystream',
    StreamStatus: 'ACTIVE',
    StreamARN: 'arn:s',
    OpenShardCount: 1,
  },
};

const sent = (ctor: typeof DisableEnhancedMonitoringCommand | typeof EnableEnhancedMonitoringCommand) =>
  mockSend.mock.calls
    .map((c) => c[0])
    .filter((c) => c instanceof ctor)
    .map((c) => [...((c as { input: { ShardLevelMetrics?: string[] } }).input.ShardLevelMetrics ?? [])].sort());

/** The failed deploy's record: three metrics enabled. */
const FAILED = {
  Name: 'mystream',
  DesiredShardLevelMetrics: ['IncomingBytes', 'OutgoingBytes', 'IncomingRecords'],
};
/** The restored record: declares no metrics. */
const RESTORED = { Name: 'mystream' };

describe('Kinesis DesiredShardLevelMetrics removal (go-to-k/cdkd#7506)', () => {
  let provider: KinesisStreamProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    mockSend.mockReset();
    mockSend.mockResolvedValue(ACTIVE);
    provider = new KinesisStreamProvider();
  });

  const update = (context?: UpdateContext) =>
    provider.update('L', 'mystream', 'AWS::Kinesis::Stream', RESTORED, FAILED, context);

  it('a template removal sends nothing and warns nothing', async () => {
    await update();
    expect(sent(DisableEnhancedMonitoringCommand)).toEqual([]);
    expect(sent(EnableEnhancedMonitoringCommand)).toEqual([]);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('a drift --revert whose desired bag lacks the key sends nothing', async () => {
    await update({ desiredFromAwsReadback: true });
    expect(sent(DisableEnhancedMonitoringCommand)).toEqual([]);
    expect(sent(EnableEnhancedMonitoringCommand)).toEqual([]);
  });

  it('a drift --revert to a baseline that read no metrics disables them (a usable [])', async () => {
    await provider.update(
      'L',
      'mystream',
      'AWS::Kinesis::Stream',
      { Name: 'mystream', DesiredShardLevelMetrics: [] },
      FAILED,
      { desiredFromAwsReadback: true }
    );
    expect(sent(DisableEnhancedMonitoringCommand)).toEqual([
      ['IncomingBytes', 'IncomingRecords', 'OutgoingBytes'],
    ]);
  });

  it('a rollback converges to the observed list: disables only what the failed deploy added', async () => {
    await update({
      replayingState: true,
      restoredObservedProperties: { DesiredShardLevelMetrics: ['OutgoingBytes'] },
    });
    expect(sent(DisableEnhancedMonitoringCommand)).toEqual([['IncomingBytes', 'IncomingRecords']]);
    expect(sent(EnableEnhancedMonitoringCommand)).toEqual([]);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('a rollback to an observed empty list disables every metric the failed deploy enabled', async () => {
    await update({
      replayingState: true,
      restoredObservedProperties: { DesiredShardLevelMetrics: [] },
    });
    expect(sent(DisableEnhancedMonitoringCommand)).toEqual([
      ['IncomingBytes', 'IncomingRecords', 'OutgoingBytes'],
    ]);
  });

  it('a rollback re-enables an observed metric the failed record does not hold', async () => {
    await update({
      replayingState: true,
      restoredObservedProperties: {
        DesiredShardLevelMetrics: ['IncomingBytes', 'IteratorAgeMilliseconds'],
      },
    });
    expect(sent(DisableEnhancedMonitoringCommand)).toEqual([['IncomingRecords', 'OutgoingBytes']]);
    expect(sent(EnableEnhancedMonitoringCommand)).toEqual([['IteratorAgeMilliseconds']]);
  });

  it('a rollback expands an observed literal ALL', async () => {
    await update({
      replayingState: true,
      restoredObservedProperties: { DesiredShardLevelMetrics: ['ALL'] },
    });
    expect(sent(DisableEnhancedMonitoringCommand)).toEqual([]);
    expect(sent(EnableEnhancedMonitoringCommand)).toEqual([
      [
        'IteratorAgeMilliseconds',
        'OutgoingRecords',
        'ReadProvisionedThroughputExceeded',
        'WriteProvisionedThroughputExceeded',
      ],
    ]);
  });

  it.each([
    ['no snapshot', undefined],
    ['a snapshot without the list', { Name: 'mystream' }],
    ['a malformed list', { DesiredShardLevelMetrics: 'IncomingBytes' }],
    ['a redacted list', { DesiredShardLevelMetrics: ['***'] }],
    ['a dynamic reference', { DesiredShardLevelMetrics: ['{{resolve:ssm:/p}}'] }],
  ])('a rollback with %s keeps the live metrics and warns', async (_label, observed) => {
    await update({ replayingState: true, restoredObservedProperties: observed });
    expect(sent(DisableEnhancedMonitoringCommand)).toEqual([]);
    expect(sent(EnableEnhancedMonitoringCommand)).toEqual([]);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringMatching(/declares no DesiredShardLevelMetrics.*stay enabled/)
    );
  });

  it('a rollback whose failed record holds no metrics sends nothing and warns nothing', async () => {
    await provider.update('L', 'mystream', 'AWS::Kinesis::Stream', RESTORED, RESTORED, {
      replayingState: true,
      restoredObservedProperties: { DesiredShardLevelMetrics: ['IncomingBytes'] },
    });
    await provider.update('L', 'mystream', 'AWS::Kinesis::Stream', RESTORED, RESTORED, {
      replayingState: true,
    });
    expect(sent(DisableEnhancedMonitoringCommand)).toEqual([]);
    expect(sent(EnableEnhancedMonitoringCommand)).toEqual([]);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('the record keeps the restored bag verbatim (no effectiveProperties)', async () => {
    const result = await update({
      replayingState: true,
      restoredObservedProperties: { DesiredShardLevelMetrics: [] },
    });
    expect(result.effectiveProperties).toBeUndefined();
  });
});
