import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

/**
 * go-to-k/cdkd#7523: a failure-path state save whose conditional write failed
 * retries under the record's current ETag ONLY when the record is this
 * process's own last write (a PUT that landed with its answer lost). A record
 * another process wrote — reachable once this process lost its stack lock —
 * is never overwritten, and neither is one that cannot be re-read.
 *
 * The helper is pinned here, plus the deploy engine's output-failure save
 * (`persistStateAfterOutputFailure`). The other three sites are pinned beside
 * their own harnesses: `deploy-engine-partial-save-cross-stack-reads.test.ts`
 * (post-rollback save), `nested-child-journal.test.ts` (nested child revert)
 * and `cli/commands/rollback.test.ts` (`cdkd rollback`).
 */

const logSpy = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const fns = { ...logSpy, setLevel: vi.fn(), child: () => fns };
  return { getLogger: () => fns };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { persistStateAfterOutputFailure } from '../../../src/deployment/deploy-engine/execute.js';
import {
  retryStateSaveOverOwnWrite,
  StateOverwriteRefusedError,
} from '../../../src/state/state-save-conflict.js';
import type { StackState } from '../../../src/types/state.js';

const STACK = 'MyStack';
const REGION = 'us-east-1';

const preconditionFailed = () =>
  Object.assign(new Error('At least one of the pre-conditions failed'), {
    name: 'PreconditionFailed',
  });

function backendWith(read: unknown) {
  return {
    saveState: vi.fn().mockRejectedValueOnce(preconditionFailed()).mockResolvedValue('"after"'),
    getState: vi.fn(),
    readOwnStateWrite:
      read instanceof Error ? vi.fn().mockRejectedValue(read) : vi.fn().mockResolvedValue(read),
    stackRef: vi.fn((stack: string, region: string) => `${stack} (${region})`),
  };
}

const state = (): StackState =>
  ({ version: 1, stackName: STACK, resources: {}, outputs: {}, lastModified: 0 }) as unknown as StackState;

describe('retryStateSaveOverOwnWrite (go-to-k/cdkd#7523)', () => {
  it('saves over its own write under the re-read ETag', async () => {
    const backend = backendWith({ kind: 'own', etag: '"own"' });
    backend.saveState.mockReset().mockResolvedValue('"after"');
    const s = state();
    await expect(retryStateSaveOverOwnWrite(backend as never, STACK, REGION, s)).resolves.toBe('"after"');
    expect(backend.saveState).toHaveBeenCalledWith(STACK, REGION, s, { expectedEtag: '"own"' });
  });

  for (const [label, read, pattern] of [
    ['another process wrote the record', { kind: 'foreign' }, /changed by another process/],
    ['the record is gone', { kind: 'absent' }, /no longer exists/],
    [
      'the record cannot be read',
      { kind: 'unreadable', error: new Error('SlowDown') },
      /could not be re-read/,
    ],
    ['the read itself throws', new Error('boom'), /could not be re-read/],
  ] as const) {
    it(`refuses without writing when ${label}`, async () => {
      const backend = backendWith(read);
      backend.saveState.mockReset();
      const thrown = await retryStateSaveOverOwnWrite(backend as never, STACK, REGION, state()).catch(
        (e: unknown) => e
      );
      expect(thrown).toBeInstanceOf(StateOverwriteRefusedError);
      expect((thrown as Error).message).toMatch(pattern);
      expect((thrown as Error).message).toContain(`Did not overwrite the state of stack ${STACK} (${REGION})`);
      expect(backend.saveState).not.toHaveBeenCalled();
    });
  }
});

function makeEngine(stateBackend: Record<string, unknown>): InstanceType<typeof DeployEngine> {
  return new DeployEngine(
    stateBackend as unknown as never,
    {
      acquireLockWithRetry: vi.fn().mockResolvedValue(true),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    } as unknown as never,
    {} as unknown as never,
    {} as unknown as never,
    {
      getProvider: vi.fn(),
      getProviderFor: vi.fn(),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      ccRouteUnavailableReason: vi.fn().mockReturnValue(undefined),
    } as unknown as never,
    {},
    REGION
  );
}

function warned(): string {
  return logSpy.warn.mock.calls.map((c) => String(c[0])).join('\n');
}

describe('persistStateAfterOutputFailure retries only over its own write (go-to-k/cdkd#7523)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('(a) a record another process wrote is not overwritten, and the save warns', async () => {
    const backend = backendWith({ kind: 'foreign' });
    await persistStateAfterOutputFailure(makeEngine(backend), STACK, state(), {}, '"mine"', false);
    // Only the first conditional attempt; the fresh-ETag re-PUT is gone.
    expect(backend.saveState).toHaveBeenCalledTimes(1);
    expect(backend.saveState.mock.calls[0]![3]).toEqual({ expectedEtag: '"mine"', migrateLegacy: false });
    expect(backend.getState).not.toHaveBeenCalled();
    expect(warned()).toContain('Failed to save state after output resolution failure: Did not overwrite');
    expect(warned()).toContain('changed by another process');
    expect(warned()).toContain('run deploy again to reconcile');
  });

  it('(b) its own write with a lost answer is saved over under the re-read ETag', async () => {
    const backend = backendWith({ kind: 'own', etag: '"landed"' });
    await persistStateAfterOutputFailure(makeEngine(backend), STACK, state(), {}, '"mine"', false);
    expect(backend.saveState).toHaveBeenCalledTimes(2);
    expect(backend.saveState.mock.calls[1]![3]).toEqual({ expectedEtag: '"landed"' });
    expect(logSpy.warn).not.toHaveBeenCalled();
    expect(logSpy.debug.mock.calls.map((c) => String(c[0]))).toContain(
      'State saved after output resolution failure (retry succeeded)'
    );
  });

  it('(c) a record that cannot be re-read is not overwritten', async () => {
    const backend = backendWith({ kind: 'unreadable', error: new Error('SlowDown') });
    await persistStateAfterOutputFailure(makeEngine(backend), STACK, state(), {}, '"mine"', false);
    expect(backend.saveState).toHaveBeenCalledTimes(1);
    expect(warned()).toContain('could not be re-read to confirm this process wrote it last');
  });
});
