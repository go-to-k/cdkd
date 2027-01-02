/**
 * go-to-k/cdkd#9548: the automatic rollback and a nested child's revert reach the same read before
 * re-creating an unstamped failed delete-first replacement's old copy under its old id: a copy the
 * saved record's identity names is not created again, one it does not name is refused unsent, and
 * a free id is created once. Each is driven through the driver's own entry point.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { rollbackJournalFake, type RollbackJournalFakeShape } from '../_rollback-journal-fake.js';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));
vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { performRollback } from '../../../src/deployment/deploy-engine/rollback.js';
import {
  revertNestedChildFromJournal,
  type NestedRevertRun,
} from '../../../src/deployment/nested-child-journal.js';
import type { FailedOperation } from '../../../src/deployment/rollback-executor.js';
import { RevertWriteMarks } from '../../../src/deployment/rollback-executor/revert-write-marks.js';
import type { RollbackStepSaves } from '../../../src/deployment/deploy-engine/rollback/step-saves.js';
import { RESOURCE_NOT_FOUND, type ResourceProvider } from '../../../src/types/resource.js';
import type { RollbackJournal, RollbackJournalSegment } from '../../../src/types/rollback-journal.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { RollbackInlinePolicyWriters } from '../../../src/deployment/inline-policy-claims.js';

const ROLE = 'AWS::IAM::Role';
const ID = 'my-role';
const OLD = 'rid-old';
const NEW = 'rid-new-1';
const REGION = 'us-east-1';

const record = (roleId: string): ResourceState => ({
  physicalId: ID,
  resourceType: ROLE,
  properties: { RoleName: ID, AssumeRolePolicyDocument: {} },
  attributes: { RoleId: roleId },
  dependencies: [],
  provisionedBy: 'sdk',
});

const TOKEN = 'token-1';
const MARKED = [{ Key: 'cdkd:rollback-recreate', Value: TOKEN }];

const failedOp = (
  forwardCopyLeft: boolean | 'absent' = false,
  token?: string
): FailedOperation =>
  ({
    logicalId: 'R',
    changeType: 'UPDATE',
    resourceType: ROLE,
    provisionedBy: 'sdk',
    physicalId: ID,
    previousState: record(OLD),
    oldDeletedBeforeCreate: true,
    attemptedProperties: { RoleName: ID, Description: 'v2' },
    ...(forwardCopyLeft !== 'absent' && { forwardCopyLeft }),
    ...(token !== undefined && { recreateToken: token }),
  }) as FailedOperation;

/** The record's RoleId, and what AWS holds under the name. */
const worlds = [
  { name: 'a copy the saved record names', saved: NEW, live: NEW as string | undefined, creates: 0, refused: false },
  {
    // The failed create's own copy, whose identity the forward's failure wrote into the record.
    name: 'the copy the failed create left, which the record names',
    saved: NEW,
    live: NEW as string | undefined,
    creates: 0,
    refused: true,
    forward: true,
  },
  {
    name: 'a copy the record names, journaled by an older cdkd',
    saved: NEW,
    live: NEW as string | undefined,
    creates: 0,
    refused: true,
    forward: 'absent' as const,
  },
  { name: 'a copy the record does not name', saved: OLD, live: NEW as string | undefined, creates: 0, refused: true },
  {
    // go-to-k/cdkd#9625: its re-create was answered and the step's save never landed.
    name: 'a copy the record does not name, tagged with the token its op journals',
    saved: OLD,
    live: NEW as string | undefined,
    creates: 0,
    refused: false,
    token: TOKEN,
    tags: MARKED,
  },
  {
    name: "a copy tagged with another op's token",
    saved: OLD,
    live: NEW as string | undefined,
    creates: 0,
    refused: true,
    token: 'token-2',
    tags: MARKED,
  },
  { name: 'a free id', saved: OLD, live: undefined, creates: 1, refused: false },
] as const;

let provider: ResourceProvider;
let live: string | undefined;
let tags: typeof MARKED = [];

beforeEach(() => {
  live = undefined;
  tags = [];
  provider = {
    create: vi.fn(async () => {
      if (live !== undefined) throw new Error('EntityAlreadyExists: Role with name my-role already exists.');
      live = 'rid-new-2';
      return { physicalId: ID, attributes: { RoleId: live } };
    }),
    update: vi.fn(async () => {
      tags = [];
      return { physicalId: ID, wasReplaced: false };
    }),
    import: vi.fn(async () => ({ physicalId: ID, attributes: { RoleId: live } })),
    delete: vi.fn().mockResolvedValue(undefined),
    getAttribute: vi.fn(),
    readCurrentState: vi.fn(async () => (
      live === undefined
        ? RESOURCE_NOT_FOUND
        : { RoleName: ID, AssumeRolePolicyDocument: {}, Tags: tags }
    )),
    resourceIdentity: vi.fn(async () => live ?? RESOURCE_NOT_FOUND),
  } as unknown as ResourceProvider;
});

describe('the automatic rollback reads the old id first (#9548)', () => {
  function engine(): InstanceType<typeof DeployEngine> {
    const registry = {
      getProvider: vi.fn(() => provider),
      getProviderFor: vi.fn(() => ({ provider, provisionedBy: 'sdk' })),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    };
    const stateBackend = {
      getState: vi.fn(),
      saveState: vi.fn(),
      rewriteRollbackJournalFailedOperations: vi.fn(async () => 1),
    };
    return new DeployEngine(
      stateBackend as unknown as never,
      { acquireLockWithRetry: vi.fn(), releaseLock: vi.fn() } as unknown as never,
      { buildGraph: vi.fn(), getExecutionLevels: vi.fn(), getDirectDependencies: vi.fn() } as never,
      { calculateDiff: vi.fn(), hasChanges: vi.fn(), filterByType: vi.fn() } as never,
      registry as unknown as never,
      { eventRecorder: { runId: 'run-1', record: vi.fn() } } as never,
      REGION
    );
  }

  for (const w of worlds) {
    it(`over ${w.name}`, async () => {
      live = w.live;
      tags = 'tags' in w ? w.tags : [];
      const outcomes = vi.spyOn(RollbackInlinePolicyWriters.prototype, 'noteOutcome');
      const state = { R: record(w.saved) };
      const steps: RollbackStepSaves = {
        host: {},
        stackName: 'MyStack',
        reverts: new RevertWriteMarks([], state),
        save: vi.fn(async () => true),
      };
      const previous = {
        version: 8,
        stackName: 'MyStack',
        region: REGION,
        resources: { R: record(OLD) },
        outputs: {},
        lastModified: 1,
      } as unknown as StackState;
      const outcome = await performRollback(
        engine().rollbackDeps(),
        [],
        state,
        'MyStack',
        previous,
        [failedOp('forward' in w ? w.forward : false, 'token' in w ? w.token : undefined)],
        [],
        undefined,
        true,
        steps
      ).then(
        (r) => r,
        (error: unknown) => error
      );
      expect(provider.create).toHaveBeenCalledTimes(w.creates);
      expect(provider.resourceIdentity).toHaveBeenCalledTimes(1);
      expect((outcome as { failures?: number }).failures).toBe(w.refused ? 1 : 0);
      // A recognised copy settles the op for inline-policy holders as a completed one.
      const settled = outcomes.mock.calls.filter(([op]) => op.logicalId === 'R').map(([, done]) => done);
      expect(settled).toEqual([!w.refused]);
      outcomes.mockRestore();
      expect(state.R.physicalId).toBe(ID);
      if (w.creates === 0 && !w.refused) expect(state.R.attributes?.['RoleId']).toBe(NEW);
      if (!w.refused) expect(tags).toEqual([]);
    });
  }
});

describe("a nested child's revert reads the old id first (#9548)", () => {
  const PARENT = 'Parent';
  const CHILD = 'Parent~Child';

  function revert(child: { state: StackState; segments: RollbackJournalSegment[] }) {
    const stateBackend = {
      ...rollbackJournalFake(),
      getState: vi.fn(async (name: string) =>
        name === CHILD
          ? { state: structuredClone(child.state), etag: 'e0' }
          : {
              state: { version: 10, stackName: PARENT, region: REGION, resources: {}, outputs: {} },
              etag: 'e0',
            }
      ),
      listStacks: vi.fn(async () => [
        { stackName: PARENT, region: REGION },
        { stackName: CHILD, region: REGION },
      ]),
      loadRollbackJournal: vi.fn(
        async () => ({ segments: structuredClone(child.segments) }) as RollbackJournal
      ),
      addRollbackJournalEvidence: vi.fn(async () => undefined),
      saveState: vi.fn(async (name: string, _r: string, state: StackState) => {
        if (name === CHILD) child.state = structuredClone(state);
        return 'e1';
      }),
      readOwnStateWrite: vi.fn(async () => ({ kind: 'own', etag: 'e1' })),
      stackRef: (stack: string) => stack,
      dropRollbackJournalFailedOperations: vi.fn(async () => 1),
      rewriteRollbackJournalFailedOperations: vi.fn(async () => 1),
      rewriteRollbackJournalOperations: vi.fn(async () => 1),
      loadCreateTokenLedger: vi.fn().mockResolvedValue(null),
      saveCreateTokenLedger: vi.fn().mockResolvedValue(undefined),
    } satisfies RollbackJournalFakeShape;
    const ctx = {
      stateBackend,
      lockManager: {
        acquireLockWithRetry: vi.fn().mockResolvedValue(true),
        releaseLock: vi.fn().mockResolvedValue(undefined),
      },
      providerRegistry: {
        getProvider: () => provider,
        getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
      },
      parentStackName: PARENT,
      parentRegion: REGION,
      accountId: '1',
      awsClients: {},
      stateBucket: 'b',
    };
    const run: NestedRevertRun = {
      runId: 'r',
      settled: new Map(),
      journaled: true,
      warnings: 0,
      childMoves: new Map(),
    };
    return revertNestedChildFromJournal({
      ctx: ctx as never,
      logicalId: 'Child',
      childStackName: CHILD,
      region: REGION,
      run,
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
    }).then(
      () => undefined,
      (error: unknown) => error
    );
  }

  for (const w of worlds) {
    it(`over ${w.name}`, async () => {
      live = w.live;
      tags = 'tags' in w ? w.tags : [];
      const child = {
        state: {
          version: 10,
          stackName: CHILD,
          region: REGION,
          resources: { R: record(w.saved) },
          outputs: {},
          lastModified: 1,
          destroyUnsettled: { since: 1, inFlight: ['R'], by: 'deploy', markedAt: { R: 1 } },
        } as unknown as StackState,
        segments: [
          {
            runId: 'r',
            timestamp: 1,
            reason: 'no-rollback-failure',
            initialDeploy: false,
            operations: [],
            failedOperations: [failedOp('forward' in w ? w.forward : false, 'token' in w ? w.token : undefined)],
          } as unknown as RollbackJournalSegment,
        ],
      };
      const error = await revert(child);
      expect(provider.create).toHaveBeenCalledTimes(w.creates);
      expect(provider.resourceIdentity).toHaveBeenCalledTimes(1);
      expect(error instanceof Error).toBe(w.refused);
      if (!w.refused) expect(child.state).not.toHaveProperty('destroyUnsettled');
      if (w.creates === 0 && !w.refused) {
        expect(child.state.resources['R']!.attributes?.['RoleId']).toBe(NEW);
        expect(tags).toEqual([]);
      }
    });
  }
});

describe('a same-id copy a deadline-fired create reported is journaled as left (#9548)', () => {
  it('marks the delete-first UPDATE, and journals no orphan for it', async () => {
    const { settleReportedCreates } = await import(
      '../../../src/deployment/deploy-engine/execute/helpers.js'
    );
    const failedOp = { ...failedOp9548(), forwardCopyLeft: false } as FailedOperation;
    const failedOperations: FailedOperation[] = [failedOp];
    const engine = {
      replacementRun: { oldDeletedBeforeCreate: new Set(['R']) },
    } as unknown as Parameters<typeof settleReportedCreates>[0];
    await settleReportedCreates(engine, { Resources: {} } as never, failedOperations, [
      {
        sink: { report: { physicalId: ID, createdResourceIdentity: NEW } },
        failedOp,
        replaced: record(OLD),
        refused: false,
      } as never,
    ]);
    expect(failedOp.forwardCopyLeft).toBe(true);
    expect(failedOperations).toHaveLength(1);
  });
});

function failedOp9548(): FailedOperation {
  return failedOp();
}

describe('forwardCopyLeft: what a failed delete-first create journals about its own copy (#9548)', () => {
  it('answers each failure shape', async () => {
    const { forwardCopyLeft } = await import(
      '../../../src/deployment/deploy-engine/execute/helpers.js'
    );
    const { ResourceTimeoutError } = await import('../../../src/utils/error-handler.js');
    const { markReplayMayCollide } = await import('../../../src/deployment/retryable-errors.js');
    const plain = new Error('Policy arn:aws:iam::aws:policy/Missing does not exist');
    const cases: Array<[string, unknown, string | undefined, boolean | undefined]> = [
      ['marked under the old id', plain, ID, true],
      ['marked under another id', plain, 'other', false],
      ['a plain refusal', plain, undefined, false],
      ['its deadline fired', new ResourceTimeoutError('R', ROLE, REGION, 61_000, 'UPDATE', 60_000), undefined, undefined],
      ['another resource deadline', new ResourceTimeoutError('Q', ROLE, REGION, 61_000, 'UPDATE', 60_000), undefined, false],
      ['a replay that may collide', markReplayMayCollide(new Error('x')), undefined, undefined],
      ['a client timeout', Object.assign(new Error('timed out'), { name: 'TimeoutError' }), undefined, undefined],
      ['a 5xx', Object.assign(new Error('internal'), { $metadata: { httpStatusCode: 500 } }), undefined, undefined],
      ['a socket reset', Object.assign(new Error('reset'), { code: 'ECONNRESET' }), undefined, undefined],
    ];
    for (const [name, error, marked, expected] of cases) {
      expect({ name, left: forwardCopyLeft(error, 'R', 'AWS::DynamoDB::Table', marked, ID) }).toEqual({ name, left: expected });
    }
  });

  it('a create-first replacement settle leaves the fact alone', async () => {
    const { settleReportedCreates } = await import(
      '../../../src/deployment/deploy-engine/execute/helpers.js'
    );
    const op = { ...failedOp(), oldDeletedBeforeCreate: false, forwardCopyLeft: false } as FailedOperation;
    const engine = {
      replacementRun: { oldDeletedBeforeCreate: new Set<string>() },
    } as unknown as Parameters<typeof settleReportedCreates>[0];
    await settleReportedCreates(engine, { Resources: {} } as never, [op], [
      { sink: { report: { physicalId: ID } }, failedOp: op, replaced: record(OLD), refused: false } as never,
    ]);
    expect(op.forwardCopyLeft).toBe(false);
  });
});
