/**
 * go-to-k/cdkd#8842 (recurrence of #6374), the class: after any rollback, an
 * entry of `supersededResources` names a copy that is still in AWS and that no
 * record holds. A stale one makes the next deploy delete whatever took that
 * name since, another stack's resource included.
 *
 * Generated: one to four stacked failed deploys, each giving up to three
 * resources a new name (create-first, the old copy's delete deferred), of a
 * type whose id is its name or one AWS mints. Old copies may be deleted by
 * hand before the rollback, and deletes may fail for a while, which stops the
 * command partway and re-runs it from the record it SAVED. Every entry point
 * that saves such a list runs: `cdkd rollback`, a nested child's revert, and
 * the automatic rollback of the newest deploy. The oracle reads only the fake
 * AWS and the saved record.
 *
 * Property twin of `NoStaleSuperseded` in `specs/tla/segments`.
 */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import fc from 'fast-check';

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

import { rewriteResourceReferences } from '../../../src/analyzer/orphan-rewriter.js';
import { withoutHeld } from '../../../src/cli/commands/import/stack-state.js';
import { rollbackCommand } from '../../../src/cli/commands/rollback.js';
import { performRollback, type RollbackDeps } from '../../../src/deployment/deploy-engine/rollback.js';
import { SecretsRunState } from '../../../src/deployment/deploy-engine/masking.js';
import { revertNestedChildFromJournal } from '../../../src/deployment/nested-child-journal.js';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor.js';
import { supersededAfterRollback } from '../../../src/deployment/superseded-resources.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import type { ResourceState, StackState, SupersededResourceRecord } from '../../../src/types/state.js';

const SEED = Number(process.env['CDKD_PBT_SEED'] ?? 8842);
const NUM_RUNS = Number(process.env['CDKD_PBT_RUNS'] ?? 80);
const REGION = 'us-east-1';
/** Its id is its name. */
const NAMED = 'AWS::SSM::Parameter';
/** AWS mints its id. */
const MINTED = 'AWS::SNS::Subscription';

interface Plan {
  /** Per resource: its type and, per deploy, whether that deploy renames it. */
  resources: Array<{ minted: boolean; renames: boolean[] }>;
  /** Old copies deleted by hand before the rollback, by position. */
  goneByHand: number[];
  /** How many deletes AWS refuses before it takes them again. */
  refusals: number;
}

const planOf = (segments: number): fc.Arbitrary<Plan> =>
  fc.record({
    resources: fc.array(
      fc.record({
        minted: fc.boolean(),
        renames: fc.array(fc.boolean(), { minLength: segments, maxLength: segments }),
      }),
      { minLength: 1, maxLength: 3 }
    ),
    goneByHand: fc.array(fc.nat({ max: 8 }), { maxLength: 2 }),
    refusals: fc.nat({ max: 2 }),
  });
const anyPlan = fc.integer({ min: 1, max: 4 }).chain(planOf);

interface World {
  live: Map<string, Record<string, unknown>>;
  state: StackState;
  segments: Array<{ runId: string; operations: CompletedOperation[] }>;
}

/** The failed deploys of `plan`, run against a fake AWS `holder.provider` serves. */
function forward(plan: Plan): World {
  const live = new Map<string, Record<string, unknown>>();
  let minted = 0;
  let refusals = plan.refusals;
  const put = (type: string, properties: Record<string, unknown>): string => {
    const id = type === MINTED ? `minted-${++minted}` : String(properties['Name']);
    if (live.has(id)) throw new Error(`test: ${id} is taken`);
    live.set(id, properties);
    return id;
  };
  const record = (type: string, name: string): ResourceState => {
    const properties = { Name: name };
    return {
      physicalId: put(type, properties),
      resourceType: type,
      properties,
      attributes: {},
      dependencies: [],
      provisionedBy: 'sdk',
    };
  };
  const resources: Record<string, ResourceState> = {};
  plan.resources.forEach((r, i) => {
    resources[`R${i}`] = record(r.minted ? MINTED : NAMED, `r${i}-v0`);
  });
  const superseded: SupersededResourceRecord[] = [];
  const segments = (plan.resources[0]?.renames ?? []).map((_, deploy) => {
    const operations: CompletedOperation[] = [];
    plan.resources.forEach((r, i) => {
      if (!r.renames[deploy]) return;
      const logicalId = `R${i}`;
      const old = resources[logicalId]!;
      const next = record(old.resourceType, `r${i}-v${deploy + 1}`);
      superseded.push({ logicalId, supersededAt: deploy + 1, state: old });
      resources[logicalId] = next;
      operations.push({
        logicalId,
        changeType: 'UPDATE',
        resourceType: old.resourceType,
        provisionedBy: 'sdk',
        physicalId: next.physicalId,
        properties: next.properties,
        previousState: old,
        previousResourceType: old.resourceType,
        wasReplaced: true,
        oldResourceRetained: false,
        oldDeletedBeforeCreate: false,
        oldResourceMaySurvive: 'deferred',
      } as CompletedOperation);
    });
    return { runId: `run-${deploy}`, operations };
  });
  for (const at of plan.goneByHand) {
    const entry = superseded[at];
    if (entry !== undefined) live.delete(entry.state.physicalId);
  }
  holder.provider = {
    create: async (_id: string, type: string, properties: Record<string, unknown>) => ({
      physicalId: put(type, properties),
      attributes: {},
    }),
    update: async () => {
      throw new Error('test: no in-place update expected');
    },
    delete: async (_id: string, physicalId: string) => {
      if (refusals > 0) {
        refusals--;
        throw Object.assign(new Error('test: refused for now'), { name: 'ConflictException' });
      }
      live.delete(physicalId);
    },
    readCurrentState: async (physicalId: string) => live.get(physicalId) ?? RESOURCE_NOT_FOUND,
  };
  return {
    live,
    state: {
      version: 10,
      stackName: 'S',
      region: REGION,
      resources,
      outputs: {},
      lastModified: 1,
      ...(superseded.length > 0 && { supersededResources: superseded }),
    } as StackState,
    segments,
  };
}

/** The saved record names every live copy once, and no entry is stale. */
function expectNoStaleEntry(world: World, saved: StackState): void {
  const held = Object.values(saved.resources).map((r) => r.physicalId);
  const entries = (saved.supersededResources ?? []).map((e) => e.state.physicalId);
  expect(entries.filter((id) => !world.live.has(id)), 'entries naming nothing in AWS').toEqual([]);
  expect(entries.filter((id) => held.includes(id)), 'entries a record holds').toEqual([]);
  expect([...held, ...entries].sort(), 'every live copy is tracked').toEqual([...world.live.keys()].sort());
}

const originalNames = (plan: Plan): string[] => plan.resources.map((_, i) => `r${i}-v0`);
const recordedNames = (state: StackState): unknown[] =>
  Object.keys(state.resources)
    .sort()
    .map((id) => state.resources[id]!.properties['Name']);

beforeEach(() => {
  setupMock.mockReset();
});

describe('#8842 class: no rollback leaves an entry for a copy that is gone or taken back', () => {
  it('cdkd rollback over stacked segments, re-run until the journal empties', async () => {
    await fc.assert(
      fc.asyncProperty(anyPlan, async (plan) => {
        const world = forward(plan);
        const journal = {
          journalVersion: 1,
          stackName: 'S',
          region: REGION,
          segments: world.segments.map((s) => ({
            ...s,
            timestamp: 1,
            reason: 'no-rollback-failure',
            initialDeploy: false,
          })),
        };
        let saved = structuredClone(world.state);
        setupMock.mockImplementation(async () => ({
          stateBackend: {
            listTopLevelPrefixes: async () => [],
            getRegistryMarker: async () => null,
            claimRegistryMarker: async () => 'claimed',
            listStacks: async () => [{ stackName: 'S', region: REGION }],
            listRawKeys: async () => [],
            getState: async (name: string) =>
              name === 'S' ? { state: structuredClone(saved), etag: 'e' } : null,
            loadRollbackJournal: async () =>
              journal.segments.length === 0 ? null : structuredClone(journal),
            purgeRollbackJournalVersions: async () => undefined,
            rollbackJournalReadAbsent: () => false,
            warmConnections: async () => undefined,
            saveState: async (_s: string, _r: string, body: StackState) => {
              saved = structuredClone(body);
              return 'e';
            },
            popRollbackJournalSegment: async () => {
              journal.segments.pop();
              return journal.segments.length;
            },
            setRollbackJournalFailedOperations: async () => undefined,
            deleteState: async () => undefined,
            loadCreateTokenLedger: async () => null,
            deleteRollbackJournal: async () => {
              journal.segments.length = 0;
            },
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
          exportIndexStore: {},
          dispose: () => undefined,
        }));
        for (let run = 0; run < 8 && journal.segments.length > 0; run++) {
          await rollbackCommand('S', { statePrefix: 'cdkd', verbose: false, force: true } as never).catch(
            () => undefined
          );
          // An op that stopped keeps its entries' copies live, so the
          // invariant holds after a partial run too.
          if (journal.segments.length < world.segments.length) {
            const entries = saved.supersededResources ?? [];
            const held = new Set(Object.values(saved.resources).map((r) => r.physicalId));
            expect(entries.filter((e) => held.has(e.state.physicalId))).toEqual([]);
          }
        }
        expect(journal.segments).toEqual([]);
        expect(recordedNames(saved)).toEqual(originalNames(plan));
        expectNoStaleEntry(world, saved);
      }),
      { seed: SEED, numRuns: NUM_RUNS }
    );
  });

  it("a nested child's revert over several segments of one run", async () => {
    await fc.assert(
      fc.asyncProperty(anyPlan, async (plan) => {
        // Several replacing segments of one run are replayed without the moves
        // `cdkd rollback` keeps (#7746), so a middle copy that has to be
        // re-created under another id is not this property's subject.
        const several = (plan.resources[0]?.renames.length ?? 0) > 1;
        const world = forward({ ...plan, refusals: 0, ...(several && { goneByHand: [] }) });
        let saved = structuredClone(world.state);
        const stateBackend = {
          getState: async () => ({ state: structuredClone(world.state), etag: 'e' }),
          loadRollbackJournal: async () => ({
            segments: world.segments.map((s) => ({
              ...s,
              runId: 'run',
              timestamp: 1,
              reason: 'nested-pending-parent',
              initialDeploy: false,
            })),
          }),
          saveState: async (_s: string, _r: string, body: StackState) => {
            saved = structuredClone(body);
            return 'e';
          },
          readOwnStateWrite: async () => ({ kind: 'own', etag: 'e' }),
          stackRef: (stack: string, region: string) => `${stack} (${region})`,
          loadCreateTokenLedger: async () => null,
          saveCreateTokenLedger: async () => undefined,
        };
        await revertNestedChildFromJournal({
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
          run: { runId: 'run', settled: new Map(), warnings: 0 },
          logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
        });
        expect(recordedNames(saved)).toEqual(originalNames(plan));
        expectNoStaleEntry(world, saved);
      }),
      { seed: SEED, numRuns: NUM_RUNS }
    );
  });

  it('the automatic rollback of the newest deploy, over what earlier ones left', async () => {
    await fc.assert(
      fc.asyncProperty(anyPlan, async (plan) => {
        const world = forward({ ...plan, refusals: 0 });
        const current = structuredClone(world.state);
        const resources = structuredClone(world.state.resources);
        const newest = world.segments.at(-1)!;
        const secretsRun = new SecretsRunState();
        const deps = {
          options: { skipFinalSnapshot: true },
          logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => deps.logger },
          providerRegistry: { getProviderFor: () => ({ provider: holder.provider, provisionedBy: 'sdk' }) },
          stackRegion: REGION,
          recordEvent: () => undefined,
          recordedImports: () => [],
          recordedOutputReads: () => [],
          crossStackReadKeyNormalizer: () => (name: string) => name,
          secretsRun: () => secretsRun,
          resumedCreates: () => new Map(),
          userInterrupted: () => false,
        } as unknown as RollbackDeps;
        const result = await performRollback(deps, newest.operations, resources, 'S', current);
        expect(result.failures).toBe(0);
        const saved: StackState = {
          ...current,
          resources,
          supersededResources: supersededAfterRollback(
            current,
            { supersededResources: result.superseded },
            resources
          ).supersededResources ?? [],
        };
        // Copies deleted by hand under an OLDER deploy's entry were never read
        // by this rollback, so only what it undid is judged.
        const undone = new Set(newest.operations.map((op) => op.previousState!.physicalId));
        const stale = saved
          .supersededResources!.map((e) => e.state.physicalId)
          .filter((id) => undone.has(id));
        expect(stale).toEqual([]);
      }),
      { seed: SEED, numRuns: NUM_RUNS }
    );
  });

  it('cdkd import and cdkd orphan drop the entry of a copy a record holds, and no other', async () => {
    const rec = (physicalId: string): ResourceState => ({
      physicalId,
      resourceType: NAMED,
      properties: { Name: physicalId },
      attributes: {},
      dependencies: [],
    });
    const entry = (physicalId: string): SupersededResourceRecord => ({
      logicalId: 'R',
      supersededAt: 1,
      state: rec(physicalId),
    });
    const state = {
      version: 10,
      stackName: 'S',
      region: REGION,
      resources: { R: rec('c'), X: rec('b') },
      outputs: {},
      lastModified: 1,
      supersededResources: [entry('a'), entry('b')],
    } as StackState;
    const ids = (s: StackState): string[] => (s.supersededResources ?? []).map((e) => e.state.physicalId);

    // X took the old copy `b` back; orphaning X must leave `b` alone for good.
    const orphaned = await rewriteResourceReferences(state, ['X'], {} as never, { force: true });
    expect(Object.keys(orphaned.state.resources)).toEqual(['R']);
    expect(ids(orphaned.state)).toEqual(['a']);
    // An import that re-points X, or takes `a` back, likewise.
    expect(ids(withoutHeld(state, { R: rec('c'), X: rec('z') }))).toEqual(['a']);
    expect(ids(withoutHeld(state, { R: rec('a'), X: rec('z') }))).toEqual([]);
    expect(ids(state)).toEqual(['a', 'b']);
  });
});
