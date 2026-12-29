/**
 * go-to-k/cdkd#9464: a nested child's revert re-creates the old resource a failed delete-first
 * replacement deleted and, once the child's revert is clean, drops it from the child's
 * `destroyUnsettled` marker in its last save. The saved marker is read live, so the last suspect
 * dropped leaves none; an unsaved settle fails the revert, and the op stays journaled so a re-run
 * recognises the restored copy and settles it.
 *
 * The replay here is the REAL executor down to the provider's calls.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { RollbackJournalSegment } from '../../../src/types/rollback-journal.js';
import type { FailedOperation } from '../../../src/deployment/rollback-executor.js';
import type { StackState } from '../../../src/types/state.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import { rollbackJournalFake, type RollbackJournalFakeShape } from '../_rollback-journal-fake.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const l = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => l };
  return { getLogger: () => l };
});

import {
  revertNestedChildFromJournal,
  type NestedRevertRun,
} from '../../../src/deployment/nested-child-journal.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import type { RollbackJournal } from '../../../src/types/rollback-journal.js';

const REGION = 'us-east-1';
const PARENT = 'Parent';
const CHILD = 'Parent~Child';
const TYPE = 'AWS::SNS::Subscription';

/** What a provider throws: its wrapper around the SDK error, as the real call does. */
const awsFailure = (name: string, message: string, status: number, logicalId: string, physicalId: string) =>
  new ProvisioningError(
    `${name}: ${message}`,
    TYPE,
    logicalId,
    physicalId,
    Object.assign(new Error(message), { name, $metadata: { httpStatusCode: status } })
  );

const rec = (physicalId: string) => ({
  physicalId,
  resourceType: TYPE,
  provisionedBy: 'sdk',
  properties: { Protocol: 'sqs' },
  attributes: {},
  dependencies: [],
});

const deleteFirstOp = {
  logicalId: 'R',
  changeType: 'UPDATE',
  resourceType: TYPE,
  provisionedBy: 'sdk',
  physicalId: 'r-old',
  previousState: rec('r-old'),
  attemptedProperties: { Protocol: 'sqs', FilterPolicy: {} },
  oldDeletedBeforeCreate: true,
  // As the engine journals it: the template dependencies its copy may read.
  reads: [],
};

const create = vi.fn();
let failStampWrites = 0;
const del = vi.fn();
const update = vi.fn();
const read = vi.fn();

interface World {
  child: StackState;
  segments: RollbackJournalSegment[];
  dropped: string[];
}

function harness(
  world: World,
  refuseSave: (state: StackState) => boolean
): () => Promise<unknown> {
  const states: Record<string, unknown> = {
    [PARENT]: { version: 10, stackName: PARENT, region: REGION, resources: {}, outputs: {} },
  };
  const stateBackend = {
    ...rollbackJournalFake(),
    getState: vi.fn(async (name: string) => {
      const state = name === CHILD ? world.child : states[name];
      return state === undefined ? null : { state: structuredClone(state), etag: 'e0' };
    }),
    listStacks: vi.fn(async () => [
      { stackName: PARENT, region: REGION },
      { stackName: CHILD, region: REGION },
    ]),
    loadRollbackJournal: vi.fn(async () => ({ segments: structuredClone(world.segments) }) as RollbackJournal),
    addRollbackJournalEvidence: vi.fn(async () => undefined),
    saveState: vi.fn(async (name: string, _region: string, state: StackState) => {
      if (refuseSave(state)) throw new Error('AccessDenied: cannot write the state');
      if (name === CHILD) world.child = structuredClone(state);
      return 'e1';
    }),
    readOwnStateWrite: vi.fn(async () => ({ kind: 'own', etag: 'e1' })),
    stackRef: (stack: string) => stack,
    dropRollbackJournalFailedOperations: vi.fn(
      async (_s: string, _r: string, drop: (op: FailedOperation, of: RollbackJournalSegment) => boolean) => {
        for (const segment of world.segments) {
          const kept = (segment.failedOperations ?? []).filter((op) => {
            if (!drop(op, segment)) return true;
            world.dropped.push(op.logicalId);
            return false;
          });
          segment.failedOperations = kept;
        }
        return 1;
      }
    ),
    rewriteRollbackJournalFailedOperations: vi.fn(
      async (_s: string, _r: string, rewrite: (op: never, of: RollbackJournalSegment) => unknown) => {
        if (failStampWrites > 0) {
          failStampWrites--;
          throw new Error('SlowDown');
        }
        for (const segment of world.segments) {
          segment.failedOperations = (segment.failedOperations ?? []).map(
            (op) => structuredClone(rewrite(op as never, segment)) as never
          );
        }
        return 1;
      }
    ),
    rewriteRollbackJournalOperations: vi.fn(
      async (_s: string, _r: string, rewrite: (op: never, of: RollbackJournalSegment) => unknown) => {
        for (const segment of world.segments) {
          segment.operations = segment.operations.map(
            (op) => structuredClone(rewrite(op as never, segment)) as never
          );
        }
        return 1;
      }
    ),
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
      getProviderFor: () => ({
        provider: { create, delete: del, update, readCurrentState: read },
        provisionedBy: 'sdk',
      }),
    },
    parentStackName: PARENT,
    parentRegion: REGION,
    accountId: '1',
    awsClients: {},
    stateBucket: 'b',
  };
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return async () => {
    const run: NestedRevertRun = {
      runId: 'r',
      settled: new Map(),
      journaled: true,
      warnings: 0,
      childMoves: new Map(),
    };
    return await revertNestedChildFromJournal({
      ctx: ctx as never,
      logicalId: 'Child',
      childStackName: CHILD,
      region: REGION,
      run,
      logger: logger as never,
    }).then(
      () => undefined,
      (error: unknown) => error
    );
  };
}

function world(
  opts: {
    resources?: Record<string, unknown>;
    inFlight?: string[];
    operations?: unknown[];
    failedOperations?: unknown[];
  } = {}
): World {
  return {
    child: {
      version: 10,
      stackName: CHILD,
      region: REGION,
      resources: opts.resources ?? { R: rec('r-old') },
      outputs: {},
      lastModified: 1,
      destroyUnsettled: {
        since: 1,
        inFlight: opts.inFlight ?? ['R'],
        by: 'deploy',
        markedAt: Object.fromEntries((opts.inFlight ?? ['R']).map((id) => [id, 1])),
      },
    } as unknown as StackState,
    segments: [
      {
        runId: 'r',
        timestamp: 1,
        reason: 'no-rollback-failure',
        initialDeploy: false,
        operations: opts.operations ?? [],
        failedOperations: opts.failedOperations ?? [structuredClone(deleteFirstOp)],
      } as unknown as RollbackJournalSegment,
    ],
    dropped: [],
  };
}

beforeEach(() => {
  failStampWrites = 0;
  create.mockReset();
  del.mockReset();
  update.mockReset();
  read.mockReset();
  create.mockResolvedValue({ physicalId: 'r-new', attributes: {} });
  del.mockResolvedValue(undefined);
  read.mockResolvedValue({ Protocol: 'sqs' });
});

describe("a nested child's revert settles the marker of a resource it re-created (#9464)", () => {
  it('drops the last suspect, and no carried copy of the marker writes it back', async () => {
    const w = world();
    expect(await harness(w, () => false)()).toBeUndefined();
    expect(create).toHaveBeenCalledTimes(1);
    expect(w.child.resources['R']?.physicalId).toBe('r-new');
    expect(w.child).not.toHaveProperty('destroyUnsettled');
  });

  it('keeps a suspect the re-create does not name', async () => {
    const w = world({ resources: { R: rec('r-old'), Q: rec('q-1') }, inFlight: ['Q', 'R'] });
    expect(await harness(w, () => false)()).toBeUndefined();
    expect(w.child.destroyUnsettled?.inFlight).toEqual(['Q']);
  });

  it('keeps the mark while another op of the revert failed', async () => {
    const w = world({
      resources: { R: rec('r-old'), C: rec('c-1') },
      operations: [
        { logicalId: 'C', changeType: 'CREATE', resourceType: TYPE, physicalId: 'c-1' },
      ],
    });
    del.mockRejectedValue(awsFailure('ValidationError', 'the delete was refused', 400, 'C', 'c-1'));
    expect(await harness(w, () => false)()).toBeInstanceOf(Error);
    expect(w.child.resources['R']?.physicalId).toBe('r-new');
    expect(w.child.destroyUnsettled?.inFlight).toContain('R');
  });

  it('fails the revert and keeps the op journaled when the settle is not saved', async () => {
    const w = world();
    const error = await harness(w, (state) => state.destroyUnsettled === undefined)();
    expect(String((error as Error | undefined)?.message)).toMatch(/was not saved/);
    expect(w.child.resources['R']?.physicalId).toBe('r-new');
    expect(w.child.destroyUnsettled?.inFlight).toEqual(['R']);
    expect(w.dropped).toEqual([]);
  });

  it("still saves the marker naming a record before the child's replay deletes it", async () => {
    const w = world({
      resources: { R: rec('r-old'), C: rec('c-1') },
      inFlight: ['R'],
      operations: [
        { logicalId: 'C', changeType: 'CREATE', resourceType: TYPE, physicalId: 'c-1' },
      ],
    });
    const atDelete: unknown[] = [];
    del.mockImplementation(async () => {
      atDelete.push(structuredClone(w.child.destroyUnsettled?.inFlight));
    });
    expect(await harness(w, () => false)()).toBeUndefined();
    expect(atDelete).toEqual([['C', 'R']]);
    expect(w.child).not.toHaveProperty('destroyUnsettled');
  });

  it('a re-run after an unsaved settle recognises the restored copy and settles it', async () => {
    const w = world();
    await harness(w, (state) => state.destroyUnsettled === undefined)();
    create.mockClear();
    expect(await harness(w, () => false)()).toBeUndefined();
    expect(create).not.toHaveBeenCalled();
    expect(w.child.resources['R']?.physicalId).toBe('r-new');
    expect(w.child).not.toHaveProperty('destroyUnsettled');
  });
  for (const [how, refuse] of [
    ["another op's revert failed", false],
    ['the settle was not saved', true],
  ] as const) {
    it(`a re-run after ${how} creates a copy restored under its old id only once (#9514)`, async () => {
      const w = world({
        resources: { R: rec('r-old'), C: rec('c-1') },
        operations: [
          { logicalId: 'C', changeType: 'CREATE', resourceType: TYPE, physicalId: 'c-1' },
        ],
      });
      create.mockResolvedValue({ physicalId: 'r-old', attributes: {} });
      if (!refuse) {
        del.mockRejectedValue(awsFailure('ValidationError', 'the delete was refused', 400, 'C', 'c-1'));
      }
      expect(await harness(w, refuse ? (state) => state.destroyUnsettled === undefined : () => false)()).toBeInstanceOf(Error);
      expect(w.segments[0]?.failedOperations?.map((op) => op.recreatedPhysicalId)).toEqual(['r-old']);
      expect(w.dropped).toEqual([]);
      del.mockResolvedValue(undefined);
      expect(await harness(w, () => false)()).toBeUndefined();
      expect(create).toHaveBeenCalledTimes(1);
      expect(w.child.resources['R']?.physicalId).toBe('r-old');
      expect(w.child.destroyUnsettled?.inFlight ?? []).not.toContain('R');
    });
  }

  it('a re-run after a stamp write that failed creates a copy restored under its old id only once (#9548)', async () => {
    const w = world({
      resources: { R: rec('r-old'), C: rec('c-1') },
      operations: [
        { logicalId: 'C', changeType: 'CREATE', resourceType: TYPE, physicalId: 'c-1' },
      ],
    });
    create.mockResolvedValue({ physicalId: 'r-old', attributes: {} });
    del.mockRejectedValue(awsFailure('ValidationError', 'the delete was refused', 400, 'C', 'c-1'));
    failStampWrites = 1;
    expect(await harness(w, () => false)()).toBeInstanceOf(Error);
    // The drop after the failed revert writes the stamp the first write lost.
    expect(w.segments[0]?.failedOperations?.map((op) => op.recreatedPhysicalId)).toEqual(['r-old']);
    del.mockResolvedValue(undefined);
    expect(await harness(w, () => false)()).toBeUndefined();
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('drops an op kept only for the settle whose stamp no write could land (#9548)', async () => {
    const w = world();
    create.mockResolvedValue({ physicalId: 'r-old', attributes: {} });
    failStampWrites = 2;
    await harness(w, () => false)();
    expect(w.dropped).toEqual(['R']);
    expect(await harness(w, () => false)()).toBeUndefined();
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("stamps only the replayed segment's op, not an older segment's op of the resource (#9514)", async () => {
    const w = world();
    w.segments.unshift({
      ...(w.segments[0] as object),
      timestamp: 0,
      failedOperations: [structuredClone(deleteFirstOp)],
    } as unknown as RollbackJournalSegment);
    create.mockResolvedValue({ physicalId: 'r-old', attributes: {} });
    await harness(w, (state) => state.destroyUnsettled === undefined)();
    expect(create).toHaveBeenCalledTimes(1);
    expect(w.segments.map((seg) => seg.failedOperations?.map((op) => op.recreatedPhysicalId))).toEqual([
      [undefined],
      ['r-old'],
    ]);
  });

  it('stamps nothing while the child save naming the re-created copy has not landed (#9514)', async () => {
    const w = world({
      resources: { R: rec('r-old'), C: rec('c-1') },
      operations: [
        { logicalId: 'C', changeType: 'CREATE', resourceType: TYPE, physicalId: 'c-1' },
      ],
    });
    create.mockResolvedValue({ physicalId: 'r-old', attributes: { Arn: 'arn:new' } });
    del.mockRejectedValue(awsFailure('ValidationError', 'the delete was refused', 400, 'C', 'c-1'));
    await harness(
      w,
      (state) =>
        (state.resources['R']?.attributes as Record<string, unknown> | undefined)?.['Arn'] ===
        'arn:new'
    )();
    expect(create).toHaveBeenCalledTimes(1);
    expect(w.segments[0]?.failedOperations?.map((op) => op.recreatedPhysicalId)).toEqual([
      undefined,
    ]);
  });

  it('drops a stamped op it handled from the child journal (#9514)', async () => {
    const w = world({ resources: { R: rec('r-old'), Q: rec('q-1') }, inFlight: ['Q'] });
    create.mockResolvedValue({ physicalId: 'r-old', attributes: {} });
    expect(await harness(w, () => false)()).toBeUndefined();
    expect(create).toHaveBeenCalledTimes(1);
    expect(w.dropped).toEqual(['R']);
  });

  it("settles a provider's own delete-first update the child's revert re-created on its gone read", async () => {
    const w = world({
      failedOperations: [
        {
          logicalId: 'R',
          changeType: 'UPDATE',
          resourceType: TYPE,
          provisionedBy: 'sdk',
          physicalId: 'r-old',
          previousState: rec('r-old'),
          attemptedProperties: { Protocol: 'sqs', FilterPolicy: {} },
          replacementAttempt: 'old-delete-sent',
        },
      ],
    });
    update.mockRejectedValue(
      awsFailure('NotFoundException', 'Subscription does not exist', 404, 'R', 'r-old')
    );
    read.mockImplementation(async (physicalId: string) =>
      physicalId === 'r-old' ? RESOURCE_NOT_FOUND : { Protocol: 'sqs' }
    );
    expect(await harness(w, () => false)()).toBeUndefined();
    expect(create).toHaveBeenCalledTimes(1);
    expect(w.child.resources['R']?.physicalId).toBe('r-new');
    expect(w.child).not.toHaveProperty('destroyUnsettled');
  });

  it("settles a completed reversal's re-create the child's marker already named", async () => {
    const w = world({
      resources: { X: rec('x-new') },
      inFlight: ['X'],
      operations: [
        {
          logicalId: 'X',
          changeType: 'UPDATE',
          resourceType: TYPE,
          provisionedBy: 'sdk',
          physicalId: 'x-new',
          previousState: rec('x-old'),
        },
      ],
      failedOperations: [],
    });
    create.mockResolvedValue({ physicalId: 'x-old', attributes: {} });
    expect(await harness(w, () => false)()).toBeUndefined();
    expect(w.child.resources['X']?.physicalId).toBe('x-old');
    expect(w.child).not.toHaveProperty('destroyUnsettled');
  });

  it("a re-run settles a completed reversal whose settle an earlier revert did not save (#9452)", async () => {
    const w = world({
      resources: { X: rec('x-new') },
      inFlight: ['X'],
      operations: [
        {
          logicalId: 'X',
          changeType: 'UPDATE',
          resourceType: TYPE,
          provisionedBy: 'sdk',
          physicalId: 'x-new',
          previousState: rec('x-old'),
        },
      ],
      failedOperations: [],
    });
    // Another run's segment holding the same op: the stamp names only the replayed one.
    w.segments.unshift({ ...structuredClone(w.segments[0]!), runId: 'other', timestamp: 0 });
    create.mockResolvedValue({ physicalId: 'x-old', attributes: {} });
    expect(await harness(w, (state) => state.destroyUnsettled === undefined)()).toBeInstanceOf(Error);
    expect(w.segments.map((s) => s.operations[0]?.reversal?.oldCopy)).toEqual([undefined, 'recreated']);
    expect(w.child.destroyUnsettled?.inFlight).toEqual(['X']);
    create.mockClear();
    expect(await harness(w, () => false)()).toBeUndefined();
    expect(create).not.toHaveBeenCalled();
    expect(w.child.resources['X']?.physicalId).toBe('x-old');
    expect(w.child).not.toHaveProperty('destroyUnsettled');
  });
});
