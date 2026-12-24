import { describe, it, expect, vi } from 'vite-plus/test';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { LockManager } from '../../../src/state/lock-manager.js';
import type { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import type { AwsClients } from '../../../src/utils/aws-clients.js';
import type { StackState } from '../../../src/types/state.js';

/**
 * go-to-k/cdkd#8836: once `--resource-timeout` has reported a destroy's delete
 * as timed out, the destroy runner's retry loop starts no new attempt behind
 * it. Before the fix it slept and re-sent the delete twice more (a security
 * group refused `DependencyViolation` kept the run alive for minutes past the
 * reported timeout).
 */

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
vi.mock('../../../src/utils/live-renderer.js', () => ({
  getLiveRenderer: () => ({
    start: vi.fn(),
    stop: vi.fn(),
    addTask: vi.fn(),
    removeTask: vi.fn(),
    updateTaskLabel: vi.fn(),
    printAbove: (fn: () => void) => fn(),
  }),
}));

import { runDestroyForStack } from '../../../src/cli/commands/destroy-runner.js';
import { getLogger } from '../../../src/utils/logger.js';
import { loadProviderClasses } from '../../../src/provisioning/register-providers.js';
import { isTerminalDeleteFailure } from '../../../src/provisioning/providers/deletion-protection-compensation/flip-record.js';

await loadProviderClasses();

const dependencyViolation = (): Error =>
  Object.assign(new Error('DependencyViolation: resource sg-1 has a dependent object'), {
    name: 'DependencyViolation',
  });

function run(
  timeoutMs: number,
  attemptMs = 150,
  logicalId = 'Sg',
  removeProtection = false,
  asks = true
) {
  // Each attempt takes `attemptMs` and is refused with a retryable refusal;
  // `terminal` records what the `--remove-protection` compensation would ask
  // of it (is this the loop's last attempt?).
  const terminal: boolean[] = [];
  const sentAt: number[] = [];
  const provider = {
    delete: vi.fn(() => {
      sentAt.push(Date.now());
      // Asked in the call's own async context (a fake timer's callback does
      // not carry it).
      // Worded as the security group provider words it: naming the logical id.
      const error = Object.assign(dependencyViolation(), {
        message: `Failed to delete SecurityGroup ${logicalId}: DependencyViolation: resource sg-1 has a dependent object`,
      });
      if (asks) terminal.push(isTerminalDeleteFailure(error));
      return new Promise((_resolve, reject) => setTimeout(() => reject(error), attemptMs));
    }),
  };
  const state: StackState = {
    version: 7,
    stackName: 'S',
    region: 'us-east-1',
    resources: {
      [logicalId]: {
        physicalId: 'sg-1',
        resourceType: 'AWS::EC2::SecurityGroup',
        properties: {},
        attributes: {},
        dependencies: [],
        provisionedBy: 'sdk',
      },
    },
    outputs: {},
    exportNames: [],
    lastModified: 0,
  };
  const ctx = {
    stateBackend: {
      deleteState: vi.fn().mockResolvedValue(undefined),
      getState: vi.fn(async () => ({ state, etag: 'e' })),
      saveState: vi.fn().mockResolvedValue('e2'),
    } as unknown as S3StateBackend,
    lockManager: {
      acquireLock: vi.fn().mockResolvedValue(true),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    } as unknown as LockManager,
    providerRegistry: {
      getProviderFor: vi.fn(() => ({ provider, provisionedBy: 'sdk' })),
    } as unknown as ProviderRegistry,
    baseAwsClients: {} as unknown as AwsClients,
    baseRegion: 'us-east-1',
    stateBucket: 'state-bucket',
    exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) } as never,
    skipConfirmation: true,
    resourceWarnAfterMs: 20,
    resourceTimeoutMs: timeoutMs,
    ...(removeProtection && { removeProtection: true }),
  };
  return { provider, terminal, sentAt, done: runDestroyForStack('S', state, ctx) };
}

describe('destroy runner: no new delete attempt after --resource-timeout (#8836)', () => {
  it('sends the delete once when the deadline fired during the first attempt', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const { provider, done } = run(100);
      // The destroy reaches the delete through real I/O; only then move time.
      await vi.waitFor(() => expect(provider.delete).toHaveBeenCalled());
      // Past the timeout, the first attempt's refusal, and the whole 5 s + 10 s
      // + 20 s backoff the loop would otherwise sleep.
      await vi.advanceTimersByTimeAsync(40_000);
      const result = await done;
      expect(result.errorCount).toBe(1);
      expect(provider.delete).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('still retries a retryable refusal inside the deadline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const { provider, done } = run(60_000);
      await vi.waitFor(() => expect(provider.delete).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(40_000);
      const result = await done;
      expect(result.errorCount).toBe(1);
      expect(provider.delete).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('sends no attempt whose backoff would end past the deadline, and calls that attempt final', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      // 3 s deadline, attempts refused at once: the first backoff (5 s) would
      // end past it, so there is no second attempt and the first is the last.
      const { provider, terminal, done } = run(3_000, 1);
      await vi.waitFor(() => expect(provider.delete).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(40_000);
      const result = await done;
      expect(result.errorCount).toBe(1);
      expect(provider.delete).toHaveBeenCalledTimes(1);
      // The compensation restores a stripped guard on a final failure.
      expect(terminal).toEqual([true]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('inside the deadline, only the last attempt is final', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const { provider, terminal, done } = run(600_000, 1);
      await vi.waitFor(() => expect(provider.delete).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(60_000);
      await done;
      expect(terminal).toEqual([false, false, false, true]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a refusal the deadline stopped is never read as already deleted, whatever the logical id', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const { provider, done } = run(3_000, 1, 'HandleNotFoundException');
      await vi.waitFor(() => expect(provider.delete).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(40_000);
      const result = await done;
      expect(result.errorCount).toBe(1);
      expect(result.deletedCount).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('sends every attempt it called non-final, and each starts before the deadline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      // 7 s: the first failure leaves room for a 5 s backoff (plus margin),
      // the second does not for 10 s.
      const { provider, terminal, sentAt, done } = run(7_000, 1);
      await vi.waitFor(() => expect(provider.delete).toHaveBeenCalled());
      const start = sentAt[0] ?? 0;
      await vi.advanceTimersByTimeAsync(40_000);
      await done;
      expect(terminal).toEqual([false, true]);
      expect(provider.delete).toHaveBeenCalledTimes(2);
      for (const t of sentAt) expect(t - start).toBeLessThan(7_000);
    } finally {
      vi.useRealTimers();
    }
  });

  // An event loop stalled past the margin: the deadline fires during a
  // backoff the loop promised an attempt after. Simulated by moving the clock
  // past the deadline from inside the "Retrying delete" log line.
  function stallDuringBackoff(): void {
    vi.mocked(getLogger().debug).mockImplementation((message: string) => {
      if (String(message).includes('Retrying delete')) vi.advanceTimersByTime(8_000);
    });
  }

  it('a stall past the margin: no attempt after the deadline fired', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      stallDuringBackoff();
      const { provider, terminal, done } = run(7_000, 1);
      await vi.waitFor(() => expect(provider.delete).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(40_000);
      const result = await done;
      expect(terminal).toEqual([false]);
      expect(provider.delete).toHaveBeenCalledTimes(1);
      expect(result.errorCount).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a stall past the margin under --remove-protection: the promised attempt still goes, so the guard is put back', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      stallDuringBackoff();
      const { provider, terminal, done } = run(7_000, 1, 'Sg', true);
      await vi.waitFor(() => expect(provider.delete).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(40_000);
      await done;
      // The second attempt's refusal is final: its compensation restores.
      expect(terminal).toEqual([false, true]);
      expect(provider.delete).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a stall past the margin under --remove-protection, on a type with no compensation: no attempt after the deadline fired', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      stallDuringBackoff();
      const { provider, done } = run(7_000, 1, 'Sg', true, false);
      await vi.waitFor(() => expect(provider.delete).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(40_000);
      await done;
      expect(provider.delete).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a margin: no retry whose start would land within a second of the deadline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      // 5.5 s leaves room for the 5 s backoff but not for it plus the margin.
      const { provider, terminal, done } = run(5_500, 1);
      await vi.waitFor(() => expect(provider.delete).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(40_000);
      await done;
      expect(terminal).toEqual([true]);
      expect(provider.delete).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
