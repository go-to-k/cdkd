/**
 * go-to-k/cdkd#8842 (recurrence of #6374), the class: after any rollback, an
 * entry of `supersededResources` names a copy that is still in AWS and that no
 * record holds. A stale one makes the next deploy delete whatever took that
 * name since, another stack's resource included.
 *
 * Generated: one to four stacked failed deploys, each giving up to three
 * resources another name (create-first, the old copy's delete deferred), one
 * an earlier copy had included, of a type whose id is its name or one AWS
 * mints. The first deploy may be the stack's first, creating them. Old copies
 * may be deleted by hand before the rollback, and AWS may refuse deletes and
 * creates for a while, which stops the command partway and re-runs it from the
 * record it SAVED. Every entry point
 * that saves such a list runs: `cdkd rollback`, a nested child's revert, and
 * the automatic rollback of the newest deploy. The oracle reads only the fake
 * AWS and the saved record.
 *
 * Property twin of `NoStaleSuperseded` in `specs/tla/superseded-entries`.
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

import { rewriteResourceReferences } from '../../../src/analyzer/orphan-rewriter.js';
import { TemplateParser } from '../../../src/analyzer/template-parser.js';
import { buildStackState } from '../../../src/cli/commands/import/stack-state.js';
import { rollbackCommand } from '../../../src/cli/commands/rollback.js';
import { performRollback, type RollbackDeps } from '../../../src/deployment/deploy-engine/rollback.js';
import { SecretsRunState } from '../../../src/deployment/deploy-engine/masking.js';
import { revertNestedChildFromJournal } from '../../../src/deployment/nested-child-journal.js';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor.js';
import {
  addSuperseded,
  dropHeldSuperseded,
  supersededAfterRollback,
} from '../../../src/deployment/superseded-resources.js';
import { removeMovedRecords } from '../../../src/state/logical-id-rename.js';
import { withRecreatedId } from '../../../src/deployment/rollback-executor/plan/classify.js';
import { replayMovesOf } from '../../../src/deployment/rollback-executor/revision-readers.js';
import { popRollbackJournalSegment } from '../../../src/state/s3-state-backend/rollback-journal.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import { getLogger } from '../../../src/utils/logger.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import type { ResourceState, StackState, SupersededResourceRecord } from '../../../src/types/state.js';

const SEED = Number(process.env['CDKD_PBT_SEED'] ?? 8842);
const NUM_RUNS = Number(process.env['CDKD_PBT_RUNS'] ?? 300);
const REGION = 'us-east-1';
/** Its id is its name. */
const NAMED = 'AWS::SSM::Parameter';
/** AWS mints its id. */
const MINTED = 'AWS::SNS::Subscription';

interface Plan {
  /** Whether the first deploy creates the stack, and fails. */
  initial: boolean;
  /** Per resource: its type and the name (by number) each deploy gives it. */
  resources: Array<{ minted: boolean; names: number[] }>;
  /** Old copies deleted by hand before the rollback, by position. */
  goneByHand: number[];
  /** How many deletes AWS refuses before it takes them again. */
  refusals: number;
  /** Whether a refused delete ran all the same: only its answer was lost. */
  answersLost: boolean;
  /** How many re-creates AWS refuses before it takes them again. */
  createRefusals: number;
}

const planOf = (segments: number): fc.Arbitrary<Plan> =>
  fc.record({
    initial: fc.boolean(),
    resources: fc.array(
      fc.record({
        minted: fc.boolean(),
        names: fc.array(fc.nat({ max: 3 }), { minLength: segments, maxLength: segments }),
      }),
      { minLength: 1, maxLength: 3 }
    ),
    goneByHand: fc.array(fc.nat({ max: 8 }), { maxLength: 2 }),
    refusals: fc.nat({ max: 2 }),
    answersLost: fc.boolean(),
    createRefusals: fc.nat({ max: 2 }),
  });
const anyPlan = fc.integer({ min: 1, max: 4 }).chain(planOf);

interface World {
  live: Map<string, Record<string, unknown>>;
  /** The ids AWS answered as gone, minus those created again since. */
  seenGone: Set<string>;
  /** The ids whose delete ran but answered an error: still owed, as far as cdkd can tell. */
  lost: Set<string>;
  state: StackState;
  segments: Array<{ runId: string; initialDeploy: boolean; operations: CompletedOperation[] }>;
}

/** The failed deploys of `plan`, run against a fake AWS `holder.provider` serves. */
function forward(plan: Plan): World {
  const live = new Map<string, Record<string, unknown>>();
  let minted = 0;
  let { refusals, createRefusals } = plan;
  const seenGone = new Set<string>();
  const lost = new Set<string>();
  const refused = (type: string, id: string, code: string): ProvisioningError =>
    new ProvisioningError(
      `test: ${code}`,
      type,
      id,
      undefined,
      Object.assign(new Error('refused for now'), { name: code, $metadata: { httpStatusCode: 400 } })
    );
  const put = (type: string, properties: Record<string, unknown>): string => {
    const id = type === MINTED ? `minted-${++minted}` : String(properties['Name']);
    if (live.has(id)) throw new Error(`test: ${id} is taken`);
    live.set(id, properties);
    seenGone.delete(id);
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
  const host: Pick<StackState, 'supersededResources'> = {};
  const typeOf = (r: Plan['resources'][number]): string => (r.minted ? MINTED : NAMED);
  if (!plan.initial) {
    plan.resources.forEach((r, i) => {
      resources[`R${i}`] = record(typeOf(r), `r${i}-v0`);
    });
  }
  const segments = (plan.resources[0]?.names ?? []).map((_, deploy) => {
    dropHeldSuperseded(host, resources);
    const operations: CompletedOperation[] = [];
    plan.resources.forEach((r, i) => {
      const logicalId = `R${i}`;
      const name = `r${i}-v${r.names[deploy]}`;
      const old = resources[logicalId];
      if (old?.properties['Name'] === name) return;
      // A name an old copy still holds is free only once that copy is gone.
      if (!r.minted) live.delete(name);
      const next = record(typeOf(r), name);
      resources[logicalId] = next;
      const base = {
        logicalId,
        resourceType: next.resourceType,
        provisionedBy: 'sdk',
        physicalId: next.physicalId,
        properties: next.properties,
      };
      if (old === undefined) {
        operations.push({ ...base, changeType: 'CREATE' } as CompletedOperation);
        return;
      }
      addSuperseded(host, { logicalId, supersededAt: deploy + 1, state: old });
      operations.push({
        ...base,
        changeType: 'UPDATE',
        previousState: old,
        previousResourceType: old.resourceType,
        wasReplaced: true,
        oldResourceRetained: false,
        oldDeletedBeforeCreate: false,
        oldResourceMaySurvive: 'deferred',
      } as CompletedOperation);
    });
    return { runId: `run-${deploy}`, initialDeploy: plan.initial && deploy === 0, operations };
  });
  const superseded = host.supersededResources ?? [];
  const held = new Set(Object.values(resources).map((r) => r.physicalId));
  for (const at of plan.goneByHand) {
    const id = superseded[at]?.state.physicalId;
    if (id !== undefined && !held.has(id)) live.delete(id);
  }
  holder.provider = {
    create: async (id: string, type: string, properties: Record<string, unknown>) => {
      if (createRefusals > 0) {
        createRefusals--;
        throw refused(type, id, 'AccessDeniedException');
      }
      return { physicalId: put(type, properties), attributes: {} };
    },
    update: async () => {
      throw new Error('test: no in-place update expected');
    },
    delete: async (id: string, physicalId: string, type: string) => {
      if (refusals > 0) {
        refusals--;
        if (plan.answersLost) {
          live.delete(physicalId);
          lost.add(physicalId);
        }
        throw refused(type, id, 'ConflictException');
      }
      live.delete(physicalId);
    },
    readCurrentState: async (physicalId: string) => {
      const found = live.get(physicalId);
      if (found === undefined) seenGone.add(physicalId);
      return found ?? RESOURCE_NOT_FOUND;
    },
  };
  return {
    live,
    seenGone,
    lost,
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
  expect(entries.filter((id) => !world.live.has(id) && !world.lost.has(id)), 'entries naming nothing in AWS').toEqual([]);
  expect(entries.filter((id) => held.includes(id)), 'entries a record holds').toEqual([]);
  expect(
    [...held, ...entries].filter((id) => world.live.has(id)).sort(),
    'every live copy is tracked'
  ).toEqual([...world.live.keys()].sort());
}

const originalNames = (plan: Plan): string[] =>
  plan.initial ? [] : plan.resources.map((_, i) => `r${i}-v0`);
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
          })),
        };
        let saved = structuredClone(world.state);
        let deleted = false;
        const untracked: string[] = [];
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
            listTopLevelPrefixes: async () => [],
            getRegistryMarker: async () => null,
            claimRegistryMarker: async () => 'claimed',
            listStacks: async () => [{ stackName: 'S', region: REGION }],
            listRawKeys: async () => [],
            getState: async (name: string) =>
              name === 'S' && !deleted ? { state: structuredClone(saved), etag: 'e' } : null,
            loadRollbackJournal: async () =>
              journal.segments.length === 0 ? null : structuredClone(journal),
            purgeRollbackJournalVersions: async () => undefined,
            rollbackJournalReadAbsent: () => false,
            warmConnections: async () => undefined,
            saveState: async (_s: string, _r: string, body: StackState) => {
              saved = structuredClone(body);
              // A run killed right after any save leaves no live copy untracked.
              const names = new Set([
                ...Object.values(saved.resources).map((r) => r.physicalId),
                ...(saved.supersededResources ?? []).map((e) => e.state.physicalId),
              ]);
              untracked.push(...[...world.live.keys()].filter((id) => !names.has(id)));
              return 'e';
            },
            popRollbackJournalSegment: (stack: string, region: string, moves?: never) =>
              popRollbackJournalSegment.call(journalStore as never, stack, region, moves),
            setRollbackJournalFailedOperations: async () => undefined,
            deleteState: async () => {
              deleted = true;
            },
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
        const info = vi.mocked(getLogger().info);
        for (let run = 0; run < 10 && journal.segments.length > 0; run++) {
          info.mockClear();
          const before = Object.entries(saved.resources);
          await rollbackCommand('S', { statePrefix: 'cdkd', verbose: false, force: true } as never).catch(
            () => undefined
          );
          // The user confirms the plan: a resource it skips is never deleted.
          const lines = info.mock.calls.map((c) => String(c[0]));
          expect(lines.some((l) => l.includes('Segment 1/')), 'the plan was printed').toBe(true);
          const onlySkipped = (id: string): boolean => {
            const rows = lines.filter((l) => /^ +- /.test(l) && l.includes(` ${id} (`));
            return rows.length > 0 && rows.every((l) => l.includes('physical id changed'));
          };
          expect(
            before.filter(([id, r]) => onlySkipped(id) && !world.live.has(r.physicalId)),
            'deleted though the plan said skip'
          ).toEqual([]);
          // An op that stopped keeps its entries' copies live, so the
          // invariant holds after a partial run too.
          const entries = saved.supersededResources ?? [];
          if (!deleted) {
            const gone = entries.filter((e) => world.seenGone.has(e.state.physicalId));
            expect(gone, 'entries this rollback read as gone').toEqual([]);
          }
          if (!deleted && journal.segments.length < world.segments.length) {
            const held = new Set(Object.values(saved.resources).map((r) => r.physicalId));
            expect(entries.filter((e) => held.has(e.state.physicalId))).toEqual([]);
          }
        }
        expect(journal.segments).toEqual([]);
        expect(untracked, 'live copies a save left out').toEqual([]);
        // A deleted record tracks nothing, so nothing may be left in AWS.
        if (deleted) expect([...world.live.keys()], 'live under a deleted record').toEqual([]);
        expect(recordedNames(saved)).toEqual(originalNames(plan));
        expectNoStaleEntry(world, saved);
      }),
      {
        seed: SEED,
        numRuns: NUM_RUNS,
        // Stopped once the newer segment popped: only its moves tell the
        // re-run's plan that the first deploy's CREATE is still to delete.
        examples: [
          [
            {
              initial: true,
              resources: [{ minted: true, names: [0, 1] }],
              goneByHand: [0],
              refusals: 2,
              answersLost: false,
              createRefusals: 0,
            },
          ],
          // A -> B -> A, B gone: the re-created B's rollback loses the answer
          // of A's delete, and the older segment finds that A gone while its
          // re-create is refused, on every run.
          [
            {
              initial: false,
              resources: [{ minted: false, names: [1, 0] }],
              goneByHand: [1],
              refusals: 1,
              answersLost: true,
              createRefusals: 0,
            },
          ],
        ],
      }
    );
  }, 120_000);

  it("a nested child's revert over several segments of one run", async () => {
    await fc.assert(
      fc.asyncProperty(anyPlan, async (plan) => {
        // Segments of one run are replayed without the moves `cdkd rollback`
        // keeps (#7746), so a middle copy of a minted id that has to be
        // re-created is not this property's subject.
        const moved =
          (plan.resources[0]?.names.length ?? 0) > 1 && plan.resources.some((r) => r.minted);
        const world = forward({
          ...plan,
          createRefusals: 0,
          ...(moved && { goneByHand: [] }),
        });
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
          run: { runId: 'run', settled: new Map(), warnings: 0 },
          logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
        }).then(
          () => true,
          () => false
        );
        const tracked = new Set([
          ...Object.values(saved.resources).map((r) => r.physicalId),
          ...(saved.supersededResources ?? []).map((e) => e.state.physicalId),
        ]);
        expect([...world.live.keys()].filter((id) => !tracked.has(id)), 'untracked').toEqual([]);
        // A refused re-adopt fails the revert and keeps the journal.
        if (!reverted) return;

        expect(recordedNames(saved)).toEqual(originalNames(plan));
        expectNoStaleEntry(world, saved);
      }),
      { seed: SEED, numRuns: NUM_RUNS }
    );
  }, 120_000);

  it('the automatic rollback of the newest deploy, over what earlier ones left', async () => {
    await fc.assert(
      fc.asyncProperty(anyPlan, async (plan) => {
        const world = forward({ ...plan, createRefusals: 0 });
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
        // A refused re-adopt keeps the journal; the re-run is the first property.
        if (result.failures > 0) return;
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
        const undone = new Set(
          newest.operations.flatMap((op) => [op.physicalId, op.previousState?.physicalId])
        );
        const stale = saved
          .supersededResources!.map((e) => e.state.physicalId)
          .filter((id) => undone.has(id) && !world.live.has(id) && !world.lost.has(id));
        expect(stale).toEqual([]);
        const tracked = new Set([
          ...Object.values(resources).map((r) => r.physicalId),
          ...saved.supersededResources!.map((e) => e.state.physicalId),
        ]);
        expect([...world.live.keys()].filter((id) => !tracked.has(id)), 'untracked').toEqual([]);
        const held = new Set(Object.values(resources).map((r) => r.physicalId));
        expect(saved.supersededResources!.filter((e) => held.has(e.state.physicalId))).toEqual([]);
      }),
      { seed: SEED, numRuns: NUM_RUNS }
    );
  }, 120_000);

  it('deletes a re-created child under its re-created parent, never the journaled one', () => {
    const TYPE = 'AWS::ApiGateway::Authorizer';
    const op = {
      logicalId: 'A',
      changeType: 'CREATE',
      resourceType: TYPE,
      physicalId: 'auth-1',
      properties: { RestApiId: 'api-1' },
    } as CompletedOperation;
    const record = {
      physicalId: 'auth-2',
      resourceType: TYPE,
      properties: { RestApiId: 'api-2' },
      attributes: {},
      dependencies: ['Api'],
    } as ResourceState;
    const moves = replayMovesOf(
      new Map([
        ['A', new Map([['auth-1', 'auth-2']])],
        ['Api', new Map([['api-1', 'api-2']])],
      ])
    );
    expect(withRecreatedId(op, { A: record }, moves)).toMatchObject({
      physicalId: 'auth-2',
      properties: { RestApiId: 'api-2' },
    });
    // A later attempt's copy, which no replay moved, is not this op's.
    expect(withRecreatedId(op, { A: record }, replayMovesOf(new Map()))).toBe(op);
  });

  const NO_ECHO = { noEchoLeaves: [['Tag']] };
  const BUCKET = 'AWS::S3::Bucket';
  it.each([
    ["its generation, so another owner's is told apart", BUCKET, 'owned', {}, {}, ['generation-1']],
    ['no entry when its generation could not be read', BUCKET, 'unknown', {}, {}, []],
    ['no entry when the template retains it', NAMED, 'owned', { updateReplacePolicy: 'Retain' }, {}, []],
    ['no entry when a later run could not send its value', BUCKET, 'owned', NO_ECHO, { Tag: '***' }, []],
  ])('records a new copy whose delete failed with %s', async (_label, type, kind, extra, props, identities) => {
    const bucket = (physicalId: string): ResourceState => ({
      physicalId,
      resourceType: type,
      properties: { BucketName: physicalId },
      attributes: {},
      dependencies: [],
      provisionedBy: 'sdk',
    });
    const provider = {
      create: async () => ({ physicalId: 'old', attributes: {} }),
      delete: async (id: string) => {
        throw new ProvisioningError(
          'test: not empty',
          type,
          id,
          undefined,
          Object.assign(new Error('not empty'), { name: 'BucketNotEmpty' })
        );
      },
      readCurrentState: async () => RESOURCE_NOT_FOUND,
      replacedSurvivorIdentity: async (id: string) =>
        id !== 'new' ? { kind: 'gone' } : kind === 'owned' ? { kind, identity: 'generation-1' } : { kind },
    };
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => logger };
    const current = { ...bucket('new'), ...extra } as ResourceState;
    current.properties = { ...current.properties, ...props };
    const state = { resources: { B: current } } as unknown as StackState;
    const result = await performRollback(
      {
        options: { skipFinalSnapshot: true },
        logger,
        providerRegistry: {
          getProvider: () => provider,
          getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
        },
        stackRegion: REGION,
        recordEvent: () => undefined,
        recordedImports: () => [],
        recordedOutputReads: () => [],
        crossStackReadKeyNormalizer: () => (name: string) => name,
        secretsRun: () => new SecretsRunState(),
        resumedCreates: () => new Map(),
        userInterrupted: () => false,
      } as unknown as RollbackDeps,
      [
        {
          logicalId: 'B',
          changeType: 'UPDATE',
          resourceType: type,
          provisionedBy: 'sdk',
          physicalId: 'new',
          properties: { BucketName: 'new' },
          previousState: bucket('old'),
          previousResourceType: type,
          wasReplaced: true,
          oldResourceRetained: false,
          oldDeletedBeforeCreate: false,
        } as CompletedOperation,
      ],
      state.resources,
      'S',
      state
    );
    expect(result.superseded.map((e) => [e.state.physicalId, e.identity])).toEqual(
      identities.map((identity) => ['new', identity])
    );
  });

  it('cdkd import, orphan and refactor drop the entry of a copy a record holds, and no other', async () => {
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
    // An import that re-points X likewise.
    const imported = buildStackState(
      'S',
      REGION,
      [{ logicalId: 'X', resourceType: NAMED, outcome: 'imported', physicalId: 'z' }],
      new TemplateParser(),
      { Resources: { R: { Type: NAMED }, X: { Type: NAMED } } },
      state,
      true
    );
    expect(imported.resources['X']?.physicalId).toBe('z');
    expect(ids(imported)).toEqual(['a']);
    // `cdkd refactor` moving X to another stack likewise.
    expect(ids(removeMovedRecords(state, [{ from: 'X', to: 'Y' }]))).toEqual(['a']);
    expect(ids(state)).toEqual(['a', 'b']);
  });
});
