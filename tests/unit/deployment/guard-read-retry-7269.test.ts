/**
 * go-to-k/cdkd#7269: `withGuardReadRetry`, the one throttle retry of every
 * AWS read a pre-flight guard bases a verdict on. Throttle-only, bounded, no
 * extra call when nothing is throttled, cut short by the caller's deadline
 * and by Ctrl-C. Each guard's own wiring is pinned in
 * `guard-read-throttle-invariant-7269.test.ts`.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

/** Every line any logger prints in this file (the retry line is a `debug`). */
const printed = vi.hoisted(() => ({ lines: [] as string[] }));
vi.mock('../../../src/utils/logger.js', () => {
  const record = (...args: unknown[]): void => {
    printed.lines.push(args.map(String).join(' '));
  };
  const logger: Record<string, unknown> = {};
  for (const level of ['debug', 'info', 'warn', 'error', 'setLevel']) logger[level] = record;
  logger['child'] = () => logger;
  logger['getLevel'] = () => 'debug';
  return { getLogger: () => logger };
});
import { markNonRetryable } from '../../../src/deployment/retryable-errors/marks.js';
import {
  boundedReadRetry,
  GUARD_READ_MAX_THROTTLE_RETRIES,
  guardReadRetryDelays,
  withGuardReadRetry,
} from '../../../src/deployment/guard-read-retry.js';
import { substituteMarkedNoEchoLeaves } from '../../../src/deployment/rollback-executor/replay-noecho.js';
import { recheckMismatchedFailedCreate } from '../../../src/deployment/rollback-executor/plan.js';
import { applySuccessRule } from '../../../src/deployment/rollback-executor/journaled-orphans/success-rule.js';
import {
  disarmInterruptWatchForTests,
  interruptWatchTestSeam,
  isInterruptedWaitError,
} from '../../../src/provisioning/interrupt-watch.js';

const throttle = (): Error =>
  Object.assign(new Error('Rate exceeded'), {
    name: 'ThrottlingException',
    $metadata: { httpStatusCode: 400 },
  });

describe('withGuardReadRetry (#7269)', () => {
  let slept: number[];
  beforeEach(() => {
    printed.lines.length = 0;
    slept = [];
    guardReadRetryDelays.sleep = async (ms) => {
      slept.push(ms);
    };
  });
  afterEach(() => {
    delete guardReadRetryDelays.sleep;
  });

  it('a remembered throttle marked non-retryable does not spend the bound of the reads after it', async () => {
    const retry = boundedReadRetry(1);
    const remembered = markNonRetryable(new Error('journal', { cause: throttle() }));
    await expect(retry(async () => Promise.reject(remembered), 'A')).rejects.toBe(remembered);
    const read = vi.fn(async () => 'answer').mockRejectedValueOnce(throttle());
    await expect(retry(read, 'B')).resolves.toBe('answer');
  });

  it('makes exactly one call when nothing is throttled', async () => {
    const read = vi.fn(async () => 'answer');
    await expect(withGuardReadRetry(read, 'A')).resolves.toBe('answer');
    expect(read).toHaveBeenCalledTimes(1);
    expect(slept).toEqual([]);
  });

  it('retries a throttle on the describe-type schedule, then gives up with the throttle', async () => {
    const error = throttle();
    const read = vi.fn(async () => {
      throw error;
    });
    await expect(withGuardReadRetry(read, 'A')).rejects.toBe(error);
    expect(read).toHaveBeenCalledTimes(GUARD_READ_MAX_THROTTLE_RETRIES + 1);
    // 1s -> 2s -> 4s -> 8s, in withRetry's 1s steps.
    expect(slept.reduce((a, b) => a + b, 0)).toBe(15_000);
  });

  it.each([
    ['a 429', Object.assign(new Error('Too Many Requests'), { $metadata: { httpStatusCode: 429 } })],
    ['S3 SlowDown', Object.assign(new Error('slow down'), { name: 'SlowDown', $metadata: { httpStatusCode: 503 } })],
  ])('retries %s', async (_label, error) => {
    const read = vi.fn().mockRejectedValueOnce(error).mockResolvedValueOnce('answer');
    await expect(withGuardReadRetry(read, 'A')).resolves.toBe('answer');
    expect(read).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['access denied', Object.assign(new Error('denied'), { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } })],
    ['not found', Object.assign(new Error('nope'), { name: 'ResourceNotFoundException', $metadata: { httpStatusCode: 400 } })],
    ['a 500', Object.assign(new Error('internal'), { name: 'InternalFailure', $metadata: { httpStatusCode: 500 } })],
    ['a network error', Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })],
    ['a "Rate exceeded" message under a generic name', new Error('Rate exceeded')],
  ])('rethrows %s at once, with no retry', async (_label, error) => {
    const read = vi.fn(async () => {
      throw error;
    });
    await expect(withGuardReadRetry(read, 'A')).rejects.toBe(error);
    expect(read).toHaveBeenCalledTimes(1);
    expect(slept).toEqual([]);
  });

  it('makes no further attempt once the caller stopped waiting (signal aborted)', async () => {
    const done = new AbortController();
    const read = vi.fn(async () => {
      done.abort();
      throw throttle();
    });
    await expect(withGuardReadRetry(read, 'A', { signal: done.signal })).rejects.toMatchObject({
      name: 'ThrottlingException',
    });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('the default backoff sleep ends at once when the signal aborts', async () => {
    delete guardReadRetryDelays.sleep;
    const done = new AbortController();
    const read = vi.fn(async () => {
      throw throttle();
    });
    const started = Date.now();
    const pending = withGuardReadRetry(read, 'A', { signal: done.signal });
    setTimeout(() => done.abort(), 20);
    await expect(pending).rejects.toMatchObject({ name: 'ThrottlingException' });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('prints a retry line, and none at all when silent', async () => {
    const throttledOnce = () => vi.fn().mockRejectedValueOnce(throttle()).mockResolvedValueOnce('ok');
    await withGuardReadRetry(throttledOnce(), 'A');
    expect(printed.lines.filter((l) => l.includes('Retrying'))).toHaveLength(1);
    printed.lines.length = 0;
    await withGuardReadRetry(throttledOnce(), 'A', { silent: true });
    expect(printed.lines).toEqual([]);
  });

  it('the NoEcho rollback readback retries silently: its error could echo the value', async () => {
    const record = {
      physicalId: 'db',
      resourceType: 'AWS::RDS::DBCluster',
      properties: { MasterUserPassword: '***' },
      attributes: {},
      dependencies: [],
      provisionedBy: 'sdk',
      noEchoLeaves: [['MasterUserPassword']],
    } as never;
    const readCurrentState = vi
      .fn()
      .mockRejectedValueOnce(throttle())
      .mockResolvedValueOnce({ MasterUserPassword: 'live-value' });
    const out = await substituteMarkedNoEchoLeaves({
      desired: { MasterUserPassword: '***' },
      baseline: record,
      live: record,
      logicalId: 'Db',
      ctx: {
        region: 'us-east-1',
        providerRegistry: { getProviderFor: () => ({ provider: { readCurrentState } }) },
      } as never,
      secrets: new Map(),
      routedVia: ['sdk'],
      stackName: 'App',
    });
    expect(out.desired?.['MasterUserPassword']).toBe('live-value');
    expect(readCurrentState).toHaveBeenCalledTimes(2);
    expect(printed.lines.filter((l) => l.includes('Retrying'))).toEqual([]);
  });

  // #3869: these sites name a failed read by its class only, so their retry
  // prints no line either.
  it('the kept-orphan identity re-checks retry silently', async () => {
    const orphan = () =>
      ({
        logicalId: 'Orphan',
        changeType: 'CREATE',
        resourceType: 'AWS::Kinesis::Stream',
        physicalId: 'orphan-stream',
        provisionedBy: 'sdk',
        physicalIdRecoveredFromError: true,
        deletionPolicy: 'Delete',
        createdResourceIdentity: 'created-token',
      }) as never;
    const record = {
      physicalId: 'orphan-stream-b',
      resourceType: 'AWS::Kinesis::Stream',
      provisionedBy: 'sdk',
      properties: {},
    } as never;
    const ctx = (isSameResource: unknown) =>
      ({
        region: 'us-east-1',
        providerRegistry: {
          getProviderFor: () => ({ provider: { isSameResource }, provisionedBy: 'sdk' }),
          getProvider: () => ({ isSameResource }),
        },
      }) as never;
    const once = (answer: string) =>
      vi.fn().mockRejectedValueOnce(throttle()).mockResolvedValueOnce(answer);
    const recheck = once('different');
    await recheckMismatchedFailedCreate(orphan(), 'skip-failed-mismatch', { Orphan: record }, [], ctx(recheck));
    const settle = once('same');
    await applySuccessRule(
      { segments: [{ ops: [orphan()] }] } as never,
      { Orphan: record },
      new Set(),
      async () => undefined,
      'App',
      { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
      undefined,
      ctx(settle)
    );
    expect(recheck).toHaveBeenCalledTimes(2);
    expect(settle).toHaveBeenCalledTimes(2);
    expect(printed.lines.filter((l) => l.includes('Retrying'))).toEqual([]);
  });

  describe('Ctrl-C', () => {
    let baseline: readonly unknown[] = [];
    beforeEach(() => {
      disarmInterruptWatchForTests();
      interruptWatchTestSeam.commandOwnsInterrupts = () => true;
      interruptWatchTestSeam.forceQuit = () => undefined;
      baseline = process.listeners('SIGINT');
    });
    afterEach(() => {
      disarmInterruptWatchForTests();
      delete interruptWatchTestSeam.commandOwnsInterrupts;
      delete interruptWatchTestSeam.forceQuit;
    });

    it('aborts the throttle backoff with the interrupt error', async () => {
      const read = vi.fn(async () => {
        // The Ctrl-C lands while the read is in flight.
        for (const listener of process.listeners('SIGINT').filter((l) => !baseline.includes(l))) {
          (listener as unknown as () => void)();
        }
        throw throttle();
      });
      const error = await withGuardReadRetry(read, 'A').catch((e: unknown) => e);
      expect(isInterruptedWaitError(error)).toBe(true);
      expect(read).toHaveBeenCalledTimes(1);
    });
  });
});
