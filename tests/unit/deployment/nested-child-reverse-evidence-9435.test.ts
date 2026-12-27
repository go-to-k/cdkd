/**
 * go-to-k/cdkd#9435: a nested child's journal replays its segments newest
 * first with ONE run's moves, re-create evidence and skips, as the stack's
 * own `cdkd rollback` does. Once the newer segment skips an in-place update
 * whose record names another copy, the older segment's CREATE of the same
 * resource does not act on that copy either.
 *
 * The replay here is the REAL executor down to the provider's calls.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { RollbackJournalSegment } from '../../../src/types/rollback-journal.js';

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

vi.mock('../../../src/deployment/rollback-executor.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/deployment/rollback-executor.js')>();
  return { ...actual, replayRollback: vi.fn(actual.replayRollback) };
});

import {
  revertNestedChildFromJournal,
  type NestedRevertRun,
} from '../../../src/deployment/nested-child-journal.js';
import { replayRollback } from '../../../src/deployment/rollback-executor.js';
import { previewNestedChildRevert } from '../../../src/cli/commands/rollback/preview.js';

const REGION = 'us-east-1';
const PARENT = 'Parent';
const CHILD = 'Parent~Child';
const TOPIC = 'AWS::SNS::Topic';
const BEFORE = 'arn:aws:sns:us-east-1:123456789012:child-topic-before-0001';
const RECREATED = 'arn:aws:sns:us-east-1:123456789012:child-topic-recreated-0002';

const topicRecord = (physicalId: string, displayName: string) => ({
  physicalId,
  resourceType: TOPIC,
  provisionedBy: 'sdk',
  properties: { DisplayName: displayName },
  attributes: {},
  dependencies: [],
});

const stateOf = (stackName: string, resources: Record<string, unknown>) => ({
  version: 10,
  stackName,
  region: REGION,
  resources,
  outputs: {},
  lastModified: 1,
});

const segment = (runId: string, operations: unknown[]): RollbackJournalSegment =>
  ({
    runId,
    timestamp: 1,
    reason: 'nested-pending-parent',
    initialDeploy: false,
    operations,
  }) as unknown as RollbackJournalSegment;

const LATER = 'arn:aws:sns:us-east-1:123456789012:child-topic-later-0003';
const inPlace = {
  logicalId: 'NestedTopic',
  changeType: 'UPDATE',
  resourceType: TOPIC,
  physicalId: BEFORE,
  provisionedBy: 'sdk',
  properties: { DisplayName: 'v2' },
  previousState: topicRecord(BEFORE, 'v1'),
  wasReplaced: false,
};

const created = {
  logicalId: 'NestedTopic',
  changeType: 'CREATE',
  resourceType: TOPIC,
  physicalId: LATER,
  provisionedBy: 'sdk',
  properties: { DisplayName: 'v0' },
};

const del = vi.fn(async () => undefined);
const update = vi.fn(async (_logicalId: string, physicalId: string) => ({
  physicalId,
  wasReplaced: false,
  attributes: {},
}));

function harness(
  segments: RollbackJournalSegment[],
  runIds: string[] = ['r'],
  childMoves = new Map()
) {
  const child = topicRecord(LATER, 'v0');
  const states: Record<string, unknown> = {
    [PARENT]: stateOf(PARENT, {}),
    [CHILD]: stateOf(CHILD, { NestedTopic: child }),
  };
  const stateBackend = {
    getState: vi.fn(async (name: string) =>
      states[name] === undefined ? null : { state: structuredClone(states[name]), etag: 'e0' }
    ),
    listStacks: vi.fn(async () =>
      Object.keys(states).map((stackName) => ({ stackName, region: REGION }))
    ),
    loadRollbackJournal: vi.fn().mockResolvedValue({ segments }),
    saveState: vi.fn().mockResolvedValue('e1'),
    loadCreateTokenLedger: vi.fn().mockResolvedValue(null),
    saveCreateTokenLedger: vi.fn().mockResolvedValue(undefined),
  };
  const ctx = {
    stateBackend,
    lockManager: {
      acquireLockWithRetry: vi.fn().mockResolvedValue(true),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    },
    providerRegistry: {
      getProviderFor: () => ({ provider: { update, delete: del }, provisionedBy: 'sdk' }),
    },
    parentStackName: PARENT,
    parentRegion: REGION,
    accountId: '1',
    awsClients: {},
    stateBucket: 'b',
  };
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return async () => {
    for (const runId of runIds) {
      const run: NestedRevertRun = {
        runId,
        settled: new Map(),
        journaled: true,
        warnings: 0,
        childMoves,
      };
      await revertNestedChildFromJournal({
        ctx: ctx as never,
        logicalId: 'Child',
        childStackName: CHILD,
        region: REGION,
        run,
        logger: logger as never,
      }).catch(() => undefined);
    }
  };
}

beforeEach(() => {
  update.mockClear();
  del.mockClear();
  vi.mocked(replayRollback).mockClear();
});

describe("a nested child's segments share one run's skips (#9435)", () => {
  it('the newer segment skips its in-place update, so the older CREATE leaves the copy', async () => {
    // Older segment: the CREATE of LATER; newer: an in-place update journaled on BEFORE, while the
    // record names LATER, which no re-create of this run made from BEFORE.
    await harness([segment('r', [created]), segment('r', [inPlace])])();
    expect(update).not.toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
    const passed = vi.mocked(replayRollback).mock.calls.map((c) => c[4]?.revisionMoves);
    expect(passed.length).toBe(2);
    expect(passed[0]).toBeDefined();
    expect(passed[0]).toBe(passed[1]);
  });

  it('with no newer skip the older CREATE deletes its copy, as on main', async () => {
    await harness([segment('r', [created])])();
    expect(del).toHaveBeenCalledTimes(1);
  });

  // Parent segments of two runs replay the child once each: the newer run's skip still holds.
  it("the skip outlives the child's newer parent run, so the older run's CREATE leaves the copy", async () => {
    await harness([segment('r1', [created]), segment('r2', [inPlace])], ['r2', 'r1'])();
    expect(update).not.toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
  });

  it('the preview of the same two parent runs shows both steps skipped', async () => {
    const segments = [segment('r1', [created]), segment('r2', [inPlace])];
    const backend = {
      getState: vi.fn(async () => ({ state: stateOf(CHILD, { NestedTopic: topicRecord(LATER, 'v0') }) })),
      loadRollbackJournal: vi.fn().mockResolvedValue({ segments }),
    };
    const childMoves = new Map();
    const lines = [
      ...(await previewNestedChildRevert(backend as never, CHILD, REGION, 'r2', false, childMoves)),
      ...(await previewNestedChildRevert(backend as never, CHILD, REGION, 'r1', false, childMoves)),
    ];
    const steps = lines.filter((l) => l.includes('NestedTopic'));
    expect(steps).toHaveLength(2);
    for (const step of steps) expect(step).toMatch(/skip/i);
  });

  // An interrupted child replay carried its move onto this segment: the CREATE follows it.
  it("an older child segment's carried move loads, so its CREATE deletes the moved copy", async () => {
    const carried = {
      ...segment('r', [{ ...created, physicalId: BEFORE }]),
      restoredMoves: { NestedTopic: { [BEFORE]: LATER } },
    };
    await harness([carried as RollbackJournalSegment])();
    expect(del).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(del.mock.calls[0])).toContain(LATER);
  });
});
