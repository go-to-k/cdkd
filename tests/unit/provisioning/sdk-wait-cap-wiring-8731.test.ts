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
