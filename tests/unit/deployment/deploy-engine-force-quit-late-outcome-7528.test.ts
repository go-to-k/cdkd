/**
 * go-to-k/cdkd#7528: an operation a force-quit's flush caught in flight that
 * settles WHILE the flush's journal write runs (a create failing with its
 * provider's mark, a create completing) must still leave its resource in the
 * run's one journal segment, with its physical id. Driven through
 * `DeployEngine.deploy` against an in-memory journal; plus
 * `journaledFailedOperations` in isolation for a deadline-failed create whose
 * provider report the engine has not settled yet.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { startForceQuitFlushes } from '../../../src/deployment/force-quit-journal.js';
import { markCreatedBeforeFailure } from '../../../src/provisioning/auxiliary-failure.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState, StackState } from '../../../src/types/state.js';
import type { RollbackJournalSegment } from '../../../src/types/rollback-journal.js';
import type { FailedOperation } from '../../../src/deployment/rollback-executor.js';

vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('./_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);

const log = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('../../../src/utils/logger.js', () => {
  const l = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: (...args: unknown[]) => log.warn(...args),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => l,
  };
  return { getLogger: () => l };
});

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  IntrinsicFunctionResolver: vi.fn(() => ({
    getPhysicalIdFallbackCount: vi.fn().mockReturnValue(0),
    resetPhysicalIdFallbackCount: vi.fn(),
    resolve: vi.fn().mockImplementation((props: unknown) => Promise.resolve(props)),
    resolveParameters: vi.fn().mockReturnValue({}),
    evaluateConditions: vi.fn().mockResolvedValue({}),
  })),
}));

vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: { isSupportedResourceType: vi.fn(() => true) },
}));

const TYPE = 'AWS::AppSync::Resolver';
const STACK = 'force-quit-late-outcome-test';
const FAST = 'Fast';
const SLOW = 'Slow';

const old: ResourceState = {
  physicalId: 'phys-old',
  resourceType: TYPE,
  properties: {},
  attributes: {},
  dependencies: [],
  provisionedBy: 'sdk',
};

/** What SLOW's create call does once the flush's journal write is under way. */
type LateOutcome = 'marked-failure' | 'completes' | 'accepted' | 'none';

describe('force-quit: an op settling during the flush journal write (go-to-k/cdkd#7528)', () => {
  let segments: RollbackJournalSegment[];
  let setFailed: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    void startForceQuitFlushes().done;
    segments = [];
  });

  function buildEngine(
    late: LateOutcome,
    opts: { amendFails?: boolean } = {}
  ): { engine: DeployEngine; slowCalled: () => boolean; endSlow: () => void } {
    let settleSlow: { resolve: (v: unknown) => void; reject: (e: unknown) => void } | undefined;
    const provider = {
      create: vi.fn().mockImplementation((logicalId: string) => {
        if (logicalId !== SLOW) {
          return Promise.resolve({ physicalId: `phys-${logicalId}`, attributes: {} });
        }
        return new Promise((resolve, reject) => (settleSlow = { resolve, reject }));
      }),
      update: vi.fn(() => new Promise((resolve, reject) => (settleSlow = { resolve, reject }))),
      delete: vi.fn().mockResolvedValue(undefined),
    };
    const currentState: StackState = {
      version: 8,
      stackName: STACK,
      region: 'us-east-1',
      resources: late === 'accepted' ? { [SLOW]: old } : {},
      outputs: {},
      lastModified: Date.now(),
    };
    // The journal object: an append is one read and one write, so the
    // segment lands only once the write completes. SLOW settles meanwhile.
    const appendRollbackJournalSegment = vi.fn(
      async (_s: string, _r: string, segment: RollbackJournalSegment) => {
        if (late === 'marked-failure') {
          settleSlow?.reject(
            markCreatedBeforeFailure(new Error('post-create step failed'), SLOW, TYPE, 'phys-marked')
          );
        } else if (late === 'completes') {
          settleSlow?.resolve({ physicalId: 'phys-late', attributes: {} });
        } else if (late === 'accepted') {
          engine.replacementRun.sentIfCutOff.add(SLOW);
        }
        await new Promise((r) => setTimeout(r, 5));
        segments.push(JSON.parse(JSON.stringify(segment)));
      }
    );
    setFailed = vi.fn(
      async (
        _s: string,
        _r: string,
        ops: FailedOperation[],
        match?: (segment: RollbackJournalSegment) => boolean
      ) => {
        if (opts.amendFails) throw new Error('AccessDenied');
        const newest = segments.at(-1);
        if (!newest || (match && !match(newest))) throw new Error('not the expected segment');
        newest.failedOperations = JSON.parse(JSON.stringify(ops));
      }
    );
    const changes = new Map<string, ResourceChange>(
      [FAST, SLOW].map((id) => [
        id,
        {
          logicalId: id,
          changeType: late === 'accepted' && id === SLOW ? 'UPDATE' : 'CREATE',
          resourceType: TYPE,
          currentProperties: {},
          desiredProperties: { Name: 'n' },
          propertyChanges: [
            { path: 'Name', oldValue: undefined, newValue: 'n', requiresReplacement: false },
          ],
        } as unknown as ResourceChange,
      ])
    );
    const engine: DeployEngine = new DeployEngine(
      {
        getState: vi.fn().mockResolvedValue({ state: currentState, etag: 'e0' }),
        saveState: vi.fn().mockResolvedValue('etag'),
        stackInstanceIdForFirstWrite: vi
          .fn()
          .mockResolvedValue('00000000-0000-4000-8000-000000000000'),
        listStacks: vi.fn().mockResolvedValue([]),
        appendRollbackJournalSegment,
        setRollbackJournalFailedOperations: setFailed,
        deleteRollbackJournal: vi.fn().mockResolvedValue(undefined),
        loadRollbackJournal: vi.fn().mockResolvedValue(null),
        purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
        rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
        warmConnections: vi.fn().mockResolvedValue(undefined),
        popRollbackJournalSegment: vi.fn().mockResolvedValue(0),
      } as never,
      {
        acquireLockWithRetry: vi.fn().mockResolvedValue(true),
        releaseLock: vi.fn().mockResolvedValue(undefined),
      } as never,
      {
        buildGraph: vi.fn().mockReturnValue({}),
        getExecutionLevels: vi.fn().mockReturnValue([[FAST, SLOW]]),
        getDirectDependencies: vi.fn().mockReturnValue([]),
      } as never,
      {
        calculateDiff: vi.fn().mockResolvedValue(changes),
        hasChanges: vi.fn().mockReturnValue(true),
        filterByType: vi
          .fn()
          .mockImplementation((all: Map<string, ResourceChange>, type: string) =>
            [...all.values()].filter((c) => c.changeType === type)
          ),
      } as never,
      {
        getProvider: vi.fn().mockReturnValue(provider),
        getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' }),
        getRegisteredTypes: vi.fn().mockReturnValue([]),
        getCloudControlProvider: vi.fn().mockReturnValue(provider),
        validateResourceTypes: vi.fn(),
        validateResourceProperties: vi.fn(),
      } as never,
      { concurrency: 4, noRollback: false },
      'us-east-1'
    );
    return {
      engine,
      slowCalled: () => settleSlow !== undefined,
      // After the flush: whatever SLOW does then is past the force-quit.
      endSlow: () => settleSlow?.reject(new Error('ended after the force-quit')),
    };
  }

  const template: CloudFormationTemplate = {
    Resources: {
      [FAST]: { Type: TYPE, Properties: {} },
      [SLOW]: { Type: TYPE, Properties: {} },
    },
  };

  /** Force-quit with SLOW's create call in flight; the run then ends. */
  async function forceQuitWithSlowInFlight(
    late: LateOutcome,
    opts: { amendFails?: boolean } = {}
  ): Promise<Array<Record<string, unknown>>> {
    const { engine, slowCalled, endSlow } = buildEngine(late, opts);
    const deploying = engine.deploy(STACK, template);
    deploying.catch(() => undefined);
    await vi.waitFor(() => expect(slowCalled()).toBe(true));
    await new Promise((r) => setTimeout(r, 5));
    await startForceQuitFlushes().done;
    endSlow();
    await deploying.catch(() => undefined);
    // One segment for the run: the engine wrote none of its own.
    expect(segments).toHaveLength(1);
    return (segments[0]!.failedOperations ?? []) as unknown as Array<Record<string, unknown>>;
  }

  it('a create failing with its provider mark during the write: the segment names the marked id', async () => {
    const failed = await forceQuitWithSlowInFlight('marked-failure');
    const ops = failed.filter((o) => o['logicalId'] === SLOW);
    expect(ops).toEqual([
      expect.objectContaining({
        changeType: 'CREATE',
        physicalId: 'phys-marked',
        physicalIdRecoveredFromError: true,
      }),
    ]);
    expect(setFailed).toHaveBeenCalledOnce();
  });

  it('a create completing during the write: the segment names its id as the orphan it may be', async () => {
    const failed = await forceQuitWithSlowInFlight('completes');
    const ops = failed.filter((o) => o['logicalId'] === SLOW);
    expect(ops).toEqual([
      expect.objectContaining({
        changeType: 'CREATE',
        physicalId: 'phys-late',
        physicalIdRecoveredFromError: true,
      }),
    ]);
  });

  it('an update Cloud Control accepts during the write: the segment says so (#9940)', async () => {
    const failed = await forceQuitWithSlowInFlight('accepted');
    expect(failed.filter((o) => o['logicalId'] === SLOW)).toEqual([
      expect.objectContaining({ changeType: 'UPDATE', acceptedWrite: true }),
    ]);
    expect(setFailed).toHaveBeenCalledOnce();
  });

  it('nothing settling during the write: no second journal write', async () => {
    const failed = await forceQuitWithSlowInFlight('none');
    expect(failed.filter((o) => o['logicalId'] === SLOW)).toEqual([
      expect.not.objectContaining({ physicalId: expect.anything() }),
    ]);
    expect(setFailed).not.toHaveBeenCalled();
  });

  it('the amending write failing: the segment stays as written and a warning names the resource', async () => {
    const failed = await forceQuitWithSlowInFlight('marked-failure', { amendFails: true });
    expect(failed.filter((o) => o['logicalId'] === SLOW)).toEqual([
      expect.not.objectContaining({ physicalId: expect.anything() }),
    ]);
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining(`Force-quit: ${SLOW} settled`));
  });
});

describe('journaledFailedOperations (go-to-k/cdkd#7528)', () => {
  function fakeRun(failedOperations: FailedOperation[], reported: unknown[]): never {
    return {
      engine: {
        unsettledMarks: new Map(),
        attemptedResolvedProps: new Map(),
        replacementRun: {
          sentCustomRequests: new Map(),
          acceptedWrites: new Set<string>(),
          ranAcceptedWrite: () => false,
          recordedAfterDeadline: new Set<string>(),
          markedWrites: new Set<string>(),
          updateAttemptFields: () => ({}),
          sentIfCutOff: new Set(),
          oldDeletedBeforeCreate: new Set(),
          replacedOldMaySurvive: new Map(),
          retainedOldOnReplacement: new Set(),
          oldIdLeftForCleanup: new Set(),
          updateWasReplaced: new Map(),
        },
        secretsRun: { perResourceSecrets: new Map() },
      },
      template: { Resources: {} },
      newResources: {},
      inFlightCreatedSinks: new Map(),
      failedOperations,
      reportedCreatesToSettle: reported,
    } as never;
  }


  it.each([
    ['still running', false],
    ['failed since', true],
  ])(
    'a Cloud Control update AWS accepted after it was caught, %s, says so (#9940)',
    async (_what, failedSince) => {
      const { journaledFailedOperations } = await import(
        '../../../src/deployment/deploy-engine/execute/force-quit-flush.js'
      );
      const caught: FailedOperation = {
        logicalId: SLOW,
        changeType: 'UPDATE',
        resourceType: TYPE,
        physicalId: 'phys-old',
        previousState: old,
      };
      const run = fakeRun(failedSince ? [{ ...caught }] : [], []);
      const before = await journaledFailedOperations(run, [caught], new Set());
      expect(before[0]!.acceptedWrite).toBeUndefined();
      (
        run as { engine: { replacementRun: { sentIfCutOff: Set<string> } } }
      ).engine.replacementRun.sentIfCutOff.add(SLOW);
      const after = await journaledFailedOperations(run, [caught], new Set());
      expect(after).toEqual([expect.objectContaining({ logicalId: SLOW, acceptedWrite: true })]);
    }
  );

  it('leaves out an accepted update that had failed before the force-quit (#9940)', async () => {
    const { journaledFailedOperations } = await import(
      '../../../src/deployment/deploy-engine/execute/force-quit-flush.js'
    );
    const run = fakeRun([{ logicalId: SLOW, changeType: 'UPDATE', resourceType: TYPE }], []);
    (
      run as { engine: { replacementRun: { sentIfCutOff: Set<string> } } }
    ).engine.replacementRun.sentIfCutOff.add(SLOW);
    const [op] = await journaledFailedOperations(run, [], new Set());
    expect(op!.acceptedWrite).toBeUndefined();
  });

  it.each([
    ['timed out, then succeeded', 'recordedAfterDeadline', false],
    ['failed after writes its SDK provider marked', 'markedWrites', true],
    ['failed on Cloud Control, which then marked it', 'sentIfCutOff', true],
  ] as const)('says so for an update that %s before the force-quit (#9944)', async (_what, set, marked) => {
    const { journaledFailedOperations } = await import(
      '../../../src/deployment/deploy-engine/execute/force-quit-flush.js'
    );
    const run = fakeRun([{ logicalId: SLOW, changeType: 'UPDATE', resourceType: TYPE }], []);
    const engine = (
      run as {
        engine: {
          replacementRun: Record<string, Set<string>>;
          unsettledMarks: Map<string, Set<string>>;
        };
      }
    ).engine;
    engine.replacementRun[set]!.add(SLOW);
    if (marked) engine.unsettledMarks.set(SLOW, new Set(['Name']));
    const [op] = await journaledFailedOperations(run, [], new Set());
    expect(op!.acceptedWrite).toBe(true);
  });

  it("settles a deadline-failed create's provider report on a copy, leaving the engine's op as it was", async () => {
    const { journaledFailedOperations } = await import(
      '../../../src/deployment/deploy-engine/execute/force-quit-flush.js'
    );
    const op: FailedOperation = { logicalId: SLOW, changeType: 'CREATE', resourceType: TYPE };
    const run = fakeRun(
      [op],
      [{ sink: { report: { physicalId: 'phys-reported' } }, failedOp: op, refused: false }]
    );
    const out = await journaledFailedOperations(run, [], new Set());
    expect(out).toEqual([
      expect.objectContaining({ physicalId: 'phys-reported', physicalIdRecoveredFromError: true }),
    ]);
    expect(op.physicalId).toBeUndefined();
  });

  it("journals a deadline-failed replacement's new resource once, settled or not", async () => {
    const { journaledFailedOperations } = await import(
      '../../../src/deployment/deploy-engine/execute/force-quit-flush.js'
    );
    const update: FailedOperation = {
      logicalId: SLOW,
      changeType: 'UPDATE',
      resourceType: TYPE,
      physicalId: 'phys-old',
      previousState: old,
    };
    const entry = {
      sink: { report: { physicalId: 'phys-new' } },
      failedOp: update,
      replaced: old,
      refused: false,
    };
    const unsettled = await journaledFailedOperations(fakeRun([update], [entry]), [], new Set());
    expect(unsettled.map((o) => [o.changeType, o.physicalId])).toEqual([
      ['UPDATE', 'phys-old'],
      ['CREATE', 'phys-new'],
    ]);
    // The engine's catch already settled it: its orphan is among its ops.
    const settled: FailedOperation = { ...update, replacementOrphaned: 'create-first' };
    const orphan = { ...unsettled[1]! };
    const again = await journaledFailedOperations(
      fakeRun([settled, orphan], [{ ...entry, failedOp: settled }]),
      [],
      new Set()
    );
    expect(again.filter((o) => o.physicalId === 'phys-new')).toHaveLength(1);
  });

  it("drops a caught in-flight op once the engine recorded that id's failure", async () => {
    const { journaledFailedOperations } = await import(
      '../../../src/deployment/deploy-engine/execute/force-quit-flush.js'
    );
    const engineOp: FailedOperation = {
      logicalId: SLOW,
      changeType: 'CREATE',
      resourceType: TYPE,
      physicalId: 'phys-marked',
      physicalIdRecoveredFromError: true,
    };
    const caught: FailedOperation = { logicalId: SLOW, changeType: 'CREATE', resourceType: TYPE };
    const out = await journaledFailedOperations(fakeRun([engineOp], []), [caught], new Set());
    expect(out).toEqual([expect.objectContaining({ physicalId: 'phys-marked' })]);
  });
});

describe('forceQuitFlusher, an op settling during the write, in isolation (go-to-k/cdkd#7528)', () => {
  const old: ResourceState = {
    physicalId: 'phys-old',
    resourceType: TYPE,
    properties: {},
    attributes: {},
    dependencies: [],
    provisionedBy: 'sdk',
  };

  /** Flush with SLOW in flight; `settle` runs while the segment is written. */
  async function flushWith(
    changeType: 'CREATE' | 'UPDATE',
    settle: (failed: FailedOperation[]) => void
  ): Promise<{ written: FailedOperation[]; replaced: FailedOperation[] | undefined }> {
    const { forceQuitFlusher } = await import(
      '../../../src/deployment/deploy-engine/execute/force-quit-flush.js'
    );
    const { DagExecutor } = await import('../../../src/deployment/dag-executor.js');
    const journal = await import('../../../src/deployment/deploy-engine/rollback/journal-write.js');
    const run = {
      engine: {
        interrupted: false,
        interruptCause: null,
        options: {},
        logger: { warn: vi.fn(), debug: vi.fn() },
        rollbackDeps: () => ({ options: {} }),
        unsettledMarks: new Map(),
        attemptedResolvedProps: new Map(),
        replacementRun: {
          sentCustomRequests: new Map(),
          acceptedWrites: new Set<string>(),
          ranAcceptedWrite: () => false,
          recordedAfterDeadline: new Set<string>(),
          markedWrites: new Set<string>(),
          updateAttemptFields: () => ({}),
          sentIfCutOff: new Set(),
          oldDeletedBeforeCreate: new Set(),
          replacedOldMaySurvive: new Map(),
          retainedOldOnReplacement: new Set(),
          oldIdLeftForCleanup: new Set(),
          updateWasReplaced: new Map(),
        },
      },
      stackName: STACK,
      currentState: { resources: changeType === 'UPDATE' ? { [SLOW]: old } : {} },
      newResources: (changeType === 'UPDATE' ? { [SLOW]: old } : {}) as Record<
        string,
        ResourceState
      >,
      completedOperations: [],
      failedOperations: [] as FailedOperation[],
      reportedCreatesToSettle: [],
      inFlightCreatedSinks: new Map(),
      template: { Resources: {} },
    };
    const executor = new DagExecutor<ResourceChange>();
    executor.add({
      id: SLOW,
      dependencies: new Set(),
      state: 'running',
      data: { logicalId: SLOW, changeType, resourceType: TYPE } as never,
    });
    let written: FailedOperation[] = [];
    const write = vi
      .spyOn(journal, 'writeRollbackJournalSegment')
      .mockImplementation(async (_d, _s, _c, failed) => {
        written = JSON.parse(JSON.stringify(failed));
        settle(run.failedOperations);
        return true;
      });
    const replace = vi
      .spyOn(journal, 'replaceForceQuitSegmentFailedOperations')
      .mockResolvedValue(undefined);
    try {
      await forceQuitFlusher(
        run as never,
        {
          executors: () => [executor],
          saveChain: () => Promise.resolve(),
          saveRecords: () => Promise.resolve(true),
        },
        false
      )();
    } finally {
      write.mockRestore();
    }
    const replaced = replace.mock.calls[0]?.[2];
    replace.mockRestore();
    return { written, replaced };
  }

  it("an abandoned Cloud Control create's request token is added to the segment", async () => {
    const { written, replaced } = await flushWith('CREATE', (failed) => {
      failed.push({
        logicalId: SLOW,
        changeType: 'CREATE',
        resourceType: TYPE,
        provisionedBy: 'cc-api',
        pendingCloudControlRequest: { requestToken: 'tok-1', abandonedAt: 1 },
      });
    });
    expect(written).toEqual([expect.not.objectContaining({ pendingCloudControlRequest: expect.anything() })]);
    expect(replaced).toEqual([
      expect.objectContaining({
        logicalId: SLOW,
        pendingCloudControlRequest: expect.objectContaining({ requestToken: 'tok-1' }),
      }),
    ]);
  });

  it("a replacement failing with its new resource's mark: its UPDATE and orphan replace the caught UPDATE", async () => {
    const { written, replaced } = await flushWith('UPDATE', (failed) => {
      failed.push(
        {
          logicalId: SLOW,
          changeType: 'UPDATE',
          resourceType: TYPE,
          physicalId: 'phys-old',
          previousState: old,
          replacementOrphaned: 'create-first',
        },
        {
          logicalId: SLOW,
          changeType: 'CREATE',
          resourceType: TYPE,
          physicalId: 'phys-new',
          physicalIdRecoveredFromError: true,
          replacedPhysicalId: 'phys-old',
        }
      );
    });
    expect(written.map((o) => o.physicalId)).toEqual(['phys-old']);
    expect(replaced!.map((o) => [o.changeType, o.physicalId, o.replacementOrphaned])).toEqual([
      ['UPDATE', 'phys-old', 'create-first'],
      ['CREATE', 'phys-new', undefined],
    ]);
  });
});
