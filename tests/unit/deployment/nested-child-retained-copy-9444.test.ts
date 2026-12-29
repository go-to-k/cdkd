/**
 * A nested child's revert lists, in the CHILD's `retained.json`, the old copy a replacement kept
 * under `UpdateReplacePolicy: Retain` that its replay leaves unrecorded, before its segment can
 * be dropped; a failed write fails the revert so the segment stays. The replay is the REAL
 * executor down to the provider's calls.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { RollbackJournalSegment } from '../../../src/types/rollback-journal.js';
import type { StackState } from '../../../src/types/state.js';
import type { RetainedResource } from '../../../src/state/s3-state-backend.js';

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

const REGION = 'us-east-1';
const PARENT = 'Parent';
const CHILD = 'Parent~Child';
const TYPE = 'AWS::SNS::Topic';

const rec = (physicalId: string) => ({
  physicalId,
  resourceType: TYPE,
  provisionedBy: 'sdk',
  properties: { DisplayName: physicalId },
  attributes: {},
  dependencies: [],
});

const retainedReplacement = {
  logicalId: 'R',
  changeType: 'UPDATE',
  resourceType: TYPE,
  provisionedBy: 'sdk',
  physicalId: 'r-new',
  previousState: { ...rec('r-old'), updateReplacePolicy: 'Retain' },
  oldResourceRetained: true,
};

const create = vi.fn();
const del = vi.fn();
const update = vi.fn();
const read = vi.fn();

interface World {
  child: StackState;
  segments: RollbackJournalSegment[];
  retained: Record<string, RetainedResource[]>;
  failWrite: boolean;
  refuseSave?: (state: StackState) => boolean;
}

function revert(world: World) {
  const states: Record<string, unknown> = {
    [PARENT]: { version: 10, stackName: PARENT, region: REGION, resources: {}, outputs: {} },
  };
  const stateBackend = {
    getState: vi.fn(async (name: string) => {
      const state = name === CHILD ? world.child : states[name];
      return state === undefined ? null : { state: structuredClone(state), etag: 'e0' };
    }),
    listStacks: vi.fn(async () => [
      { stackName: PARENT, region: REGION },
      { stackName: CHILD, region: REGION },
    ]),
    loadRollbackJournal: vi.fn(async () => ({ segments: structuredClone(world.segments) })),
    addRollbackJournalEvidence: vi.fn(async () => undefined),
    saveState: vi.fn(async (name: string, _region: string, state: StackState) => {
      if (world.refuseSave?.(state) === true) throw new Error('AccessDenied: cannot write the state');
      if (name === CHILD) world.child = structuredClone(state);
      return 'e1';
    }),
    readOwnStateWrite: vi.fn(async () => ({ kind: 'own', etag: 'e1' })),
    stackRef: (stack: string) => stack,
    loadCreateTokenLedger: vi.fn().mockResolvedValue(null),
    saveCreateTokenLedger: vi.fn().mockResolvedValue(undefined),
    loadRetainedRecord: vi.fn(async (name: string) => world.retained[name] ?? null),
    saveRetainedResources: vi.fn(async (name: string, _r: string, entries: RetainedResource[]) => {
      if (world.failWrite) throw new Error('AccessDenied: cannot write retained.json');
      world.retained[name] = entries;
    }),
  };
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
  const run: NestedRevertRun = {
    runId: 'r',
    settled: new Map(),
    journaled: true,
    warnings: 0,
    childMoves: new Map(),
  };
  const done = revertNestedChildFromJournal({
    ctx: ctx as never,
    logicalId: 'Child',
    childStackName: CHILD,
    region: REGION,
    run,
    logger: logger as never,
  }).then(
    () => undefined,
    (error: unknown) => error as Error
  );
  return { done, logger, run };
}

function world(resources: Record<string, unknown>, failWrite = false): World {
  return {
    child: {
      version: 10,
      stackName: CHILD,
      region: REGION,
      resources,
      outputs: {},
      lastModified: 1,
    } as unknown as StackState,
    segments: [
      {
        runId: 'r',
        timestamp: 1,
        reason: 'no-rollback-failure',
        initialDeploy: false,
        operations: [structuredClone(retainedReplacement)],
      } as unknown as RollbackJournalSegment,
    ],
    retained: {},
    failWrite,
  };
}

const KEPT = "R's old copy r-old (AWS::SNS::Topic), kept in AWS by UpdateReplacePolicy: Retain";

beforeEach(() => {
  create.mockReset();
  del.mockReset();
  update.mockReset();
  read.mockReset();
  del.mockResolvedValue(undefined);
  read.mockImplementation(async (physicalId: string) => ({ DisplayName: physicalId }));
});

describe("a nested child's revert records a retained copy it leaves unrecorded (#9444)", () => {
  it("lists it in the child's retained.json and names it", async () => {
    const w = world({ R: rec('r-other') });
    const { done, logger, run } = revert(w);
    await done;
    expect(w.retained[CHILD]).toEqual([
      expect.objectContaining({ logicalId: 'R', resourceType: TYPE, physicalId: 'r-old' }),
    ]);
    expect(w.retained[PARENT]).toBeUndefined();
    const lines = logger.warn.mock.calls.map((c) => String(c[0]));
    expect(lines).toContainEqual(expect.stringContaining(KEPT));
    expect(lines.find((l) => l.includes(KEPT))).toContain(CHILD);
    // The skip itself still counts as a warning, as before.
    expect(run.warnings).toBeGreaterThan(0);
    expect(del).not.toHaveBeenCalled();
  });

  it('a failed write fails the revert, so the segment is not dropped', async () => {
    const w = world({ R: rec('r-other') }, true);
    const { done, logger, run } = revert(w);
    const error = await done;
    expect(error).toBeInstanceOf(Error);
    expect(error?.message).toContain('failed to revert');
    expect(run.settled.has('Child')).toBe(false);
    expect(logger.error.mock.calls.map((c) => String(c[0]))).toContainEqual(
      expect.stringContaining('only record, is kept')
    );
  });

  it('a re-adopted copy adds nothing', async () => {
    const w = world({ R: rec('r-new') });
    const { done, logger } = revert(w);
    expect(await done).toBeUndefined();
    expect(w.child.resources['R']?.physicalId).toBe('r-old');
    expect(w.retained[CHILD]).toBeUndefined();
    expect(logger.warn.mock.calls.map((c) => String(c[0]))).not.toContainEqual(
      expect.stringContaining(KEPT)
    );
  });

  it('a re-adopt whose state save never landed still lists the copy', async () => {
    const w = world({ R: { ...rec('r-new'), updateReplacePolicy: 'Retain' } });
    w.refuseSave = (state) => state.resources['R']?.physicalId === 'r-old';
    const { done } = revert(w);
    await done;
    expect(w.retained[CHILD]).toEqual([
      expect.objectContaining({ logicalId: 'R', resourceType: TYPE, physicalId: 'r-old', keptAt: 1 }),
    ]);
  });
});
