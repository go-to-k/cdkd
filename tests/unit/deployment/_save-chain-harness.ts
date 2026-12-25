/**
 * The save-chain property harness (specs/tla/dag/CdkdDag.tla): the real
 * `DeployEngine.deploy` over a fake backend whose creates, `state.json`
 * saves and journal writes each wait on a scheduler release. Shared by the
 * property test (`deploy-engine-save-chain-pbt.test.ts`, which
 * documents the invariants) and the model-based test (`dag-mbt.test.ts`).
 * The importing test file mocks the modules it drives; the noecho mock reads
 * `_save-chain-hooks.ts`.
 */
import { vi } from 'vite-plus/test';
import fc from 'fast-check';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { markCreatedBeforeFailure } from '../../../src/provisioning/auxiliary-failure.js';
import type { ResourceChange, StackState } from '../../../src/types/state.js';

export const TYPE = 'AWS::AppSync::Resolver';
export const STACK = 'save-chain-properties-test';

export type CreateOutcome = 'ok' | 'failNoId' | 'failWithId';

export interface Scenario {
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

export const scenarioArb: fc.Arbitrary<Scenario> = fc.integer({ min: 1, max: 5 }).chain((n) =>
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

export const lid = (i: number): string => `R${i}`;
export const phys = (i: number): string => `phys-R${i}`;

/** Every `physicalId` string anywhere inside `value`. */
export function physicalIds(value: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const v of value) physicalIds(v, out);
  else if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (k === 'physicalId' && typeof v === 'string') out.add(v);
      else physicalIds(v, out);
    }
  }
  return out;
}

export interface Observed {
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

export function snapshot(o: Observed): { returned: Set<string>; deleted: Set<string>; persisted: Set<string>; journal: Set<string> } {
  return {
    returned: new Set(o.returned),
    deleted: new Set(o.deleted),
    persisted: new Set(o.saves.at(-1)?.ids ?? []),
    journal: physicalIds(o.segments),
  };
}

export function buildEngine(sc: Scenario, s: fc.Scheduler, o: Observed): DeployEngine {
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
      listRetiringExports: vi.fn().mockResolvedValue(undefined),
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
