/**
 * go-to-k/cdkd#9713: two failed deploys moved a custom resource A -> B -> A. Undoing the newer one
 * leaves A, which the older one goes back to: it is no leftover, on `cdkd rollback` of the stack and
 * on a parent's rollback of a nested one alike.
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
const segment = (
  n: number,
  from: string,
  to: ResourceState,
  nested: boolean
): RollbackJournalSegment =>
  ({
    runId: `run-${n}`,
    timestamp: n,
    reason: nested ? 'nested-pending-parent' : 'no-rollback-failure',
    initialDeploy: false,
    skipPrefix: false,
    operations: [
      {
        logicalId: 'T',
        changeType: 'UPDATE',
        resourceType: CR,
        provisionedBy: 'sdk',
        physicalId: to.physicalId,
        properties: to.properties,
        previousState: rec(from),
        previousResourceType: CR,
        wasReplaced: true,
        oldResourceRetained: false,
        oldDeletedBeforeCreate: false,
        oldPhysicalIdLeftForCleanup: true,
      },
    ],
  }) as unknown as RollbackJournalSegment;

describe('a rollback over a custom resource that moved A -> B -> A (#9713)', () => {
  let saved: StackState;
  let journal: RollbackJournal;
  let sent: string[];

  beforeEach(() => {
    policy = undefined;
    sent = [];
    holder.provider = {
      disableOuterRetry: true,
      // Uses the `Name` it is sent as the id.
      update: vi.fn(async (_l: string, id: string, _t: string, props: Record<string, string>) => {
        sent.push(`update ${id} to ${props['Name']} ${props['Plan']}`);
        const moved = props['Name'] !== id;
        return {
          physicalId: props['Name'],
          wasReplaced: moved,
          ...(moved && { oldPhysicalIdLeftForCleanup: true }),
        };
      }),
      delete: vi.fn(async (_l: string, id: string) => void sent.push(`delete ${id}`)),
    };
  });

  const start = (nested: boolean, plan: string): Record<string, unknown> => {
    saved = {
      version: 10,
      stackName: 'S',
      region: REGION,
      resources: { T: rec('t-a', plan) },
      supersededResources: [{ logicalId: 'T', supersededAt: 2, state: rec('t-b') }],
      outputs: {},
      lastModified: 1,
    } as unknown as StackState;
    journal = {
      journalVersion: 1,
      stackName: 'S',
      region: REGION,
      segments: [
        segment(1, 't-a', rec('t-b'), nested),
        segment(2, 't-b', rec('t-a', plan), nested),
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
        saved = structuredClone(body);
        return 'e';
      },
      loadCreateTokenLedger: async () => null,
      saveCreateTokenLedger: async () => undefined,
      readOwnStateWrite: async () => ({ kind: 'own', etag: 'e' }),
      stackRef: (stack: string, region: string) => `${stack} (${region})`,
    };
  };

  const cases = [
    ['with the same settings', 'old', ['delete t-b']],
    ['with new settings, which are put back', 'new', ['update t-b to t-a old', 'delete t-b']],
  ] as const;

  it.each([
    ...cases.map((c) => [...c, undefined] as const),
    ['with the same settings under Retain', 'old', [], 'Retain'],
    ['with new settings under Retain', 'new', ['update t-b to t-a old'], 'Retain'],
  ] as const)('cdkd rollback, A answered again %s', async (_n, plan, expected, kept) => {
    policy = kept;
    const stateBackend = start(false, plan);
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
    expect(sent).toEqual([...expected]);
    const { physicalId, properties } = rec('t-a');
    expect(saved.resources['T']).toMatchObject({ physicalId, properties });
    expect(saved.supersededResources ?? []).toEqual([]);
  });

  it.each(cases)("a parent's rollback of the nested stack does too, %s", async (_n, plan, expected) => {
    const stateBackend = start(true, plan);
    for (const runId of ['run-2', 'run-1']) {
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
        run: { runId, settled: new Map(), journaled: true, warnings: 0 } as never,
        logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
      });
      journal.segments = journal.segments.filter((s) => s.runId !== runId);
    }
    expect(sent).toEqual([...expected]);
    const { physicalId, properties } = rec('t-a');
    expect(saved.resources['T']).toMatchObject({ physicalId, properties });
    expect(saved.supersededResources ?? []).toEqual([]);
  });
});
