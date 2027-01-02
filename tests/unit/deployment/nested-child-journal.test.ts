/**
 * The nested-child revert and journal settlement (issue
 * [#3754](https://github.com/go-to-k/cdkd/issues/3754)).
 *
 * `revertNestedChildFromJournal` is what a rollback does to a nested child
 * INSTEAD of re-deploying the current template: replay the child's own
 * segments for the parent run being rolled back. The cases pin the four things
 * that make that correct — the SELECTION (only this run's segments,
 * newest-first), the SCOPE the replay runs in (the child as the "parent" of its
 * rows, the same run, the child's stack name), the REFUSALS (no record means a
 * failed revert, never a silent "restored"), and the LOCK (held for the replay,
 * released on every path).
 */
import {
  recordStackAccessKeys,
  stackRecordsAccessKey,
  accessKeyDeleteRefusal,
  withStackAccessKeys,
} from '../../../src/deployment/stack-access-keys.js';
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { heldAndCurrentKeyIds } from '../../../src/deployment/held-current-keys.js';
import type { StackState } from '../../../src/types/state.js';
import { resolvedStackNameFrom } from '../../../src/state/nested-stack-name.js';
import type { RollbackJournalSegment } from '../../../src/types/rollback-journal.js';

const replay = vi.hoisted(() => ({
  calls: [] as Array<{
    ops: string[];
    stackName: string;
    nestedParent: string | undefined;
    nestedResolvedParent: string | undefined;
    nestedTemplates: unknown;
    run: unknown;
    stackScope: string | undefined;
    stackInstanceIdScope: string | undefined;
    skipPrefixScope: boolean;
    ctx: Record<string, unknown>;
    stateResources: Record<string, unknown>;
  }>,
  failuresFor: new Set<string>(),
  warningsFor: new Set<string>(),
  orphanFor: new Set<string>(),
  /** go-to-k/cdkd#5064: CREATEs the replay deletes, reported with this generation. */
  deletedCreateFor: new Map<string, number>(),
  /** go-to-k/cdkd#6374: the record the replay leaves for an id (a re-adopted old resource). */
  recordFor: new Map<string, unknown>(),
  /** Runs inside the replay, with the scope the replay was bound in. */
  duringReplay: undefined as
    | ((inner: NestedRevertRun, ctx: Record<string, unknown>) => void | Promise<void>)
    | undefined,
  readNested: (() => undefined) as () =>
    | {
        parentStackName: string;
        parentResolvedStackName?: () => string | undefined;
        nestedTemplates?: unknown;
      }
    | undefined,
  readRun: (() => undefined) as () => unknown,
  readStackName: (() => undefined) as () => string | undefined,
  readStackInstanceId: (() => undefined) as () => string | undefined,
  readSkipPrefix: (() => false) as () => boolean,
}));

// The factory must not import the module under test: it imports this mocked
// module, so the factory would wait on itself. The scope readers are wired in
// below, after the real imports resolve.
vi.mock('../../../src/deployment/rollback-executor.js', () => ({
  // Reverts every op, and saves after each.
  replayFailedOperations: vi.fn(
    async (ops: unknown[], _state: unknown, _stack: string, _ctx: unknown, options: { afterOp: () => Promise<void> }) => {
      for (const _op of ops) await options.afterOp();
      return { failures: 0, warnings: 0, remainingFailedOps: [], movedUpstreams: [] };
    }
  ),
  replayRollback: vi.fn(
    async (
      ops: Array<{ logicalId: string }>,
      stateResources: Record<string, unknown>,
      stackName: string,
      ctx: Record<string, unknown>,
      options: {
        afterOp?: () => Promise<void>;
        onOrphan?: (record: unknown) => void;
        onRolledBackCreate?: (create: unknown) => void;
      }
    ) => {
      await replay.duringReplay?.(replay.readRun() as NestedRevertRun, ctx);
      const nested = replay.readNested();
      replay.calls.push({
        ops: ops.map((o) => o.logicalId),
        stackName,
        nestedParent: nested?.parentStackName,
        nestedResolvedParent: nested?.parentResolvedStackName?.(),
        nestedTemplates: nested?.nestedTemplates,
        run: replay.readRun(),
        stackScope: replay.readStackName(),
        stackInstanceIdScope: replay.readStackInstanceId(),
        skipPrefixScope: replay.readSkipPrefix(),
        ctx,
        stateResources,
      });
      for (const op of ops) {
        if (replay.orphanFor.has(op.logicalId)) {
          // What the real executor does for a Retain'd rolled-back CREATE:
          // drop the resource from state and mint an orphan record.
          delete stateResources[op.logicalId];
          options.onOrphan?.({ logicalId: op.logicalId, state: { physicalId: 'kept' } });
        } else if (replay.deletedCreateFor.has(op.logicalId)) {
          // What the real executor does for a deleted rolled-back CREATE.
          delete stateResources[op.logicalId];
          options.onRolledBackCreate?.({
            logicalId: op.logicalId,
            record: { nameGeneration: replay.deletedCreateFor.get(op.logicalId) },
          });
        } else if (replay.recordFor.has(op.logicalId)) {
          stateResources[op.logicalId] = replay.recordFor.get(op.logicalId);
        } else {
          stateResources[op.logicalId] = { reverted: true };
        }
        await options.afterOp?.();
      }
      const failures = ops.filter((o) => replay.failuresFor.has(o.logicalId)).length;
      const warnings = ops.filter((o) => replay.warningsFor.has(o.logicalId)).length;
      return { failures, warnings, interrupted: false, orphaned: [] };
    }
  ),
}));

/** What the kept access key check before each save answers; empty: the real check. */
const mayStore = vi.hoisted(() => [] as boolean[]);
vi.mock('../../../src/deployment/retained-readoption.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../src/deployment/retained-readoption.js')>();
  return {
    ...real,
    displacedKeyRecorder: (...args: Parameters<typeof real.displacedKeyRecorder>) => {
      const check = real.displacedKeyRecorder(...args);
      return async (...given: Parameters<typeof check>) => mayStore.shift() ?? (await check(...given));
    },
  };
});

vi.mock('../../../src/utils/logger.js', () => {
  const l = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => l };
  return { getLogger: () => l };
});

import { replayFailedOperations } from '../../../src/deployment/rollback-executor.js';
import {
  dropNestedChildJournals,
  dropSettledNestedJournals,
  getNestedRevertRun,
  recordChildTemplateDependencies,
  revertNestedChildFromJournal,
  revertedNestedRowIds,
  withNestedRevertRun,
  type NestedRevertRun,
  type SettledNestedRows,
} from '../../../src/deployment/nested-child-journal.js';
import { nestedPendingSnapshot } from '../../../src/deployment/nested-pending-snapshot.js';
import { getCurrentNestedStackContext } from '../../../src/provisioning/nested-stack-context.js';
import { replayRollback } from '../../../src/deployment/rollback-executor.js';
import { warnReaderOfDeletedCopy } from '../../../src/deployment/rollback-executor/delete-first-readers.js';
import type { ResourceState } from '../../../src/types/state.js';
import { RollbackInlinePolicyWriters } from '../../../src/deployment/inline-policy-claims.js';
import {
  getCurrentSkipPrefix,
  getCurrentStackInstanceId,
  getCurrentStackName,
  withSkipPrefix,
  withStackScope,
} from '../../../src/provisioning/resource-name.js';
import { reserveStackCreateToken } from '../../../src/provisioning/providers/create-token-ledger.js';
import { currentLogLineMasker } from '../../../src/utils/log-line-masker.js';
import {
  forgetRevertRefusals,
  nestedRowsRefusedForGood,
  noteRevertFailure,
} from '../../../src/deployment/rollback-executor/invalid-refusals.js';
import {
  regeneratedSecretsSoFar,
  withRegeneratedSecrets,
} from '../../../src/deployment/rollback-executor/regenerated-scope.js';
import { NestedCleanupQueue, withNestedCleanupQueue } from '../../../src/deployment/nested-cleanup-scope.js';
import { noteRetainedResource, noteTokenCreated } from '../../../src/provisioning/providers/create-token-ledger.js';

replay.readNested = getCurrentNestedStackContext;
replay.readRun = getNestedRevertRun;
replay.readStackName = getCurrentStackName;
replay.readStackInstanceId = getCurrentStackInstanceId;
replay.readSkipPrefix = getCurrentSkipPrefix;

const REGION = 'us-east-1';
const CHILD = 'Parent~Child';

function childState(
  resources: Record<string, unknown> = { Q: { resourceType: 'AWS::SQS::Queue' } },
  stackInstanceId?: string
): StackState {
  return {
    version: 10,
    stackName: CHILD,
    region: REGION,
    resources: resources as StackState['resources'],
    outputs: { QueueUrl: 'new-url' },
    exportNames: ['NewExport'],
    lastModified: 0,
    ...(stackInstanceId !== undefined && { stackInstanceId }),
  } as StackState;
}

function seg(runId: string | undefined, ops: string[], extra: Partial<RollbackJournalSegment> = {}) {
  return {
    ...(runId !== undefined && { runId }),
    timestamp: 0,
    reason: 'nested-pending-parent',
    initialDeploy: false,
    operations: ops.map((logicalId) => ({ logicalId, resourceType: 'AWS::SQS::Queue', changeType: 'UPDATE' })),
    ...extra,
  } as RollbackJournalSegment;
}

function harness(opts: {
  state?: StackState | null;
  segments?: RollbackJournalSegment[] | null;
  divergentBodyRegion?: string;
  ctxExtra?: Record<string, unknown>;
  inherited?: { regions: string[]; complete: boolean };
  journaled?: boolean;
}) {
  const stateBackend = {
    getState: vi.fn().mockResolvedValue(
      opts.state === null
        ? null
        : {
            state: opts.state ?? childState(),
            etag: 'e1',
            ...(opts.divergentBodyRegion !== undefined && {
              divergentBodyRegion: opts.divergentBodyRegion,
            }),
          }
    ),
    loadRollbackJournal: vi
      .fn()
      .mockResolvedValue(opts.segments === null ? null : { segments: opts.segments ?? [] }),
    saveState: vi.fn().mockResolvedValue('e2'),
    addRollbackJournalEvidence: vi.fn().mockResolvedValue(undefined),
    // go-to-k/cdkd#7523: a retried save finds this process's own write unless
    // a case says otherwise.
    readOwnStateWrite: vi.fn().mockResolvedValue({ kind: 'own', etag: 'e-own' }),
    stackRef: vi.fn((stack: string, region: string) => `${stack} (${region})`),
    loadCreateTokenLedger: vi.fn().mockResolvedValue(null),
    saveCreateTokenLedger: vi.fn().mockResolvedValue(undefined),
    loadRetainedRecord: vi.fn().mockResolvedValue(null),
    saveRetainedResources: vi.fn().mockResolvedValue(undefined),
  };
  const lockManager = {
    acquireLockWithRetry: vi.fn().mockResolvedValue(true),
    listRetiringExports: vi.fn(async () => undefined),
    releaseLock: vi.fn().mockResolvedValue(undefined),
  };
  const exportIndexStore = { updateForStack: vi.fn().mockResolvedValue(undefined) };
  const ctx = {
    stateBackend,
    lockManager,
    providerRegistry: {},
    parentStackName: 'Parent',
    parentRegion: REGION,
    accountId: '1',
    awsClients: {},
    stateBucket: 'b',
    exportIndexStore,
    nestedTemplates: { Child: '/tmp/child.json' },
    ...opts.ctxExtra,
  };
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  // The scope the provider hands in: what the parent driver reads afterwards.
  const scope: NestedRevertRun = {
    runId: undefined,
    settled: new Map(),
    journaled: opts.journaled ?? true,
    warnings: 0,
  };
  const run = (runId: string | undefined) => {
    (scope as { runId: string | undefined }).runId = runId;
    return revertNestedChildFromJournal({
      ctx: ctx as never,
      logicalId: 'Child',
      childStackName: CHILD,
      region: REGION,
      run: scope,
      logger: logger as never,
      ...(opts.inherited && { inheritedProducerRegions: opts.inherited }),
    });
  };
  return { stateBackend, lockManager, exportIndexStore, run, logger, scope };
}

beforeEach(() => {
  replay.calls.length = 0;
  replay.failuresFor.clear();
  replay.warningsFor.clear();
  replay.orphanFor.clear();
  replay.deletedCreateFor.clear();
  replay.recordFor.clear();
  replay.duringReplay = undefined;
});

describe('revertNestedChildFromJournal (#3754)', () => {
  it('replays ONLY the segments of the run being rolled back, newest-first', async () => {
    const h = harness({
      segments: [
        seg('run-1', ['Old1']),
        seg('run-2', ['Other']),
        seg('run-1', ['New1']),
      ],
    });

    await h.run('run-1');

    expect(replay.calls.map((c) => c.ops)).toEqual([['New1'], ['Old1']]);
  });

  it('replays at the concurrency of the run, and its saves never overlap (#9995)', async () => {
    let writing = 0;
    let most = 0;
    const real = vi.mocked(replayRollback).getMockImplementation()!;
    vi.mocked(replayRollback).mockImplementationOnce((async (...args: Parameters<typeof real>) => {
      const { afterOp } = args[4] as { afterOp: (id: string) => Promise<void> };
      await Promise.all(['a', 'b', 'c'].map((id) => afterOp(id)));
      return real(...args);
    }) as never);
    const h = harness({
      segments: [seg('run-1', ['Old1'])],
      ctxExtra: { options: { concurrency: 3 } },
    });
    h.stateBackend.saveState.mockImplementation(async () => {
      most = Math.max(most, ++writing);
      await new Promise((resolve) => setTimeout(resolve, 2));
      writing--;
      return 'e2';
    });
    await h.run('run-1');
    expect(vi.mocked(replayRollback).mock.lastCall![4]).toMatchObject({ concurrency: 3 });
    expect(most).toBe(1);
  });

  it('shows the other stacks the records it works on, not those the deploy left (go-to-k/cdkd#9983)', async () => {
    const queue = new NestedCleanupQueue();
    const h = harness({ segments: [seg('run-1', ['Old1'])] });
    await withNestedCleanupQueue(queue, () => h.run('run-1'));
    const shown = [...queue.tree.rewound.get(CHILD)!()].map(([id]) => id).sort();
    const last = h.stateBackend.saveState.mock.calls.at(-1)?.find((a: unknown) => typeof a === 'object' && a !== null && 'resources' in a) as { resources: object };
    expect(shown).toEqual(Object.keys(last.resources).sort());
  });

  it("starts from the secrets the child's own journal says were regenerated (#9096)", async () => {
    const h = harness({ segments: [seg('run-1', ['F'], { regeneratedSecrets: ['s'] })] });
    let seen: string[] = [];
    replay.duringReplay = () => {
      seen = [...regeneratedSecretsSoFar()];
    };
    await withRegeneratedSecrets(() => h.run('run-1'));
    expect(seen).toEqual(['s']);
  });

  it('notes the new copies a removed newer segment let go, carried onto this one (go-to-k/cdkd#9579)', async () => {
    const h = harness({
      state: childState({ T: { resourceType: 'AWS::SQS::Queue', dependencies: ['A'] } }),
      segments: [seg('run-1', ['F'], { deletedNewCopies: { A: 'after' } })],
    });
    await h.run('run-1');
    const bag = replay.calls[0]!.stateResources as Record<string, ResourceState>;
    const warn = vi.fn();
    expect(warnReaderOfDeletedCopy('T', bag, { warn }, {}, CHILD)).toBe(true);
    expect(String(warn.mock.calls[0]?.[0])).toContain('T may still name a copy of A that this rollback no longer keeps');
  });

  it('leaves the ops of an id cdkd import adopted out of THAT segment only (go-to-k/cdkd#4523)', async () => {
    const h = harness({
      segments: [
        seg('run-1', [], {
          operations: [
            { logicalId: 'Q', resourceType: 'AWS::SQS::Queue', changeType: 'UPDATE', physicalId: 'q-url' },
            { logicalId: 'Keep', resourceType: 'AWS::SQS::Queue', changeType: 'UPDATE', physicalId: 'k-url' },
          ] as RollbackJournalSegment['operations'],
          importedResources: [{ logicalId: 'Q', physicalId: 'q-url', resourceType: 'AWS::SQS::Queue' }],
        }),
        // A newer segment of the same run carries no mark: its Q op replays.
        seg('run-1', ['Q']),
      ],
    });

    await h.run('run-1');

    expect(replay.calls.map((c) => c.ops)).toEqual([['Q'], ['Keep']]);
    // Adopted, not displaced: no warning, and the row settles.
    expect(h.scope.warnings).toBe(0);
  });

  it.each([
    ['the replacement (new) adopted: names the kept old id', 'q-new', 'replaced q-old but kept it', ['q-old']],
    ['the kept old resource imported back: names the replacement', 'q-old', 'recorded q-new', []],
  ])('a displaced replacement in a child warns from the MARK: %s', async (_what, importedId, clause, kept) => {
    const h = harness({
      segments: [
        seg('run-1', [], {
          operations: [
            {
              logicalId: 'Q',
              resourceType: 'AWS::SQS::Queue',
              changeType: 'UPDATE',
              physicalId: 'q-new',
              oldResourceRetained: true,
              previousState: { physicalId: 'q-old', resourceType: 'AWS::SQS::Queue', properties: {} },
            },
          ] as unknown as RollbackJournalSegment['operations'],
          importedResources: [{ logicalId: 'Q', physicalId: importedId, resourceType: 'AWS::SQS::Queue' }],
        }),
      ],
    });

    await h.run('run-1');

    expect(replay.calls.map((c) => c.ops)).toEqual([[]]);
    expect(h.logger.warn.mock.calls.some((c) => String(c[0]).includes(clause))).toBe(true);
    // The kept old copy no import recorded goes to the child's retained.json (#9444).
    const written = h.stateBackend.saveRetainedResources.mock.calls.flatMap(
      (c) => (c[2] as Array<{ physicalId: string }>).map((e) => e.physicalId)
    );
    expect(written).toEqual(kept);
  });

  it('an op of a marked id that recorded ANOTHER resource is displaced: not replayed, counted as a warning', async () => {
    const events: Array<Record<string, unknown>> = [];
    const h = harness({
      ctxExtra: { options: { eventRecorder: { record: (e: Record<string, unknown>) => events.push(e) } } },
      segments: [
        seg('run-1', [], {
          operations: [
            { logicalId: 'Q', resourceType: 'AWS::SQS::Queue', changeType: 'UPDATE', physicalId: 'old-url' },
          ] as RollbackJournalSegment['operations'],
          importedResources: [{ logicalId: 'Q', physicalId: 'q-url', resourceType: 'AWS::SQS::Queue' }],
        }),
      ],
    });

    await h.run('run-1');

    expect(replay.calls.map((c) => c.ops)).toEqual([[]]);
    expect(h.scope.warnings).toBe(1);
    expect(h.scope.settled.has('Child')).toBe(false);
    expect(events.filter((e) => e['eventType'] === 'ROLLBACK_RESOURCE_SKIPPED')).toEqual([
      expect.objectContaining({ stackName: CHILD, logicalId: 'Q', resourceType: 'AWS::SQS::Queue' }),
    ]);
    // The warn line names the displaced op's own physical id.
    expect(h.logger.warn.mock.calls.some((c) => String(c[0]).includes('old-url'))).toBe(true);
  });

  it('hands every segment replay ONE record of completed writes (go-to-k/cdkd#4225)', async () => {
    // An older segment's revert must see the inline policy names a newer
    // segment's reverts put back, over the one state bag they share.
    const h = harness({ segments: [seg('run-1', ['Old1']), seg('run-1', ['New1'])] });
    vi.mocked(replayRollback).mockClear();

    await h.run('run-1');

    const handed = vi
      .mocked(replayRollback)
      .mock.calls.map((c) => (c[4] as { inlinePolicyWriters?: unknown }).inlinePolicyWriters);
    expect(handed).toHaveLength(2);
    expect(handed[0]).toBeInstanceOf(RollbackInlinePolicyWriters);
    expect(handed[1]).toBe(handed[0]);
  });

  it("refuses a segment whose delete a newer child segment's record reads, before replaying it (go-to-k/cdkd#9400)", async () => {
    const queue = 'AWS::SQS::Queue';
    const h = harness({
      state: childState({
        A: { physicalId: 'a-1', resourceType: queue, properties: {}, dependencies: [] },
        T: { physicalId: 't-1', resourceType: queue, properties: {}, dependencies: ['A'] },
      }),
      segments: [
        seg('run-1', [], {
          operations: [{ logicalId: 'A', changeType: 'CREATE', resourceType: queue, physicalId: 'a-1' }],
        } as Partial<RollbackJournalSegment>),
        seg('run-0', ['T']),
      ],
    });
    vi.mocked(replayRollback).mockClear();

    await expect(h.run('run-1')).rejects.toThrow(/failed to revert/);

    expect(replayRollback).not.toHaveBeenCalled();
    const errors = h.logger.error.mock.calls.map((c) => String(c[0]));
    expect(errors).toContainEqual(
      expect.stringContaining('Not rolling back this journal segment: T, which a newer deploy wrote')
    );
    expect(errors.join('\n')).toContain('Re-deploy the top-level stack');
  });

  it('replays a segment whose newer child record reads nothing it deletes (go-to-k/cdkd#9400)', async () => {
    const queue = 'AWS::SQS::Queue';
    const h = harness({
      state: childState({
        A: { physicalId: 'a-1', resourceType: queue, properties: {}, dependencies: [] },
        T: { physicalId: 't-1', resourceType: queue, properties: {}, dependencies: [] },
      }),
      segments: [
        seg('run-1', [], {
          operations: [{ logicalId: 'A', changeType: 'CREATE', resourceType: queue, physicalId: 'a-1' }],
        } as Partial<RollbackJournalSegment>),
        seg('run-0', ['T']),
      ],
    });
    vi.mocked(replayRollback).mockClear();

    await h.run('run-1');

    expect(replayRollback).toHaveBeenCalledTimes(1);
  });

  it("replays under the CHILD's own create-token ledger (go-to-k/cdkd#4438)", async () => {
    const h = harness({ segments: [seg('run-1', ['Q'])] });
    let reserved: Promise<unknown> | undefined;
    replay.duringReplay = () => {
      reserved = reserveStackCreateToken({ logicalId: 'Q', immutableInputs: [], maxLength: 63 });
    };

    await h.run('run-1');
    await reserved;

    expect(h.stateBackend.loadCreateTokenLedger).toHaveBeenCalledWith(CHILD, REGION);
    expect(h.stateBackend.saveCreateTokenLedger).toHaveBeenCalledWith(
      CHILD,
      REGION,
      expect.objectContaining({ sent: expect.objectContaining({ Q: expect.any(Object) }) })
    );
  });

  it.each([
    ['gone', { holders: [] }, []],
    ['held by a resource a killed deploy made', { holders: ['fs-2'] }, ['Q']],
    ['held by a resource the child records', { holders: ['fs-2'], tracked: true }, []],
    ['gone, but the child state was not saved', { holders: [], unsaved: true }, ['Q']],
  ])(
    'a create the revert took back and its ledger entry: its token is %s (go-to-k/cdkd#9145)',
    async (_name, opts: { holders: string[]; tracked?: boolean; unsaved?: boolean }, left) => {
      replay.deletedCreateFor.set('Q', 1);
      const type = 'AWS::EFS::FileSystem';
      const findByCreateToken = vi.fn(async () => opts.holders);
      const h = harness({
        segments: [seg('run-1', ['Q'])],
        ...(opts.tracked === true && {
          state: childState({
            Q: { resourceType: type },
            Kept: { physicalId: 'fs-2', resourceType: type },
          }),
        }),
        ctxExtra: {
          providerRegistry: { getProviderFor: () => ({ provider: { findByCreateToken } }) },
        },
      });
      let doc: { sent: Record<string, unknown> } = {
        sent: { Q: { base: 'b', token: 'tok', firstSentAt: 1, resourceType: type } },
      };
      h.stateBackend.loadCreateTokenLedger.mockImplementation(async () => structuredClone(doc));
      h.stateBackend.saveCreateTokenLedger.mockImplementation(async (_s, _r, next) => {
        doc = structuredClone(next);
      });
      if (opts.unsaved === true) h.stateBackend.saveState.mockRejectedValue(new Error('S3 down'));
      await h.run('run-1').catch(() => undefined);
      if (opts.unsaved !== true) expect(findByCreateToken).toHaveBeenCalledWith(type, 'tok');
      expect(Object.keys(doc.sent)).toEqual(left);
    }
  );

  it('asks which create made a file system before the revert deletes it (go-to-k/cdkd#9145)', async () => {
    const type = 'AWS::FSx::FileSystem';
    const live = new Set(['fs-q', 'fs-stranger']);
    replay.deletedCreateFor.set('Q', 1);
    replay.duringReplay = () => void live.delete('fs-q');
    const provider = {
      findCreatedSince: async () => [...live].map((id) => ({ id, afterSend: true })),
      createdResourceExists: async (_t: string, id: string) => live.has(id),
    };
    const h = harness({
      segments: [seg('run-1', ['Q'])],
      state: childState({ Q: { physicalId: 'fs-q', resourceType: type } }),
      ctxExtra: { providerRegistry: { getProviderFor: () => ({ provider }) } },
    });
    let doc: { sent: Record<string, unknown> } = {
      sent: { Q: { base: 'b', token: 'tok', firstSentAt: 1, resourceType: type } },
    };
    h.stateBackend.loadCreateTokenLedger.mockImplementation(async () => structuredClone(doc));
    h.stateBackend.saveCreateTokenLedger.mockImplementation(async (_s, _r, next) => {
      doc = structuredClone(next);
    });
    await h.run('run-1').catch(() => undefined);
    expect(live.has('fs-q')).toBe(false);
    expect(doc.sent).toEqual({});
  });

  it('writes what a create sent again by the revert returned (go-to-k/cdkd#9145)', async () => {
    replay.duringReplay = () => noteTokenCreated('tok', 'AWS::EFS::FileSystem', 'fs-9');
    const h = harness({ segments: [seg('run-1', ['Q'])] });
    h.stateBackend.loadCreateTokenLedger.mockResolvedValue({
      sent: { Q: { base: 'b', token: 'tok', firstSentAt: 1 } },
    });
    await h.run('run-1').catch(() => undefined);
    expect(h.stateBackend.saveCreateTokenLedger.mock.calls.at(-1)?.[2]).toMatchObject({
      sent: { Q: { createdId: 'fs-9' } },
    });
  });

  it('retries a let-go the replay could not write, though its resource is live (go-to-k/cdkd#9145)', async () => {
    replay.deletedCreateFor.set('Q', 1);
    const type = 'AWS::EFS::FileSystem';
    replay.duringReplay = () => noteRetainedResource(type, 'Q', 'kept');
    const h = harness({
      segments: [seg('run-1', ['Q'])],
      ctxExtra: {
        providerRegistry: {
          getProviderFor: () => ({ provider: { findByCreateToken: async () => ['kept'] } }),
        },
      },
    });
    let doc: { sent: Record<string, unknown> } = {
      sent: { Q: { base: 'b', token: 'tok', firstSentAt: 1, resourceType: type } },
    };
    h.stateBackend.loadCreateTokenLedger.mockImplementation(async () => structuredClone(doc));
    h.stateBackend.saveCreateTokenLedger
      .mockRejectedValueOnce(new Error('SlowDown'))
      .mockImplementation(async (_s: string, _r: string, next: typeof doc) => {
        doc = structuredClone(next);
      });
    await h.run('run-1').catch(() => undefined);
    expect(doc.sent).toEqual({});
  });

  it("replays in a scope owning the child's access keys, never the enclosing one's", async () => {
    const h = harness({
      segments: [seg('run-1', ['Q'])],
      state: childState({ Key: { physicalId: 'AKIACHILDEXAMPLE', resourceType: 'AWS::IAM::AccessKey' } }),
    });
    const seen: boolean[] = [];
    replay.duringReplay = () => {
      seen.push(stackRecordsAccessKey('AKIACHILDEXAMPLE'), stackRecordsAccessKey('AKIAPARENTEXAMPLE'));
    };
    try {
      await withStackAccessKeys(false, () => {
        recordStackAccessKeys({
          resources: { Key: { physicalId: 'AKIAPARENTEXAMPLE', resourceType: 'AWS::IAM::AccessKey' } },
        });
        return h.run('run-1');
      });
    } finally {
      replay.duringReplay = undefined;
    }
    expect(seen).toEqual([true, false]);
  });

  it("holds a started rotation's new key before the newest segment replays", async () => {
    const rotation = {
      logicalId: 'Key',
      changeType: 'UPDATE',
      resourceType: 'AWS::IAM::AccessKey',
      physicalId: 'AKIANEWEXAMPLE',
      wasReplaced: true,
      readersPresent: true,
      readerStarted: true,
      startedReaders: ['Fn'],
    };
    const h = harness({
      // The newer segment (replayed first) reaches the key's user before the rotation's.
      segments: [seg('run-1', [], { operations: [rotation] as never }), seg('run-1', ['User'])],
      state: childState({
        Key: { physicalId: 'AKIANEWEXAMPLE', resourceType: 'AWS::IAM::AccessKey', properties: { UserName: 'u' } },
      }),
    });
    const seen: boolean[] = [];
    replay.duringReplay = () => {
      seen.push(accessKeyDeleteRefusal('AKIANEWEXAMPLE', 'u') === undefined);
    };
    try {
      await h.run('run-1');
    } finally {
      replay.duringReplay = undefined;
    }
    expect(seen).toEqual([false, false]);
  });

  describe("a started rotation's hold (#9008)", () => {
    const KEY_TYPE = 'AWS::IAM::AccessKey';
    const rotation = {
      logicalId: 'Key',
      changeType: 'UPDATE',
      resourceType: KEY_TYPE,
      physicalId: 'AKIANEWEXAMPLE',
      wasReplaced: true,
      readersPresent: true,
      readerStarted: true,
      startedReaders: ['Fn'],
    };
    const record = (physicalId: string) => ({ physicalId, resourceType: KEY_TYPE, properties: { UserName: 'u' } });
    const keyed = (journaled = true) =>
      harness({
        segments: [seg('run-1', [], { operations: [rotation] as never })],
        state: childState({ Key: record('AKIANEWEXAMPLE') as never }),
        journaled,
      });
    /** What the real replay does: the key's record goes back, its new copy is held. */
    const revertKey = (inner: Record<string, unknown>, ctx: Record<string, unknown>): void => {
      inner['Key'] = record('AKIAOLDEXAMPLE');
      const host = (ctx['ccCreateHistory'] as { supersededHost: { supersededResources?: unknown[] } }).supersededHost;
      host.supersededResources = [
        ...(host.supersededResources ?? []),
        { logicalId: 'Key', supersededAt: 1, state: record('AKIANEWEXAMPLE'), heldForCredentialReaders: { holders: [] } },
      ];
    };
    const sent = (h: ReturnType<typeof harness>): StackState[] =>
      h.stateBackend.saveState.mock.calls.map((c: unknown[]) => c[2] as StackState);
    const isPending = (st: StackState): boolean => heldAndCurrentKeyIds(st).size > 0;
    const held = (st: StackState): boolean =>
      (st.supersededResources ?? []).some((row) => row.heldForCredentialReaders !== undefined);

    it('is saved beside the current record before the replay, and settled by the last save', async () => {
      const h = keyed();
      const at: number[] = [];
      replay.duringReplay = (inner, ctx) => {
        at.push(sent(h).length);
        expect(isPending(sent(h).at(-1)!)).toBe(true);
        revertKey(inner as never, ctx);
      };
      await h.run('run-1');
      expect(at).toEqual([1]);
      expect(isPending(sent(h).at(-1)!)).toBe(false);
      expect(held(sent(h).at(-1)!)).toBe(true);
    });

    it.each([
      ['no journal above can replay the row', false, 0],
      ['the hold cannot be saved', true, 2],
    ])('starts no step when %s', async (_l, journaled, saves) => {
      const h = keyed(journaled);
      h.stateBackend.saveState.mockRejectedValue(new Error('SlowDown'));
      await expect(h.run('run-1')).rejects.toThrow(/no step ran/);
      expect(replay.calls).toHaveLength(0);
      expect(h.stateBackend.saveState.mock.calls.length).toBe(saves);
    });

    it('fails the row when the result is not saved, so the parent keeps its segment', async () => {
      const h = keyed();
      replay.duringReplay = (inner, ctx) => {
        revertKey(inner as never, ctx);
        h.stateBackend.saveState.mockRejectedValue(new Error('SlowDown'));
      };
      await expect(h.run('run-1')).rejects.toThrow(/its state was not saved/);
      expect(h.scope.settled.size).toBe(0);
    });

    it('drops a hold it took itself once the replay ended without reverting the key', async () => {
      const h = keyed();
      replay.failuresFor.add('Key');
      replay.recordFor.set('Key', record('AKIANEWEXAMPLE'));
      await expect(h.run('run-1')).rejects.toThrow();
      expect(isPending(sent(h)[0]!)).toBe(true);
      expect(held(sent(h).at(-1)!)).toBe(false);
    });

    it("keeps an earlier run's hold when the re-run fails, and settles it when it finishes", async () => {
      const state = (): StackState => ({
        ...childState({ Key: record('AKIANEWEXAMPLE') as never }),
        supersededResources: [
          { logicalId: 'Key', supersededAt: 1, state: record('AKIANEWEXAMPLE'), heldForCredentialReaders: { holders: [{ logicalId: 'Fn' }] } },
        ] as never,
      });
      const segments = [seg('run-1', [], { operations: [rotation] as never })];
      const failing = harness({ state: state(), segments });
      replay.failuresFor.add('Key');
      replay.recordFor.set('Key', record('AKIANEWEXAMPLE'));
      await expect(failing.run('run-1')).rejects.toThrow();
      expect(sent(failing).every(isPending)).toBe(true);
      replay.failuresFor.clear();
      replay.recordFor.set('Key', record('AKIAOLDEXAMPLE'));
      const again = harness({ state: state(), segments });
      replay.duringReplay = (inner, ctx) => revertKey(inner as never, ctx);
      await again.run('run-1');
      expect(isPending(sent(again)[0]!)).toBe(true);
      expect(isPending(sent(again).at(-1)!)).toBe(false);
      expect(held(sent(again).at(-1)!)).toBe(true);
    });

    it('holds a key only its published Outputs handed on', async () => {
      const published = { ...rotation, readerStarted: false, startedReaders: undefined, newCredentialOutputReads: ['Secret'] };
      const h = harness({
        segments: [seg('run-1', [], { operations: [published] as never })],
        state: childState({ Key: record('AKIANEWEXAMPLE') as never }),
      });
      await h.run('run-1');
      expect(isPending(sent(h)[0]!)).toBe(true);
      expect(sent(h)[0]!.supersededResources![0]!.heldForCredentialReaders!.holders.map((r) => r.logicalId)).toEqual(['Outputs.Secret']);
    });

    it('starts no step when another process wrote the state, saying nothing in it was reverted', async () => {
      const h = keyed();
      h.stateBackend.saveState.mockRejectedValue(new Error('PreconditionFailed'));
      h.stateBackend.readOwnStateWrite.mockResolvedValue({ kind: 'foreign' });
      await expect(h.run('run-1')).rejects.toThrow(/no step ran/);
      expect(replay.calls).toHaveLength(0);
      const warned = h.logger.warn.mock.calls.map((c) => String(c[0])).join('\n');
      expect(warned).toContain('Nothing in it was reverted.');
      expect(warned).not.toContain('were reverted in AWS');
    });

    it.each([
      [true, true, true],
      [true, false, false],
      [false, true, false],
    ])('a run is journaled only when every stack above is: outer %s, own %s', (outer, own, journaled) => {
      const inner = withNestedRevertRun('r', () => withNestedRevertRun('r', (run) => run.journaled, own), outer);
      expect(inner).toBe(journaled);
    });

    it("hands its parent's missing journal on to its own nested rows", async () => {
      const h = harness({ segments: [seg('run-1', ['Q'])], journaled: false });
      const seen: boolean[] = [];
      replay.duringReplay = () => void seen.push(getNestedRevertRun()!.journaled);
      await withNestedRevertRun('run-1', () => h.run('run-1'), false);
      expect(seen).toEqual([false]);
    });

    it('an unjournaled parent still reverts a child that keeps no key', async () => {
      const h = harness({ segments: [seg('run-1', ['Q'])], journaled: false });
      await h.run('run-1');
      expect(replay.calls).toHaveLength(1);
      expect(sent(h).some(held)).toBe(false);
    });
  });

  it('runs each replay as the child: its name, no templates, the same run', async () => {
    const h = harness({ segments: [seg('run-1', ['Q'])] });

    await h.run('run-1');

    expect(replay.calls).toHaveLength(1);
    expect(replay.calls[0]).toMatchObject({
      stackName: CHILD,
      // A grandchild row reverted by this replay must derive `<child>~<id>`.
      nestedParent: CHILD,
      // go-to-k/cdkd#9320: and prefixes the grandchild's AWS::StackName with the child's.
      nestedResolvedParent: resolvedStackNameFrom(CHILD, () => undefined),
      // A revert never deploys a template.
      nestedTemplates: undefined,
      run: expect.objectContaining({ runId: 'run-1' }),
      // `generateResourceName` reads it: a replayed re-create must mint the
      // name the forward create did.
      stackScope: CHILD,
    });
    // No `cdkd rollback --orphan` reaches this replay, so its refusals must not
    // print one (go-to-k/cdkd#3845).
    expect(replay.calls[0]!.ctx['nestedChildRevert']).toBe(true);
  });

  // go-to-k/cdkd#5064: `childNamingScope` derives from the CHILD's OWN record
  // (`stackInstanceIdOf(base, ...)`), not the enclosing parent replay's scope
  // — a recreated child gets a fresh id independent of its parent's lifetime.
  it("replays under the CHILD's own stack instance id, not the enclosing parent scope", async () => {
    const CHILD_ID = '3f2c1d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
    const PARENT_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const h = harness({
      segments: [seg('run-1', ['Q'])],
      state: childState(undefined, CHILD_ID),
    });

    await withStackScope({ stackName: 'Parent', stackInstanceId: PARENT_ID, nameGenerations: new Map() }, () => h.run('run-1'));

    expect(replay.calls).toHaveLength(1);
    expect(replay.calls[0]!.stackInstanceIdScope).toBe(CHILD_ID);
  });

  // Issue #4018: a re-create derives a user-supplied name under the prefix
  // flag, so each child segment replays under the flag ITS deploy recorded; a
  // segment an older cdkd wrote keeps the enclosing (parent replay's) scope.
  it('replays each segment under its recorded skip-prefix flag, else the enclosing one', async () => {
    const h = harness({
      segments: [
        seg('run-1', ['Legacy']),
        seg('run-1', ['Kept'], { skipPrefix: false }),
        seg('run-1', ['Skipped'], { skipPrefix: true }),
      ],
    });

    await withSkipPrefix(true, () => h.run('run-1'));
    await withSkipPrefix(false, () => h.run('run-1'));

    expect(replay.calls.map((c) => [c.ops[0], c.skipPrefixScope])).toEqual([
      ['Skipped', true],
      ['Kept', false],
      ['Legacy', true],
      ['Skipped', true],
      ['Kept', false],
      ['Legacy', false],
    ]);
  });

  it('restores the OLDEST matching segment previous outputs and republishes the exports', async () => {
    const h = harness({
      segments: [
        seg('run-1', ['A'], { previousOutputs: { outputs: { QueueUrl: 'oldest' }, exportNames: ['OldExport'] } }),
        seg('run-1', ['B'], { previousOutputs: { outputs: { QueueUrl: 'middle' } } }),
      ],
    });

    await h.run('run-1');

    const saved = h.stateBackend.saveState.mock.calls.at(-1)![2] as StackState;
    expect(saved.outputs).toEqual({ QueueUrl: 'oldest' });
    expect(saved.exportNames).toEqual(['OldExport']);
    expect(saved.resources).toMatchObject({ A: { reverted: true }, B: { reverted: true } });
    expect(h.exportIndexStore.updateForStack).toHaveBeenCalledOnce();
  });

  it('state schema v12: a restored outputs bag drops the undone deploy\'s outputReferenceProvenance', async () => {
    const TOKEN = '{{resolve:secretsmanager:app:SecretString:url::}}';
    const withField = (): StackState => ({
      ...childState(),
      outputReferenceProvenance: { QueueUrl: { [TOKEN]: { region: REGION } } },
    });
    const restored = harness({
      state: withField(),
      segments: [seg('run-1', ['A'], { previousOutputs: { outputs: { QueueUrl: 'oldest' } } })],
    });
    await restored.run('run-1');
    const saved = restored.stateBackend.saveState.mock.calls.at(-1)![2] as StackState;
    expect(saved.outputs).toEqual({ QueueUrl: 'oldest' });
    expect(Object.hasOwn(saved, 'outputReferenceProvenance')).toBe(false);
    // CONTROL: outputs left as they were keep the field with them.
    const kept = harness({ state: withField(), segments: [seg('run-1', ['Q'])] });
    await kept.run('run-1');
    const keptState = kept.stateBackend.saveState.mock.calls.at(-1)![2] as StackState;
    expect(keptState.outputReferenceProvenance).toEqual(withField().outputReferenceProvenance);
  });

  it('CONTROL: without a previousOutputs snapshot the outputs are left as they were', async () => {
    const h = harness({ segments: [seg('run-1', ['Q'])] });

    await h.run('run-1');

    const saved = h.stateBackend.saveState.mock.calls.at(-1)![2] as StackState;
    expect(saved.outputs).toEqual({ QueueUrl: 'new-url' });
    expect(h.exportIndexStore.updateForStack).not.toHaveBeenCalled();
  });

  describe('previousDependencies (go-to-k/cdkd#6314)', () => {
    const q = (dependencies?: string[]) => ({
      resourceType: 'AWS::SQS::Queue',
      physicalId: 'p',
      ...(dependencies && { dependencies }),
    });
    const savedResources = (h: ReturnType<typeof harness>) =>
      (h.stateBackend.saveState.mock.calls.at(-1)![2] as StackState).resources;

    it('puts back the ids the child success trimmed, the OLDEST segment winning', async () => {
      const h = harness({
        state: childState({ U: q(), X: q(), Y: q(['U']) }),
        segments: [
          // Older than the run's own: it would win if the run filter let it in.
          seg('run-other', [], { previousDependencies: { Y: [] } }),
          seg('run-1', ['U'], { previousDependencies: { X: ['U'], Y: ['U', 'Gone'] } }),
          seg('run-1', [], { previousDependencies: { X: ['Y'] } }),
        ],
      });

      await h.run('run-1');

      const resources = savedResources(h);
      expect(resources['X']!.dependencies).toEqual(['U']);
      expect(resources['Y']!.dependencies).toEqual(['U', 'Gone']);
      expect(resources['U']).toEqual({ reverted: true });
    });

    it('a record an older segment of the run touched keeps what its replay put back', async () => {
      const h = harness({
        state: childState({ U: q(), X: q() }),
        segments: [
          seg('run-1', ['X']),
          seg('run-1', [], { previousDependencies: { X: ['U'] } }),
        ],
      });

      await h.run('run-1');

      expect(savedResources(h)['X']).toEqual({ reverted: true });
    });

    it('restores nothing that would record a cycle', async () => {
      const h = harness({
        state: childState({ W: q(['X']), X: q() }),
        segments: [seg('run-1', [], { previousDependencies: { X: ['W'] } })],
      });

      await h.run('run-1');

      expect(savedResources(h)['X']!.dependencies).toBeUndefined();
    });

    it('restores nothing when a replayed op failed', async () => {
      replay.failuresFor.add('U');
      const h = harness({
        state: childState({ U: q(), X: q() }),
        segments: [seg('run-1', ['U'], { previousDependencies: { X: ['U'] } })],
      });

      await expect(h.run('run-1')).rejects.toThrow();

      expect(savedResources(h)['X']!.dependencies).toBeUndefined();
    });
  });

  it('an EMPTY segment for the run is a successful no-op, not a refusal', async () => {
    const h = harness({ segments: [seg('run-1', [])] });

    await expect(h.run('run-1')).resolves.toEqual({ warnings: 0 });
    expect(replay.calls.map((c) => c.ops)).toEqual([[]]);
  });

  it('REFUSES when the child journal holds no segment for the run', async () => {
    const h = harness({ segments: [seg('run-2', ['Q'])] });

    await expect(h.run('run-1')).rejects.toThrow(/no segment for this deploy run/);
    expect(replay.calls).toHaveLength(0);
    expect(h.lockManager.releaseLock).toHaveBeenCalledWith(CHILD, REGION);
  });

  it.each([
    ['failed', { failedOperations: [{ logicalId: 'Child' }] }, true],
    ['completed', { operations: [{ logicalId: 'Child' }] }, false],
    ['both', { operations: [{ logicalId: 'Child' }], failedOperations: [{ logicalId: 'Child' }] }, false],
  ])('the missing segment names a plain rollback only for a row that failed: %s', async (_name, row, named) => {
    const h = harness({});
    h.stateBackend.loadRollbackJournal.mockImplementation(async (stack: string) =>
      stack === 'Parent' ? { segments: [seg('run-1', [], row as never)] } : null
    );

    const error: Error = await h.run('run-1').then(
      () => expect.unreachable('it was reverted'),
      (e: Error) => e
    );
    expect(error.message).toContain('holds no segment for this deploy run');
    expect(error.message.includes("cdkd rollback Parent (")).toBe(named);
  });

  it.each([
    ['saved', [true, true], 1],
    ['held back at the last operation', [true, false], 0],
  ])('drops reverted failed operations only once the state is %s', async (_name, answers, drops) => {
    const failed = (logicalId: string) => ({
      logicalId,
      resourceType: 'AWS::SQS::Queue',
      changeType: 'UPDATE',
      physicalId: logicalId,
      previousState: { physicalId: logicalId, resourceType: 'AWS::SQS::Queue', properties: {} },
      attemptedProperties: { DelaySeconds: 1 },
    });
    const h = harness({
      segments: [
        seg('run-1', [], {
          reason: 'no-rollback-failure',
          failedOperations: [failed('Q'), failed('R')],
        } as never),
      ],
    });
    const drop = vi.fn().mockResolvedValue(2);
    Object.assign(h.stateBackend, { dropRollbackJournalFailedOperations: drop });
    mayStore.push(...answers);

    await h.run('run-1');

    expect(mayStore, 'premise: one save per operation').toEqual([]);
    expect(drop).toHaveBeenCalledTimes(drops);
  });

  it('hands a failed update to the completed replay when it waits for an in-place revert (#10010)', async () => {
    const queue = 'AWS::SQS::Queue';
    const record = (physicalId: string, Setting: string, dependencies: string[] = []) => ({
      physicalId,
      resourceType: queue,
      properties: { Setting },
      attributes: {},
      dependencies,
    });
    const service = record('svc', 'old', ['Group']);
    const failed = {
      logicalId: 'Svc',
      resourceType: queue,
      changeType: 'UPDATE',
      physicalId: 'svc',
      previousState: service,
      attemptedProperties: { Setting: 'new' },
    };
    const other = { ...failed, logicalId: 'Q', physicalId: 'q', previousState: record('q', 'old') };
    const h = harness({
      state: {
        ...childState(),
        resources: { Group: record('tg', 'new'), Svc: service, Q: record('q', 'old') },
      } as never,
      segments: [
        seg('run-1', [], {
          reason: 'no-rollback-failure',
          operations: [
            { logicalId: 'Group', resourceType: queue, changeType: 'UPDATE', physicalId: 'tg', previousState: record('tg', 'old') },
          ],
          failedOperations: [failed, other],
        } as never),
      ],
    });
    const drop = vi.fn().mockResolvedValue(1);
    Object.assign(h.stateBackend, { dropRollbackJournalFailedOperations: drop });
    vi.mocked(replayFailedOperations).mockClear();
    const real = vi.mocked(replayRollback).getMockImplementation()!;
    const seen: string[][] = [];
    const passes = (): string[][] =>
      vi.mocked(replayFailedOperations).mock.calls.map(([ops]) => ops.map((op) => op.logicalId));
    vi.mocked(replayRollback).mockImplementationOnce((async (...args: Parameters<typeof real>) => {
      const options = args[4] as unknown as {
        heldReaders: Set<string>;
        lateFailedOps: { ops: never[]; run: (ops: never[]) => Promise<unknown> };
      };
      const late = options.lateFailedOps;
      // Else a moved id re-points it ahead of its own revert.
      expect([...options.heldReaders]).toEqual(['Svc']);
      seen.push(...passes());
      vi.mocked(replayFailedOperations).mockResolvedValueOnce({
        failures: 1,
        warnings: 0,
        remainingFailedOps: [],
        movedUpstreams: [],
      } as never);
      await late.run(late.ops);
      return real(...args);
    }) as never);

    await expect(h.run('run-1')).rejects.toThrow(/1 of its operation\(s\) failed to revert/);

    expect(seen).toEqual([['Q']]);
    expect(passes()).toEqual([['Q'], ['Svc']]);
    expect(drop).toHaveBeenCalledTimes(2);
  });

  it('REFUSES when there is no child journal at all', async () => {
    const h = harness({ segments: null });

    await expect(h.run('run-1')).rejects.toThrow(/holds no segment for this deploy run/);
    expect(replay.calls).toHaveLength(0);
    expect(h.lockManager.releaseLock).toHaveBeenCalledWith(CHILD, REGION);
  });

  it('REFUSES when the child state is missing', async () => {
    const h = harness({ state: null, segments: [seg('run-1', ['Q'])] });

    await expect(h.run('run-1')).rejects.toThrow(/state\.json is missing/);
    expect(h.lockManager.releaseLock).toHaveBeenCalledWith(CHILD, REGION);
  });

  it('a replayed op that FAILED fails the revert (no false "restored")', async () => {
    replay.failuresFor.add('Q');
    const h = harness({ segments: [seg('run-1', ['Q'])] });

    await expect(h.run('run-1')).rejects.toThrow(/1 of its operation\(s\) failed to revert/);
    expect(h.lockManager.releaseLock).toHaveBeenCalledWith(CHILD, REGION);
  });

  // go-to-k/cdkd#8488: the parent's tail and keeps read how the child failed.
  it('records a child revert that failed only on reverts AWS refused as invalid, and not otherwise', async () => {
    forgetRevertRefusals('Parent', REGION);
    replay.failuresFor.add('Q');
    replay.duringReplay = () => noteRevertFailure(CHILD, REGION, 'Q', true);
    await expect(harness({ segments: [seg('run-1', ['Q'])] }).run('run-1')).rejects.toThrow(/failed to revert/);
    expect(nestedRowsRefusedForGood('Parent', REGION)).toEqual(['Child']);

    forgetRevertRefusals('Parent', REGION);
    replay.failuresFor.add('R');
    await expect(harness({ segments: [seg('run-1', ['Q', 'R'])] }).run('run-1')).rejects.toThrow(/2 of its operation/);
    expect(nestedRowsRefusedForGood('Parent', REGION)).toEqual([]);

    // A second revert of the same child (its row in another segment): only
    // what it noted counts, and the verdict accumulates over the run (#8489
    // review). Refused, then a success: still for good, the refusal still named.
    forgetRevertRefusals('Parent', REGION);
    replay.failuresFor.clear();
    replay.failuresFor.add('Q');
    replay.duringReplay = () => noteRevertFailure(CHILD, REGION, 'Q', true);
    await expect(harness({ segments: [seg('run-1', ['Q'])] }).run('run-1')).rejects.toThrow(/failed to revert/);
    replay.failuresFor.clear();
    replay.duringReplay = undefined;
    await harness({ segments: [seg('run-1', ['R'])] }).run('run-1');
    expect(nestedRowsRefusedForGood('Parent', REGION)).toEqual(['Child']);

    // Then a failure that may clear: the first refusal does not make it
    // permanent, and the row stays clearable for the run.
    replay.failuresFor.add('R');
    await expect(harness({ segments: [seg('run-1', ['R'])] }).run('run-1')).rejects.toThrow(/failed to revert/);
    expect(nestedRowsRefusedForGood('Parent', REGION)).toEqual([]);
    forgetRevertRefusals('Parent', REGION);
  });

  it('holds the CHILD lock for the replay', async () => {
    const h = harness({ segments: [seg('run-1', ['Q'])] });
    const order: string[] = [];
    h.lockManager.acquireLockWithRetry.mockImplementation(async () => {
      order.push('acquire');
      return true;
    });
    h.lockManager.releaseLock.mockImplementation(async () => {
      order.push('release');
    });
    h.stateBackend.loadRollbackJournal.mockImplementation(async () => {
      order.push('load');
      return { segments: [seg('run-1', ['Q'])] };
    });

    await h.run('run-1');

    expect(h.lockManager.acquireLockWithRetry).toHaveBeenCalledWith(CHILD, REGION, undefined, 'rollback');
    expect(order).toEqual(['acquire', 'load', 'release']);
  });

  it('REFUSES a run with no id, before taking the lock (a runId-less segment matches every other one)', async () => {
    const h = harness({ segments: [seg(undefined, ['NoRun'])] });

    await expect(h.run(undefined)).rejects.toThrow(/carries no deploy run id/);
    expect(replay.calls).toHaveLength(0);
    expect(h.lockManager.acquireLockWithRetry).not.toHaveBeenCalled();
  });
});

describe('revertNestedChildFromJournal — review round (#3754)', () => {
  it('threads --skip-final-snapshot to the child replay from EITHER entry point', async () => {
    for (const extra of [
      { options: { skipFinalSnapshot: true } },
      { destroyOptions: { skipFinalSnapshot: true } },
    ]) {
      replay.calls.length = 0;
      await harness({ segments: [seg('r', ['Q'])], ctxExtra: extra }).run('r');
      expect(replay.calls[0]!.ctx['skipFinalSnapshot']).toBe(true);
    }
    replay.calls.length = 0;
    await harness({ segments: [seg('r', ['Q'])] }).run('r');
    expect(replay.calls[0]!.ctx['skipFinalSnapshot']).toBe(false);
  });

  it('refuses a secret region-lessly re-resolved across regions: the PRE-RUN reads feed the refusal', async () => {
    // The record was saved by the deploy being undone, which no longer reads
    // across regions; the replay restores values the pre-run read produced.
    const h = harness({
      segments: [
        seg('r', ['Q'], {
          previousCrossStackReads: {
            imports: [{ exportName: 'E', sourceStack: 'Producer', sourceRegion: 'us-west-2' }],
          } as never,
        }),
      ],
    });

    await h.run('r');

    expect(replay.calls[0]!.ctx['importedProducerRegions']).toEqual(['us-west-2']);
  });

  it('restores the pre-run cross-stack reads, and drops a read field the pre-run record lacked', async () => {
    const state = {
      ...childState(),
      imports: [{ exportName: 'NewE', sourceStack: 'P', sourceRegion: 'us-east-1' }],
      outputReads: [{ stackName: 'P', outputName: 'O', sourceRegion: 'us-east-1' }],
    } as unknown as StackState;
    const oldImports = [{ exportName: 'OldE', sourceStack: 'P', sourceRegion: 'us-east-1' }];
    const h = harness({
      state,
      segments: [seg('r', ['Q'], { previousCrossStackReads: { imports: oldImports } as never })],
    });

    await h.run('r');

    const saved = h.stateBackend.saveState.mock.calls.at(-1)![2] as StackState;
    expect(saved.imports).toEqual(oldImports);
    expect(saved).not.toHaveProperty('outputReads');
  });

  it('drops exportNames when the restored outputs came from a record without them', async () => {
    const h = harness({
      segments: [seg('r', ['Q'], { previousOutputs: { outputs: { QueueUrl: 'old' } } })],
    });

    await h.run('r');

    const saved = h.stateBackend.saveState.mock.calls.at(-1)![2] as StackState;
    expect(saved.outputs).toEqual({ QueueUrl: 'old' });
    expect(saved).not.toHaveProperty('exportNames');
  });

  it('publishes the RESTORED exports to the index', async () => {
    const h = harness({
      segments: [
        seg('r', ['Q'], {
          previousOutputs: { outputs: { QueueUrl: 'old', OldExport: 'old' }, exportNames: ['OldExport'] },
        }),
      ],
    });

    await h.run('r');

    const [name, region, published, record] = h.exportIndexStore.updateForStack.mock.calls[0]!;
    expect([name, region]).toEqual([CHILD, REGION]);
    expect(published).toEqual({ OldExport: 'old' });
    // go-to-k/cdkd#7831: the restored record, which judges the credential marker.
    expect(record).toMatchObject({ outputs: { QueueUrl: 'old', OldExport: 'old' } });
  });

  it('does NOT publish to the index when the child record could not be saved', async () => {
    const h = harness({
      segments: [seg('r', ['Q'], { previousOutputs: { outputs: { A: 'old' }, exportNames: [] } })],
    });
    h.stateBackend.saveState.mockRejectedValue(new Error('S3 down'));

    await h.run('r');

    expect(h.exportIndexStore.updateForStack).not.toHaveBeenCalled();
    expect(h.logger.warn).toHaveBeenCalledWith(expect.stringContaining('Failed to persist the state'));
  });

  it('persists the orphan a Retain rolled-back CREATE mints in the child', async () => {
    replay.orphanFor.add('Kept');
    const h = harness({ segments: [seg('r', ['Kept'])] });

    await h.run('r');

    const saved = h.stateBackend.saveState.mock.calls.at(-1)![2] as StackState;
    expect(saved.orphans?.map((o) => o.logicalId)).toEqual(['Kept']);
  });

  it.each([
    ['records it first, then saves', false],
    ['saves nothing over its row and refuses, keeping the journal', true],
  ])("an orphan displacing an earlier kept key's orphan: %s", async (_l, writeFails) => {
    replay.orphanFor.add('Kept');
    const earlier = {
      logicalId: 'Kept',
      orphanedAt: 1,
      state: { physicalId: 'AKIAEARLIEREXAMPLE', resourceType: 'AWS::IAM::AccessKey', properties: {} },
    };
    const h = harness({
      segments: [seg('r', ['Kept'])],
      state: { ...childState(), orphans: [earlier] } as StackState,
    });
    const retained = Object.assign(h.stateBackend, {
      loadRetainedRecord: vi.fn().mockResolvedValue(null),
      saveRetainedResources: writeFails
        ? vi.fn().mockRejectedValue(new Error('SlowDown'))
        : vi.fn().mockResolvedValue(undefined),
      ensureRetainedTombstone: vi.fn().mockResolvedValue(undefined),
    });
    const outcome = await h.run('r').then(
      () => 'ok',
      () => 'refused'
    );
    expect(outcome).toBe(writeFails ? 'refused' : 'ok');
    const dropping = h.stateBackend.saveState.mock.calls
      .map((c) => c[2] as StackState)
      .filter((st) => !(st.orphans ?? []).some((o) => o.state.physicalId === 'AKIAEARLIEREXAMPLE'));
    expect(dropping.length > 0).toBe(!writeFails);
    expect(retained.saveRetainedResources).toHaveBeenCalled();
  });

  it("a key a Retain arm keeps in the child's replay is written to the CHILD's retained.json", async () => {
    const h = harness({ segments: [seg('r', ['Kept'])] });
    const saveRetained = vi.fn().mockResolvedValue(undefined);
    Object.assign(h.stateBackend, {
      loadRetainedRecord: vi.fn().mockResolvedValue(null),
      saveRetainedResources: saveRetained,
      ensureRetainedTombstone: vi.fn().mockResolvedValue(undefined),
    });
    let noted: Promise<void> | undefined;
    replay.duringReplay = () => {
      noted = noteRetainedResource('AWS::IAM::AccessKey', 'Kept', 'AKIAKEPTEXAMPLE');
    };
    await h.run('r');
    await noted;
    expect(saveRetained.mock.calls.map((c) => [c[0], (c[2] as Array<{ physicalId: string }>).map((e) => e.physicalId)])).toEqual([
      [CHILD, ['AKIAKEPTEXAMPLE']],
    ]);
  });

  // go-to-k/cdkd#5064 phase 2: on a child with an instance id the orphan's
  // logical id retires, so a re-add asks for a new name; a legacy child retires nothing.
  it.each([
    ['3f2c1d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f', { Kept: 0 }],
    [undefined, undefined],
  ])('retires the minted orphan on a child with id %s: %j', async (stackInstanceId, retired) => {
    replay.orphanFor.add('Kept');
    const h = harness({
      segments: [seg('r', ['Kept'])],
      state: childState(undefined, stackInstanceId),
    });

    await h.run('r');

    const saved = h.stateBackend.saveState.mock.calls.at(-1)![2] as StackState;
    expect(saved.retiredNameGenerations).toEqual(retired);
  });

  // go-to-k/cdkd#5064: a CREATE the child's replay deletes retires its
  // generation, so a re-create asks for a new name; a legacy child retires nothing.
  it.each([
    ['3f2c1d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f', { Made: 2 }],
    [undefined, undefined],
  ])('retires a deleted CREATE on a child with id %s: %j', async (stackInstanceId, retired) => {
    replay.deletedCreateFor.set('Made', 2);
    const h = harness({
      segments: [seg('r', ['Made'])],
      state: childState(undefined, stackInstanceId),
    });

    await h.run('r');

    const saved = h.stateBackend.saveState.mock.calls.at(-1)![2] as StackState;
    expect(saved.retiredNameGenerations).toEqual(retired);
  });

  // go-to-k/cdkd#6374: a replacement's old resource, deferred to the cleanup
  // phase, is recorded in `supersededResources`; the child's revert re-adopts
  // it, so a record holds it again and its entry must leave every save. An
  // entry no record holds stays.
  describe('supersededResources after the child revert (go-to-k/cdkd#6374)', () => {
    const QUEUE = 'AWS::SQS::Queue';
    const entry = (logicalId: string, physicalId: string) => ({
      logicalId,
      supersededAt: 0,
      state: { physicalId, resourceType: QUEUE, properties: {} },
    });
    const withSuperseded = (entries: unknown[]): StackState =>
      ({
        ...childState({ Q: { physicalId: 'q-new', resourceType: QUEUE, properties: {} } }),
        supersededResources: entries,
      }) as StackState;

    it('drops the entry of the re-adopted old resource from every save', async () => {
      replay.recordFor.set('Q', { physicalId: 'q-old', resourceType: QUEUE, properties: {} });
      const h = harness({ segments: [seg('r', ['Q'])], state: withSuperseded([entry('Q', 'q-old')]) });

      await h.run('r');

      expect(h.stateBackend.saveState).toHaveBeenCalled();
      for (const call of h.stateBackend.saveState.mock.calls) {
        expect(call[2] as StackState).not.toHaveProperty('supersededResources');
      }
    });

    it('keeps an entry no record holds after the revert, beside the dropped one', async () => {
      replay.recordFor.set('Q', { physicalId: 'q-old', resourceType: QUEUE, properties: {} });
      const h = harness({
        segments: [seg('r', ['Q'])],
        state: withSuperseded([entry('Q', 'q-old'), entry('Other', 'other-old')]),
      });

      await h.run('r');

      const saved = h.stateBackend.saveState.mock.calls.at(-1)![2] as StackState;
      expect(saved.supersededResources).toEqual([entry('Other', 'other-old')]);
    });
  });

  // go-to-k/cdkd#6399: the child's revert can replay a segment a later deploy
  // followed, so the executor gets the state's superseded entries to judge a
  // `'deferred'` op's unanswered survivor read against.
  it("hands the replay the child state's supersededResources", async () => {
    const QUEUE = 'AWS::SQS::Queue';
    const entry = { logicalId: 'Q', supersededAt: 0, state: { physicalId: 'q-old', resourceType: QUEUE, properties: {} } };
    let seen: unknown;
    replay.duringReplay = (_run, ctx) => {
      seen = (ctx as { supersededResources?: unknown }).supersededResources;
    };
    const h = harness({
      segments: [seg('r', ['Q'])],
      state: {
        ...childState({ Q: { physicalId: 'q-new', resourceType: QUEUE, properties: {} } }),
        supersededResources: [entry],
      } as StackState,
    });
    await h.run('r');
    expect(seen).toEqual([entry]);
  });

  // go-to-k/cdkd#6621: every deferred bucket's holder, in EVERY segment, is
  // read before the first segment replays: a newer segment's revert may
  // write an older segment's old bucket.
  it('hands the first replay the holder of each deferred bucket in every segment', async () => {
    const BUCKET = 'AWS::S3::Bucket';
    const replacedSurvivorIdentity = vi.fn(async (physicalId: string) => ({
      kind: 'owned',
      identity: `us-west-2|${physicalId}`,
    }));
    const seenAtEachReplay: unknown[][] = [];
    replay.duringReplay = (_run, ctx) => {
      const map = (ctx as { survivorIdentities?: Map<string, unknown> }).survivorIdentities;
      seenAtEachReplay.push([...(map ?? new Map()).values()]);
    };
    const bucketOp = (logicalId: string, oldId: string) => ({
      logicalId,
      resourceType: BUCKET,
      changeType: 'UPDATE',
      physicalId: `${oldId}-new`,
      previousState: { physicalId: oldId, resourceType: BUCKET, properties: {} },
      oldResourceMaySurvive: 'deferred',
    });
    const h = harness({
      segments: [
        seg('r', [], { operations: [bucketOp('A', 'a-old')] as never }),
        seg('r', [], { operations: [bucketOp('B', 'b-old')] as never }),
      ],
      state: childState({
        A: { physicalId: 'a-old-new', resourceType: BUCKET, properties: {} },
        B: { physicalId: 'b-old-new', resourceType: BUCKET, properties: {} },
      }),
      ctxExtra: { providerRegistry: { getProvider: () => ({ replacedSurvivorIdentity }) } },
    });
    await h.run('r');
    expect(replacedSurvivorIdentity.mock.calls.map((c) => c[0]).sort()).toEqual(['a-old', 'b-old']);
    expect(replacedSurvivorIdentity).toHaveBeenCalledWith('a-old', BUCKET, { expectedRegion: REGION });
    expect(seenAtEachReplay[0]).toHaveLength(2);
    expect(seenAtEachReplay[0]).toEqual(
      expect.arrayContaining([
        { kind: 'owned', identity: 'us-west-2|a-old' },
        { kind: 'owned', identity: 'us-west-2|b-old' },
      ])
    );
  });

  it('REFUSES a child record whose region field disagrees with its key, before any replay', async () => {
    const h = harness({ segments: [seg('r', ['Q'])], divergentBodyRegion: 'eu-west-1' });

    await expect(h.run('r')).rejects.toThrow(/region field disagrees/);
    expect(replay.calls).toHaveLength(0);
  });

  it('retries a conflicting save once with the RE-READ record ETag when the record is its own write', async () => {
    const h = harness({ segments: [seg('r', ['Q'])] });
    h.stateBackend.readOwnStateWrite.mockResolvedValue({ kind: 'own', etag: 'e5' });
    h.stateBackend.saveState.mockRejectedValueOnce(new Error('412')).mockResolvedValue('e9');

    await h.run('r');

    const calls = h.stateBackend.saveState.mock.calls;
    expect(calls[0]![3]).toEqual({ expectedEtag: 'e1' });
    expect(calls[1]![3]).toEqual({ expectedEtag: 'e5' });
    // ...and the saves after it chain on the ETag the retry returned.
    expect(calls[2]![3]).toEqual({ expectedEtag: 'e9' });
    expect(h.logger.warn).not.toHaveBeenCalled();
    expect(h.scope.settled.has('Child')).toBe(true);
  });

  // go-to-k/cdkd#7523: a 412 whose record another process wrote is not
  // retried over; the row fails so the journal re-runs the revert.
  for (const [label, read] of [
    ['another process wrote the record', { kind: 'foreign' }],
    ['the record cannot be re-read', { kind: 'unreadable', error: new Error('SlowDown') }],
  ] as const) {
    it(`does not overwrite the child record when ${label}: no later save, the row fails`, async () => {
      const h = harness({ segments: [seg('r', ['Q', 'Ok'])] });
      h.stateBackend.readOwnStateWrite.mockResolvedValue(read);
      h.stateBackend.saveState.mockRejectedValueOnce(new Error('PreconditionFailed'));

      await expect(h.run('r')).rejects.toThrow(
        /Cannot record the revert of nested stack .*: Did not overwrite .*\. Its resources were reverted in AWS/
      );

      // Only the lost first attempt: neither the retry nor any later op's
      // save (nor the final one) wrote over the record.
      expect(h.stateBackend.saveState).toHaveBeenCalledTimes(1);
      expect(h.stateBackend.readOwnStateWrite).toHaveBeenCalledTimes(1);
      expect(h.scope.settled.has('Child')).toBe(false);
      expect(h.exportIndexStore.updateForStack).not.toHaveBeenCalled();
      expect(h.logger.warn).toHaveBeenCalledWith(expect.stringContaining('Failed to persist the state'));
      expect(h.lockManager.releaseLock).toHaveBeenCalled();
    });
  }

  it('saves the child state once more after the replay, BEFORE refusing a failed one', async () => {
    replay.failuresFor.add('Q');
    const h = harness({ segments: [seg('r', ['Q', 'Ok'])] });

    await expect(h.run('r')).rejects.toThrow(/failed to revert/);

    // One save per replayed op (the mock's `afterOp`), plus the final save.
    expect(h.stateBackend.saveState).toHaveBeenCalledTimes(3);
  });

  it('restores the snapshots of the oldest segment that CARRIES one, past a snapshot-less failure segment', async () => {
    const h = harness({
      segments: [
        // The child failed and rolled itself back first in this run...
        seg('r', [], { reason: 'auto-rollback-clean' }),
        // ...then a later attempt succeeded.
        seg('r', ['Q'], {
          previousOutputs: { outputs: { QueueUrl: 'pre-run' }, exportNames: [] },
          previousCrossStackReads: { imports: [] } as never,
        }),
      ],
    });

    await h.run('r');

    const saved = h.stateBackend.saveState.mock.calls.at(-1)![2] as StackState;
    expect(saved.outputs).toEqual({ QueueUrl: 'pre-run' });
    expect(saved.imports).toEqual([]);
  });

  it('the region refusal also reads the RECORD reads, not only the pre-run ones', async () => {
    const h = harness({
      state: {
        ...childState(),
        outputReads: [{ stackName: 'P', outputName: 'O', sourceRegion: 'eu-west-1' }],
      } as unknown as StackState,
      segments: [seg('r', ['Q'], { previousCrossStackReads: {} as never })],
    });

    await h.run('r');

    expect(replay.calls[0]!.ctx['importedProducerRegions']).toEqual(['eu-west-1']);
  });

  it("the region refusal reads the PARENT's regions, which the child's own reads never record (#4174)", async () => {
    const h = harness({
      segments: [seg('r', ['Q'], { previousCrossStackReads: {} as never })],
      inherited: { regions: ['us-west-2'], complete: true },
    });

    await h.run('r');

    expect(replay.calls[0]!.ctx['importedProducerRegions']).toEqual(['us-west-2']);
    expect(replay.calls[0]!.ctx['producerRegionsIncomplete']).toBe(false);
  });

  it("unions the child's own regions first with the parent's, deduplicated case-insensitively (#4174)", async () => {
    const h = harness({
      state: {
        ...childState(),
        outputReads: [{ stackName: 'P', outputName: 'O', sourceRegion: 'eu-west-1' }],
      } as unknown as StackState,
      segments: [seg('r', ['Q'], { previousCrossStackReads: {} as never })],
      inherited: { regions: ['EU-WEST-1', 'us-west-2'], complete: true },
    });

    await h.run('r');

    expect(replay.calls[0]!.ctx['importedProducerRegions']).toEqual(['eu-west-1', 'us-west-2']);
  });

  it("with NO parent evidence the replay is marked incomplete, whatever the child's own reads say (#4174)", async () => {
    const h = harness({
      state: {
        ...childState(),
        outputReads: [{ stackName: 'P', outputName: 'O', sourceRegion: 'eu-west-1' }],
      } as unknown as StackState,
      segments: [seg('r', ['Q'], { previousCrossStackReads: {} as never })],
    });

    await h.run('r');

    expect(replay.calls[0]!.ctx['importedProducerRegions']).toEqual(['eu-west-1']);
    expect(replay.calls[0]!.ctx['producerRegionsIncomplete']).toBe(true);
  });

  it('INCOMPLETE parent evidence stays incomplete in the child (#4174)', async () => {
    const h = harness({
      segments: [seg('r', ['Q'])],
      inherited: { regions: [], complete: false },
    });

    await h.run('r');

    expect(replay.calls[0]!.ctx['producerRegionsIncomplete']).toBe(true);
  });

  it('the region refusal also reads the RECORD imports', async () => {
    const h = harness({
      state: {
        ...childState(),
        imports: [{ exportName: 'E', sourceStack: 'P', sourceRegion: 'ap-northeast-1' }],
      } as unknown as StackState,
      segments: [seg('r', ['Q'], { previousCrossStackReads: {} as never })],
    });

    await h.run('r');

    expect(replay.calls[0]!.ctx['importedProducerRegions']).toEqual(['ap-northeast-1']);
  });

  it('drops an imports field the pre-run record lacked', async () => {
    const h = harness({
      state: {
        ...childState(),
        imports: [{ exportName: 'NewE', sourceStack: 'P', sourceRegion: 'us-east-1' }],
      } as unknown as StackState,
      segments: [seg('r', ['Q'], { previousCrossStackReads: {} as never })],
    });

    await h.run('r');

    expect(h.stateBackend.saveState.mock.calls.at(-1)![2]).not.toHaveProperty('imports');
  });

  it('drops skippedOutputs from the saved record', async () => {
    const h = harness({
      state: { ...childState(), skippedOutputs: { X: 'digest' } } as unknown as StackState,
      segments: [seg('r', ['Q'])],
    });

    await h.run('r');

    expect(h.stateBackend.saveState.mock.calls.at(-1)![2]).not.toHaveProperty('skippedOutputs');
  });

  it('a lock release failure only warns', async () => {
    const h = harness({ segments: [seg('r', ['Q'])] });
    h.lockManager.releaseLock.mockRejectedValue(new Error('gone'));

    await expect(h.run('r')).resolves.toEqual({ warnings: 0 });
    expect(h.logger.warn).toHaveBeenCalledWith(expect.stringContaining('Failed to release the lock'));
  });

  it('a COMPLETED replay registers the row as settled, with the grandchildren its replay completed', async () => {
    const h = harness({ segments: [seg('r', ['Q'])] });
    // What a grandchild revert inside the child's replay does.
    replay.duringReplay = (inner) => void inner.settled.set('Grand', new Map());

    await expect(h.run('r')).resolves.toEqual({ warnings: 0 });

    expect([...h.scope.settled.keys()]).toEqual(['Child']);
    expect([...h.scope.settled.get('Child')!.keys()]).toEqual(['Grand']);
    expect(h.scope.warnings).toBe(0);
  });

  it('a replay that SKIPPED an op returns the count, adds it to the scope and does NOT settle the row', async () => {
    replay.warningsFor.add('Q');
    const h = harness({ segments: [seg('r', ['Q'])] });

    await expect(h.run('r')).resolves.toEqual({ warnings: 1 });

    expect(h.scope.settled.size).toBe(0);
    expect(h.scope.warnings).toBe(1);
  });

  it('a grandchild skip inside the child replay counts toward the child', async () => {
    const h = harness({ segments: [seg('r', ['Q'])] });
    replay.duringReplay = (inner) => {
      inner.warnings += 2;
    };

    await expect(h.run('r')).resolves.toEqual({ warnings: 2 });
    expect(h.scope.settled.size).toBe(0);
  });

  it('a replay that FAILED restores neither outputs nor reads, and publishes nothing', async () => {
    replay.failuresFor.add('Q');
    const h = harness({
      segments: [
        seg('r', ['Q'], {
          previousOutputs: { outputs: { QueueUrl: 'pre-run' }, exportNames: ['OldExport'] },
          previousCrossStackReads: { imports: [] } as never,
        }),
      ],
    });

    await expect(h.run('r')).rejects.toThrow(/failed to revert/);

    for (const call of h.stateBackend.saveState.mock.calls) {
      const saved = call[2] as StackState;
      expect(saved.outputs).toEqual({ QueueUrl: 'new-url' });
      expect(saved.exportNames).toEqual(['NewExport']);
    }
    expect(h.exportIndexStore.updateForStack).not.toHaveBeenCalled();
    expect(h.scope.settled.size).toBe(0);
  });

  it('the per-op saves during the replay carry the CURRENT outputs; only the final save restores', async () => {
    const h = harness({
      segments: [seg('r', ['Q'], { previousOutputs: { outputs: { QueueUrl: 'pre-run' } } })],
    });

    await h.run('r');

    const outputs = h.stateBackend.saveState.mock.calls.map(
      (c) => (c[2] as StackState).outputs
    );
    expect(outputs).toEqual([{ QueueUrl: 'new-url' }, { QueueUrl: 'pre-run' }]);
  });

  it('reports ops the replay skipped with a warning', async () => {
    replay.warningsFor.add('Q');
    const h = harness({ segments: [seg('r', ['Q'])] });

    await h.run('r');

    expect(h.logger.warn).toHaveBeenCalledWith(expect.stringContaining('1 operation(s) were skipped'));
  });
});

describe('recordChildTemplateDependencies (go-to-k/cdkd#6314)', () => {
  const args = (runId: string | undefined, segments: RollbackJournalSegment[]) => ({
    stateBackend: { saveState: vi.fn().mockResolvedValue('e2') },
    child: CHILD,
    region: REGION,
    state: childState({ A: { resourceType: 'T', physicalId: 'a' }, B: { resourceType: 'T', physicalId: 'b' } }),
    etag: 'e1',
    segments,
    runId,
    logger: { debug: vi.fn(), warn: vi.fn() },
  });

  it('writes the newest run segment lists over the etag', async () => {
    const a = args('run-1', [seg('run-1', [], { templateDependencies: { A: ['B'] } })]);
    await recordChildTemplateDependencies(a);
    expect(a.stateBackend.saveState).toHaveBeenCalledOnce();
    expect(a.stateBackend.saveState.mock.calls[0]![3]).toEqual({ expectedEtag: 'e1' });
  });

  it('a deploy with no run id writes nothing, even over a run-less segment', async () => {
    const a = args(undefined, [seg(undefined, [], { templateDependencies: { A: ['B'] } })]);
    await recordChildTemplateDependencies(a);
    expect(a.stateBackend.saveState).not.toHaveBeenCalled();
  });
});

describe('revertNestedChildFromJournal puts back condition verdicts (#9538)', () => {
  const v = (verdict: boolean, fingerprint: string) => ({ verdict, fingerprint });
  const saved = (h: ReturnType<typeof harness>) =>
    (h.stateBackend.saveState.mock.calls.at(-1)![2] as StackState).conditionVerdicts;

  it('restores the earlier verdicts on a clean revert', async () => {
    const h = harness({
      state: { ...childState(), conditionVerdicts: { A: v(true, 'f2') } },
      segments: [seg('r1', ['Q'], { previousOutputs: { outputs: {} }, previousConditionVerdicts: { A: v(false, 'f1') } })],
    });
    await h.run('r1');
    expect(saved(h)).toEqual({ A: v(false, 'f1') });
  });

  it("keeps the run's verdicts when the revert was not clean", async () => {
    replay.warningsFor.add('Q');
    const h = harness({
      state: { ...childState(), conditionVerdicts: { A: v(true, 'f2') } },
      segments: [seg('r1', ['Q'], { previousOutputs: { outputs: {} }, previousConditionVerdicts: { A: v(false, 'f1') } })],
    });
    await h.run('r1').catch(() => undefined);
    expect(saved(h)).toEqual({ A: v(true, 'f2') });
  });
});

describe('nestedPendingSnapshot / revertedNestedRowIds (#3754)', () => {
  it('copies outputs, exportNames, imports, outputReads, nestedStackTags and conditionVerdicts — and only what the record holds', () => {
    const state = {
      outputs: { A: 1 },
      exportNames: ['E'],
      imports: [{ exportName: 'I' }],
    } as unknown as StackState;
    const snap = nestedPendingSnapshot(state, () => false);
    expect(snap).toEqual({
      previousOutputs: { outputs: { A: 1 }, exportNames: ['E'] },
      previousCrossStackReads: { imports: [{ exportName: 'I' }] },
      previousNestedStackTags: {},
      previousConditionVerdicts: {},
    });
    (state.outputs as Record<string, unknown>)['A'] = 2;
    expect(snap.previousOutputs!.outputs['A']).toBe(1);
  });

  // go-to-k/cdkd#4043 Phase C: an alias an older binary published that this
  // deploy's export-name verdict refuses is not snapshotted, key or export,
  // so a revert of the child cannot re-persist and republish it.
  it('leaves out an export name the verdict refuses, key and export alike', () => {
    const state = {
      outputs: { Out: 'v', 'alias-hunter2-x': 'v', Kept: 'k' },
      exportNames: ['alias-hunter2-x', 'Kept'],
    } as unknown as StackState;
    const asked: string[] = [];
    const snap = nestedPendingSnapshot(state, (name) => {
      asked.push(name);
      return name.includes('hunter2');
    });
    expect(asked.sort()).toEqual(['Kept', 'alias-hunter2-x']);
    expect(snap.previousOutputs).toEqual({
      outputs: { Out: 'v', Kept: 'k' },
      exportNames: ['Kept'],
    });
  });

  it('a legacy record with no exportNames: every key is an export the verdict reads', () => {
    const state = { outputs: { A: 1, 'n-hunter2': 2 } } as unknown as StackState;
    const snap = nestedPendingSnapshot(state, (name) => name.includes('hunter2'));
    expect(snap.previousOutputs).toEqual({ outputs: { A: 1 } });
  });

  it('names only the nested-stack UPDATE rows', () => {
    expect(
      revertedNestedRowIds([
        { logicalId: 'Up', resourceType: 'AWS::CloudFormation::Stack', changeType: 'UPDATE' },
        { logicalId: 'New', resourceType: 'AWS::CloudFormation::Stack', changeType: 'CREATE' },
        { logicalId: 'Q', resourceType: 'AWS::SQS::Queue', changeType: 'UPDATE' },
      ])
    ).toEqual(['Up']);
  });
});

describe('dropNestedChildJournals — the root sweep (#3754)', () => {
  function tree() {
    const states: Record<string, unknown> = {
      'Root~Child': {
        state: {
          resources: {
            Grand: { resourceType: 'AWS::CloudFormation::Stack' },
            Leaf: { resourceType: 'AWS::SQS::Queue' },
          },
        },
      },
      'Root~Child~Grand': { state: { resources: {} } },
    };
    const order: string[] = [];
    const stateBackend = {
      getState: vi.fn(async (name: string) => states[name] ?? null),
      loadRollbackJournal: vi.fn(async () => {
        throw new Error('the sweep must not parse the journal');
      }),
      deleteRollbackJournal: vi.fn(async (name: string) => {
        order.push(`delete ${name}`);
      }),
    };
    const logger = { debug: vi.fn(), warn: vi.fn() };
    const resources = {
      Child: { resourceType: 'AWS::CloudFormation::Stack' },
      NotNested: { resourceType: 'AWS::SQS::Queue' },
    };
    const lockManager = {
      acquireLockWithRetry: vi.fn(async (name: string) => {
        order.push(`lock ${name}`);
        return true;
      }),
      releaseLock: vi.fn(async (name: string) => {
        order.push(`unlock ${name}`);
      }),
    };
    return { stateBackend, logger, resources, order, lockManager };
  }

  const sweep = (t: ReturnType<typeof tree>, resources: unknown = t.resources) =>
    dropNestedChildJournals({
      stateBackend: t.stateBackend as never,
      lockManager: t.lockManager as never,
      parentStackName: 'Root',
      region: REGION,
      resources: resources as never,
      logger: t.logger,
    });

  it('deletes every descendant journal depth-first, WITHOUT parsing it first', async () => {
    const t = tree();

    await sweep(t);

    // A journal that no longer parses is deleted too, with its version purge,
    // each under its OWN stack's lock (a direct child rollback holds only it).
    expect(t.order).toEqual([
      'lock Root~Child~Grand',
      'delete Root~Child~Grand',
      'unlock Root~Child~Grand',
      'lock Root~Child',
      'delete Root~Child',
      'unlock Root~Child',
    ]);
    expect(t.stateBackend.loadRollbackJournal).not.toHaveBeenCalled();
    expect(t.logger.warn).not.toHaveBeenCalled();
  });

  it('an unreadable child state still gets that child OWN journal deleted, and the walk carries on', async () => {
    const t = tree();
    t.stateBackend.getState.mockRejectedValueOnce(new Error('unparseable state.json'));

    await expect(
      sweep(t, { ...t.resources, Second: { resourceType: 'AWS::CloudFormation::Stack' } })
    ).resolves.toBeUndefined();

    expect(t.logger.warn).toHaveBeenCalledOnce();
    expect(t.order.filter((e) => e.startsWith('delete'))).toEqual([
      'delete Root~Child',
      'delete Root~Second',
    ]);
  });

  // go-to-k/cdkd#4600: the root's success acts on each child's journaled
  // proven orphans first, under the child's lock, and keeps a journal still
  // holding one.
  it('runs beforeDelete under the child lock with its record; false keeps that journal', async () => {
    const t = tree();
    const seen: Array<[string, unknown]> = [];
    const beforeDelete = vi.fn(async (child: string, state: StackState | undefined) => {
      t.order.push(`settle ${child}`);
      seen.push([child, state?.resources]);
      return child !== 'Root~Child';
    });

    await dropNestedChildJournals({
      stateBackend: t.stateBackend as never,
      lockManager: t.lockManager as never,
      parentStackName: 'Root',
      region: REGION,
      resources: t.resources as never,
      logger: t.logger,
      beforeDelete,
    });

    expect(t.order).toEqual([
      'lock Root~Child~Grand',
      'settle Root~Child~Grand',
      'delete Root~Child~Grand',
      'unlock Root~Child~Grand',
      'lock Root~Child',
      'settle Root~Child',
      'unlock Root~Child',
    ]);
    expect(seen).toEqual([
      ['Root~Child~Grand', {}],
      ['Root~Child', { Grand: { resourceType: 'AWS::CloudFormation::Stack' }, Leaf: { resourceType: 'AWS::SQS::Queue' } }],
    ]);
    expect(t.logger.warn).not.toHaveBeenCalled();
  });

  it('hands beforeDelete the record re-read under the child lock, not the walk snapshot', async () => {
    const t = tree();
    const fresh = {
      state: { resources: { Imported: { resourceType: 'AWS::Kinesis::Stream' } } },
      etag: 'fresh-etag',
    };
    let locked = false;
    t.lockManager.acquireLockWithRetry.mockImplementation(async () => {
      locked = true;
      return true;
    });
    t.lockManager.releaseLock.mockImplementation(async () => {
      locked = false;
    });
    const base = t.stateBackend.getState.getMockImplementation()!;
    t.stateBackend.getState.mockImplementation(async (name: string) =>
      name === 'Root~Child' && locked ? fresh : base(name)
    );
    const beforeDelete = vi.fn(async () => true);

    await dropNestedChildJournals({
      stateBackend: t.stateBackend as never,
      lockManager: t.lockManager as never,
      parentStackName: 'Root',
      region: REGION,
      resources: t.resources as never,
      logger: t.logger,
      beforeDelete,
    });

    // go-to-k/cdkd#6314: with the etag of that read, for a save under the lock.
    expect(beforeDelete).toHaveBeenCalledWith('Root~Child', fresh.state, 'fresh-etag');
  });

  it.each([
    ['a non-object resources bag', { state: { resources: 'abc' } }],
    ['a record naming another stack', { state: { stackName: 'Root', resources: {} } }],
  ])('hands beforeDelete no record for %s', async (_what, body) => {
    const t = tree();
    const base = t.stateBackend.getState.getMockImplementation()!;
    t.stateBackend.getState.mockImplementation(async (name: string) =>
      name === 'Root~Child' ? body : base(name)
    );
    const beforeDelete = vi.fn(async () => true);

    await dropNestedChildJournals({
      stateBackend: t.stateBackend as never,
      lockManager: t.lockManager as never,
      parentStackName: 'Root',
      region: REGION,
      resources: t.resources as never,
      logger: t.logger,
      beforeDelete,
    });

    expect(beforeDelete).toHaveBeenCalledWith('Root~Child', undefined, undefined);
  });

  it('hands beforeDelete no record when the child state cannot be read', async () => {
    const t = tree();
    const base = t.stateBackend.getState.getMockImplementation()!;
    t.stateBackend.getState.mockImplementation(async (name: string) => {
      if (name === 'Root~Child') throw new Error('unparseable state.json');
      return base(name);
    });
    const beforeDelete = vi.fn(async () => true);

    await dropNestedChildJournals({
      stateBackend: t.stateBackend as never,
      lockManager: t.lockManager as never,
      parentStackName: 'Root',
      region: REGION,
      resources: t.resources as never,
      logger: t.logger,
      beforeDelete,
    });

    expect(beforeDelete).toHaveBeenCalledWith('Root~Child', undefined, undefined);
  });

  // The backend REPORTS a failed DeleteObject as `false` (#4402): that is a
  // failed delete too.
  it('a journal delete that reports false runs onDeleteFailed and logs no deletion', async () => {
    const t = tree();
    // The tree's double resolves `void`; the real backend's type is `boolean`.
    (t.stateBackend.deleteRollbackJournal as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      async (name: string) => {
        t.order.push(`delete ${name}`);
        return name === 'Root~Child' ? false : true;
      }
    );
    const onDeleteFailed = vi.fn(async () => undefined);

    await dropNestedChildJournals({
      stateBackend: t.stateBackend as never,
      lockManager: t.lockManager as never,
      parentStackName: 'Root',
      region: REGION,
      resources: t.resources as never,
      logger: t.logger,
      beforeDelete: async () => true,
      onDeleteFailed,
    });

    expect(onDeleteFailed.mock.calls).toEqual([['Root~Child']]);
    const debug = t.logger.debug.mock.calls.map((c) => String(c[0]));
    expect(debug).not.toContain('Deleted the rollback journal of nested stack Root~Child');
    expect(debug).toContain('Deleted the rollback journal of nested stack Root~Child~Grand');
  });

  it('a failed delete warns and carries on', async () => {
    const t = tree();
    t.stateBackend.deleteRollbackJournal.mockRejectedValueOnce(new Error('AccessDenied'));

    await sweep(t);

    expect(t.logger.warn).toHaveBeenCalledOnce();
    expect(t.stateBackend.deleteRollbackJournal).toHaveBeenCalledTimes(2);
  });

  it('does not recurse into a record whose body names ANOTHER stack', async () => {
    // A backend answering every key with the parent's own record (a planted
    // state, or a test double) would otherwise walk `Root~Child~Child~...`
    // until the heap ran out.
    const t = tree();
    t.stateBackend.getState.mockResolvedValue({
      state: { stackName: 'Root', resources: { Child: { resourceType: 'AWS::CloudFormation::Stack' } } },
    } as never);

    await sweep(t);

    expect(t.stateBackend.getState).toHaveBeenCalledOnce();
    expect(t.order.filter((e) => e.startsWith('delete'))).toEqual(['delete Root~Child']);
  });

  it('a child lock that cannot be taken leaves that journal for the next sweep', async () => {
    const t = tree();
    t.lockManager.acquireLockWithRetry.mockImplementation(async (name: string) => {
      if (name === 'Root~Child') throw new Error('locked by a direct rollback');
      return true;
    });

    await sweep(t);

    expect(t.order).toContain('delete Root~Child~Grand');
    expect(t.order).not.toContain('delete Root~Child');
    expect(t.logger.warn).toHaveBeenCalledOnce();
  });

  it('stops at the depth bound when every level names itself as the child', async () => {
    const t = tree();
    t.stateBackend.getState.mockImplementation(async (name: string) => ({
      state: { stackName: name, resources: { Child: { resourceType: 'AWS::CloudFormation::Stack' } } },
    }));

    await sweep(t);

    expect(t.stateBackend.getState).toHaveBeenCalledTimes(32);
    expect(t.logger.warn).toHaveBeenCalledWith(expect.stringContaining('deeper than 32 levels'));
  });
});

describe('dropSettledNestedJournals — after a settled rollback (#3754)', () => {
  function backend(journals: Record<string, RollbackJournalSegment[]>) {
    const kept: Record<string, RollbackJournalSegment[]> = {};
    const locks: string[] = [];
    const stateBackend = {
      dropRollbackJournalSegments: vi.fn(
        async (name: string, _region: string, drop: (s: RollbackJournalSegment) => boolean) => {
          const all = journals[name] ?? [];
          kept[name] = all.filter((s) => !drop(s));
          return all.length - kept[name].length;
        }
      ),
    };
    const lockManager = {
      acquireLockWithRetry: vi.fn(async (name: string) => {
        locks.push(name);
        return true;
      }),
      releaseLock: vi.fn(async () => undefined),
    };
    return { stateBackend, lockManager, kept, locks, logger: { debug: vi.fn(), warn: vi.fn() } };
  }

  const tree = (entries: Array<[string, SettledNestedRows?]>): SettledNestedRows =>
    new Map(entries.map(([id, below]) => [id, below ?? new Map()]));

  const settle = (
    b: ReturnType<typeof backend>,
    settled: SettledNestedRows,
    opts: { runId: string | undefined } = { runId: 'r' }
  ) =>
    dropSettledNestedJournals({
      stateBackend: b.stateBackend as never,
      lockManager: b.lockManager as never,
      parentStackName: 'Root',
      region: REGION,
      settled,
      runId: opts.runId,
      logger: b.logger,
    });

  it('drops the PENDING segments of the run, and keeps the child own failure segment of the same run', async () => {
    const b = backend({
      'Root~Child': [
        seg('r', ['Q']),
        seg('r', ['Q'], { reason: 'no-rollback-failure' }),
        seg('older', ['Q']),
      ],
    });

    await settle(b, tree([['Child']]));

    expect(b.kept['Root~Child']!.map((s) => [s.runId, s.reason])).toEqual([
      ['r', 'no-rollback-failure'],
      ['older', 'nested-pending-parent'],
    ]);
    // Under the child's own lock.
    expect(b.locks).toEqual(['Root~Child']);
  });

  it('touches nothing when no child replay completed', async () => {
    const b = backend({ 'Root~Failed': [seg('r', [], { reason: 'auto-rollback-clean' })] });

    await settle(b, tree([]));

    expect(b.stateBackend.dropRollbackJournalSegments).not.toHaveBeenCalled();
  });

  it('recurses ONLY into the grandchildren the child replay completed, deepest first', async () => {
    const b = backend({
      'Root~Child': [seg('r', [])],
      'Root~Child~Grand': [seg('r', ['X'])],
      'Root~Child~Skipped': [seg('r', ['Y'])],
    });

    await settle(b, tree([['Child', tree([['Grand']])]]));

    expect(b.kept['Root~Child~Grand']).toEqual([]);
    expect(b.kept['Root~Child']).toEqual([]);
    // `Skipped` is a nested row the child replay did NOT complete.
    expect(b.stateBackend.dropRollbackJournalSegments.mock.calls.map((c) => c[0])).toEqual([
      'Root~Child~Grand',
      'Root~Child',
    ]);
  });

  it('a runId-less run drops nothing', async () => {
    const b = backend({ 'Root~Child': [seg(undefined, ['Q'])] });

    await settle(b, tree([['Child']]), { runId: undefined });

    expect(b.stateBackend.dropRollbackJournalSegments).not.toHaveBeenCalled();
  });

  it('a backend failure warns and carries on', async () => {
    const b = backend({ 'Root~B': [seg('r', ['Q'])] });
    b.stateBackend.dropRollbackJournalSegments.mockRejectedValueOnce(new Error('throttled'));

    await settle(b, tree([['A'], ['B']]));

    expect(b.logger.warn).toHaveBeenCalledOnce();
    expect(b.kept['Root~B']).toEqual([]);
  });
});

/**
 * go-to-k/cdkd#3909: the child's malformed-record refusals print their
 * pasteable commands with the same account fields `NestedStackProvider.delete`
 * hands its child refusal — `ctx.stateBucket` plus `ctx.destroyOptions`'
 * profile and prefix. One case per call site, and the context-less control.
 */
describe('revertNestedChildFromJournal qualifies its malformed-record refusals (go-to-k/cdkd#3909)', () => {
  const FLAGS = '--profile prod --state-bucket b --state-prefix team-a';
  // `~` is not bare-safe, so the child name prints shell-quoted.
  const INSPECT = `cdkd state show '${CHILD}' --stack-region ${REGION} --json`;
  const withOptions = { destroyOptions: { profile: 'prod', statePrefix: 'team-a' } };

  for (const [site, state] of [
    ['the resources map', { ...childState(), resources: null }],
    ['the orphans container', { ...childState(), orphans: 'abc' }],
    ['an orphan row', { ...childState(), orphans: [null] }],
  ] as const) {
    it(`${site}: the inspect command carries the run account`, async () => {
      const h = harness({ state: state as unknown as StackState, segments: [seg('r', ['Q'])], ctxExtra: withOptions });
      const err = (await h.run('r').catch((e: unknown) => e)) as Error;
      expect(err.message).toContain(`${INSPECT} ${FLAGS}`);
      expect(replay.calls).toHaveLength(0);
    });

    it(`${site}: CONTROL — a context with no destroyOptions carries the bucket alone`, async () => {
      const h = harness({ state: state as unknown as StackState, segments: [seg('r', ['Q'])] });
      const err = (await h.run('r').catch((e: unknown) => e)) as Error;
      expect(err.message).toContain(`${INSPECT} --state-bucket b`);
      expect(err.message).not.toContain('--profile');
      expect(err.message).not.toContain('--state-prefix');
    });
  }
});

describe("a nested child's revert masks a secret-derived name (go-to-k/cdkd#3869)", () => {
  const REF = '{{resolve:secretsmanager:team:SecretString:queue::}}';
  const NAME = 'team-secret-queue';
  const URL = `https://sqs.us-east-1.amazonaws.com/123456789012/${NAME}`;

  it.each([
    ['a queue the child names by its reference', REF, false],
    ['negative control, a literal name', NAME, true],
  ])("on the child replay's lines and events: %s", async (_l, queueName, shown) => {
    const recorded: Array<{ reason?: string }> = [];
    const h = harness({
      state: childState({
        Q: {
          physicalId: URL,
          resourceType: 'AWS::SQS::Queue',
          properties: { QueueName: queueName },
          attributes: {},
          dependencies: [],
        },
      }),
      segments: [
        seg('run-1', [], {
          operations: [
            {
              logicalId: 'Q',
              resourceType: 'AWS::SQS::Queue',
              changeType: 'CREATE',
              physicalId: URL,
              properties: { QueueName: queueName },
            },
          ] as RollbackJournalSegment['operations'],
        }),
      ],
      ctxExtra: { options: { eventRecorder: { record: (e: { reason?: string }) => recorded.push(e) } } },
    });
    let line: string | undefined;
    replay.duringReplay = (_inner, ctx) => {
      const raw = `Deleting SQS queue Q: ${URL}`;
      line = currentLogLineMasker()?.(raw) ?? raw;
      (ctx as { recordEvent: (e: { eventType: string; reason: string }) => void }).recordEvent({
        eventType: 'ROLLBACK_RESOURCE_SKIPPED',
        reason: `could not confirm ${URL}`,
      });
    };
    await h.run('run-1');
    // Premise: the child replay ran with its op.
    expect(replay.calls.map((c) => c.ops)).toEqual([['Q']]);
    expect(line).toContain('Deleting SQS queue Q: ');
    expect(line!.includes(NAME)).toBe(shown);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.reason).toContain('could not confirm ');
    expect(recorded[0]!.reason!.includes(NAME)).toBe(shown);
  });

  it.each([
    ['a user the child names by its reference', REF, false],
    ['negative control, a literal name', NAME, true],
  ])("on a child op's line naming a record it READ: %s", async (_l, userName, shown) => {
    const h = harness({
      state: childState({
        User: {
          physicalId: NAME,
          resourceType: 'AWS::IAM::User',
          properties: { UserName: userName },
          attributes: {},
          dependencies: [],
        },
        Key: {
          physicalId: 'AKIAEXAMPLEKEY',
          resourceType: 'AWS::IAM::AccessKey',
          properties: { UserName: NAME },
          attributes: {},
          dependencies: ['User'],
        },
      }),
      segments: [
        seg('run-1', [], {
          operations: [
            {
              logicalId: 'Key',
              resourceType: 'AWS::IAM::AccessKey',
              changeType: 'CREATE',
              physicalId: 'AKIAEXAMPLEKEY',
              properties: { UserName: NAME },
            },
          ] as RollbackJournalSegment['operations'],
        }),
      ],
    });
    let line: string | undefined;
    replay.duringReplay = () => {
      const raw = `Deleting access key AKIAEXAMPLEKEY of user ${NAME}`;
      line = currentLogLineMasker()?.(raw) ?? raw;
    };
    await h.run('run-1');
    // Premise: the child replay ran with the key's op.
    expect(replay.calls.map((c) => c.ops)).toEqual([['Key']]);
    expect(line!.includes(NAME)).toBe(shown);
  });
});
