/**
 * go-to-k/cdkd#7524: a failed deploy (`--no-rollback`) journals {CREATE Topic,
 * UPDATE Queue}; a later deploy SUCCEEDS over it (Topic kept, Queue updated
 * again) but its journal delete never runs (a kill after the save) or fails.
 * `cdkd rollback` replayed the stale segment underneath the success: the
 * record's physical id equals the CREATE's, so it deleted Topic, and it reset
 * Queue to the pre-failure bag. The success save now names the segment in the
 * record (`supersededJournalSegments`), and the replay leaves it alone.
 * Driven through the real command and the real executor.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { StackState } from '../../../src/types/state.js';
import { readAtKeyRegion } from '../_state-read-double.js';

const logger = vi.hoisted(() => {
  const l: Record<string, unknown> = {};
  Object.assign(l, {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => l,
  });
  return l;
});
vi.mock('../../../src/utils/logger.js', () => ({ getLogger: () => logger }));
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));

const provider = vi.hoisted(() => ({
  create: vi.fn(),
  update: vi.fn(),
  delete: vi.fn(),
}));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
    setCustomResourceResponseBucket: vi.fn(),
  })),
}));
vi.mock('../../../src/cli/commands/deployment-events-run.js', () => ({
  startRunRecorder: () => ({
    record: vi.fn(),
    finalize: vi.fn().mockResolvedValue(undefined),
  }),
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(() => ({ destroy: vi.fn() })),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (_c: unknown, fn: () => unknown) => fn(),
  getAwsClients: vi.fn(() => ({})),
}));
vi.mock('../../../src/provisioning/nested-stack-context.js', () => ({
  withNestedStackContext: (_ctx: unknown, fn: () => unknown) => fn(),
}));
vi.mock('../../../src/provisioning/resource-name.js', () => ({
  fallbackNamePathFor: () => undefined,
  withNameGeneration: (_binding: unknown, fn: () => unknown) => fn(),
  isNameGeneration: (value: unknown) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0,
  stackInstanceNameSuffix: () => '000000000000',
  withStackScope: (_name: string, fn: () => unknown) => fn(),
  withSkipPrefix: (_skip: boolean, fn: () => unknown) => fn(),
  getCurrentSkipPrefix: () => true,
  explicitNamePropertyFor: () => undefined,
}));

const setupMock = vi.fn();
vi.mock('../../../src/cli/commands/state.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/cli/commands/state.js')>(
    '../../../src/cli/commands/state.js'
  );
  return { ...actual, setupStateBackend: (...args: unknown[]) => setupMock(...args) };
});

import { rollbackCommand } from '../../../src/cli/commands/rollback.js';

const REGION = 'us-east-1';
const STACK = 'S';
const TOPIC = 'AWS::SNS::Topic';
const QUEUE = 'AWS::SQS::Queue';

const topic = {
  physicalId: 'my-topic',
  resourceType: TOPIC,
  properties: { TopicName: 'my-topic' },
  attributes: {},
  provisionedBy: 'sdk' as const,
};
const queue = (visibility: number) => ({
  physicalId: 'https://sqs/q',
  resourceType: QUEUE,
  properties: { VisibilityTimeout: visibility },
  attributes: {},
  provisionedBy: 'sdk' as const,
});

/** The failed deploy's completed CREATE: the successful deploy kept Topic. */
const createTopic = {
  logicalId: 'Topic',
  changeType: 'CREATE',
  resourceType: TOPIC,
  physicalId: 'my-topic',
  properties: topic.properties,
  provisionedBy: 'sdk',
};
/** The failed deploy's completed UPDATE (10 -> 20); the success then set 30. */
const updateQueue = {
  logicalId: 'Queue',
  changeType: 'UPDATE',
  resourceType: QUEUE,
  physicalId: 'https://sqs/q',
  properties: { VisibilityTimeout: 20 },
  previousResourceType: QUEUE,
  previousState: queue(10),
  provisionedBy: 'sdk',
};

/** The failed deploy's segment. */
const STALE = { timestamp: 1000, runId: 'run-failed', reason: 'no-rollback-failure' };
/** What the successful deploy's save named. */
const STAMP = [{ timestamp: 1000, runId: 'run-failed' }];

let backend: Record<string, ReturnType<typeof vi.fn>>;

function install(
  stamp: StackState['supersededJournalSegments'],
  segments: Record<string, unknown>[],
  queueNow = 30,
  resources?: StackState['resources']
): void {
  const record: StackState = {
    version: 18,
    stackName: STACK,
    region: REGION,
    resources: resources ?? { Topic: structuredClone(topic), Queue: queue(queueNow) },
    outputs: {},
    ...(stamp !== undefined && { supersededJournalSegments: stamp }),
    lastModified: 1,
  };
  backend = {
    listTopLevelPrefixes: vi.fn().mockResolvedValue([]),
    getRegistryMarker: vi.fn().mockResolvedValue(null),
    claimRegistryMarker: vi.fn().mockResolvedValue('claimed'),
    listStacks: vi.fn().mockResolvedValue([{ stackName: STACK, region: REGION }]),
    listRawKeys: vi.fn().mockResolvedValue([]),
    getState: vi.fn().mockResolvedValue(readAtKeyRegion(record, REGION)),
    loadRollbackJournal: vi.fn().mockResolvedValue({
      journalVersion: 1,
      stackName: STACK,
      region: REGION,
      segments: structuredClone(segments),
    }),
    saveState: vi.fn().mockResolvedValue('etag-2'),
    addRollbackJournalEvidence: vi.fn(async () => undefined),
    popRollbackJournalSegment: vi.fn().mockResolvedValue(0),
    dropRollbackJournalSegments: vi.fn().mockResolvedValue(1),
    setRollbackJournalFailedOperations: vi.fn().mockResolvedValue(undefined),
    deleteState: vi.fn().mockResolvedValue(undefined),
    deleteRollbackJournal: vi.fn().mockResolvedValue(undefined),
  };
  setupMock.mockResolvedValue({
    stateBackend: backend,
    lockManager: {
      acquireLockWithRetry: vi.fn().mockResolvedValue(undefined),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    },
    awsClients: {},
    region: REGION,
    bucket: 'b',
    prefix: 'cdkd',
    exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
    dispose: vi.fn(),
  });
}

const opts = (revertFailed?: boolean) =>
  ({
    yes: true,
    stateBucket: 'b',
    region: REGION,
    ...(revertFailed && { revertFailed: true }),
  }) as unknown as Parameters<typeof rollbackCommand>[1];

const warnLines = (): string[] =>
  (logger['warn'] as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));

/** The drop predicate the command handed the backend, applied to `segment`. */
const dropped = (segment: Record<string, unknown>): boolean =>
  (backend['dropRollbackJournalSegments']!.mock.calls[0]![2] as (s: unknown) => boolean)(segment);

describe('cdkd rollback never replays a segment a later successful deploy superseded (go-to-k/cdkd#7524)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    provider.delete.mockResolvedValue(undefined);
    provider.update.mockResolvedValue({ physicalId: 'https://sqs/q', wasReplaced: false });
  });

  // `supersededLogicalIds` is what a failed journal delete after the success
  // writes (only for the ids the success CHANGED: Queue, never the NO_CHANGE
  // Topic); a kill before the delete writes nothing. Both are covered.
  it.each([
    ['a kill after the success save (no mark)', {}],
    ['a failed delete after it (superseded mark)', { supersededLogicalIds: ['Queue'] }],
  ])(
    'neither deletes the kept CREATE nor reverts the UPDATE: %s',
    async (_what, mark) => {
      // `initialDeploy: true`: the failed deploy was the first one, which must
      // not make the emptied journal delete the successful deploy's record.
      install(STAMP, [
        { ...STALE, ...mark, initialDeploy: true, operations: [createTopic, updateQueue] },
      ]);

      const thrown = await rollbackCommand(STACK, opts()).catch((e: unknown) => e);

      expect(thrown).toBeUndefined();
      expect(provider.delete).not.toHaveBeenCalled();
      expect(provider.update).not.toHaveBeenCalled();
      expect(backend['saveState']).not.toHaveBeenCalled();
      expect(backend['deleteState']).not.toHaveBeenCalled();
      expect(warnLines().some((l) => l.includes('predate a later successful deploy'))).toBe(true);
      // The dead segment is cleared, by identity.
      expect(backend['dropRollbackJournalSegments']).toHaveBeenCalledTimes(1);
      expect(dropped(STALE)).toBe(true);
      expect(dropped({ ...STALE, runId: 'other' })).toBe(false);
    }
  );

  it('control: the same segment without the record stamp is replayed (the pre-fix behaviour)', async () => {
    install(undefined, [{ ...STALE, initialDeploy: false, operations: [createTopic, updateQueue] }]);

    await rollbackCommand(STACK, opts()).catch((e: unknown) => e);

    expect(provider.delete).toHaveBeenCalledTimes(1);
    expect(provider.delete.mock.calls[0]![1]).toBe('my-topic');
    expect(provider.update).toHaveBeenCalledTimes(1);
    expect(backend['dropRollbackJournalSegments']).not.toHaveBeenCalled();
  });

  it('an unstamped segment carrying supersededLogicalIds (a newer segment popped after its revert) still replays', async () => {
    // `popRollbackJournalSegment` carries a reverted newer segment's op ids
    // onto this one; its own ops are still the rollback's to revert.
    install(undefined, [
      {
        ...STALE,
        initialDeploy: false,
        supersededLogicalIds: ['Topic', 'Queue'],
        operations: [createTopic, updateQueue],
      },
    ]);

    await rollbackCommand(STACK, opts()).catch((e: unknown) => e);

    expect(provider.delete).toHaveBeenCalledTimes(1);
    expect(provider.update).toHaveBeenCalledTimes(1);
  });

  it('a later failed deploy over the success is reverted; the superseded segment under it is not', async () => {
    const laterUpdate = {
      ...updateQueue,
      properties: { VisibilityTimeout: 40 },
      previousState: queue(30),
    };
    install(STAMP, [
      { ...STALE, initialDeploy: false, operations: [createTopic, updateQueue] },
      {
        timestamp: 3000,
        runId: 'run-later',
        reason: 'no-rollback-failure',
        initialDeploy: false,
        operations: [laterUpdate],
      },
    ], 40);

    const thrown = await rollbackCommand(STACK, opts()).catch((e: unknown) => e);

    expect(thrown).toBeUndefined();
    // Back to the SUCCESS's value, not past it.
    expect(provider.update).toHaveBeenCalledTimes(1);
    expect(provider.update.mock.calls[0]![3]).toEqual({ VisibilityTimeout: 30 });
    expect(provider.delete).not.toHaveBeenCalled();
    expect(backend['popRollbackJournalSegment']).toHaveBeenCalledTimes(1);
    expect(dropped(STALE)).toBe(true);
  });

  it('--revert-failed: a superseded failed UPDATE is not reverted; its proven orphan still reaches the orphan path', async () => {
    const failedUpdate = {
      logicalId: 'Queue',
      changeType: 'UPDATE',
      resourceType: QUEUE,
      physicalId: 'https://sqs/q',
      attemptedProperties: { VisibilityTimeout: 20 },
      previousState: queue(10),
      provisionedBy: 'sdk',
    };
    const provenOrphan = {
      logicalId: 'Stray',
      changeType: 'CREATE',
      resourceType: TOPIC,
      physicalId: 'stray-topic',
      attemptedProperties: { TopicName: 'stray-topic' },
      physicalIdRecoveredFromError: true,
      deletionPolicy: 'Delete',
      provisionedBy: 'sdk',
    };
    install(STAMP, [
      {
        ...STALE,
        initialDeploy: false,
        operations: [createTopic],
        failedOperations: [failedUpdate, provenOrphan],
      },
    ]);

    const thrown = await rollbackCommand(STACK, opts(true)).catch((e: unknown) => e);

    // The orphan reached the orphan path, whose own identity proof (no
    // recorded identity here) skips it with a warning: exit 2.
    expect(String(thrown)).toContain('1 skipped/unrecoverable operation(s)');
    expect(warnLines().some((l) => l.includes('Skipping failed CREATE of Stray'))).toBe(true);
    expect(provider.update).not.toHaveBeenCalled();
    // The kept CREATE is not deleted; the orphan no record holds still goes
    // through the orphan path (whose own identity proof decides its delete).
    expect(provider.delete.mock.calls.some((c) => c[1] === 'my-topic')).toBe(false);
    const info = (logger['info'] as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));
    expect(info.some((l) => l.includes('delete') && l.includes('Stray'))).toBe(true);
    expect(info.some((l) => l.includes('Queue'))).toBe(false);
    // Kept for its orphan: replayed and popped, not dropped.
    expect(backend['dropRollbackJournalSegments']).not.toHaveBeenCalled();
    expect(backend['popRollbackJournalSegment']).toHaveBeenCalledTimes(1);
  });

  it('a superseded first-deploy segment kept for its orphan never deletes the record', async () => {
    // The successful deploy recorded an empty stack; the failed FIRST deploy's
    // segment survives for a proven orphan. Replaying it empties the journal,
    // which must not read as "the first deploy was rolled back".
    install(
      STAMP,
      [
        {
          ...STALE,
          initialDeploy: true,
          operations: [createTopic],
          failedOperations: [
            {
              logicalId: 'Stray',
              changeType: 'CREATE',
              resourceType: TOPIC,
              physicalId: 'stray-topic',
              attemptedProperties: { TopicName: 'stray-topic' },
              physicalIdRecoveredFromError: true,
              deletionPolicy: 'Delete',
              provisionedBy: 'sdk',
            },
          ],
        },
      ],
      30,
      {}
    );

    await rollbackCommand(STACK, opts()).catch((e: unknown) => e);

    expect(backend['popRollbackJournalSegment']).toHaveBeenCalledTimes(1);
    expect(backend['deleteState']).not.toHaveBeenCalled();
  });

  it('drops an emptied superseded segment by identity BEFORE the positional pops', async () => {
    // Both stamped: the older keeps a proven orphan (replayed and popped), the
    // newer is left with nothing (dropped). A pop before the drop would remove
    // the newer one positionally and leave the older behind.
    const older = {
      ...STALE,
      initialDeploy: false,
      operations: [],
      failedOperations: [
        {
          logicalId: 'Stray',
          changeType: 'CREATE',
          resourceType: TOPIC,
          physicalId: 'stray-topic',
          attemptedProperties: { TopicName: 'stray-topic' },
          physicalIdRecoveredFromError: true,
          deletionPolicy: 'Delete',
          provisionedBy: 'sdk',
        },
      ],
    };
    const newer = {
      timestamp: 2000,
      runId: 'run-2',
      reason: 'no-rollback-failure',
      initialDeploy: false,
      // Not a CREATE of the orphan's type, which would demote it.
      operations: [updateQueue],
    };
    install([...STAMP, { timestamp: 2000, runId: 'run-2' }], [older, newer]);

    await rollbackCommand(STACK, opts()).catch((e: unknown) => e);

    expect(backend['dropRollbackJournalSegments']).toHaveBeenCalledTimes(1);
    expect(dropped(newer)).toBe(true);
    expect(dropped(older)).toBe(false);
    expect(backend['popRollbackJournalSegment']).toHaveBeenCalledTimes(1);
    expect(backend['dropRollbackJournalSegments']!.mock.invocationCallOrder[0]!).toBeLessThan(
      backend['popRollbackJournalSegment']!.mock.invocationCallOrder[0]!
    );
    expect(provider.update).not.toHaveBeenCalled();
  });
});
