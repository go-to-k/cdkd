import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { StackState, SupersededResourceRecord } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { LockManager } from '../../../src/state/lock-manager.js';
import type { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import type { AwsClients } from '../../../src/utils/aws-clients.js';

// go-to-k/cdkd#8841: a destroy whose superseded IAM user owns another stack's kept access key
// skips it and keeps the record and the state; the owning stack's destroy deletes it.

const warnSpy = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: warnSpy,
    error: vi.fn(),
    child: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  }),
}));
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(),
}));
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
import {
  ACCESS_KEY_HELD_SKIP_REASON,
  ACCESS_KEY_REFUSED_SKIP_REASON,
  stackRecordsAccessKey,
  accessKeyDeleteRefusal,
} from '../../../src/deployment/stack-access-keys.js';

const REGION = 'us-east-1';
const user: SupersededResourceRecord = {
  logicalId: 'User',
  supersededAt: 1,
  state: { physicalId: 'u', resourceType: 'AWS::IAM::User', properties: {}, attributes: {} },
};

describe('a destroy over a superseded user owning a kept key', () => {
  const providerDelete = vi.fn();

  function run(stackName: string, stackDestroy: boolean, extra: SupersededResourceRecord[] = []) {
    const s: StackState = {
      version: 8,
      stackName,
      region: REGION,
      resources: {},
      supersededResources: [user, ...extra],
      outputs: {},
      lastModified: 1,
    };
    const saveState = vi.fn().mockResolvedValue('"etag"');
    const deleteState = vi.fn().mockResolvedValue(undefined);
    const ctx = {
      stateBackend: {
        loadRollbackJournal: vi.fn(async () => null),
        saveState,
        loadCreateTokenLedger: vi.fn(async () => null),
        deleteState,
        getState: vi.fn(async () => ({ state: s, etag: 'e' })),
        listStacks: vi.fn().mockResolvedValue([]),
      } as unknown as S3StateBackend,
      lockManager: {
        acquireLock: vi.fn().mockResolvedValue(true),
        releaseLock: vi.fn(),
      } as unknown as LockManager,
      providerRegistry: {
        getProviderFor: () => ({ provider: { delete: providerDelete, disableOuterRetry: true } }),
        getProvider: () => ({ delete: providerDelete }),
      } as unknown as ProviderRegistry,
      baseAwsClients: {} as AwsClients,
      baseRegion: REGION,
      stateBucket: 'test-bucket',
      exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) } as never,
      skipConfirmation: true,
      stackDestroy,
    };
    return { result: runDestroyForStack(stackName, s, ctx), saveState, deleteState };
  }

  beforeEach(() => {
    providerDelete.mockReset();
  });

  it.each([
    ['an explicit destroy', true, true],
    ['a destroy without stackDestroy', false, false],
  ])("%s's operation sees the stack's kept key, deletable only on the explicit destroy", async (_l, stackDestroy, strip) => {
    const seen: boolean[][] = [];
    providerDelete.mockImplementation(() => {
      seen.push([stackRecordsAccessKey('AKIAHELDEXAMPLE'), accessKeyDeleteRefusal('AKIAHELDEXAMPLE', 'u') === undefined]);
      return Promise.resolve(undefined);
    });
    const { result } = run('Owner', stackDestroy, [
      {
        logicalId: 'Key',
        supersededAt: 1,
        state: { physicalId: 'AKIAHELDEXAMPLE', resourceType: 'AWS::IAM::AccessKey', properties: { UserName: 'u' } },
        heldForCredentialReaders: { holders: [] },
      } as SupersededResourceRecord,
    ]);
    await result;
    expect(seen[0]).toEqual([true, strip]);
  });

  it.each([ACCESS_KEY_HELD_SKIP_REASON, ACCESS_KEY_REFUSED_SKIP_REASON])("another stack's destroy keeps the record and the state: %s", async (reason) => {
    providerDelete.mockResolvedValue({ outcome: 'skipped', reason });
    const { result, saveState, deleteState } = run('Other', true);
    expect((await result).skippedCount).toBe(1);
    expect(deleteState).not.toHaveBeenCalled();
    const saved = saveState.mock.calls.at(-1)?.[2] as StackState | undefined;
    expect(saved?.supersededResources ?? [user]).toEqual([user]);
  });

  it("a key the destroy leaves under DeletionPolicy: Retain is kept from the later user delete's strip", async () => {
    const s: StackState = {
      version: 8,
      stackName: 'Owner',
      region: REGION,
      resources: {
        Key: {
          physicalId: 'AKIAKEPTEXAMPLE',
          resourceType: 'AWS::IAM::AccessKey',
          properties: { UserName: 'u' },
          deletionPolicy: 'Retain',
          dependencies: ['User'],
        },
        User: { physicalId: 'u', resourceType: 'AWS::IAM::User', properties: {} },
      },
      outputs: {},
      lastModified: 1,
    };
    const seen: boolean[] = [];
    providerDelete.mockImplementation(() => {
      seen.push(stackRecordsAccessKey('AKIAKEPTEXAMPLE'));
      return Promise.resolve(undefined);
    });
    await runDestroyForStack('Owner', s, {
      stateBackend: {
        loadRollbackJournal: vi.fn(async () => null),
        saveState: vi.fn().mockResolvedValue('"etag"'),
        loadCreateTokenLedger: vi.fn(async () => null),
        deleteState: vi.fn().mockResolvedValue(undefined),
        getState: vi.fn(async () => ({ state: s, etag: 'e' })),
        listStacks: vi.fn().mockResolvedValue([]),
        loadRetainedRecord: vi.fn(async () => null),
        saveRetainedResources: vi.fn(async () => undefined),
        ensureRetainedTombstone: vi.fn(async () => undefined),
      } as unknown as S3StateBackend,
      lockManager: { acquireLock: vi.fn().mockResolvedValue(true), releaseLock: vi.fn() } as unknown as LockManager,
      providerRegistry: {
        getProviderFor: () => ({ provider: { delete: providerDelete, disableOuterRetry: true } }),
        getProvider: () => ({ delete: providerDelete }),
      } as unknown as ProviderRegistry,
      baseAwsClients: {} as AwsClients,
      baseRegion: REGION,
      stateBucket: 'test-bucket',
      exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) } as never,
      skipConfirmation: true,
      stackDestroy: true,
    });
    // Only the user reached a provider, and by then the kept key counted as recorded.
    expect(seen).toEqual([true]);
  });

  it.each([
    ['records it, then deletes the state', false],
    ['keeps the state and fails when it cannot be recorded', true],
  ])('a destroy keeping an access key under DeletionPolicy: Retain %s', async (_l, writeFails) => {
    const s: StackState = {
      version: 8,
      stackName: 'Owner',
      region: REGION,
      resources: {
        Key: {
          physicalId: 'AKIAKEPTEXAMPLE',
          resourceType: 'AWS::IAM::AccessKey',
          properties: { UserName: 'u' },
          deletionPolicy: 'Retain',
        },
      },
      outputs: {},
      lastModified: 1,
    };
    const deleteState = vi.fn().mockResolvedValue(undefined);
    const saveState = vi.fn().mockResolvedValue('"etag"');
    const saveRetained = writeFails
      ? vi.fn(async () => {
          throw new Error('SlowDown');
        })
      : vi.fn(async () => undefined);
    const result = await runDestroyForStack('Owner', s, {
      stateBackend: {
        loadRollbackJournal: vi.fn(async () => null),
        saveState,
        loadCreateTokenLedger: vi.fn(async () => null),
        deleteState,
        getState: vi.fn(async () => ({ state: s, etag: 'e' })),
        listStacks: vi.fn().mockResolvedValue([]),
        loadRetainedRecord: vi.fn(async () => null),
        saveRetainedResources: saveRetained,
        ensureRetainedTombstone: vi.fn(async () => undefined),
      } as unknown as S3StateBackend,
      lockManager: { acquireLock: vi.fn().mockResolvedValue(true), releaseLock: vi.fn() } as unknown as LockManager,
      providerRegistry: {
        getProviderFor: () => ({ provider: { delete: providerDelete, disableOuterRetry: true } }),
        getProvider: () => ({ delete: providerDelete }),
      } as unknown as ProviderRegistry,
      baseAwsClients: {} as AwsClients,
      baseRegion: REGION,
      stateBucket: 'test-bucket',
      exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) } as never,
      skipConfirmation: true,
      stackDestroy: true,
    });
    expect(providerDelete).not.toHaveBeenCalled();
    expect(saveRetained).toHaveBeenCalled();
    expect(deleteState).toHaveBeenCalledTimes(writeFails ? 0 : 1);
    expect(result.errorCount > 0).toBe(writeFails);
    if (writeFails) {
      const kept = saveState.mock.calls.at(-1)?.[2] as StackState | undefined;
      expect(kept?.resources['Key']?.physicalId).toBe('AKIAKEPTEXAMPLE');
    }
  });

  it.each([false, true])(
    "a destroy records a rollback orphan's key before the state goes (write fails: %s)",
    async (writeFails) => {
      const s: StackState = {
        version: 8,
        stackName: 'Owner',
        region: REGION,
        resources: {},
        orphans: [
          {
            logicalId: 'Key',
            orphanedAt: 1,
            state: { physicalId: 'AKIAORPHANEXAMPLE', resourceType: 'AWS::IAM::AccessKey', properties: {} },
          },
        ],
        outputs: {},
        lastModified: 1,
      };
      const order: string[] = [];
      const deleteState = vi.fn(async () => void order.push('deleteState'));
      const saveRetained = vi.fn(async (_s: string, _r: string, entries: Array<{ physicalId: string }>) => {
        order.push(`retained:${entries.map((e) => e.physicalId).join(',')}`);
        if (writeFails) throw new Error('SlowDown');
      });
      const result = await runDestroyForStack('Owner', s, {
        stateBackend: {
          loadRollbackJournal: vi.fn(async () => null),
          saveState: vi.fn().mockResolvedValue('"etag"'),
          loadCreateTokenLedger: vi.fn(async () => null),
          deleteState,
          getState: vi.fn(async () => ({ state: s, etag: 'e' })),
          listStacks: vi.fn().mockResolvedValue([]),
          loadRetainedRecord: vi.fn(async () => null),
          saveRetainedResources: saveRetained,
          ensureRetainedTombstone: vi.fn(async () => undefined),
        } as unknown as S3StateBackend,
        lockManager: { acquireLock: vi.fn().mockResolvedValue(true), releaseLock: vi.fn() } as unknown as LockManager,
        providerRegistry: {
          getProviderFor: () => ({ provider: { delete: providerDelete, disableOuterRetry: true } }),
          getProvider: () => ({ delete: providerDelete }),
        } as unknown as ProviderRegistry,
        baseAwsClients: {} as AwsClients,
        baseRegion: REGION,
        stateBucket: 'test-bucket',
        exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) } as never,
        skipConfirmation: true,
        stackDestroy: true,
      });
      expect(order[0]).toBe('retained:AKIAORPHANEXAMPLE');
      expect(deleteState).toHaveBeenCalledTimes(writeFails ? 0 : 1);
      expect(result.errorCount > 0).toBe(writeFails);
    }
  );

  it("a destroy records a journal-only failed CREATE's Retain key before its journal entry goes", async () => {
    const s: StackState = {
      version: 8,
      stackName: 'Owner',
      region: REGION,
      resources: {},
      outputs: {},
      lastModified: 1,
    };
    const journal = {
      segments: [
        {
          runId: 'r0',
          startedAt: 1,
          operations: [],
          failedOperations: [
            {
              logicalId: 'Key',
              changeType: 'CREATE',
              resourceType: 'AWS::IAM::AccessKey',
              physicalId: 'AKIAJOURNALEXAMPLE',
              deletionPolicy: 'Retain',
              physicalIdRecoveredFromError: false,
            },
          ],
        },
      ],
    };
    const saveRetained = vi.fn(async () => undefined);
    const result = await runDestroyForStack('Owner', s, {
      stateBackend: {
        saveState: vi.fn().mockResolvedValue('"etag"'),
        loadCreateTokenLedger: vi.fn(async () => null),
        deleteState: vi.fn(async () => undefined),
        getState: vi.fn(async () => ({ state: s, etag: 'e' })),
        listStacks: vi.fn().mockResolvedValue([]),
        loadRollbackJournal: vi.fn(async () => structuredClone(journal)),
        saveRollbackJournal: vi.fn(async () => undefined),
        deleteRollbackJournal: vi.fn(async () => undefined),
        loadRetainedRecord: vi.fn(async () => null),
        saveRetainedResources: saveRetained,
        ensureRetainedTombstone: vi.fn(async () => undefined),
      } as unknown as S3StateBackend,
      lockManager: { acquireLock: vi.fn().mockResolvedValue(true), releaseLock: vi.fn() } as unknown as LockManager,
      providerRegistry: {
        getProviderFor: () => ({ provider: { delete: providerDelete, disableOuterRetry: true } }),
        getProvider: () => ({ delete: providerDelete }),
      } as unknown as ProviderRegistry,
      baseAwsClients: {} as AwsClients,
      baseRegion: REGION,
      stateBucket: 'test-bucket',
      exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) } as never,
      skipConfirmation: true,
      stackDestroy: true,
    });
    expect(providerDelete).not.toHaveBeenCalled();
    const written = saveRetained.mock.calls.flatMap((c) => (c as unknown[])[2] as Array<{ physicalId: string }>);
    expect(written.map((e) => e.physicalId)).toContain('AKIAJOURNALEXAMPLE');
    expect(result.errorCount).toBe(0);
  });

  it('another skip still drops the record (the control)', async () => {
    providerDelete.mockResolvedValue({ outcome: 'skipped', reason: 'some other reason' });
    const { result, deleteState } = run('Other', true);
    await result;
    expect(deleteState).toHaveBeenCalled();
  });
});
