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

  beforeEach(() => {
    policy = undefined;
    sent = [];
    failing = undefined;
    holder.provider = {
      disableOuterRetry: true,
      update: vi.fn(async (_l: string, id: string, _t: string, props: Record<string, string>) => {
        sent.push(`update ${id} to ${props['Plan']}`);
        return { physicalId: id, wasReplaced: false };
      }),
      delete: vi.fn(async (_l: string, id: string) => void sent.push(`delete ${id}`)),
    };
  });

  const start = (nested: boolean): Record<string, unknown> => {
    saved = {
      version: 10,
      stackName: 'S',
      region: REGION,
      resources: { T: rec('t-b', 'new'), U: rec('u-1', 'new') },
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
          operations: [op('U', 'u-1', rec('u-1'), false), op('T', 't-b', rec('t-a'), true)],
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
        if (failing === undefined && body.resources['T']?.physicalId === 't-a') failing = 2;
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
});
