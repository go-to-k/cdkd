/**
 * go-to-k/cdkd#8837 round 1: the wait for a Pending Lambda function is SHARED
 * by every resource naming it, so the deadline of the resource that started it
 * must not end it: it runs outside that deadline, and each waiter stops at its
 * own. The real `resource-deadline.ts` runs here (no mock of it).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

const waiter = vi.hoisted(() => ({
  calls: [] as { signalAborted: () => boolean; ownDeadline: boolean; abortedByCaller: () => boolean }[],
  durationMs: 5_000,
  watches: [] as { interrupted: boolean; disposed: boolean }[],
}));

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});

vi.mock('../../../src/provisioning/providers/custom-resource/lambda-waiter.js', async () => {
  const deadline = await import('../../../src/deployment/resource-deadline.js');
  return {
    waitForLambdaFunctionActive: vi.fn(async (_client: unknown, _arn: string, abort?: AbortSignal) => {
      // What the shared waiter sees of a deadline: none, since it runs
      // outside the starter's.
      const signal = deadline.enclosingDeadlineSignal();
      waiter.calls.push({
        signalAborted: () => signal?.aborted ?? false,
        ownDeadline: signal !== undefined,
        abortedByCaller: () => abort?.aborted ?? false,
      });
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, waiter.durationMs);
        abort?.addEventListener('abort', () => {
          clearTimeout(t);
          reject(new Error('aborted'));
        });
      });
    }),
  };
});

vi.mock('../../../src/provisioning/interrupt-watch.js', () => ({
  // A Ctrl-C reaches only the watches still live, as in the real module.
  startInterruptWatch: () => {
    const state = { interrupted: false, disposed: false };
    waiter.watches.push(state);
    return {
      isInterrupted: () => state.interrupted,
      onInterrupted: () => new Error('interrupted'),
      dispose: () => {
        state.disposed = true;
      },
    };
  },
}));

import {
  awaitPendingLambdaFunctionsReferencedBy,
  notePendingLambdaFunction,
  resetPendingLambdaFunctionsForTest,
} from '../../../src/provisioning/lambda-pending-functions.js';
import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';

const NAME = 'vpc-fn';
const ARN = `arn:aws:lambda:us-east-1:123456789012:function:${NAME}`;
const VERSION = 'AWS::Lambda::Version';

const opts = (timeoutMs: number) => ({
  warnAfterMs: 100,
  timeoutMs,
  onTimeout: () => new Error(`deadline ${timeoutMs} fired`),
});

describe('the shared Pending-function wait under per-resource deadlines (#8837)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    waiter.calls.length = 0;
    waiter.durationMs = 5_000;
    waiter.watches.length = 0;
    resetPendingLambdaFunctionsForTest();
    notePendingLambdaFunction({} as never, 'Fn', NAME, ARN);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("the starter's deadline does not end the wait another resource still awaits", async () => {
    let starterInner!: Promise<void>;
    const starter = withResourceDeadline(() => {
      starterInner = awaitPendingLambdaFunctionsReferencedBy('A', VERSION, { FunctionName: NAME });
      return starterInner;
    }, opts(1_000));
    const starterSettled = starter.then(
      () => 'ok',
      (e: unknown) => (e as Error).message
    );
    await vi.advanceTimersByTimeAsync(10);
    const second = withResourceDeadline(
      () => awaitPendingLambdaFunctionsReferencedBy('B', VERSION, { FunctionName: NAME }),
      opts(60_000)
    );
    const secondSettled = second.then(
      () => 'ok',
      (e: unknown) => (e as Error).message
    );
    await vi.advanceTimersByTimeAsync(2_000);
    // A's deadline fired, and A stopped at it without its call.
    expect(await starterSettled).toBe('deadline 1000 fired');
    await expect(starterInner).rejects.toThrow('the call was not sent');
    // One wait, started outside A's deadline: it saw no deadline signal.
    expect(waiter.calls).toHaveLength(1);
    expect(waiter.calls[0]!.ownDeadline).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    // B waited for the function to turn Active, within its own deadline.
    expect(await secondSettled).toBe('ok');
    expect(waiter.calls).toHaveLength(1);
  });

  it("a waiter stops at its own deadline while the shared wait goes on", async () => {
    waiter.durationMs = 30_000;
    let inner!: Promise<void>;
    const outer = withResourceDeadline(() => {
      inner = awaitPendingLambdaFunctionsReferencedBy('A', VERSION, { FunctionName: NAME });
      return inner;
    }, opts(2_000));
    const innerSettled = (async () => {
      await vi.advanceTimersByTimeAsync(0);
      return inner.then(
        () => 'ok',
        (e: unknown) => (e as Error).message
      );
    })();
    const outerSettled = outer.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(3_000);
    await outerSettled;
    // A returned at its deadline (2 s), long before the 30 s wait ended.
    expect(await innerSettled).toMatch(/the call was not sent/);
    await vi.advanceTimersByTimeAsync(40_000);
  });

  it('a Ctrl-C after the starter stopped at its deadline still ends the shared wait', async () => {
    waiter.durationMs = 30_000;
    const outer = withResourceDeadline(
      () => awaitPendingLambdaFunctionsReferencedBy('A', VERSION, { FunctionName: NAME }),
      opts(2_000)
    ).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(3_000);
    await outer;
    // The starter's own watch is gone with it; the shared wait's is live.
    for (const w of waiter.watches) if (!w.disposed) w.interrupted = true;
    await vi.advanceTimersByTimeAsync(1_500);
    expect(waiter.calls).toHaveLength(1);
    expect(waiter.calls[0]!.abortedByCaller()).toBe(true);
    await vi.advanceTimersByTimeAsync(40_000);
  });
});
