/**
 * go-to-k/cdkd#8063: Cloud Control handler verdicts on a resource that has
 * not settled yet.
 *
 * - Every `HandlerErrorCode` the SDK knows is classified as settling or final
 *   (a member AWS adds fails here until it is).
 * - A DELETE the handler accepted and then stopped waiting for (`NotStabilized`,
 *   "Exceeded attempts to wait", measured on `AWS::VpcLattice::TargetGroup`)
 *   is sent again, for ANY type, up to a bound; a Ctrl-C ends the waits.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { HandlerErrorCode } from '@aws-sdk/client-cloudcontrol';
import fc from 'fast-check';

const mockCloudControlSend = vi.fn();
const mockLoggerInfo = vi.fn();

vi.mock('@aws-sdk/client-vpc-lattice', () => ({
  VPCLatticeClient: class {
    send = async () => ({ items: [] });
    destroy(): void {}
  },
  ListTargetsCommand: class {},
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: {
      send: mockCloudControlSend,
      config: { region: () => Promise.resolve('us-east-1') },
    },
    cloudFormation: { send: vi.fn(() => Promise.reject(new Error('no schema in this test'))) },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => {
    const child = {
      debug: vi.fn(),
      info: mockLoggerInfo,
      warn: vi.fn(),
      error: vi.fn(),
      child: vi.fn(() => child),
    };
    return { child: () => child, debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  },
}));

import { resetUnsettledDeleteBudgetsForTests } from '../../../src/provisioning/cloud-control/handler-settle.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { isRetryableTransientError, retryClassificationText } from '../../../src/deployment/retryable-errors.js';
import {
  FINAL_HANDLER_ERROR_CODES,
  SETTLING_HANDLER_ERROR_CODES,
  UNSETTLED_DELETE_DELAY_MS,
  UNSETTLED_DELETE_RESENDS,
  UNSETTLED_DELETE_WINDOW_MS,
  takeUnsettledDeleteResend,
} from '../../../src/provisioning/cloud-control/handler-settle.js';
import {
  disarmInterruptWatchForTests,
  interruptWatchTestSeam,
  resetInterruptWatchLatch,
} from '../../../src/provisioning/interrupt-watch.js';

// Copied from the live run (us-east-1, 2026-12-11).
const UNSETTLED = { code: 'NotStabilized', message: 'Exceeded attempts to wait' };

type Verdict = 'SUCCESS' | { code: string; message: string };

/** Each DeleteResource answered by the next verdict (the last one repeats). */
function scriptDeletes(verdicts: Verdict[]): { sends: () => number } {
  let sends = 0;
  mockCloudControlSend.mockImplementation(
    (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
      const kind = command.constructor.name;
      if (kind === 'DeleteResourceCommand') {
        sends++;
        return Promise.resolve({ ProgressEvent: { RequestToken: `d-${sends}`, OperationStatus: 'IN_PROGRESS' } });
      }
      if (kind === 'GetResourceRequestStatusCommand') {
        const n = Number(String(command.input['RequestToken']).slice(2));
        const v = verdicts[Math.min(n, verdicts.length) - 1]!;
        return Promise.resolve({
          ProgressEvent:
            v === 'SUCCESS'
              ? { Operation: 'DELETE', OperationStatus: 'SUCCESS' }
              : { Operation: 'DELETE', OperationStatus: 'FAILED', ErrorCode: v.code, StatusMessage: v.message },
        });
      }
      return Promise.resolve({});
    }
  );
  return { sends: () => sends };
}

const resendLines = (): number =>
  mockLoggerInfo.mock.calls.filter((c) => String(c[0]).includes('sending it again')).length;

describe('handler error codes are classified (#8063)', () => {
  it('every HandlerErrorCode is settling or final, never both', () => {
    const all = Object.values(HandlerErrorCode).sort();
    const settling = all.filter((c) => SETTLING_HANDLER_ERROR_CODES.has(c));
    const final = all.filter((c) => FINAL_HANDLER_ERROR_CODES.has(c));
    expect([...settling, ...final].sort()).toEqual(all);
    expect(settling.filter((c) => FINAL_HANDLER_ERROR_CODES.has(c))).toEqual([]);
    // Nothing classified that the enum lacks (a typo never matches a code).
    expect([...SETTLING_HANDLER_ERROR_CODES, ...FINAL_HANDLER_ERROR_CODES].sort()).toEqual(all);
  });
});

describe('a Cloud Control DELETE the handler stopped waiting for (#8063)', () => {
  let provider: CloudControlProvider;
  let slept: number;

  beforeEach(() => {
    vi.clearAllMocks();
    resetUnsettledDeleteBudgetsForTests();
    disarmInterruptWatchForTests();
    resetInterruptWatchLatch();
    provider = new CloudControlProvider();
    slept = 0;
    vi.spyOn(provider, 'sleep').mockImplementation((ms: number) => {
      slept += ms;
      return Promise.resolve();
    });
  });
  afterEach(() => {
    delete interruptWatchTestSeam.commandOwnsInterrupts;
    disarmInterruptWatchForTests();
    resetInterruptWatchLatch();
  });

  // Any type: the mechanism is the handler's verdict, not the type.
  it.each(['AWS::VpcLattice::TargetGroup', 'AWS::VpcLattice::Service', 'AWS::Some::Other'])(
    '%s: sent again until it settles',
    async (type) => {
      const cc = scriptDeletes([UNSETTLED, UNSETTLED, 'SUCCESS']);
      await provider.delete('Res', 'arn:aws:example:us-east-1:123456789012:thing/x', type);
      expect(cc.sends()).toBe(3);
      expect(resendLines()).toBe(2);
      expect(slept).toBeGreaterThanOrEqual(2 * UNSETTLED_DELETE_DELAY_MS);
    }
  );

  it('no re-send once the window since the first NotStabilized has passed', async () => {
    const cc = scriptDeletes([UNSETTLED]);
    let clock = 1_000_000;
    const now = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    vi.spyOn(provider, 'sleep').mockImplementation(() => {
      // The re-send's wait (ten one-second slices) plus the handler's own
      // wait carry the clock past the window, as a slow type's would.
      clock += UNSETTLED_DELETE_WINDOW_MS / 10;
      return Promise.resolve();
    });
    try {
      await expect(provider.delete('Res', 'tg-1', 'AWS::VpcLattice::TargetGroup')).rejects.toThrow(
        /Exceeded attempts to wait/
      );
    } finally {
      now.mockRestore();
    }
    expect(cc.sends()).toBe(2);
  });

  // No outer loop nests the window: the engine, destroy and rollback delete
  // retries all gate on isRetryableTransientError, which must not retry the
  // NotStabilized verdict delete() surfaces.
  it('the surfaced NotStabilized delete is not retryable by the outer delete retries', async () => {
    scriptDeletes([UNSETTLED]);
    const error = await provider.delete('Res', 'tg-1', 'AWS::VpcLattice::TargetGroup').then(
      () => undefined,
      (e: unknown) => e
    );
    expect(error).toBeInstanceOf(Error);
    expect(isRetryableTransientError(error, retryClassificationText(error))).toBe(false);
  });

  // An outer retry of delete() (engine, destroy, rollback, remnant cleanup)
  // shares the resource's budget, so the window never nests.
  it('a second delete() of the same resource re-sends nothing more', async () => {
    const cc = scriptDeletes([UNSETTLED]);
    const del = (): Promise<unknown> =>
      provider.delete('Res', 'tg-1', 'AWS::VpcLattice::TargetGroup').then(
        () => 'ok',
        () => 'failed'
      );
    expect(await del()).toBe('failed');
    expect(cc.sends()).toBe(UNSETTLED_DELETE_RESENDS + 1);
    expect(await del()).toBe('failed');
    expect(await del()).toBe('failed');
    // Worst case over any number of outer retries: one send per call plus one budget.
    expect(cc.sends()).toBe(UNSETTLED_DELETE_RESENDS + 3);
  });

  // The idle reset of a budget never extends one call: verdicts far apart
  // still stop at the per-call count.
  it('one delete() stops at its re-send count even when the budget resets', async () => {
    const cc = scriptDeletes([UNSETTLED]);
    let clock = 1_000_000;
    const now = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    vi.spyOn(provider, 'sleep').mockImplementation(() => {
      clock += UNSETTLED_DELETE_WINDOW_MS;
      return Promise.resolve();
    });
    try {
      await expect(provider.delete('Res', 'tg-1', 'AWS::VpcLattice::TargetGroup')).rejects.toThrow(
        /Exceeded attempts to wait/
      );
    } finally {
      now.mockRestore();
    }
    expect(cc.sends()).toBe(UNSETTLED_DELETE_RESENDS + 1);
  });

  // A resource seen gone forgets its budget: a later copy under the same
  // name (a replacement, a re-created remnant) gets its own re-sends.
  it('a delete that succeeds clears the budget for a later copy of the same id', async () => {
    let cc = scriptDeletes([UNSETTLED]);
    await provider.delete('Res', 'tg-1', 'AWS::VpcLattice::TargetGroup').catch(() => undefined);
    expect(cc.sends()).toBe(UNSETTLED_DELETE_RESENDS + 1);
    cc = scriptDeletes(['SUCCESS']);
    await provider.delete('Res', 'tg-1', 'AWS::VpcLattice::TargetGroup');
    cc = scriptDeletes([UNSETTLED, UNSETTLED, 'SUCCESS']);
    await provider.delete('Res', 'tg-1', 'AWS::VpcLattice::TargetGroup');
    expect(cc.sends()).toBe(3);
  });

  it('the budget is per region: one name in two regions does not share it', () => {
    for (let i = 0; i < UNSETTLED_DELETE_RESENDS; i++) {
      expect(takeUnsettledDeleteResend('AWS::X::Y', 'name', 'us-east-1')).toBe(true);
    }
    expect(takeUnsettledDeleteResend('AWS::X::Y', 'name', 'us-east-1')).toBe(false);
    expect(takeUnsettledDeleteResend('AWS::X::Y', 'name', 'ap-northeast-1')).toBe(true);
  });

  // The region read runs inside the delete's catch: its failure must never
  // replace the handler verdict the catch holds.
  it('an unreadable client region means no re-send, and the NotStabilized verdict surfaces', async () => {
    const cc = scriptDeletes([UNSETTLED]);
    const client = (provider as unknown as { cloudControlClient: { config: { region: () => Promise<string> } } })
      .cloudControlClient;
    const original = client.config.region;
    client.config.region = () => Promise.reject(new Error('region provider exploded'));
    try {
      await expect(provider.delete('Res', 'tg-1', 'AWS::VpcLattice::TargetGroup')).rejects.toThrow(
        /Exceeded attempts to wait/
      );
    } finally {
      client.config.region = original;
    }
    expect(cc.sends()).toBe(1);
  });

  it('a re-sent delete that finds it gone is a success', async () => {
    const cc = scriptDeletes([UNSETTLED, { code: 'NotFound', message: 'not found' }]);
    await provider.delete('Res', 'tg-1', 'AWS::VpcLattice::TargetGroup');
    expect(cc.sends()).toBe(2);
  });

  it('bounded: the last NotStabilized surfaces after the re-sends', async () => {
    const cc = scriptDeletes([UNSETTLED]);
    await expect(provider.delete('Res', 'tg-1', 'AWS::VpcLattice::TargetGroup')).rejects.toThrow(
      /Exceeded attempts to wait/
    );
    expect(cc.sends()).toBe(UNSETTLED_DELETE_RESENDS + 1);
  });

  it.each(['InvalidRequest', 'ResourceConflict', 'GeneralServiceException', 'AccessDenied'])(
    'another handler code (%s) is not re-sent by the delete',
    async (code) => {
      const cc = scriptDeletes([{ code, message: 'refused' }]);
      await expect(provider.delete('Res', 'tg-1', 'AWS::VpcLattice::TargetGroup')).rejects.toThrow();
      expect(cc.sends()).toBe(1);
    }
  );

  it('a Ctrl-C during the wait stops the re-sends', async () => {
    interruptWatchTestSeam.commandOwnsInterrupts = () => true;
    const cc = scriptDeletes([UNSETTLED]);
    let pressed = false;
    let afterPress = 0;
    vi.spyOn(provider, 'sleep').mockImplementation(() => {
      if (pressed) afterPress++;
      if (!pressed && resendLines() === 1) {
        pressed = true;
        process.emit('SIGINT');
      }
      return Promise.resolve();
    });
    await expect(provider.delete('Res', 'tg-1', 'AWS::VpcLattice::TargetGroup')).rejects.toThrow(
      /Exceeded attempts to wait/
    );
    expect(cc.sends()).toBe(1);
    // The wait ends at the next one-second slice, not after the whole delay.
    expect(afterPress).toBe(0);
  });

  // Property twin of specs/tla/cc-delete-settle/CdkdCcDeleteSettle.tla:149
  // (NoFailedAcceptedDelete): a delete the service completes within the
  // re-sends is never reported failed; past them, the last verdict surfaces.
  it('property: a delete that settles within the re-sends always succeeds', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 0, max: UNSETTLED_DELETE_RESENDS + 2 }), async (unsettled) => {
        vi.clearAllMocks();
        resetUnsettledDeleteBudgetsForTests();
        const cc = scriptDeletes([...Array.from({ length: unsettled }, () => UNSETTLED), 'SUCCESS']);
        const outcome = await provider
          .delete('Res', 'tg-1', 'AWS::VpcLattice::TargetGroup')
          .then(() => 'ok', () => 'failed');
        expect(outcome).toBe(unsettled <= UNSETTLED_DELETE_RESENDS ? 'ok' : 'failed');
        expect(cc.sends()).toBe(Math.min(unsettled, UNSETTLED_DELETE_RESENDS) + 1);
      }),
      { numRuns: 40 }
    );
  });
});
