/**
 * go-to-k/cdkd#9641: a moved-off id is deleted ahead of the replay end only after a step save
 * landed, so a kill after that Delete cannot leave state naming the deleted copy.
 */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { rollbackJournalFake } from '../_rollback-journal-fake.js';

vi.mock('../../../src/utils/logger.js', () => {
  const l = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), setLevel: vi.fn(), child: () => l };
  return { getLogger: () => l };
});
const keys = vi.hoisted(() => ({ refuse: (): boolean => false }));
const early = vi.hoisted(() => ({ off: false }));
vi.mock('../../../src/deployment/rollback-executor/ready-moved-id-cleanups.js', async (original) => {
  const actual =
    await original<typeof import('../../../src/deployment/rollback-executor/ready-moved-id-cleanups.js')>();
  return {
    ...actual,
    readyMovedIdCleanups: (...args: Parameters<typeof actual.readyMovedIdCleanups>) =>
      early.off
        ? { beforeStep: () => Promise.resolve(), stepDone: () => undefined }
        : actual.readyMovedIdCleanups(...args),
  };
});
vi.mock('../../../src/deployment/retained-readoption.js', async (original) => {
  const actual = await original<typeof import('../../../src/deployment/retained-readoption.js')>();
  return {
    ...actual,
    displacedKeyRecorder: (...args: Parameters<typeof actual.displacedKeyRecorder>) => {
      const record = actual.displacedKeyRecorder(...args);
      return async (...a: Parameters<typeof record>) => (keys.refuse() ? false : record(...a));
    },
  };
});
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
const holder = vi.hoisted(() => ({ provider: {} as Record<string, unknown> }));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProviderFor: () => ({ provider: holder.provider, provisionedBy: 'sdk' }),
    setCustomResourceResponseBucket: vi.fn(),
  })),
  isCustomResource: () => true,
}));
vi.mock('../../../src/cli/commands/deployment-events-run.js', () => ({
  startRunRecorder: () => ({ record: vi.fn(), finalize: vi.fn().mockResolvedValue(undefined) }),
}));
const setupMock = vi.hoisted(() => vi.fn());
vi.mock('../../../src/cli/commands/state.js', async () => ({
  ...(await vi.importActual<typeof import('../../../src/cli/commands/state.js')>(
    '../../../src/cli/commands/state.js'
  )),
  setupStateBackend: (...args: unknown[]) => setupMock(...args),
}));

import { rollbackCommand } from '../../../src/cli/commands/rollback.js';
import { revertNestedChildFromJournal } from '../../../src/deployment/nested-child-journal.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import type { RollbackJournal, RollbackJournalSegment } from '../../../src/types/rollback-journal.js';

const REGION = 'us-east-1';
const CR = 'Custom::Tenant';
let policy: 'Retain' | undefined;
const rec = (physicalId: string, plan = 'old'): ResourceState => ({
  ...(policy && { updateReplacePolicy: policy }),
  physicalId,
  resourceType: CR,
  properties: { ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:h', Name: physicalId, Plan: plan },
  attributes: {},
  dependencies: [],
  provisionedBy: 'sdk',
});

const op = (logicalId: string, physicalId: string, from: ResourceState, moved: boolean) => ({
  logicalId,
  changeType: 'UPDATE',
  resourceType: CR,
  provisionedBy: 'sdk',
  physicalId,
  properties: rec(physicalId, 'new').properties,
  previousState: from,
  previousResourceType: CR,
  wasReplaced: moved,
  oldResourceRetained: false,
  oldDeletedBeforeCreate: false,
  ...(moved && { oldPhysicalIdLeftForCleanup: true }),
});

describe('the early moved-id cleanup waits for a landed step save (#9641)', () => {
  let saved: StackState;
  let journal: RollbackJournal;
  let sent: string[];
  let failing: number | undefined;
  let savesFail: boolean;

  beforeEach(() => {
    policy = undefined;
    sent = [];
    failing = undefined;
    savesFail = true;
    keys.refuse = () => false;
    early.off = false;
    holder.provider = {
      disableOuterRetry: true,
      update: vi.fn(async (_l: string, id: string, _t: string, props: Record<string, string>) => {
        sent.push(`update ${id} to ${props['Plan']}`);
        return { physicalId: id, wasReplaced: false };
      }),
      delete: vi.fn(async (_l: string, id: string) => void sent.push(`delete ${id}`)),
    };
  });

  const start = (nested: boolean, extra = false): Record<string, unknown> => {
    saved = {
      version: 10,
      stackName: 'S',
      region: REGION,
      resources: {
        T: rec('t-b', 'new'),
        U: rec('u-1', 'new'),
        ...(extra && { W: rec('w-1', 'new') }),
      },
      supersededResources: [{ logicalId: 'T', supersededAt: 1, state: rec('t-a') }],
      outputs: {},
      lastModified: 1,
    } as unknown as StackState;
    journal = {
      journalVersion: 1,
      stackName: 'S',
      region: REGION,
      segments: [
        {
          runId: 'run-1',
          timestamp: 1,
          reason: nested ? 'nested-pending-parent' : 'no-rollback-failure',
          initialDeploy: false,
          skipPrefix: false,
          operations: [
            op('U', 'u-1', rec('u-1'), false),
            op('T', 't-b', rec('t-a'), true),
            ...(extra ? [op('W', 'w-1', rec('w-1'), false)] : []),
          ],
        } as unknown as RollbackJournalSegment,
      ],
    } as RollbackJournal;
    return {
      ...rollbackJournalFake({
        loadRollbackJournal: async () =>
          journal.segments.length === 0 ? null : structuredClone(journal),
        popRollbackJournalSegment: async () => {
          journal.segments.pop();
          return journal.segments.length;
        },
        addRollbackJournalEvidence: async () => undefined,
        setRollbackJournalFailedOperations: async () => undefined,
        deleteRollbackJournal: async () => {
          journal.segments.length = 0;
          return true;
        },
      }),
      listTopLevelPrefixes: async () => [],
      getRegistryMarker: async () => null,
      claimRegistryMarker: async () => 'claimed',
      listStacks: async () => [{ stackName: 'S', region: REGION }],
      listRawKeys: async () => [],
      getState: async () => ({ state: structuredClone(saved), etag: 'e' }),
      purgeRollbackJournalVersions: async () => undefined,
      rollbackJournalReadAbsent: () => false,
      warmConnections: async () => undefined,
      saveState: async (_s: string, _r: string, body: StackState) => {
        // The saves after T's revert fail, its retry too; a later one lands.
        if (savesFail && failing === undefined && body.resources['T']?.physicalId === 't-a') {
          failing = 2;
        }
        if (failing !== undefined && failing > 0) {
          failing--;
          throw new Error('ServiceUnavailable: state bucket');
        }
        saved = structuredClone(body);
        return 'e';
      },
      loadCreateTokenLedger: async () => null,
      saveCreateTokenLedger: async () => undefined,
      readOwnStateWrite: async () => ({ kind: 'own', etag: 'e' }),
      stackRef: (stack: string, region: string) => `${stack} (${region})`,
    };
  };

  it('cdkd rollback deletes the new id after the replay when the save after its revert failed', async () => {
    const stateBackend = start(false);
    setupMock.mockResolvedValue({
      stateBackend,
      lockManager: {
        acquireLockWithRetry: async () => undefined,
        releaseLock: async () => undefined,
        getLockInfo: async () => null,
      },
      awsClients: {},
      region: REGION,
      bucket: 'b',
      prefix: 'cdkd',
      exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
      dispose: () => undefined,
    });
    await rollbackCommand('S', { statePrefix: 'cdkd', verbose: false, force: true } as never);
    expect(failing).toBe(0);
    expect(sent).toEqual(['update u-1 to old', 'delete t-b']);
  });

  it("a parent's rollback of the nested stack waits the same way", async () => {
    const stateBackend = start(true);
    await revertNestedChildFromJournal({
      ctx: {
        stateBackend,
        lockManager: { acquireLockWithRetry: async () => true, releaseLock: async () => undefined },
        providerRegistry: {
          getProviderFor: () => ({ provider: holder.provider, provisionedBy: 'sdk' }),
        },
        parentStackName: 'Parent',
        parentRegion: REGION,
        accountId: '1',
        awsClients: {},
        stateBucket: 'b',
        exportIndexStore: { updateForStack: async () => undefined },
      } as never,
      logicalId: 'Child',
      childStackName: 'Parent~Child',
      region: REGION,
      run: { runId: 'run-1', settled: new Map(), journaled: true, warnings: 0 } as never,
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
    });
    expect(failing).toBe(0);
    expect(sent).toEqual(['update u-1 to old', 'delete t-b']);
  });

  it("a parent's rollback of the nested stack also waits while the step's kept-key record failed", async () => {
    const stateBackend = start(true, true);
    // W's step save lands; T's step save stops at its kept-key record, so state is not written.
    let after = 0;
    keys.refuse = () => sent.includes('update w-1 to old') && ++after === 2;
    await revertNestedChildFromJournal({
      ctx: {
        stateBackend,
        lockManager: { acquireLockWithRetry: async () => true, releaseLock: async () => undefined },
        providerRegistry: {
          getProviderFor: () => ({ provider: holder.provider, provisionedBy: 'sdk' }),
        },
        parentStackName: 'Parent',
        parentRegion: REGION,
        accountId: '1',
        awsClients: {},
        stateBucket: 'b',
        exportIndexStore: { updateForStack: async () => undefined },
      } as never,
      logicalId: 'Child',
      childStackName: 'Parent~Child',
      region: REGION,
      run: { runId: 'run-1', settled: new Map(), journaled: true, warnings: 0 } as never,
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
    });
    expect(after).toBeGreaterThanOrEqual(2);
    expect(sent).toEqual(['update w-1 to old', 'update u-1 to old', 'delete t-b']);
  });

  // Main sends the same Delete after the replay: the early one changes its place, not the calls.
  it('a failure-free rollback makes the calls main makes, to AWS and the state bucket', async () => {
    const order: string[][] = [];
    const run = async (off: boolean): Promise<{ sent: string[]; backend: Record<string, number> }> => {
      early.off = off;
      sent = [];
      const backend: Record<string, number> = {};
      const raw = start(false, true);
      const counted = new Proxy(raw, {
        get: (target, key) => {
          const value = (target as Record<string | symbol, unknown>)[key];
          if (typeof value !== 'function' || typeof key !== 'string') return value;
          return (...args: unknown[]) => {
            backend[key] = (backend[key] ?? 0) + 1;
            return (value as (...a: unknown[]) => unknown).apply(target, args);
          };
        },
      });
      setupMock.mockResolvedValue({
        stateBackend: counted,
        lockManager: {
          acquireLockWithRetry: async () => undefined,
          releaseLock: async () => undefined,
          getLockInfo: async () => null,
        },
        awsClients: {},
        region: REGION,
        bucket: 'b',
        prefix: 'cdkd',
        exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
        dispose: () => undefined,
      });
      await rollbackCommand('S', { statePrefix: 'cdkd', verbose: false, force: true } as never);
      order.push([...sent]);
      return { sent: [...sent].sort(), backend };
    };
    savesFail = false;
    const main = await run(true);
    const now = await run(false);
    expect(main.sent).toEqual(['delete t-b', 'update u-1 to old', 'update w-1 to old']);
    expect(now).toEqual(main);
    expect(order).toEqual([
      ['update w-1 to old', 'update u-1 to old', 'delete t-b'],
      ['update w-1 to old', 'delete t-b', 'update u-1 to old'],
    ]);
  });
});
