/**
 * go-to-k/cdkd#9667: a failed in-place UPDATE whose write AWS accepted reads what its attempt sent;
 * until its revert lands in this rollback, every delete of a resource it may read is held, and the
 * hold names it. A landed revert lets it go, so a rollback that reverts it deletes as before.
 *
 * NoAttemptReadDeleted (CdkdMovedIdCleanup.tla, AttemptHolds) -> every `keeps` case.
 */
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
  segmentCleanupOptions,
} from '../../../src/deployment/rollback-executor/replay-moved-id-cleanup.js';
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
  const kept = (): boolean => !calls.includes('delete T t-1') && warned.some((l) => l.includes(HELD));

  it('keeps the created resource when no revert runs, naming the failed update', async () => {
    await rollback(failedX(), false);
    expect(kept()).toBe(true);
    expect(state['T']?.physicalId).toBe('t-1');
  });

  it('deletes it once the revert lands, holding nothing', async () => {
    await rollback(failedX(), true);
    expect(calls).toEqual(['update X x-1', 'delete T t-1']);
    expect(leftLiveReadersOf(host).filter((r) => r.revertOf !== undefined)).toEqual([]);
    expect(warned.filter((l) => l.includes('whose failed update'))).toEqual([]);
  });

  it('keeps it when the revert fails', async () => {
    update = async () => {
      throw new Error('ValidationException: deliberate');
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
});
