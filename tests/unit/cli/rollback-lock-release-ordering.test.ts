import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', () => {
  const l = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => l,
  };
  return { getLogger: () => l };
});

vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));

const replayProvider = {
  delete: vi.fn(async () => undefined),
  update: vi.fn(async () => ({ physicalId: 'p' })),
};
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProviderFor: () => ({ provider: replayProvider }),
    setCustomResourceResponseBucket: vi.fn(),
  })),
}));

vi.mock('../../../src/cli/commands/deployment-events-run.js', () => ({
  startRunRecorder: () => ({ record: vi.fn(), finalize: vi.fn().mockResolvedValue(undefined) }),
}));

// Stops this file's `{}` stub leaking into the process-global AWS client set.
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(() => ({ destroy: vi.fn() })),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (_c: unknown, fn: () => unknown) => fn(),
  getAwsClients: vi.fn(() => ({})),
}));

vi.mock('../../../src/provisioning/nested-stack-context.js', () => ({
  withNestedStackContext: (_ctx: unknown, fn: () => unknown) => fn(),
}));

vi.mock('../../../src/provisioning/resource-name.js', () => ({
  fallbackNamePathFor: () => undefined,
  withNameGeneration: (_binding: unknown, fn: () => unknown) => fn(),
  isNameGeneration: (value: unknown) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0,
  stackInstanceNameSuffix: () => '000000000000',
  withStackScope: (_name: string, fn: () => unknown) => fn(),
  withSkipPrefix: (_skip: boolean, fn: () => unknown) => fn(),
  getCurrentSkipPrefix: () => true,
  explicitNamePropertyFor: () => undefined,
}));

const setupMock = vi.fn();
vi.mock('../../../src/cli/commands/state.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/cli/commands/state.js')>(
    '../../../src/cli/commands/state.js'
  );
  return {
    ...actual,
    setupStateBackend: (...args: unknown[]) => setupMock(...args),
  };
});

import { rollbackCommand } from '../../../src/cli/commands/rollback.js';
import { isInterruptWatchSigintListener } from '../../../src/provisioning/interrupt-watch.js';
import { getLogger } from '../../../src/utils/logger.js';

const REGION = 'us-east-1';
const STACK = 'S';

interface Observation {
  sigint: readonly unknown[];
  sigterm: readonly unknown[];
}

function installSetup(
  releaseLock: ReturnType<typeof vi.fn>,
  acquireLockWithRetry: ReturnType<typeof vi.fn> = vi.fn().mockResolvedValue(undefined)
): void {
  setupMock.mockResolvedValue({
    stateBackend: {
      listTopLevelPrefixes: vi.fn().mockResolvedValue([]),
      getRegistryMarker: vi.fn().mockResolvedValue(null),
      claimRegistryMarker: vi.fn().mockResolvedValue('claimed'),
      listStacks: vi.fn().mockResolvedValue([{ stackName: STACK, region: REGION }]),
      listRawKeys: vi.fn().mockResolvedValue([]),
      readOwnStateWrite: vi.fn().mockResolvedValue({ kind: 'own', etag: 'etag-own' }),
      stackRef: vi.fn((stack: string, region: string) => `${stack} (${region})`),
      getState: vi.fn().mockResolvedValue({ state: { resources: {}, outputs: {} }, etag: 'e' }),
      loadRollbackJournal: vi.fn().mockResolvedValue(null),
      purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
      rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
      warmConnections: vi.fn().mockResolvedValue(undefined),
      saveState: vi.fn().mockResolvedValue('etag-1'),
      popRollbackJournalSegment: vi.fn().mockResolvedValue(0),
      setRollbackJournalFailedOperations: vi.fn().mockResolvedValue(undefined),
      deleteState: vi.fn().mockResolvedValue(undefined),
      deleteRollbackJournal: vi.fn().mockResolvedValue(undefined),
    },
    lockManager: {
      acquireLockWithRetry,
      releaseLock,
    },
    awsClients: {},
    region: REGION,
    bucket: 'b',
    prefix: 'cdkd',
    exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
    dispose: vi.fn(),
  });
}

function observingRelease(): {
  releaseLock: ReturnType<typeof vi.fn>;
  observed: () => Observation;
} {
  let observed: Observation = { sigint: [], sigterm: [] };
  const releaseLock = vi.fn().mockImplementation(() => {
    observed = {
      sigint: process.listeners('SIGINT').filter((l) => !isInterruptWatchSigintListener(l)),
      sigterm: [...process.listeners('SIGTERM')],
    };
    return Promise.resolve(undefined);
  });
  return { releaseLock, observed: () => observed };
}

function installReplayableSetup(
  releaseLock: ReturnType<typeof vi.fn>,
  stateExtra: Record<string, unknown> = {},
  saveState: ReturnType<typeof vi.fn> = vi.fn().mockResolvedValue('etag-1')
): void {
  setupMock.mockResolvedValue({
    stateBackend: {
      listTopLevelPrefixes: vi.fn().mockResolvedValue([]),
      getRegistryMarker: vi.fn().mockResolvedValue(null),
      claimRegistryMarker: vi.fn().mockResolvedValue('claimed'),
      listStacks: vi.fn().mockResolvedValue([{ stackName: STACK, region: REGION }]),
      listRawKeys: vi.fn().mockResolvedValue([]),
      readOwnStateWrite: vi.fn().mockResolvedValue({ kind: 'own', etag: 'etag-own' }),
      stackRef: vi.fn((stack: string, region: string) => `${stack} (${region})`),
      getState: vi.fn().mockResolvedValue({
        state: {
          version: 8,
          stackName: STACK,
          region: REGION,
          resources: {
            Bucket: {
              physicalId: 'phys-Bucket',
              resourceType: 'AWS::S3::Bucket',
              properties: {},
              attributes: {},
              dependencies: [],
            },
          },
          outputs: {},
          lastModified: 1,
          ...stateExtra,
        },
        etag: 'e0',
      }),
      loadRollbackJournal: vi.fn().mockResolvedValue({
        journalVersion: 1,
        stackName: STACK,
        region: REGION,
        segments: [
          {
            timestamp: 1,
            reason: 'no-rollback-failure',
            initialDeploy: false,
            operations: [
              {
                logicalId: 'Bucket',
                changeType: 'CREATE',
                resourceType: 'AWS::S3::Bucket',
                physicalId: 'phys-Bucket',
              },
            ],
          },
        ],
      }),
      saveState,
      popRollbackJournalSegment: vi.fn().mockResolvedValue(0),
      setRollbackJournalFailedOperations: vi.fn().mockResolvedValue(undefined),
      deleteState: vi.fn().mockResolvedValue(undefined),
      deleteRollbackJournal: vi.fn().mockResolvedValue(undefined),
    },
    lockManager: {
      acquireLockWithRetry: vi.fn().mockResolvedValue(undefined),
      listRetiringExports: vi.fn(async () => undefined),
      releaseLock,
    },
    awsClients: {},
    region: REGION,
    bucket: 'b',
    prefix: 'cdkd',
    exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
    dispose: vi.fn(),
  });
}

const baseOpts = { statePrefix: 'cdkd', verbose: false, force: true };

describe('rollbackCommand releases the lock BEFORE unregistering its signal handlers', () => {
  beforeEach(() => vi.clearAllMocks());

  it('keeps its SIGINT handler armed for the whole release round-trip', async () => {
    const before = process.listeners('SIGINT');
    const { releaseLock, observed } = observingRelease();
    installSetup(releaseLock);

    await expect(rollbackCommand(STACK, { ...baseOpts })).rejects.toThrow(/Nothing to roll back/);

    expect(releaseLock).toHaveBeenCalledOnce();
    expect(observed().sigint.length).toBe(before.length + 1);
  });

  it('keeps the #1342 SIGTERM forwarder armed for the whole release round-trip', async () => {
    const before = process.listeners('SIGTERM');
    const { releaseLock, observed } = observingRelease();
    installSetup(releaseLock);

    await expect(rollbackCommand(STACK, { ...baseOpts })).rejects.toThrow(/Nothing to roll back/);

    expect(observed().sigterm.length).toBe(before.length + 1);
  });

  it('...and removes BOTH once the release has resolved', async () => {
    const sigintBefore = process.listeners('SIGINT');
    const sigtermBefore = process.listeners('SIGTERM');
    const { releaseLock } = observingRelease();
    installSetup(releaseLock);

    await expect(rollbackCommand(STACK, { ...baseOpts })).rejects.toThrow(/Nothing to roll back/);

    expect(process.listeners('SIGINT')).toEqual(sigintBefore);
    expect(process.listeners('SIGTERM')).toEqual(sigtermBefore);
  });

  it('removes both even when the release throws SYNCHRONOUSLY', async () => {
    const sigintBefore = process.listeners('SIGINT');
    const sigtermBefore = process.listeners('SIGTERM');
    const releaseLock = vi.fn().mockImplementation(() => {
      throw new Error('lock manager exploded');
    });
    installSetup(releaseLock);

    await expect(rollbackCommand(STACK, { ...baseOpts })).rejects.toThrow(
      'lock manager exploded'
    );

    expect(process.listeners('SIGINT')).toEqual(sigintBefore);
    expect(process.listeners('SIGTERM')).toEqual(sigtermBefore);
  });

  it('holds the same ordering on the SUCCESS path, where a journal is replayed', async () => {
    const before = process.listeners('SIGINT');
    const { releaseLock, observed } = observingRelease();
    installReplayableSetup(releaseLock);

    await expect(rollbackCommand(STACK, { ...baseOpts })).resolves.toBeUndefined();

    expect(replayProvider.delete).toHaveBeenCalled();
    expect(releaseLock).toHaveBeenCalledOnce();
    expect(observed().sigint.length).toBe(before.length + 1);
    expect(process.listeners('SIGINT')).toEqual(before);
  });

  it('DROPS the skipped-outputs record it read back (issue #2740)', async () => {
    const releaseLock = vi.fn().mockResolvedValue(undefined);
    installReplayableSetup(releaseLock, {
      skippedOutputs: { Broken: 'digest-recorded-by-the-last-deploy' },
    });

    await rollbackCommand(STACK, baseOpts);

    const setup = await setupMock.mock.results[0]!.value;
    const saveState = setup.stateBackend.saveState as ReturnType<typeof vi.fn>;
    expect(saveState).toHaveBeenCalled();
    // The first save is the marker before the delete (go-to-k/cdkd#9242): every save drops it.
    for (const call of saveState.mock.calls) {
      expect('skippedOutputs' in (call[2] as Record<string, unknown>)).toBe(false);
    }
    const saved = saveState.mock.calls.at(-1)![2] as Record<string, unknown>;
    expect(saved['stackName']).toBe(STACK);
    expect(saved['resources']).toEqual({});
  });

  it('...and DROPS it on the fresh-ETag RETRY save too (issue #2740, round 6 n18)', async () => {
    const releaseLock = vi.fn().mockResolvedValue(undefined);
    const saveState = vi
      .fn()
      .mockRejectedValueOnce(new Error('PreconditionFailed: etag mismatch'))
      .mockResolvedValue('etag-2');
    installReplayableSetup(
      releaseLock,
      { skippedOutputs: { Broken: 'digest-recorded-by-the-last-deploy' } },
      saveState
    );

    await rollbackCommand(STACK, baseOpts);

    // The marker save before the delete (lost, then retried), then the step's save.
    expect(saveState).toHaveBeenCalledTimes(3);
    for (const call of saveState.mock.calls) {
      expect('skippedOutputs' in (call[2] as Record<string, unknown>)).toBe(false);
    }
    expect((saveState.mock.calls.at(-1)![2] as Record<string, unknown>)['resources']).toEqual({});
  });

  it('DELIBERATE: a Ctrl-C landing during the release does not fail the rollback', async () => {
    // The stderr notice is the only proof the handler ran; without asserting it this case passes
    // vacuously.
    const written: string[] = [];
    const realWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array): boolean => {
      written.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString());
      return true;
    }) as typeof process.stderr.write;

    // Fire only the listeners the command added: invoking the harness's own could take down the
    // vitest worker.
    const preExisting = new Set(process.listeners('SIGINT'));
    const releaseLock = vi.fn().mockImplementation(() => {
      for (const listener of process.listeners('SIGINT')) {
        if (preExisting.has(listener)) continue;
        (listener as unknown as () => void)();
      }
      return Promise.resolve(undefined);
    });
    installReplayableSetup(releaseLock);

    try {
      await expect(rollbackCommand(STACK, { ...baseOpts })).resolves.toBeUndefined();
    } finally {
      process.stderr.write = realWrite;
    }

    expect(releaseLock).toHaveBeenCalledOnce();
    expect(written.join('')).toMatch(/Interrupted — stopping rollback/);
  });

  it('a REJECTING release warns and lets the original error through', async () => {
    const sigintBefore = process.listeners('SIGINT');
    const sigtermBefore = process.listeners('SIGTERM');
    const releaseLock = vi.fn().mockRejectedValue(new Error('S3 DeleteObject failed'));
    installSetup(releaseLock);

    await expect(rollbackCommand(STACK, { ...baseOpts })).rejects.toThrow(/Nothing to roll back/);

    expect(releaseLock).toHaveBeenCalledOnce();
    const warn = getLogger().warn as unknown as ReturnType<typeof vi.fn>;
    expect(warn.mock.calls.flat().join(' ')).toMatch(/Failed to release lock/);
    expect(process.listeners('SIGINT')).toEqual(sigintBefore);
    expect(process.listeners('SIGTERM')).toEqual(sigtermBefore);
  });

  it('INVERTED CONTROL — the acquire-failure path releases nothing and still leaks nothing', async () => {
    const sigintBefore = process.listeners('SIGINT');
    const sigtermBefore = process.listeners('SIGTERM');
    const { releaseLock } = observingRelease();
    installSetup(
      releaseLock,
      vi.fn().mockRejectedValue(new Error('lock is held by another run'))
    );

    await expect(rollbackCommand(STACK, { ...baseOpts })).rejects.toThrow(
      'lock is held by another run'
    );

    expect(releaseLock).not.toHaveBeenCalled();
    expect(process.listeners('SIGINT')).toEqual(sigintBefore);
    expect(process.listeners('SIGTERM')).toEqual(sigtermBefore);
  });
});
