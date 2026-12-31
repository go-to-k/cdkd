import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import fc from 'fast-check';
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
import {
  addRollbackJournalEvidence,
  popRollbackJournalSegment,
} from '../../../src/state/s3-state-backend/rollback-journal.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import { getLogger } from '../../../src/utils/logger.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import type { ResourceState, StackState, SupersededResourceRecord } from '../../../src/types/state.js';
import type { RollbackJournal } from '../../../src/types/rollback-journal.js';

const SEED = Number(process.env['CDKD_PBT_SEED'] ?? 8842);
const NUM_RUNS = Number(process.env['CDKD_PBT_RUNS'] ?? 300);
const REGION = 'us-east-1';
const NAMED = 'AWS::SSM::Parameter';
const MINTED = 'AWS::SNS::Subscription';

interface Plan {
  initial: boolean;
  resources: Array<{ minted: boolean; names: number[] }>;
  goneByHand: number[];
  refusals: number;
  answersLost: boolean;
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
  seenGone: Set<string>;
  lost: Set<string>;
  state: StackState;
  segments: Array<{ runId: string; initialDeploy: boolean; operations: CompletedOperation[] }>;
}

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
      if (!r.minted) live.delete(name);
      const next = record(typeOf(r), name);
      resources[logicalId] = next;
      const base = {
        logicalId,
        resourceType: next.resourceType,
        provisionedBy: 'sdk',
        physicalId: next.physicalId,
        properties: next.properties,
        // As the engine journals it: the template dependencies the new copy may read.
        reads: [],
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
        const evidenceSeen = new Set<string>();
        const evidenceAfterState: string[] = [];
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
              popRollbackJournalSegment: (stack, region, moves) =>
                popRollbackJournalSegment.call(journalStore as never, stack, region, moves),
              addRollbackJournalEvidence: (stack, region, evidence, at) => {
                // A copy's evidence is saved before the state save that records it.
                const recorded = new Set(Object.values(saved.resources).map((r) => r.physicalId));
                for (const id of Object.values(evidence.recreatedCopies ?? {}).flatMap((p) => Object.values(p))) {
                  if (!evidenceSeen.has(id) && recorded.has(id)) evidenceAfterState.push(id);
                  evidenceSeen.add(id);
                }
                return addRollbackJournalEvidence.call(journalStore as never, stack, region, evidence, at);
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
              name === 'S' && !deleted ? { state: structuredClone(saved), etag: 'e' } : null,
            purgeRollbackJournalVersions: async () => undefined,
            rollbackJournalReadAbsent: () => false,
            warmConnections: async () => undefined,
            saveState: async (_s: string, _r: string, body: StackState) => {
              saved = structuredClone(body);
              const names = new Set([
                ...Object.values(saved.resources).map((r) => r.physicalId),
                ...(saved.supersededResources ?? []).map((e) => e.state.physicalId),
              ]);
              untracked.push(...[...world.live.keys()].filter((id) => !names.has(id)));
              return 'e';
            },
            deleteState: async () => {
              deleted = true;
            },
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
        const info = vi.mocked(getLogger().info);
        const warn = vi.mocked(getLogger().warn);
        // A copy only an earlier run re-created under a reusable name is left, journal kept (#9741).
        let leftAcrossRuns = false;
        for (let run = 0; run < 10 && journal.segments.length > 0 && !leftAcrossRuns; run++) {
          info.mockClear();
          warn.mockClear();
          const before = Object.entries(saved.resources);
          await rollbackCommand('S', { statePrefix: 'cdkd', verbose: false, force: true } as never).catch(
            () => undefined
          );
          const lines = info.mock.calls.map((c) => String(c[0]));
          leftAcrossRuns = warn.mock.calls.some((c) => String(c[0]).includes('(ids are reused)'));
          expect(lines.some((l) => l.includes('Segment 1/')), 'the plan was printed').toBe(true);
          const onlySkipped = (id: string): boolean => {
            const rows = lines.filter((l) => /^ +- /.test(l) && l.includes(` ${id} (`));
            return rows.length > 0 && rows.every((l) => l.includes('physical id changed'));
          };
          expect(
            before.filter(([id, r]) => onlySkipped(id) && !world.live.has(r.physicalId)),
            'deleted though the plan said skip'
          ).toEqual([]);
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
        if (!leftAcrossRuns) expect(journal.segments).toEqual([]);
        // A re-create's evidence is saved before the state save that records its copy (#9446).
        expect(evidenceAfterState, 'evidence saved after the state that records its copy').toEqual([]);
        expect(untracked, 'live copies a save left out').toEqual([]);
        if (deleted) expect([...world.live.keys()], 'live under a deleted record').toEqual([]);
        // Left for `cdkd deploy` (#9741): the records stay where the earlier run's re-create put them.
        if (!leftAcrossRuns) {
          expect(recordedNames(saved)).toEqual(originalNames(plan));
          expectNoStaleEntry(world, saved);
        }
      }),
      {
        seed: SEED,
        numRuns: NUM_RUNS,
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
    let reachedRevert = 0;
    await fc.assert(
      fc.asyncProperty(anyPlan, async (plan) => {
        // Replay here lacks `cdkd rollback`'s kept moves, so re-creating a minted id's middle copy
        // is out of scope.
        const moved =
          (plan.resources[0]?.names.length ?? 0) > 1 && plan.resources.some((r) => r.minted);
        const world = forward({
          ...plan,
          createRefusals: 0,
          ...(moved && { goneByHand: [] }),
        });
        let saved = structuredClone(world.state);
        const stateBackend = {
          ...rollbackJournalFake({
            loadRollbackJournal: async () =>
              ({
                segments: world.segments.map((s) => ({
                  ...s,
                  runId: 'run',
                  timestamp: 1,
                  reason: 'nested-pending-parent',
                  initialDeploy: false,
                })),
              }) as RollbackJournal,
            addRollbackJournalEvidence: async () => undefined,
          }),
          getState: async () => ({ state: structuredClone(world.state), etag: 'e' }),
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
          run: { runId: 'run', settled: new Map(), journaled: true, warnings: 0 },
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
        if (!reverted) return;
        reachedRevert++;

        expect(recordedNames(saved)).toEqual(originalNames(plan));
        expectNoStaleEntry(world, saved);
      }),
      { seed: SEED, numRuns: NUM_RUNS }
    );
    // A fake that throws on a journal method it lacks makes every run end in `reverted = false`.
    expect(reachedRevert, 'the success path was never reached').toBeGreaterThan(0);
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
        // Judge only what this rollback undid: it never reads hand-deleted copies under older
        // deploys' entries.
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
    const revisionMoves = new Map([
      ['A', new Map([['auth-1', 'auth-2']])],
      ['Api', new Map([['api-1', 'api-2']])],
    ]);
    // The re-create's own evidence (#9446), not the move, ties auth-2 to the journaled auth-1.
    expect(withRecreatedId(op, { A: record }, replayMovesOf(revisionMoves))).toBe(op);
    const moves = replayMovesOf(revisionMoves);
    moves.noteOwned!('A', 'auth-1', 'auth-2');
    expect(withRecreatedId(op, { A: record }, moves)).toMatchObject({
      physicalId: 'auth-2',
      properties: { RestApiId: 'api-2' },
    });
    expect(withRecreatedId(op, { A: record }, replayMovesOf(new Map()))).toBe(op);
  });

  const NO_ECHO = { noEchoLeaves: [['Tag']] };
  const BUCKET = 'AWS::S3::Bucket';
  it.each([
    ["its generation, so another owner's is told apart", BUCKET, 'owned', {}, {}, ['generation-1']],
    ['no entry when its generation could not be read', BUCKET, 'unknown', {}, {}, []],
    ['no entry when the template retains it', NAMED, 'owned', { updateReplacePolicy: 'Retain' }, {}, []],
    ['its NoEcho mask, as state holds it', BUCKET, 'owned', NO_ECHO, { Tag: '***' }, ['generation-1']],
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

    const orphaned = await rewriteResourceReferences(state, ['X'], {} as never, { force: true });
    expect(Object.keys(orphaned.state.resources)).toEqual(['R']);
    expect(ids(orphaned.state)).toEqual(['a']);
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
    expect(ids(removeMovedRecords(state, [{ from: 'X', to: 'Y' }]))).toEqual(['a']);
    expect(ids(state)).toEqual(['a', 'b']);
  });
});
