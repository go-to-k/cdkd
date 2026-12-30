/**
 * `cdkd rollback` over two failed renames of a queue and the subscription that reads it (the
 * `rollback-stacked-renames` integ): the newer segment's rollback re-adopts both older copies and
 * deletes its own, so the subscription it leaves in state is the older deploy's and refuses nothing.
 * Where the newer rollback cannot show that, the older segment stays refused (#9400).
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
import { revertNestedChildFromJournal } from '../../../src/deployment/nested-child-journal.js';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor.js';
import { addSuperseded } from '../../../src/deployment/superseded-resources.js';
import {
  addRollbackJournalEvidence,
  popRollbackJournalSegment,
} from '../../../src/state/s3-state-backend/rollback-journal.js';
import {
  newerIdsWalk,
  restoredByReplay,
  writtenByNewer,
} from '../../../src/deployment/rollback-executor/restored-records.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import type { RollbackJournal, RollbackJournalSegment } from '../../../src/types/rollback-journal.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import { getLogger } from '../../../src/utils/logger.js';

const REGION = 'us-east-1';
const QUEUE = 'AWS::SQS::Queue';
const SUB = 'AWS::SNS::Subscription';
const REFUSED = 'Not rolling back this journal segment: Sub, which a newer deploy wrote';

interface Options {
  /** Deletes of the Sub copy the newer deploy made that AWS refuses, first to last. */
  newSubDeleteRefusals?: number;
  /** The first deploy's subscription, deleted by hand before the rollback (as the integ does). */
  firstSubGone?: boolean;
  /** The deploys kept the old copies whole (`oldResourceMaySurvive: 'kept'`), so the plan decides. */
  kept?: boolean;
  /** The second deploy replaces only the subscription. */
  subOnlySecond?: boolean;
  /** The old copies were kept by `UpdateReplacePolicy: Retain`: the plan decides the re-adopt. */
  retainedOld?: boolean;
  /** The queue reads a dead-letter queue the first deploy renamed and the second left. */
  queueReadsDlq?: boolean;
  /** Deletes of the first deploy's new queue that AWS refuses, first to last. */
  olderQueueDeleteRefusals?: number;
}

function world(opts: Options) {
  const live = new Map<string, Record<string, unknown>>();
  let minted = 0;
  let refusals = opts.newSubDeleteRefusals ?? 0;
  let queueRefusals = opts.olderQueueDeleteRefusals ?? 0;
  const put = (type: string, properties: Record<string, unknown>): string => {
    const id =
      type === SUB
        ? `arn:aws:sns:${REGION}:123456789012:hub:0000000${++minted}-aaaa-bbbb-cccc-dddddddddddd`
        : `https://sqs.${REGION}.amazonaws.com/123456789012/${String(properties['QueueName'])}`;
    if (live.has(id)) throw new Error(`test: ${id} is taken`);
    live.set(id, properties);
    return id;
  };
  const arn = (url: string) => `arn:aws:sqs:${REGION}:123456789012:${url.split('/').at(-1)}`;
  const record = (type: string, properties: Record<string, unknown>, dependencies: string[]): ResourceState => {
    const physicalId = put(type, properties);
    return {
      physicalId,
      resourceType: type,
      properties,
      attributes: type === QUEUE ? { Arn: arn(physicalId) } : {},
      dependencies,
      provisionedBy: 'sdk',
    };
  };
  const queueOf = (v: number) => ({ QueueName: `q-${v}` });
  const subOf = (queueId: string, v = 0) => ({
    Protocol: 'sqs',
    Endpoint: arn(queueId),
    ...(v > 1 && { RawMessageDelivery: 'true' }),
  });
  const resources: Record<string, ResourceState> = {};
  const dlqOf = (v: number) => ({ QueueName: `d-${v}` });
  const withDlq = (props: Record<string, unknown>) =>
    opts.queueReadsDlq === true
      ? { ...props, RedrivePolicy: { deadLetterTargetArn: arn(resources['Dlq']!.physicalId) } }
      : props;
  const queueDeps = opts.queueReadsDlq === true ? ['Dlq'] : [];
  if (opts.queueReadsDlq === true) resources['Dlq'] = record(QUEUE, dlqOf(0), []);
  resources['Queue'] = record(QUEUE, withDlq(queueOf(0)), queueDeps);
  resources['Sub'] = record(SUB, subOf(resources['Queue'].physicalId), ['Queue']);
  const firstSub = resources['Sub'].physicalId;
  const host: Pick<StackState, 'supersededResources'> = {};
  const segments = [1, 2].map((v) => {
    const operations: CompletedOperation[] = [];
    const replace = (logicalId: string, next: ResourceState, reads: string[]) => {
      const old = resources[logicalId]!;
      resources[logicalId] = next;
      addSuperseded(host, { logicalId, supersededAt: v, state: old });
      operations.push({
        logicalId,
        changeType: 'UPDATE',
        resourceType: next.resourceType,
        provisionedBy: 'sdk',
        physicalId: next.physicalId,
        properties: next.properties,
        reads,
        previousState: old,
        previousResourceType: old.resourceType,
        wasReplaced: true,
        oldResourceRetained: opts.retainedOld === true,
        oldDeletedBeforeCreate: false,
        ...(opts.retainedOld !== true && {
          oldResourceMaySurvive: opts.kept === true ? 'kept' : 'deferred',
        }),
      } as CompletedOperation);
    };
    if (v === 1 && opts.queueReadsDlq === true) replace('Dlq', record(QUEUE, dlqOf(1), []), []);
    if (v === 1 || opts.subOnlySecond !== true) {
      replace('Queue', record(QUEUE, withDlq(queueOf(v)), queueDeps), queueDeps);
    }
    replace('Sub', record(SUB, subOf(resources['Queue']!.physicalId, v), ['Queue']), ['Queue']);
    return {
      runId: `run-${v}`,
      timestamp: v,
      reason: 'no-rollback-failure',
      initialDeploy: false,
      operations,
    } as RollbackJournalSegment;
  });
  const newestSub = resources['Sub'].physicalId;
  if (opts.firstSubGone === true) live.delete(firstSub);
  holder.provider = {
    create: async (_id: string, type: string, properties: Record<string, unknown>) => {
      const physicalId = put(type, properties);
      return { physicalId, attributes: type === QUEUE ? { Arn: arn(physicalId) } : {} };
    },
    update: async () => {
      throw new Error('test: no in-place update expected');
    },
    delete: async (id: string, physicalId: string, type: string) => {
      const olderQueue = physicalId.endsWith('/q-1') && queueRefusals > 0;
      if (olderQueue) queueRefusals--;
      if ((physicalId === newestSub && refusals > 0) || olderQueue) {
        if (!olderQueue) refusals--;
        throw new ProvisioningError(
          'test: ConflictException',
          type,
          id,
          undefined,
          Object.assign(new Error('refused for now'), {
            name: 'ConflictException',
            $metadata: { httpStatusCode: 400 },
          })
        );
      }
      live.delete(physicalId);
    },
    readCurrentState: async (physicalId: string) => live.get(physicalId) ?? RESOURCE_NOT_FOUND,
  };
  const state = {
    version: 10,
    stackName: 'S',
    region: REGION,
    resources,
    outputs: {},
    lastModified: 1,
    supersededResources: host.supersededResources ?? [],
  } as StackState;
  return { live, state, segments, firstSub };
}

const flaky = { journal: false };

function install(w: ReturnType<typeof world>) {
  const journal = { journalVersion: 1, stackName: 'S', region: REGION, segments: w.segments };
  const box = { saved: structuredClone(w.state) };
  const journalStore = {
    loadRollbackJournal: async () => journal,
    deleteRollbackJournal: async () => {
      journal.segments.length = 0;
    },
    putRawObject: async () => undefined,
    getRollbackJournalKey: () => 'k',
  };
  setupMock.mockImplementation(async () => ({
    stateBackend: {
      ...rollbackJournalFake({
        loadRollbackJournal: async () =>
          journal.segments.length === 0 ? null : (structuredClone(journal) as RollbackJournal),
        popRollbackJournalSegment: (...args) =>
          popRollbackJournalSegment.call(journalStore as never, ...args),
        addRollbackJournalEvidence: (stack, region, evidence, at) =>
          addRollbackJournalEvidence.call(journalStore as never, stack, region, evidence, at),
        rewriteRollbackJournalOperations: async (_stack, _region, rewrite) => {
          if (flaky.journal) throw new Error('test: journal write failed');
          for (const segment of journal.segments) {
            segment.operations = segment.operations.map((op) => rewrite(op, segment));
          }
          return true as never;
        },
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
      getState: async (name: string) =>
        name === 'S' ? { state: structuredClone(box.saved), etag: 'e' } : null,
      purgeRollbackJournalVersions: async () => undefined,
      rollbackJournalReadAbsent: () => false,
      warmConnections: async () => undefined,
      saveState: async (_s: string, _r: string, body: StackState) => {
        box.saved = structuredClone(body);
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
  return { journal, box };
}

const rollback = (): Promise<string | undefined> =>
  rollbackCommand('S', { statePrefix: 'cdkd', verbose: false, force: true } as never).then(
    () => undefined,
    (error: unknown) => (error as Error).name
  );
const lines = (level: 'info' | 'error'): string[] =>
  vi.mocked(getLogger()[level]).mock.calls.map((c) => String(c[0]));
const names = (state: StackState): unknown[] => [
  state.resources['Queue']?.properties['QueueName'],
  String(state.resources['Sub']?.properties['Endpoint']).split(':').at(-1),
];

const queues = (w: ReturnType<typeof world>): string[] =>
  [...w.live.keys()]
    .filter((id) => id.startsWith('https://sqs.'))
    .map((id) => id.split('/').at(-1)!)
    .sort();

beforeEach(() => {
  vi.clearAllMocks();
  setupMock.mockReset();
});

const tracked = (state: StackState): Set<string> =>
  new Set([
    ...Object.values(state.resources).map((r) => r.physicalId),
    ...(state.supersededResources ?? []).map((e) => e.state.physicalId),
  ]);

describe('cdkd rollback over two failed renames of a queue and its subscription', () => {
  // Where the second deploy also renamed the queue, the listed first subscription keeps queue 2
  // for the next deploy (#9768), and old copies a deploy kept warn: both exit 2.
  it.each<[string, Options, string | undefined, boolean]>([
    ['as deployed', {}, 'PartialFailureError', true],
    ['with the first subscription deleted by hand', { firstSubGone: true }, 'PartialFailureError', true],
    ['with the old copies kept', { kept: true }, 'PartialFailureError', true],
    ['when the second deploy replaced only the subscription', { subOnlySecond: true }, undefined, false],
    [
      'when only the subscription was replaced again, old copies kept',
      { subOnlySecond: true, kept: true },
      'PartialFailureError',
      false,
    ],
    [
      'with the old copies retained by policy, so the plan decides the re-adopt',
      { retainedOld: true },
      'PartialFailureError',
      true,
    ],
    [
      'retained by policy, only the subscription replaced again',
      { retainedOld: true, subOnlySecond: true },
      undefined,
      false,
    ],
  ])('runs both segments in one run, %s', async (_label, opts, outcome, keptNewest) => {
    const w = world(opts);
    const { journal, box } = install(w);
    expect(await rollback()).toBe(outcome);
    expect(queues(w).includes('q-2')).toBe(keptNewest);
    expect(lines('error').filter((l) => l.includes(REFUSED))).toEqual([]);
    expect(lines('info').filter((l) => l.includes(`REFUSED: ${REFUSED}`))).toEqual([]);
    expect(journal.segments).toEqual([]);
    expect(names(box.saved)).toEqual(['q-0', 'q-0']);
    expect(box.saved.resources['Sub']?.properties['RawMessageDelivery']).toBeUndefined();
    expect(queues(w)).not.toContain('q-1');
    expect([...w.live.keys()].filter((id) => !tracked(box.saved).has(id))).toEqual([]);
  });

  it('runs the older segment in the same run when the reversal stamp could not be journaled', async () => {
    flaky.journal = true;
    try {
      const w = world({ subOnlySecond: true });
      const { journal, box } = install(w);
      expect(await rollback()).toBeUndefined();
      expect(journal.segments).toEqual([]);
      expect(names(box.saved)).toEqual(['q-0', 'q-0']);
    } finally {
      flaky.journal = false;
    }
  });

  it('keeps the older segment refused when the newer rollback keeps a new copy that reads what it changes', async () => {
    const w = world({ queueReadsDlq: true });
    const { journal } = install(w);
    expect(await rollback()).toBe('PartialFailureError');
    expect(lines('error')).toContainEqual(
      expect.stringContaining('Not rolling back this journal segment: Queue, which a newer deploy wrote')
    );
    expect(queues(w)).toEqual(expect.arrayContaining(['d-1', 'q-2']));
    expect(journal.segments.map((s) => s.timestamp)).toEqual([1]);
  });

  it('finishes the older segment on a re-run after its own step failed', async () => {
    const w = world({ olderQueueDeleteRefusals: 1, subOnlySecond: true });
    const { journal, box } = install(w);
    expect(await rollback()).toBe('PartialFailureError');
    expect(journal.segments.map((s) => s.timestamp)).toEqual([1]);
    // The pop carried the proof that the subscription is the first deploy's again.
    expect(Object.keys(journal.segments[0]!.restoredRecords ?? {})).toContain('Sub');
    vi.clearAllMocks();
    expect(await rollback()).toBeUndefined();
    expect(lines('error').filter((l) => l.includes(REFUSED))).toEqual([]);
    expect(lines('info').filter((l) => l.includes(`REFUSED: ${REFUSED}`))).toEqual([]);
    expect(journal.segments).toEqual([]);
    expect(names(box.saved)).toEqual(['q-0', 'q-0']);
    expect(queues(w)).not.toContain('q-1');
  });

  it('runs nothing older while the newer copy of the subscription cannot be deleted', async () => {
    const w = world({ newSubDeleteRefusals: 100 });
    const { journal } = install(w);
    expect(await rollback()).toBe('PartialFailureError');
    expect(queues(w)).toEqual(expect.arrayContaining(['q-0', 'q-1']));
    expect(journal.segments.map((s) => s.timestamp)).toContain(1);
  });

  it('runs the older segment on a re-run once the newer copy is gone', async () => {
    const w = world({ newSubDeleteRefusals: 1 });
    const { journal, box } = install(w);
    for (let run = 0; run < 4 && journal.segments.length > 0; run++) await rollback();
    expect(journal.segments).toEqual([]);
    expect(names(box.saved)).toEqual(['q-0', 'q-0']);
    expect(queues(w)).not.toContain('q-1');
  });
});

describe("a nested child's revert over the same two segments of one run", () => {
  it.each([
    ['as deployed', {}],
    ['with the first subscription deleted by hand', { firstSubGone: true }],
  ])('reverts both, %s', async (_label, opts: Options) => {
    const w = world(opts);
    let saved = structuredClone(w.state);
    const segments = w.segments.map((s) => ({ ...s, runId: 'run', reason: 'nested-pending-parent' }));
    const stateBackend = {
      ...rollbackJournalFake({
        loadRollbackJournal: async () => ({ segments: structuredClone(segments) }) as RollbackJournal,
        addRollbackJournalEvidence: async () => undefined,
        rewriteRollbackJournalOperations: async () => true as never,
      }),
      getState: async () => ({ state: structuredClone(w.state), etag: 'e' }),
      saveState: async (_s: string, _r: string, body: StackState) => {
        saved = structuredClone(body);
        return 'e';
      },
      readOwnStateWrite: async () => ({ kind: 'own', etag: 'e' }),
      stackRef: (stack: string, region: string) => `${stack} (${region})`,
      loadCreateTokenLedger: async () => null,
      saveCreateTokenLedger: async () => undefined,
    };
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const reverted = await revertNestedChildFromJournal({
      ctx: {
        stateBackend,
        lockManager: { acquireLockWithRetry: async () => true, releaseLock: async () => undefined },
        providerRegistry: { getProviderFor: () => ({ provider: holder.provider, provisionedBy: 'sdk' }) },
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
      run: { runId: 'run', settled: new Map(), journaled: true, warnings: 0 },
      logger: logger as never,
    }).then(
      () => true,
      () => false
    );
    expect(logger.error.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('Not rolling back'))).toEqual([]);
    expect(reverted).toBe(true);
    expect(names(saved)).toEqual(['q-0', 'q-0']);
    expect(queues(w)).not.toContain('q-1');
  });
});

describe('restoredByReplay: a replacement its reversal undid', () => {
  const before: ResourceState = {
    physicalId: 'q-old',
    resourceType: QUEUE,
    properties: { QueueName: 'q-old' },
    attributes: {},
    dependencies: ['A'],
  };
  const whole = { newCopy: 'deleted', newCopyId: 'q-new', oldCopy: 'readopted', newCopyDeleted: 'readopt' } as const;
  const op = (over: Partial<CompletedOperation> = {}): CompletedOperation => ({
    logicalId: 'Q',
    changeType: 'UPDATE',
    resourceType: QUEUE,
    physicalId: 'q-new',
    previousState: before,
    wasReplaced: true,
    oldDeletedBeforeCreate: false,
    oldResourceMaySurvive: 'deferred',
    reversal: whole,
    ...over,
  });
  const proven = (o: CompletedOperation, record: ResourceState = before): boolean =>
    Object.hasOwn(restoredByReplay({ operations: [o] }, { Q: record }), 'Q');

  it('proves the old copy re-adopted whole once the new copy is deleted', () => {
    expect(proven(op())).toBe(true);
  });

  it.each<[string, Partial<CompletedOperation>, ResourceState?]>([
    ['no journaled reversal', { reversal: undefined }],
    ['a new copy left live', { reversal: { newCopy: 'retained', oldCopy: 'readopted' } }],
    ['a delete of the new copy not yet landed', { reversal: { ...whole, newCopyDeleted: undefined } }],
    ['an old copy re-created', { reversal: { ...whole, oldCopy: 'recreated' } }],
    ['another new copy named', { reversal: { ...whole, newCopyId: 'q-other' } }],
    ['no new copy named', { reversal: { ...whole, newCopyId: undefined } }],
    ['a delete of the new copy after a re-create', { reversal: { ...whole, newCopyDeleted: 'after' } }],
    ['a new copy found gone by a re-create', { reversal: { ...whole, newCopyDeleted: 'gone' } }],
    ['the old id taken by the new copy', { physicalId: 'q-old', reversal: { ...whole, newCopyId: 'q-old' } }],
    ['no new copy id', { physicalId: undefined, reversal: { ...whole, newCopyId: undefined } }],
    ['the old id re-created delete-first', { physicalId: 'q-old', oldDeletedBeforeCreate: true }],
    ['a delete stamp beside a kept new copy', { reversal: { ...whole, newCopy: 'retained' } }],
    ['a delete-first replacement', { oldDeletedBeforeCreate: true }],
    ['a type change', { previousResourceType: 'AWS::SNS::Topic' }],
    [
      'a custom resource',
      { resourceType: 'Custom::Thing', previousState: { ...before, resourceType: 'Custom::Thing' } },
      { ...before, resourceType: 'Custom::Thing' },
    ],
    ['a record on the new copy', {}, { ...before, physicalId: 'q-new' }],
    ['a record with other properties', {}, { ...before, properties: { QueueName: 'q-new' } }],
    ['a record with other dependencies', {}, { ...before, dependencies: ['A', 'B'] }],
  ])('proves nothing with %s', (_label, over, record) => {
    expect(proven(op(over), record)).toBe(false);
  });

  it('in a plan, takes a re-adopt not run yet as whole, and nothing a journaled fact denies', () => {
    const planned = (o: CompletedOperation): boolean =>
      Object.hasOwn(restoredByReplay({ operations: [o] }, { Q: before }, { Q: before }, { planned: true }), 'Q');
    expect(planned(op({ reversal: undefined }))).toBe(true);
    expect(planned(op({ reversal: undefined, oldResourceMaySurvive: undefined, oldResourceRetained: true }))).toBe(true);
    // An older journal without the flag: the run re-adopts by the old record's policy.
    const retainOld = { ...before, updateReplacePolicy: 'Retain' } as ResourceState;
    expect(
      Object.hasOwn(
        restoredByReplay(
          { operations: [op({ reversal: undefined, oldResourceMaySurvive: undefined, previousState: retainOld })] },
          { Q: retainOld },
          { Q: retainOld },
          { planned: true }
        ),
        'Q'
      )
    ).toBe(true);
    expect(
      planned(op({ reversal: undefined, oldResourceMaySurvive: undefined, oldResourceRetained: false, previousState: retainOld }))
    ).toBe(false);
    expect(planned(op({ reversal: undefined, oldResourceMaySurvive: undefined }))).toBe(false);
    expect(planned(op({ reversal: undefined, oldResourceMaySurvive: 'unconfirmed' }))).toBe(false);
    expect(planned(op({ reversal: { newCopy: 'retained', oldCopy: 'readopted' } }))).toBe(false);
    expect(planned(op({ reversal: { ...whole, oldCopy: 'recreated' } }))).toBe(false);
    expect(planned(op())).toBe(true);
  });

  it('proves no replacement of an id a newer deploy wrote: its kept copy may still be live', () => {
    const ids = (left: ReadonlySet<string>): string[] =>
      Object.keys(restoredByReplay({ operations: [op()] }, { Q: before }, { Q: before }, { writtenByNewer: left }));
    expect(ids(new Set(['Q']))).toEqual([]);
    expect(ids(new Set(['Other']))).toEqual(['Q']);
    // Three segments: the newest kept its new queue live, the middle one reversed its own whole.
    const seg = (timestamp: number, o: CompletedOperation): RollbackJournalSegment =>
      ({ timestamp, reason: 'no-rollback-failure', initialDeploy: false, operations: [o] }) as RollbackJournalSegment;
    const newest = seg(3, op({ physicalId: 'q-3', previousState: { ...before, physicalId: 'q-new' }, reversal: { newCopy: 'retained', newCopyId: 'q-3', oldCopy: 'readopted' } }));
    const middle = seg(2, op());
    const oldest = seg(1, op({ physicalId: 'q-old', previousState: { ...before, physicalId: 'q-0' }, reversal: undefined }));
    const walk = newerIdsWalk({ Q: before });
    walk.popped(newest, walk.of(newest));
    walk.popped(middle, walk.of(middle));
    expect([...walk.of(oldest)]).toContain('Q');
  });

  it('keeps a newer kept copy binding past an in-place revert between the two replacements', () => {
    const seg = (timestamp: number, o: CompletedOperation): RollbackJournalSegment =>
      ({ timestamp, reason: 'no-rollback-failure', initialDeploy: false, operations: [o] }) as RollbackJournalSegment;
    const newest = seg(4, op({ physicalId: 'q-c', previousState: { ...before, physicalId: 'q-new' }, reversal: { newCopy: 'retained', newCopyId: 'q-c', oldCopy: 'readopted' } }));
    const inPlace = seg(3, { logicalId: 'Q', changeType: 'UPDATE', resourceType: QUEUE, physicalId: 'q-new', previousState: { ...before, physicalId: 'q-new' } });
    const replaced = seg(2, op());
    const oldest = seg(1, op({ physicalId: 'q-old', previousState: { ...before, physicalId: 'q-0' }, reversal: undefined }));
    // Each replay leaves the record as its segment found it.
    const records: Record<string, ResourceState> = { Q: { ...before, physicalId: 'q-c' } };
    const walk = newerIdsWalk(records);
    for (const segment of [newest, inPlace, replaced]) {
      const newerIds = walk.of(segment);
      records['Q'] = segment.operations[0]!.previousState!;
      walk.popped(segment, newerIds);
    }
    expect([...walk.of(oldest)]).toContain('Q');
    expect([...walk.written(oldest)].sort()).toEqual(['Q']);
  });

  it('keeps a kept copy binding on a re-run once the newest segment was popped by an earlier run', () => {
    const seg = (timestamp: number, o: CompletedOperation, superseded?: string[]): RollbackJournalSegment =>
      ({
        timestamp,
        reason: 'no-rollback-failure',
        initialDeploy: false,
        operations: [o],
        ...(superseded === undefined ? {} : { supersededLogicalIds: superseded }),
      }) as RollbackJournalSegment;
    const bBefore: ResourceState = { physicalId: 'b-1', resourceType: QUEUE, properties: { QueueName: 'b-1' }, attributes: {} };
    // The earlier run's pop carried Q (its kept copy still live) onto the unrelated B segment.
    const unrelated = seg(3, { logicalId: 'B', changeType: 'UPDATE', resourceType: QUEUE, physicalId: 'b-1', previousState: bBefore }, ['Q']);
    const replaced = seg(2, op());
    const oldest = seg(1, op({ physicalId: 'q-old', previousState: { ...before, physicalId: 'q-0' }, reversal: undefined }));
    const records: Record<string, ResourceState> = { Q: { ...before, physicalId: 'q-new' }, B: bBefore };
    const walk = newerIdsWalk(records);
    for (const segment of [unrelated, replaced]) {
      const newerIds = walk.of(segment);
      const o = segment.operations[0]!;
      records[o.logicalId] = o.previousState!;
      walk.popped(segment, newerIds);
    }
    expect([...walk.written(replaced)].sort()).toEqual(['B', 'Q']);
    expect([...walk.of(oldest)]).toContain('Q');
  });

  it('counts as written by newer its own carried ids, and the ops, failed ops and carried ids of newer segments', () => {
    const at = (logicalId: string) => ({ logicalId }) as CompletedOperation;
    expect(
      [
        ...writtenByNewer({ supersededLogicalIds: ['Own'] }, [
          { operations: [at('Op')], failedOperations: [at('Failed') as never], supersededLogicalIds: ['Carried'] },
          { operations: [at('Later')] },
        ]),
      ].sort()
    ).toEqual(['Carried', 'Failed', 'Later', 'Op', 'Own']);
    expect([...writtenByNewer({}, [])]).toEqual([]);
  });

  it('proves nothing when the same segment also failed on it', () => {
    expect(
      Object.keys(restoredByReplay({ operations: [op()], failedOperations: [op() as never] }, { Q: before }))
    ).toEqual([]);
  });
});
