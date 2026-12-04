/**
 * Property tests of the deploy engine's per-resource save chain and the
 * force-quit flush, driven through the real `DeployEngine.deploy`, checking
 * the invariants the TLA+ model `specs/tla/dag/CdkdDag.tla` checks on its
 * abstraction:
 * - NoLostLearnedResource (CdkdDag.tla:459): when the process exits (the
 *   force-quit flush is done, or the deploy settled), every resource whose
 *   create RETURNED in-process -- with its id, or failing with an id it
 *   carries -- and that nothing deleted is in the last saved `state.json` or
 *   in a rollback-journal segment, by its physical id.
 * - SaveMonotone (CdkdDag.tla:463): until the first delete, no successful save
 *   persists fewer records than an earlier one.
 * fast-check's scheduler releases each create, each post-create await (the
 * #7525 window), each `state.json` save and the force quit in a random order,
 * over random dependency graphs, failing creates and failing saves.
 *
 * The run goes past the DAG to the success path's end (the outputs, the
 * flush's takeOver and the final save), which the model covers only under
 * `SuccessTail`. That is where this test found #7700: a record a failed
 * per-resource save left out of `state.json` was lost when the final save
 * failed too, or when a force-quit landed after the takeOver (configs
 * `dag/S10` / `dag/S10-prefix`).
 *
 * Failures print fast-check's `{ seed, path, endOnFailure: true }`. To replay
 * one, paste that object into the failing `fc.assert`'s parameters; the
 * counterexample is already shrunk. CI runs the fixed SEED below; set
 * CDKD_PBT_SEED to explore another seed and CDKD_PBT_RUNS to raise the run
 * count.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import fc from 'fast-check';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { startForceQuitFlushes } from '../../../src/deployment/force-quit-journal.js';
import { markCreatedBeforeFailure } from '../../../src/provisioning/auxiliary-failure.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, StackState } from '../../../src/types/state.js';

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

/** The run's scheduler, and the nodes whose post-create await it holds open. */
const ctl = vi.hoisted(() => ({
  s: undefined as undefined | { schedule: <T>(p: Promise<T>, label?: string) => Promise<T> },
  windows: new Set<string>(),
}));
vi.mock('../../../src/deployment/deploy-engine/noecho.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/deployment/deploy-engine/noecho.js')>();
  return {
    ...actual,
    establishNoEchoEchoFidelity: (...args: Parameters<typeof actual.establishNoEchoEchoFidelity>) => {
      const logicalId = args[2] as string;
      if (ctl.s === undefined || !ctl.windows.has(logicalId)) {
        return actual.establishNoEchoEchoFidelity(...args);
      }
      return ctl.s.schedule(Promise.resolve(), `window ${logicalId}`).then(() => undefined);
    },
  };
});

function intEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value)) throw new Error(`${name} must be an integer, got ${JSON.stringify(raw)}`);
  return value;
}
const SEED = intEnv('CDKD_PBT_SEED', 7700);
const NUM_RUNS = intEnv('CDKD_PBT_RUNS', 500);
const RUN_TIMEOUT_MS = 3000;
const SHRINK_BUDGET_MS = 120_000;

const TYPE = 'AWS::AppSync::Resolver';
const STACK = 'save-chain-properties-test';

type CreateOutcome = 'ok' | 'failNoId' | 'failWithId';

interface Scenario {
  n: number;
  /** deps[i]: indices j < i that node i depends on. */
  deps: number[][];
  create: CreateOutcome[];
  /** Nodes whose post-create await is held open by the scheduler. */
  window: boolean[];
  /** Indices (in call order) of the `state.json` saves that fail. */
  failingSaves: number[];
  /**
   * The index of a save whose PUT lands but whose answer is lost (it throws):
   * every later save expecting the old ETag is refused (412) until one is
   * retried over the record this process wrote (#7523).
   */
  lostAck: number | null;
  forceQuit: boolean;
  concurrency: number;
}

const scenarioArb: fc.Arbitrary<Scenario> = fc.integer({ min: 1, max: 5 }).chain((n) =>
  fc.record({
    n: fc.constant(n),
    deps: fc.tuple(
      ...Array.from({ length: n }, (_, i) => fc.subarray(Array.from({ length: i }, (_, j) => j)))
    ),
    create: fc.array(fc.constantFrom<CreateOutcome>('ok', 'ok', 'ok', 'failNoId', 'failWithId'), {
      minLength: n,
      maxLength: n,
    }),
    window: fc.array(fc.boolean(), { minLength: n, maxLength: n }),
    failingSaves: fc.subarray(Array.from({ length: 8 }, (_, i) => i), { maxLength: 4 }),
    lostAck: fc.option(fc.nat(7), { freq: 3 }),
    forceQuit: fc.boolean(),
    concurrency: fc.integer({ min: 1, max: 3 }),
  })
);

const lid = (i: number): string => `R${i}`;
const phys = (i: number): string => `phys-R${i}`;

/** Every `physicalId` string anywhere inside `value`. */
function physicalIds(value: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const v of value) physicalIds(v, out);
  else if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (k === 'physicalId' && typeof v === 'string') out.add(v);
      else physicalIds(v, out);
    }
  }
  return out;
}

interface Observed {
  /** Physical ids whose create returned in-process (with the id, or failing with it). */
  returned: Set<string>;
  deleted: Set<string>;
  /** Each successful save's records, in completion order, and whether a delete preceded it. */
  saves: Array<{ ids: Set<string>; afterDelete: boolean }>;
  segments: unknown[];
  /** Saves refused for a reason other than a stale ETag (a real S3 failure). */
  hardSaveFailures: number;
  saveCalls: number;
}

function snapshot(o: Observed): { returned: Set<string>; deleted: Set<string>; persisted: Set<string>; journal: Set<string> } {
  return {
    returned: new Set(o.returned),
    deleted: new Set(o.deleted),
    persisted: new Set(o.saves.at(-1)?.ids ?? []),
    journal: physicalIds(o.segments),
  };
}

function buildEngine(sc: Scenario, s: fc.Scheduler, o: Observed): DeployEngine {
  const indexOf = (logicalId: string): number => Number(logicalId.slice(1));
  const provider = {
    create: vi.fn(async (logicalId: string) => {
      await s.schedule(Promise.resolve(), `create ${logicalId}`);
      const i = indexOf(logicalId);
      switch (sc.create[i]) {
        case 'ok':
          o.returned.add(phys(i));
          return { physicalId: phys(i), attributes: {} };
        case 'failWithId':
          o.returned.add(phys(i));
          throw markCreatedBeforeFailure(new Error(`post-create step of ${logicalId} failed`), logicalId, TYPE, phys(i));
        default:
          throw new Error(`create of ${logicalId} failed`);
      }
    }),
    update: vi.fn(),
    delete: vi.fn(async (_logicalId: string, physicalId: string) => {
      o.deleted.add(physicalId);
    }),
  };
  let saveCalls = 0;
  /** The ETag of `state.json` on S3: `getState`'s until this process writes it. */
  let storedEtag = 'e0';
  let ownWrite = false;
  const saveState = vi.fn(
    async (_s: string, _r: string, state: StackState, opts: { expectedEtag?: string } = {}) => {
      const call = saveCalls++;
      o.saveCalls = saveCalls;
      const ids = new Set(Object.values(state.resources).map((r) => r.physicalId));
      await s.schedule(Promise.resolve(), `save ${call}`);
      if (sc.failingSaves.includes(call)) {
        o.hardSaveFailures++;
        throw new Error(`save ${call} failed`);
      }
      if (opts.expectedEtag !== undefined && opts.expectedEtag !== storedEtag) {
        throw Object.assign(new Error('At least one of the pre-conditions you specified did not hold'), {
          name: 'PreconditionFailed',
          $metadata: { httpStatusCode: 412 },
        });
      }
      storedEtag = `etag-${call}`;
      ownWrite = true;
      o.saves.push({ ids, afterDelete: o.deleted.size > 0 });
      if (sc.lostAck === call) throw new Error(`save ${call}: the answer was lost`);
      return storedEtag;
    }
  );
  const currentState: StackState = {
    version: 8,
    stackName: STACK,
    region: 'us-east-1',
    resources: {},
    outputs: {},
    lastModified: Date.now(),
  };
  const changes = new Map<string, ResourceChange>(
    Array.from({ length: sc.n }, (_, i) => [
      lid(i),
      {
        logicalId: lid(i),
        changeType: 'CREATE',
        resourceType: TYPE,
        desiredProperties: {},
        propertyChanges: [],
      } as unknown as ResourceChange,
    ])
  );
  const levels: string[][] = [];
  const depth = (i: number): number => Math.max(-1, ...sc.deps[i]!.map(depth)) + 1;
  for (let i = 0; i < sc.n; i++) (levels[depth(i)] ??= []).push(lid(i));
  return new DeployEngine(
    {
      getState: vi.fn().mockResolvedValue({ state: currentState, etag: 'e0' }),
      saveState,
      // Every record in this test is this process's own write.
      readOwnStateWrite: vi.fn(async () =>
        ownWrite ? { kind: 'own', etag: storedEtag } : { kind: 'foreign' }
      ),
      stackRef: vi.fn((name: string, region: string) => `${name} (${region})`),
      stackInstanceIdForFirstWrite: vi.fn().mockResolvedValue('00000000-0000-4000-8000-000000000000'),
      listStacks: vi.fn().mockResolvedValue([]),
      // A create can settle while a segment is being written (#7528).
      appendRollbackJournalSegment: vi.fn(async (_s: string, _r: string, segment: unknown) => {
        const copy: unknown = JSON.parse(JSON.stringify(segment));
        await s.schedule(Promise.resolve(), 'journal write');
        o.segments.push(copy);
      }),
      // #7528's amend of the newest segment, which must be the one matched.
      setRollbackJournalFailedOperations: vi.fn(
        async (
          _s: string,
          _r: string,
          failedOperations: unknown[],
          match: (segment: never) => boolean
        ) => {
          const copy: unknown = JSON.parse(JSON.stringify(failedOperations));
          await s.schedule(Promise.resolve(), 'journal amend');
          const newest = o.segments.at(-1) as Record<string, unknown> | undefined;
          if (newest === undefined || !match(newest as never)) throw new Error('newest segment not matched');
          newest['failedOperations'] = copy;
        }
      ),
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
      getExecutionLevels: vi.fn().mockReturnValue(levels),
      getDirectDependencies: vi.fn((_dag: unknown, id: string) => sc.deps[indexOf(id)]!.map(lid)),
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
    { concurrency: sc.concurrency, noRollback: false },
    'us-east-1'
  );
}

describe('deploy engine save chain and force-quit flush properties (specs/tla/dag/CdkdDag.tla)', () => {
  beforeEach(() => {
    void startForceQuitFlushes().done;
    ctl.s = undefined;
    ctl.windows = new Set();
  });

  it('no resource a create returned is lost at exit, and saves never regress', async () => {
    await fc.assert(
      fc.asyncProperty(scenarioArb, fc.scheduler(), async (sc, s) => {
        void startForceQuitFlushes().done;
        ctl.s = s;
        ctl.windows = new Set(sc.window.flatMap((w, i) => (w ? [lid(i)] : [])));
        const o: Observed = {
          returned: new Set(),
          deleted: new Set(),
          saves: [],
          segments: [],
          hardSaveFailures: 0,
          saveCalls: 0,
        };
        const template: CloudFormationTemplate = {
          Resources: Object.fromEntries(
            Array.from({ length: sc.n }, (_, i) => [lid(i), { Type: TYPE, Properties: {} }])
          ),
        };

        let atExit: ReturnType<typeof snapshot> | undefined;
        let flushDone: Promise<void> | undefined;
        if (sc.forceQuit) {
          // The second Ctrl+C lands between any two releases; the CLI exits
          // once every flush is done, so that is when the invariant is read.
          void s.schedule(Promise.resolve(), 'force-quit').then(() => {
            flushDone = startForceQuitFlushes().done.then(() => {
              atExit = snapshot(o);
            });
          });
        }
        let deployError: unknown;
        const deploying = buildEngine(sc, s, o)
          .deploy(STACK, template)
          .then(
            () => true,
            (error: unknown) => {
              deployError = error;
              return false;
            }
          );
        await s.waitFor(deploying.then(async () => flushDone));
        atExit ??= snapshot(o);

        const lost = [...atExit.returned].filter(
          (p) => !atExit!.deleted.has(p) && !atExit!.persisted.has(p) && !atExit!.journal.has(p)
        );
        expect(lost, 'NoLostLearnedResource: created, never deleted, in neither state.json nor the journal').toEqual([]);

        // A save whose answer was lost is no failure, unless it is the LAST
        // save call: the final save (whose error the deploy reports) or the
        // re-save's own retry (the deploy then journals and fails although
        // state landed, conservatively). Otherwise, with every create made and
        // no save refused by S3 itself, the deploy succeeds.
        const finalAnswerLost = sc.lostAck !== null && sc.lostAck === o.saveCalls - 1;
        if (
          !sc.forceQuit &&
          sc.create.every((c) => c === 'ok') &&
          o.hardSaveFailures === 0 &&
          !finalAnswerLost
        ) {
          expect(
            await deploying,
            `a deploy with no failure succeeds; it threw: ${deployError instanceof Error ? deployError.message : String(deployError)}`
          ).toBe(true);
        }

        const forward = o.saves.filter((x) => !x.afterDelete);
        for (let k = 1; k < forward.length; k++) {
          const dropped = [...forward[k - 1]!.ids].filter((p) => !forward[k]!.ids.has(p));
          expect(dropped, `SaveMonotone: save ${k} dropped records an earlier save persisted`).toEqual([]);
        }
      }),
      { seed: SEED, numRuns: NUM_RUNS, timeout: RUN_TIMEOUT_MS }
    );
  }, SHRINK_BUDGET_MS);
});
