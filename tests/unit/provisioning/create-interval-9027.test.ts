/**
 * go-to-k/cdkd#9027: AWS HealthLake accepts one CreateFHIRDatastore per minute
 * per account and Region, and its handler reports the refusal as
 * InternalFailure, after which cdkd never re-sends. cdkd spaces the sends. The
 * fake AWS refuses every create less than a minute after an accepted one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const mocks = vi.hoisted(() => ({ send: vi.fn(), info: vi.fn(), region: '' }));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: mocks.send, config: { region: () => Promise.resolve(mocks.region) } },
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
import { withCreateTokens } from '../../../src/deployment/create-token-scope.js';
import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';

const DATASTORE = 'AWS::HealthLake::FHIRDatastore';
const MINUTE = 60_000;

let sentAt: Record<string, number>;
let accepted: Map<string, number>;
let runs = 0;

const commands = (command: string) =>
  mocks.send.mock.calls.filter(([c]) => c.constructor.name === command);
const said = (text: string) => mocks.info.mock.calls.filter(([m]) => String(m).includes(text));

beforeEach(() => {
  vi.useFakeTimers();
  // The last send is remembered per region for the life of the process.
  mocks.region = `region-${(runs += 1)}`;
  mocks.info.mockReset();
  mocks.send.mockReset();
  sentAt = {};
  accepted = new Map();
  const refused = new Set<string>();
  mocks.send.mockImplementation(async (command: { constructor: { name: string }; input: any }) => {
    if (command.constructor.name === 'CreateResourceCommand') {
      const { DatastoreName } = JSON.parse(command.input.DesiredState) as { DatastoreName: string };
      const now = Date.now();
      sentAt[DatastoreName] = now;
      if (command.input.TypeName === DATASTORE) {
        const last = accepted.get(mocks.region);
        if (last !== undefined && now - last < MINUTE) refused.add(DatastoreName);
        else accepted.set(mocks.region, now);
      }
      return { ProgressEvent: { RequestToken: DatastoreName } };
    }
    if (command.constructor.name === 'GetResourceRequestStatusCommand') {
      const token = command.input.RequestToken as string;
      return {
        ProgressEvent: refused.has(token)
          ? {
              OperationStatus: 'FAILED',
              ErrorCode: 'InternalFailure',
              StatusMessage: 'Resource Handler Internal Failure',
            }
          : { OperationStatus: 'SUCCESS', Identifier: token },
      };
    }
    return {};
  });
});
afterEach(() => vi.useRealTimers());

// A provider per create: the stacks of one command do not share one.
const create = (name: string, type = DATASTORE) =>
  new CloudControlProvider().create(name, type, { DatastoreName: name });

async function run(work: Promise<unknown>[], ms = 20 * MINUTE) {
  const all = Promise.allSettled(work);
  await vi.advanceTimersByTimeAsync(ms);
  return all;
}
const scoped = <T>(stopped: () => 'sibling-failure' | undefined, id: string, fn: () => Promise<T>) =>
  withDeferredReadinessScope(
    {
      logicalId: id,
      resourceType: DATASTORE,
      deferred: new Map(),
      awaitUpstreamReadiness: async () => undefined,
      awaitUpstreamReadinessRaw: async () => undefined,
      awaitDeferredResource: () => undefined,
      stoppedBy: stopped,
    },
    fn
  );

describe('a type AWS creates at most once per minute (#9027)', () => {
  it('sends four datastores more than a minute apart, each once, and says why it waits', async () => {
    const results = await run(['A', 'B', 'C', 'D'].map((name) => create(name)));
    expect(results.map((r) => r.status)).toEqual(Array(4).fill('fulfilled'));
    const times = Object.values(sentAt).sort((a, b) => a - b);
    times.slice(1).forEach((t, i) => expect(t - times[i]!).toBeGreaterThanOrEqual(MINUTE));
    expect(commands('CreateResourceCommand')).toHaveLength(4);
    expect(said('one AWS::HealthLake::FHIRDatastore create per minute')).toHaveLength(3);
  });

  it('one datastore, or one after the minute, is sent at once', async () => {
    const start = Date.now();
    await run([create('A')], 2 * MINUTE);
    await run([create('B')], 2 * MINUTE);
    expect(sentAt).toEqual({ A: start, B: start + 2 * MINUTE });
    expect(mocks.info).not.toHaveBeenCalledWith(expect.stringContaining('per minute'));
    expect(commands('ListResourcesCommand')).toHaveLength(0);
  });

  it('waits only the rest of the interval', async () => {
    const start = Date.now();
    await run([create('A')], 40_000);
    await run([create('B')]);
    expect(sentAt['B']! - start).toBeLessThanOrEqual(66_000);
  });

  it('other regions and other types do not wait', async () => {
    const start = Date.now();
    const work = [create('A'), create('Other', 'AWS::Some::Type')];
    await vi.advanceTimersByTimeAsync(10);
    mocks.region = `${mocks.region}-second`;
    work.push(create('B'));
    await run(work);
    for (const name of ['A', 'Other', 'B']) expect(sentAt[name]! - start).toBeLessThan(1_000);
  });

  it("the wait does not count against the create's own deadline", async () => {
    const within = (name: string) =>
      withResourceDeadline(() => create(name), {
        warnAfterMs: 1,
        timeoutMs: 30_000,
        onTimeout: () => new Error('resource timeout'),
      });
    const results = await run([within('A'), within('B'), within('C')]);
    expect(results.map((r) => r.status)).toEqual(Array(3).fill('fulfilled'));
  });

  it('a rollback re-creating a datastore waits as well', async () => {
    const results = await run([
      create('A'),
      scoped(() => 'sibling-failure', 'ChildStack', () => create('B')),
    ]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(sentAt['B']! - sentAt['A']!).toBeGreaterThanOrEqual(MINUTE);
  });

  it('a create stopped in its wait is never sent and does not use up a minute', async () => {
    let stopped: 'sibling-failure' | undefined;
    const work = [create('A'), scoped(() => stopped, 'B', () => create('B'))];
    await vi.advanceTimersByTimeAsync(5_000);
    work.push(create('C'));
    stopped = 'sibling-failure';
    const results = await run(work);
    const { reason } = results[1] as PromiseRejectedResult;
    expect(isRefusedBeforeApplying(reason, 'B')).toBe(true);
    expect(sentAt['B']).toBeUndefined();
    expect(sentAt['C']! - sentAt['A']!).toBeLessThanOrEqual(66_000);
  });

  it('a stop during the last second of the wait still keeps the create from being sent', async () => {
    let stopped: 'sibling-failure' | undefined;
    const work = [create('A'), scoped(() => stopped, 'B', () => create('B'))];
    await vi.advanceTimersByTimeAsync(64_500);
    stopped = 'sibling-failure';
    const results = await run(work);
    expect(results[1]!.status).toBe('rejected');
    expect(sentAt['B']).toBeUndefined();
  });

  it('a create stopped after an attempt that may have landed is not called unsent', async () => {
    accepted.set(mocks.region, Date.now());
    const [result] = await run([
      withPriorAttempts(priorAttemptLookup('A', async () => []), async () => {
        await expect(create('A')).rejects.toThrow();
        return scoped(() => 'sibling-failure', 'A', () => create('A'));
      }),
    ]);
    const { reason } = result as PromiseRejectedResult;
    expect(String(reason)).toContain('Waiting to create A');
    expect(isRefusedBeforeApplying(reason, 'A')).toBe(false);
    expect(commands('CreateResourceCommand')).toHaveLength(1);
  });

  it('nor is one whose earlier attempt AWS never answered, whatever the last error said', async () => {
    const send = mocks.send.getMockImplementation()!;
    let lost = false;
    mocks.send.mockImplementation((command: { constructor: { name: string } }) => {
      if (command.constructor.name !== 'CreateResourceCommand' || lost) return send(command);
      lost = true;
      return Promise.reject(Object.assign(new Error('slow'), { name: 'ThrottlingException' }));
    });
    const [result] = await run([
      withCreateTokens('A', async () => {
        await expect(create('A')).rejects.toThrow();
        return scoped(() => 'sibling-failure', 'A', () => create('A'));
      }),
    ]);
    expect(isRefusedBeforeApplying((result as PromiseRejectedResult).reason, 'A')).toBe(false);
    expect(commands('CreateResourceCommand')).toHaveLength(1);
  });

  it('a create whose call never answers does not hold the next one', async () => {
    const send = mocks.send.getMockImplementation()!;
    let hung = false;
    mocks.send.mockImplementation((command: { constructor: { name: string } }) => {
      if (command.constructor.name !== 'CreateResourceCommand' || hung) return send(command);
      hung = true;
      return new Promise(() => undefined);
    });
    const start = Date.now();
    void create('A');
    await vi.advanceTimersByTimeAsync(1_000);
    const [b] = await run([create('B')]);
    expect(b!.status).toBe('fulfilled');
    expect(sentAt['B']! - start).toBeLessThanOrEqual(67_000);
  });

  it('a refusal cdkd could not foresee names the limit, and is not sent again', async () => {
    accepted.set(mocks.region, Date.now());
    const [result] = await run([create('A')]);
    expect(result!.status).toBe('rejected');
    expect(commands('CreateResourceCommand')).toHaveLength(1);
    expect(said('Check that this create left none behind, then deploy again after a minute')).toHaveLength(1);
  });
});
