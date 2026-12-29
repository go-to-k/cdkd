/**
 * go-to-k/cdkd#9667: a failed in-place UPDATE whose write AWS accepted reads what its attempt sent;
 * until its revert lands in this rollback, every delete of a resource it may read is held, and the
 * hold names it. A landed revert lets it go, so a rollback that reverts it deletes as before.
 *
 * NoAttemptReadDeleted (CdkdMovedIdCleanup.tla, AttemptHolds) -> every `keeps` case.
 */
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  replayFailedOperations,
  replayRollback,
  type CompletedOperation,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import {
  leftLiveReadersOf,
  leftLiveReadsOf,
  segmentCleanupOptions,
} from '../../../src/deployment/rollback-executor/replay-moved-id-cleanup.js';
import { leftLiveNewCopies } from '../../../src/deployment/rollback-executor/left-live-new-copies.js';
import { registryHolders, type GatedDeleteKind } from '../../../src/deployment/rollback-executor/delete-gate.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import type { ResourceUpdateResult } from '../../../src/types/resource.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const SSM = 'AWS::SSM::Parameter';
const HELD = 'X, whose failed update this rollback has not reverted';
const rec = (physicalId: string, properties: Record<string, unknown>, dependencies: string[] = []): ResourceState => ({
  physicalId,
  resourceType: SSM,
  properties,
  attributes: {},
  dependencies,
  provisionedBy: 'sdk',
});

/** X's update onto T's id failed after AWS took it; its record still holds the old value. */
const failedX = (extra: Partial<FailedOperation> = {}): FailedOperation =>
  ({
    logicalId: 'X',
    changeType: 'UPDATE',
    resourceType: SSM,
    provisionedBy: 'sdk',
    physicalId: 'x-1',
    previousState: rec('x-1', { Type: 'String', Value: 'old' }),
    attemptedProperties: { Type: 'String', Value: 't-1' },
    acceptedWrite: true,
    reads: ['T'],
    ...extra,
  }) as FailedOperation;
const createdT = (): CompletedOperation => ({
  logicalId: 'T',
  changeType: 'CREATE',
  resourceType: SSM,
  provisionedBy: 'sdk',
  physicalId: 't-1',
  properties: { Type: 'String', Value: 'v' },
});

describe('a failed UPDATE holds what its attempt reads until its revert lands (#9667)', () => {
  let calls: string[];
  let warned: string[];
  let update: (logicalId: string, physicalId: string) => Promise<ResourceUpdateResult>;
  let ctx: RollbackExecutorContext;
  let host: Pick<StackState, 'supersededResources'>;
  let state: Record<string, ResourceState>;

  beforeEach(() => {
    calls = [];
    warned = [];
    host = {};
    state = { X: rec('x-1', { Type: 'String', Value: 'old' }), T: rec('t-1', { Type: 'String', Value: 'v' }) };
    update = async (_l, physicalId) => ({ physicalId, wasReplaced: false });
    const provider = {
      create: vi.fn(),
      update: vi.fn(async (logicalId: string, physicalId: string) => {
        calls.push(`update ${logicalId} ${physicalId}`);
        return await update(logicalId, physicalId);
      }),
      delete: vi.fn(async (logicalId: string, physicalId: string) => void calls.push(`delete ${logicalId} ${physicalId}`)),
    };
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn((m: unknown) => void warned.push(String(m))),
      error: vi.fn((m: unknown) => void warned.push(String(m))),
      setLevel: vi.fn(),
      child: () => logger,
    };
    ctx = {
      region: 'us-east-1',
      logger,
      providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) },
      recordEvent: vi.fn(),
    } as unknown as RollbackExecutorContext;
  });

  /** The CLI's order: the segment's failed ops (with --revert-failed), then its completed ones. */
  async function rollback(failed: FailedOperation, revert: boolean): Promise<void> {
    const cleanup = segmentCleanupOptions(true, host, undefined, { failedOperations: [failed] });
    if (revert) await replayFailedOperations([failed], state, 'S', ctx, cleanup);
    await replayRollback([createdT()], state, 'S', ctx, { ...cleanup, failedOperations: [failed] });
  }
  // Kept by the created delete's verdict, never as a delete the gate refused.
  const kept = (): boolean =>
    !calls.includes('delete T t-1') &&
    warned.some((l) => l.includes(HELD)) &&
    !warned.some((l) => l.includes('did not send the Delete'));

  it('keeps the created resource when no revert runs, naming the failed update', async () => {
    await rollback(failedX(), false);
    expect(kept()).toBe(true);
    expect(state['T']?.physicalId).toBe('t-1');
  });

  it('keeps it when the attempt changed no string, by its journaled reads', async () => {
    const numeric = failedX({
      previousState: rec('x-1', { Type: 'String', Value: 't-1', Tier: 1 }),
      attemptedProperties: { Type: 'String', Value: 't-1', Tier: 2 },
    });
    await rollback(numeric, false);
    expect(kept()).toBe(true);
  });

  it('keeps it when the automatic rollback only knows AWS may hold the write (mayHold)', async () => {
    const live = failedX({ acceptedWrite: undefined });
    const cleanup = segmentCleanupOptions(true, host, undefined, {
      failedOperations: [live],
      mayHold: (id) => id === 'X',
    });
    await replayRollback([createdT()], state, 'S', ctx, { ...cleanup, failedOperations: [live] });
    expect(kept()).toBe(true);
  });

  it('keeps it when the revert could not prove the attempt gone', async () => {
    const provider = {
      update: vi.fn(async (logicalId: string, physicalId: string) => {
        calls.push(`update ${logicalId} ${physicalId}`);
        return { physicalId, wasReplaced: false };
      }),
      delete: vi.fn(async (logicalId: string, physicalId: string) => void calls.push(`delete ${logicalId} ${physicalId}`)),
      // AWS still reads back what the attempt sent.
      readCurrentState: vi.fn(async () => ({ Type: 'String', Value: 't-1' })),
    };
    ctx = { ...ctx, providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) } } as unknown as RollbackExecutorContext;
    state['X'] = { ...state['X']!, unsettledProperties: ['Value'] };
    await rollback(failedX({ ownUpdateMarked: true }), true);
    expect(calls).toContain('update X x-1');
    expect(state['X']?.unsettledProperties).toContain('Value');
    expect(kept()).toBe(true);
  });

  it("keeps a replacement's new copy the unreverted update reads, re-creating the old one", async () => {
    const provider = {
      create: vi.fn(async (logicalId: string) => {
        calls.push(`create ${logicalId}`);
        return { physicalId: 't-old', attributes: {} };
      }),
      update: vi.fn(),
      delete: vi.fn(async (logicalId: string, physicalId: string) => void calls.push(`delete ${logicalId} ${physicalId}`)),
    };
    ctx = { ...ctx, providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) } } as unknown as RollbackExecutorContext;
    const replaced: CompletedOperation = {
      logicalId: 'T',
      changeType: 'UPDATE',
      resourceType: SSM,
      provisionedBy: 'sdk',
      physicalId: 't-1',
      properties: { Type: 'String', Value: 'v' },
      previousState: rec('t-old', { Type: 'String', Value: 'u' }),
      previousResourceType: SSM,
      wasReplaced: true,
      oldResourceRetained: false,
      oldDeletedBeforeCreate: false,
    };
    const failed = failedX();
    const cleanup = segmentCleanupOptions(true, host, undefined, { failedOperations: [failed] });
    await replayRollback([replaced], state, 'S', ctx, { ...cleanup, failedOperations: [failed] });
    expect(calls).not.toContain('delete T t-1');
    expect(warned.some((l) => l.includes(HELD))).toBe(true);
    expect(calls).toContain('create T');
    // Kept as the reversal's verdict, not as a delete the gate refused.
    expect(warned.filter((l) => l.includes('did not send the Delete'))).toEqual([]);
  });

  it("saves an unreverted attempt's reads only once its op leaves the journal", () => {
    const cleanup = segmentCleanupOptions(true, host, undefined, { failedOperations: [failedX()] });
    const saved = () => leftLiveReadsOf(cleanup.leftLiveReaders, state).filter((r) => r.logicalId === 'T');
    expect(saved()).toEqual([]);
    for (const r of cleanup.leftLiveReaders) if (r.revertOf !== undefined) r.leavesJournal = true;
    expect(saved()).toEqual([expect.objectContaining({ logicalId: 'T', physicalId: 't-1' })]);
  });

  it('keeps an unknown-reads note of an op beside a known-reads note of the same op', () => {
    const cleanup = segmentCleanupOptions(true, host, undefined, {
      failedOperations: [failedX({ reads: [] }), failedX({ reads: undefined })],
    });
    const holders = registryHolders(
      { kind: 'created', logicalId: 'U', physicalId: 'u-1', resourceType: SSM, properties: {} },
      { leftLiveReaders: cleanup.leftLiveReaders, pending: [] }
    );
    expect(holders.attempting).toEqual(['X']);
  });

  it('deletes it once the revert lands, holding nothing', async () => {
    await rollback(failedX(), true);
    expect(calls).toEqual(['update X x-1', 'delete T t-1']);
    expect(leftLiveReadersOf(host).filter((r) => r.revertOf !== undefined)).toEqual([]);
    expect(warned.filter((l) => l.includes('whose failed update'))).toEqual([]);
  });

  it('keeps it when the revert fails', async () => {
    update = async () => {
      throw new ProvisioningError('ValidationException: deliberate', 'AWS::SSM::Parameter', 'X');
    };
    await rollback(failedX(), true);
    expect(calls).toContain('update X x-1');
    expect(kept()).toBe(true);
  });

  it('keeps it when the revert lands only in part', async () => {
    update = async (_l, physicalId) => ({ physicalId, wasReplaced: false, outcome: 'partial', reason: 'a tag stayed' });
    await rollback(failedX(), true);
    expect(kept()).toBe(true);
  });

  it('deletes it when AWS refused the update: nothing of the attempt is live', async () => {
    const { acceptedWrite: _accepted, ...refused } = failedX();
    await rollback(refused as FailedOperation, false);
    expect(calls).toEqual(['delete T t-1']);
  });

  it('keeps it by the id the attempt spells when the journal saved no read of it', async () => {
    await rollback(failedX({ reads: [] }), false);
    expect(kept()).toBe(true);
  });

  it('keeps it by unknown reads when an older journal saved no reads at all', async () => {
    const { reads: _reads, ...old } = failedX({ attemptedProperties: { Type: 'String', Value: 'other' } });
    await rollback(old as FailedOperation, false);
    expect(kept()).toBe(true);
  });

  it('does not hold a resource the attempt neither reads nor spells', async () => {
    await rollback(failedX({ reads: ['Other'], attemptedProperties: { Type: 'String', Value: 'other' } }), false);
    expect(calls).toEqual(['delete T t-1']);
  });

  const kinds: GatedDeleteKind[] = ['new-copy', 'readopt', 'created', 'moved-off', 'in-update-old', 'recreate-leftover', 'failed-create'];
  for (const kind of kinds) {
    it(`the gate holds a ${kind} delete of what the attempt reads, until the revert lands`, async () => {
      const failed = failedX();
      const options = segmentCleanupOptions(true, host, undefined, { failedOperations: [failed] });
      const registry = { leftLiveReaders: options.leftLiveReaders, pending: [] };
      const target = { kind, logicalId: 'T', physicalId: 't-1', resourceType: SSM, properties: { Value: 'v' } };
      expect(registryHolders(target, registry).attempting).toEqual(['X']);
      expect(registryHolders({ ...target, logicalId: 'X', physicalId: 'x-1' }, registry).attempting).toEqual([]);
      await replayFailedOperations([failed], state, 'S', ctx, options);
      expect(registryHolders(target, registry).attempting).toEqual([]);
    });
  }

  // A replay's own verdict refuses first, so the deferred delete's decision is called directly.
  it("keeps a deferred delete's unlistable new copy untracked, naming the failed update", async () => {
    const queue = segmentCleanupOptions(true, host, undefined, {
      failedOperations: [failedX()],
    }).movedIdCleanups!;
    const copies = leftLiveNewCopies({
      queue,
      newCopies: new Map(),
      settledReadersOf: () => [],
      failedReadersOf: () => [],
      listedReadersOf: () => [],
    });
    const finish = vi.fn(async () => true);
    const keepUnlisted = vi.fn(async (_reason: string, _remedy: string) => {});
    const op: CompletedOperation = { ...createdT(), resourceType: 'AWS::IAM::RolePolicy' };
    expect(await copies.holdOrWait(op, { finish, keepUnlisted })).toBe(true);
    expect(finish).not.toHaveBeenCalled();
    expect(keepUnlisted).toHaveBeenCalledWith(
      expect.stringContaining(HELD),
      expect.stringContaining('no longer tracked by cdkd')
    );
  });
});
