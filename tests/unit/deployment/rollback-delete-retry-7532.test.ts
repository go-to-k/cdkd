/**
 * go-to-k/cdkd#7532: every rollback replay DELETE is retried as the deploy's
 * delete and `cdkd destroy` retry theirs. A producer refused while its
 * consumer, deleted just before, is still DELETING (`DependencyViolation` /
 * "in use") is a refusal that clears on its own; single-shot, the rollback
 * reported it failed and left the producer in AWS.
 *
 * Per delete site: a transient refusal then success deletes with no
 * "Rollback failed"; a cdkd refusal (`markNonRetryable`) is one attempt; an
 * exhausted budget fails as before, after the deploy's 4 attempts.
 *
 * `withRetry` is the REAL loop with its waits recorded, not slept: the
 * classification and the budget are the subject.
 */

import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  replayRollback,
  replayFailedOperations,
  type CompletedOperation,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import type { ResourceState } from '../../../src/types/state.js';
import type { ResourceUpdateResult } from '../../../src/types/resource.js';
import { markNonRetryable } from '../../../src/deployment/retryable-errors.js';
import {
  newMovedIdCleanupQueue,
  queueMovedIdCleanup,
  runMovedIdCleanups,
} from '../../../src/deployment/rollback-executor/replay-moved-id-cleanup.js';
import { markCreatedBeforeFailure } from '../../../src/provisioning/auxiliary-failure.js';
import { isTerminalDeleteFailure } from '../../../src/provisioning/providers/deletion-protection-compensation.js';
import { SECRET_MASK } from '../../../src/deployment/secret-redaction.js';
import { awsSdkError } from '../_aws-sdk-error.js';

const { sleeps } = vi.hoisted(() => ({ sleeps: [] as number[] }));

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return {
    ...actual,
    withRetry: (
      operation: () => Promise<unknown>,
      logicalId: string,
      opts: Record<string, unknown> = {}
    ) =>
      actual.withRetry(operation, logicalId, {
        ...opts,
        sleep: async (ms: number) => {
          sleeps.push(ms);
        },
      }),
  };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const TYPE = 'AWS::S3::Bucket';
const IN_USE = 'DependencyViolation: resource sg-1 has a dependent object';

const printed = { warn: [] as string[] };
const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn((m: unknown) => printed.warn.push(String(m))),
  error: vi.fn(),
  setLevel: vi.fn(),
  child: () => logger,
} as unknown as RollbackExecutorContext['logger'];

function res(physicalId: string, overrides: Partial<ResourceState> = {}): ResourceState {
  return {
    physicalId,
    resourceType: TYPE,
    properties: {},
    attributes: {},
    dependencies: [],
    ...overrides,
  };
}

type Mode = 'transient-then-ok' | 'non-retryable' | 'always-transient';

/** A delete answering by `mode`; only `target` ids are refused. */
function deleteFor(mode: Mode, target: string) {
  let refusals = 0;
  return vi.fn(async (_logicalId: string, physicalId: string) => {
    if (physicalId !== target) return undefined;
    if (mode === 'non-retryable') throw markNonRetryable(new Error('cdkd refused the delete'));
    if (mode === 'always-transient' || refusals++ === 0) {
      throw awsSdkError(IN_USE, 'DependencyViolation');
    }
    return undefined;
  });
}

function ctxFor(provider: Record<string, unknown>): {
  ctx: RollbackExecutorContext;
  events: string[];
} {
  const events: string[] = [];
  return {
    events,
    ctx: {
      region: 'us-east-1',
      logger,
      providerRegistry: {
        getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
      } as unknown as RollbackExecutorContext['providerRegistry'],
      recordEvent: (e) => events.push(e.eventType),
    },
  };
}

function deleteCallsTo(del: ReturnType<typeof vi.fn>, physicalId: string): number {
  return del.mock.calls.filter((c) => c[1] === physicalId).length;
}

const slept = (): number => sleeps.reduce((a, b) => a + b, 0);

const rollbackFailed = (): string[] => printed.warn.filter((l) => l.includes('Rollback failed'));

beforeEach(() => {
  sleeps.length = 0;
  printed.warn.length = 0;
});

describe('unmeasured protection on rollback (#8310)', () => {
  const resourceType = 'AWS::CloudTrail::Dashboard';
  const observedProperties = { TerminationProtectionEnabled: true };
  const op = { logicalId: 'B', physicalId: 'new-b', resourceType };
  const current = () => ({ B: res('new-b', { resourceType, observedProperties }) });

  it('the deferred cleanup checks the record of the id it moved off', async () => {
    const provider = { create: vi.fn(), update: vi.fn(), delete: vi.fn() };
    const { ctx } = ctxFor(provider);
    const stateResources = { B: res('old-b', { resourceType }) };
    const result = {
      failures: 0, warnings: 0, skipped: 0, interrupted: false, orphaned: [], rolledBackCreates: [],
    };
    const settled = vi.fn();
    const queued = vi.fn();
    const queue = newMovedIdCleanupQueue({ onSuperseded: queued, onSupersededSettled: settled });
    queueMovedIdCleanup(queue, { ctx, result, stateResources, mask: (s) => s },
      op, current().B, { oldPhysicalIdLeftForCleanup: true },
      { provider, provisionedBy: 'cc-api', secrets: new Map() });
    await runMovedIdCleanups(queue, {
      ctx, result, stateResources, stackName: 'S', afterOp: undefined, interrupted: false,
    });
    expect(queued).toHaveBeenCalledOnce();
    expect(settled).not.toHaveBeenCalled();
    expect(provider.delete).not.toHaveBeenCalled();
    expect(printed.warn.join(' ')).toContain('TerminationProtectionEnabled');
  });

  it.each(['completed', 'failed'] as const)('checks the record of a %s CREATE even with an empty journal bag', async (kind) => {
    const del = vi.fn();
    const { ctx } = ctxFor({ delete: del });
    ctx.removeProtection = true;
    const state = current();
    const result = kind === 'completed'
      ? await replayRollback([{ ...op, changeType: 'CREATE', properties: {} }], state, 'S', ctx)
      : await replayFailedOperations([{ ...op, changeType: 'CREATE', attemptedProperties: {} }], state, 'S', ctx, {});
    expect(result.failures).toBe(1);
    expect(rollbackFailed().join(' ')).toContain('TerminationProtectionEnabled');
    expect(del).not.toHaveBeenCalled();
    expect(state.B.physicalId).toBe('new-b');
  });

  it.each(['retained', 'create-first', 'delete-first'])('checks the new copy before reversing a %s replacement', async (order) => {
    const provider = { delete: vi.fn(), create: vi.fn() };
    const { ctx } = ctxFor(provider);
    const state = current();
    const result = await replayRollback([{
      ...op, changeType: 'UPDATE',
      previousState: res('old-b', { resourceType, properties: { Name: 'old' } }),
      ...(order === 'delete-first' && { oldDeletedBeforeCreate: true }),
      ...(order === 'retained' && { oldResourceRetained: true }),
    }], state, 'S', ctx);
    expect(result.failures).toBe(1);
    expect(rollbackFailed().join(' ')).toContain('TerminationProtectionEnabled');
    expect(provider.create).not.toHaveBeenCalled();
    expect(provider.delete).not.toHaveBeenCalled();
    expect(state.B.physicalId).toBe('new-b');
  });
});

describe('rollback of a completed CREATE (replay-orphan-delete)', () => {
  const ops: CompletedOperation[] = [
    { logicalId: 'B', changeType: 'CREATE', resourceType: TYPE, physicalId: 'phys-B' },
  ];

  it('a transient in-use refusal, then success: deleted, no failure', async () => {
    const del = deleteFor('transient-then-ok', 'phys-B');
    const { ctx, events } = ctxFor({ delete: del });
    const state = { B: res('phys-B') };
    const result = await replayRollback(ops, state, 'S', ctx);
    expect(deleteCallsTo(del, 'phys-B')).toBe(2);
    expect(result.failures).toBe(0);
    expect(state).not.toHaveProperty('B');
    expect(rollbackFailed()).toEqual([]);
    expect(events).toContain('ROLLBACK_RESOURCE_SUCCEEDED');
    // The deploy delete's budget: from 5 s (slept in 1 s interrupt checks).
    expect(slept()).toBe(5_000);
  });

  it('a cdkd refusal: one attempt', async () => {
    const del = deleteFor('non-retryable', 'phys-B');
    const { ctx } = ctxFor({ delete: del });
    const state = { B: res('phys-B') };
    const result = await replayRollback(ops, state, 'S', ctx);
    expect(deleteCallsTo(del, 'phys-B')).toBe(1);
    expect(result.failures).toBe(1);
    expect(state).toHaveProperty('B');
    expect(slept()).toBe(0);
  });

  it('an exhausted budget: 4 attempts, then the failure as before', async () => {
    const del = deleteFor('always-transient', 'phys-B');
    const { ctx, events } = ctxFor({ delete: del });
    const state = { B: res('phys-B') };
    const result = await replayRollback(ops, state, 'S', ctx);
    expect(deleteCallsTo(del, 'phys-B')).toBe(4);
    expect(slept()).toBe(5_000 + 8_000 + 8_000);
    expect(result.failures).toBe(1);
    expect(state).toHaveProperty('B');
    expect(rollbackFailed()).toHaveLength(1);
    expect(events).toContain('ROLLBACK_RESOURCE_FAILED');
  });

  it('a skipped outcome is returned, never retried', async () => {
    const del = vi.fn().mockResolvedValue({ outcome: 'skipped', reason: 'no delete issued' });
    const { ctx } = ctxFor({ delete: del });
    const result = await replayRollback(ops, { B: res('phys-B') }, 'S', ctx);
    expect(del).toHaveBeenCalledOnce();
    expect(result.failures).toBe(1);
  });

  it("a 'Too Many Requests' text (a lost 429 status) is retried, as destroy retries it", async () => {
    let calls = 0;
    const del = vi.fn(async () => {
      if (calls++ === 0) throw new Error('Too Many Requests');
      return undefined;
    });
    const { ctx } = ctxFor({ delete: del });
    const state = { B: res('phys-B') };
    const result = await replayRollback(ops, state, 'S', ctx);
    expect(del).toHaveBeenCalledTimes(2);
    expect(result.failures).toBe(0);
    expect(state).not.toHaveProperty('B');
  });

  it('an interrupt during the wait ends the retry: one attempt, the op failed', async () => {
    let interrupted = false;
    const del = vi.fn(async () => {
      interrupted = true;
      throw awsSdkError(IN_USE, 'DependencyViolation');
    });
    const { ctx } = ctxFor({ delete: del });
    const state = { B: res('phys-B') };
    const result = await replayRollback(ops, state, 'S', ctx, {
      isInterrupted: () => interrupted,
    });
    expect(del).toHaveBeenCalledOnce();
    expect(state).toHaveProperty('B');
    expect(result.failures).toBe(1);
    expect(rollbackFailed()).toEqual([
      '  Rollback failed for B (CREATE): Rollback interrupted while retrying a resource delete',
    ]);
  });

  it('a disableOuterRetry provider: one attempt', async () => {
    const del = deleteFor('always-transient', 'phys-B');
    const { ctx } = ctxFor({ delete: del, disableOuterRetry: true });
    const result = await replayRollback(ops, { B: res('phys-B') }, 'S', ctx);
    expect(del).toHaveBeenCalledOnce();
    expect(result.failures).toBe(1);
  });

  it('--remove-protection: only the last attempt is final for the compensation', async () => {
    const finals: boolean[] = [];
    const del = vi.fn(async () => {
      const error = awsSdkError(IN_USE, 'DependencyViolation');
      // What a protection flip's compensation reads before rethrowing.
      finals.push(isTerminalDeleteFailure(error));
      throw error;
    });
    const { ctx } = ctxFor({ delete: del });
    ctx.removeProtection = true;
    const result = await replayRollback(ops, { B: res('phys-B') }, 'S', ctx);
    expect(finals).toEqual([false, false, false, true]);
    expect(result.failures).toBe(1);
  });
});

describe('rollback of a failed CREATE (replay-failed)', () => {
  const failed: FailedOperation[] = [
    {
      logicalId: 'B',
      changeType: 'CREATE',
      resourceType: TYPE,
      physicalId: 'phys-B',
      attemptedProperties: {},
    },
  ];

  it('a transient in-use refusal, then success: deleted, nothing outstanding', async () => {
    const del = deleteFor('transient-then-ok', 'phys-B');
    const { ctx } = ctxFor({ delete: del });
    const state = { B: res('phys-B') };
    const result = await replayFailedOperations(failed, state, 'S', ctx, {});
    expect(deleteCallsTo(del, 'phys-B')).toBe(2);
    expect(result.failures).toBe(0);
    expect(result.remainingFailedOps).toEqual([]);
    expect(state).not.toHaveProperty('B');
  });

  it('a cdkd refusal: one attempt', async () => {
    const del = deleteFor('non-retryable', 'phys-B');
    const { ctx } = ctxFor({ delete: del });
    const result = await replayFailedOperations(failed, { B: res('phys-B') }, 'S', ctx, {});
    expect(deleteCallsTo(del, 'phys-B')).toBe(1);
    expect(result.failures).toBe(1);
  });

  it('an exhausted budget: 4 attempts, the op stays outstanding', async () => {
    const del = deleteFor('always-transient', 'phys-B');
    const { ctx } = ctxFor({ delete: del });
    const state = { B: res('phys-B') };
    const result = await replayFailedOperations(failed, state, 'S', ctx, {});
    expect(deleteCallsTo(del, 'phys-B')).toBe(4);
    expect(result.failures).toBe(1);
    expect(result.remainingFailedOps.map((op) => op.logicalId)).toEqual(['B']);
    expect(state).toHaveProperty('B');
  });
});

describe('reverse replacement, re-adopting a retained old resource (replay-revert)', () => {
  const ops = (): CompletedOperation[] => [
    {
      logicalId: 'B',
      changeType: 'UPDATE',
      resourceType: TYPE,
      physicalId: 'new-b',
      previousState: res('old-b', { updateReplacePolicy: 'Retain' }),
      oldResourceRetained: true,
    },
  ];

  it('a transient in-use refusal, then success: re-adopted', async () => {
    const del = deleteFor('transient-then-ok', 'new-b');
    const { ctx } = ctxFor({ delete: del });
    const state = { B: res('new-b') };
    const result = await replayRollback(ops(), state, 'S', ctx);
    expect(deleteCallsTo(del, 'new-b')).toBe(2);
    expect(result.failures).toBe(0);
    expect(state.B.physicalId).toBe('old-b');
  });

  it('a cdkd refusal: one attempt', async () => {
    const del = deleteFor('non-retryable', 'new-b');
    const { ctx } = ctxFor({ delete: del });
    const state = { B: res('new-b') };
    const result = await replayRollback(ops(), state, 'S', ctx);
    expect(deleteCallsTo(del, 'new-b')).toBe(1);
    expect(result.failures).toBe(1);
    expect(state.B.physicalId).toBe('new-b');
  });

  it('an exhausted budget: 4 attempts, state still names the new copy', async () => {
    const del = deleteFor('always-transient', 'new-b');
    const { ctx } = ctxFor({ delete: del });
    const state = { B: res('new-b') };
    const result = await replayRollback(ops(), state, 'S', ctx);
    expect(deleteCallsTo(del, 'new-b')).toBe(4);
    expect(result.failures).toBe(1);
    expect(state.B.physicalId).toBe('new-b');
  });
});

describe('reverse replacement, deleting the new copy after the re-create (finish)', () => {
  const ops = (): CompletedOperation[] => [
    {
      logicalId: 'B',
      changeType: 'UPDATE',
      resourceType: TYPE,
      physicalId: 'new-b',
      previousState: res('old-b', { properties: { a: 1 } }),
    },
  ];
  const create = () => vi.fn().mockResolvedValue({ physicalId: 'old-b', attributes: {} });

  it('a transient in-use refusal, then success: no warning', async () => {
    const del = deleteFor('transient-then-ok', 'new-b');
    const { ctx } = ctxFor({ delete: del, create: create() });
    const state = { B: res('new-b') };
    const result = await replayRollback(ops(), state, 'S', ctx);
    expect(deleteCallsTo(del, 'new-b')).toBe(2);
    expect(result.failures).toBe(0);
    expect(result.warnings).toBe(0);
    expect(state.B.physicalId).toBe('old-b');
  });

  it('a cdkd refusal: one attempt, warned as before', async () => {
    const del = deleteFor('non-retryable', 'new-b');
    const { ctx } = ctxFor({ delete: del, create: create() });
    const result = await replayRollback(ops(), { B: res('new-b') }, 'S', ctx);
    expect(deleteCallsTo(del, 'new-b')).toBe(1);
    expect(result.warnings).toBe(1);
  });

  it('an exhausted budget: 4 attempts, warned as before', async () => {
    const del = deleteFor('always-transient', 'new-b');
    const { ctx } = ctxFor({ delete: del, create: create() });
    const result = await replayRollback(ops(), { B: res('new-b') }, 'S', ctx);
    expect(deleteCallsTo(del, 'new-b')).toBe(4);
    expect(result.failures).toBe(0);
    expect(result.warnings).toBe(1);
  });
});

describe('reverse replacement, deleting the new copy first (recreate)', () => {
  // The forward deleted the old resource first, so the revert does too.
  const ops = (): CompletedOperation[] => [
    {
      logicalId: 'B',
      changeType: 'UPDATE',
      resourceType: TYPE,
      physicalId: 'new-b',
      oldDeletedBeforeCreate: true,
      previousState: res('old-b', { properties: { a: 1 } }),
    },
  ];

  it('a transient in-use refusal, then success: re-created', async () => {
    const del = deleteFor('transient-then-ok', 'new-b');
    const create = vi.fn().mockResolvedValue({ physicalId: 'old-b', attributes: {} });
    const { ctx } = ctxFor({ delete: del, create });
    const state = { B: res('new-b') };
    const result = await replayRollback(ops(), state, 'S', ctx);
    expect(deleteCallsTo(del, 'new-b')).toBe(2);
    expect(create).toHaveBeenCalledOnce();
    expect(result.failures).toBe(0);
    expect(state.B.physicalId).toBe('old-b');
  });

  it('a cdkd refusal: one attempt, nothing re-created', async () => {
    const del = deleteFor('non-retryable', 'new-b');
    const create = vi.fn();
    const { ctx } = ctxFor({ delete: del, create });
    const result = await replayRollback(ops(), { B: res('new-b') }, 'S', ctx);
    expect(deleteCallsTo(del, 'new-b')).toBe(1);
    expect(create).not.toHaveBeenCalled();
    expect(result.failures).toBe(1);
  });

  it('an exhausted budget: 4 attempts, nothing re-created', async () => {
    const del = deleteFor('always-transient', 'new-b');
    const create = vi.fn();
    const { ctx } = ctxFor({ delete: del, create });
    const state = { B: res('new-b') };
    const result = await replayRollback(ops(), state, 'S', ctx);
    expect(deleteCallsTo(del, 'new-b')).toBe(4);
    expect(create).not.toHaveBeenCalled();
    expect(result.failures).toBe(1);
    expect(state.B.physicalId).toBe('new-b');
  });
});

describe('reverse replacement, deleting what a failed re-create made (failures)', () => {
  const ops = (): CompletedOperation[] => [
    {
      logicalId: 'B',
      changeType: 'UPDATE',
      resourceType: TYPE,
      physicalId: 'new-b',
      previousState: res('old-b', { properties: { a: 1 } }),
    },
  ];
  const create = () =>
    vi
      .fn()
      .mockRejectedValue(
        markCreatedBeforeFailure(new Error('tagging failed'), 'B', TYPE, 'made-by-recreate')
      );
  const leftWarning = (): string[] =>
    printed.warn.filter((l) => l.includes('could not delete') && l.includes('made-by-recreate'));

  it('a transient in-use refusal, then success: deleted, no leftover warning', async () => {
    const del = deleteFor('transient-then-ok', 'made-by-recreate');
    const { ctx } = ctxFor({ delete: del, create: create() });
    await replayRollback(ops(), { B: res('new-b') }, 'S', ctx);
    expect(deleteCallsTo(del, 'made-by-recreate')).toBe(2);
    expect(leftWarning()).toEqual([]);
  });

  it('a cdkd refusal: one attempt, left with a warning', async () => {
    const del = deleteFor('non-retryable', 'made-by-recreate');
    const { ctx } = ctxFor({ delete: del, create: create() });
    await replayRollback(ops(), { B: res('new-b') }, 'S', ctx);
    expect(deleteCallsTo(del, 'made-by-recreate')).toBe(1);
    expect(leftWarning()).toHaveLength(1);
  });

  it('an exhausted budget: 4 attempts, left with a warning', async () => {
    const del = deleteFor('always-transient', 'made-by-recreate');
    const { ctx } = ctxFor({ delete: del, create: create() });
    await replayRollback(ops(), { B: res('new-b') }, 'S', ctx);
    expect(deleteCallsTo(del, 'made-by-recreate')).toBe(4);
    expect(leftWarning()).toHaveLength(1);
  });
});

describe('deleting a physical id a rollback Update moved off (moved-id cleanup)', () => {
  const CR = 'Custom::Thing';
  const TOKEN = 'arn:aws:lambda:us-east-1:123456789012:function:handler';
  const OLD = { ServiceToken: TOKEN, Name: 'name-1' };
  const NEW = { ServiceToken: TOKEN, Name: 'name-2' };
  const ops = (): CompletedOperation[] => [
    {
      logicalId: 'Res',
      changeType: 'UPDATE',
      resourceType: CR,
      provisionedBy: 'sdk',
      physicalId: 'name-2',
      properties: NEW,
      previousState: res('name-1', { resourceType: CR, properties: OLD, provisionedBy: 'sdk' }),
      previousResourceType: CR,
      oldResourceRetained: false,
      oldDeletedBeforeCreate: false,
      wasReplaced: true,
      oldPhysicalIdLeftForCleanup: true,
    },
  ];
  const update = () =>
    vi.fn(
      async (): Promise<ResourceUpdateResult> => ({
        physicalId: 'name-1',
        wasReplaced: true,
        oldPhysicalIdLeftForCleanup: true,
        attributes: {},
      })
    );
  const live = () => ({
    Res: res('name-2', { resourceType: CR, properties: NEW, provisionedBy: 'sdk' }),
  });
  const leftWarning = (): string[] =>
    printed.warn.filter((l) => l.includes('deleting the physical id it moved off'));

  it('a transient in-use refusal, then success: deleted, no warning', async () => {
    const del = deleteFor('transient-then-ok', 'name-2');
    const { ctx } = ctxFor({ delete: del, update: update() });
    const result = await replayRollback(ops(), live(), 'S', ctx);
    expect(deleteCallsTo(del, 'name-2')).toBe(2);
    expect(result.warnings).toBe(0);
    expect(leftWarning()).toEqual([]);
  });

  it('a cdkd refusal: one attempt, warned', async () => {
    const del = deleteFor('non-retryable', 'name-2');
    const { ctx } = ctxFor({ delete: del, update: update() });
    const result = await replayRollback(ops(), live(), 'S', ctx);
    expect(deleteCallsTo(del, 'name-2')).toBe(1);
    expect(result.warnings).toBe(1);
    expect(leftWarning()).toHaveLength(1);
  });

  it('an exhausted budget: 4 attempts, warned', async () => {
    const del = deleteFor('always-transient', 'name-2');
    const { ctx } = ctxFor({ delete: del, update: update() });
    const result = await replayRollback(ops(), live(), 'S', ctx);
    expect(deleteCallsTo(del, 'name-2')).toBe(4);
    expect(result.warnings).toBe(1);
  });
});

describe('the retry and give-up lines go through the op masker', () => {
  const SECRET = 'deploy-generation-secret-7532';
  const lines = (): string[] =>
    [
      ...vi.mocked(logger.debug).mock.calls,
      ...vi.mocked(logger.info).mock.calls,
      ...vi.mocked(logger.warn).mock.calls,
    ].map((c) => String(c[0]));
  /** Always refused, quoting the failed deploy's secret back. */
  const refusing = () =>
    vi.fn(async () => {
      throw awsSdkError(`${IN_USE} (${SECRET})`, 'DependencyViolation');
    });
  const withBag = (ctx: RollbackExecutorContext, logicalId: string): RollbackExecutorContext => ({
    ...ctx,
    logOnlyNeedlesFor: (id: string) =>
      id === logicalId
        ? new Map([[SECRET, '{{resolve:secretsmanager:x:SecretString:k::}}']])
        : undefined,
  });
  const expectMasked = (): void => {
    const all = lines();
    // The per-attempt debug lines and the give-up summary were printed...
    expect(all.filter((l) => l.includes(SECRET_MASK)).length).toBeGreaterThan(1);
    // ...and none carries the secret.
    expect(all.filter((l) => l.includes(SECRET))).toEqual([]);
  };

  beforeEach(() => {
    vi.mocked(logger.debug).mockClear();
    vi.mocked(logger.info).mockClear();
    vi.mocked(logger.warn).mockClear();
  });

  it('a completed CREATE', async () => {
    const del = refusing();
    const { ctx } = ctxFor({ delete: del });
    await replayRollback(
      [{ logicalId: 'B', changeType: 'CREATE', resourceType: TYPE, physicalId: 'phys-B' }],
      { B: res('phys-B') },
      'S',
      withBag(ctx, 'B')
    );
    expect(del).toHaveBeenCalledTimes(4);
    expectMasked();
  });

  it('a failed CREATE', async () => {
    const del = refusing();
    const { ctx } = ctxFor({ delete: del });
    await replayFailedOperations(
      [
        {
          logicalId: 'B',
          changeType: 'CREATE',
          resourceType: TYPE,
          physicalId: 'phys-B',
          attemptedProperties: {},
        },
      ],
      { B: res('phys-B') },
      'S',
      withBag(ctx, 'B'),
      {}
    );
    expect(del).toHaveBeenCalledTimes(4);
    expectMasked();
  });

  it('a moved-off physical id', async () => {
    const CR = 'Custom::Thing';
    const TOKEN = 'arn:aws:lambda:us-east-1:123456789012:function:handler';
    const del = refusing();
    const update = vi.fn(
      async (): Promise<ResourceUpdateResult> => ({
        physicalId: 'name-1',
        wasReplaced: true,
        oldPhysicalIdLeftForCleanup: true,
        attributes: {},
      })
    );
    const { ctx } = ctxFor({ delete: del, update });
    await replayRollback(
      [
        {
          logicalId: 'Res',
          changeType: 'UPDATE',
          resourceType: CR,
          provisionedBy: 'sdk',
          physicalId: 'name-2',
          properties: { ServiceToken: TOKEN, Name: 'name-2' },
          previousState: res('name-1', {
            resourceType: CR,
            properties: { ServiceToken: TOKEN, Name: 'name-1' },
            provisionedBy: 'sdk',
          }),
          previousResourceType: CR,
          oldResourceRetained: false,
          oldDeletedBeforeCreate: false,
          wasReplaced: true,
          oldPhysicalIdLeftForCleanup: true,
        },
      ],
      {
        Res: res('name-2', {
          resourceType: CR,
          properties: { ServiceToken: TOKEN, Name: 'name-2' },
          provisionedBy: 'sdk',
        }),
      },
      'S',
      withBag(ctx, 'Res')
    );
    expect(del).toHaveBeenCalledTimes(4);
    expectMasked();
  });
});
