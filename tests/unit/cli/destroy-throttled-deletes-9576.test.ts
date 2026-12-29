import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import fc from 'fast-check';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { LockManager } from '../../../src/state/lock-manager.js';
import type { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import type { AwsClients } from '../../../src/utils/aws-clients.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

/**
 * go-to-k/cdkd#9576 (recurrence of #4774): AWS admits only a few writes a second
 * for some types. A destroy sends every ready delete at once, so in a wide stack
 * most of them wait out throttles. Such a delete was never refused, so it must
 * not be reported as failed while its turn can still come.
 */

vi.mock('../../../src/utils/logger.js', () => {
  const logger: Record<string, unknown> = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
  logger['child'] = () => logger;
  return { getLogger: () => logger };
});
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({ ProviderRegistry: vi.fn() }));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(),
  setAwsClients: vi.fn(),
  getAwsClients: vi.fn(),
}));
vi.mock('../../../src/utils/live-renderer.js', () => ({
  getLiveRenderer: () => ({
    start: vi.fn(),
    stop: vi.fn(),
    addTask: vi.fn(),
    removeTask: vi.fn(),
    updateTaskLabel: vi.fn(),
    printAbove: (write: () => void) => write(),
  }),
}));

import { runDestroyForStack } from '../../../src/cli/commands/destroy-runner.js';
import { THROTTLED_DELETE_BUDGET_MS } from '../../../src/cli/commands/destroy-runner/delete-retry.js';
import { isTerminalDeleteFailure } from '../../../src/provisioning/providers/deletion-protection-compensation.js';
import { markRedactedCause } from '../../../src/deployment/retryable-errors.js';
import { CloudControlOperationFailedError } from '../../../src/provisioning/cloud-control/shared.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';

const named = (name: string, message: string, extra: object = {}): Error =>
  Object.assign(new Error(message), { name, ...extra });

/** Every spelling AWS and Cloud Control give a throttle, bare and as a provider wraps it. */
const THROTTLES: readonly (() => Error)[] = [
  () => named('Throttling', 'Rate exceeded'),
  () => named('ThrottlingException', 'Rate exceeded'),
  () => named('TooManyRequestsException', 'Too Many Requests'),
  () => named('SomeServiceError', 'slow down', { $metadata: { httpStatusCode: 429 } }),
  () => named('ProvisioningError', 'Handler failed: Rate exceeded'),
  () => new CloudControlOperationFailedError('no wording', 'AWS::X::Y', 'R', 'R', 'Throttling', 'DELETE'),
];
const TYPES = [
  'AWS::Route53::RecordSet',
  'AWS::Logs::LogGroup',
  'AWS::SSM::Parameter',
  'AWS::Lightsail::Alarm',
] as const;

const wrapped = (id: string, cause: Error): Error =>
  markRedactedCause(
  new ProvisioningError(`Failed to delete ${id}: ${cause.name}`, 'AWS::X::Y', id, id, cause)
  );

function stateOf(ids: readonly string[]): StackState {
  const resources: Record<string, ResourceState> = {};
  ids.forEach((id, i) => {
    resources[id] = {
      physicalId: id,
      resourceType: TYPES[i % TYPES.length]!,
      properties: {},
      attributes: {},
      dependencies: [],
    };
  });
  return {
    version: 8,
    stackName: 'Wide',
    region: 'us-east-1',
    resources,
    outputs: {},
    lastModified: 1,
  };
}

async function destroy(
  count: number,
  send: (id: string) => Promise<void>,
  options: { timeoutMs?: number; removeProtection?: boolean; interruptAtMs?: number } = {}
) {
  const ids = Array.from({ length: count }, (_, i) => `R${i}`);
  const state = stateOf(ids);
  const startedAt = Date.now();
  const saveState = vi.fn().mockResolvedValue('"etag"');
  let sending = false;
  const deleteOne = (id: string): Promise<void> => {
    sending = true;
    return send(id);
  };
  const pending = runDestroyForStack('Wide', state, {
    stateBackend: {
      saveState,
      deleteState: vi.fn().mockResolvedValue(undefined),
      getState: vi.fn(async () => ({ state: stateOf(ids), etag: 'e' })),
      listStacks: vi.fn().mockResolvedValue([]),
    } as unknown as S3StateBackend,
    lockManager: {
      acquireLock: vi.fn().mockResolvedValue(true),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    } as unknown as LockManager,
    providerRegistry: {
      getProviderFor: () => ({ provider: { delete: deleteOne }, provisionedBy: 'sdk' }),
    } as unknown as ProviderRegistry,
    baseAwsClients: {} as AwsClients,
    baseRegion: 'us-east-1',
    stateBucket: 'test-bucket',
    exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) } as never,
    skipConfirmation: true,
    ...(options.timeoutMs !== undefined && {
      resourceTimeoutMs: options.timeoutMs,
      resourceWarnAfterMs: options.timeoutMs / 2,
    }),
    ...(options.removeProtection === true && { removeProtection: true }),
  });
  let settledAt: number | undefined;
  const done = pending.finally(() => (settledAt = Date.now()));
  // Module loading is real I/O: advance the fake clock only once a delete was sent.
  await vi.waitFor(() => expect(sending || settledAt !== undefined).toBe(true), 30_000);
  for (let guard = 0; settledAt === undefined && guard < 5_000; guard++) {
    if (options.interruptAtMs !== undefined && Date.now() - startedAt >= options.interruptAtMs) {
      options.interruptAtMs = undefined;
      process.emit('SIGINT');
    }
    await vi.advanceTimersByTimeAsync(500);
  }
  if (settledAt === undefined) throw new Error(`still destroying after ${Date.now() - startedAt} ms`);
  return { result: await done, elapsedMs: settledAt! - startedAt, saveState };
}

/** AWS admitting `perSecond` deletes a second, the rest throttled. */
function rateLimited(perSecond: number, throttleOf: (id: string) => Error) {
  const admitted = new Map<number, number>();
  const deleted = new Set<string>();
  const send = async (id: string): Promise<void> => {
    await Promise.resolve();
    const second = Math.floor(Date.now() / 1_000);
    const used = admitted.get(second) ?? 0;
    if (used >= perSecond) throw throttleOf(id);
    admitted.set(second, used + 1);
    deleted.add(id);
  };
  return { send, deleted };
}

describe('a destroy waits out throttled deletes (go-to-k/cdkd#9576)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('deletes every resource of any wide stack AWS admits slowly, on every throttle spelling', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 120 }),
        fc.integer({ min: 1, max: 6 }),
        fc.nat({ max: THROTTLES.length - 1 }),
        fc.boolean(),
        async (count, perSecond, shape, wrap) => {
          const { send, deleted } = rateLimited(perSecond, (id) =>
            wrap ? wrapped(id, THROTTLES[shape]!()) : THROTTLES[shape]!()
          );
          const { result } = await destroy(count, send);
          expect(result.errorCount).toBe(0);
          expect(deleted.size).toBe(count);
        }
      ),
      { numRuns: 12, examples: [[300, 5, 0, true]] }
    );
  }, 60_000);

  it('gives up on a throttle that never clears once its budget is spent', async () => {
    const send = vi.fn(async () => {
      throw named('ThrottlingException', 'Rate exceeded');
    });
    const { result, elapsedMs, saveState } = await destroy(1, send);
    expect(result.errorCount).toBe(1);
    // AWS refused it, so no later command is told it may still be running.
    expect(JSON.stringify(saveState.mock.calls.at(-1))).not.toContain('destroyUnsettled');
    expect(elapsedMs).toBeGreaterThan(THROTTLED_DELETE_BUDGET_MS - 30_000);
    expect(elapsedMs).toBeLessThan(THROTTLED_DELETE_BUDGET_MS + 30_000);
  });

  it('counts the waits, not a delete that ran long before AWS throttled it', async () => {
    let sent = 0;
    const send = vi.fn(async () => {
      if (++sent === 2) await new Promise((resolve) => setTimeout(resolve, 660_000));
      if (sent < 4) throw named('ThrottlingException', 'Rate exceeded');
    });
    const { result } = await destroy(1, send);
    expect(result.deletedCount).toBe(1);
  });

  it('stops at the resource timeout before the budget', async () => {
    const send = vi.fn(async () => {
      throw named('ThrottlingException', 'Rate exceeded');
    });
    const { result, elapsedMs, saveState } = await destroy(1, send, { timeoutMs: 60_000 });
    expect(result.errorCount).toBe(1);
    expect(JSON.stringify(saveState.mock.calls.at(-1))).not.toContain('destroyUnsettled');
    expect(send.mock.calls.length).toBeGreaterThan(2);
    expect(elapsedMs).toBeLessThanOrEqual(62_000);
  });

  it('a Cloud Control handler throttle stopped by the deadline may still be running', async () => {
    const send = vi.fn(async () => {
      throw new CloudControlOperationFailedError('m', 'AWS::X::Y', 'R0', 'R0', 'Throttling', 'DELETE');
    });
    const { saveState } = await destroy(1, send, { timeoutMs: 60_000 });
    expect(JSON.stringify(saveState.mock.calls.at(-1))).toContain('destroyUnsettled');
  });

  it('keeps 3 retries for a refusal that is not a throttle, throttles between them aside', async () => {
    let refused = 0;
    let sent = 0;
    const send = vi.fn(async () => {
      if (sent++ % 2 === 0) throw named('ThrottlingException', 'Rate exceeded');
      refused++;
      throw named('DependencyViolation', 'DependencyViolation: resource sg-1 has a dependent object');
    });
    const { result } = await destroy(1, send);
    expect(result.errorCount).toBe(1);
    expect(refused).toBe(4);
  });

  it('a Ctrl-C ends the wait instead of sending again', async () => {
    const send = vi.fn(async () => {
      throw named('ThrottlingException', 'Rate exceeded');
    });
    const { result, elapsedMs } = await destroy(1, send, { interruptAtMs: 40_000 });
    expect(elapsedMs).toBeLessThan(43_000);
    expect(result.interrupted || result.errorCount > 0).toBe(true);
    expect(result.deletedCount).toBe(0);
  });

  it('under --remove-protection every attempt but the last is answered as not final', async () => {
    const answers: boolean[] = [];
    const send = vi.fn(async () => {
      const error = named('ThrottlingException', 'Rate exceeded');
      answers.push(isTerminalDeleteFailure(error));
      throw wrapped('R0', error);
    });
    await destroy(1, send, { removeProtection: true });
    expect(answers.length).toBeGreaterThan(10);
    expect(answers.slice(0, -1).every((final) => !final)).toBe(true);
    expect(answers.at(-1)).toBe(true);
  });

  it('under --remove-protection a Ctrl-C still sends the promised attempt', async () => {
    const answers: boolean[] = [];
    const send = vi.fn(async () => {
      const error = named('ThrottlingException', 'Rate exceeded');
      answers.push(isTerminalDeleteFailure(error));
      throw error;
    });
    await destroy(1, send, { removeProtection: true, interruptAtMs: 40_000 });
    expect(answers.at(-1)).toBe(true);
    expect(answers.filter(Boolean)).toHaveLength(1);
  });

  it('under --remove-protection the attempt sent after a Ctrl-C is the last, however it fails', async () => {
    const answers: boolean[] = [];
    // AWS's answer changes with the Ctrl-C itself, so no retry falls between the two.
    let interrupted = false;
    process.once('SIGINT', () => (interrupted = true));
    const send = vi.fn(async () => {
      const error =
        !interrupted
          ? named('ThrottlingException', 'Rate exceeded')
          : named('DependencyViolation', 'DependencyViolation: has a dependent object (key not found)');
      answers.push(isTerminalDeleteFailure(error));
      throw error;
    });
    const startedAt = Date.now();
    const { result } = await destroy(1, send, { removeProtection: true, interruptAtMs: 40_000 });
    expect(result.deletedCount).toBe(0);
    expect(answers.slice(0, -1).every((final) => !final)).toBe(true);
    expect(answers.at(-1)).toBe(true);
    expect(Date.now() - startedAt).toBeLessThan(65_000);
  });
});
