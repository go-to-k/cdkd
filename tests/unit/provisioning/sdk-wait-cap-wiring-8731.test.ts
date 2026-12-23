/**
 * go-to-k/cdkd#8731: two wiring shapes of the SDK wait-cap helpers — a poll
 * count (`sdkWaitPolls`, Kinesis `waitForStreamActive`) and a companion
 * function's own default (`sdkWaitCapMs`, Neptune `waitForClusterDeleted`,
 * which its provider facade now leaves to the companion).
 */
import { describe, it, expect, vi, afterEach } from 'vite-plus/test';
import { waitForStreamActive } from '../../../src/provisioning/providers/kinesis/client.js';
import { waitForClusterDeleted } from '../../../src/provisioning/providers/neptune/waits.js';
import {
  waitForTableActive as waitForDynamoTableActive,
  waitForTableActiveAfterUpdate,
} from '../../../src/provisioning/providers/dynamodb-table/waits.js';
import {
  waitForTableActive as gtWaitForTableActive,
  waitForReplicaActive as gtWaitForReplicaActive,
  waitForTableActiveAfterUpdate as gtWaitForTableActiveAfterUpdate,
} from '../../../src/provisioning/providers/dynamodb-globaltable/waits.js';
import { waitForClusterAvailable as waitForCacheClusterAvailable } from '../../../src/provisioning/providers/elasticache/cache-cluster.js';
import {
  clearResolvedResourceTimeouts,
  setResolvedResourceTimeouts,
} from '../../../src/provisioning/resource-timeout-registry.js';

const HOUR_MS = 3_600_000;
const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

afterEach(() => {
  clearResolvedResourceTimeouts();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('Kinesis waitForStreamActive polls past its own 30 polls under a raised value', () => {
  async function run(): Promise<{ sends: number; settled: unknown }> {
    vi.useFakeTimers();
    let sends = 0;
    const self = {
      logger,
      getClient: () => ({
        send: () => {
          sends++;
          return Promise.resolve({
            StreamDescriptionSummary:
              sends > 40 ? { StreamStatus: 'ACTIVE', StreamARN: 'arn' } : { StreamStatus: 'UPDATING' },
          });
        },
      }),
    };
    const done = (waitForStreamActive as (this: unknown, name: string) => Promise<unknown>)
      .call(self, 's')
      .then((v) => ({ ok: v }), (e: unknown) => ({ error: e }));
    await vi.advanceTimersByTimeAsync(120_000);
    return { sends, settled: await done };
  }

  it('gives up at 30 polls with no flag', async () => {
    const { settled } = await run();
    expect(settled).toMatchObject({ error: expect.any(Error) });
  });

  it('keeps polling with an explicit 2 h value', async () => {
    setResolvedResourceTimeouts({ perTypeMs: { 'AWS::Kinesis::Stream': 2 * HOUR_MS } });
    const { settled } = await run();
    expect(settled).toMatchObject({ ok: { streamArn: 'arn' } });
  });
});

describe("Neptune waitForClusterDeleted's own default rises with a raised value", () => {
  async function run(): Promise<unknown> {
    let now = 1_780_000_000_000;
    const start = now;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const self = {
      logger,
      // Gone after 40 minutes: past the 30-minute default.
      describeDBCluster: () =>
        Promise.resolve(now - start >= 40 * 60_000 ? undefined : { Status: 'deleting' }),
      isNotFoundError: () => false,
      sleep: (ms: number) => {
        now += ms;
        return Promise.resolve();
      },
    };
    return (waitForClusterDeleted as (this: unknown, l: string, id: string) => Promise<void>)
      .call(self, 'Db', 'db-1')
      .then(() => 'gone', (e: unknown) => e);
  }

  it('gives up at 30 minutes with no flag', async () => {
    expect(await run()).toBeInstanceOf(Error);
  });

  it('waits on with an explicit 2 h value', async () => {
    setResolvedResourceTimeouts({ perTypeMs: { 'AWS::Neptune::DBCluster': 2 * HOUR_MS } });
    expect(await run()).toBe('gone');
  });
});

describe("ElastiCache waitForClusterAvailable's own default rises with a raised value (#8742)", () => {
  async function run(): Promise<unknown> {
    let now = 1_780_000_000_000;
    const start = now;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const self = {
      logger,
      // Available after 15 minutes: past the 10-minute default.
      describeCacheCluster: () =>
        Promise.resolve({
          CacheClusterStatus: now - start >= 15 * 60_000 ? 'available' : 'creating',
        }),
      sleep: (ms: number) => {
        now += ms;
        return Promise.resolve();
      },
    };
    return (waitForCacheClusterAvailable as (this: unknown, id: string) => Promise<void>)
      .call(self, 'cc-1')
      .then(() => 'available', (e: unknown) => e);
  }

  it('gives up at 10 minutes with no flag', async () => {
    expect(await run()).toBeInstanceOf(Error);
  });

  it('waits on with an explicit 2 h value', async () => {
    setResolvedResourceTimeouts({ perTypeMs: { 'AWS::ElastiCache::CacheCluster': 2 * HOUR_MS } });
    expect(await run()).toBe('available');
  });
});

describe('DynamoDB table ACTIVE waits rise with a raised value (#8742)', () => {
  /** A fake provider whose table turns ACTIVE after `polls` reads. */
  function provider(polls: number, pending = 'UPDATING'): { self: unknown; reads: () => number } {
    let reads = 0;
    return {
      self: {
        logger,
        dynamoDBClient: {
          send: () => {
            reads++;
            return Promise.resolve({
              Table: { TableStatus: reads > polls ? 'ACTIVE' : pending },
            });
          },
        },
      },
      reads: () => reads,
    };
  }

  async function settle<T>(p: Promise<T>, ms: number): Promise<unknown> {
    const done = p.then((v) => ({ ok: v }), (e: unknown) => ({ error: e }));
    await vi.advanceTimersByTimeAsync(ms);
    return done;
  }

  it('the update wait (a poll count through beginDeleteWait) gives up at its own count with no flag', async () => {
    vi.useFakeTimers();
    const { self } = provider(100);
    const r = await settle(
      (
        waitForTableActiveAfterUpdate as unknown as (
          this: unknown,
          t: string,
          mask: (text: string) => string,
          n: number
        ) => Promise<void>
      ).call(self, 't', (text) => text, 60),
      600_000
    );
    expect(r).toMatchObject({ error: expect.any(Error) });
  });

  it('the update wait polls on under an explicit 2 h value', async () => {
    vi.useFakeTimers();
    setResolvedResourceTimeouts({ perTypeMs: { 'AWS::DynamoDB::Table': 2 * HOUR_MS } });
    const { self } = provider(100);
    const r = await settle(
      (
        waitForTableActiveAfterUpdate as unknown as (
          this: unknown,
          t: string,
          mask: (text: string) => string,
          n: number
        ) => Promise<void>
      ).call(self, 't', (text) => text, 60),
      600_000
    );
    expect(r).toEqual({ ok: undefined });
  });

  it('the create wait (sdkWaitPolls) polls on under an explicit 2 h value, and not without it', async () => {
    vi.useFakeTimers();
    const call = (self: unknown): Promise<unknown> =>
      (waitForDynamoTableActive as (this: unknown, t: string, m: (s: string) => string) => Promise<unknown>).call(
        self,
        't',
        (s) => s
      );
    expect(await settle(call(provider(100, 'CREATING').self), 600_000)).toMatchObject({
      error: expect.any(Error),
    });
    setResolvedResourceTimeouts({ perTypeMs: { 'AWS::DynamoDB::Table': 2 * HOUR_MS } });
    expect(await settle(call(provider(100, 'CREATING').self), 600_000)).toMatchObject({
      ok: expect.anything(),
    });
  });
});

describe('DynamoDB global table waits rise with a raised value, as the table ones do (#8742)', () => {
  const GT = 'AWS::DynamoDB::GlobalTable';

  /** A fake provider whose table (or replica) turns ACTIVE after `polls` reads. */
  function provider(polls: number, pending: string): unknown {
    let reads = 0;
    return {
      logger,
      dynamoDBClient: {
        send: () => {
          reads++;
          const status = reads > polls ? 'ACTIVE' : pending;
          return Promise.resolve({
            Table: { TableStatus: status, Replicas: [{ RegionName: 'eu-west-1', ReplicaStatus: status }] },
          });
        },
      },
    };
  }

  async function settle(p: Promise<unknown>): Promise<unknown> {
    const done = p.then((v) => ({ ok: v }), (e: unknown) => ({ error: e }));
    await vi.advanceTimersByTimeAsync(1_000_000);
    return done;
  }

  const waits: ReadonlyArray<readonly [string, number, string, (self: unknown) => Promise<unknown>]> = [
    [
      'the create ACTIVE wait (sdkWaitPolls)',
      200,
      'CREATING',
      (self) =>
        (gtWaitForTableActive as (this: unknown, t: string, l: string) => Promise<unknown>).call(self, 't', 'Gt'),
    ],
    [
      'the replica ACTIVE wait (sdkWaitPolls)',
      700,
      'CREATING',
      (self) =>
        (gtWaitForReplicaActive as (this: unknown, t: string, r: string, l: string) => Promise<unknown>).call(
          self,
          't',
          'eu-west-1',
          'Gt'
        ),
    ],
    [
      'the update ACTIVE wait (beginDeleteWait with the type)',
      700,
      'UPDATING',
      (self) =>
        (gtWaitForTableActiveAfterUpdate as (this: unknown, t: string, l: string) => Promise<unknown>).call(
          self,
          't',
          'Gt'
        ),
    ],
  ];

  for (const [name, polls, pending, run] of waits) {
    it(`${name} gives up at its own count with no flag, and polls on under an explicit 2 h value`, async () => {
      vi.useFakeTimers();
      expect(await settle(run(provider(polls, pending)))).toMatchObject({ error: expect.any(Error) });
      setResolvedResourceTimeouts({ perTypeMs: { [GT]: 2 * HOUR_MS } });
      expect(await settle(run(provider(polls, pending)))).toHaveProperty('ok');
    });
  }
});
