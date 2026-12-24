import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { DeleteConnectionCommand } from '@aws-sdk/client-glue';

// go-to-k/cdkd#9121: AWS refuses to delete a connection while it still tests it, which the create
// does not wait for. Rollback, destroy and replacement cleanup all delete through this method.

const { mockSend, info } = vi.hoisted(() => ({ mockSend: vi.fn(), info: vi.fn() }));

vi.mock('@aws-sdk/client-glue', async () => ({
  ...(await vi.importActual<typeof import('@aws-sdk/client-glue')>('@aws-sdk/client-glue')),
  GlueClient: vi.fn(() => ({
    send: mockSend,
    config: { region: () => Promise.resolve('us-east-1') },
  })),
}));
vi.mock('../../../src/utils/logger.js', () => {
  const child = { debug: vi.fn(), info, warn: vi.fn(), error: vi.fn(), child: () => child };
  return { getLogger: () => child };
});

import { GlueConnectionProvider } from '../../../src/provisioning/providers/glue-provider.js';
import {
  disarmInterruptWatchForTests,
  interruptWatchTestSeam,
  isInterruptedWaitError,
  resetInterruptWatchLatch,
} from '../../../src/provisioning/interrupt-watch.js';
import { isRetryableDeleteFailure } from '../../../src/deployment/retryable-errors.js';
import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';

const TYPE = 'AWS::Glue::Connection';
const refusal = (message: string, name = 'InvalidInputException') =>
  Object.assign(new Error(message), { name });
const testing = () => refusal('Connection conn is in progress and cannot be deleted.');
const remove = () => new GlueConnectionProvider().delete('C', 'conn', TYPE, {});

describe('deleting a Glue connection AWS is still testing (go-to-k/cdkd#9121)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockSend.mockReset();
    info.mockReset();
  });
  afterEach(() => vi.useRealTimers());

  it('waits longer than the measured test, says so once, and deletes', async () => {
    const start = Date.now();
    const measured = 277_000;
    mockSend.mockImplementation(async () => {
      if (Date.now() - start < measured) throw testing();
      return {};
    });
    const done = remove();
    await vi.advanceTimersByTimeAsync(measured + 10_000);
    await expect(done).resolves.toBeUndefined();
    expect(info).toHaveBeenCalledTimes(1);
    expect(mockSend.mock.calls.every(([command]) => command instanceof DeleteConnectionCommand)).toBe(true);
  });

  it('does not wait when AWS deletes the connection at once', async () => {
    mockSend.mockResolvedValue({});
    await remove();
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(info).not.toHaveBeenCalled();
  });

  it('counts a connection that goes away while it waits as deleted', async () => {
    const { EntityNotFoundException } = await import('@aws-sdk/client-glue');
    mockSend
      .mockRejectedValueOnce(testing())
      .mockRejectedValueOnce(new EntityNotFoundException({ message: 'gone', $metadata: {} }));
    const done = remove();
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(done).resolves.toBeUndefined();
  });

  it.each([
    ['another refusal with that name', refusal('Connection conn is used by a job')],
    ['that text under another name', refusal(testing().message, 'AccessDeniedException')],
  ])('sends once for %s', async (_label, error) => {
    mockSend.mockRejectedValue(error);
    await expect(remove()).rejects.toThrow(/Failed to delete Glue Connection C/);
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  it('fails with the refusal when the test never ends', async () => {
    mockSend.mockRejectedValue(testing());
    const failed = expect(remove()).rejects.toMatchObject({ cause: { message: testing().message } });
    await vi.advanceTimersByTimeAsync(16 * 60_000);
    await failed;
    // One at once, then one per 10 s, none at or after 15 minutes.
    expect(mockSend).toHaveBeenCalledTimes(90);
  });

  it('stops at the resource timeout', async () => {
    mockSend.mockRejectedValue(testing());
    const failed = expect(
      withResourceDeadline(remove, {
        warnAfterMs: 20_000,
        timeoutMs: 30_000,
        onWarn: () => undefined,
        onTimeout: () => new Error('timed out'),
      } as never)
    ).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(60_000);
    await failed;
    const sends = mockSend.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mockSend).toHaveBeenCalledTimes(sends);
  });

  it('stops on Ctrl-C, and deletes on the next run', async () => {
    interruptWatchTestSeam.commandOwnsInterrupts = () => true;
    try {
      mockSend.mockRejectedValue(testing());
      const outcome = remove().catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(3_000);
      process.emit('SIGINT');
      await vi.advanceTimersByTimeAsync(10_000);
      expect(isInterruptedWaitError(await outcome)).toBe(true);
      const sends = mockSend.mock.calls.length;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(mockSend).toHaveBeenCalledTimes(sends);

      resetInterruptWatchLatch();
      mockSend.mockReset().mockRejectedValueOnce(testing()).mockResolvedValue({});
      const again = remove();
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(again).resolves.toBeUndefined();
    } finally {
      delete interruptWatchTestSeam.commandOwnsInterrupts;
      disarmInterruptWatchForTests();
    }
  });

  it('sends nothing more when the machine slept through the bound', async () => {
    mockSend.mockRejectedValue(testing());
    const failed = expect(remove()).rejects.toThrow(/in progress and cannot be deleted/);
    await vi.advanceTimersByTimeAsync(1_000);
    vi.setSystemTime(Date.now() + 20 * 60_000);
    await vi.advanceTimersByTimeAsync(10_000);
    await failed;
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  // The outer delete loops read the whole text, and the logical id is part of it.
  it.each(['interrupted', 'out of time'])('is not sent again by an outer loop once %s', async (how) => {
    interruptWatchTestSeam.commandOwnsInterrupts = () => true;
    try {
      mockSend.mockRejectedValue(testing());
      const outcome = new GlueConnectionProvider()
        .delete('DependencyViolationConnection', 'conn', TYPE, {})
        .catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(3_000);
      if (how === 'interrupted') process.emit('SIGINT');
      await vi.advanceTimersByTimeAsync(16 * 60_000);
      const error = await outcome;
      expect((error as Error).message).toContain('DependencyViolationConnection');
      expect(isRetryableDeleteFailure(error)).toBe(false);
    } finally {
      delete interruptWatchTestSeam.commandOwnsInterrupts;
      disarmInterruptWatchForTests();
    }
  });
});
