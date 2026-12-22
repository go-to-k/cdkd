/**
 * go-to-k/cdkd#8869: what a Cloud Control operation of up to 2 hours meets on
 * its way. The provider itself gives its row the longer default deadline, a
 * `--remove-protection` record outlasts one attempt, and Ctrl-C ends the re-poll
 * of a journaled create.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const mocks = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () =>
    new Proxy(
      {},
      { get: () => ({ send: mocks.send, config: { region: async () => 'us-east-1' } }) }
    ),
}));
vi.mock('../../../src/utils/logger.js', () => {
  const l: Record<string, unknown> = {};
  for (const k of ['debug', 'info', 'warn', 'error']) l[k] = vi.fn();
  l['child'] = () => l;
  return { getLogger: () => l };
});

import { withOptionalResourceDeadline } from '../../../src/deployment/optional-resource-deadline.js';
import { enclosingDeadlineRemainingMs } from '../../../src/deployment/resource-deadline.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import {
  interruptWatchTestSeam,
  isInterruptedWaitError,
  resetInterruptWatchLatch,
  startInterruptWatch,
} from '../../../src/provisioning/interrupt-watch.js';
import {
  ProtectionFlipRegistry,
  deleteWithProtectionCompensation,
  logGroupProtectionSite,
} from '../../../src/provisioning/providers/deletion-protection-compensation.js';
import {
  clearResolvedResourceTimeouts,
  setResolvedResourceTimeouts,
} from '../../../src/provisioning/resource-timeout-registry.js';

const MIN = 60_000;
const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;

beforeEach(() => void mocks.send.mockReset());
afterEach(() => {
  clearResolvedResourceTimeouts();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('CloudControlProvider raises the default deadline of the row it runs in', () => {
  const entries: Array<
    [string, number, (p: CloudControlProvider) => Promise<unknown>]
  > = [
    // Types whose other two operations have another limit.
    ['create', 60, (p) => p.create('R', 'AWS::BedrockAgentCore::Memory', { Name: 'e' })],
    ['update', 135, (p) => p.update('R', 'e', 'AWS::DMS::ReplicationInstance', { Name: 'e', A: 2 }, { Name: 'e', A: 1 })],
    ['delete', 45, (p) => p.delete('R', 'e', 'AWS::MSK::Cluster', { Name: 'e' })],
  ];

  it.each(entries)('%s: %i minutes', async (_op, minutes, call) => {
    const denied = Object.assign(new Error('denied'), { name: 'AccessDeniedException' });
    /** The minutes left when the provider first reaches AWS, which refuses it. */
    const run = async (isDefault: boolean): Promise<number | undefined> => {
      let left: number | undefined;
      mocks.send.mockImplementation(async () => {
        left ??= Math.round(enclosingDeadlineRemainingMs() / MIN);
        throw denied;
      });
      await withOptionalResourceDeadline(() => call(new CloudControlProvider()), {
        warnAfterMs: MIN,
        timeoutMs: 30 * MIN,
        isDefault,
        onTimeout: () => new Error('deadline'),
      }).catch(() => undefined);
      return left;
    };
    expect(await run(true)).toBe(minutes);
    expect(await run(false)).toBe(30);
  });
});

describe('the --remove-protection record outlasts the longest attempt', () => {
  /** Turns the guard off, fails retryably after `minutes`, then is refused for good. */
  async function reEnabledAfter(minutes: number): Promise<number> {
    let now = 0;
    const registry = new ProtectionFlipRegistry();
    const reEnable = vi.fn(() => Promise.resolve());
    let guardOn = true;
    const attempt = (failure: Error): Promise<unknown> =>
      deleteWithProtectionCompensation({
        registry,
        key: 'k',
        clock: () => now,
        run: async (flip) => {
          if (guardOn) flip.flippedOffByThisRun = true;
          guardOn = false;
          now += minutes * MIN;
          throw failure;
        },
        compensation: {
          logicalId: 'R',
          physicalId: '/lg',
          logger,
          site: logGroupProtectionSite('/lg', 'us-east-1'),
          reEnable,
        },
      }).catch((e: unknown) => e);
    await attempt(Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' }));
    expect(reEnable).not.toHaveBeenCalled();
    await attempt(Object.assign(new Error('denied'), { name: 'AccessDeniedException' }));
    return reEnable.mock.calls.length;
  }

  it.each([40, 134])('a retry after %i minutes still turns the guard back on', async (minutes) => {
    expect(await reEnabledAfter(minutes)).toBe(1);
  });

  it.each([{ globalMs: 300 * MIN }, { perTypeMs: { 'AWS::NeptuneGraph::Graph': 300 * MIN } }])(
    'and after 4 hours under %j',
    async (flags) => {
      setResolvedResourceTimeouts(flags);
      expect(await reEnabledAfter(240)).toBe(1);
    }
  );
});

describe('Ctrl-C ends the re-poll of a journaled create', () => {
  const inProgress = { ProgressEvent: { OperationStatus: 'IN_PROGRESS', Operation: 'CREATE' } };
  const owner = (): void => {};
  beforeEach(() => {
    interruptWatchTestSeam.commandOwnsInterrupts = () => true;
    process.on('SIGINT', owner);
  });
  afterEach(() => {
    process.removeListener('SIGINT', owner);
    resetInterruptWatchLatch();
    delete interruptWatchTestSeam.commandOwnsInterrupts;
  });

  it('within a second of the signal, and the next request is not read at all', async () => {
    let now = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    mocks.send.mockResolvedValue(inProgress);
    const provider = new CloudControlProvider();
    let pressedAt: number | undefined;
    vi.spyOn(provider, 'sleep').mockImplementation(async (ms) => {
      now += ms;
      if (pressedAt === undefined && now >= 20 * MIN) {
        pressedAt = now;
        process.emit('SIGINT');
      }
    });
    const first = await provider
      .resumeAbandonedRequest('tok-1', 'A', 'AWS::MSK::Cluster')
      .catch((e: unknown) => e);
    expect(isInterruptedWaitError(first)).toBe(true);
    expect(now - pressedAt!).toBeLessThanOrEqual(1_000);
    const reads = mocks.send.mock.calls.length;
    const second = await provider
      .resumeAbandonedRequest('tok-2', 'B', 'AWS::MSK::Cluster')
      .catch((e: unknown) => e);
    expect(isInterruptedWaitError(second)).toBe(true);
    expect(mocks.send).toHaveBeenCalledTimes(reads);
  });

  it('leaves the poll of an operation this run sent to finish', async () => {
    startInterruptWatch('arm').dispose();
    process.emit('SIGINT');
    mocks.send
      .mockResolvedValueOnce(inProgress)
      .mockResolvedValue({ ProgressEvent: { OperationStatus: 'SUCCESS', Identifier: 'c' } });
    const provider = new CloudControlProvider();
    vi.spyOn(provider, 'sleep').mockResolvedValue(undefined);
    const event = await provider.waitForOperation('tok', 'C', 'CREATE', 'AWS::MSK::Cluster');
    expect(event.Identifier).toBe('c');
  });
});
