import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  DecreaseStreamRetentionPeriodCommand,
  IncreaseStreamRetentionPeriodCommand,
} from '@aws-sdk/client-kinesis';

/**
 * go-to-k/cdkd#7538: removing `RetentionPeriodHours` from a template keeps the
 * live retention, as CloudFormation does (real CloudFormation A/B: 48 stayed
 * 48, no DecreaseStreamRetentionPeriod call). Only a rollback revert converges
 * an absent side, to the hours AWS reported after the restored record's
 * deploy; with no usable reading it keeps the live retention and warns.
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
import { prepareRemovalForUpdate } from '../../../../src/provisioning/update-removal.js';

const ACTIVE = {
  StreamDescription: { StreamName: 'mystream', StreamStatus: 'ACTIVE', StreamARN: 'arn:s' },
  StreamDescriptionSummary: {
    StreamName: 'mystream',
    StreamStatus: 'ACTIVE',
    StreamARN: 'arn:s',
    OpenShardCount: 1,
  },
};

/** Every retention call sent, as `[command, hours]`. */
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

/** The failed deploy's record: retention raised to 72 hours. */
const FAILED = { Name: 'mystream', RetentionPeriodHours: 72 };
/** The restored record: declares no retention. */
const RESTORED = { Name: 'mystream' };

describe('Kinesis RetentionPeriodHours removal (go-to-k/cdkd#7538)', () => {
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
    expect(retentionCalls()).toEqual([]);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('through the deploy caller (prepareRemovalForUpdate): no default injected, nothing sent', async () => {
    const removal = prepareRemovalForUpdate(provider, 'AWS::Kinesis::Stream', RESTORED, FAILED);
    expect(removal.injected).toEqual([]);
    expect(removal.properties).not.toHaveProperty('RetentionPeriodHours');
    expect([...(removal.context.removedProperties ?? [])]).toEqual(['RetentionPeriodHours']);
    await provider.update(
      'L',
      'mystream',
      'AWS::Kinesis::Stream',
      removal.properties,
      FAILED,
      removal.context
    );
    expect(retentionCalls()).toEqual([]);
  });

  it('a template removal of a numeric-string retention sends nothing', async () => {
    await provider.update('L', 'mystream', 'AWS::Kinesis::Stream', RESTORED, {
      Name: 'mystream',
      RetentionPeriodHours: '48',
    });
    expect(retentionCalls()).toEqual([]);
  });

  it('a drift --revert whose desired bag lacks the key sends nothing', async () => {
    await update({ desiredFromAwsReadback: true });
    expect(retentionCalls()).toEqual([]);
  });

  it('a declared retention still converges (the default included)', async () => {
    await provider.update(
      'L',
      'mystream',
      'AWS::Kinesis::Stream',
      { Name: 'mystream', RetentionPeriodHours: 24 },
      FAILED
    );
    expect(retentionCalls()).toEqual([['decrease', 24]]);
  });

  it('a rollback converges down to the observed hours', async () => {
    await update({ replayingState: true, restoredObservedProperties: { RetentionPeriodHours: 48 } });
    expect(retentionCalls()).toEqual([['decrease', 48]]);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('a rollback converges up to the observed hours', async () => {
    await update({
      replayingState: true,
      restoredObservedProperties: { RetentionPeriodHours: 168 },
    });
    expect(retentionCalls()).toEqual([['increase', 168]]);
  });

  it('a rollback whose observed hours equal the failed record sends nothing', async () => {
    await update({ replayingState: true, restoredObservedProperties: { RetentionPeriodHours: 72 } });
    expect(retentionCalls()).toEqual([]);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it.each([
    ['no snapshot', undefined],
    ['a snapshot without the hours', { Name: 'mystream' }],
    ['a string', { RetentionPeriodHours: '48' }],
    ['a redacted value', { RetentionPeriodHours: '***' }],
    ['a fraction', { RetentionPeriodHours: 1.5 }],
    ['zero', { RetentionPeriodHours: 0 }],
  ])('a rollback with %s keeps the live retention and warns', async (_label, observed) => {
    await update({ replayingState: true, restoredObservedProperties: observed });
    expect(retentionCalls()).toEqual([]);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringMatching(/declares no RetentionPeriodHours.*stays as it is/)
    );
  });

  it('a rollback of an unsettled retention the failed record does not declare converges to the observed hours', async () => {
    await provider.update(
      'L',
      'mystream',
      'AWS::Kinesis::Stream',
      RESTORED,
      // readUnsettled's overlay: the live 48 a cut-short raise left.
      { Name: 'mystream', RetentionPeriodHours: 48 },
      {
        replayingState: true,
        unsettledProperties: new Set(['RetentionPeriodHours']),
        restoredObservedProperties: { RetentionPeriodHours: 72 },
        // Not read on a replay: the restored record's snapshot is.
        currentRecordObservedProperties: { RetentionPeriodHours: 24 },
      }
    );
    expect(retentionCalls()).toEqual([['increase', 72]]);
  });

  describe('a template-path update finding the retention UNSETTLED (go-to-k/cdkd#5487)', () => {
    /** The live 48 a cut-short raise left, overlaid on the previous side. */
    const LIVE = { Name: 'mystream', RetentionPeriodHours: 48 };
    const unsettled = new Set(['RetentionPeriodHours']);

    it("converges to the current record's pre-deploy reading", async () => {
      await provider.update('L', 'mystream', 'AWS::Kinesis::Stream', RESTORED, LIVE, {
        unsettledProperties: unsettled,
        currentRecordObservedProperties: { RetentionPeriodHours: 24 },
      });
      expect(retentionCalls()).toEqual([['decrease', 24]]);
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('converges to a kept removal value, never the 24-hour default', async () => {
      await provider.update('L', 'mystream', 'AWS::Kinesis::Stream', RESTORED, LIVE, {
        unsettledProperties: unsettled,
        currentRecordObservedProperties: { RetentionPeriodHours: 72 },
        // Read on a replay only.
        restoredObservedProperties: { RetentionPeriodHours: 24 },
      });
      expect(retentionCalls()).toEqual([['increase', 72]]);
    });

    it.each([
      ['no snapshot', undefined],
      ['a snapshot without the hours', { Name: 'mystream' }],
      ['a redacted value', { RetentionPeriodHours: '***' }],
    ])('with %s keeps the live retention and warns', async (_label, observed) => {
      await provider.update('L', 'mystream', 'AWS::Kinesis::Stream', RESTORED, LIVE, {
        unsettledProperties: unsettled,
        currentRecordObservedProperties: observed,
      });
      expect(retentionCalls()).toEqual([]);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringMatching(/declares no RetentionPeriodHours.*stays as it is/)
      );
    });

    it('another unsettled key leaves an undeclared retention alone', async () => {
      await provider.update('L', 'mystream', 'AWS::Kinesis::Stream', RESTORED, LIVE, {
        unsettledProperties: new Set(['MaxRecordSizeInKiB']),
        currentRecordObservedProperties: { RetentionPeriodHours: 24 },
      });
      expect(retentionCalls()).toEqual([]);
    });

    it('a declared retention still wins over the reading', async () => {
      await provider.update(
        'L',
        'mystream',
        'AWS::Kinesis::Stream',
        { Name: 'mystream', RetentionPeriodHours: 96 },
        LIVE,
        {
          unsettledProperties: unsettled,
          currentRecordObservedProperties: { RetentionPeriodHours: 24 },
        }
      );
      expect(retentionCalls()).toEqual([['increase', 96]]);
    });
  });

  it('a rollback whose failed record declares no retention sends nothing and warns nothing', async () => {
    await provider.update('L', 'mystream', 'AWS::Kinesis::Stream', RESTORED, RESTORED, {
      replayingState: true,
      restoredObservedProperties: { RetentionPeriodHours: 48 },
    });
    await provider.update('L', 'mystream', 'AWS::Kinesis::Stream', RESTORED, RESTORED, {
      replayingState: true,
    });
    expect(retentionCalls()).toEqual([]);
    expect(warnSpy).not.toHaveBeenCalled();
  });
});
