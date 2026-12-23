/**
 * go-to-k/cdkd#9005: AWS PCS makes one cluster at a time per account and
 * Region, and its handler reports the refusal of the second as InternalFailure,
 * after which cdkd never re-sends. The second create waits instead. The fake AWS here
 * refuses as measured: a create sent while another one is CREATING fails.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const mocks = vi.hoisted(() => ({ send: vi.fn(), info: vi.fn(), region: '' }));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: {
      send: mocks.send,
      config: { region: () => Promise.resolve(mocks.region) },
    },
    cloudFormation: { send: vi.fn(async () => ({})) },
  }),
}));
vi.mock('../../../src/utils/logger.js', () => {
  const child = {
    debug: vi.fn(),
    info: (...args: unknown[]) => mocks.info(...args),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => child,
  };
  return { getLogger: () => child };
});

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { withDeferredReadinessScope } from '../../../src/provisioning/deferred-readiness.js';
import {
  isRefusedBeforeApplying,
  priorAttemptLookup,
  withPriorAttempts,
} from '../../../src/deployment/prior-attempt-scope.js';
import {
  outsideEnclosingDeadlines,
  withResourceDeadline,
} from '../../../src/deployment/resource-deadline.js';
import { isRetryableTransientError } from '../../../src/deployment/retryable-errors.js';
import { isInterruptedWaitError } from '../../../src/provisioning/interrupt-watch.js';

const PCS = 'AWS::PCS::Cluster';
const MINUTE = 60_000;

interface Cluster {
  name: string;
  region: string;
  status: 'CREATING' | 'ACTIVE' | 'CREATE_FAILED';
}
let region = 0;
let clusters: Cluster[];
let createMs: number;
let failing: Set<string>;
let listError: Error | undefined;
let sentAt: Record<string, number>;

const creating = (region: string) =>
  clusters.find((c) => c.region === region && c.status === 'CREATING');
const names = (command: string) =>
  mocks.send.mock.calls.filter(([c]) => c.constructor.name === command);

function start(name: string, region = mocks.region): Cluster {
  const cluster: Cluster = { name, region, status: 'CREATING' };
  clusters.push(cluster);
  setTimeout(() => {
    cluster.status = failing.has(name) ? 'CREATE_FAILED' : 'ACTIVE';
  }, createMs);
  return cluster;
}

beforeEach(() => {
  vi.useFakeTimers();
  // The line outlives a test that hangs, so each test stands in its own.
  mocks.region = `us-west-${++region}`;
  mocks.info.mockReset();
  mocks.send.mockReset();
  clusters = [];
  createMs = 6 * MINUTE;
  failing = new Set();
  listError = undefined;
  sentAt = {};
  const requests = new Map<string, Cluster | undefined>();
  mocks.send.mockImplementation(async (command: { constructor: { name: string }; input: any }) => {
    const region = mocks.region;
    switch (command.constructor.name) {
      case 'CreateResourceCommand': {
        const { Name } = JSON.parse(command.input.DesiredState) as { Name: string };
        sentAt[Name] = Date.now();
        const refused = command.input.TypeName === PCS && creating(region) !== undefined;
        requests.set(Name, refused ? undefined : start(Name));
        return { ProgressEvent: { RequestToken: Name } };
      }
      case 'GetResourceRequestStatusCommand': {
        const token = command.input.RequestToken as string;
        const cluster = requests.get(token);
        if (cluster === undefined || cluster.status === 'CREATE_FAILED') {
          return {
            ProgressEvent: {
              OperationStatus: 'FAILED',
              ErrorCode: 'InternalFailure',
              StatusMessage: 'Resource Handler Internal Failure',
            },
          };
        }
        return {
          ProgressEvent: {
            OperationStatus: cluster.status === 'ACTIVE' ? 'SUCCESS' : 'IN_PROGRESS',
            Identifier: cluster.name,
          },
        };
      }
      case 'ListResourcesCommand':
        if (listError !== undefined) throw listError;
        return {
          ResourceDescriptions: clusters
            .filter((c) => c.region === region)
            .map((c) => ({ Identifier: c.name, Properties: JSON.stringify({ Status: c.status }) })),
        };
      default:
        return {};
    }
  });
});
afterEach(() => vi.useRealTimers());

const create = (name: string, type = PCS) =>
  new CloudControlProvider().create(name, type, { Name: name });

/** Settles every promise while the fake clock runs. */
async function run<T>(work: Promise<T>[], ms = 60 * MINUTE): Promise<PromiseSettledResult<T>[]> {
  const settled = Promise.allSettled(work);
  await vi.advanceTimersByTimeAsync(ms);
  return settled;
}

describe('one AWS::PCS::Cluster is created at a time (#9005)', () => {
  it('two clusters started together, or seconds apart, are both created', async () => {
    const a = create('A');
    await vi.advanceTimersByTimeAsync(1_500);
    const results = await run([a, create('B'), create('C')]);

    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled']);
    expect(sentAt['B']! - sentAt['A']!).toBeGreaterThanOrEqual(createMs);
    expect(sentAt['C']! - sentAt['B']!).toBeGreaterThanOrEqual(createMs);
    expect(names('CreateResourceCommand')).toHaveLength(3);
    expect(mocks.info).toHaveBeenCalledWith(
      expect.stringContaining('B: waiting for another AWS::PCS::Cluster to finish creating')
    );
  });

  it('a create waits for a cluster another process is creating', async () => {
    start('theirs');
    const [result] = await run([create('A')]);

    expect(result!.status).toBe('fulfilled');
    expect(names('CreateResourceCommand')).toHaveLength(1);
    expect(mocks.info).toHaveBeenCalledWith(
      expect.stringContaining('A: waiting for theirs, which is still creating')
    );
  });

  it('a failed create is not sent again, and the next in line still goes', async () => {
    failing.add('A');
    const results = await run([create('A'), create('B')]);

    expect(results.map((r) => r.status)).toEqual(['rejected', 'fulfilled']);
    const { reason } = results[0] as PromiseRejectedResult;
    expect(isRetryableTransientError(reason, String(reason))).toBe(false);
    expect(names('CreateResourceCommand')).toHaveLength(2);
  });

  it('an unreadable list does not block the create', async () => {
    listError = Object.assign(new Error('no'), { name: 'AccessDeniedException' });
    const [result] = await run([create('A')]);
    expect(result!.status).toBe('fulfilled');
    expect(mocks.info).not.toHaveBeenCalledWith(expect.stringContaining('could not list'));
  });

  it('a create that fails after an unreadable list names the quota', async () => {
    listError = Object.assign(new Error('no'), { name: 'AccessDeniedException' });
    start('theirs');
    const [refused] = await run([create('A')], MINUTE);
    expect(refused!.status).toBe('rejected');
    expect(mocks.info).toHaveBeenCalledWith(
      expect.stringMatching(/A: cdkd could not list AWS::PCS::Cluster .* one at a time per account/)
    );
    listError = undefined;
    mocks.info.mockReset();
    failing.add('B');
    await run([create('B')]);
    expect(mocks.info).not.toHaveBeenCalledWith(expect.stringContaining('could not list'));
  });

  it('an unreadable entry in the list does not hide a cluster still creating', async () => {
    const send = mocks.send.getMockImplementation()!;
    mocks.send.mockImplementation(async (command: { constructor: { name: string }; input: any }) => {
      const page = await send(command);
      if (command.constructor.name !== 'ListResourcesCommand') return page;
      return command.input.NextToken === undefined
        ? { ResourceDescriptions: [{ Identifier: 'odd', Properties: '{' }], NextToken: 'next' }
        : page;
    });
    start('theirs');
    const [result] = await run([create('A')]);
    expect(result!.status).toBe('fulfilled');
  });

  /** The first list sent after `afterMs` answers `answerMs` later, or never. */
  function stallList(afterMs: number, answerMs?: number): void {
    const send = mocks.send.getMockImplementation()!;
    const from = Date.now() + afterMs;
    let stalled = false;
    mocks.send.mockImplementation((command: { constructor: { name: string } }) => {
      if (command.constructor.name !== 'ListResourcesCommand' || stalled || Date.now() < from) {
        return send(command);
      }
      stalled = true;
      // Not even on an abort: a stalled credential refresh ignores the signal.
      if (answerMs === undefined) return new Promise(() => undefined);
      return new Promise((resolve) => setTimeout(() => resolve(send(command)), answerMs));
    });
  }

  it('a last list too slow to leave time for the send ends as a create never sent', async () => {
    createMs = 50_000;
    start('theirs');
    stallList(59_000, 44_500);
    const work = withResourceDeadline(() => create('A'), {
      warnAfterMs: 1,
      timeoutMs: 2 * MINUTE,
      onTimeout: () => new Error('resource timeout'),
    });
    const [result] = await run([work]);
    const { reason } = result as PromiseRejectedResult;
    expect(String(reason)).toContain('too little time is left');
    expect(isRefusedBeforeApplying(reason, 'A')).toBe(true);
    expect(names('CreateResourceCommand')).toHaveLength(0);
  });

  it.each([1_000, 14_000])('a resource timeout of %d ms is too short to send and record it', async (timeoutMs) => {
    stallList(0);
    const work = withResourceDeadline(() => create('A'), {
      warnAfterMs: 1,
      timeoutMs,
      onTimeout: () => new Error('resource timeout'),
    });
    const [result] = await run([work]);
    const { reason } = result as PromiseRejectedResult;
    expect(String(reason)).toContain('too little time is left');
    expect(isRefusedBeforeApplying(reason, 'A')).toBe(true);
    expect(names('CreateResourceCommand')).toHaveLength(0);
  });

  it('a list that never answers holds the line for a minute at most', async () => {
    stallList(0);
    const begun = Date.now();
    const results = await run([create('A'), create('B')]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(sentAt['A']! - begun).toBe(MINUTE);
  });

  it('a list that stalls just before the deadline still ends as a create never sent', async () => {
    start('theirs');
    stallList(59_000);
    const work = withResourceDeadline(() => create('A'), {
      warnAfterMs: 1,
      timeoutMs: 2 * MINUTE,
      onTimeout: () => new Error('resource timeout'),
    });
    const [result] = await run([work]);
    const { reason } = result as PromiseRejectedResult;
    expect(String(reason)).toContain('did not send the create of AWS::PCS::Cluster: theirs is still creating');
    expect(isRefusedBeforeApplying(reason, 'A')).toBe(true);
    expect(names('CreateResourceCommand')).toHaveLength(0);
  });

  it('a cluster seen creating still counts when its own entry turns unreadable', async () => {
    const send = mocks.send.getMockImplementation()!;
    start('theirs');
    const from = Date.now() + 10_000;
    mocks.send.mockImplementation(async (command: { constructor: { name: string } }) =>
      command.constructor.name === 'ListResourcesCommand' &&
      Date.now() >= from &&
      creating(mocks.region) !== undefined
        ? { ResourceDescriptions: [{ Identifier: 'theirs', Properties: '{' }] }
        : send(command)
    );
    const [result] = await run([create('A')]);
    expect(result!.status).toBe('fulfilled');
  });

  it('a list that stops being readable does not release the wait', async () => {
    start('theirs');
    const work = create('A');
    await vi.advanceTimersByTimeAsync(20_000);
    listError = new Error('throttled');
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(names('CreateResourceCommand')).toHaveLength(0);
    listError = undefined;
    const [result] = await run([work]);
    expect(result!.status).toBe('fulfilled');
  });

  it('a cluster stuck in CREATING holds the create back for the poll cap at most', async () => {
    createMs = 100 * 60 * MINUTE;
    start('stuck');
    const begun = Date.now();
    const [result] = await run([create('A')], 4 * 60 * MINUTE);
    expect(sentAt['A']! - begun).toBeGreaterThanOrEqual(30 * MINUTE);
    expect(names('CreateResourceCommand')).toHaveLength(1);
    expect(result!.status).toBe('rejected');
  });

  it.each([
    ['time out', undefined, 120 * MINUTE],
    ['answer in 20 s', 20_000, 120 * MINUTE + 10_000],
  ])('lists that %s do not stretch the poll cap', async (_label, answerMs, sentAfter) => {
    const send = mocks.send.getMockImplementation()!;
    createMs = 100 * 60 * MINUTE;
    start('stuck');
    let lists = 0;
    mocks.send.mockImplementation((command: { constructor: { name: string } }) => {
      if (command.constructor.name !== 'ListResourcesCommand') return send(command);
      lists += 1;
      const delay = lists === 1 ? 20_000 : answerMs;
      if (delay === undefined) return new Promise(() => undefined);
      return new Promise((resolve) => setTimeout(() => resolve(send(command)), delay));
    });
    const begun = Date.now();
    await run([create('A')], 5 * 60 * MINUTE);
    expect(sentAt['A']! - begun).toBe(sentAfter);
    const unreadable = mocks.info.mock.calls.some(([line]) => String(line).includes('could not list'));
    expect(unreadable).toBe(answerMs === undefined);
  });

  it('clusters in two Regions do not wait for each other', async () => {
    const a = create('A');
    await vi.advanceTimersByTimeAsync(1_000);
    mocks.region = 'us-east-1';
    const b = create('B');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(Object.keys(sentAt)).toEqual(['A', 'B']);
    await run([a, b]);
  });

  it('another type is sent at once and lists nothing', async () => {
    start('theirs');
    const work = [create('X', 'AWS::PCS::Queue'), create('Y', 'AWS::PCS::Queue')];
    await vi.advanceTimersByTimeAsync(0);
    expect(Object.keys(sentAt)).toEqual(['X', 'Y']);
    expect(names('ListResourcesCommand')).toHaveLength(0);
    await run(work);
  });
});

describe('what ends a wait in line (#9005)', () => {
  const within = <T>(fn: () => Promise<T>, timeoutMs: number) =>
    withResourceDeadline(fn, {
      warnAfterMs: 1,
      timeoutMs,
      onTimeout: () => new Error('resource timeout'),
    });
  const scoped = <T>(stopped: () => 'sibling-failure' | undefined, id: string, fn: () => Promise<T>) =>
    withDeferredReadinessScope(
      {
        logicalId: id,
        resourceType: PCS,
        deferred: new Map(),
        awaitUpstreamReadiness: async () => undefined,
        awaitUpstreamReadinessRaw: async () => undefined,
        awaitDeferredResource: () => undefined,
        stoppedBy: stopped,
      },
      fn
    );

  it("the time in line does not count against the create's own deadline", async () => {
    const results = await run([
      within(() => create('A'), 8 * MINUTE),
      within(() => create('B'), 8 * MINUTE),
    ]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
  });

  it('a create whose call never answers gives up its place at its own deadline', async () => {
    const send = mocks.send.getMockImplementation()!;
    let hung = false;
    mocks.send.mockImplementation((command: { constructor: { name: string } }) => {
      if (command.constructor.name !== 'CreateResourceCommand' || hung) return send(command);
      hung = true;
      return new Promise(() => undefined);
    });
    const begun = Date.now();
    const a = within(() => create('A'), 10 * MINUTE);
    await vi.advanceTimersByTimeAsync(1_000);
    const results = await run([a, within(() => create('B'), 10 * MINUTE)]);
    expect(sentAt['B']! - begun).toBeGreaterThanOrEqual(10 * MINUTE);
    expect(results.map((r) => r.status)).toEqual(['rejected', 'fulfilled']);
    expect(Object.keys(sentAt)).toEqual(['B']);
  });

  it('a rollback create, which no deadline bounds, gives up its place when its call never answers', async () => {
    const send = mocks.send.getMockImplementation()!;
    let hung = false;
    mocks.send.mockImplementation((command: { constructor: { name: string } }) => {
      if (command.constructor.name !== 'CreateResourceCommand' || hung) return send(command);
      hung = true;
      return new Promise(() => undefined);
    });
    const begun = Date.now();
    void within(() => outsideEnclosingDeadlines(() => create('A')), 10 * MINUTE).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(1_000);
    const [b] = await run([within(() => create('B'), 10 * MINUTE)], 5 * 60 * MINUTE);
    expect(b!.status).toBe('fulfilled');
    // Not before a create that does answer could still be running.
    expect(sentAt['B']! - begun).toBeGreaterThan(120 * MINUTE);
  });

  it("a wait for another process's cluster ends before the deadline, sent and journaled nowhere", async () => {
    start('theirs');
    const [result] = await run([within(() => create('A'), 2 * MINUTE)]);
    const { reason } = result as PromiseRejectedResult;
    expect(String(reason)).toContain('did not send the create of AWS::PCS::Cluster: theirs is still creating');
    expect(isRefusedBeforeApplying(reason, 'A')).toBe(true);
    expect(isRetryableTransientError(reason, String(reason))).toBe(false);
    expect(names('CreateResourceCommand')).toHaveLength(0);
  });

  it('after another resource failed, the waiting create is not sent and not journaled', async () => {
    failing.add('A');
    let stopped: 'sibling-failure' | undefined;
    const a = create('A').catch((error: unknown) => {
      stopped = 'sibling-failure';
      throw error;
    });
    const results = await run([a, scoped(() => stopped, 'B', () => create('B'))]);

    const { reason } = results[1] as PromiseRejectedResult;
    // An interrupted wait would skip the stack's rollback if this rejection surfaced first.
    expect(isInterruptedWaitError(reason)).toBe(false);
    expect(String(reason)).toContain('aborted after another resource failed');
    expect(isRefusedBeforeApplying(reason, 'B')).toBe(true);
    expect(isRetryableTransientError(reason, String(reason))).toBe(false);
    expect(sentAt['B']).toBeUndefined();
  });

  it.each([
    ['stopped', 'aborted after another resource failed'],
    ['too late', 'did not send the create of AWS::PCS::Cluster again: '],
  ])('a create %s after an attempt that may have landed is still journaled', async (why, message) => {
    const send = mocks.send.getMockImplementation()!;
    let throttled = false;
    mocks.send.mockImplementation(async (command: { constructor: { name: string } }) => {
      if (command.constructor.name !== 'GetResourceRequestStatusCommand' || throttled) {
        return send(command);
      }
      throttled = true;
      return { ProgressEvent: { OperationStatus: 'FAILED', ErrorCode: 'Throttling' } };
    });
    const work = withPriorAttempts(priorAttemptLookup('A', async () => []), async () => {
      await expect(create('A')).rejects.toThrow();
      return why === 'stopped'
        ? scoped(() => 'sibling-failure', 'A', () => create('A'))
        : within(() => create('A'), MINUTE);
    });
    const [result] = await run([work]);
    const { reason } = result as PromiseRejectedResult;
    expect(String(reason)).toContain(message);
    expect(isRefusedBeforeApplying(reason, 'A')).toBe(false);
    expect(names('CreateResourceCommand')).toHaveLength(1);
  });

  it('a waiter that gives up does not let the next one past the create still running', async () => {
    listError = new Error('the line alone must hold');
    let stopped: 'sibling-failure' | undefined;
    const work = [create('A'), scoped(() => stopped, 'B', () => create('B'))];
    await vi.advanceTimersByTimeAsync(5_000);
    work.push(create('C'));
    stopped = 'sibling-failure';
    const results = await run(work);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
    expect(sentAt['C']! - sentAt['A']!).toBeGreaterThanOrEqual(createMs);
  });

  it("a nested stack's rollback re-creates a cluster inside its parent's stopped scope", async () => {
    const [result] = await run([scoped(() => 'sibling-failure', 'ChildStack', () => create('A'))]);
    expect(result!.status).toBe('fulfilled');
  });
});
