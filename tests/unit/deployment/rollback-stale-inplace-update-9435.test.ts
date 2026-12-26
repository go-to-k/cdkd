/**
 * go-to-k/cdkd#9435: an older segment's in-place UPDATE whose record a newer
 * attempt left on a different copy is skipped as a later attempt's, so the
 * newer copy keeps its record. Only a rollback re-create, stamped onto the
 * record from its own result (`recreatedFrom`, from the op's id to the
 * record's), ties another id to the op: a held reversal's re-point move, a
 * stamp for another copy and a copy that merely holds equal properties do not.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  replayRollback,
  replayFailedOperations,
  classifyRollbackOp,
  planRollback,
  type CompletedOperation,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import {
  withRecreatedId,
  type ReplayMoves,
} from '../../../src/deployment/rollback-executor/plan/classify.js';
import {
  noteReversalMove,
  replayMovesOf,
  type RevisionMoves,
} from '../../../src/deployment/rollback-executor/revision-readers.js';
import { withRecreatedFrom } from '../../../src/deployment/rollback-executor/recreated-from.js';
import type { ResourceState } from '../../../src/types/state.js';
import { runScenario } from './_listed-copy-readers-driver.js';
import { actionLabel } from '../../../src/cli/commands/rollback/render.js';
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

function moves(opts: { moved?: boolean }): ReplayMoves {
  return {
    withMoves: (r) => r.properties,
    movedTo: (id) => (opts.moved === true && id === T0 ? T_NEW : undefined),
    isMoveTarget: (id) => opts.moved === true && id === T_NEW,
  };
}

/** A record a rollback re-created from t-0's record as `to`. */
function recreated(displayName: string, to = T_NEW, from = T0): ResourceState {
  return { ...record(T_NEW, displayName), recreatedFrom: { from, to } };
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

  it('a copy a rollback re-created from the op id: revert', () => {
    expect(classifyRollbackOp(olderUpdate, { T: recreated('v3') }, new Set())).toBe('revert');
  });

  it("a stamp for another copy, or from another id, is none", () => {
    const other = 'arn:aws:sns:us-east-1:123456789012:t-other';
    expect(classifyRollbackOp(olderUpdate, { T: recreated('v3', other) }, new Set())).toBe(
      'skip-mismatch'
    );
    expect(classifyRollbackOp(olderUpdate, { T: recreated('v3', T_NEW, other) }, new Set())).toBe(
      'skip-mismatch'
    );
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

  it('a copy it does not own holding the previous properties is skipped, never restored', () => {
    expect(classifyRollbackOp(olderUpdate, { T: record(T_NEW, 'v1') }, new Set())).toBe(
      'skip-mismatch'
    );
    const retained = { ...record(T_NEW, 'v1'), deletionPolicy: 'Retain' as const };
    const op = { ...olderUpdate, previousState: { ...record(T0, 'v1'), deletionPolicy: 'Delete' as const } };
    expect(classifyRollbackOp(op, { T: retained }, new Set())).toBe('skip-mismatch');
    expect(
      classifyRollbackOp(op, { T: { ...retained, recreatedFrom: { from: T0, to: T_NEW } } }, new Set())
    ).toBe('restore-policies');
  });

  it('a CREATE or a replacement reaches its copy only through re-create evidence', () => {
    const repoint = replayMovesOf(new Map([['T', new Map([[T0, T_NEW]])]]));
    const create: CompletedOperation = {
      logicalId: 'T',
      changeType: 'CREATE',
      resourceType: TOPIC,
      provisionedBy: 'sdk',
      physicalId: T0,
      properties: { DisplayName: 'v2' },
    };
    const replacement: CompletedOperation = {
      ...olderUpdate,
      previousState: record('arn:aws:sns:us-east-1:123456789012:t-prev', 'v1'),
      wasReplaced: true,
      oldResourceRetained: false,
    };
    const state = { T: record(T_NEW, 'v2') };
    expect(classifyRollbackOp(withRecreatedId(create, state, repoint), state, new Set(), repoint)).toBe(
      'skip-mismatch'
    );
    expect(classifyRollbackOp(replacement, state, new Set(), repoint)).toBe('skip-mismatch');
    const vouched = { T: recreated('v2') };
    expect(
      classifyRollbackOp(withRecreatedId(create, vouched, repoint), vouched, new Set(), repoint)
    ).toBe('delete');
    expect(classifyRollbackOp(replacement, vouched, new Set(), repoint)).toBe('reverse-replacement');
  });

  it("an in-place op's own copy before it moved stays its own", () => {
    const moved = {
      ...olderUpdate,
      physicalId: T_NEW,
      previousState: record(T0, 'v1'),
      wasReplaced: false,
    };
    expect(classifyRollbackOp(moved, { T: record(T0, 'v1') }, new Set())).toBe('skip-already-done');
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
      T: {
        ...recreated('v3'),
        attributes: { TopicArn: T_NEW },
        nameGeneration: 3,
        nameGenerationHigh: 4,
      },
    };
    const op = {
      ...olderUpdate,
      previousState: { ...record(T0, 'v1'), attributes: { TopicArn: T0 }, nameGeneration: 2 },
    };
    await replayRollback([op], state, 'S', ctx);
    expect(provider.update).toHaveBeenCalledTimes(1);
    expect(provider.update.mock.calls[0]![1]).toBe(T_NEW);
    expect(state['T']!.physicalId).toBe(T_NEW);
    expect(state['T']!.attributes).toEqual({ TopicArn: T_NEW });
    expect(state['T']!.nameGeneration).toBe(3);
    expect(state['T']!.nameGenerationHigh).toBe(4);
    expect(state['T']!.properties).toEqual({ DisplayName: 'v1' });
  });

  it('an in-place revert answering another id moves the record there', async () => {
    answer = T0;
    const state: Record<string, ResourceState> = { T: recreated('v3') };
    await replayRollback([olderUpdate], state, 'S', ctx);
    expect(provider.update.mock.calls[0]![1]).toBe(T_NEW);
    expect(state['T']!.physicalId).toBe(T0);
  });

  describe('the evidence is stamped only by a re-create that ran', () => {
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

    it('a reversal that re-created the old record stamps old -> re-created on it', async () => {
      provider.create.mockResolvedValue({ physicalId: T_RE, attributes: {} });
      provider.delete.mockResolvedValue(undefined);
      const state: Record<string, ResourceState> = { T: record(T_NEW, 'v3') };
      const revisionMoves: RevisionMoves = new Map();
      await replayRollback([reversal], state, 'S', ctx, { revisionMoves });
      expect(state['T']!.physicalId).toBe(T_RE);
      expect(state['T']!.recreatedFrom).toEqual({ from: T0, to: T_RE });
    });

    it('a reversal that failed stamps nothing', async () => {
      provider.create.mockRejectedValue(new Error('InvalidParameter: refused'));
      provider.delete.mockResolvedValue(undefined);
      const state: Record<string, ResourceState> = { T: record(T_NEW, 'v3') };
      const revisionMoves: RevisionMoves = new Map();
      await replayRollback([reversal], state, 'S', ctx, { revisionMoves });
      expect(Object.values(state).filter((r) => r.recreatedFrom !== undefined)).toEqual([]);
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

describe('a held delete-first reversal records no re-create evidence (#9435)', () => {
  it('holds A, and owns nothing', async () => {
    const revisionMoves: RevisionMoves = new Map();
    const run = await runScenario({
      arm: 'create',
      source: 'loaded',
      shape: 'unheld',
      automatic: false,
      targetReadsReplaced: 'delete-first',
      revisionMoves,
    });
    expect(run.warnings).toContainEqual(
      expect.stringContaining('not reversing the replacement of A: T, which this rollback keeps in state')
    );
    expect(run.state['A']?.recreatedFrom).toBeUndefined();
    expect(run.saved.resources['A']?.recreatedFrom).toBeUndefined();
  });
});

describe('withRecreatedFrom stamps only a copy the re-create made (#9435)', () => {
  const N = 'arn:aws:sns:us-east-1:123456789012:t-n';
  const stamp = (
    state: Record<string, ResourceState>,
    over: Partial<{ fromId: unknown; createdId: unknown; replacedId: unknown }> = {},
    isMoveTarget: (id: string) => boolean = () => false,
    listedIds: string[] = []
  ) => {
    withRecreatedFrom(
      'T',
      state,
      { isMoveTarget, listedIds },
      { fromId: T0, createdId: T_NEW, replacedId: N, ...over }
    );
    return state['T']!.recreatedFrom;
  };

  it('a fresh id is stamped', () => {
    expect(stamp({ T: record(T_NEW, 'v2') })).toEqual({ from: T0, to: T_NEW });
  });

  it('an id a re-point move already targets is not', () => {
    expect(stamp({ T: record(T_NEW, 'v2') }, {}, (id) => id === T_NEW)).toBeUndefined();
  });

  it('an id `supersededResources` lists is not', () => {
    expect(stamp({ T: record(T_NEW, 'v2') }, {}, undefined, [T_NEW])).toBeUndefined();
  });

  it('an id another record names is not', () => {
    expect(stamp({ T: record(T_NEW, 'v2'), Other: record(T_NEW, 'x') })).toBeUndefined();
  });

  it('the copy it replaces is not', () => {
    expect(stamp({ T: record(T_NEW, 'v2') }, { replacedId: T_NEW })).toBeUndefined();
  });

  it('an id the record does not hold is not', () => {
    expect(stamp({ T: record(N, 'v2') })).toBeUndefined();
  });
});

describe("a failed delete-first replacement's re-create stamps the evidence too (#9435)", () => {
  it('the re-created old copy records where it came from', async () => {
    const T_RE = 'arn:aws:sns:us-east-1:123456789012:t-recreated-2';
    const provider = {
      create: vi.fn(async () => ({ physicalId: T_RE, attributes: {} })),
      update: vi.fn(),
      delete: vi.fn(async () => undefined),
    };
    const ctx: RollbackExecutorContext = {
      region: 'us-east-1',
      logger,
      providerRegistry: {
        getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
      } as unknown as RollbackExecutorContext['providerRegistry'],
    };
    const failed: FailedOperation = {
      logicalId: 'T',
      changeType: 'UPDATE',
      resourceType: TOPIC,
      provisionedBy: 'sdk',
      physicalId: T0,
      previousState: record(T0, 'v1'),
      oldDeletedBeforeCreate: true,
      attemptedProperties: { DisplayName: 'v2' },
    } as FailedOperation;
    const state: Record<string, ResourceState> = { T: record(T0, 'v1') };
    await replayFailedOperations([failed], state, 'S', ctx, {});
    expect(provider.create).toHaveBeenCalledTimes(1);
    expect(state['T']!.physicalId).toBe(T_RE);
    expect(state['T']!.recreatedFrom).toEqual({ from: T0, to: T_RE });
  });
});

describe('round 3 (#9435): the stamp outlives an in-place revert, and every arm reads it', () => {
  const X = 'arn:aws:sns:us-east-1:123456789012:t-x';
  const T_RE = 'arn:aws:sns:us-east-1:123456789012:t-recreated-3';
  let provider: {
    create: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
    delete: ReturnType<typeof vi.fn>;
  };
  let ctx: RollbackExecutorContext;
  beforeEach(() => {
    warned.length = 0;
    provider = {
      create: vi.fn(async () => ({ physicalId: T_RE, attributes: {} })),
      update: vi.fn(async (_l: string, physicalId: string) => ({
        physicalId,
        wasReplaced: false,
        attributes: {},
      })),
      delete: vi.fn(async () => undefined),
    };
    ctx = {
      region: 'us-east-1',
      logger,
      providerRegistry: {
        getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
      } as unknown as RollbackExecutorContext['providerRegistry'],
    };
  });

  it('two older in-place ops on a re-created copy both revert, and the stamp stays', async () => {
    const state: Record<string, ResourceState> = { T: recreated('v3') };
    const second = { ...olderUpdate, properties: { DisplayName: 'v3' }, previousState: record(T0, 'v2') };
    await replayRollback([second], state, 'S', ctx);
    expect(state['T']!.recreatedFrom).toEqual({ from: T0, to: T_NEW });
    await replayRollback([olderUpdate], state, 'S', ctx);
    expect(provider.update).toHaveBeenCalledTimes(2);
    expect(state['T']!.properties).toEqual({ DisplayName: 'v1' });
    expect(state['T']!.recreatedFrom).toEqual({ from: T0, to: T_NEW });
  });

  it('a same-copy revert keeps the record\'s stamp, not the journaled one', async () => {
    const state: Record<string, ResourceState> = {
      T: { ...record(T_NEW, 'v3'), recreatedFrom: { from: T0, to: T_NEW } },
    };
    const sameCopy: CompletedOperation = {
      ...olderUpdate,
      physicalId: T_NEW,
      properties: { DisplayName: 'v3' },
      previousState: { ...record(T_NEW, 'v2'), recreatedFrom: { from: X, to: T_NEW } },
    };
    await replayRollback([sameCopy], state, 'S', ctx);
    expect(state['T']!.recreatedFrom).toEqual({ from: T0, to: T_NEW });
  });

  it.each([
    ['a re-point move takes its id there', 'v9', true],
    ['the copy holds its old properties', 'v1', false],
  ])(
    'a retained replacement whose record no stamp ties to it fails, keeping the journal (%s)',
    async (_what, displayName, moved) => {
      const retained: CompletedOperation = {
        ...olderUpdate,
        physicalId: T0,
        previousState: record(X, 'v1'),
        wasReplaced: true,
        oldResourceRetained: true,
      };
      const state: Record<string, ResourceState> = { T: record(T_NEW, displayName) };
      const out = await replayRollback([retained], state, 'S', ctx, {
        ...(moved && { revisionMoves: new Map([['T', new Map([[T0, T_NEW]])]]) }),
      });
      expect({ failures: out.failures, skipped: out.skipped }).toEqual({ failures: 1, skipped: 0 });
      expect(provider.create).not.toHaveBeenCalled();
      expect(provider.delete).not.toHaveBeenCalled();
      expect(state['T']!.physicalId).toBe(T_NEW);
    }
  );

  it('a retained replacement over another attempt\'s unrelated copy fails too, naming the retained copy', async () => {
    const retained: CompletedOperation = {
      ...olderUpdate,
      physicalId: T0,
      previousState: record(X, 'v1'),
      wasReplaced: true,
      oldResourceRetained: true,
    };
    const out = await replayRollback([retained], { T: record(T_NEW, 'v9') }, 'S', ctx);
    expect({ failures: out.failures, skipped: out.skipped }).toEqual({ failures: 1, skipped: 0 });
    expect(warned.join('\n')).toContain(X);
    expect(retained.previousState!.physicalId).toBe(X);
  });

  it('a retained replacement whose record is gone fails too, keeping the journal', async () => {
    const retained: CompletedOperation = {
      ...olderUpdate,
      physicalId: T0,
      previousState: record(X, 'v1'),
      wasReplaced: true,
      oldResourceRetained: true,
    };
    const out = await replayRollback([retained], {}, 'S', ctx);
    expect({ failures: out.failures, skipped: out.skipped }).toEqual({ failures: 1, skipped: 0 });
    expect(warned.join('\n')).toContain('it is no longer in state');
    expect(warned.join('\n')).toContain(X);
    const [item] = planRollback([retained], {});
    expect(actionLabel(item!, false)).toContain('(REFUSED) T');
  });

  it('a retained replacement over its stamped copy still re-adopts', () => {
    const retained: CompletedOperation = {
      ...olderUpdate,
      physicalId: T0,
      previousState: record(X, 'v1'),
      wasReplaced: true,
      oldResourceRetained: true,
    };
    expect(classifyRollbackOp(retained, { T: recreated('v2') }, new Set())).toBe(
      'reverse-replacement-readopt'
    );
  });

  it('the plan reads a re-created CREATE copy as the replay does, with no moves', () => {
    const create: CompletedOperation = {
      logicalId: 'T',
      changeType: 'CREATE',
      resourceType: TOPIC,
      provisionedBy: 'sdk',
      physicalId: T0,
      properties: { DisplayName: 'v2' },
    };
    expect(planRollback([create], { T: recreated('v2') }).map((i) => i.action)).toEqual(['delete']);
    expect(planRollback([create], { T: record(T_NEW, 'v2') }).map((i) => i.action)).toEqual([
      'skip-mismatch',
    ]);
  });

  it('a replacement reads a third copy with its old properties as done only on a stamp from its old id', () => {
    const replacement: CompletedOperation = {
      ...olderUpdate,
      physicalId: T0,
      previousState: record(X, 'v1'),
      wasReplaced: true,
      oldResourceRetained: false,
    };
    expect(classifyRollbackOp(replacement, { T: record(T_NEW, 'v1') }, new Set())).toBe(
      'skip-mismatch'
    );
    const fromOld = { ...record(T_NEW, 'v1'), recreatedFrom: { from: X, to: T_NEW } };
    expect(classifyRollbackOp(replacement, { T: fromOld }, new Set())).toBe('skip-already-done');
  });

  it('a reversal whose create answers a re-point move target stamps nothing', async () => {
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
    const state: Record<string, ResourceState> = { T: record(T_NEW, 'v3') };
    await replayRollback([reversal], state, 'S', ctx, {
      revisionMoves: new Map([['H', new Map([['arn:aws:sns:us-east-1:123456789012:h-0', T_RE]])]]),
    });
    expect(state['T']!.physicalId).toBe(T_RE);
    expect(state['T']!.recreatedFrom).toBeUndefined();
  });

  it('a failed delete-first re-create answering a re-point move target stamps nothing', async () => {
    const failed = {
      logicalId: 'T',
      changeType: 'UPDATE',
      resourceType: TOPIC,
      provisionedBy: 'sdk',
      physicalId: T0,
      previousState: record(T0, 'v1'),
      oldDeletedBeforeCreate: true,
      attemptedProperties: { DisplayName: 'v2' },
    } as FailedOperation;
    const state: Record<string, ResourceState> = { T: record(T0, 'v1') };
    await replayFailedOperations([failed], state, 'S', ctx, {
      revisionMoves: new Map([['H', new Map([['arn:aws:sns:us-east-1:123456789012:h-0', T_RE]])]]),
    });
    expect(state['T']!.physicalId).toBe(T_RE);
    expect(state['T']!.recreatedFrom).toBeUndefined();
  });

  it('a reversal whose create answers a listed superseded copy stamps nothing', async () => {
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
    const state: Record<string, ResourceState> = { T: record(T_NEW, 'v3') };
    await replayRollback([reversal], state, 'S', {
      ...ctx,
      supersededResources: [{ logicalId: 'H', state: record(T_RE, 'h') }],
    } as unknown as RollbackExecutorContext);
    expect(state['T']!.recreatedFrom).toBeUndefined();
  });
});

describe('the plan labels a retained copy it will not re-adopt as the run behaves (#9435)', () => {
  const X = 'arn:aws:sns:us-east-1:123456789012:t-x';
  const retained: CompletedOperation = {
    ...olderUpdate,
    physicalId: T0,
    previousState: record(X, 'v1'),
    wasReplaced: true,
    oldResourceRetained: true,
  };

  it('a refusal that keeps the journal, not a skip', () => {
    const [item] = planRollback([retained], { T: record(T_NEW, 'v1') });
    expect(item!.action).toBe('skip-mismatch');
    expect(item!.retainedCopyUnowned).toBe(true);
    expect(actionLabel(item!, false)).toContain('(REFUSED) T');
    expect(actionLabel(item!, false)).toContain('the journal is kept');
  });

  it('an unrelated copy is refused the same way, as the run treats it', () => {
    const [item] = planRollback([retained], { T: record(T_NEW, 'v9') });
    expect(item!.retainedCopyUnowned).toBe(true);
    expect(actionLabel(item!, false)).toContain('(REFUSED) T');
  });

  it('a replacement whose old copy was not retained stays a skip', () => {
    const [item] = planRollback([{ ...retained, oldResourceRetained: false }], {
      T: record(T_NEW, 'v9'),
    });
    expect(item!.retainedCopyUnowned).toBeUndefined();
    expect(actionLabel(item!, false)).toContain('- skip     T');
  });
});
