import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { StackState } from '../../../src/types/state.js';
import { parseRollbackJournal } from '../../../src/types/rollback-journal.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { LockManager } from '../../../src/state/lock-manager.js';
import type { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import type { AwsClients } from '../../../src/utils/aws-clients.js';

vi.mock('../../../src/utils/logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/utils/logger.js')>();
  const quiet = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    setLevel: vi.fn(),
    child: (): unknown => quiet,
  };
  return { ...actual, getLogger: () => quiet };
});
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({ getProviderFor: vi.fn() })),
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(() => ({ destroy: vi.fn() })),
  setAwsClients: vi.fn(),
  getAwsClients: vi.fn(),
}));
vi.mock('../../../src/utils/live-renderer.js', () => {
  const renderer = {
    start: vi.fn(),
    stop: vi.fn(),
    addTask: vi.fn(),
    removeTask: vi.fn(),
    updateTaskLabel: vi.fn(),
    printAbove: (write: () => void) => write(),
  };
  return { getLiveRenderer: () => renderer };
});

import { runDestroyForStack } from '../../../src/cli/commands/destroy-runner.js';
import { lostKeyRows } from '../../../src/cli/commands/destroy-runner/helpers.js';
import { getLogger } from '../../../src/utils/logger.js';
import { CdkdError } from '../../../src/utils/error-handler.js';
import {
  ACCESS_KEY_HELD_SKIP_REASON,
  accessKeyDeleteRefusal,
} from '../../../src/deployment/stack-access-keys.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';

const REGION = 'us-east-1';
const STACK = 'TestStack';

const KEY = 'AWS::IAM::AccessKey';
const keyState = (physicalId: string) => ({ physicalId, resourceType: KEY, properties: { UserName: 'u' } });

function stateWith(extra: Partial<StackState> = {}): StackState {
  return {
    version: 19,
    stackName: STACK,
    region: REGION,
    resources: { Key: keyState('AKIANEWEXAMPLE') } as unknown as StackState['resources'],
    outputs: {},
    lastModified: 1,
    ...extra,
  };
}

const HELD = [
  { logicalId: 'Key', supersededAt: 1, state: keyState('AKIANEWEXAMPLE'), heldForCredentialReaders: { holders: [] } },
] as unknown as StackState['supersededResources'];
/** A rollback saved its hold and never its result. */
const unsaved = (extra: Partial<StackState> = {}): StackState => stateWith({ supersededResources: HELD, ...extra });

const journal = (readerStarted: boolean) => ({
  journalVersion: 1,
  stackName: STACK,
  region: REGION,
  segments: [
    {
      timestamp: 1,
      reason: 'auto-rollback-started',
      initialDeploy: false,
      operations: [
        {
          logicalId: 'Key',
          changeType: 'UPDATE',
          resourceType: KEY,
          physicalId: 'AKIANEWEXAMPLE',
          readersPresent: true,
          readerStarted,
          ...(readerStarted && { startedReaders: ['Fn'] }),
          previousState: keyState('AKIAOLDEXAMPLE'),
        },
      ],
    },
  ],
});

function makeCtx(load: () => Promise<unknown>, stackDestroy: boolean) {
  const deleteState = vi.fn().mockResolvedValue(undefined);
  const acquireLock = vi.fn().mockResolvedValue(true);
  const getProviderFor = vi.fn();
  return {
    deleteState,
    acquireLock,
    getProviderFor,
    ctx: {
      stateBackend: {
        getState: vi.fn().mockResolvedValue(null),
        loadCreateTokenLedger: vi.fn(async () => null),
        loadRollbackJournal: vi.fn(load),
        deleteState,
        saveState: vi.fn(),
        listStacks: vi.fn().mockResolvedValue([]),
      } as unknown as S3StateBackend,
      lockManager: {
        acquireLock,
        releaseLock: vi.fn().mockResolvedValue(undefined),
        getLockInfo: vi.fn().mockResolvedValue(null),
      } as unknown as LockManager,
      providerRegistry: { getProviderFor } as unknown as ProviderRegistry,
      baseAwsClients: {} as AwsClients,
      baseRegion: REGION,
      stateBucket: 'test-bucket',
      skipConfirmation: true,
      stackDestroy,
    } as unknown as Parameters<typeof runDestroyForStack>[2],
  };
}

const outcome = async (state: StackState, load: () => Promise<unknown>, stackDestroy = true) => {
  const h = makeCtx(load, stackDestroy);
  const thrown = await runDestroyForStack(STACK, state, h.ctx).catch((e: unknown) => e);
  return { h, thrown: thrown as CdkdError | undefined };
};

describe('a destroy over a rollback that never saved its result stops before any write (#8841)', () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([
    ['an explicit destroy', true, undefined, STACK],
    ["a parent deploy's removal of the child", false, 'Root~Mid', 'Root'],
  ])('%s refuses, naming the key and the rollback to run', async (_l, stackDestroy, parentStack, rollbackOf) => {
    const state = unsaved(parentStack === undefined ? {} : { parentStack });
    const { h, thrown } = await outcome(state, async () => journal(true), stackDestroy);
    expect(thrown).toBeInstanceOf(CdkdError);
    expect(thrown?.code).toBe('UNSETTLED_ACCESS_KEY_HOLD');
    expect(isMarkedNonRetryable(thrown)).toBe(true);
    expect(thrown?.message).toContain('AKIANEWEXAMPLE (Key)');
    expect(thrown?.message).toContain(`cdkd rollback ${rollbackOf}`);
    expect(h.deleteState).not.toHaveBeenCalled();
    expect(h.acquireLock).not.toHaveBeenCalled();
    expect(h.getProviderFor).not.toHaveBeenCalled();
  });

  it('refuses a hold another process left while it waited for the lock, before any delete', async () => {
    let reads = 0;
    const state = unsaved();
    const h = makeCtx(async () => (++reads === 1 ? journal(false) : journal(true)), true);
    (h.ctx.stateBackend.getState as ReturnType<typeof vi.fn>).mockResolvedValue({ state: structuredClone(state), etag: 'e' });
    const thrown = (await runDestroyForStack(STACK, state, h.ctx).catch((e: unknown) => e)) as CdkdError | undefined;
    expect(reads, String(thrown?.message)).toBeGreaterThanOrEqual(2);
    expect(h.acquireLock).toHaveBeenCalled();
    expect(thrown?.code).toBe('UNSETTLED_ACCESS_KEY_HOLD');
    expect(h.deleteState).not.toHaveBeenCalled();
    expect(h.getProviderFor).not.toHaveBeenCalled();
  });

  it('refuses a journal it cannot read only while the state records an access key', async () => {
    const failing = async () => {
      throw new Error('SlowDown');
    };
    const keyed = await outcome(stateWith(), failing);
    expect(keyed.thrown?.code).toBe('UNREADABLE_ACCESS_KEY_JOURNAL');
    expect(keyed.thrown?.message).toContain('cdkd state show');
    expect(keyed.thrown?.message).toContain('https://cdkd.dev/rollback/#an-unreadable-rollback-journal');
    expect(keyed.h.deleteState).not.toHaveBeenCalled();
    const keyless = await outcome(stateWith({ resources: {} as StackState['resources'] }), failing);
    expect(keyless.thrown?.code).not.toBe('UNREADABLE_ACCESS_KEY_JOURNAL');
  });

  it("a malformed journal's stop gives the parser's reason without its advice to remove the journal", async () => {
    const malformed = async () =>
      parseRollbackJournal(JSON.stringify({ journalVersion: 1, segments: [7] }), STACK);
    const keyed = await outcome(stateWith(), malformed);
    expect(keyed.thrown?.code).toBe('UNREADABLE_ACCESS_KEY_JOURNAL');
    expect(keyed.thrown?.message).toContain('segments[0] must be an object');
    expect(keyed.thrown?.message).not.toMatch(/Remove the stack's rollback-journal\.json|to discard it/);
    expect(keyed.thrown?.message).toContain('Never delete the journal');
  });

  const lostState = () =>
    stateWith({ resources: { Key: keyState('AKIAOLDEXAMPLE') } as unknown as StackState['resources'] });
  const destroyLost = async (stackDestroy: boolean, loads: () => unknown = () => journal(true), done?: { outcome: 'gone' }) => {
    const h = makeCtx(async () => loads(), stackDestroy);
    (h.ctx.stateBackend.getState as ReturnType<typeof vi.fn>).mockImplementation(async () => ({ state: lostState(), etag: 'e' }));
    const asked: Array<[string, boolean]> = [];
    h.getProviderFor.mockReturnValue({
      provider: {
        delete: vi.fn(async (_l: string, id: string) => {
          const refused = accessKeyDeleteRefusal(id, 'u') !== undefined;
          asked.push([id, refused]);
          return refused ? { outcome: 'skipped', reason: ACCESS_KEY_HELD_SKIP_REASON } : done;
        }),
      },
      provisionedBy: 'sdk',
    });
    const thrown = await runDestroyForStack(STACK, lostState(), h.ctx).catch((e: unknown) => e);
    return { h, asked, thrown };
  };

  it('an explicit destroy deletes a rotated key only the journal names with the stack (#9008)', async () => {
    const { asked, h } = await destroyLost(true);
    expect(asked.map(([id]) => id).sort()).toEqual(['AKIANEWEXAMPLE', 'AKIAOLDEXAMPLE']);
    expect(h.deleteState).toHaveBeenCalledWith(STACK, REGION, { deletedKeys: new Set(['AKIANEWEXAMPLE']) });
    const lines = vi.mocked(getLogger().info).mock.calls.map((c) => String(c[0]));
    const listed = lines.findIndex((l) => l.includes('Old resources a replacement left to delete (1)'));
    expect(listed).toBeGreaterThanOrEqual(0);
    expect(lines[listed + 1]).toBe(`  - Key (${KEY}), resources may still read it`);
  });

  it('a journal-only key AWS reports already gone leaves no record either (#9008)', async () => {
    const { h } = await destroyLost(true, undefined, { outcome: 'gone' });
    expect(h.deleteState).toHaveBeenCalledWith(STACK, REGION, { deletedKeys: new Set(['AKIANEWEXAMPLE']) });
  });

  it.each([
    ['a nested stack', { parentStack: 'P' }, 1],
    ['a top-level stack', {}, 0],
  ])('a key only published Outputs read is listed for %s alone (#9008)', (_l, extra, rows) => {
    const read = journal(false);
    Object.assign(read.segments[0]!.operations[0]!, { newCredentialOutputReads: ['Secret'] });
    expect(lostKeyRows(read, { ...lostState(), ...extra } as StackState)).toHaveLength(rows);
  });

  it("a parent deploy's removal of the child keeps such a key in the state it leaves (#9008)", async () => {
    const { h } = await destroyLost(false);
    expect(h.deleteState).not.toHaveBeenCalled();
    const left = (h.ctx.stateBackend.saveState as ReturnType<typeof vi.fn>).mock.calls.at(-1)![2] as StackState;
    expect(left.supersededResources).toEqual([
      expect.objectContaining({
        state: expect.objectContaining({ physicalId: 'AKIANEWEXAMPLE' }),
        heldForCredentialReaders: expect.anything(),
      }),
    ]);
  });

  it('refuses such a key that appeared after the confirmation (#9008)', async () => {
    let reads = 0;
    const { h, asked, thrown } = await destroyLost(true, () => (++reads === 1 ? null : journal(true)));
    expect(String(thrown)).toContain('another cdkd process');
    expect(asked).toEqual([]);
    expect(h.deleteState).not.toHaveBeenCalled();
  });

  it.each([
    ['no reader started', journal(false), unsaved()],
    ['no journal is left to replay', null, unsaved()],
    // A refused reader revert leaves the new key as the stack's current key: nothing is held.
    ['the rollback left the new key as the current key', journal(true), stateWith()],
    [
      'the state holds the key for readers',
      journal(true),
      stateWith({
        resources: {} as StackState['resources'],
        supersededResources: HELD,
      }),
    ],
  ])('goes ahead when %s', async (_l, loaded, state) => {
    const { thrown } = await outcome(state, async () => loaded);
    expect(thrown?.code).not.toBe('UNSETTLED_ACCESS_KEY_HOLD');
  });
});
