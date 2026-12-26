/**
 * go-to-k/cdkd#9435: an older segment's in-place UPDATE whose record a newer
 * attempt left on a different copy is skipped as a later attempt's, so the
 * newer copy keeps its record. Only a reversal of this replay that ran and
 * re-created the copy (`ownedTo`) ties another id to the op: a held
 * reversal's re-point move and a copy that merely holds equal properties do
 * not.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  replayRollback,
  classifyRollbackOp,
  type CompletedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import type { ReplayMoves } from '../../../src/deployment/rollback-executor/plan/classify.js';
import {
  addRestoredMoves,
  noteReversalMove,
  ownedMovesOf,
  replayMovesOf,
  type RevisionMoves,
} from '../../../src/deployment/rollback-executor/revision-readers.js';
import type { ResourceState } from '../../../src/types/state.js';
import { planSubscriptionAttributes } from '../../../src/provisioning/providers/sns-subscription/attribute-plan.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const TOPIC = 'AWS::SNS::Topic';
const T0 = 'arn:aws:sns:us-east-1:123456789012:t-0';
const T_NEW = 'arn:aws:sns:us-east-1:123456789012:t-new';

const warned: string[] = [];
const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn((m: unknown) => warned.push(String(m))),
  error: vi.fn(),
  setLevel: vi.fn(),
  child: () => logger,
} as unknown as RollbackExecutorContext['logger'];

function record(physicalId: string, displayName: string): ResourceState {
  return {
    physicalId,
    resourceType: TOPIC,
    properties: { DisplayName: displayName },
    attributes: {},
    dependencies: [],
    provisionedBy: 'sdk',
  };
}

/** Deploy 1 (`--no-rollback`, failed): T updated in place on t-0, v1 -> v2. */
const olderUpdate: CompletedOperation = {
  logicalId: 'T',
  changeType: 'UPDATE',
  resourceType: TOPIC,
  provisionedBy: 'sdk',
  physicalId: T0,
  properties: { DisplayName: 'v2' },
  previousState: record(T0, 'v1'),
  wasReplaced: false,
};

function moves(opts: { moved?: boolean; owned?: boolean }): ReplayMoves {
  return {
    withMoves: (r) => r.properties,
    movedTo: (id) => (opts.moved === true && id === T0 ? T_NEW : undefined),
    isMoveTarget: (id) => opts.moved === true && id === T_NEW,
    ownedTo: (id) => (opts.owned === true && id === T0 ? T_NEW : undefined),
  };
}

/** Moves whose T0 -> T_NEW pair a reversal that ran left (journal `ownedMoves`). */
function ownedRevisionMoves(): RevisionMoves {
  const revisionMoves: RevisionMoves = new Map();
  addRestoredMoves(revisionMoves, { T: { [T0]: T_NEW } }, { T: { [T0]: T_NEW } });
  return revisionMoves;
}

describe('classifyRollbackOp: an in-place UPDATE needs ownership of its record (#9435)', () => {
  it('a record a later attempt left on another copy: skip-mismatch', () => {
    expect(classifyRollbackOp(olderUpdate, { T: record(T_NEW, 'v3') }, new Set())).toBe(
      'skip-mismatch'
    );
  });

  it('the same id: revert', () => {
    expect(classifyRollbackOp(olderUpdate, { T: record(T0, 'v2') }, new Set())).toBe('revert');
  });

  it('a copy a reversal of this replay re-created from the op id: revert', () => {
    const state = { T: record(T_NEW, 'v3') };
    expect(classifyRollbackOp(olderUpdate, state, new Set(), moves({ moved: true, owned: true }))).toBe('revert');
  });

  it('a re-point move alone (a held reversal notes one): skip-mismatch', () => {
    const state = { T: record(T_NEW, 'v3') };
    expect(classifyRollbackOp(olderUpdate, state, new Set(), moves({ moved: true }))).toBe(
      'skip-mismatch'
    );
  });

  it('a held delete-first reversal notes a re-point move but no ownership', () => {
    const newer: CompletedOperation = {
      logicalId: 'T',
      changeType: 'UPDATE',
      resourceType: TOPIC,
      provisionedBy: 'sdk',
      physicalId: T_NEW,
      properties: { DisplayName: 'v3' },
      previousState: record(T0, 'v2'),
      wasReplaced: true,
      oldDeletedBeforeCreate: true,
    };
    const state = { T: record(T_NEW, 'v3') };
    const revisionMoves: RevisionMoves = new Map();
    // replay-completed.ts re-points a held delete-first reversal's readers with no forward record.
    expect(noteReversalMove(revisionMoves, newer, state, undefined)).toBe('moved');
    expect(classifyRollbackOp(olderUpdate, state, new Set(), replayMovesOf(revisionMoves))).toBe(
      'skip-mismatch'
    );
  });

  it('a copy holding exactly what the op wrote is no evidence: skip-mismatch', () => {
    expect(classifyRollbackOp(olderUpdate, { T: record(T_NEW, 'v2') }, new Set())).toBe(
      'skip-mismatch'
    );
  });

  it('properties already equal to the previous state stay done whatever the id', () => {
    expect(classifyRollbackOp(olderUpdate, { T: record(T_NEW, 'v1') }, new Set())).toBe(
      'skip-already-done'
    );
  });

  it('an unaddressable record names no copy: left to the revert, which refuses it', () => {
    expect(classifyRollbackOp(olderUpdate, { T: record('', 'v3') }, new Set())).toBe('revert');
  });

  it('an op that journaled no physical id has no evidence either way: revert', () => {
    const op = { ...olderUpdate, physicalId: undefined };
    expect(classifyRollbackOp(op, { T: record(T_NEW, 'v3') }, new Set())).toBe('revert');
  });
});

describe('replaying the older segment (#9435)', () => {
  let provider: {
    create: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
    delete: ReturnType<typeof vi.fn>;
  };
  let ctx: RollbackExecutorContext;
  let answer: string | undefined;

  beforeEach(() => {
    warned.length = 0;
    answer = undefined;
    provider = {
      create: vi.fn(),
      update: vi.fn(async (_logicalId: string, physicalId: string) => ({
        physicalId: answer ?? physicalId,
        wasReplaced: false,
        attributes: {},
      })),
      delete: vi.fn(),
    };
    ctx = {
      region: 'us-east-1',
      logger,
      providerRegistry: {
        getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
      } as unknown as RollbackExecutorContext['providerRegistry'],
    };
  });

  it('sends nothing, keeps the record on t-new, and warns the skip', async () => {
    const held = record(T_NEW, 'v3');
    const state: Record<string, ResourceState> = { T: structuredClone(held) };
    const outcome = await replayRollback([olderUpdate], state, 'S', ctx);
    expect(provider.update).not.toHaveBeenCalled();
    expect(provider.delete).not.toHaveBeenCalled();
    expect(state['T']).toEqual(held);
    expect(warned.some((l) => l.includes('Skipping T — its physical id changed'))).toBe(true);
    expect(outcome.skipped).toBe(1);
  });

  it('a re-point move from the replay is not enough: nothing is sent', async () => {
    const state: Record<string, ResourceState> = { T: record(T_NEW, 'v3') };
    await replayRollback([olderUpdate], state, 'S', ctx, {
      revisionMoves: new Map([['T', new Map([[T0, T_NEW]])]]),
    });
    expect(provider.update).not.toHaveBeenCalled();
    expect(state['T']!.physicalId).toBe(T_NEW);
  });

  it('the same id is reverted in place', async () => {
    const state: Record<string, ResourceState> = { T: record(T0, 'v2') };
    await replayRollback([olderUpdate], state, 'S', ctx);
    expect(provider.update).toHaveBeenCalledTimes(1);
    expect(provider.update.mock.calls[0]![1]).toBe(T0);
    expect(state['T']!.physicalId).toBe(T0);
    expect(state['T']!.properties).toEqual({ DisplayName: 'v1' });
  });

  it('a copy a ran reversal re-created is reverted and keeps its own identity', async () => {
    const state: Record<string, ResourceState> = {
      T: { ...record(T_NEW, 'v3'), attributes: { TopicArn: T_NEW }, nameGeneration: 3 },
    };
    const op = {
      ...olderUpdate,
      previousState: { ...record(T0, 'v1'), attributes: { TopicArn: T0 }, nameGeneration: 2 },
    };
    await replayRollback([op], state, 'S', ctx, { revisionMoves: ownedRevisionMoves() });
    expect(provider.update).toHaveBeenCalledTimes(1);
    expect(provider.update.mock.calls[0]![1]).toBe(T_NEW);
    expect(state['T']!.physicalId).toBe(T_NEW);
    expect(state['T']!.attributes).toEqual({ TopicArn: T_NEW });
    expect(state['T']!.nameGeneration).toBe(3);
    expect(state['T']!.properties).toEqual({ DisplayName: 'v1' });
  });

  it('an in-place revert answering another id moves the record there', async () => {
    answer = T0;
    const state: Record<string, ResourceState> = { T: record(T_NEW, 'v3') };
    await replayRollback([olderUpdate], state, 'S', ctx, { revisionMoves: ownedRevisionMoves() });
    expect(provider.update.mock.calls[0]![1]).toBe(T_NEW);
    expect(state['T']!.physicalId).toBe(T0);
  });

  describe('ownership is noted only by a reversal that ran', () => {
    const T_RE = 'arn:aws:sns:us-east-1:123456789012:t-recreated';
    const reversal: CompletedOperation = {
      logicalId: 'T',
      changeType: 'UPDATE',
      resourceType: TOPIC,
      provisionedBy: 'sdk',
      physicalId: T_NEW,
      properties: { DisplayName: 'v3' },
      previousState: record(T0, 'v2'),
      wasReplaced: true,
      oldDeletedBeforeCreate: true,
      oldResourceRetained: false,
    };

    it('a reversal that re-created the old record notes old -> re-created as owned', async () => {
      provider.create.mockResolvedValue({ physicalId: T_RE, attributes: {} });
      provider.delete.mockResolvedValue(undefined);
      const state: Record<string, ResourceState> = { T: record(T_NEW, 'v3') };
      const revisionMoves: RevisionMoves = new Map();
      await replayRollback([reversal], state, 'S', ctx, { revisionMoves });
      expect(state['T']!.physicalId).toBe(T_RE);
      expect(ownedMovesOf(revisionMoves).get('T')?.get(T0)).toBe(T_RE);
    });

    it('a reversal that failed notes no ownership', async () => {
      provider.create.mockRejectedValue(new Error('InvalidParameter: refused'));
      provider.delete.mockResolvedValue(undefined);
      const state: Record<string, ResourceState> = { T: record(T_NEW, 'v3') };
      const revisionMoves: RevisionMoves = new Map();
      await replayRollback([reversal], state, 'S', ctx, { revisionMoves });
      expect(ownedMovesOf(revisionMoves).size).toBe(0);
    });
  });
});

describe("rollback-deferred-old-gone's StaleSub premise (#9435 integ arm)", () => {
  const live = { RawMessageDelivery: 'true', PendingConfirmation: 'false' };
  const desired = { RawMessageDelivery: true, FilterPolicy: { kind: ['9435'] } };

  it('a FilterPolicy alone is applied in place', () => {
    expect(planSubscriptionAttributes(live, desired).kind).toBe('in-place');
  });

  it.each([
    ['no scope', live],
    ['the hidden default scope', { ...live, FilterPolicyScope: 'MessageAttributes' }],
  ])('a FilterPolicy with scope MessageBody re-creates the subscription (live: %s)', (_what, now) => {
    expect(planSubscriptionAttributes(now, { ...desired, FilterPolicyScope: 'MessageBody' }).kind).toBe(
      'replace'
    );
  });
});
