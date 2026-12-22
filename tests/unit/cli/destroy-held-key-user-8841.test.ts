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
  HELD_KEY_SKIP_REASON,
  registerHeldCredentials,
  resetHeldCredentialsForTests,
} from '../../../src/deployment/held-credential-registry.js';

const REGION = 'us-east-1';
const user: SupersededResourceRecord = {
  logicalId: 'User',
  supersededAt: 1,
  state: { physicalId: 'u', resourceType: 'AWS::IAM::User', properties: {}, attributes: {} },
};

describe('a destroy over a superseded user owning a kept key', () => {
  const providerDelete = vi.fn();

  function run(stackName: string, stackDestroy: boolean) {
    const s: StackState = {
      version: 8,
      stackName,
      region: REGION,
      resources: {},
      supersededResources: [user],
      outputs: {},
      lastModified: 1,
    };
    const saveState = vi.fn().mockResolvedValue('"etag"');
    const deleteState = vi.fn().mockResolvedValue(undefined);
    const ctx = {
      stateBackend: {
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
      skipConfirmation: true,
      stackDestroy,
    };
    return { result: runDestroyForStack(stackName, s, ctx), saveState, deleteState };
  }

  beforeEach(() => {
    resetHeldCredentialsForTests();
    providerDelete.mockReset();
    registerHeldCredentials('Owner', REGION, [
      {
        logicalId: 'Key',
        supersededAt: 1,
        state: { physicalId: 'AKIAHELDEXAMPLE', resourceType: 'AWS::IAM::AccessKey', properties: { UserName: 'u' } },
        heldForCredentialReaders: { holders: [] },
      } as SupersededResourceRecord,
    ]);
  });

  it("another stack's destroy keeps the record and the state", async () => {
    providerDelete.mockResolvedValue({ outcome: 'skipped', reason: HELD_KEY_SKIP_REASON });
    const { result, saveState, deleteState } = run('Other', true);
    expect((await result).skippedCount).toBe(1);
    expect(deleteState).not.toHaveBeenCalled();
    const saved = saveState.mock.calls.at(-1)?.[2] as StackState | undefined;
    expect(saved?.supersededResources ?? [user]).toEqual([user]);
  });

  it('another skip still drops the record (the control)', async () => {
    providerDelete.mockResolvedValue({ outcome: 'skipped', reason: 'some other reason' });
    const { result, deleteState } = run('Other', true);
    await result;
    expect(deleteState).toHaveBeenCalled();
  });
});
