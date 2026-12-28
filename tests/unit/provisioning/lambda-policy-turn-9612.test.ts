/**
 * go-to-k/cdkd#9612: Lambda takes one change of a function's resource policy at a time and refuses
 * the others with ResourceConflictException. The fake Lambda here refuses as measured: any policy
 * change sent while another one of the same function is running.
 *
 * The property test is the twin of `specs/tla/throttled-destroy/CdkdThrottledDestroy.tla` with
 * `InLine` (NoThrottledOut: the limit alone never fails a change). Replay a failure with the
 * `{ seed, path, endOnFailure: true }` fast-check prints.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import fc from 'fast-check';
import { ResourceNotFoundException } from '@aws-sdk/client-lambda';

const mocks = vi.hoisted(() => ({ send: vi.fn(), region: 'us-east-1' }));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => {
    // Fixed when the provider is built, as a real client's Region is.
    const region = mocks.region;
    return {
      lambda: {
        send: (command: unknown) => mocks.send(command, region),
        config: { region: () => Promise.resolve(region) },
      },
    };
  },
}));
vi.mock('../../../src/utils/logger.js', () => {
  const logger: Record<string, unknown> = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
  logger['child'] = () => logger;
  return { getLogger: () => logger };
});

import { LambdaPermissionProvider } from '../../../src/provisioning/providers/lambda-permission-provider.js';
import { POLICY_TURN_HOLD_MS } from '../../../src/provisioning/lambda-policy-turn.js';
import {
  disarmInterruptWatchForTests,
  interruptWatchTestSeam,
  isInterruptedWaitError,
} from '../../../src/provisioning/interrupt-watch.js';
import { withDeferredReadinessScope } from '../../../src/provisioning/deferred-readiness.js';
import { isRefusedBeforeApplying } from '../../../src/deployment/prior-attempt-scope.js';
import { getLogger } from '../../../src/utils/logger.js';
import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import { isRetryableTransientError } from '../../../src/deployment/retryable-errors.js';
import { isRetryableDeleteFailure } from '../../../src/deployment/retryable-errors/transient.js';

const TYPE = 'AWS::Lambda::Permission';
const ACCOUNT = '123456789012';
const conflict = (): Error =>
  Object.assign(
    new Error('The function could not be updated due to a concurrent update operation.'),
    { name: 'ResourceConflictException' }
  );

type Spell = (name: string, region: string) => string;
const SPELLINGS: Record<string, Spell> = {
  name: (n) => n,
  'name:alias': (n) => `${n}:live`,
  'name:$LATEST': (n) => `${n}:$LATEST`,
  'partial ARN': (n) => `${ACCOUNT}:function:${n}`,
  'partial ARN:alias': (n) => `${ACCOUNT}:function:${n}:live`,
  'full ARN': (n, r) => `arn:aws:lambda:${r}:${ACCOUNT}:function:${n}`,
  'full ARN:version': (n, r) => `arn:aws:lambda:${r}:${ACCOUNT}:function:${n}:7`,
  'full ARN:alias': (n, r) => `arn:aws:lambda:${r}:${ACCOUNT}:function:${n}:live`,
};
const nameOf = (spelled: string): string => {
  const parts = spelled.split(':');
  const at = parts.indexOf('function');
  return at === -1 ? parts[0]! : parts[at + 1]!;
};

interface Sent {
  op: 'Add' | 'Remove';
  fn: string;
  sid: string;
  at: number;
}
let sent: Sent[];
let refused: number;
let latency: (sid: string) => number;
/** Functions another process is changing. */
let outside: Set<string>;
let answer: (sent: Sent) => Error | 'hang' | undefined;
const running = new Set<string>();

const props = (FunctionName: string): Record<string, unknown> => ({
  FunctionName,
  Action: 'lambda:InvokeFunction',
  Principal: 'apigateway.amazonaws.com',
});
const remove = (provider: LambdaPermissionProvider, sid: string, fn: string) =>
  provider.delete(sid, sid, TYPE, props(fn));
const add = (provider: LambdaPermissionProvider, id: string, fn: string) =>
  provider.create(id, TYPE, props(fn));
/** Observed at once, so a rejection under fake timers is never unhandled. */
const settle = (promises: readonly Promise<unknown>[]) => Promise.allSettled(promises);

beforeEach(() => {
  vi.useFakeTimers();
  mocks.region = 'us-east-1';
  sent = [];
  refused = 0;
  latency = () => 200;
  outside = new Set();
  answer = () => undefined;
  running.clear();
  mocks.send.mockReset();
  mocks.send.mockImplementation(
    async (command: { constructor: { name: string }; input: any }, region: string) => {
      const op = command.constructor.name === 'AddPermissionCommand' ? 'Add' : 'Remove';
      const fn = `${region}/${nameOf(command.input.FunctionName)}`;
      const call: Sent = { op, fn, sid: command.input.StatementId, at: Date.now() };
      sent.push(call);
      const told = answer(call);
      if (told === 'hang') return new Promise(() => undefined);
      if (told !== undefined) throw told;
      if (running.has(fn) || outside.has(fn)) {
        refused += 1;
        throw conflict();
      }
      running.add(fn);
      await new Promise((resolve) => setTimeout(resolve, latency(call.sid)));
      running.delete(fn);
      return {};
    }
  );
});
afterEach(() => {
  disarmInterruptWatchForTests();
  delete interruptWatchTestSeam.commandOwnsInterrupts;
  vi.useRealTimers();
});

describe('policy changes of one Lambda function take turns (#9612)', () => {
  it('30 deletes of one function sent at once: none is refused', async () => {
    const provider = new LambdaPermissionProvider();
    const all = settle(Array.from({ length: 30 }, (_, i) => remove(provider, `S${i}`, 'fn')));
    await vi.advanceTimersByTimeAsync(30 * 200);
    expect((await all).map((r) => r.status)).toEqual(Array(30).fill('fulfilled'));
    expect(refused).toBe(0);
    expect(sent).toHaveLength(30);
  });

  it.each(Object.keys(SPELLINGS))('a function given as %s shares the turn of its bare name', async (as) => {
    const provider = new LambdaPermissionProvider();
    const all = settle([
      remove(provider, 'A', 'fn'),
      add(provider, 'B', SPELLINGS[as]!('fn', 'us-east-1')),
    ]);
    await vi.advanceTimersByTimeAsync(400);
    expect((await all).map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(refused).toBe(0);
    expect(sent.map((s) => s.at - sent[0]!.at)).toEqual([0, 200]);
  });

  it('other functions, and the same name in another Region, stay parallel', async () => {
    const here = new LambdaPermissionProvider();
    mocks.region = 'eu-west-1';
    const there = new LambdaPermissionProvider();
    const all = settle([
      remove(here, 'A', 'fn'),
      remove(here, 'B', 'fn2'),
      remove(there, 'C', 'fn'),
      remove(there, 'D', SPELLINGS['full ARN']!('fn3', 'eu-west-1')),
    ]);
    await vi.advanceTimersByTimeAsync(200);
    await all;
    expect(new Set(sent.map((s) => s.at)).size).toBe(1);
    expect(sent).toHaveLength(4);
  });

  it('two providers of one Region share the turns', async () => {
    const all = settle([
      remove(new LambdaPermissionProvider(), 'A', 'fn'),
      remove(new LambdaPermissionProvider(), 'B', 'fn'),
    ]);
    await vi.advanceTimersByTimeAsync(400);
    await all;
    expect(refused).toBe(0);
  });

  it('an update removes and adds in one turn, with no other change between', async () => {
    const provider = new LambdaPermissionProvider();
    const all = settle([
      provider.update('A', 'OldA', TYPE, props('fn'), props(SPELLINGS['full ARN']!('fn', 'us-east-1'))),
      remove(provider, 'B', 'fn'),
    ]);
    await vi.advanceTimersByTimeAsync(600);
    expect((await all).map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(sent.map((s) => s.op)).toEqual(['Remove', 'Add', 'Remove']);
    expect(refused).toBe(0);
  });

  it('two updates that move statements between the same two functions do not wait for each other', async () => {
    const provider = new LambdaPermissionProvider();
    const all = settle([
      provider.update('A', 'OldA', TYPE, props('g'), props('f')),
      provider.update('B', 'OldB', TYPE, props('f'), props('g')),
    ]);
    await vi.advanceTimersByTimeAsync(800);
    expect((await all).map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(refused).toBe(0);
  });

  it('a change that fails, or finds its statement gone, lets the next one go', async () => {
    const provider = new LambdaPermissionProvider();
    answer = ({ sid }) =>
      sid === 'A'
        ? Object.assign(new Error('denied'), { name: 'AccessDeniedException' })
        : sid === 'B'
          ? new ResourceNotFoundException({ message: 'gone', $metadata: {} })
          : undefined;
    const all = settle(['A', 'B', 'C'].map((sid) => remove(provider, sid, 'fn')));
    await vi.advanceTimersByTimeAsync(200);
    expect((await all).map((r) => r.status)).toEqual(['rejected', 'fulfilled', 'fulfilled']);
    expect(sent).toHaveLength(3);
  });

  it('a call that never answers holds the others for a bounded time', async () => {
    const provider = new LambdaPermissionProvider();
    answer = ({ sid }) => (sid === 'A' ? 'hang' : undefined);
    void remove(provider, 'A', 'fn');
    const next = settle([remove(provider, 'B', 'fn')]);
    await vi.advanceTimersByTimeAsync(POLICY_TURN_HOLD_MS - 1);
    expect(sent.map((s) => s.sid)).toEqual(['A']);
    await vi.advanceTimersByTimeAsync(201);
    expect((await next)[0]!.status).toBe('fulfilled');
  });
});

describe('the wait for a turn against the resource deadline (#9612)', () => {
  const bounded = (op: () => Promise<unknown>, onWarn: () => void, timeoutMs = 1_000) =>
    withResourceDeadline(op, {
      warnAfterMs: 500,
      timeoutMs,
      onWarn,
      onTimeout: () => new Error('timed out'),
    });

  it('100 changes at 0.2 s each neither warn nor time out', async () => {
    const provider = new LambdaPermissionProvider();
    const onWarn = vi.fn();
    const all = settle(
      Array.from({ length: 100 }, (_, i) => bounded(() => remove(provider, `S${i}`, 'fn'), onWarn))
    );
    await vi.advanceTimersByTimeAsync(100 * 200);
    expect((await all).filter((r) => r.status === 'rejected')).toEqual([]);
    expect(onWarn).not.toHaveBeenCalled();
  });

  it('a refused change is not sent again once its deadline cannot cover it', async () => {
    const provider = new LambdaPermissionProvider();
    outside.add('us-east-1/fn');
    const all = settle([bounded(() => remove(provider, 'A', 'fn'), () => undefined)]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await all)[0]!.status).toBe('rejected');
    const before = sent.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent).toHaveLength(before);
  });
});

describe('a conflict with another process (#9612)', () => {
  it('is sent again inside the turn, after a short delay', async () => {
    const provider = new LambdaPermissionProvider();
    outside.add('us-east-1/fn');
    setTimeout(() => outside.clear(), 600);
    const all = settle([remove(provider, 'A', 'fn'), remove(provider, 'B', 'fn')]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await all).map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(sent.filter((s) => s.sid === 'A').length).toBeGreaterThan(1);
    expect(sent.filter((s) => s.sid === 'B')).toHaveLength(1);
  });

  it('that lasts ends as a failure the engine still retries', async () => {
    const provider = new LambdaPermissionProvider();
    outside.add('us-east-1/fn');
    const all = settle([add(provider, 'A', 'fn'), remove(provider, 'B', 'fn')]);
    await vi.advanceTimersByTimeAsync(60_000);
    const [created, deleted] = (await all) as PromiseRejectedResult[];
    expect(isRetryableTransientError(created!.reason, (created!.reason as Error).message)).toBe(true);
    expect(isRetryableDeleteFailure(deleted!.reason)).toBe(true);
    expect(sent).toHaveLength(12);
  });

  it('an existing StatementId, which has the same error name, is not sent again', async () => {
    const provider = new LambdaPermissionProvider();
    answer = () =>
      Object.assign(new Error('The statement id (A) provided already exists.'), {
        name: 'ResourceConflictException',
      });
    const all = settle([add(provider, 'A', 'fn')]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await all)[0]!.status).toBe('rejected');
    expect(sent).toHaveLength(1);
  });
});

it('Ctrl-C stops the changes still in line, and the running one ends (#9612)', async () => {
  interruptWatchTestSeam.commandOwnsInterrupts = () => true;
  interruptWatchTestSeam.forceQuit = () => undefined;
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const provider = new LambdaPermissionProvider();
  latency = () => 1_000;
  const all = settle(['A', 'B', 'C'].map((sid) => remove(provider, sid, 'fn')));
  await vi.advanceTimersByTimeAsync(100);
  process.emit('SIGINT');
  await vi.advanceTimersByTimeAsync(5_000);
  const results = await all;
  expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected', 'rejected']);
  expect(isInterruptedWaitError((results[1] as PromiseRejectedResult).reason)).toBe(true);
  expect(sent).toHaveLength(1);
  delete interruptWatchTestSeam.forceQuit;
  stderr.mockRestore();
});

it('a create that has not waited is sent after a Ctrl-C, as a rollback re-creates (#9612)', async () => {
  interruptWatchTestSeam.commandOwnsInterrupts = () => true;
  interruptWatchTestSeam.forceQuit = () => undefined;
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const provider = new LambdaPermissionProvider();
  const all = settle([remove(provider, 'A', 'fn')]);
  await vi.advanceTimersByTimeAsync(100);
  process.emit('SIGINT');
  await vi.advanceTimersByTimeAsync(100);
  await all;
  const created = settle([add(provider, 'B', 'fn')]);
  await vi.advanceTimersByTimeAsync(200);
  expect((await created)[0]!.status).toBe('fulfilled');
  expect(sent.map((s) => s.op)).toEqual(['Remove', 'Add']);
  delete interruptWatchTestSeam.forceQuit;
  stderr.mockRestore();
});

describe('a stop between the sends of one change (#9612)', () => {
  const stoppable = <T>(id: string, stopped: () => 'sibling-failure' | undefined, op: () => Promise<T>) =>
    withDeferredReadinessScope(
      {
        logicalId: id,
        resourceType: TYPE,
        deferred: new Map(),
        awaitUpstreamReadiness: async () => undefined,
        awaitUpstreamReadinessRaw: async () => undefined,
        awaitDeferredResource: () => undefined,
        stoppedBy: stopped,
      },
      op
    );

  it('a sibling failure stops a create between two resends, and it reads as never applied', async () => {
    const provider = new LambdaPermissionProvider();
    outside.add('us-east-1/fn');
    let stopped: 'sibling-failure' | undefined;
    const all = settle([stoppable('A', () => stopped, () => add(provider, 'A', 'fn'))]);
    await vi.advanceTimersByTimeAsync(10);
    stopped = 'sibling-failure';
    outside.clear();
    await vi.advanceTimersByTimeAsync(10_000);
    const [{ reason }] = (await all) as [PromiseRejectedResult];
    expect(isRefusedBeforeApplying(reason, 'A')).toBe(true);
    expect(isInterruptedWaitError(reason)).toBe(false);
    expect(sent).toHaveLength(1);
  });

  it.each(['sibling-failure', 'Ctrl-C'])(
    'an update whose remove was sent goes on to its add after a %s',
    async (how) => {
      interruptWatchTestSeam.commandOwnsInterrupts = () => true;
      interruptWatchTestSeam.forceQuit = () => undefined;
      const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      const provider = new LambdaPermissionProvider();
      let stopped: 'sibling-failure' | undefined;
      const all = settle([
        stoppable('A', () => stopped, () =>
          provider.update('A', 'OldA', TYPE, props('fn'), props('fn'))
        ),
      ]);
      await vi.advanceTimersByTimeAsync(100);
      if (how === 'Ctrl-C') process.emit('SIGINT');
      else stopped = 'sibling-failure';
      outside.add('us-east-1/fn');
      setTimeout(() => outside.clear(), 500);
      await vi.advanceTimersByTimeAsync(10_000);
      expect((await all)[0]!.status).toBe('fulfilled');
      expect(sent.filter((s) => s.op === 'Add').length).toBeGreaterThan(1);
      delete interruptWatchTestSeam.forceQuit;
      stderr.mockRestore();
    }
  );

  it('each resend is named in a debug line, without the function name', async () => {
    const provider = new LambdaPermissionProvider();
    outside.add('us-east-1/hidden-fn');
    setTimeout(() => outside.clear(), 100);
    const debug = vi.mocked(getLogger().debug);
    debug.mockClear();
    const all = settle([remove(provider, 'A', 'hidden-fn')]);
    await vi.advanceTimersByTimeAsync(5_000);
    await all;
    const lines = debug.mock.calls.map(String).filter((l) => l.includes('Resending'));
    expect(lines).toHaveLength(sent.length - 1);
    expect(lines[0]).toContain('Resending the policy change of A in ');
    expect(lines.join()).not.toContain('hidden-fn');
  });
});

describe('policy changes over random overlaps (#9612)', () => {
  const op = fc.record({
    kind: fc.constantFrom('create' as const, 'update' as const, 'delete' as const),
    fn: fc.constantFrom('fn', 'fn-2', 'other'),
    from: fc.constantFrom('fn', 'fn-2', 'other'),
    region: fc.constantFrom('us-east-1', 'eu-west-1'),
    spelled: fc.constantFrom(...Object.values(SPELLINGS)),
    wasSpelled: fc.constantFrom(...Object.values(SPELLINGS)),
    startAt: fc.integer({ min: 0, max: 1_000 }),
  });

  it('never sends two changes of one function at once, and ends them all', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(op, { minLength: 2, maxLength: 12 }),
        fc.array(fc.integer({ min: 1, max: 900 }), { minLength: 1, maxLength: 5 }),
        async (ops, latencies) => {
          let sends = 0;
          latency = () => latencies[sends++ % latencies.length]!;
          sent = [];
          refused = 0;
          const providers = Object.fromEntries(
            ['us-east-1', 'eu-west-1'].map((region) => {
              mocks.region = region;
              return [region, new LambdaPermissionProvider()];
            })
          );
          const all = settle(
            ops.map(async ({ kind, fn, from, region, spelled, wasSpelled, startAt }, i) => {
              await new Promise((resolve) => setTimeout(resolve, startAt));
              const provider = providers[region]!;
              const target = spelled(fn, region);
              if (kind === 'create') return add(provider, `P${i}`, target);
              if (kind === 'delete') return remove(provider, `P${i}`, target);
              return provider.update(`P${i}`, `P${i}`, TYPE, props(target), props(wasSpelled(from, region)));
            })
          );
          await vi.advanceTimersByTimeAsync(60_000);
          expect((await all).filter((r) => r.status === 'rejected')).toEqual([]);
          expect(refused).toBe(0);
        }
      ),
      { numRuns: 80 }
    );
  }, 60_000);
});
