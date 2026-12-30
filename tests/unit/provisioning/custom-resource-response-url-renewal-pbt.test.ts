import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

// go-to-k/cdkd#9785: the response URL dies with the credentials that signed it, so the wait for an
// asynchronous handler must move to an execution that holds a fresh URL before that.
const MINUTE = 60_000;
const START = Date.UTC(2026, 11, 30, 8, 0, 0);
const MACHINE = 'arn:aws:states:us-east-1:123456789012:stateMachine:Waiter';
const TOKEN = 'arn:aws:lambda:us-east-1:123456789012:function:framework-onEvent';

interface Execution {
  arn: string;
  input: Record<string, unknown>;
  status: 'RUNNING' | 'SUCCEEDED' | 'ABORTED';
  startedAt: number;
}

/** AWS as the framework sees it: a waiter uploads through the URL its own execution holds. */
const aws = vi.hoisted(() => ({
  executions: [] as Execution[],
  body: '',
  leases: [] as { from: number; until: number }[],
  doneAt: 0,
  waiterArn: undefined as string | undefined,
  failStart: 0,
  failStop: false,
  loseStartAnswer: 0,
  answerDuringStart: false,
  refuseStops: 0,
  closePending: false,
  starts: 0,
  unanswerable: 0,
}));
type Execution_ = Execution;

const urlFor = (until: number): string => `https://bucket/key?until=${until}`;
const untilOf = (url: unknown): number => Number(String(url).split('until=')[1]);

function credentials(): { accessKeyId: string; expiration?: Date } {
  const lease = aws.leases.findLast((l) => l.from <= Date.now());
  return {
    accessKeyId: 'AKIA',
    ...(lease !== undefined && Number.isFinite(lease.until)
      ? { expiration: new Date(lease.until) }
      : {}),
  };
}

/** Runs each live waiter once: an upload after its URL's expiry is refused with HTTP 400. */
function tickWaiters(): void {
  const mine = (aws.executions as Execution_[]).filter((e) => e.input['RequestId'] === 'req-1');
  const canAnswer = mine.some(
    (e) =>
      e.status === 'SUCCEEDED' ||
      (e.status === 'RUNNING' && Date.now() < untilOf(e.input['ResponseURL']))
  );
  if (!canAnswer) aws.unanswerable += 1;
  for (const e of aws.executions as Execution_[]) {
    if (e.status !== 'RUNNING' || Date.now() < aws.doneAt) continue;
    if (Date.now() >= untilOf(e.input['ResponseURL'])) continue;
    aws.body = JSON.stringify({ Status: 'SUCCESS', PhysicalResourceId: 'cluster' });
    e.status = 'SUCCEEDED';
  }
}

const logger = vi.hoisted(() => {
  const l = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => l,
  };
  return l;
});
vi.mock('../../../src/utils/logger.js', () => ({ getLogger: () => logger }));

vi.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: () =>
    Promise.resolve(
      urlFor(Math.min(credentials().expiration?.getTime() ?? Infinity, Date.now() + 120 * MINUTE))
    ),
}));

const s3Send = vi.fn((command: { constructor: { name: string } }) => {
  if (command.constructor.name === 'PutObjectCommand') aws.body = '';
  if (command.constructor.name !== 'GetObjectCommand') return Promise.resolve({});
  tickWaiters();
  return Promise.resolve({ Body: { transformToString: () => Promise.resolve(aws.body) } });
});
const lambdaSend = vi.fn(() =>
  Promise.resolve({
    Environment: {
      Variables: { ...(aws.waiterArn && { WAITER_STATE_MACHINE_ARN: aws.waiterArn }) },
    },
  })
);

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    lambda: { send: lambdaSend },
    sns: { send: vi.fn() },
    s3: { send: s3Send, config: { credentials: () => Promise.resolve(credentials()) } },
  }),
}));

vi.mock('@aws-sdk/client-sfn', async (original) => {
  const actual = await original<typeof import('@aws-sdk/client-sfn')>();
  class SFNClient {
    destroy(): void {}
    send(command: { input: Record<string, never> }): Promise<unknown> {
      const { input } = command;
      const all = aws.executions as Execution_[];
      if (command instanceof actual.ListExecutionsCommand) {
        return Promise.resolve({
          executions: all
            .toReversed()
            .map((e) => ({ executionArn: e.arn, startDate: new Date(e.startedAt) })),
        });
      }
      if (command instanceof actual.DescribeExecutionCommand) {
        const e = all.find((x) => x.arn === input['executionArn'])!;
        return Promise.resolve({ status: e.status, input: JSON.stringify(e.input) });
      }
      if (command instanceof actual.StartExecutionCommand) {
        aws.starts += 1;
        if (aws.failStart > 0) {
          aws.failStart -= 1;
          return Promise.reject(
            Object.assign(new Error('not authorized'), { name: 'AccessDeniedException' })
          );
        }
        const same = all.find((e) => e.arn === input['name']);
        if (same !== undefined && same.status !== 'RUNNING') {
          return Promise.reject(
            Object.assign(new Error('closed'), { name: 'ExecutionAlreadyExists' })
          );
        }
        if (same !== undefined) {
          return Promise.resolve({ executionArn: String(input['name']) });
        }
        all.push({
          arn: String(input['name']),
          input: JSON.parse(input['input']!) as Record<string, unknown>,
          status: 'RUNNING',
          startedAt: Date.now(),
        });
        if (aws.loseStartAnswer > 0) {
          aws.loseStartAnswer -= 1;
          if (aws.closePending) all.at(-1)!.status = 'ABORTED';
          return Promise.reject(new Error('socket hang up'));
        }
        if (aws.answerDuringStart) {
          aws.answerDuringStart = false;
          aws.doneAt = 0;
          all.at(-1)!.status = 'ABORTED';
          tickWaiters();
          aws.doneAt = Infinity;
          all.at(-1)!.status = 'RUNNING';
        }
        return Promise.resolve({ executionArn: String(input['name']) });
      }
      if (aws.refuseStops > 0) {
        aws.refuseStops -= 1;
        return Promise.reject(new Error('stop refused'));
      }
      if (aws.failStop) return Promise.reject(new Error('stop refused'));
      const e = all.find((x) => x.arn === input['executionArn'])!;
      if (e.status === 'RUNNING') e.status = 'ABORTED';
      return Promise.resolve({});
    }
  }
  return { ...actual, SFNClient };
});

import { CustomResourceProvider } from '../../../src/provisioning/providers/custom-resource-provider.js';
import {
  ResponseUrlRenewal,
  UNKNOWN_EXPIRY,
  responseUrlExpiresAt,
} from '../../../src/provisioning/providers/custom-resource/response-url-renewal.js';
import { customResourceRetryDelays } from '../../../src/provisioning/providers/custom-resource/retry-policy.js';

const realSleep = customResourceRetryDelays.sleep;

function resetWorld(): void {
  vi.setSystemTime(START);
  Object.assign(aws, {
    executions: [],
    body: '',
    leases: [],
    doneAt: START,
    waiterArn: MACHINE,
    failStart: 0,
    failStop: false,
    loseStartAnswer: 0,
    answerDuringStart: false,
    refuseStops: 0,
    closePending: false,
    starts: 0,
    unanswerable: 0,
  });
}

beforeEach(() => {
  vi.useFakeTimers({ now: START, toFake: ['Date'] });
  resetWorld();
  customResourceRetryDelays.sleep = (ms: number) => {
    vi.setSystemTime(Date.now() + ms);
    return Promise.resolve();
  };
});
afterEach(() => {
  customResourceRetryDelays.sleep = realSleep;
  vi.useRealTimers();
});

/** Credentials that live `life` and are refreshed 5 minutes before they end, as the SDK does. */
function refreshingCredentials(life: number, firstLeft = life): void {
  let until = START + firstLeft;
  aws.leases = [{ from: 0, until }];
  while (until < START + 180 * MINUTE) {
    const from = until - 5 * MINUTE;
    until = from + life;
    aws.leases.push({ from, until });
  }
}

async function deploy(): Promise<{ PhysicalResourceId?: string }> {
  const provider = new CustomResourceProvider({ responseBucket: 'bucket' });
  provider.responseClientResolved = true;
  const request = { RequestId: 'req-1', ResourceProperties: { Secret: 'hunter2' } };
  const invocation = await provider.prepareInvocation(
    'Cluster',
    { isInterrupted: () => false } as never,
    undefined
  );
  vi.spyOn(provider, 'waitForBackingLambdaReady').mockResolvedValue(undefined);
  vi.spyOn(provider, 'invokeLambda').mockImplementation(() => {
    aws.executions.push(
      {
        arn: 'other',
        input: { RequestId: 'someone-else', ResponseURL: urlFor(0) },
        status: 'RUNNING',
        startedAt: Date.now(),
      },
      {
        arn: 'first',
        input: { ...request, ResponseURL: invocation.responseURL },
        status: 'RUNNING',
        startedAt: Date.now(),
      }
    );
    return Promise.resolve({ Payload: new TextEncoder().encode('null') } as never);
  });
  const sent = await provider.sendRequest(
    TOKEN,
    request,
    invocation.responseKey,
    'Cluster',
    'Create',
    () => undefined,
    undefined,
    invocation.urlExpiresAt
  );
  return sent.response;
}

const running = (): string[] =>
  (aws.executions as Execution_[]).filter((e) => e.status === 'RUNNING').map((e) => e.arn);
const warnings = (): string => logger.warn.mock.calls.flat().join('\n');

describe('an asynchronous handler that answers after the deploy credentials expired', () => {
  const lives = [15, 60, 720];
  const firstLeft = [5.1, 8, 15, 60];
  const done = [0, 4, 7, 14, 31, 58];
  const cases = lives.flatMap((life) =>
    firstLeft
      .filter((left) => left <= life)
      .flatMap((left) => done.map((at) => [life, left, at] as const))
  );

  it.each(cases)(
    'is heard: %i min credentials with %f min left, done after %i min',
    async (life, left, at) => {
      refreshingCredentials(life * MINUTE, left * MINUTE);
      aws.doneAt = START + at * MINUTE;
      const response = await deploy();
      expect(response.PhysicalResourceId).toBe('cluster');
      expect(Date.now()).toBeLessThanOrEqual(START + (at + 1.1) * MINUTE);
      expect(running()).toEqual(['other']);
      expect(warnings()).toBe('');
      if (at < left - 3) expect(aws.starts).toBe(0);
    }
  );

  // Twin of NoLostAnswer and NoErasedAnswer in specs/tla/response-url/CdkdResponseUrl.tla.
  it('always leaves a waiter that can answer, whatever the lifetimes and a few refusals', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 12 * 60, max: 90 * 60 }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.integer({ min: 0, max: 58 * 60 }),
        fc.integer({ min: 0, max: 2 }),
        fc.boolean(),
        async (life, part, doneAfter, failStart, failStop) => {
          resetWorld();
          refreshingCredentials(life * 1000, (301 + part * (life - 301)) * 1000);
          Object.assign(aws, { doneAt: START + doneAfter * 1000, failStart, failStop });
          const response = await deploy();
          expect(response.PhysicalResourceId).toBe('cluster');
          expect(aws.unanswerable).toBe(0);
          expect(Date.now()).toBeLessThanOrEqual(aws.doneAt + 66_000);
        }
      ),
      { numRuns: 300 }
    );
  });

  it('keeps one waiter at a time and hands on the request with only the URL changed', async () => {
    refreshingCredentials(15 * MINUTE);
    aws.doneAt = START + 40 * MINUTE;
    await deploy();
    const mine = (aws.executions as Execution_[]).filter((e) => e.input['RequestId'] === 'req-1');
    expect(mine.length).toBeGreaterThan(2);
    expect(mine.slice(0, -1).every((e) => e.status === 'ABORTED')).toBe(true);
    expect(new Set(mine.map((e) => e.input['ResponseURL'])).size).toBe(mine.length);
    for (const e of mine) {
      expect({ ...e.input, ResponseURL: '' }).toEqual({
        RequestId: 'req-1',
        ResourceProperties: { Secret: 'hunter2' },
        ResponseURL: '',
      });
    }
  });

  it('never writes the placeholder again, which could erase the answer', async () => {
    refreshingCredentials(15 * MINUTE);
    aws.doneAt = START + 40 * MINUTE;
    await deploy();
    const puts = s3Send.mock.calls.filter(([c]) => c.constructor.name === 'PutObjectCommand');
    expect(puts).toHaveLength(1);
  });

  it('logs neither the URL nor the request', async () => {
    refreshingCredentials(15 * MINUTE);
    aws.doneAt = START + 40 * MINUTE;
    await deploy();
    const lines = [logger.debug, logger.info, logger.warn].flatMap((f) => f.mock.calls).flat();
    expect(lines.join('\n')).not.toMatch(/until=|hunter2/);
  });

  it('goes on when the replaced waiter cannot be stopped', async () => {
    refreshingCredentials(15 * MINUTE);
    aws.doneAt = START + 20 * MINUTE;
    aws.failStop = true;
    expect((await deploy()).PhysicalResourceId).toBe('cluster');
    expect(warnings()).toBe('');
  });
});

describe('an unclear or late step of the renewal', () => {
  it('sends an unanswered start again under the same name, so only one waiter follows', async () => {
    refreshingCredentials(15 * MINUTE);
    aws.doneAt = START + 20 * MINUTE;
    aws.loseStartAnswer = 2;
    expect((await deploy()).PhysicalResourceId).toBe('cluster');
    const mine = (aws.executions as Execution_[]).filter((e) => e.input['RequestId'] === 'req-1');
    expect(mine.map((e) => e.arn)).toEqual(['first', 'req-1-r1']);
    expect(running()).toEqual(['other']);
  });

  it('stops the new waiter when the old one answered while it started', async () => {
    refreshingCredentials(15 * MINUTE);
    aws.doneAt = Infinity;
    aws.answerDuringStart = true;
    expect((await deploy()).PhysicalResourceId).toBe('cluster');
    expect(running()).toEqual(['other']);
  });

  it('stops the new waiter even when stopping the answered one was refused', async () => {
    refreshingCredentials(15 * MINUTE);
    aws.doneAt = Infinity;
    aws.answerDuringStart = true;
    aws.refuseStops = 1;
    expect((await deploy()).PhysicalResourceId).toBe('cluster');
    expect(running()).toEqual(['other']);
  });

  it('takes the next name when the execution of an unanswered start has closed', async () => {
    refreshingCredentials(15 * MINUTE);
    aws.doneAt = START + 20 * MINUTE;
    aws.loseStartAnswer = 1;
    aws.closePending = true;
    expect((await deploy()).PhysicalResourceId).toBe('cluster');
    const mine = (aws.executions as Execution_[]).filter((e) => e.input['RequestId'] === 'req-1');
    expect(mine.map((e) => e.arn)).toEqual(['first', 'req-1-r1', 'req-1-r2']);
    expect(mine[2]!.startedAt).toBeLessThan(START + 15 * MINUTE);
  });

  it('never counts an unknown expiry as expired', () => {
    const lease = { serviceToken: TOKEN, requestId: 'req-1', responseKey: 'key' };
    const provider = new CustomResourceProvider({ responseBucket: 'bucket' });
    const at = (expiresAt: number) =>
      new ResponseUrlRenewal(provider, 'Cluster', { ...lease, expiresAt }).expired;
    expect([at(UNKNOWN_EXPIRY), at(START + 1), at(START)]).toEqual([false, false, true]);
  });

  it('starts nothing once the user pressed Ctrl-C', async () => {
    refreshingCredentials(15 * MINUTE);
    const provider = new CustomResourceProvider({ responseBucket: 'bucket' });
    aws.executions.push({
      arn: 'first',
      input: { RequestId: 'req-1' },
      status: 'RUNNING',
      startedAt: START,
    });
    const renewal = new ResponseUrlRenewal(provider, 'Cluster', {
      serviceToken: TOKEN,
      requestId: 'req-1',
      responseKey: 'key',
      expiresAt: START + 15 * MINUTE,
    });
    vi.setSystemTime(START + 14 * MINUTE);
    await renewal.renewIfDue(() => true);
    expect(aws.starts).toBe(0);
    expect(warnings()).toBe('');
    await renewal.renewIfDue(() => false);
    expect(aws.starts).toBe(1);
  });
});

it('starts nothing once the wait itself has run out of time', async () => {
  refreshingCredentials(15 * MINUTE);
  aws.executions.push({
    arn: 'first',
    input: { RequestId: 'req-1' },
    status: 'RUNNING',
    startedAt: START,
  });
  const provider = new CustomResourceProvider({ responseBucket: 'bucket' });
  const renewal = new ResponseUrlRenewal(provider, 'Cluster', {
    serviceToken: TOKEN,
    requestId: 'req-1',
    responseKey: 'key',
    expiresAt: START + 15 * MINUTE,
  });
  s3Send.mockImplementation(() => {
    vi.setSystemTime(START + 14 * MINUTE);
    return Promise.reject(Object.assign(new Error('missing'), { name: 'NoSuchKey' }));
  });
  await expect(
    provider.pollS3Response(
      'key', 'Cluster', 'Create', 13 * MINUTE, true, false, false, undefined, renewal
    )
  ).rejects.toThrow('Timeout waiting for custom resource response');
  expect(aws.starts).toBe(0);
});

describe('when the URL cannot be renewed', () => {
  it('leaves the running waiter alone, warns once and tries again', async () => {
    refreshingCredentials(15 * MINUTE);
    aws.doneAt = START + 20 * MINUTE;
    aws.failStart = 2;
    expect((await deploy()).PhysicalResourceId).toBe('cluster');
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(warnings()).toContain('2026-12-30T08:15:00.000Z');
  });

  it('never stops the waiter it has', async () => {
    refreshingCredentials(15 * MINUTE);
    aws.doneAt = Infinity;
    aws.failStart = Infinity;
    await expect(deploy()).rejects.toThrow('Timeout waiting for custom resource response');
    expect(running()).toEqual(['other', 'first']);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it('says so for credentials nothing refreshes, only once they expired', async () => {
    aws.leases = [{ from: 0, until: START + 10 * MINUTE }];
    aws.doneAt = START + 20 * MINUTE;
    await expect(deploy()).rejects.toThrow('Timeout waiting for custom resource response');
    expect(aws.starts).toBe(0);
    expect(warnings()).toContain('were not refreshed');
  });

  it('says so for a handler that is not a provider with a waiter', async () => {
    refreshingCredentials(15 * MINUTE);
    aws.doneAt = START + 20 * MINUTE;
    aws.waiterArn = undefined;
    await expect(deploy()).rejects.toThrow('Timeout waiting for custom resource response');
    expect(warnings()).toContain('not a CDK provider with an isCompleteHandler');
    expect(lambdaSend).toHaveBeenCalledTimes(1);
  });
});

describe('responseUrlExpiresAt', () => {
  const at = (credentials: unknown): Promise<number> =>
    responseUrlExpiresAt({ config: { credentials } } as never);

  it('is the credentials’ end, or the 2 hours the URL is signed for', async () => {
    const limit = START + 120 * MINUTE;
    const until = (ms: number) => () => Promise.resolve({ expiration: new Date(ms) });
    expect(await at(until(START + MINUTE))).toBe(START + MINUTE);
    expect(await at(until(limit + 1))).toBe(limit);
    expect(await at(() => Promise.resolve({}))).toBe(limit);
    expect(await at(() => Promise.reject(new Error('expired')))).toBe(UNKNOWN_EXPIRY);
    expect(await at(undefined)).toBe(limit);
  });
});
