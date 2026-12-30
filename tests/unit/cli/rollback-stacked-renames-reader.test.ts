/**
 * `cdkd rollback` over two failed renames of a queue and the subscription that reads it (the
 * `rollback-stacked-renames` integ), and the copies a template's policy keeps live as a newer
 * segment's rollback ends: none of what they read changes under them (#9767).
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
import type {
  CompletedOperation,
  FailedOperation,
} from '../../../src/deployment/rollback-executor.js';
import { addSuperseded } from '../../../src/deployment/superseded-resources.js';
import {
  addRollbackJournalEvidence,
  popRollbackJournalSegment,
} from '../../../src/state/s3-state-backend/rollback-journal.js';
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
  /** The second deploy's queue copy is kept by `UpdateReplacePolicy: Retain`. */
  retainNewestQueue?: boolean;
  /** How many failed deploys the journal holds (default 2). */
  deploys?: number;
  /**
   * The second deploy's queue replacement fails once its `DeletionPolicy: Retain` copy exists;
   * `mismatch` journals no replaced type, so the rollback skips the op and seeds the copy instead.
   */
  failedRetainedQueue?: true | 'mismatch';
  /**
   * The first deploy updates the dead-letter queue in place instead of renaming it: reverting it
   * changes what a copy reading it sees, where a reversed rename leaves the read copy held.
   */
  dlqInPlace?: boolean;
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
  const segments = Array.from({ length: opts.deploys ?? 2 }, (_, i) => i + 1).map((v) => {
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
    if (v === 1 && opts.queueReadsDlq === true && opts.dlqInPlace === true) {
      const old = resources['Dlq']!;
      const next = { ...old, properties: { ...old.properties, MessageRetentionPeriod: 60 } };
      live.set(old.physicalId, next.properties);
      resources['Dlq'] = next;
      operations.push({
        logicalId: 'Dlq',
        changeType: 'UPDATE',
        resourceType: QUEUE,
        provisionedBy: 'sdk',
        physicalId: old.physicalId,
        properties: next.properties,
        reads: [],
        previousState: old,
      } as CompletedOperation);
    } else if (v === 1 && opts.queueReadsDlq === true) {
      replace('Dlq', record(QUEUE, dlqOf(1), []), []);
    }
    const failedOperations: FailedOperation[] = [];
    if (v === 2 && opts.failedRetainedQueue !== undefined) {
      const attempted = withDlq(queueOf(v));
      failedOperations.push({
        logicalId: 'Queue',
        changeType: 'CREATE',
        resourceType: QUEUE,
        provisionedBy: 'sdk',
        physicalId: put(QUEUE, attempted),
        attemptedProperties: attempted,
        reads: queueDeps,
        deletionPolicy: 'Retain',
        replacedPhysicalId: resources['Queue']!.physicalId,
        ...(opts.failedRetainedQueue !== 'mismatch' && { replacedResourceType: QUEUE }),
        replacementOrphaned: 'create-first',
      } as FailedOperation);
    } else if (v === 1 || opts.subOnlySecond !== true) {
      const next = record(QUEUE, withDlq(queueOf(v)), queueDeps);
      if (v === 2 && opts.retainNewestQueue === true) next.updateReplacePolicy = 'Retain';
      replace('Queue', next, queueDeps);
    }
    replace('Sub', record(SUB, subOf(resources['Queue']!.physicalId, v), ['Queue']), ['Queue']);
    return {
      runId: `run-${v}`,
      timestamp: v,
      reason: 'no-rollback-failure',
      initialDeploy: false,
      operations,
      ...(failedOperations.length > 0 && { failedOperations }),
    } as RollbackJournalSegment;
  });
  const newestSub = resources['Sub'].physicalId;
  if (opts.firstSubGone === true) live.delete(firstSub);
  holder.provider = {
    create: async (_id: string, type: string, properties: Record<string, unknown>) => {
      const physicalId = put(type, properties);
      return { physicalId, attributes: type === QUEUE ? { Arn: arn(physicalId) } : {} };
    },
    update: async (_id: string, physicalId: string, type: string, properties: Record<string, unknown>) => {
      if (opts.dlqInPlace !== true || !physicalId.endsWith('/d-0')) {
        throw new Error('test: no in-place update expected');
      }
      live.set(physicalId, properties);
      return { physicalId, wasReplaced: false, attributes: type === QUEUE ? { Arn: arn(physicalId) } : {} };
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

const DLQ = `https://sqs.${REGION}.amazonaws.com/123456789012/d-0`;
/** Whether the first deploy's in-place update of the dead-letter queue still stands. */
const dlqUnchanged = (w: ReturnType<typeof world>) => w.live.get(DLQ)?.['MessageRetentionPeriod'] === 60;

function install(
  w: ReturnType<typeof world>,
  extra: Partial<RollbackJournal> = {},
  /** Counts of the next writes to refuse, settable between runs. */
  fail: { copyWrites?: number; stateSaves?: number } = {}
) {
  const journal: RollbackJournal = {
    journalVersion: 1,
    stackName: 'S',
    region: REGION,
    segments: w.segments,
    ...extra,
  };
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
        addRollbackJournalEvidence: async (stack, region, evidence, at) => {
          if ((evidence.leftLiveCopies ?? []).length > 0 && (fail.copyWrites ?? 0) > 0) {
            fail.copyWrites! -= 1;
            throw new Error('the journal write was refused');
          }
          return addRollbackJournalEvidence.call(journalStore as never, stack, region, evidence, at);
        },
        rewriteRollbackJournalOperations: async (_stack, _region, rewrite) => {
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
        if ((fail.stateSaves ?? 0) > 0) {
          fail.stateSaves! -= 1;
          throw new Error('the state write was refused');
        }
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

const rollback = (extra: Record<string, unknown> = {}): Promise<string | undefined> =>
  rollbackCommand('S', { statePrefix: 'cdkd', verbose: false, force: true, ...extra } as never).then(
    () => undefined,
    (error: unknown) => (error as Error).name
  );
const warned = (): string[] => vi.mocked(getLogger().warn).mock.calls.map((c) => String(c[0]));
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

const KEPT = `https://sqs.${REGION}.amazonaws.com/123456789012/q-2`;
const COPY_REFUSED = `the copy of Queue at ${KEPT}, which a newer segment's rollback left in AWS and cdkd no longer manages, reads`;
const keptCopy = (reads: string[]) => ({ logicalId: 'Queue', physicalId: KEPT, resourceType: QUEUE, reads });
const copiesOn = (journal: RollbackJournal): unknown[] =>
  journal.segments.map((s) => (s.leftLiveCopies ?? []).map((c) => c.physicalId.split('/').at(-1)));
const managedWarnings = (): string[] => warned().filter((l) => l.includes('no longer managed by cdkd'));

describe('cdkd rollback over two failed renames of a queue and its subscription', () => {
  // Over three deploys the middle segment's records are not what its own deploy left: the newer
  // subscription still holds it (#9768), and a rollback that keeps no copy by policy saves none.
  it('keeps the older segment held by the newer subscription over three deploys, saving no copy', async () => {
    const w = world({ deploys: 3 });
    const { journal } = install(w);
    expect(await rollback()).toBe('PartialFailureError');
    expect(lines('error')).toContainEqual(expect.stringContaining(REFUSED));
    expect(journal.segments.map((s) => s.timestamp)).toContain(1);
    expect(copiesOn(journal).flat()).toEqual([]);
    expect(journal.journalVersion).toBe(1);
    expect(managedWarnings()).toEqual([]);
  });

  // The newer rollback puts the subscription back exactly as the older deploy left it, which the
  // older segment's own reversal undoes: it no longer holds that segment (#9767).
  it.each<[string, Options]>([
    ['as deployed', {}],
    ['with the first subscription deleted by hand', { firstSubGone: true }],
    ['with the old copies kept', { kept: true }],
    ['with the old copies retained by policy', { retainedOld: true }],
    // The integ fixture's shape.
    ['with the old copies kept and the first subscription deleted by hand', { kept: true, firstSubGone: true }],
  ])('rolls the older segment back past the subscription put back, %s', async (_label, opts) => {
    const w = world(opts);
    const { journal, box } = install(w);
    expect(await rollback()).toBe('PartialFailureError');
    expect(lines('error')).not.toContainEqual(expect.stringContaining(REFUSED));
    // The plan agrees: it names no refusal.
    expect(lines('info')).not.toContainEqual(expect.stringContaining('Not rolling back this journal segment'));
    expect(journal.segments).toEqual([]);
    expect(box.saved.resources['Queue']!.physicalId).toContain('/q-0');
    expect(queues(w)).toContain('q-0');
    // #9390's hold, which #9768 narrows (the next change removes this pin): a listed subscription
    // of the same id may read the newest queue, so it is kept for the next deploy to delete.
    expect(warned()).toContainEqual(
      expect.stringContaining(
        `Rollback: re-adopting the ${opts.retainedOld === true ? 'retained' : 'surviving'} old Queue and keeping its new resource (${KEPT}): Sub, whose other copy state keeps for the next deploy to delete, still uses it.`
      )
    );
    expect((box.saved.supersededResources ?? []).map((e) => e.state.physicalId)).toEqual([KEPT]);
    expect(copiesOn(journal).flat()).toEqual([]);
    expect(managedWarnings()).toEqual([]);
  });

  it.each([['an orphan', 'orphans'] as const, ['a superseded row', 'supersededResources'] as const])(
    'keeps the older segment, in the plan and the run, while state lists %s of the subscription',
    async (_label, field) => {
    const w = world({});
    (w.state as unknown as Record<string, unknown[]>)[field] = [
      ...((w.state as unknown as Record<string, unknown[] | undefined>)[field] ?? []),
      {
        logicalId: 'Sub',
        orphanedAt: 1,
        supersededAt: 1,
        state: {
          physicalId: `arn:aws:sns:${REGION}:123456789012:hub:orphaned`,
          resourceType: SUB,
          properties: {},
          attributes: {},
          dependencies: ['Queue'],
          provisionedBy: 'sdk',
        },
      },
    ];
    const { journal } = install(w);
    expect(await rollback()).toBe('PartialFailureError');
    expect(lines('error')).toContainEqual(expect.stringContaining(REFUSED));
    expect(lines('info')).toContainEqual(expect.stringContaining('Not rolling back this journal segment'));
    expect(journal.segments.map((s) => s.timestamp)).toContain(1);
    }
  );

  it.each<[string, Options, string | undefined]>([
    ['when the second deploy replaced only the subscription', { subOnlySecond: true }, undefined],
    [
      'when only the subscription was replaced again, old copies kept',
      { subOnlySecond: true, kept: true },
      'PartialFailureError',
    ],
    [
      'retained by policy, only the subscription replaced again',
      { retainedOld: true, subOnlySecond: true },
      undefined,
    ],
  ])('rolls both segments back %s', async (_label, opts, outcome) => {
    const w = world(opts);
    const { journal, box } = install(w);
    expect(await rollback()).toBe(outcome);
    expect(lines('error')).toEqual([]);
    expect(journal.segments).toEqual([]);
    expect(queues(w)).toEqual(['q-0']);
    expect(box.saved.resources['Queue']!.physicalId).toContain('/q-0');
    expect(box.saved.supersededResources ?? []).toEqual([]);
    expect(managedWarnings()).toEqual([]);
  });

  it('--orphan of the queue holds the older reversal of the subscription back: the rollback ends, keeping it as that deploy left it', async () => {
    const w = world({ subOnlySecond: true });
    const olderSub = w.segments[0]!.operations.find((op) => op.logicalId === 'Sub')!.physicalId as string;
    const { journal, box } = install(w);
    // Partial: Sub's reversal is held, leaving it as the older deploy left it.
    expect(await rollback({ orphan: ['Queue'] })).toBe('PartialFailureError');
    expect([...lines('info'), ...lines('error')].some((l) => l.includes('Not rolling back this journal segment'))).toBe(false);
    expect(warned()).toContainEqual(expect.stringContaining('Rollback: leaving Sub as the deploy left it'));
    expect(journal.segments).toEqual([]);
    expect(box.saved.resources['Sub']!.physicalId).toBe(olderSub);
    expect(w.live.has(olderSub)).toBe(true);
    expect(box.saved.resources['Queue']!.physicalId).toContain('/q-1');
    expect(queues(w)).toContain('q-1');
  });

  it.each([
    ['re-adopted', true],
    ['re-created', false],
  ])('keeps the new queue a listed reader reads once state names the %s old copy', async (_label, retainedOld) => {
    const w = world({ deploys: 1, retainedOld });
    const endpoint = `arn:aws:sqs:${REGION}:123456789012:q-1`;
    const listedSub = `arn:aws:sns:${REGION}:123456789012:hub:listed-reader`;
    w.live.set(listedSub, { Protocol: 'sqs', Endpoint: endpoint });
    w.state.supersededResources = [
      ...(w.state.supersededResources ?? []),
      { logicalId: 'Queue', supersededAt: 1, state: structuredClone(w.state.resources['Queue']!) },
      {
        logicalId: 'Sub',
        supersededAt: 1,
        state: {
          physicalId: listedSub,
          resourceType: SUB,
          properties: { Protocol: 'sqs', Endpoint: endpoint },
          attributes: {},
          dependencies: ['Queue'],
          provisionedBy: 'sdk',
        },
      },
    ];
    install(w);
    await rollback();
    expect(queues(w)).toContain('q-1');
  });

  it('keeps every older segment of four refused under a copy the newest rollback kept by policy', async () => {
    const w = world({ deploys: 4, queueReadsDlq: true, retainNewestQueue: true, dlqInPlace: true });
    const { journal } = install(w);
    expect(await rollback()).toBe('PartialFailureError');
    expect(dlqUnchanged(w)).toBe(true);
    expect(journal.segments.length).toBeGreaterThan(0);
  });

  it('keeps a renamed dead-letter queue a queue copy the newer rollback kept reads', async () => {
    const w = world({ queueReadsDlq: true, retainNewestQueue: true });
    const { journal } = install(w);
    expect(await rollback()).toBe('PartialFailureError');
    expect(queues(w)).toEqual(expect.arrayContaining(['d-1', 'q-2']));
    expect(journal.segments.map((s) => s.timestamp)).toEqual([1]);
  });

  // The copy goes onto the older segment as the newer one leaves, so a re-run, with the newer
  // segment gone and its subscription no longer holding anything, still keeps what the copy reads.
  it.each<[string, Options, Record<string, unknown>]>([
    ['UpdateReplacePolicy kept as its rollback re-adopted the old queue', { retainNewestQueue: true }, {}],
    ['DeletionPolicy kept as a failed create', { failedRetainedQueue: true }, { revertFailed: true }],
    ['DeletionPolicy kept as a failed create the rollback skipped as not its own', { failedRetainedQueue: 'mismatch' }, { revertFailed: true }],
  ])('keeps the older segment, on this run and the next, while a copy %s reads what it changes', async (_label, opts, flags) => {
    const w = world({ queueReadsDlq: true, dlqInPlace: true, ...opts });
    const { journal } = install(w);
    expect(await rollback(flags)).toBe('PartialFailureError');
    expect(journal.segments.map((s) => s.timestamp)).toEqual([1]);
    expect(copiesOn(journal)).toEqual([['q-2']]);
    expect(journal.segments[0]!.leftLiveCopies?.[0]?.reads).toEqual(['Dlq']);
    expect(journal.journalVersion).toBe(2);
    expect(managedWarnings()).toHaveLength(1);
    expect(dlqUnchanged(w)).toBe(true);
    vi.clearAllMocks();
    expect(await rollback(flags)).toBe('PartialFailureError');
    expect(lines('error')).toContainEqual(expect.stringContaining(`${COPY_REFUSED} Dlq`));
    expect(lines('info')).toContainEqual(expect.stringContaining(`REFUSED: Not rolling back this journal segment: ${COPY_REFUSED} Dlq`));
    expect(dlqUnchanged(w)).toBe(true);
    expect(queues(w)).toContain('q-2');
    expect(journal.segments.map((s) => s.timestamp)).toEqual([1]);
  });

  it('rolls the dead-letter queue back once no copy a policy kept reads it', async () => {
    const w = world({ queueReadsDlq: true, dlqInPlace: true, deploys: 1 });
    const { journal } = install(w);
    expect(await rollback()).toBeUndefined();
    expect(dlqUnchanged(w)).toBe(false);
    expect(journal.segments).toEqual([]);
  });

  it('runs a segment whose own rollback left the copy, as a re-run after a stop before its pop does', async () => {
    // Saved onto segment 1 as segment 2's rollback ended, which then stopped before its pop; the
    // copy reads the subscription segment 2's own rollback changes.
    const w = world({ queueReadsDlq: true, dlqInPlace: true, retainNewestQueue: true });
    w.segments[0]!.leftLiveCopies = [keptCopy(['Sub'])];
    w.live.set(KEPT, { QueueName: 'q-2' });
    const { journal } = install(w, { journalVersion: 2 });
    expect(await rollback()).toBe('PartialFailureError');
    // Segment 2 replayed and left; segment 1, which the copy binds, did not.
    expect(journal.segments.map((s) => s.timestamp)).toEqual([1]);
    expect(lines('error').filter((l) => l.includes('Not rolling back'))).toEqual([
      expect.stringContaining(COPY_REFUSED),
    ]);
    expect(dlqUnchanged(w)).toBe(true);
  });

  it('keeps the older segment on a re-run after the first write of the copy a step kept fails', async () => {
    const w = world({ queueReadsDlq: true, dlqInPlace: true, retainNewestQueue: true });
    const { journal } = install(w, {}, { copyWrites: 1 });
    expect(await rollback()).toBeDefined();
    expect(journal.segments.map((s) => s.timestamp)).toEqual([1, 2]);
    expect(dlqUnchanged(w)).toBe(true);
    vi.clearAllMocks();
    expect(await rollback()).toBe('PartialFailureError');
    expect(lines('error').filter((l) => l.includes('Not rolling back'))).toEqual([
      expect.stringContaining(`${COPY_REFUSED} Dlq`),
    ]);
    expect(journal.segments.map((s) => s.timestamp)).toEqual([1]);
    expect(copiesOn(journal)).toEqual([['q-2']]);
    expect(dlqUnchanged(w)).toBe(true);
  });

  it('saves at the step a copy a re-run keeps again by policy, though it seeded the copy first', async () => {
    const w = world({ queueReadsDlq: true, dlqInPlace: true, retainNewestQueue: true });
    const fail: { copyWrites?: number; stateSaves?: number } = { stateSaves: 100 };
    const { journal } = install(w, {}, fail);
    // The first run's reversal acts in AWS, but no state save of it lands.
    expect(await rollback()).toBeDefined();
    expect(journal.segments.map((s) => s.timestamp)).toEqual([1, 2]);
    vi.clearAllMocks();
    fail.stateSaves = 0;
    // The re-run keeps the copy again: its first write of it fails, so no state save lands either.
    fail.copyWrites = 1;
    expect(await rollback()).toBeDefined();
    expect(journal.segments.map((s) => s.timestamp)).toEqual([1, 2]);
    vi.clearAllMocks();
    expect(await rollback()).toBe('PartialFailureError');
    expect(lines('error').filter((l) => l.includes('Not rolling back'))).toEqual([
      expect.stringContaining(`${COPY_REFUSED} Dlq`),
    ]);
    expect(journal.segments.map((s) => s.timestamp)).toEqual([1]);
    expect(dlqUnchanged(w)).toBe(true);
  });

  it('keeps the older segment after popping the newer one a copy that reads what it changes sits on', async () => {
    const w = world({ queueReadsDlq: true, dlqInPlace: true });
    w.segments[1]!.leftLiveCopies = [keptCopy(['Dlq'])];
    w.live.set(KEPT, { QueueName: 'q-2' });
    const { journal } = install(w, { journalVersion: 2 });
    expect(await rollback()).toBe('PartialFailureError');
    expect(journal.segments.map((s) => s.timestamp)).toEqual([1]);
    expect(lines('error').filter((l) => l.includes('Not rolling back'))).toEqual([
      expect.stringContaining(`${COPY_REFUSED} Dlq`),
    ]);
    expect(dlqUnchanged(w)).toBe(true);
  });

  it('plans a certain refusal for a copy on the segment, though state shows its logical id unsettled', async () => {
    const w = world({ queueReadsDlq: true, dlqInPlace: true, deploys: 1 });
    w.segments[0]!.leftLiveCopies = [keptCopy(['Dlq'])];
    w.live.set(KEPT, { QueueName: 'q-2' });
    w.state.resources['Queue']!.unsettledProperties = ['RedrivePolicy'];
    install(w, { journalVersion: 2 });
    expect(await rollback()).toBe('PartialFailureError');
    expect(lines('info')).toContainEqual(expect.stringContaining(`    REFUSED: Not rolling back this journal segment: ${COPY_REFUSED} Dlq`));
    expect(lines('info')).not.toContainEqual(expect.stringContaining('May be REFUSED'));
    expect(dlqUnchanged(w)).toBe(true);
  });

  it('runs a segment appended above the one a copy sits on, and keeps the one it sits on', async () => {
    // A copy an earlier rollback left reading the queue, saved onto segment 1; segment 2 is a
    // later deploy's, whose rollback changes the queue and the subscription.
    const w = world({ subOnlySecond: true });
    const other = `https://sqs.${REGION}.amazonaws.com/123456789012/other`;
    w.live.set(other, { QueueName: 'other' });
    w.segments[0]!.leftLiveCopies = [
      { logicalId: 'Other', physicalId: other, resourceType: QUEUE, reads: ['Sub'] },
    ];
    const { journal } = install(w, { journalVersion: 2 });
    expect(await rollback()).toBe('PartialFailureError');
    expect(journal.segments.map((s) => s.timestamp)).toEqual([1]);
    expect(lines('error')).toContainEqual(
      expect.stringContaining(`the copy of Other at ${other}, which a newer segment's rollback left in AWS and cdkd no longer manages, reads Sub`)
    );
  });

  it.each([
    ['names no reads', undefined],
    ['reads only what the segment leaves alone', ['Elsewhere']],
  ] as const)('on a re-run after the pop, a copy on the segment that %s', async (label, reads) => {
    const w = world({ queueReadsDlq: true, deploys: 1, dlqInPlace: true });
    w.live.set(KEPT, { QueueName: 'q-2' });
    w.segments[0]!.leftLiveCopies = [
      { logicalId: 'Queue', physicalId: KEPT, resourceType: QUEUE, ...(reads === undefined ? { readsUnknown: true as const } : { reads: [...reads] }) },
    ];
    const { journal } = install(w, { journalVersion: 2 });
    const outcome = await rollback();
    if (label === 'names no reads') {
      expect(outcome).toBe('PartialFailureError');
      expect(dlqUnchanged(w)).toBe(true);
      expect(journal.segments.length).toBe(1);
    } else {
      expect(outcome).toBeUndefined();
      expect(journal.segments).toEqual([]);
    }
  });

  // Only this run knows the copy until its journal is read again: the run's own save holds it.
  const withRetainedFailedCreate = () => {
    const w = world({ queueReadsDlq: true, dlqInPlace: true, deploys: 1 });
    const extra = `https://sqs.${REGION}.amazonaws.com/123456789012/extra`;
    w.live.set(extra, { QueueName: 'extra' });
    w.segments.push({
      runId: 'run-2',
      timestamp: 2,
      reason: 'no-rollback-failure',
      initialDeploy: false,
      operations: [],
      failedOperations: [
        {
          logicalId: 'Extra',
          changeType: 'CREATE',
          resourceType: QUEUE,
          provisionedBy: 'sdk',
          physicalId: extra,
          attemptedProperties: { QueueName: 'extra' },
          reads: ['Dlq'],
          deletionPolicy: 'Retain',
        } as FailedOperation,
      ],
    } as RollbackJournalSegment);
    return { w, extra };
  };

  it('keeps the older segment in the same run while a failed create Retain kept, as --revert-failed orphans it, reads what it changes', async () => {
    const { w, extra } = withRetainedFailedCreate();
    const { journal } = install(w);
    expect(await rollback({ revertFailed: true })).toBe('PartialFailureError');
    expect(lines('info')).toContainEqual(
      expect.stringContaining(`May be REFUSED at run time: Not rolling back this journal segment: the copy of Extra at ${extra}`)
    );
    expect(lines('error')).toContainEqual(
      expect.stringContaining(`the copy of Extra at ${extra}, which a newer segment's rollback left in AWS and cdkd no longer manages, reads Dlq`)
    );
    expect(dlqUnchanged(w)).toBe(true);
    expect(journal.segments.map((s) => s.timestamp)).toEqual([1]);
    expect(copiesOn(journal)).toEqual([['extra']]);
  });

  it("plans a maybe refusal for a newer replacement's new copy UpdateReplacePolicy Retain may keep, from the record before its restore", async () => {
    const w = world({ queueReadsDlq: true, dlqInPlace: true, deploys: 1 });
    const url = (name: string) => `https://sqs.${REGION}.amazonaws.com/123456789012/${name}`;
    w.live.set(url('extra-0'), { QueueName: 'extra-0' });
    w.live.set(url('extra-1'), { QueueName: 'extra-1' });
    const old: ResourceState = {
      physicalId: url('extra-0'),
      resourceType: QUEUE,
      properties: { QueueName: 'extra-0' },
      attributes: {},
      dependencies: [],
      provisionedBy: 'sdk',
    };
    w.state.resources['Extra'] = {
      ...old,
      physicalId: url('extra-1'),
      properties: { QueueName: 'extra-1' },
      updateReplacePolicy: 'Retain',
    };
    w.segments.push({
      runId: 'run-2',
      timestamp: 2,
      reason: 'no-rollback-failure',
      initialDeploy: false,
      operations: [
        {
          logicalId: 'Extra',
          changeType: 'UPDATE',
          resourceType: QUEUE,
          provisionedBy: 'sdk',
          physicalId: url('extra-1'),
          properties: { QueueName: 'extra-1' },
          previousState: old,
          reads: ['Dlq'],
        } as CompletedOperation,
      ],
    } as RollbackJournalSegment);
    install(w);
    await rollback();
    expect(lines('info')).toContainEqual(
      expect.stringContaining(`May be REFUSED at run time: Not rolling back this journal segment: the copy of Extra at ${url('extra-1')}`)
    );
  });

  it('neither plans nor makes a refusal for a failed create Retain kept that the rollback leaves as it is without --revert-failed', async () => {
    const { w } = withRetainedFailedCreate();
    const { journal } = install(w);
    expect(await rollback()).toBeUndefined();
    expect(lines('info')).not.toContainEqual(expect.stringContaining('May be REFUSED'));
    expect(lines('error')).toEqual([]);
    expect(journal.segments).toEqual([]);
  });

  it('saves no copy for a failed create Retain kept that state already lists as a superseded row', async () => {
    const { w, extra } = withRetainedFailedCreate();
    w.state.supersededResources = [
      {
        logicalId: 'Extra',
        supersededAt: 2,
        state: {
          physicalId: extra,
          resourceType: QUEUE,
          properties: { QueueName: 'extra' },
          attributes: {},
          dependencies: ['Dlq'],
          provisionedBy: 'sdk',
        },
      },
    ];
    const { journal } = install(w);
    await rollback({ revertFailed: true });
    expect(managedWarnings()).toEqual([]);
    expect(copiesOn(journal).flat()).toEqual([]);
  });

  it('saves no copy as the oldest segment leaves, the journal going with it', async () => {
    const w = world({ deploys: 1 });
    w.state.resources['Queue']!.updateReplacePolicy = 'Retain';
    const { journal } = install(w);
    // The retained copy warns, which exits 2, as on main.
    expect(await rollback()).toBe('PartialFailureError');
    expect(lines('error')).toEqual([]);
    expect(queues(w)).toEqual(['q-0', 'q-1']);
    expect(journal.segments).toEqual([]);
    expect(managedWarnings()).toEqual([]);
  });

  it('saves no copy state names as an orphan: a Retain create the newer rollback leaves holds nothing', async () => {
    const w = world({ queueReadsDlq: true, dlqInPlace: true, deploys: 1 });
    const extra = `https://sqs.${REGION}.amazonaws.com/123456789012/extra`;
    w.live.set(extra, { QueueName: 'extra' });
    const record: ResourceState = {
      physicalId: extra,
      resourceType: QUEUE,
      properties: { QueueName: 'extra' },
      attributes: {},
      dependencies: ['Dlq'],
      provisionedBy: 'sdk',
      deletionPolicy: 'Retain',
    };
    w.state.resources['Extra'] = record;
    w.segments.push({
      runId: 'run-2',
      timestamp: 2,
      reason: 'no-rollback-failure',
      initialDeploy: false,
      operations: [
        { logicalId: 'Extra', changeType: 'CREATE', resourceType: QUEUE, provisionedBy: 'sdk', physicalId: extra, properties: record.properties, reads: ['Dlq'] } as CompletedOperation,
      ],
    } as RollbackJournalSegment);
    const { journal, box } = install(w);
    expect(await rollback()).toBeUndefined();
    expect(box.saved.orphans?.map((o) => o.logicalId)).toEqual(['Extra']);
    expect(journal.segments).toEqual([]);
    expect(managedWarnings()).toEqual([]);
    expect(dlqUnchanged(w)).toBe(false);
  });

  it('runs nothing older while the newer copy of the subscription cannot be deleted', async () => {
    const w = world({ newSubDeleteRefusals: 100 });
    const { journal } = install(w);
    expect(await rollback()).toBe('PartialFailureError');
    expect(queues(w)).toEqual(expect.arrayContaining(['q-0', 'q-1']));
    expect(journal.segments.map((s) => s.timestamp)).toContain(1);
  });
});

async function nestedRevert(
  w: ReturnType<typeof world>,
  extra: Partial<RollbackJournal> = {}
): Promise<{ reverted: boolean; errors: string[]; saved: () => StackState }> {
  let saved = structuredClone(w.state);
  const segments = w.segments.map((s) => ({ ...s, runId: 'run', reason: 'nested-pending-parent' }));
  const stateBackend = {
    ...rollbackJournalFake({
      loadRollbackJournal: async () =>
        ({ segments: structuredClone(segments), ...structuredClone(extra) }) as RollbackJournal,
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
  return {
    reverted,
    errors: logger.error.mock.calls.map((c) => String(c[0])),
    saved: () => saved,
  };
}

describe("a nested child's revert over the same two segments of one run", () => {
  it("keeps the older segment while a copy on it reads what it changes", async () => {
    const w = world({ queueReadsDlq: true, deploys: 1, dlqInPlace: true });
    w.live.set(KEPT, { QueueName: 'q-2' });
    w.segments[0]!.leftLiveCopies = [keptCopy(['Dlq'])];
    const { errors } = await nestedRevert(w, { journalVersion: 2 });
    expect(errors).toContainEqual(expect.stringContaining(`${COPY_REFUSED} Dlq`));
    expect(dlqUnchanged(w)).toBe(true);
  });

  it('reverts the segment while no copy sits on it', async () => {
    const w = world({ queueReadsDlq: true, deploys: 1, dlqInPlace: true });
    const { errors, reverted } = await nestedRevert(w);
    expect(errors.filter((l) => l.includes('Not rolling back'))).toEqual([]);
    expect(reverted).toBe(true);
    expect(dlqUnchanged(w)).toBe(false);
  });

  it('keeps a subscription put back a newer reader while state lists another copy of it', async () => {
    const w = world({ deploys: 1 });
    w.segments[0]!.supersededLogicalIds = ['Queue', 'Sub'];
    w.state.supersededResources = [
      {
        logicalId: 'Sub',
        supersededAt: 1,
        state: { ...w.state.resources['Sub']!, physicalId: 'arn:aws:sns:us-east-1:123456789012:hub:other' },
      },
    ];
    const { errors } = await nestedRevert(w);
    expect(errors).toContainEqual(expect.stringContaining('Sub, which a newer deploy wrote'));
  });
});
