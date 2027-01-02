/**
 * `DeployEngine`'s side of the nested-child journal lifecycle (issue
 * [#3754](https://github.com/go-to-k/cdkd/issues/3754)).
 *
 * A NESTED engine (one built with `parentStackInfo`) that succeeds must KEEP
 * what it did — a `nested-pending-parent` segment, even an empty one — because
 * its parent's deploy is still running and a failure there reverts the child's
 * row by replaying exactly these ops. The ROOT engine that succeeds deletes its
 * own journal and every descendant's. An automatic rollback binds the run it is
 * replaying, and on a clean replay drops the reverted children's segments for
 * that run.
 *
 * Each "keeps" case carries the ROOT control that deletes, so neither arm can
 * pass by the engine simply never touching the journal.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { getNestedRevertRun } from '../../../src/deployment/nested-child-journal.js';
import { performRollback } from '../../../src/deployment/deploy-engine/rollback.js';
import { settleJournaledOrphansOnSuccess } from '../../../src/deployment/rollback-executor/journaled-orphans.js';
import { keepRetainedAccessKeys } from '../../../src/deployment/stack-access-keys.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState, StackState } from '../../../src/types/state.js';
import type { RollbackJournalSegment } from '../../../src/types/rollback-journal.js';
import {
  PASTE_PAYLOADS,
  expectNothingRunsButTheDisplay,
  spansThatRun,
  withPasteDir,
} from '../utils/paste-harness.js';

const logs = vi.hoisted(() => ({ info: [] as string[] }));

// No real AWS client: the create-only DescribeType prefetch reads the
// process-global client factory (see _inert-cloudformation-client.ts).
vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('./_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);

vi.mock('../../../src/utils/logger.js', () => {
  const l = {
    debug: vi.fn(),
    info: vi.fn((m: string) => logs.info.push(String(m))),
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

// Pass-through spy: the real settle runs, and its arguments can be read.
vi.mock('../../../src/deployment/rollback-executor/journaled-orphans.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../src/deployment/rollback-executor/journaled-orphans.js')>();
  return { ...real, settleJournaledOrphansOnSuccess: vi.fn(real.settleJournaledOrphansOnSuccess) };
});

vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: { isSupportedResourceType: vi.fn(() => true) },
}));

const TYPE = 'AWS::SQS::Queue';
const NESTED = 'AWS::CloudFormation::Stack';
const STACK = 'Parent';
const REGION = 'us-east-1';
const RUN = 'run-3754';

function record(logicalId: string, resourceType = TYPE): ResourceState {
  return {
    physicalId: `phys-${logicalId}`,
    resourceType,
    properties: {},
    attributes: {},
    dependencies: [],
  };
}

function updateNestedChange(logicalId: string): ResourceChange {
  return {
    logicalId,
    changeType: 'UPDATE',
    resourceType: NESTED,
    currentProperties: { TemplateURL: 'old' },
    desiredProperties: { TemplateURL: 'new' },
    propertyChanges: [{ path: 'TemplateURL', oldValue: 'old', newValue: 'new' }],
  } as unknown as ResourceChange;
}

function createChange(logicalId: string): ResourceChange {
  return {
    logicalId,
    changeType: 'CREATE',
    resourceType: TYPE,
    desiredProperties: {},
    propertyChanges: [],
  } as unknown as ResourceChange;
}

interface Harness {
  engine: DeployEngine;
  backend: Record<string, ReturnType<typeof vi.fn>>;
  provider: Record<string, ReturnType<typeof vi.fn>>;
}

function build(opts: {
  nested: boolean;
  changes: Map<string, ResourceChange>;
  resources: Record<string, ResourceState>;
  outputs?: Record<string, unknown>;
  extraState?: Partial<StackState>;
  journal?: { segments: Partial<RollbackJournalSegment>[] } | null;
  childState?: StackState | null;
  childJournal?: { segments: Partial<RollbackJournalSegment>[] };
  failCreateOf?: string;
  levels?: string[][];
  stackName?: string;
}): Harness {
  const stack = opts.stackName ?? STACK;
  const provider = {
    create: vi.fn().mockImplementation((logicalId: string) =>
      logicalId === opts.failCreateOf
        ? Promise.reject(new Error(`boom ${logicalId}`))
        : Promise.resolve({ physicalId: `phys-${logicalId}`, attributes: {} })
    ),
    update: vi.fn().mockImplementation((logicalId: string, _p: string, type: string) => {
      settleLikeNestedProvider(logicalId, type);
      return Promise.resolve({ physicalId: `phys-${logicalId}`, wasReplaced: false });
    }),
    delete: vi.fn().mockResolvedValue(undefined),
    resourceIdentity: vi.fn().mockResolvedValue('created-token'),
  };
  const currentState: StackState = {
    version: 8,
    stackName: stack,
    region: REGION,
    resources: opts.resources,
    outputs: opts.outputs ?? {},
    lastModified: Date.now(),
    ...opts.extraState,
  };
  const backend = {
    getState: vi.fn().mockImplementation((name: string) =>
      Promise.resolve(
        name === stack
          ? { state: currentState, etag: 'e0' }
          : opts.childState
            ? { state: opts.childState, etag: 'c0' }
            : null
      )
    ),
    saveState: vi.fn().mockResolvedValue('etag-1'),
    // go-to-k/cdkd#7523: a retried save finds this process's own write.
    readOwnStateWrite: vi.fn().mockResolvedValue({ kind: 'own', etag: 'etag-own' }),
    stackRef: vi.fn((stack: string, region: string) => `${stack} (${region})`),
    listStacks: vi.fn().mockResolvedValue([]),
    appendRollbackJournalSegment: vi.fn().mockResolvedValue(undefined),
    deleteRollbackJournal: vi.fn().mockResolvedValue(undefined),
    purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
    rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
    warmConnections: vi.fn().mockResolvedValue(undefined),
    loadRollbackJournal: vi
      .fn()
      .mockImplementation((name: string) =>
        Promise.resolve(
          name === stack
            ? (opts.journal ?? null)
            : // A copy per read, as a parsed journal is: the supersede pass
              // mutates what it reads.
              (structuredClone(opts.childJournal) ?? {
                segments: [{ runId: RUN, reason: 'nested-pending-parent', operations: [] }],
              })
        )
      ),
    popRollbackJournalSegment: vi.fn().mockResolvedValue(0),
    dropRollbackJournalSegments: vi.fn().mockResolvedValue(1),
    reduceRollbackJournalToFailedOperations: vi.fn().mockResolvedValue(1),
    dropRollbackJournalFailedOperations: vi.fn().mockResolvedValue(1),
    markRollbackJournalSuperseded: vi.fn().mockResolvedValue(undefined),
  };
  const levels = opts.levels ?? [[...opts.changes.keys()]];
  const engine = new DeployEngine(
    backend as never,
    {
      acquireLockWithRetry: vi.fn().mockResolvedValue(true),
      listRetiringExports: vi.fn(async () => undefined),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    } as never,
    {
      buildGraph: vi.fn().mockReturnValue({}),
      getExecutionLevels: vi.fn().mockReturnValue(levels),
      getDirectDependencies: vi.fn().mockImplementation((_g: unknown, id: string) => {
        const i = levels.findIndex((l) => l.includes(id));
        return i > 0 ? levels[i - 1]! : [];
      }),
    } as never,
    {
      calculateDiff: vi.fn().mockResolvedValue(opts.changes),
      hasChanges: vi.fn().mockReturnValue(opts.changes.size > 0),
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
      getCloudControlProvider: vi.fn(),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    } as never,
    {
      concurrency: 1,
      noRollback: false,
      eventRecorder: { runId: RUN, record: vi.fn() },
      ...(opts.nested && {
        parentStackInfo: { parentStack: 'Root', parentLogicalId: 'Child', parentRegion: REGION },
      }),
    },
    REGION
  );
  return { engine, backend, provider };
}

/**
 * What `NestedStackProvider` does when it reverts a nested row inside a
 * rollback scope and the child replay completes: register the row as settled.
 */
function settleLikeNestedProvider(logicalId: string, type: string): void {
  const run = getNestedRevertRun();
  if (run && type === NESTED) run.settled.set(logicalId, new Map());
}

function templateOf(ids: string[]): CloudFormationTemplate {
  return { Resources: Object.fromEntries(ids.map((id) => [id, { Type: TYPE, Properties: {} }])) };
}

beforeEach(() => {
  vi.clearAllMocks();
  logs.info.length = 0;
});

describe('DeployEngine — nested child journal lifecycle (#3754)', () => {
  it('a NESTED engine that succeeds appends a nested-pending-parent segment and keeps its journal', async () => {
    const { engine, backend } = build({
      nested: true,
      changes: new Map([['Q', createChange('Q')]]),
      resources: {},
      outputs: { QueueUrl: 'old-url' },
    });

    await engine.deploy(STACK, templateOf(['Q']));

    expect(backend.deleteRollbackJournal).not.toHaveBeenCalled();
    expect(backend.appendRollbackJournalSegment).toHaveBeenCalledOnce();
    const [name, region, segment] = backend.appendRollbackJournalSegment.mock.calls[0]!;
    expect([name, region]).toEqual([STACK, REGION]);
    expect(segment).toMatchObject({
      reason: 'nested-pending-parent',
      runId: RUN,
      // The PRE-deploy outputs: the ops restore the resources, not these.
      previousOutputs: { outputs: { QueueUrl: 'old-url' } },
    });
    expect((segment as RollbackJournalSegment).operations.map((o) => o.logicalId)).toEqual(['Q']);
  });

  it('the pending segment carries the PRE-deploy cross-stack reads', async () => {
    const imports = [{ exportName: 'E', sourceStack: 'Producer', sourceRegion: 'us-west-2' }];
    const outputReads = [{ stackName: 'Producer', outputName: 'O', sourceRegion: 'us-west-2' }];
    const { engine, backend } = build({
      nested: true,
      changes: new Map([['Q', createChange('Q')]]),
      resources: {},
      extraState: { imports, outputReads } as unknown as Partial<StackState>,
    });

    await engine.deploy(STACK, templateOf(['Q']));

    const segment = backend.appendRollbackJournalSegment.mock.calls[0]![2] as RollbackJournalSegment;
    expect(segment.previousCrossStackReads).toEqual({ imports, outputReads });
  });

  it('the pending segment carries the PRE-deploy nested stack tags and condition verdicts (#9538)', async () => {
    const nestedStackTags = { Grand: { team: 'a' } };
    const conditionVerdicts = { On: { verdict: true, fingerprint: 'sha256:f' } };
    const { engine, backend } = build({
      nested: true,
      changes: new Map([['Q', createChange('Q')]]),
      resources: {},
      extraState: { nestedStackTags, conditionVerdicts } as unknown as Partial<StackState>,
    });

    await engine.deploy(STACK, templateOf(['Q']));

    const segment = backend.appendRollbackJournalSegment.mock.calls[0]![2] as RollbackJournalSegment;
    expect(segment.previousNestedStackTags).toEqual(nestedStackTags);
    expect(segment.previousConditionVerdicts).toEqual(conditionVerdicts);
  });

  it('a NESTED engine with NO changes still appends an EMPTY pending segment', async () => {
    const { engine, backend } = build({
      nested: true,
      changes: new Map(),
      resources: { Q: record('Q') },
    });

    await engine.deploy(STACK, templateOf(['Q']));

    expect(backend.deleteRollbackJournal).not.toHaveBeenCalled();
    expect(backend.appendRollbackJournalSegment).toHaveBeenCalledOnce();
    const segment = backend.appendRollbackJournalSegment.mock.calls[0]![2] as RollbackJournalSegment;
    // Present-and-empty is what tells the parent's revert "nothing to undo",
    // as opposed to "no record" (which it refuses).
    expect(segment.reason).toBe('nested-pending-parent');
    expect(segment.operations).toEqual([]);
  });

  it('CONTROL: the ROOT engine that succeeds deletes its journal and its nested child journal', async () => {
    const { engine, backend } = build({
      nested: false,
      changes: new Map([['Q', createChange('Q')]]),
      resources: { Child: record('Child', NESTED) },
      childState: {
        version: 8,
        stackName: `${STACK}~Child`,
        region: REGION,
        resources: { Leaf: record('Leaf') },
        outputs: {},
        lastModified: 0,
      },
    });

    await engine.deploy(STACK, templateOf(['Q']));

    expect(backend.appendRollbackJournalSegment).not.toHaveBeenCalled();
    expect(backend.deleteRollbackJournal.mock.calls.map((c) => c[0]).sort()).toEqual([
      STACK,
      `${STACK}~Child`,
    ]);
  });

  describe('the ROOT success writes the child template dependencies (go-to-k/cdkd#6314)', () => {
    const child = (resources: Record<string, ResourceState>): StackState => ({
      version: 8,
      stackName: `${STACK}~Child`,
      region: REGION,
      resources,
      outputs: {},
      lastModified: 0,
    });
    const childSaves = (backend: Harness['backend']) =>
      backend.saveState.mock.calls.filter((c) => c[0] === `${STACK}~Child`);
    const pending = (runId: string, templateDependencies: Record<string, string[]>) => ({
      runId,
      reason: 'nested-pending-parent' as const,
      operations: [],
      templateDependencies,
    });

    it.each([
      ['change path', new Map([['Q', createChange('Q')]]), ['Q']],
      ['no-change path', new Map<string, ResourceChange>(), []],
    ])('%s: the newest segment of this run wins, saved over the etag read under the lock', async (_label, changes, ids) => {
      const { engine, backend } = build({
        nested: false,
        changes,
        resources: { Child: record('Child', NESTED) },
        childState: child({ A: record('A'), B: record('B') }),
        childJournal: {
          segments: [pending(RUN, { A: ['B', 'Old'] }), pending(RUN, { A: ['B'] }), pending('run-other', { B: ['A'] })],
        },
      });

      await engine.deploy(STACK, templateOf(ids as string[]));

      const saves = childSaves(backend);
      expect(saves).toHaveLength(1);
      const saved = saves[0]![2] as StackState;
      expect(saved.resources['A']!.dependencies).toEqual(['B']);
      expect(saved.resources['B']!.dependencies).toEqual([]);
      expect(saves[0]![3]).toEqual({ expectedEtag: 'c0' });
      expect(backend.deleteRollbackJournal.mock.calls.map((c) => c[0])).toContain(`${STACK}~Child`);
    });

    it('writes nothing for another run, or for a list that would record a cycle', async () => {
      const bare = { runId: RUN, reason: 'nested-pending-parent' as const, operations: [] };
      const cases: Array<[Partial<RollbackJournalSegment>[], Record<string, ResourceState>]> = [
        [[pending('run-other', { A: ['B'] })], { A: record('A'), B: record('B') }],
        [[pending(RUN, { A: ['B'] })], { A: record('A'), B: { ...record('B'), dependencies: ['A'] } }],
        // This run's NEWEST segment decides: it carries no list, so none is written.
        [[pending(RUN, { A: ['B'] }), bare], { A: record('A'), B: record('B') }],
      ];
      for (const [segments, resources] of cases) {
        const { engine, backend } = build({
          nested: false,
          changes: new Map([['Q', createChange('Q')]]),
          resources: { Child: record('Child', NESTED) },
          childState: child(resources),
          childJournal: { segments },
        });

        await engine.deploy(STACK, templateOf(['Q']));

        expect(childSaves(backend)).toEqual([]);
      }
    });

    const base = (extra: Partial<Parameters<typeof build>[0]> = {}) =>
      build({
        nested: false,
        changes: new Map([['Q', createChange('Q')]]),
        resources: { Child: record('Child', NESTED) },
        childState: child({ A: record('A'), B: record('B') }),
        childJournal: { segments: [pending(RUN, { A: ['B'] })] },
        ...extra,
      });

    it('a failed child save warns, and the child journal is still deleted', async () => {
      const { engine, backend } = base();
      backend.saveState.mockImplementation((name: string) =>
        name === `${STACK}~Child` ? Promise.reject(new Error('etag conflict')) : Promise.resolve('etag-1')
      );
      const { getLogger } = await import('../../../src/utils/logger.js');

      await engine.deploy(STACK, templateOf(['Q']));

      expect(childSaves(backend)).toHaveLength(1);
      expect(vi.mocked(getLogger().warn)).toHaveBeenCalledWith(
        expect.stringContaining('Could not record the template')
      );
      expect(backend.deleteRollbackJournal.mock.calls.map((c) => c[0])).toContain(`${STACK}~Child`);
    });

    it('writes nothing without an etag from the locked read, or an unreadable orphans container', async () => {
      const noEtag = base();
      const read = noEtag.backend.getState.getMockImplementation() as (
        name: string
      ) => Promise<{ state: StackState; etag?: string } | null>;
      noEtag.backend.getState.mockImplementation(async (name: string) => {
        const data = await read(name);
        return name === `${STACK}~Child` && data ? { state: data.state } : data;
      });
      await noEtag.engine.deploy(STACK, templateOf(['Q']));
      expect(childSaves(noEtag.backend)).toEqual([]);

      const badOrphans = base({
        childState: { ...child({ A: record('A'), B: record('B') }), orphans: 'x' as never },
      });
      await badOrphans.engine.deploy(STACK, templateOf(['Q']));
      expect(childSaves(badOrphans.backend)).toEqual([]);
    });

    it('a grandchild record gains its lists too', async () => {
      const GRAND = `${STACK}~Child~Grand`;
      const { engine, backend } = base({
        childState: child({ Grand: record('Grand', NESTED) }),
        childJournal: { segments: [] },
      });
      const grand: StackState = { ...child({ A: record('A'), B: record('B') }), stackName: GRAND };
      const read = backend.getState.getMockImplementation() as (
        name: string
      ) => Promise<{ state: StackState; etag?: string } | null>;
      backend.getState.mockImplementation((name: string) =>
        name === GRAND ? Promise.resolve({ state: grand, etag: 'g0' }) : read(name)
      );
      backend.loadRollbackJournal.mockImplementation((name: string) =>
        Promise.resolve(name === GRAND ? { segments: [pending(RUN, { A: ['B'] })] } : name === STACK ? null : { segments: [] })
      );

      await engine.deploy(STACK, templateOf(['Q']));

      const saves = backend.saveState.mock.calls.filter((c) => c[0] === GRAND);
      expect(saves).toHaveLength(1);
      expect((saves[0]![2] as StackState).resources['A']!.dependencies).toEqual(['B']);
      expect(saves[0]![3]).toEqual({ expectedEtag: 'g0' });
    });
  });

  it('CONTROL: the ROOT no-change path deletes the child journal too', async () => {
    const { engine, backend } = build({
      nested: false,
      changes: new Map(),
      resources: { Child: record('Child', NESTED) },
      childState: null,
    });

    await engine.deploy(STACK, templateOf([]));

    expect(backend.appendRollbackJournalSegment).not.toHaveBeenCalled();
    expect(backend.deleteRollbackJournal.mock.calls.map((c) => c[0]).sort()).toEqual([
      STACK,
      `${STACK}~Child`,
    ]);
  });

  it('the automatic rollback runs inside the run scope, and a SETTLED one drops the reverted child pending segments', async () => {
    const { engine, backend, provider } = build({
      nested: false,
      changes: new Map([
        ['Child', updateNestedChange('Child')],
        ['B', createChange('B')],
      ]),
      resources: {
        Child: { ...record('Child', NESTED), properties: { TemplateURL: 'old' } },
        // A nested row this deploy did NOT touch: its journal is not ours.
        Other: record('Other', NESTED),
      },
      failCreateOf: 'B',
      levels: [['Child'], ['B']],
    });
    const seenRuns: unknown[] = [];
    provider.update.mockImplementation((logicalId: string, _p: string, type: string) => {
      seenRuns.push(getNestedRevertRun()?.runId ?? 'no scope');
      settleLikeNestedProvider(logicalId, type);
      return Promise.resolve({ physicalId: `phys-${logicalId}`, wasReplaced: false });
    });

    await expect(engine.deploy(STACK, templateOf(['Child', 'B']))).rejects.toThrow();

    // Forward update outside any scope, the revert INSIDE this run's.
    expect(seenRuns).toEqual(['no scope', RUN]);
    expect(backend.dropRollbackJournalSegments).toHaveBeenCalledOnce();
    const [child, region, drop] = backend.dropRollbackJournalSegments.mock.calls[0]!;
    expect([child, region]).toEqual([`${STACK}~Child`, REGION]);
    const d = drop as (s: { runId?: string; reason?: string }) => boolean;
    expect(d({ runId: RUN, reason: 'nested-pending-parent' })).toBe(true);
    expect(d({ runId: 'other-run', reason: 'nested-pending-parent' })).toBe(false);
    // A child's own failure segment of the same run is not the parent's.
    expect(d({ runId: RUN, reason: 'no-rollback-failure' })).toBe(false);
  });

  it('a rollback whose post-rollback save FAILED keeps the child segments for the re-run', async () => {
    const { engine, backend } = build({
      nested: false,
      changes: new Map([
        ['Child', updateNestedChange('Child')],
        ['B', createChange('B')],
      ]),
      resources: { Child: { ...record('Child', NESTED), properties: { TemplateURL: 'old' } } },
      failCreateOf: 'B',
      levels: [['Child'], ['B']],
    });
    // Every save after the forward update fails: the partial saves, the
    // post-rollback save and its retry.
    backend.saveState.mockResolvedValueOnce('etag-1').mockRejectedValue(new Error('S3 down'));

    await expect(engine.deploy(STACK, templateOf(['Child', 'B']))).rejects.toThrow();

    expect(backend.dropRollbackJournalSegments).not.toHaveBeenCalled();
  });

  it('the post-rollback save RETRY path settles the reverted child too', async () => {
    const { engine, backend, provider } = build({
      nested: false,
      changes: new Map([
        ['Child', updateNestedChange('Child')],
        ['B', createChange('B')],
      ]),
      resources: { Child: { ...record('Child', NESTED), properties: { TemplateURL: 'old' } } },
      failCreateOf: 'B',
      levels: [['Child'], ['B']],
    });
    let reverted = false;
    let failedOnce = false;
    provider.update.mockImplementation((logicalId: string, _p: string, type: string) => {
      if (provider.update.mock.calls.length === 2) reverted = true;
      settleLikeNestedProvider(logicalId, type);
      return Promise.resolve({ physicalId: `phys-${logicalId}`, wasReplaced: false });
    });
    // The FIRST save after the revert (the post-rollback save) conflicts; its
    // retry and everything else succeeds.
    backend.saveState.mockImplementation(() => {
      if (reverted && !failedOnce) {
        failedOnce = true;
        return Promise.reject(new Error('412'));
      }
      return Promise.resolve('etag-x');
    });

    await expect(engine.deploy(STACK, templateOf(['Child', 'B']))).rejects.toThrow();

    expect(failedOnce).toBe(true);
    expect(backend.dropRollbackJournalSegments).toHaveBeenCalledOnce();
  });

  it('a rollback whose journal POP failed keeps the child segments for the re-run', async () => {
    // The re-run `cdkd rollback` replays the still-journaled segment, reverting
    // the Child row again, and must find the child's segments for the run.
    const { engine, backend } = build({
      nested: false,
      changes: new Map([
        ['Child', updateNestedChange('Child')],
        ['B', createChange('B')],
      ]),
      resources: { Child: { ...record('Child', NESTED), properties: { TemplateURL: 'old' } } },
      failCreateOf: 'B',
      levels: [['Child'], ['B']],
    });
    backend.popRollbackJournalSegment.mockRejectedValue(new Error('S3 down'));

    await expect(engine.deploy(STACK, templateOf(['Child', 'B']))).rejects.toThrow();

    expect(backend.popRollbackJournalSegment).toHaveBeenCalled();
    expect(backend.dropRollbackJournalSegments).not.toHaveBeenCalled();
  });

  it('a partial rollback keeps the children segments for a re-run', async () => {
    const { engine, backend, provider } = build({
      nested: false,
      changes: new Map([
        ['Child', updateNestedChange('Child')],
        ['B', createChange('B')],
      ]),
      resources: { Child: { ...record('Child', NESTED), properties: { TemplateURL: 'old' } } },
      failCreateOf: 'B',
      levels: [['Child'], ['B']],
    });
    let calls = 0;
    provider.update.mockImplementation(() =>
      ++calls === 1
        ? Promise.resolve({ physicalId: 'phys-Child', wasReplaced: false })
        : Promise.reject(new Error('revert failed'))
    );

    await expect(engine.deploy(STACK, templateOf(['Child', 'B']))).rejects.toThrow();

    expect(calls).toBe(2);
    expect(backend.dropRollbackJournalSegments).not.toHaveBeenCalled();
  });

  it('performRollback reports a nested row as reverted only when its revert RAN, not when it was skipped', async () => {
    const { engine, provider } = build({ nested: false, changes: new Map(), resources: {} });
    const op = {
      logicalId: 'Child',
      changeType: 'UPDATE',
      resourceType: NESTED,
      physicalId: 'phys-Child',
      previousState: { ...record('Child', NESTED), properties: { TemplateURL: 'old' } },
    };
    const previous = {
      version: 8,
      stackName: STACK,
      region: REGION,
      resources: {},
      outputs: {},
      lastModified: 0,
    } as StackState;
    const perform = (
      ops: unknown[],
      resources: Record<string, ResourceState>,
      stack: string,
      prev: StackState
    ): ReturnType<typeof performRollback> =>
      performRollback(engine.rollbackDeps(), ops as never, resources, stack, prev);

    // The row is absent from state, so the executor SKIPS its revert.
    const skipped = await perform([op], {}, STACK, previous);
    expect(provider.update).not.toHaveBeenCalled();
    expect([...skipped.settledNested.keys()]).toEqual([]);

    // CONTROL: present, so the revert runs and the row counts.
    const ran = await perform(
      [op],
      { Child: { ...record('Child', NESTED), properties: { TemplateURL: 'new' } } },
      STACK,
      previous
    );
    expect(provider.update).toHaveBeenCalledOnce();
    expect([...ran.settledNested.keys()]).toEqual(['Child']);
  });

  it('performRollback counts a child replay skip as a warning and settles nothing for it', async () => {
    const { engine, provider } = build({ nested: false, changes: new Map(), resources: {} });
    provider.update.mockImplementation(() => {
      // What NestedStackProvider does when its child replay skipped 3 ops.
      getNestedRevertRun()!.warnings += 3;
      return Promise.resolve({
        physicalId: 'phys-Child',
        wasReplaced: false,
        outcome: 'partial',
        reason: 'nested stack Parent~Child skipped 3 operation(s) of its revert',
      });
    });
    const perform = (
      ops: unknown[],
      resources: Record<string, ResourceState>,
      stack: string,
      prev: StackState
    ): ReturnType<typeof performRollback> =>
      performRollback(engine.rollbackDeps(), ops as never, resources, stack, prev);

    const result = await perform(
      [
        {
          logicalId: 'Child',
          changeType: 'UPDATE',
          resourceType: NESTED,
          physicalId: 'phys-Child',
          previousState: { ...record('Child', NESTED), properties: { TemplateURL: 'old' } },
        },
      ],
      { Child: { ...record('Child', NESTED), properties: { TemplateURL: 'new' } } },
      STACK,
      { version: 8, stackName: STACK, region: REGION, resources: {}, outputs: {}, lastModified: 0 } as StackState
    );

    expect(result.warnings).toBe(3);
    expect(result.settledNested.size).toBe(0);
  });

  it('a NESTED engine that succeeds leaves its own nested children journals alone', async () => {
    // Only the ROOT sweeps: a grandchild's pending segment must survive until
    // the top-level deploy succeeds, or a later parent failure cannot revert it.
    const { engine, backend } = build({
      nested: true,
      changes: new Map([['Q', createChange('Q')]]),
      resources: { Grand: record('Grand', NESTED) },
      childState: {
        version: 8,
        stackName: `${STACK}~Grand`,
        region: REGION,
        resources: {},
        outputs: {},
        lastModified: 0,
      },
    });

    await engine.deploy(STACK, templateOf(['Q']));

    expect(backend.deleteRollbackJournal).not.toHaveBeenCalled();
    expect(backend.dropRollbackJournalSegments).not.toHaveBeenCalled();
    expect(backend.appendRollbackJournalSegment).toHaveBeenCalledOnce();
  });

  it('a journal holding only nested-pending-parent segments prints no "previous deploy failed" note', async () => {
    const { engine } = build({
      nested: true,
      changes: new Map(),
      resources: { Q: record('Q') },
      journal: { segments: [{ reason: 'nested-pending-parent', operations: [] }] },
    });

    await engine.deploy(STACK, templateOf(['Q']));

    expect(logs.info.some((l) => l.includes('A previous deploy of'))).toBe(false);
  });

  it('a NESTED engine failed-only note says the TOP-LEVEL deploy clears it', async () => {
    for (const nested of [true, false]) {
      logs.info.length = 0;
      const { engine } = build({
        nested,
        changes: new Map(),
        resources: { Q: record('Q') },
        journal: {
          segments: [
            {
              reason: 'auto-rollback-clean',
              operations: [],
              failedOperations: [{ logicalId: 'Q', resourceType: TYPE, changeType: 'UPDATE', attemptedProperties: {} } as never],
            },
          ],
        },
      });

      await engine.deploy(STACK, templateOf(['Q']));

      const note = logs.info.find((l) => l.includes('automatically rolled back')) ?? '';
      expect(note.includes('a successful deploy of the top-level stack clears this note')).toBe(nested);
      expect(note.includes('(a successful deploy clears this note)')).toBe(!nested);
    }
  });

  it('the previous-deploy notes display a payload stack name bounded, hole it in the command, and run nothing else (go-to-k/cdkd#4205)', async () => {
    // Both notes wrapped the raw name in cdkd's own `'...'`, so
    // `x'$(touch OWNED)` closed that quote and ran from the first line alone;
    // the name now renders through `displayStackName`. The command below it
    // holes the name. The prose display is still a JSON boundary, which a
    // `$( )` or backtick runs inside (the display residual go-to-k/cdkd#3950 tracks).
    const notes: Array<[string, string, string]> = [];
    for (const { label, value } of PASTE_PAYLOADS) {
      for (const [kind, reason, operations, failed] of [
        ['failed-only', 'auto-rollback-clean', [], [{ logicalId: 'Q', resourceType: TYPE, changeType: 'UPDATE', attemptedProperties: {} }]],
        ['generic', 'no-rollback-failure', [{ logicalId: 'Q', resourceType: TYPE, changeType: 'CREATE' }], undefined],
      ] as const) {
        logs.info.length = 0;
        const { engine } = build({
          nested: false,
          changes: new Map(),
          resources: { Q: record('Q') },
          journal: {
            segments: [
              {
                reason,
                operations: operations as never,
                ...(failed && { failedOperations: failed as never }),
              },
            ],
          },
          stackName: value,
        });
        await engine.deploy(value, templateOf(['Q']));
        const note = logs.info.find((l) => l.includes('A previous deploy of')) ?? '';
        expect(note, `${kind} ${label}`).toContain(`A previous deploy of ${JSON.stringify(value)} failed`);
        expect(note, `${kind} ${label}`).not.toContain(`'${value}'`);
        expect(note.split('\n').at(-1), `${kind} ${label}`).toMatch(/^Revert it with: cdkd rollback '<stack>'/);
        notes.push([`${kind} ${label}`, value, note]);
      }
    }
    withPasteDir((dir) => {
      // Under the harness's OPERATOR_FLIP a displayed value holding `'` runs:
      // the go-to-k/cdkd#3950 residual, tracked for its fix by go-to-k/cdkd#4229.
      for (const [label, value, note] of notes) expectNothingRunsButTheDisplay(note, dir, value, label);
    });
  }, 120_000);

  it('the clean automatic rollback note holes a payload stack name, and no pasted span runs (go-to-k/cdkd#4205)', async () => {
    // `resource's` on the line above its `Revert it with:` command flipped the
    // quote parity of a shell-quoted name pasted as one block. The note does
    // not display the name, so nothing may run at all.
    const notes: Array<[string, string]> = [];
    for (const { label, value } of PASTE_PAYLOADS) {
      logs.info.length = 0;
      // A failed UPDATE: a failed CREATE with no physical id prints no
      // command (go-to-k/cdkd#6204).
      const updateB = {
        logicalId: 'B',
        changeType: 'UPDATE',
        resourceType: TYPE,
        currentProperties: { p: 'old' },
        desiredProperties: { p: 'new' },
        propertyChanges: [{ path: 'p', oldValue: 'old', newValue: 'new', requiresReplacement: false }],
      } as unknown as ResourceChange;
      const { engine, provider } = build({
        nested: false,
        changes: new Map([['B', updateB]]),
        resources: { B: { ...record('B'), properties: { p: 'old' } } },
        stackName: value,
      });
      provider['update']!.mockRejectedValue(new Error('boom B'));
      await expect(engine.deploy(value, templateOf(['B']))).rejects.toThrow();
      const note = logs.info.find((l) => l.includes('pre-failure record was kept'));
      expect(note, label).toBeDefined();
      expect(note!.split('\n').at(-1), label).toBe("Revert it with: cdkd rollback '<stack>' --revert-failed");
      notes.push([label, note!]);
    }
    withPasteDir((dir) => {
      for (const [label, note] of notes) expect(spansThatRun(note, dir), label).toEqual([]);
    });
  }, 120_000);

  it('CONTROL: a failure segment beside it still prints the note', async () => {
    const { engine } = build({
      nested: true,
      changes: new Map(),
      resources: { Q: record('Q') },
      journal: {
        segments: [
          { reason: 'nested-pending-parent', operations: [] },
          {
            reason: 'no-rollback-failure',
            operations: [{ logicalId: 'Q', resourceType: TYPE, changeType: 'CREATE' } as never],
          },
        ],
      },
    });

    await engine.deploy(STACK, templateOf(['Q']));

    expect(logs.info.some((l) => l.includes('A previous deploy of'))).toBe(true);
  });

  // go-to-k/cdkd#4600: the root's success acts on a CHILD's journaled proven
  // orphan before dropping that child's journal.
  describe('a nested child journal holding a proven orphan (go-to-k/cdkd#4600)', () => {
    const childOrphan = {
      logicalId: 'Stream',
      changeType: 'CREATE',
      resourceType: 'AWS::Kinesis::Stream',
      physicalId: 'child-orphan-stream',
      provisionedBy: 'sdk',
      physicalIdRecoveredFromError: true,
      // go-to-k/cdkd#4655: the provider's live read answers the same token.
      createdResourceIdentity: 'created-token',
      attemptedProperties: {},
    };
    const harness = () =>
      build({
        nested: false,
        changes: new Map([['Q', createChange('Q')]]),
        resources: { Child: record('Child', NESTED) },
        childState: {
          version: 8,
          stackName: `${STACK}~Child`,
          region: REGION,
          resources: { Leaf: record('Leaf') },
          outputs: {},
          lastModified: 0,
        },
        childJournal: {
          segments: [
            {
              timestamp: 1,
              reason: 'no-rollback-failure',
              initialDeploy: false,
              operations: [],
              failedOperations: [childOrphan as never],
            },
            { runId: RUN, timestamp: 2, reason: 'nested-pending-parent', operations: [] },
          ],
        },
      });
    const childOrphanDeletes = (provider: Harness['provider']) =>
      provider.delete!.mock.calls.filter((c) => c[1] === 'child-orphan-stream');

    it('deletes it, then both journals', async () => {
      const { engine, backend, provider } = harness();

      const result = await engine.deploy(STACK, templateOf(['Q']));

      expect(childOrphanDeletes(provider)).toHaveLength(1);
      expect(backend.deleteRollbackJournal.mock.calls.map((c) => c[0]).sort()).toEqual([
        STACK,
        `${STACK}~Child`,
      ]);
      expect(result.deleteSkipped).toBe(0);
    });

    it("a child journal delete that throws strips the child's settled entry from the surviving journal", async () => {
      const { engine, backend, provider } = harness();
      backend.deleteRollbackJournal.mockImplementation((name: string) =>
        name === `${STACK}~Child` ? Promise.reject(new Error('AccessDenied')) : Promise.resolve(undefined)
      );

      await engine.deploy(STACK, templateOf(['Q']));

      expect(childOrphanDeletes(provider)).toHaveLength(1);
      expect(backend.dropRollbackJournalFailedOperations.mock.calls.map((c) => c[0])).toEqual([`${STACK}~Child`]);
    });

    it("a child journal delete that REPORTS false strips the child's settled entry too", async () => {
      const { engine, backend, provider } = harness();
      backend.deleteRollbackJournal.mockImplementation((name: string) =>
        Promise.resolve(name === `${STACK}~Child` ? false : true)
      );

      await engine.deploy(STACK, templateOf(['Q']));

      expect(childOrphanDeletes(provider)).toHaveLength(1);
      expect(backend.dropRollbackJournalFailedOperations.mock.calls.map((c) => c[0])).toEqual([`${STACK}~Child`]);
    });

    it('a child journal delete that succeeds strips nothing', async () => {
      const { engine, backend } = harness();

      await engine.deploy(STACK, templateOf(['Q']));

      expect(backend.dropRollbackJournalFailedOperations).not.toHaveBeenCalled();
    });

    it('a failed delete keeps the child journal, reduced to it, and counts it as unaddressed', async () => {
      const { engine, backend, provider } = harness();
      provider.delete!.mockImplementation((_id: string, physicalId: string) =>
        physicalId === 'child-orphan-stream'
          ? Promise.reject(new Error('AccessDenied'))
          : Promise.resolve(undefined)
      );

      const result = await engine.deploy(STACK, templateOf(['Q']));

      expect(backend.deleteRollbackJournal.mock.calls.map((c) => c[0])).toEqual([STACK]);
      expect(backend.reduceRollbackJournalToFailedOperations).toHaveBeenCalledTimes(1);
      expect(backend.reduceRollbackJournalToFailedOperations.mock.calls[0]![0]).toBe(`${STACK}~Child`);
      expect(result.deleteSkipped).toBe(1);
    });

    it('a child record whose orphans container is unreadable deletes nothing either', async () => {
      const h = build({
        nested: false,
        changes: new Map([['Q', createChange('Q')]]),
        resources: { Child: record('Child', NESTED) },
        childState: {
          version: 8,
          stackName: `${STACK}~Child`,
          region: REGION,
          resources: { Leaf: record('Leaf') },
          outputs: {},
          orphans: 'not-a-list' as never,
          lastModified: 0,
        },
        childJournal: {
          segments: [
            {
              timestamp: 1,
              reason: 'no-rollback-failure',
              initialDeploy: false,
              operations: [],
              failedOperations: [childOrphan as never],
            },
          ],
        },
      });

      const result = await h.engine.deploy(STACK, templateOf(['Q']));

      expect(childOrphanDeletes(h.provider)).toHaveLength(0);
      expect(h.backend.deleteRollbackJournal.mock.calls.map((c) => c[0])).toEqual([STACK]);
      expect(result.deleteSkipped).toBe(1);
    });

    it('settles the child with its own record, an incomplete-region ctx naming it, this run and the interrupt flag', async () => {
      const { engine } = harness();

      await engine.deploy(STACK, templateOf(['Q']));

      const calls = vi.mocked(settleJournaledOrphansOnSuccess).mock.calls.map((c) => c[0]);
      const child = calls.find((a) => a.stackName === `${STACK}~Child`)!;
      expect(child.stateResources).toEqual({ Leaf: record('Leaf') });
      expect(child.ctx.producerRegionsIncomplete).toBe(true);
      expect(child.ctx.nestedChildStack).toBe(`${STACK}~Child`);
      expect(child.ctx.region).toBe(REGION);
      expect(child.deployRunId).toBe(RUN);
      expect(child.newerOperations).toEqual([]);
      const root = calls.find((a) => a.stackName === STACK)!;
      expect(root.deployRunId).toBe(RUN);
      expect(root.newerOperations.map((op) => op.logicalId)).toEqual(['Q']);
      expect(root.ctx.nestedChildStack).toBeUndefined();
      for (const a of [root, child]) {
        expect(a.isInterrupted!()).toBe(false);
        (engine as unknown as { interrupted: boolean }).interrupted = true;
        expect(a.isInterrupted!()).toBe(true);
        (engine as unknown as { interrupted: boolean }).interrupted = false;
      }
    });

    // go-to-k/cdkd#5064: `settleJournalAfterSuccess` reads each settle's id
    // from its OWN record — `previousState` for the root, the CHILD's record
    // for the child settle — never the parent's id reused for both.
    it('#5064: passes the root record id to its own settle, the child record id to the child settle', async () => {
      const ROOT_ID = '3f2c1d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
      const CHILD_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
      const { engine } = build({
        nested: false,
        changes: new Map([['Q', createChange('Q')]]),
        resources: { Child: record('Child', NESTED) },
        extraState: { stackInstanceId: ROOT_ID } as never,
        childState: {
          version: 8,
          stackName: `${STACK}~Child`,
          region: REGION,
          resources: { Leaf: record('Leaf') },
          outputs: {},
          lastModified: 0,
          stackInstanceId: CHILD_ID,
        } as never,
        childJournal: {
          segments: [
            {
              timestamp: 1,
              reason: 'no-rollback-failure',
              initialDeploy: false,
              operations: [],
              failedOperations: [childOrphan as never],
            },
            { runId: RUN, timestamp: 2, reason: 'nested-pending-parent', operations: [] },
          ],
        },
      });

      await engine.deploy(STACK, templateOf(['Q']));

      const calls = vi.mocked(settleJournaledOrphansOnSuccess).mock.calls.map((c) => c[0]);
      const root = calls.find((a) => a.stackName === STACK)!;
      const child = calls.find((a) => a.stackName === `${STACK}~Child`)!;
      expect(root.stackInstanceId).toBe(ROOT_ID);
      expect(child.stackInstanceId).toBe(CHILD_ID);
    });

    // go-to-k/cdkd#8841 (Codex M93): the child settle keeps a key in the CHILD's retained.json,
    // never the parent's.
    it("a key the child settle keeps goes to the child's retained.json", async () => {
      const { engine, backend } = build({
        nested: false,
        changes: new Map([['Q', createChange('Q')]]),
        resources: { Child: record('Child', NESTED) },
        childState: {
          version: 8,
          stackName: `${STACK}~Child`,
          region: REGION,
          resources: { Leaf: record('Leaf') },
          outputs: {},
          lastModified: 0,
        } as never,
      });
      const saved: string[] = [];
      Object.assign(backend, {
        loadRetainedRecord: vi.fn(async () => []),
        saveRetainedResources: vi.fn(async (stack: string) => void saved.push(stack)),
        ensureRetainedTombstone: vi.fn(async () => undefined),
      });
      const real = vi.mocked(settleJournaledOrphansOnSuccess).getMockImplementation()!;
      vi.mocked(settleJournaledOrphansOnSuccess).mockImplementation(async (args) => {
        if (args.stackName === `${STACK}~Child`) {
          await keepRetainedAccessKeys('AWS::IAM::AccessKey', 'ChildKey', 'AKIACHILDEXAMPLE');
        }
        return real(args);
      });
      try {
        await engine.deploy(STACK, templateOf(['Q']));
      } finally {
        vi.mocked(settleJournaledOrphansOnSuccess).mockImplementation(real);
      }
      expect(saved).toEqual([`${STACK}~Child`]);
    });

    // go-to-k/cdkd#10038: nested stacks settle at the same time, what a failed deploy left is
    // deleted for one of them at a time, each under its own key scope.
    it('the deletes of several nested stacks take turns, each in its own stack scope', async () => {
      const children = ['A', 'B', 'C'];
      const { engine, backend } = build({
        nested: false,
        changes: new Map([['Q', createChange('Q')]]),
        resources: Object.fromEntries(children.map((id) => [id, record(id, NESTED)])),
      });
      const saved: string[] = [];
      Object.assign(backend, {
        loadRetainedRecord: vi.fn(async () => []),
        saveRetainedResources: vi.fn(async (stack: string) => void saved.push(stack)),
        ensureRetainedTombstone: vi.fn(async () => undefined),
      });
      const events: string[] = [];
      const real = vi.mocked(settleJournaledOrphansOnSuccess).getMockImplementation()!;
      vi.mocked(settleJournaledOrphansOnSuccess).mockImplementation(async (args) => {
        const child = args.stackName.split('~')[1];
        if (child === undefined) return real(args);
        events.push('settle');
        await args.inTurn!(async () => {
          events.push(`start ${child}`);
          await new Promise((resolve) => setTimeout(resolve, 5));
          await keepRetainedAccessKeys('AWS::IAM::AccessKey', `${child}Key`, `AKIA${child}EXAMPLE`);
          events.push(`end ${child}`);
        });
        return { unaddressed: 0, keepJournal: false };
      });
      try {
        await engine.deploy(STACK, templateOf(['Q']));
      } finally {
        vi.mocked(settleJournaledOrphansOnSuccess).mockImplementation(real);
      }
      const turns = events.filter((e) => e !== 'settle');
      expect(turns).toEqual(children.flatMap((c) => [`start ${c}`, `end ${c}`]));
      // Premise: all three were settling before the first one's deletes ended.
      expect(events.lastIndexOf('settle')).toBeLessThan(events.indexOf('end A'));
      expect(saved).toEqual(children.map((c) => `${STACK}~${c}`));
    });

    it("ownership is judged by the CHILD's record: one holding the orphan id keeps it, journal dropped", async () => {
      const h = harness();
      const childRecord = {
        version: 8,
        stackName: `${STACK}~Child`,
        region: REGION,
        resources: {
          Leaf: record('Leaf'),
          Adopted: { ...record('Adopted', 'AWS::Kinesis::Stream'), physicalId: 'child-orphan-stream' },
        },
        outputs: {},
        lastModified: 0,
      };
      const base = h.backend.getState.getMockImplementation()! as (...a: unknown[]) => Promise<unknown>;
      h.backend.getState.mockImplementation((name: string) =>
        name === `${STACK}~Child` ? Promise.resolve({ state: childRecord, etag: 'c0' }) : base(name)
      );

      const result = await h.engine.deploy(STACK, templateOf(['Q']));

      expect(childOrphanDeletes(h.provider)).toHaveLength(0);
      expect(h.backend.deleteRollbackJournal.mock.calls.map((c) => c[0]).sort()).toEqual([STACK, `${STACK}~Child`]);
      expect(result.deleteSkipped).toBe(0);
    });

    it("a rollback-orphan record in the CHILD's record owning it: not deleted", async () => {
      const h = harness();
      const base = h.backend.getState.getMockImplementation()! as (...a: unknown[]) => Promise<unknown>;
      h.backend.getState.mockImplementation((name: string) =>
        name === `${STACK}~Child`
          ? Promise.resolve({
              state: {
                version: 8,
                stackName: `${STACK}~Child`,
                region: REGION,
                resources: { Leaf: record('Leaf') },
                outputs: {},
                orphans: [
                  {
                    logicalId: 'Stream',
                    orphanedAt: 1,
                    state: { physicalId: 'retained', resourceType: 'AWS::Kinesis::Stream', properties: {} },
                  },
                ],
                lastModified: 0,
              },
              etag: 'c0',
            })
          : base(name)
      );

      await h.engine.deploy(STACK, templateOf(['Q']));

      expect(childOrphanDeletes(h.provider)).toHaveLength(0);
    });

    it("the parent's own record holding the child orphan id: not deleted, cleared, counted", async () => {
      const h = harness();
      h.backend.listStacks.mockResolvedValue([
        { stackName: STACK, region: REGION },
        { stackName: `${STACK}~Child`, region: REGION },
      ]);
      const base = h.backend.getState.getMockImplementation()! as (...a: unknown[]) => Promise<unknown>;
      h.backend.getState.mockImplementation((name: string) =>
        name === STACK
          ? Promise.resolve({
              state: {
                version: 8,
                stackName: STACK,
                region: REGION,
                resources: {
                  Child: record('Child', NESTED),
                  Taken: { ...record('Taken', 'AWS::Kinesis::Stream'), physicalId: 'child-orphan-stream' },
                },
                outputs: {},
                lastModified: 0,
              },
              etag: 'e0',
            })
          : base(name)
      );

      const result = await h.engine.deploy(STACK, templateOf(['Q']));

      expect(childOrphanDeletes(h.provider)).toHaveLength(0);
      // Demoted and cleared with the child's journal.
      expect(h.backend.reduceRollbackJournalToFailedOperations).not.toHaveBeenCalled();
      expect(h.backend.deleteRollbackJournal.mock.calls.map((c) => c[0]).sort()).toEqual([STACK, `${STACK}~Child`]);
      expect(result.deleteSkipped).toBe(1);
    });

    it('an unreadable child state deletes nothing: a record may own it, so the journal is kept', async () => {
      const h = harness();
      h.backend.getState.mockImplementation((name: string) =>
        name === STACK
          ? Promise.resolve({
              state: {
                version: 8,
                stackName: STACK,
                region: REGION,
                resources: { Child: record('Child', NESTED) },
                outputs: {},
                lastModified: 0,
              },
              etag: 'e0',
            })
          : Promise.reject(new Error('unparseable state.json'))
      );

      const result = await h.engine.deploy(STACK, templateOf(['Q']));

      expect(childOrphanDeletes(h.provider)).toHaveLength(0);
      expect(h.backend.deleteRollbackJournal.mock.calls.map((c) => c[0])).toEqual([STACK]);
      expect(h.backend.reduceRollbackJournalToFailedOperations.mock.calls[0]![0]).toBe(`${STACK}~Child`);
      expect(result.deleteSkipped).toBe(1);
    });
  });
});
