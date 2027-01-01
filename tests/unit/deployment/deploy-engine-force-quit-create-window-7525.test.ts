/**
 * go-to-k/cdkd#7525: a force-quit that lands after a create returned and its
 * live record was built (the provider's report already cleared), while the
 * engine still awaits its own reads (`establishNoEchoEchoFidelity`), must leave
 * the resource in state or the journal, with its physical id. Driven through
 * `DeployEngine.deploy` for a CREATE and for a replacement UPDATE.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { startForceQuitFlushes } from '../../../src/deployment/force-quit-journal.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState, StackState } from '../../../src/types/state.js';

vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('./_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);

vi.mock('../../../src/utils/logger.js', () => {
  const l = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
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

/** The post-create await the force-quit lands in, held open for `SLOW`. */
const gate = vi.hoisted(() => ({
  entered: false,
  release: undefined as undefined | (() => void),
}));
vi.mock('../../../src/deployment/deploy-engine/noecho.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/deployment/deploy-engine/noecho.js')>();
  return {
    ...actual,
    establishNoEchoEchoFidelity: (...args: Parameters<typeof actual.establishNoEchoEchoFidelity>) => {
      if (args[2] !== 'Slow') return actual.establishNoEchoEchoFidelity(...args);
      gate.entered = true;
      return new Promise<void>((resolve) => (gate.release = resolve));
    },
  };
});

const TYPE = 'AWS::AppSync::Resolver';
const STACK = 'force-quit-create-window-test';
const FAST = 'Fast';
const SLOW = 'Slow';

function record(logicalId: string, physicalId: string): ResourceState {
  return {
    physicalId,
    resourceType: TYPE,
    properties: { Name: 'old' },
    attributes: {},
    dependencies: [],
    provisionedBy: 'sdk',
  };
}

interface Scenario {
  /** SLOW is a replacement UPDATE of `phys-old` instead of a CREATE. */
  replace?: boolean;
  /** SLOW's create is routed through Cloud Control. */
  ccApi?: boolean;
  /** The force-quit's own save of the live records fails. */
  flushSaveFails?: boolean;
}

describe('force-quit after a create returned, before it is recorded (go-to-k/cdkd#7525)', () => {
  let appendRollbackJournalSegment: ReturnType<typeof vi.fn>;
  let saveState: ReturnType<typeof vi.fn>;
  let savedResources: Array<Record<string, ResourceState>>;

  beforeEach(() => {
    vi.clearAllMocks();
    void startForceQuitFlushes().done;
    gate.entered = false;
    gate.release = undefined;
    savedResources = [];
  });

  function buildEngine(scenario: Scenario = {}): DeployEngine {
    const provider = {
      create: vi.fn().mockImplementation((logicalId: string) =>
        Promise.resolve({
          physicalId: logicalId === SLOW ? 'phys-new' : `phys-${logicalId}`,
          attributes: {},
        })
      ),
      update: vi.fn(),
      delete: vi.fn().mockResolvedValue(undefined),
    };
    const currentState: StackState = {
      version: 8,
      stackName: STACK,
      region: 'us-east-1',
      resources: scenario.replace ? { [SLOW]: record(SLOW, 'phys-old') } : {},
      outputs: {},
      lastModified: Date.now(),
    };
    appendRollbackJournalSegment = vi.fn().mockResolvedValue(undefined);
    saveState = vi.fn().mockImplementation((_s: string, _r: string, state: StackState) => {
      // The force-quit's save is the one made once SLOW is in its window.
      if (scenario.flushSaveFails && gate.entered) {
        return Promise.reject(new Error('save failed'));
      }
      savedResources.push(JSON.parse(JSON.stringify(state.resources)));
      return Promise.resolve(`etag-${savedResources.length}`);
    });
    const slowChange: ResourceChange = scenario.replace
      ? ({
          logicalId: SLOW,
          changeType: 'UPDATE',
          resourceType: TYPE,
          currentProperties: { Name: 'old' },
          desiredProperties: { Name: 'new' },
          propertyChanges: [
            { path: 'Name', oldValue: 'old', newValue: 'new', requiresReplacement: true },
          ],
        } as unknown as ResourceChange)
      : ({
          logicalId: SLOW,
          changeType: 'CREATE',
          resourceType: TYPE,
          desiredProperties: {},
          propertyChanges: [],
        } as unknown as ResourceChange);
    const changes = new Map<string, ResourceChange>([
      [
        FAST,
        {
          logicalId: FAST,
          changeType: 'CREATE',
          resourceType: TYPE,
          desiredProperties: {},
          propertyChanges: [],
        } as unknown as ResourceChange,
      ],
      [SLOW, slowChange],
    ]);
    const provisionedBy = scenario.ccApi ? 'cc-api' : 'sdk';
    return new DeployEngine(
      {
        getState: vi.fn().mockResolvedValue({ state: currentState, etag: 'e0' }),
        saveState,
        stackInstanceIdForFirstWrite: vi
          .fn()
          .mockResolvedValue('00000000-0000-4000-8000-000000000000'),
        listStacks: vi.fn().mockResolvedValue([]),
        appendRollbackJournalSegment,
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
        getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy }),
        getRegisteredTypes: vi.fn().mockReturnValue([]),
        getCloudControlProvider: vi.fn().mockReturnValue(provider),
        validateResourceTypes: vi.fn(),
        validateResourceProperties: vi.fn(),
      } as never,
      { concurrency: 4, noRollback: false },
      'us-east-1'
    );
  }

  const template: CloudFormationTemplate = {
    Resources: {
      [FAST]: { Type: TYPE, Properties: {} },
      [SLOW]: { Type: TYPE, Properties: { Name: 'new' } },
    },
  };

  /** Force-quit with SLOW's record built and its post-create await pending. */
  async function forceQuitInWindow(scenario: Scenario): Promise<{
    segment: {
      operations: Array<Record<string, unknown>>;
      failedOperations: Array<Record<string, unknown>>;
    };
    deploying: Promise<unknown>;
  }> {
    const deploying = buildEngine(scenario).deploy(STACK, template);
    deploying.catch(() => undefined);
    await vi.waitFor(() => expect(gate.entered).toBe(true));
    // FAST's own save has run (or is queued); let it settle first.
    await new Promise((r) => setTimeout(r, 5));
    await startForceQuitFlushes().done;
    expect(appendRollbackJournalSegment).toHaveBeenCalledOnce();
    return { segment: appendRollbackJournalSegment.mock.calls[0]![2], deploying };
  }

  async function finish(deploying: Promise<unknown>): Promise<void> {
    gate.release!();
    await expect(deploying).rejects.toThrow();
  }

  it('CREATE: the flush saves the live record, so state holds the resource and the journal names it', async () => {
    const { segment, deploying } = await forceQuitInWindow({});
    expect(savedResources.at(-1)?.[SLOW]).toMatchObject({ physicalId: 'phys-new' });
    const op = segment.failedOperations.find((o) => o['logicalId'] === SLOW);
    expect(op).toMatchObject({ changeType: 'CREATE', physicalId: 'phys-new', provisionedBy: 'sdk' });
    // State holds it: no orphan claim beside the record.
    expect(op!['physicalIdRecoveredFromError']).toBeUndefined();
    await finish(deploying);
  });

  it('CREATE, save failed: the journal holds it as a proven orphan under the layer that made it', async () => {
    const { segment, deploying } = await forceQuitInWindow({ flushSaveFails: true, ccApi: true });
    expect(savedResources.some((r) => r[SLOW] !== undefined)).toBe(false);
    const op = segment.failedOperations.find((o) => o['logicalId'] === SLOW);
    expect(op).toMatchObject({
      changeType: 'CREATE',
      physicalId: 'phys-new',
      physicalIdRecoveredFromError: true,
      provisionedBy: 'cc-api',
    });
    await finish(deploying);
  });

  it('replacement: the flush saves the new record, and the failed UPDATE names it', async () => {
    const { segment, deploying } = await forceQuitInWindow({ replace: true });
    expect(savedResources.at(-1)?.[SLOW]).toMatchObject({ physicalId: 'phys-new' });
    const ops = segment.failedOperations.filter((o) => o['logicalId'] === SLOW);
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({
      changeType: 'UPDATE',
      physicalId: 'phys-new',
      previousState: expect.objectContaining({ physicalId: 'phys-old' }),
    });
    await finish(deploying);
  });

  it('replacement, save failed: the new resource is journaled as the replacement orphan', async () => {
    const { segment, deploying } = await forceQuitInWindow({ replace: true, flushSaveFails: true });
    expect(savedResources.some((r) => r[SLOW]?.physicalId === 'phys-new')).toBe(false);
    const ops = segment.failedOperations.filter((o) => o['logicalId'] === SLOW);
    expect(ops).toEqual([
      expect.objectContaining({
        changeType: 'UPDATE',
        physicalId: 'phys-old',
        replacementOrphaned: expect.any(String),
      }),
      expect.objectContaining({
        changeType: 'CREATE',
        physicalId: 'phys-new',
        physicalIdRecoveredFromError: true,
        replacedPhysicalId: 'phys-old',
      }),
    ]);
    await finish(deploying);
  });
});

describe('forceQuitFlusher, a record built in flight (go-to-k/cdkd#7525)', () => {
  async function flushWith(opts: {
    changeType: 'CREATE' | 'UPDATE';
    saveRecords: (newResources: Record<string, ResourceState>) => Promise<boolean>;
    wasReplaced?: boolean;
    resourceType?: string;
    /** The old resource is still live (a deferred delete); else it was deleted inline. */
    oldSurvives?: boolean;
    /** The old resource is live because it was retained, or left for the cleanup. */
    survivesVia?: 'retained' | 'left-for-cleanup';
    /** SLOW's record is built only during the flush's wait. */
    builtDuringWait?: boolean;
  }): Promise<{ failed: Array<Record<string, unknown>>; saveRecords: ReturnType<typeof vi.fn> }> {
    const { forceQuitFlusher } = await import(
      '../../../src/deployment/deploy-engine/execute/force-quit-flush.js'
    );
    const { DagExecutor } = await import('../../../src/deployment/dag-executor.js');
    const type = opts.resourceType ?? TYPE;
    const previous = { ...record(SLOW, 'phys-old'), resourceType: type };
    const write = vi.fn().mockResolvedValue(true);
    const run = {
      engine: {
        interrupted: false,
        interruptCause: null,
        options: {},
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
          replacedOldMaySurvive: new Map(
            opts.oldSurvives === false || opts.survivesVia !== undefined ? [] : [[SLOW, 'deferred']]
          ),
          retainedOldOnReplacement: new Set(opts.survivesVia === 'retained' ? [SLOW] : []),
          oldIdLeftForCleanup: new Set(opts.survivesVia === 'left-for-cleanup' ? [SLOW] : []),
          updateWasReplaced: new Map(
            opts.wasReplaced === undefined ? [] : [[SLOW, opts.wasReplaced]]
          ),
        },
      },
      stackName: STACK,
      currentState: { resources: opts.changeType === 'UPDATE' ? { [SLOW]: previous } : {} },
      newResources: (opts.builtDuringWait
        ? {}
        : { [SLOW]: { ...previous, physicalId: 'phys-new' } }) as Record<string, ResourceState>,
      completedOperations: [],
      failedOperations: [],
      reportedCreatesToSettle: [],
      inFlightCreatedSinks: new Map(),
      template: { Resources: {} },
    };
    const executor = new DagExecutor<ResourceChange>();
    executor.add({
      id: SLOW,
      dependencies: new Set(),
      state: 'running',
      data: { logicalId: SLOW, changeType: opts.changeType, resourceType: type } as never,
    });
    const saveRecords = vi.fn(() => opts.saveRecords(run.newResources));
    const journal = await import('../../../src/deployment/deploy-engine/rollback/journal-write.js');
    const spy = vi.spyOn(journal, 'writeRollbackJournalSegment').mockImplementation(write);
    try {
      await forceQuitFlusher(
        run as never,
        {
          executors: () => [executor],
          saveChain: () =>
            Promise.resolve().then(() => {
              if (opts.builtDuringWait) {
                run.newResources[SLOW] = { ...previous, physicalId: 'phys-new' };
              }
            }),
          saveRecords,
        },
        false
      )();
    } finally {
      spy.mockRestore();
    }
    return { failed: write.mock.calls[0]![3] as Array<Record<string, unknown>>, saveRecords };
  }

  it('a save that outlasts the wait counts as not landed: the CREATE is journaled as its orphan', async () => {
    vi.useFakeTimers();
    try {
      const pending = flushWith({
        changeType: 'CREATE',
        saveRecords: () => new Promise<boolean>(() => undefined),
      });
      await vi.advanceTimersByTimeAsync(10_000);
      const { failed, saveRecords } = await pending;
      expect(saveRecords).toHaveBeenCalledOnce();
      expect(failed).toEqual([
        expect.objectContaining({ physicalId: 'phys-new', physicalIdRecoveredFromError: true }),
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('an update the provider said kept its resource under a new id journals no orphan', async () => {
    const { failed } = await flushWith({
      changeType: 'UPDATE',
      saveRecords: () => Promise.resolve(false),
      wasReplaced: false,
    });
    expect(failed).toEqual([expect.objectContaining({ changeType: 'UPDATE', physicalId: 'phys-old' })]);
  });

  it('a record built during the wait is not counted as saved: the CREATE is journaled as its orphan', async () => {
    const { failed, saveRecords } = await flushWith({
      changeType: 'CREATE',
      builtDuringWait: true,
      saveRecords: () => Promise.resolve(true),
    });
    // Nothing was built when the flush looked, so it made no extra save ...
    expect(saveRecords).not.toHaveBeenCalled();
    // ... and the record that appeared meanwhile is journaled as the orphan.
    expect(failed).toEqual([
      expect.objectContaining({ physicalId: 'phys-new', physicalIdRecoveredFromError: true }),
    ]);
  });

  it('a record the save started without is not counted as saved', async () => {
    const { failed } = await flushWith({
      changeType: 'CREATE',
      // The save lands, but SLOW's record moved to another id meanwhile.
      saveRecords: (resources) => {
        resources[SLOW] = { ...resources[SLOW]!, physicalId: 'phys-newer' };
        return Promise.resolve(true);
      },
    });
    expect(failed).toEqual([
      expect.objectContaining({ physicalId: 'phys-newer', physicalIdRecoveredFromError: true }),
    ]);
  });

  it('a type whose replacement is never journaled as an orphan journals none here either', async () => {
    const { failed } = await flushWith({
      changeType: 'UPDATE',
      resourceType: 'AWS::SQS::QueuePolicy',
      saveRecords: () => Promise.resolve(false),
    });
    expect(failed).toEqual([expect.objectContaining({ changeType: 'UPDATE', physicalId: 'phys-old' })]);
  });

  it('a replacement whose old resource survives journals a create-first orphan', async () => {
    const { failed } = await flushWith({
      changeType: 'UPDATE',
      saveRecords: () => Promise.resolve(false),
    });
    expect(failed[0]).toMatchObject({ replacementOrphaned: 'create-first' });
    expect(failed[0]!['oldDeletedBeforeCreate']).toBeUndefined();
    expect(failed[1]).toMatchObject({ physicalId: 'phys-new', replacedPhysicalId: 'phys-old' });
    expect(failed[1]!['replacedResourceDeleted']).toBeUndefined();
  });

  it.each(['retained', 'left-for-cleanup'] as const)(
    'a replacement whose old resource was %s is never journaled as delete-first',
    async (survivesVia) => {
      const { failed } = await flushWith({
        changeType: 'UPDATE',
        survivesVia,
        saveRecords: () => Promise.resolve(false),
      });
      expect(failed[0]).toMatchObject({ replacementOrphaned: 'create-first' });
      expect(failed[0]!['oldDeletedBeforeCreate']).toBeUndefined();
      expect(failed[1]!['replacedResourceDeleted']).toBeUndefined();
    }
  );

  it('a replacement that already deleted its old resource inline is journaled as delete-first, so the rollback re-creates it', async () => {
    const { failed } = await flushWith({
      changeType: 'UPDATE',
      oldSurvives: false,
      saveRecords: () => Promise.resolve(false),
    });
    expect(failed).toEqual([
      expect.objectContaining({
        changeType: 'UPDATE',
        physicalId: 'phys-old',
        oldDeletedBeforeCreate: true,
        recreateToken: expect.stringMatching(/^[0-9a-f-]{36}$/),
        replacementOrphaned: 'delete-first',
      }),
      expect.objectContaining({
        changeType: 'CREATE',
        physicalId: 'phys-new',
        replacedPhysicalId: 'phys-old',
        replacedResourceDeleted: true,
      }),
    ]);
  });

  it('nothing built in flight: no extra save', async () => {
    const { forceQuitFlusher } = await import(
      '../../../src/deployment/deploy-engine/execute/force-quit-flush.js'
    );
    const saveRecords = vi.fn();
    const journal = await import('../../../src/deployment/deploy-engine/rollback/journal-write.js');
    const spy = vi.spyOn(journal, 'writeRollbackJournalSegment').mockResolvedValue(true);
    try {
      await forceQuitFlusher(
        {
          engine: {
            interrupted: false,
            interruptCause: null,
            options: {},
            rollbackDeps: () => ({ options: {} }),
          },
          stackName: STACK,
          newResources: {},
          completedOperations: [],
          failedOperations: [],
          reportedCreatesToSettle: [],
        } as never,
        { executors: () => [], saveChain: () => Promise.resolve(), saveRecords },
        false
      )();
    } finally {
      spy.mockRestore();
    }
    expect(saveRecords).not.toHaveBeenCalled();
  });
});
