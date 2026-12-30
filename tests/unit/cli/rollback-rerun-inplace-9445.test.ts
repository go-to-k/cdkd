/**
 * go-to-k/cdkd#9445: a re-run of `cdkd rollback` after a kill or a failed segment reverts an older
 * segment's in-place UPDATE whose record a newer segment's reversal re-created, on the re-create
 * evidence the journal carried through the pop (`recreatedCopies`). Shape: S0 replaces Z -> A
 * (create-first, Z listed), S1 updates A in place, S2 replaces A -> B delete-first. The run is
 * stopped right after S2's pop (or S1's revert fails once); the re-run then reverts S1 on the
 * re-created copy and S0 puts Z back. Before the fix the re-run refused S1 with
 * ROLLBACK_UPDATE_RECORD_ELSEWHERE and kept the journal.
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
  dropRollbackJournalFailedOperations,
  dropRollbackJournalSegments,
  loadRollbackJournal,
  popRollbackJournalSegment,
  reduceRollbackJournalToFailedOperations,
} from '../../../src/state/s3-state-backend/rollback-journal.js';
import { classifyRollbackOp } from '../../../src/deployment/rollback-executor/plan/classify.js';
import {
  recreatedCopiesSaver,
  runEvidenceOf,
  loadSegmentMoves,
  replayMovesOf,
  type RevisionMoves,
} from '../../../src/deployment/rollback-executor/revision-readers.js';
import { withoutPendingParentSegments } from '../../../src/cli/commands/rollback/superseded-segments.js';
import { NESTED_PENDING_PARENT_REASON } from '../../../src/deployment/nested-child-journal.js';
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

/** The copy S2's reversal re-created from A's record: minted, so neither A nor B. */
const recreated = (h: Harness): string => {
  const ids = [...h.live.keys()].filter((id) => id.startsWith('topic-re-'));
  expect(ids).toHaveLength(1);
  return ids[0]!;
};

beforeEach(() => {
  setupMock.mockReset();
});

describe('a re-run after a stopped rollback reverts the older in-place update (#9445)', () => {
  it('killed right after the newer segment pops: the pop carried the re-create evidence', async () => {
    const h = harness({ killAfterFirstPop: true });
    const first = await h.run();
    expect(first.failed).toBe(true);
    const copy = recreated(h);
    expect(h.saved().resources['T']?.physicalId).toBe(copy);
    expect(h.journal.segments.map((s) => s.timestamp)).toEqual([1, 2]);
    expect(h.journal.segments[1]?.recreatedCopies).toEqual({ T: { [A]: copy } });
    expect(h.updates).toEqual([]);

    const rerun = await h.run();
    expect(rerun.lines.filter((l) => l.includes('(REFUSED)')), 'the plan refused S1').toEqual([]);
    expect(rerun.failed, rerun.lines.join('\n')).toBe(false);
    expect(h.updates).toEqual([{ physicalId: copy, desired: { DisplayName: 'v1' } }]);
    expect(h.journal.segments).toEqual([]);
    expect(h.saved().resources['T']).toMatchObject({ physicalId: Z, properties: { DisplayName: 'v0' } });
    expect([...h.live.keys()]).toEqual([Z]);
  }, 60_000);

  it("the older segment's revert fails once: the re-run reads the carried evidence, not memory", async () => {
    const h = harness({ failFirstUpdate: true });
    const first = await h.run();
    expect(first.failed).toBe(true);
    const copy = recreated(h);
    expect(h.journal.segments.map((s) => s.timestamp)).toEqual([1, 2]);
    expect(h.journal.segments[1]?.recreatedCopies).toEqual({ T: { [A]: copy } });

    const rerun = await h.run();
    expect(rerun.lines.filter((l) => l.includes('(REFUSED)')), 'the plan refused S1').toEqual([]);
    expect(rerun.failed, rerun.lines.join('\n')).toBe(false);
    expect(h.updates).toEqual([{ physicalId: copy, desired: { DisplayName: 'v1' } }]);
    expect(h.journal.segments).toEqual([]);
    expect(h.saved().resources['T']).toMatchObject({ physicalId: Z, properties: { DisplayName: 'v0' } });
    expect([...h.live.keys()]).toEqual([Z]);
  }, 60_000);

  it('killed after the state save, before the pop: the re-run replays the newer segment as done first', async () => {
    const h = harness({ killBeforeFirstPop: true });
    const first = await h.run();
    expect(first.failed).toBe(true);
    const copy = recreated(h);
    expect(h.saved().resources['T']?.physicalId).toBe(copy);
    expect(h.journal.segments.map((s) => s.timestamp)).toEqual([1, 2, 3]);
    expect(h.journal.segments[2]?.recreatedCopies).toEqual({ T: { [A]: copy } });

    const rerun = await h.run();
    expect(rerun.lines.filter((l) => l.includes('(REFUSED)')), 'the plan refused S1').toEqual([]);
    expect(rerun.failed, rerun.lines.join('\n')).toBe(false);
    expect(h.updates).toEqual([{ physicalId: copy, desired: { DisplayName: 'v1' } }]);
    expect(h.journal.segments).toEqual([]);
    expect(h.saved().resources['T']).toMatchObject({ physicalId: Z, properties: { DisplayName: 'v0' } });
    expect([...h.live.keys()]).toEqual([Z]);
  }, 60_000);

  it('the same run, uninterrupted, still reverts every segment', async () => {
    const h = harness({});
    const only = await h.run();
    expect(only.failed, only.lines.join('\n')).toBe(false);
    const copies = h.updates.map((u) => u.physicalId);
    expect(copies).toHaveLength(1);
    expect(copies[0]).toMatch(/^topic-re-/);
    expect(h.journal.segments).toEqual([]);
    expect(h.saved().resources['T']).toMatchObject({ physicalId: Z, properties: { DisplayName: 'v0' } });
    expect([...h.live.keys()]).toEqual([Z]);
  }, 60_000);
});

const QUEUE = 'AWS::SQS::Queue';
const C = 'shared-c';

/** S1 updated T in place on A; an earlier run's S2 reversal re-created it as C and saved that. */
const olderWithEvidence = (timestamp = 2): RollbackJournalSegment => ({
  runId: `run-${timestamp}`,
  timestamp,
  reason: 'no-rollback-failure',
  initialDeploy: false,
  operations: [updateA],
  recreatedCopies: { T: { [A]: C } },
});

describe('the plan matches what the run does to an older op a re-created copy reads (#9445)', () => {
  it.each([
    ['delete-first', {}],
    ['create-first, the old copy deleted at the end', { oldDeletedBeforeCreate: false }],
  ])("an even older update of what T reads (%s): the plan says the run may refuse the segment, as it does", async (_, flags) => {
    const P = 'topic-p';
    const withP = (r: ResourceState): ResourceState => ({ ...r, dependencies: ['P'] });
    const onP = <T extends CompletedOperation>(op: T): T =>
      ({ ...op, previousState: withP(op.previousState!) }) as T;
    const updateP = {
      ...base,
      logicalId: 'P',
      changeType: 'UPDATE',
      physicalId: P,
      properties: { DisplayName: 'p1' },
      previousState: rec(P, 'p0'),
      wasReplaced: false,
    } as CompletedOperation;
    const seg = (ops: CompletedOperation[], timestamp: number): RollbackJournalSegment => ({
      runId: `run-${timestamp}`,
      timestamp,
      reason: 'no-rollback-failure',
      initialDeploy: false,
      operations: ops,
    });
    const h = harness({
      world: {
        segments: [seg([updateP], 1), seg([onP(updateA)], 2), seg([onP({ ...replaceAB, ...flags } as CompletedOperation)], 3)],
        resources: { T: withP(rec(B, 'v3')), P: rec(P, 'p1') },
        live: [[B, { DisplayName: 'v3' }], [P, { DisplayName: 'p1' }]],
      },
    });
    const run = await h.run();
    const refusedSegment = (lines: string[]): boolean =>
      lines.some((l) => /REFUSED( at run time)?: Not rolling back this journal segment: T,/.test(l));
    const plan = run.lines.slice(0, run.lines.findIndex((l) => l.startsWith('Rolling back')));
    expect(run.failed).toBe(true);
    expect(run.lines.some((l) => l.includes('Not rolling back this journal segment: T'))).toBe(true);
    expect(refusedSegment(plan), plan.join('\n')).toBe(true);
  }, 60_000);
});

describe('the plan keeps an in-place revert on the id the run records (#9445)', () => {
  it('an update that moved the id: both plan and run revert the older update on the previous id', async () => {
    const P0 = 'topic-p0';
    const P1 = 'topic-p1';
    const seg = (op: CompletedOperation, timestamp: number): RollbackJournalSegment => ({
      runId: `run-${timestamp}`,
      timestamp,
      reason: 'no-rollback-failure',
      initialDeploy: false,
      operations: [op],
    });
    const update = (from: string, to: string, v0: string, v1: string) =>
      ({
        ...base,
        changeType: 'UPDATE',
        physicalId: to,
        properties: { DisplayName: v1 },
        previousState: rec(from, v0),
        wasReplaced: false,
      }) as CompletedOperation;
    const h = harness({
      world: {
        segments: [seg(update(P0, P0, 'v0', 'v1'), 1), seg(update(P0, P1, 'v1', 'v2'), 2)],
        resources: { T: rec(P1, 'v2') },
        live: [[P0, { DisplayName: 'v1' }], [P1, { DisplayName: 'v2' }]],
      },
    });
    const run = await h.run();
    const plan = run.lines.slice(0, run.lines.findIndex((l) => l.startsWith('Rolling back')));
    expect(plan.some((l) => l.includes('REFUSED')), plan.join('\n')).toBe(false);
    expect(run.failed, run.lines.join('\n')).toBe(false);
    expect(h.saved().resources['T']?.physicalId).toBe(P0);
  }, 60_000);
});

describe('a newer segment naming the re-created id voids the evidence (#9445, ids recur)', () => {
  it('a same-id type change a newer deploy left, kept by --orphan and popped: the re-run refuses', async () => {
    const typeChange = {
      ...base,
      resourceType: QUEUE,
      changeType: 'UPDATE',
      physicalId: C,
      properties: { QueueName: C },
      previousState: rec(C, 'v2'),
      previousResourceType: TYPE,
      wasReplaced: true,
      oldResourceRetained: false,
      oldDeletedBeforeCreate: true,
    } as CompletedOperation;
    const h = harness({
      killAfterFirstPop: true,
      world: {
        segments: [
          olderWithEvidence(),
          { runId: 'run-4', timestamp: 4, reason: 'no-rollback-failure', initialDeploy: false, operations: [typeChange] },
        ],
        resources: { T: { ...rec(C, 'q'), resourceType: QUEUE, properties: { QueueName: C } } },
        live: [[C, { QueueName: C }]],
      },
    });
    await h.run({ orphan: ['T'] });
    expect(h.journal.segments.map((s) => s.timestamp)).toEqual([2]);
    const rerun = await h.run();
    expect(h.updates, 'an older in-place revert sent to the newer deploy\'s copy').toEqual([]);
    expect(rerun.failed).toBe(true);
    expect(rerun.lines.some((l) => l.includes('(REFUSED) T'))).toBe(true);
    expect(h.journal.segments.map((s) => s.timestamp)).toEqual([2]);
  }, 60_000);

  describe('a lost evidence write: a reversal re-creates another copy under the reused id (B4a)', () => {
    // An earlier rollback re-created A's copy as R (saved on S2); S3 replaced R with D, S4 D with
    // E. This run's reversal of S4 re-creates D's copy, minted under the reused id R.
    const R = 'topic-re-1';
    const replace = (from: string, to: string, v0: string, v1: string) =>
      ({ ...replaceAB, physicalId: to, properties: { DisplayName: v1 }, previousState: rec(from, v0) }) as CompletedOperation;
    const world = (): World => ({
      segments: [
        { ...olderWithEvidence(), recreatedCopies: { T: { [A]: R } } },
        { runId: 'run-3', timestamp: 3, reason: 'no-rollback-failure', initialDeploy: false, operations: [replace(R, 'topic-d', 'v2', 'v3')] },
        { runId: 'run-4', timestamp: 4, reason: 'no-rollback-failure', initialDeploy: false, operations: [replace('topic-d', 'topic-e', 'v3', 'v4')] },
      ],
      resources: { T: rec('topic-e', 'v4') },
      live: [['topic-e', { DisplayName: 'v4' }]],
    });

    for (const kill of ['none', 'after the first pop', 'before the first pop'] as const) {
      it(`the evidence write fails, killed ${kill}: no re-run reverts the older update onto that copy`, async () => {
        const h = harness({
          failEvidence: true,
          killAfterFirstPop: kill === 'after the first pop',
          killBeforeFirstPop: kill === 'before the first pop',
          world: world(),
        });
        for (const _ of [1, 2, 3]) await h.run();
        expect(h.updates.filter((u) => u.desired['DisplayName'] === 'v1'), "S2's revert sent to D's copy").toEqual([]);
      }, 60_000);
    }
  });

  describe('a void a write cannot report: a link to a copy id another logical id saved never vouches (tombstone)', () => {
    // S1 holds T's older op on D and U's saved link A -> R. S2 replaced D with E; its reversal
    // re-creates D's copy under R, a second source for R: neither link may vouch, on any path.
    const R = 'topic-re-1';
    const D = 'topic-d';
    const replace = (from: string, to: string, v0: string, v1: string) =>
      ({ ...replaceAB, physicalId: to, properties: { DisplayName: v1 }, previousState: rec(from, v0) }) as CompletedOperation;
    const older = {
      UPDATE: { ...updateA, physicalId: D, previousState: rec(D, 'v1') },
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

  it('a DELETE then CREATE of the same id in dropped nested-pending-parent segments: refused', async () => {
    const pending = (timestamp: number, op: CompletedOperation): RollbackJournalSegment => ({
      runId: `run-${timestamp}`,
      timestamp,
      reason: NESTED_PENDING_PARENT_REASON,
      initialDeploy: false,
      operations: [op],
    });
    const h = harness({
      world: {
        segments: [
          olderWithEvidence(),
          pending(4, { ...base, changeType: 'DELETE', physicalId: C, previousState: rec(C, 'v2') } as CompletedOperation),
          pending(5, { ...base, changeType: 'CREATE', physicalId: C, properties: { DisplayName: 'v9' } } as CompletedOperation),
        ],
        resources: { T: rec(C, 'v9') },
        live: [[C, { DisplayName: 'v9' }]],
      },
    });
    const run = await h.run();
    expect(h.updates, 'an older in-place revert sent to the newer deploy\'s copy').toEqual([]);
    expect(run.failed).toBe(true);
    expect(run.lines.some((l) => l.includes('(REFUSED) T'))).toBe(true);
    expect(h.live.get(C)).toEqual({ DisplayName: 'v9' });
  }, 60_000);

  it("main's CREATE arm too: an older CREATE never deletes the reused id its saved evidence named", async () => {
    const pending = (timestamp: number, op: CompletedOperation): RollbackJournalSegment => ({
      runId: `run-${timestamp}`,
      timestamp,
      reason: NESTED_PENDING_PARENT_REASON,
      initialDeploy: false,
      operations: [op],
    });
    const createA = { ...base, changeType: 'CREATE', physicalId: A, properties: { DisplayName: 'v9' } } as CompletedOperation;
    const h = harness({
      world: {
        segments: [
          { ...olderWithEvidence(), operations: [createA] },
          pending(4, { ...base, changeType: 'DELETE', physicalId: C, previousState: rec(C, 'v9') } as CompletedOperation),
          pending(5, { ...base, changeType: 'CREATE', physicalId: C, properties: { DisplayName: 'v9' } } as CompletedOperation),
        ],
        resources: { T: rec(C, 'v9') },
        live: [[C, { DisplayName: 'v9' }]],
      },
    });
    await h.run();
    expect(h.live.has(C), "the older CREATE deleted the newer deploy's copy").toBe(true);
    expect(h.saved().resources['T']?.physicalId).toBe(C);
  }, 60_000);
});

const COPY = 'topic-re-1';
const NEWER_COPY = 'topic-re-2';

function journalOf(
  newer: Partial<RollbackJournalSegment>,
  older: Partial<RollbackJournalSegment> = {}
): { journal: RollbackJournal; store: object } {
  const journal = {
    journalVersion: 1,
    stackName: 'S',
    region: REGION,
    segments: [
      { runId: 'run-2', timestamp: 2, reason: 'no-rollback-failure', initialDeploy: false, operations: [updateA], ...older },
      { runId: 'run-3', timestamp: 3, reason: 'no-rollback-failure', initialDeploy: false, operations: [replaceAB], ...newer },
    ],
  } as RollbackJournal;
  const store = {
    loadRollbackJournal: async () => journal,
    deleteRollbackJournal: async () => {
      journal.segments.length = 0;
    },
    putRawObject: async () => undefined,
    getRollbackJournalKey: () => 'k',
  };
  return { journal, store };
}

/** What a re-run's fresh map reads for the older in-place op from the segment the route left. */
function verdictOn(segment: RollbackJournalSegment | undefined, recordId: string): string {
  expect(segment?.operations).toContainEqual(updateA);
  const moves: RevisionMoves = new Map();
  loadSegmentMoves(moves, segment!);
  return classifyRollbackOp(updateA, { T: rec(recordId, 'v2') }, new Set(), replayMovesOf(moves));
}

describe('every route that removes or rewrites a segment keeps the in-place evidence (#9445)', () => {
  const evidence = { recreatedCopies: { T: { [A]: COPY } } };

  it('popRollbackJournalSegment carries it onto the older segment', async () => {
    const { journal, store } = journalOf(evidence);
    await popRollbackJournalSegment.call(store as never, 'S', REGION);
    expect(journal.segments).toHaveLength(1);
    expect(verdictOn(journal.segments[0], COPY)).toBe('revert');
  });

  it('dropRollbackJournalSegments (a nested child drop) carries it onto the older segment', async () => {
    const { journal, store } = journalOf(evidence);
    await dropRollbackJournalSegments.call(store as never, 'S', REGION, (s) => s.timestamp === 3);
    expect(journal.segments).toHaveLength(1);
    expect(verdictOn(journal.segments[0], COPY)).toBe('revert');
  });

  it("an orphaned child segment's in-memory drop carries it as the on-disk drop does", () => {
    const { journal } = journalOf({ ...evidence, reason: NESTED_PENDING_PARENT_REASON });
    const kept = withoutPendingParentSegments(journal.segments);
    expect(kept).toHaveLength(1);
    expect(verdictOn(kept[0], COPY)).toBe('revert');
  });

  it('a failed-op strip on the segment keeps what it carries', async () => {
    const failed = { ...updateA, attemptedProperties: { DisplayName: 'v2' } } as never;
    const { journal, store } = journalOf({}, { ...evidence, failedOperations: [failed] });
    expect(await dropRollbackJournalFailedOperations.call(store as never, 'S', REGION, () => true)).toBe(1);
    expect(verdictOn(journal.segments[0], COPY)).toBe('revert');
  });

  it('the reduce to failed ops leaves no completed op to read it, and keeps the failed ones', async () => {
    const failed = { ...updateA, attemptedProperties: { DisplayName: 'v2' } } as never;
    const { journal, store } = journalOf(evidence, { failedOperations: [failed] });
    await reduceRollbackJournalToFailedOperations.call(store as never, 'S', REGION, () => true);
    expect(journal.segments.flatMap((s) => s.operations)).toEqual([]);
    expect(journal.segments.flatMap((s) => s.failedOperations ?? [])).toEqual([failed]);
  });

  it('a chain of re-creates of the logical id is evidence; each link one reversal that ran', async () => {
    const { journal, store } = journalOf({ recreatedCopies: { T: { [A]: COPY, [COPY]: NEWER_COPY } } });
    await popRollbackJournalSegment.call(store as never, 'S', REGION);
    expect(verdictOn(journal.segments[0], NEWER_COPY)).toBe('revert');
  });

  it('a copy the newer segment left marked is skipped, never reverted, whatever the evidence says', async () => {
    const { journal, store } = journalOf({ ...evidence, heldCopies: { T: [COPY] } });
    await popRollbackJournalSegment.call(store as never, 'S', REGION);
    expect(verdictOn(journal.segments[0], COPY)).toBe('skip-mismatch');
  });

  it('evidence of another logical id, from another id or of another copy is none: refused', async () => {
    const none: Array<Record<string, Record<string, string>>> = [
      { X: { [A]: COPY } },
      { T: { [Z]: COPY } },
      { T: { [A]: NEWER_COPY } },
    ];
    for (const recreatedCopies of none) {
      const { journal, store } = journalOf({ recreatedCopies });
      await popRollbackJournalSegment.call(store as never, 'S', REGION);
      expect(verdictOn(journal.segments[0], COPY), JSON.stringify(recreatedCopies)).toBe(
        'refuse-stale-update'
      );
    }
  });

  describe('an op of a newer segment that names the copy voids an older segment\'s link (ids recur)', () => {
    type Role = 'physicalId' | 'previousState' | 'same-id type change' | 'another logical id';
    const naming = (role: Role): CompletedOperation =>
      role === 'physicalId'
        ? ({ ...base, changeType: 'CREATE', physicalId: COPY, properties: { DisplayName: 'v9' } } as CompletedOperation)
        : role === 'same-id type change'
          ? ({
              ...base,
              resourceType: 'AWS::SQS::Queue',
              changeType: 'UPDATE',
              physicalId: COPY,
              properties: {},
              previousState: rec(COPY, 'v2'),
            } as CompletedOperation)
          : role === 'another logical id'
            ? ({ ...base, logicalId: 'U', changeType: 'DELETE', physicalId: COPY, previousState: rec(COPY, 'v9') } as CompletedOperation)
            : ({ ...base, changeType: 'DELETE', physicalId: COPY, previousState: rec(COPY, 'v9') } as CompletedOperation);
    for (const role of ['physicalId', 'same-id type change', 'another logical id'] as const) {
      it(`popped (${role})`, async () => {
        const { journal, store } = journalOf({ operations: [naming(role)] }, evidence);
        await popRollbackJournalSegment.call(store as never, 'S', REGION);
        expect(verdictOn(journal.segments[0], COPY)).toBe('refuse-stale-update');
      });
    }
    it('an op of the same logical id on that copy itself (its delete, an in-place update, a replacement away) voids nothing', async () => {
      const onCopy: CompletedOperation[] = [
        naming('previousState'),
        { ...base, changeType: 'UPDATE', physicalId: COPY, properties: { DisplayName: 'v9' }, previousState: rec(COPY, 'v2'), wasReplaced: false } as CompletedOperation,
        { ...base, changeType: 'UPDATE', physicalId: 'topic-z', properties: { DisplayName: 'v9' }, previousState: rec(COPY, 'v2') } as CompletedOperation,
      ];
      for (const op of onCopy) {
        const { journal, store } = journalOf({ operations: [op] }, evidence);
        await popRollbackJournalSegment.call(store as never, 'S', REGION);
        expect(verdictOn(journal.segments[0], COPY), JSON.stringify(op)).toBe('revert');
      }
    });
    it('dropped', async () => {
      const { journal, store } = journalOf({ operations: [naming('physicalId')] }, evidence);
      await dropRollbackJournalSegments.call(store as never, 'S', REGION, (s) => s.timestamp === 3);
      expect(verdictOn(journal.segments[0], COPY)).toBe('refuse-stale-update');
    });
    it('dropped in memory (a nested-pending-parent segment)', () => {
      const { journal } = journalOf(
        { operations: [naming('physicalId')], reason: NESTED_PENDING_PARENT_REASON },
        evidence
      );
      expect(verdictOn(withoutPendingParentSegments(journal.segments)[0], COPY)).toBe('refuse-stale-update');
    });
    it('a failed op stripped from the newer segment, which then pops', async () => {
      const failed = { ...naming('physicalId'), attemptedProperties: { DisplayName: 'v9' } } as never;
      const { journal, store } = journalOf({ operations: [], failedOperations: [failed] }, evidence);
      await dropRollbackJournalFailedOperations.call(store as never, 'S', REGION, () => true);
      expect(journal.segments[1]?.failedOperations).toBeUndefined();
      await popRollbackJournalSegment.call(store as never, 'S', REGION);
      expect(verdictOn(journal.segments[0], COPY)).toBe('refuse-stale-update');
    });
    it('still present: the re-run reads it before the older segment, in the same run', () => {
      const { journal } = journalOf({ operations: [naming('physicalId')] }, evidence);
      const moves: RevisionMoves = new Map();
      loadSegmentMoves(moves, journal.segments[1]!);
      loadSegmentMoves(moves, journal.segments[0]!);
      expect(
        classifyRollbackOp(updateA, { T: rec(COPY, 'v2') }, new Set(), replayMovesOf(moves))
      ).toBe('refuse-stale-update');
    });
    it('still present, a failed replacement of T that recorded no new id: the load voids it', () => {
      const failed = {
        ...base,
        changeType: 'UPDATE',
        physicalId: undefined,
        previousState: rec(COPY, 'v2'),
        oldDeletedBeforeCreate: true,
        attemptedProperties: { DisplayName: 'v9' },
      } as never;
      const { journal } = journalOf({ operations: [], failedOperations: [failed] }, evidence);
      const moves: RevisionMoves = new Map();
      loadSegmentMoves(moves, journal.segments[1]!);
      loadSegmentMoves(moves, journal.segments[0]!);
      expect(
        classifyRollbackOp(updateA, { T: rec(COPY, 'v2') }, new Set(), replayMovesOf(moves))
      ).toBe('refuse-stale-update');
    });
    it('a newer reversal that re-creates another copy under the same id voids the older link (pop, in memory)', async () => {
      // S0 holds T: A -> C; S1 replaced C with D, S2 D with E; S2's reversal re-creates D under C.
      const replace = (from: string, to: string) =>
        ({ ...base, changeType: 'UPDATE', physicalId: to, properties: { DisplayName: 'v9' }, previousState: rec(from, 'v2'), wasReplaced: true }) as CompletedOperation;
      const { journal, store } = journalOf({ operations: [replace(COPY, 'topic-d')] }, evidence);
      journal.segments.push({ runId: 'run-4', timestamp: 4, reason: 'no-rollback-failure', initialDeploy: false, operations: [replace('topic-d', 'topic-e')] });
      const run: RevisionMoves = new Map();
      loadSegmentMoves(run, journal.segments[2]!);
      replayMovesOf(run).noteRecreated?.({ T: rec(COPY, 'v2') }, { logicalId: 'T', fromId: 'topic-d', createdId: COPY, replacedId: 'topic-e' });
      loadSegmentMoves(run, journal.segments[1]!);
      loadSegmentMoves(run, journal.segments[0]!);
      expect(classifyRollbackOp(updateA, { T: rec(COPY, 'v2') }, new Set(), replayMovesOf(run))).toBe('refuse-stale-update');
      journal.segments[2]!.recreatedCopies = { T: { 'topic-d': COPY } };
      await popRollbackJournalSegment.call(store as never, 'S', REGION);
      await popRollbackJournalSegment.call(store as never, 'S', REGION);
      expect(verdictOn(journal.segments[0], COPY)).toBe('refuse-stale-update');
    });
    it('the mirror order: a saved link loaded first, then a re-create of this run under the same id from another source', () => {
      const { journal } = journalOf(evidence);
      const run: RevisionMoves = new Map();
      loadSegmentMoves(run, journal.segments[1]!);
      replayMovesOf(run).noteRecreated?.({ T: rec(COPY, 'v2') }, { logicalId: 'T', fromId: 'topic-d', createdId: COPY, replacedId: 'topic-e' });
      loadSegmentMoves(run, journal.segments[0]!);
      expect(classifyRollbackOp(updateA, { T: rec(COPY, 'v2') }, new Set(), replayMovesOf(run))).toBe('refuse-stale-update');
    });
    it("two saved sources for one copy in a newer segment vouch for no older link to it (update, CREATE, replacement)", () => {
      const { journal } = journalOf({ recreatedCopies: { T: { 'topic-d': COPY, 'topic-e': COPY } } }, evidence);
      const run: RevisionMoves = new Map();
      loadSegmentMoves(run, journal.segments[1]!);
      loadSegmentMoves(run, journal.segments[0]!);
      const view = replayMovesOf(run);
      expect(classifyRollbackOp(updateA, { T: rec(COPY, 'v2') }, new Set(), view)).toBe('refuse-stale-update');
      expect(view.recreatedFrom?.('T', A, COPY)).toBe(false);
    });
    it("a save that finds this run's link colliding with a saved one voids it, so the pop does not carry it back", async () => {
      const { journal, store } = journalOf({}, { recreatedCopies: { U: { 'topic-u': COPY } } });
      const saver = recreatedCopiesSaver(
        { addRollbackJournalEvidence: (...args) => addRollbackJournalEvidence.call(store as never, ...args) },
        'S',
        REGION,
        { warn: () => undefined }
      );
      const run: RevisionMoves = new Map();
      saver.replaying(run, journal.segments[1]!);
      replayMovesOf(run).noteRecreated?.({ T: rec(COPY, 'v2') }, { logicalId: 'T', fromId: 'topic-d', createdId: COPY, replacedId: 'topic-e' });
      await saver.save();
      expect(journal.segments.map((s) => s.recreatedCopies)).toEqual([undefined, undefined]);
      await saver.pop(
        {
          popRollbackJournalSegment: (...args: Parameters<typeof popRollbackJournalSegment>) =>
            popRollbackJournalSegment.call(store as never, ...args),
        } as never,
        run,
        journal.segments[1]!,
        {}
      );
      expect(journal.segments).toHaveLength(1);
      expect(journal.segments[0]!.recreatedCopies).toBeUndefined();
    });
    it('a copy this run re-creates under its own id is no second source', () => {
      const { journal } = journalOf(evidence);
      const run: RevisionMoves = new Map();
      loadSegmentMoves(run, journal.segments[1]!);
      replayMovesOf(run).noteOwned?.('T', COPY, COPY);
      loadSegmentMoves(run, journal.segments[0]!);
      expect(classifyRollbackOp(updateA, { T: rec(COPY, 'v2') }, new Set(), replayMovesOf(run))).toBe('revert');
    });
    it('a revert along a saved chain (A -> C -> F) is no second source for F', () => {
      const { journal } = journalOf({ recreatedCopies: { T: { [A]: 'topic-c', 'topic-c': COPY } } });
      const run: RevisionMoves = new Map();
      loadSegmentMoves(run, journal.segments[1]!);
      replayMovesOf(run).noteOwned?.('T', A, COPY);
      loadSegmentMoves(run, journal.segments[0]!);
      expect(classifyRollbackOp(updateA, { T: rec(COPY, 'v2') }, new Set(), replayMovesOf(run))).toBe('revert');
      // No shortcut A -> F is saved beside the chain: it would be a second source for F.
      expect(runEvidenceOf(run).recreated).toEqual({});
    });
    it("this run's re-create and its revert that lands on that copy both vouch", () => {
      const run: RevisionMoves = new Map();
      const view = replayMovesOf(run);
      view.noteRecreated?.({ T: rec(COPY, 'v2') }, { logicalId: 'T', fromId: A, createdId: COPY, replacedId: B });
      view.noteOwned?.('T', 'topic-p', COPY);
      expect(view.recreatedFrom?.('T', A, COPY)).toBe(true);
      expect(view.recreatedFrom?.('T', 'topic-p', COPY)).toBe(true);
    });
    it('an id a skipped op found unexplained voids older links: in memory, and through the pop and the drop', async () => {
      const run: RevisionMoves = new Map();
      const { journal } = journalOf(evidence);
      loadSegmentMoves(run, journal.segments[1]!);
      replayMovesOf(run).noteUnexplained?.(COPY);
      loadSegmentMoves(run, journal.segments[0]!);
      expect(classifyRollbackOp(updateA, { T: rec(COPY, 'v2') }, new Set(), replayMovesOf(run))).toBe('refuse-stale-update');
      const popped = journalOf({}, evidence);
      await popRollbackJournalSegment.call(popped.store as never, 'S', REGION, undefined, [], undefined, {}, { unexplained: [COPY] });
      expect(verdictOn(popped.journal.segments[0], COPY)).toBe('refuse-stale-update');
      const dropped = journalOf({}, evidence);
      await dropRollbackJournalSegments.call(dropped.store as never, 'S', REGION, (s) => s.timestamp === 3, { unexplained: [COPY] });
      expect(verdictOn(dropped.journal.segments[0], COPY)).toBe('refuse-stale-update');
      const kept = journalOf({}, evidence);
      await popRollbackJournalSegment.call(kept.store as never, 'S', REGION);
      expect(verdictOn(kept.journal.segments[0], COPY)).toBe('revert');
    });
    it("the mirror order on disk: a link the popped segment carries to an id this run's claims shared is not carried", async () => {
      const run: RevisionMoves = new Map();
      const { journal, store } = journalOf(evidence);
      loadSegmentMoves(run, journal.segments[1]!);
      replayMovesOf(run).noteRecreated?.({ T: rec(COPY, 'v2') }, { logicalId: 'T', fromId: 'topic-d', createdId: COPY, replacedId: 'topic-e' });
      await popRollbackJournalSegment.call(store as never, 'S', REGION, undefined, [], undefined, {}, runEvidenceOf(run));
      expect(verdictOn(journal.segments[0], COPY)).toBe('refuse-stale-update');
    });
    it("the pop writes this run's links the separate save lost", async () => {
      const { journal, store } = journalOf({});
      await popRollbackJournalSegment.call(store as never, 'S', REGION, undefined, [], undefined, {}, { recreated: { T: { [A]: COPY } } });
      expect(verdictOn(journal.segments[0], COPY)).toBe('revert');
      const dropped = journalOf({});
      await dropRollbackJournalSegments.call(dropped.store as never, 'S', REGION, (s) => s.timestamp === 3, { recreated: { T: { 'topic-d': COPY } } });
      expect(dropped.journal.segments[0]?.recreatedCopies).toEqual({ T: { 'topic-d': COPY } });
    });
    it("the popped segment's own link is kept, though its own op names that copy", async () => {
      const { journal, store } = journalOf({
        operations: [naming('previousState')],
        recreatedCopies: { T: { [A]: COPY } },
      });
      await popRollbackJournalSegment.call(store as never, 'S', REGION);
      expect(verdictOn(journal.segments[0], COPY)).toBe('revert');
    });
    it('a newer segment naming another id leaves the link', async () => {
      const { journal, store } = journalOf({ operations: [replaceAB] }, evidence);
      await popRollbackJournalSegment.call(store as never, 'S', REGION);
      expect(verdictOn(journal.segments[0], COPY)).toBe('revert');
    });
  });

  it('a re-point move the pop carries (`restoredMoves`) is none: refused', async () => {
    const { journal, store } = journalOf({ restoredMoves: { T: { [A]: COPY } } });
    await popRollbackJournalSegment.call(store as never, 'S', REGION);
    expect(verdictOn(journal.segments[0], COPY)).toBe('refuse-stale-update');
  });
});
