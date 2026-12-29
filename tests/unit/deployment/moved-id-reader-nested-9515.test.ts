/**
 * go-to-k/cdkd#9515 through the real nested-child driver (`revertNestedChildFromJournal`): a child
 * segment hands its failed ops' attempts to the moved-id cleanup, and the reads a child segment of
 * another run holds (one an earlier pass of the parent replayed and marked) reach it too.
 *
 * NoReaderOnDeletedId (CdkdMovedIdCleanup.tla) -> the `keeps` cases.
 * NoNeedlessKeep (CdkdMovedIdCleanup.tla) -> the `deletes` case.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { RollbackJournal, RollbackJournalSegment } from '../../../src/types/rollback-journal.js';
import type { FailedOperation } from '../../../src/deployment/rollback-executor.js';
import type { StackState } from '../../../src/types/state.js';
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
const printed = vi.hoisted(() => ({ warn: [] as string[] }));
vi.mock('../../../src/utils/logger.js', () => {
  const l = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn((m: unknown) => printed.warn.push(String(m))),
    error: vi.fn(),
    child: () => l,
  };
  return { getLogger: () => l };
});

import {
  revertNestedChildFromJournal,
  type NestedRevertRun,
} from '../../../src/deployment/nested-child-journal.js';

const REGION = 'us-east-1';
const PARENT = 'Parent';
const CHILD = 'Parent~Child';
const CR = 'Custom::Thing';
const SSM = 'AWS::SSM::Parameter';

const rec = (physicalId: string, resourceType: string, properties: Record<string, unknown>, dependencies: string[] = []) => ({
  physicalId,
  resourceType,
  provisionedBy: 'sdk',
  properties,
  attributes: {},
  dependencies,
});

const RES_OP = {
  logicalId: 'Res',
  changeType: 'UPDATE',
  resourceType: CR,
  provisionedBy: 'sdk',
  physicalId: 'name-2',
  properties: { Name: 'name-2' },
  previousState: rec('name-1', CR, { Name: 'name-1' }),
  previousResourceType: CR,
  oldResourceRetained: false,
  oldDeletedBeforeCreate: false,
  wasReplaced: true,
  oldPhysicalIdLeftForCleanup: true,
};
const M_FAILED = {
  logicalId: 'M',
  changeType: 'UPDATE',
  resourceType: SSM,
  provisionedBy: 'sdk',
  physicalId: '/app/m',
  previousState: rec('/app/m', SSM, { Value: 'name-1' }, ['Res']),
  attemptedProperties: { Value: 'name-2' },
  acceptedWrite: true,
};

const update = vi.fn();
const del = vi.fn();
let calls: string[];
let evidence: unknown[];
let evidenceFails: boolean;
let dropped: number;
// How many evidence writes had landed at each failed-op drop.
let dropAt: number[];
let savedChild: StackState | undefined;

function run(segments: RollbackJournalSegment[], extra: Record<string, unknown> = {}): Promise<unknown> {
  let child: StackState = {
    version: 19,
    stackName: CHILD,
    region: REGION,
    resources: {
      Res: rec('name-2', CR, { Name: 'name-2' }),
      M: rec('/app/m', SSM, { Value: 'name-1' }, ['Res']),
      ...extra,
    },
    outputs: {},
    lastModified: 1,
  } as unknown as StackState;
  const parent = { version: 10, stackName: PARENT, region: REGION, resources: {}, outputs: {} };
  const stateBackend = {
    ...rollbackJournalFake(),
    getState: vi.fn(async (name: string) => ({
      state: structuredClone(name === CHILD ? child : parent),
      etag: 'e0',
    })),
    listStacks: vi.fn(async () => [
      { stackName: PARENT, region: REGION },
      { stackName: CHILD, region: REGION },
    ]),
    loadRollbackJournal: vi.fn(async () => ({ segments: structuredClone(segments) }) as RollbackJournal),
    addRollbackJournalEvidence: vi.fn(async (_s: string, _r: string, e: unknown) => {
      if (evidenceFails && (e as { leftLiveReads?: unknown }).leftLiveReads !== undefined) {
        throw new Error('AccessDenied');
      }
      evidence.push(e);
    }),
    saveState: vi.fn(async (name: string, _region: string, state: StackState) => {
      if (name === CHILD) savedChild = child = structuredClone(state);
      return 'e1';
    }),
    readOwnStateWrite: vi.fn(async () => ({ kind: 'own', etag: 'e1' })),
    stackRef: (stack: string) => stack,
    dropRollbackJournalFailedOperations: vi.fn(async () => {
      dropped++;
      dropAt.push(evidence.length);
      return 1;
    }),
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
      getProviderFor: () => ({ provider: { delete: del, update }, provisionedBy: 'sdk' }),
    },
    parentStackName: PARENT,
    parentRegion: REGION,
    accountId: '1',
    awsClients: {},
    stateBucket: 'b',
  };
  const nested: NestedRevertRun = {
    runId: 'r',
    settled: new Map(),
    journaled: true,
    warnings: 0,
    childMoves: new Map(),
  };
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn((m: unknown) => printed.warn.push(String(m))),
    error: vi.fn(),
  };
  return revertNestedChildFromJournal({
    ctx: ctx as never,
    logicalId: 'Child',
    childStackName: CHILD,
    region: REGION,
    run: nested,
    logger: logger as never,
  }).then(
    () => undefined,
    (error: unknown) => error
  );
}

const segment = (runId: string, timestamp: number, extra: Partial<RollbackJournalSegment>) =>
  ({ runId, timestamp, reason: 'nested-pending-parent', initialDeploy: false, operations: [], ...extra }) as RollbackJournalSegment;

const deleted = (): boolean => calls.includes('delete Res name-2');
const keptFor = (who: string): boolean =>
  printed.warn.some(
    (l) => l.includes('moved off (name-2) is not sent a Delete') &&
        (l.includes(`${who} still read`) ||
          l.includes(`of ${who} may have written it`) ||
          l.includes(`left ${who} in AWS, which may still read it`))
  );

beforeEach(() => {
  calls = [];
  evidence = [];
  evidenceFails = false;
  dropped = 0;
  dropAt = [];
  savedChild = undefined;
  printed.warn.length = 0;
  update.mockReset();
  del.mockReset();
  update.mockImplementation(async (logicalId: string, physicalId: string) => {
    calls.push(`update ${logicalId} ${physicalId}`);
    return logicalId === 'Res'
      ? { physicalId: 'name-1', wasReplaced: true, oldPhysicalIdLeftForCleanup: true, attributes: {} }
      : { physicalId, wasReplaced: false };
  });
  del.mockImplementation(async (logicalId: string, physicalId: string) => {
    calls.push(`delete ${logicalId} ${physicalId}`);
  });
});

describe("a nested child's revert feeds the moved-id cleanup (#9515)", () => {
  it('keeps the id a failed update of the child segment, which AWS may have taken, names', async () => {
    await run([segment('r', 1, { operations: [RES_OP] as never, failedOperations: [M_FAILED] as never })]);
    expect(calls).toContain('update Res name-2');
    expect(deleted()).toBe(false);
    expect(keptFor('M')).toBe(true);
  });

  // A newer child segment of the run: its Retain-kept CREATE N, reading Res, leaves the state first.
  const newer = (failedOperations: unknown[] = []) =>
    segment('r', 2, {
      operations: [{ logicalId: 'N', changeType: 'CREATE', resourceType: SSM, provisionedBy: 'sdk', physicalId: '/app/n', properties: { Value: 'name-2' } }] as never,
      failedOperations: failedOperations as never,
    });
  // A failed update AWS took, which the revert skips (no record) and drops from the journal.
  const skippedUpdate = {
    logicalId: 'F',
    changeType: 'UPDATE',
    resourceType: SSM,
    provisionedBy: 'sdk',
    physicalId: '/app/f',
    previousState: rec('/app/f', SSM, { Value: 'name-1' }, ['Res']),
    attemptedProperties: { Value: 'name-2' },
    acceptedWrite: true,
  };

  it('saves on the child segment what its replay left live, and keeps the id for it', async () => {
    await run([segment('r', 1, { operations: [RES_OP] as never }), newer()], {
      N: { ...rec('/app/n', SSM, { Value: 'name-2' }, ['Res']), deletionPolicy: 'Retain' },
    });
    expect(evidence).toContainEqual({
      leftLiveReads: [{ logicalId: 'Res', physicalId: 'name-2', readers: ['N'] }],
    });
    expect(deleted()).toBe(false);
    expect(keptFor('N')).toBe(true);
  });

  it('drops no handled child failed op whose reads it could not save', async () => {
    const segments = () => [
      segment('r', 1, { operations: [RES_OP] as never }),
      { ...segment('r', 2, { failedOperations: [skippedUpdate] as never }), reason: 'no-rollback-failure' },
    ];
    await run(segments() as RollbackJournalSegment[]);
    const droppedWhenSaved = dropped;
    dropped = 0;
    evidenceFails = true;
    await run(segments() as RollbackJournalSegment[]);
    expect(droppedWhenSaved).toBeGreaterThan(0);
    expect(dropped).toBe(0);
  });

  it('saves, before dropping a handled child failed CREATE, the reads of the copy only its op seeds (#9656)', async () => {
    const failedCreate = {
      logicalId: 'K',
      changeType: 'CREATE',
      resourceType: 'AWS::SNS::Topic',
      provisionedBy: 'sdk',
      physicalId: 'k-1',
      properties: { Name: 'k-1' },
      reads: ['Res'],
    };
    await run([
      segment('r', 1, { operations: [RES_OP] as never }),
      {
        ...segment('r', 2, { failedOperations: [failedCreate] as never }),
        reason: 'no-rollback-failure',
      },
    ] as RollbackJournalSegment[]);
    const savedK = evidence.slice(0, dropAt[0]).some((e) =>
      ((e as { leftLiveReads?: Array<{ leftBy?: Array<{ logicalId: string; physicalId: string }> }> }).leftLiveReads ?? []).some(
        (r) => (r.leftBy ?? []).some((c) => c.logicalId === 'K' && c.physicalId === 'k-1')
      )
    );
    expect(calls).not.toContain('delete K k-1');
    expect(dropped).toBeGreaterThan(0);
    expect(savedK).toBe(true);
  });

  it('deletes the id when that failed update was refused', async () => {
    const refused: FailedOperation = { ...(M_FAILED as unknown as FailedOperation), acceptedWrite: undefined };
    await run([segment('r', 1, { operations: [RES_OP] as never, failedOperations: [refused] as never })]);
    expect(deleted()).toBe(true);
  });

  it("keeps the id the reads of another run's child segment name", async () => {
    await run([
      segment('r', 1, { operations: [RES_OP] as never }),
      segment('r0', 2, { leftLiveReads: [{ logicalId: 'Res', physicalId: 'name-2', readers: ['N'] }] }),
    ]);
    expect(deleted()).toBe(false);
    expect(keptFor('N')).toBe(true);
  });

  it('saves no child state that drops a Retain-kept reader whose read the journal did not take', async () => {
    evidenceFails = true;
    await run([segment('r', 1, { operations: [RES_OP] as never }), newer()], {
      N: { ...rec('/app/n', SSM, { Value: 'name-2' }, ['Res']), deletionPolicy: 'Retain' },
    });
    expect(savedChild === undefined || 'N' in savedChild.resources).toBe(true);
    expect(deleted()).toBe(false);
  });
});

describe("a nested child's revert holds what a failed update it does not revert reads (#9667)", () => {
  it('keeps a created resource the failed update AWS took reads, naming that update', async () => {
    const created = { logicalId: 'T', changeType: 'CREATE', resourceType: SSM, provisionedBy: 'sdk', physicalId: '/app/t', properties: { Value: 't' } };
    const x = {
      logicalId: 'X',
      changeType: 'UPDATE',
      resourceType: SSM,
      provisionedBy: 'sdk',
      physicalId: '/app/x',
      previousState: rec('/app/x', SSM, { Value: 'a' }),
      attemptedProperties: { Value: 'b' },
      acceptedWrite: true,
      reads: ['T'],
    };
    await run([segment('r', 1, { operations: [created] as never, failedOperations: [x] as never })], {
      T: rec('/app/t', SSM, { Value: 't' }),
      X: rec('/app/x', SSM, { Value: 'a' }),
    });
    expect(calls.filter((c) => c.startsWith('delete T'))).toEqual([]);
    expect(printed.warn).toContainEqual(
      expect.stringContaining('X, whose failed update this rollback has not reverted')
    );
  });
});
