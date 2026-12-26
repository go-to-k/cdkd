/**
 * go-to-k/cdkd#9435: a nested child's replay reads the same re-create
 * evidence as the stack's own `cdkd rollback`: the child record's
 * `recreatedFrom`. An older in-place update whose copy a newer segment's
 * reversal re-created is then reverted, and one with no such evidence is
 * skipped.
 *
 * The replay here is the REAL executor down to the provider's update.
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

const update = vi.fn(async (_logicalId: string, physicalId: string) => ({
  physicalId,
  wasReplaced: false,
  attributes: {},
}));

function harness(segments: RollbackJournalSegment[], vouched: boolean) {
  const child = {
    ...topicRecord(RECREATED, 'v2'),
    ...(vouched && { recreatedFrom: { from: BEFORE, to: RECREATED } }),
  };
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
      getProviderFor: () => ({ provider: { update, delete: vi.fn() }, provisionedBy: 'sdk' }),
    },
    parentStackName: PARENT,
    parentRegion: REGION,
    accountId: '1',
    awsClients: {},
    stateBucket: 'b',
  };
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const run: NestedRevertRun = { runId: 'r', settled: new Map(), journaled: true, warnings: 0 };
  return () =>
    revertNestedChildFromJournal({
      ctx: ctx as never,
      logicalId: 'Child',
      childStackName: CHILD,
      region: REGION,
      run,
      logger: logger as never,
    }).catch(() => undefined);
}

beforeEach(() => {
  update.mockClear();
  vi.mocked(replayRollback).mockClear();
});

describe("a nested child's replay reads the record's re-create evidence (#9435)", () => {
  it('an older in-place update reverts the copy a rollback re-created, from its record', async () => {
    await harness([segment('r', [inPlace]), segment('r', [])], true)();
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0]![1]).toBe(RECREATED);
  });

  it('with no evidence the older in-place update is skipped', async () => {
    await harness([segment('r', [inPlace]), segment('r', [])], false)();
    expect(update).not.toHaveBeenCalled();
  });
});
