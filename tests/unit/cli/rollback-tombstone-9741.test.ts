/**
 * go-to-k/cdkd#9741: a void a journal write cannot report (a PUT that lands but throws, a later
 * save resending the run's link, a load dropping a collision before a fresh PUT) never lets a
 * re-run's older CREATE delete, or replacement reversal replace, a copy id another logical id's
 * saved link also names. The void is a grow-only tombstone the journal keeps.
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
  isCustomResource: () => false,
}));
vi.mock('../../../src/cli/commands/deployment-events-run.js', () => ({
  startRunRecorder: () => ({ record: vi.fn(), finalize: vi.fn().mockResolvedValue(undefined) }),
}));
vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});
const setupMock = vi.hoisted(() => vi.fn());
vi.mock('../../../src/cli/commands/state.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/cli/commands/state.js')>(
    '../../../src/cli/commands/state.js'
  );
  return { ...actual, setupStateBackend: (...args: unknown[]) => setupMock(...args) };
});

import { rollbackCommand } from '../../../src/cli/commands/rollback.js';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor.js';
import {
  addRollbackJournalEvidence,
  dropRollbackJournalSegments,
  loadRollbackJournal,
  popRollbackJournalSegment,
} from '../../../src/state/s3-state-backend/rollback-journal.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import { getLogger } from '../../../src/utils/logger.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import type { RollbackJournal, RollbackJournalSegment } from '../../../src/types/rollback-journal.js';

const REGION = 'us-east-1';
const TYPE = 'AWS::SNS::Topic';
const Z = 'topic-z';
const A = 'topic-a';
const B = 'topic-b';

const rec = (physicalId: string, v: string): ResourceState => ({
  physicalId,
  resourceType: TYPE,
  properties: { DisplayName: v },
  attributes: {},
  dependencies: [],
  provisionedBy: 'sdk',
});

const base = { logicalId: 'T', resourceType: TYPE, provisionedBy: 'sdk', reads: [] };
const replaceZA = {
  ...base,
  changeType: 'UPDATE',
  physicalId: A,
  properties: { DisplayName: 'v1' },
  previousState: rec(Z, 'v0'),
  previousResourceType: TYPE,
  wasReplaced: true,
  oldResourceRetained: false,
  oldDeletedBeforeCreate: false,
  oldResourceMaySurvive: 'deferred',
} as CompletedOperation;
const updateA = {
  ...base,
  changeType: 'UPDATE',
  physicalId: A,
  properties: { DisplayName: 'v2' },
  previousState: rec(A, 'v1'),
  wasReplaced: false,
} as CompletedOperation;
const replaceAB = {
  ...base,
  changeType: 'UPDATE',
  physicalId: B,
  properties: { DisplayName: 'v3' },
  previousState: rec(A, 'v2'),
  previousResourceType: TYPE,
  wasReplaced: true,
  oldResourceRetained: false,
  oldDeletedBeforeCreate: true,
} as CompletedOperation;

interface Harness {
  live: Map<string, Record<string, unknown>>;
  journal: RollbackJournal;
  saved: () => StackState;
  updates: Array<{ physicalId: string; desired: Record<string, unknown> }>;
  run: (options?: { orphan?: string[] }) => Promise<{ failed: boolean; lines: string[] }>;
}

interface World {
  segments: RollbackJournalSegment[];
  resources: Record<string, ResourceState>;
  live: Array<[string, Record<string, unknown>]>;
  superseded?: StackState['supersededResources'];
}

function harness(opts: {
  killAfterFirstPop?: boolean;
  killBeforeFirstPop?: boolean;
  failFirstUpdate?: boolean;
  /** Every write of re-create evidence fails, as on a transient S3 failure. */
  failEvidence?: boolean;
  /** The journal round-trips through the real load and PUT body, as on S3. */
  realJournal?: boolean;
  /** The first journal PUT lands, but its acknowledgement is lost: the call throws. */
  lostFirstAck?: boolean;
  world?: World;
}): Harness {
  const live = new Map<string, Record<string, unknown>>(
    opts.world?.live ?? [
      [Z, { DisplayName: 'v0' }],
      [B, { DisplayName: 'v3' }],
    ]
  );
  let minted = 0;
  const updates: Harness['updates'] = [];
  let failUpdate = opts.failFirstUpdate === true;
  holder.provider = {
    create: async (_id: string, _type: string, properties: Record<string, unknown>) => {
      const physicalId = `topic-re-${++minted}`;
      live.set(physicalId, properties);
      return { physicalId, attributes: {} };
    },
    update: async (
      logicalId: string,
      physicalId: string,
      type: string,
      desired: Record<string, unknown>
    ) => {
      if (failUpdate) {
        failUpdate = false;
        throw new ProvisioningError(
          'test: update refused for now',
          type,
          logicalId,
          physicalId,
          Object.assign(new Error('refused'), {
            name: 'AuthorizationErrorException',
            $metadata: { httpStatusCode: 403 },
          })
        );
      }
      if (!live.has(physicalId)) throw new Error(`test: ${physicalId} is not live`);
      updates.push({ physicalId, desired });
      live.set(physicalId, desired);
      return { physicalId, wasReplaced: false, attributes: {} };
    },
    delete: async (_id: string, physicalId: string) => {
      live.delete(physicalId);
    },
    readCurrentState: async (physicalId: string) => live.get(physicalId) ?? RESOURCE_NOT_FOUND,
  };
  const segment = (op: CompletedOperation, timestamp: number): RollbackJournalSegment => ({
    runId: `run-${timestamp}`,
    timestamp,
    reason: 'no-rollback-failure',
    initialDeploy: false,
    operations: [op],
  });
  const journal: RollbackJournal = {
    journalVersion: 1,
    stackName: 'S',
    region: REGION,
    segments: opts.world?.segments ?? [
      segment(replaceZA, 1),
      segment(updateA, 2),
      segment(replaceAB, 3),
    ],
  } as RollbackJournal;
  let saved: StackState = {
    version: 10,
    stackName: 'S',
    region: REGION,
    resources: opts.world?.resources ?? { T: rec(B, 'v3') },
    outputs: {},
    lastModified: 1,
    ...((opts.world === undefined || opts.world.superseded !== undefined) && {
      supersededResources: opts.world?.superseded ?? [
        { logicalId: 'T', supersededAt: 1, state: rec(Z, 'v0') },
      ],
    }),
  } as StackState;
  let pops = 0;
  let puts = 0;
  const journalStore = {
    loadRollbackJournal: async (): Promise<RollbackJournal | null> =>
      opts.realJournal === true
        ? loadRollbackJournal.call(journalStore as never, 'S', REGION)
        : journal,
    deleteRollbackJournal: async () => {
      journal.segments.length = 0;
    },
    putRawObject: async (_key: string, body: string) => {
      if (opts.realJournal !== true) return;
      Object.assign(journal, JSON.parse(body));
      if (opts.lostFirstAck === true && ++puts === 1) throw new Error('test: acknowledgement lost');
    },
    getRollbackJournalKey: () => 'k',
    rollbackJournalKey: () => 'k',
    journalTouches: new Map(),
    journalsReadAbsent: new Set(),
    readStackFile: async () => (journal.segments.length === 0 ? null : JSON.stringify(journal)),
  };
  setupMock.mockImplementation(async () => ({
    stateBackend: {
      ...rollbackJournalFake({
        loadRollbackJournal: async () =>
          opts.realJournal === true
            ? journalStore.loadRollbackJournal()
            : journal.segments.length === 0
              ? null
              : (structuredClone(journal) as RollbackJournal),
        popRollbackJournalSegment: async (stack, region, ...rest) => {
          // The process dies after the state save, before the pop's write.
          if (opts.killBeforeFirstPop === true && ++pops === 1) throw new Error('test: killed');
          const left = await popRollbackJournalSegment.call(journalStore as never, stack, region, ...rest);
          // The process dies right after the pop's write lands.
          if (opts.killAfterFirstPop === true && ++pops === 1) throw new Error('test: killed');
          return left;
        },
        addRollbackJournalEvidence: async (stack, region, evidence, at) => {
          if (opts.failEvidence === true && evidence.recreatedCopies !== undefined) {
            throw new Error('test: evidence write failed');
          }
          return addRollbackJournalEvidence.call(journalStore as never, stack, region, evidence, at);
        },
        dropRollbackJournalSegments: (stack, region, drop, run) =>
          dropRollbackJournalSegments.call(journalStore as never, stack, region, drop, run),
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
      getState: async (name: string) => (name === 'S' ? { state: structuredClone(saved), etag: 'e' } : null),
      purgeRollbackJournalVersions: async () => undefined,
      rollbackJournalReadAbsent: () => false,
      warmConnections: async () => undefined,
      saveState: async (_s: string, _r: string, body: StackState) => {
        saved = structuredClone(body);
        return 'e';
      },
      deleteState: async () => undefined,
      loadCreateTokenLedger: async () => null,
      readOwnStateWrite: async () => ({ kind: 'own', etag: 'e' }),
      stackRef: (stack: string, region: string) => `${stack} (${region})`,
    },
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
  }));
  const info = vi.mocked(getLogger().info);
  const error = vi.mocked(getLogger().error);
  const warn = vi.mocked(getLogger().warn);
  return {
    live,
    journal,
    saved: () => saved,
    updates,
    run: async (options = {}) => {
      info.mockClear();
      error.mockClear();
      warn.mockClear();
      const failed = await rollbackCommand('S', {
        statePrefix: 'cdkd',
        verbose: false,
        force: true,
        ...options,
      } as never).then(
        () => false,
        () => true
      );
      const lines = [...info.mock.calls, ...error.mock.calls, ...warn.mock.calls].map((c) =>
        String(c[0])
      );
      return { failed, lines };
    },
  };
}

beforeEach(() => {
  setupMock.mockReset();
});

describe('a void a write cannot report: a link to a copy id another logical id saved never vouches (tombstone)', () => {
  // S1 holds T's older op on D and U's saved link A -> R. S2 replaced D with E; its reversal
  // re-creates D's copy under R, a second source for R: neither link may vouch, on any path.
  const R = 'topic-re-1';
  const D = 'topic-d';
  const replace = (from: string, to: string, v0: string, v1: string) =>
    ({ ...replaceAB, physicalId: to, properties: { DisplayName: v1 }, previousState: rec(from, v0) }) as CompletedOperation;
  const older = {
    CREATE: { ...base, changeType: 'CREATE', physicalId: D, properties: { DisplayName: 'v2' } },
    'replacement reversal': replace(Z, D, 'v0', 'v2'),
  } as Record<string, CompletedOperation>;
  const newest = replace(D, 'topic-e', 'v2', 'v4');
  const other = { ...replace('x0', 'x1', 'xv0', 'xv1'), logicalId: 'X' } as CompletedOperation;
  const paths = {
    // The evidence PUT lands, its acknowledgement is lost; then the pop, then a kill.
    'a PUT that lands but throws': { lostFirstAck: true, killAfterFirstPop: true, links: { U: { [A]: R } }, ops: [newest] },
    // A later re-create in the same segment saves again, resending this run's link to R.
    'a later save': { killBeforeFirstPop: true, links: { U: { [A]: R } }, ops: [other, newest] },
    // The load drops two saved claims to R; the same PUT writes this run's fresh one.
    'a load that drops a collision': { killBeforeFirstPop: true, links: { U: { [A]: R }, V: { [B]: R } }, ops: [newest] },
  };
  for (const [path, { links, ops, ...kill }] of Object.entries(paths)) {
    for (const [kind, op] of Object.entries(older)) {
      it(`${path}, then a re-run: the older ${kind} leaves R alone`, async () => {
        const h = harness({
          realJournal: true,
          ...kill,
          world: {
            segments: [
              { runId: 'run-1', timestamp: 1, reason: 'no-rollback-failure', initialDeploy: false, operations: [op], recreatedCopies: links },
              { runId: 'run-2', timestamp: 2, reason: 'no-rollback-failure', initialDeploy: false, operations: ops },
            ],
            resources: { T: rec('topic-e', 'v4'), X: rec('x1', 'xv1') },
            live: [
              ['topic-e', { DisplayName: 'v4' }],
              ['x1', { DisplayName: 'xv1' }],
            ],
          },
        });
        await h.run();
        expect(h.live.get(R), "the first run's re-create of D's copy").toEqual({ DisplayName: 'v2' });
        h.updates.length = 0;
        await h.run();
        expect(h.updates.filter((u) => u.physicalId === R), 'an older revert sent to R').toEqual([]);
        expect(h.live.get(R), 'R deleted or replaced by an older op').toEqual({ DisplayName: 'v2' });
      }, 60_000);
    }
  }
});
