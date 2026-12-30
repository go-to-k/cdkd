/**
 * go-to-k/cdkd#9435: an older segment's in-place UPDATE whose record a newer
 * attempt left on a different copy is refused as a later attempt's, keeping
 * the journal, so the newer copy keeps its record. Only a re-create of the same rollback run,
 * noted from its own result for the op's logical id (`ownedTo`), ties another
 * id to the op: a held reversal's re-point move, another logical id's
 * re-create and a copy that merely holds equal properties do not.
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
  staleUpdateError,
  type ReplayMoves,
} from '../../../src/deployment/rollback-executor/plan/classify.js';
import { replaySteps } from '../../../src/deployment/rollback-executor/plan.js';
import {
  noteRecreatedCopy,
  noteReversalMove,
  ownedMovesOf,
  replayMovesOf,
  saveRecreatedCopies,
  type RevisionMoves,
} from '../../../src/deployment/rollback-executor/revision-readers.js';
import type { ResourceState, SupersededResourceRecord } from '../../../src/types/state.js';
import { runScenario } from './_listed-copy-readers-driver.js';
import { markCreatedBeforeFailure } from '../../../src/provisioning/auxiliary-failure.js';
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
const T_RE = 'arn:aws:sns:us-east-1:123456789012:t-recreated';
const X = 'arn:aws:sns:us-east-1:123456789012:t-x';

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

function moves(opts: { moved?: boolean; owned?: string; ownerId?: string }): ReplayMoves {
  return {
    withMoves: (r) => r.properties,
    ownedTo: (logicalId, id) =>
      opts.owned !== undefined && logicalId === (opts.ownerId ?? 'T') && id === opts.owned
        ? T_NEW
        : undefined,
  };
}

/** The run's moves after a re-create of THIS run made T_NEW from `from`'s record. */
function ownedRevisionMoves(from = T0): RevisionMoves {
  const revisionMoves: RevisionMoves = new Map();
  ownedMovesOf(revisionMoves).set('T', new Map([[from, T_NEW]]));
  return revisionMoves;
}

describe('classifyRollbackOp: an in-place UPDATE needs ownership of its record (#9435)', () => {
  it('a record a later attempt left on another copy: refused', () => {
    expect(classifyRollbackOp(olderUpdate, { T: record(T_NEW, 'v3') }, new Set())).toBe(
      'refuse-stale-update'
    );
  });

  it('a view without ownedTo is no evidence: refused', () => {
    const bare: ReplayMoves = {
      withMoves: (r) => r.properties,
    };
    expect(classifyRollbackOp(olderUpdate, { T: record(T_NEW, 'v3') }, new Set(), bare)).toBe(
      'refuse-stale-update'
    );
  });

  it('the same id: revert', () => {
    expect(classifyRollbackOp(olderUpdate, { T: record(T0, 'v2') }, new Set())).toBe('revert');
  });

  it('a copy a re-create of this run made from the op id: revert', () => {
    const state = { T: record(T_NEW, 'v3') };
    expect(classifyRollbackOp(olderUpdate, state, new Set(), moves({ owned: T0 }))).toBe('revert');
  });

  it("a real run's re-create of another logical id with the same physical id is none", () => {
    const revisionMoves: RevisionMoves = new Map();
    ownedMovesOf(revisionMoves).set('X', new Map([[T0, T_NEW]]));
    const view = replayMovesOf(revisionMoves);
    expect(classifyRollbackOp(olderUpdate, { T: record(T_NEW, 'v3') }, new Set(), view)).toBe(
      'refuse-stale-update'
    );
    ownedMovesOf(revisionMoves).set('T', new Map([[T0, T_NEW]]));
    expect(classifyRollbackOp(olderUpdate, { T: record(T_NEW, 'v3') }, new Set(), view)).toBe(
      'revert'
    );
  });

  it("another logical id's re-create, or one from another id, is none", () => {
    const state = { T: record(T_NEW, 'v3') };
    expect(
      classifyRollbackOp(olderUpdate, state, new Set(), moves({ owned: T0, ownerId: 'X' }))
    ).toBe('refuse-stale-update');
    expect(classifyRollbackOp(olderUpdate, state, new Set(), moves({ owned: X }))).toBe(
      'refuse-stale-update'
    );
  });

  it('a re-point move alone (a held reversal notes one): refused', () => {
    const state = { T: record(T_NEW, 'v3') };
    expect(classifyRollbackOp(olderUpdate, state, new Set(), moves({ moved: true }))).toBe(
      'refuse-stale-update'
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
      'refuse-stale-update'
    );
  });

  it('a copy holding exactly what the op wrote is no evidence: refused', () => {
    expect(classifyRollbackOp(olderUpdate, { T: record(T_NEW, 'v2') }, new Set())).toBe(
      'refuse-stale-update'
    );
  });

  it('a copy it does not own holding the previous properties is refused, never restored', () => {
    expect(classifyRollbackOp(olderUpdate, { T: record(T_NEW, 'v1') }, new Set())).toBe(
      'refuse-stale-update'
    );
    const retained = { ...record(T_NEW, 'v1'), deletionPolicy: 'Retain' as const };
    const op = {
      ...olderUpdate,
      previousState: { ...record(T0, 'v1'), deletionPolicy: 'Delete' as const },
    };
    expect(classifyRollbackOp(op, { T: retained }, new Set())).toBe('refuse-stale-update');
    expect(classifyRollbackOp(op, { T: retained }, new Set(), moves({ owned: T0 }))).toBe(
      'restore-policies'
    );
  });

  it("an in-place op's own copy before it moved stays its own", () => {
    const moved = { ...olderUpdate, physicalId: T_NEW, previousState: record(T0, 'v1') };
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
      create: vi.fn(async () => ({ physicalId: T_RE, attributes: {} })),
      update: vi.fn(async (_logicalId: string, physicalId: string) => ({
        physicalId: answer ?? physicalId,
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

  it('sends nothing, keeps the record on t-new, and fails with the refusal', async () => {
    const held = record(T_NEW, 'v3');
    const state: Record<string, ResourceState> = { T: structuredClone(held) };
    const events: Array<Record<string, unknown>> = [];
    const outcome = await replayRollback([olderUpdate], state, 'S', {
      ...ctx,
      recordEvent: (e: Record<string, unknown>) => events.push(e),
    } as RollbackExecutorContext);
    expect(provider.update).not.toHaveBeenCalled();
    expect(provider.delete).not.toHaveBeenCalled();
    expect(state['T']).toEqual(held);
    expect(outcome.failures).toBe(1);
    expect(outcome.skipped).toBe(0);
    const failed = JSON.stringify(events);
    expect(failed).toContain('the record now holds another copy');
    expect(failed).toContain(T_NEW);
    expect(failed).toContain(T0);
    expect(failed).toContain('cdkd deploy');
    expect(failed).toContain('--orphan');
  });

  it("the refusal's error carries ROLLBACK_UPDATE_RECORD_ELSEWHERE", () => {
    const error = staleUpdateError(olderUpdate, T_NEW, (s) => s, { region: 'us-east-1' });
    expect((error as { code?: string }).code).toBe('ROLLBACK_UPDATE_RECORD_ELSEWHERE');
    const nested = staleUpdateError(olderUpdate, T_NEW, (s) => s, {
      region: 'us-east-1',
      nestedChildRevert: true,
    });
    expect(nested.message).toContain('Re-deploy the top-level stack to converge it');
    expect(nested.message).not.toContain('re-running with the command below');
    expect(nested.message).not.toMatch(/re-run the rollback/);
  });

  it('the refusal names both ids through the mask, never raw', () => {
    const mask = (s: string): string => s.replaceAll(/t-(0|new)/g, '****');
    const message = staleUpdateError(olderUpdate, T_NEW, mask, { region: 'us-east-1' }).message;
    expect(message).toContain('arn:aws:sns:us-east-1:123456789012:****');
    expect(message).not.toContain(T_NEW);
    expect(message).not.toContain(T0);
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

  it('a copy this run re-created is reverted and keeps its own identity', async () => {
    const state: Record<string, ResourceState> = {
      T: {
        ...record(T_NEW, 'v3'),
        attributes: { TopicArn: T_NEW },
        nameGeneration: 3,
        nameGenerationHigh: 4,
      },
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
    expect(state['T']!.nameGenerationHigh).toBe(4);
    expect(state['T']!.properties).toEqual({ DisplayName: 'v1' });
  });

  it('two older in-place ops on a copy this run re-created both revert', async () => {
    const revisionMoves = ownedRevisionMoves();
    const state: Record<string, ResourceState> = { T: record(T_NEW, 'v3') };
    const second = { ...olderUpdate, properties: { DisplayName: 'v3' }, previousState: record(T0, 'v2') };
    await replayRollback([second], state, 'S', ctx, { revisionMoves });
    await replayRollback([olderUpdate], state, 'S', ctx, { revisionMoves });
    expect(provider.update).toHaveBeenCalledTimes(2);
    expect(state['T']!.properties).toEqual({ DisplayName: 'v1' });
  });

  it('an in-place revert answering another id moves the record there', async () => {
    answer = T0;
    const state: Record<string, ResourceState> = { T: record(T_NEW, 'v3') };
    await replayRollback([olderUpdate], state, 'S', ctx, { revisionMoves: ownedRevisionMoves() });
    expect(provider.update.mock.calls[0]![1]).toBe(T_NEW);
    expect(state['T']!.physicalId).toBe(T0);
  });

  it('an in-place revert answering an empty id keeps the record on its copy', async () => {
    answer = '';
    const state: Record<string, ResourceState> = { T: record(T_NEW, 'v3') };
    await replayRollback([olderUpdate], state, 'S', ctx, { revisionMoves: ownedRevisionMoves() });
    expect(state['T']!.physicalId).toBe(T_NEW);
  });

  it('a reversal that re-created the old record notes old -> re-created for its logical id', async () => {
    const state: Record<string, ResourceState> = { T: record(T_NEW, 'v3') };
    const revisionMoves: RevisionMoves = new Map();
    await replayRollback([reversal], state, 'S', ctx, { revisionMoves });
    expect(state['T']!.physicalId).toBe(T_RE);
    expect(ownedMovesOf(revisionMoves).get('T')?.get(T0)).toBe(T_RE);
  });

  it('a reversal that failed notes nothing', async () => {
    provider.create.mockRejectedValue(new Error('InvalidParameter: refused'));
    const state: Record<string, ResourceState> = { T: record(T_NEW, 'v3') };
    const revisionMoves: RevisionMoves = new Map();
    await replayRollback([reversal], state, 'S', ctx, { revisionMoves });
    expect(ownedMovesOf(revisionMoves).size).toBe(0);
  });

  it('a reversal whose create answers a re-point move target notes nothing', async () => {
    const revisionMoves: RevisionMoves = new Map([
      ['H', new Map([['arn:aws:sns:us-east-1:123456789012:h-0', T_RE]])],
    ]);
    const state: Record<string, ResourceState> = { T: record(T_NEW, 'v3') };
    await replayRollback([reversal], state, 'S', ctx, { revisionMoves });
    expect(state['T']!.physicalId).toBe(T_RE);
    expect(ownedMovesOf(revisionMoves).size).toBe(0);
  });

  it.each([
    ['a superseded entry state lists', 'ctx'],
    ['a copy the run lists (the automatic rollback included)', 'listedCopies'],
  ])('a reversal whose create answers %s notes nothing', async (_what, where) => {
    const listed: SupersededResourceRecord[] = [
      { logicalId: 'H', state: record(T_RE, 'h') } as SupersededResourceRecord,
    ];
    const state: Record<string, ResourceState> = { T: record(T_NEW, 'v3') };
    const revisionMoves: RevisionMoves = new Map();
    await replayRollback(
      [reversal],
      state,
      'S',
      where === 'ctx' ? ({ ...ctx, supersededResources: listed } as RollbackExecutorContext) : ctx,
      { revisionMoves, ...(where === 'listedCopies' && { listedCopies: () => listed }) }
    );
    expect(ownedMovesOf(revisionMoves).size).toBe(0);
  });

  describe("a failed delete-first replacement's re-create (#9435)", () => {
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

    it('notes the re-created old copy as the op id', async () => {
      const state: Record<string, ResourceState> = { T: record(T0, 'v1') };
      const revisionMoves: RevisionMoves = new Map();
      await replayFailedOperations([failed], state, 'S', ctx, { revisionMoves });
      expect(provider.create).toHaveBeenCalledTimes(1);
      expect(state['T']!.physicalId).toBe(T_RE);
      expect(ownedMovesOf(revisionMoves).get('T')?.get(T0)).toBe(T_RE);
    });

    it("journals the identity the re-create's create returned, for a re-run to compare (#9741)", async () => {
      provider.create.mockResolvedValueOnce({ physicalId: T_RE, attributes: {}, copyIdentity: 'inc-1' } as never);
      const state: Record<string, ResourceState> = { T: record(T0, 'v1') };
      const revisionMoves: RevisionMoves = new Map();
      await replayFailedOperations([failed], state, 'S', ctx, { revisionMoves });
      let saved: { recreatedLinks?: unknown } | undefined;
      await saveRecreatedCopies(
        revisionMoves,
        async (evidence) => {
          saved = evidence;
        },
        () => undefined
      );
      expect(saved?.recreatedLinks).toEqual({ T: [{ from: T0, to: T_RE, identity: 'inc-1' }] });
    });

    it('notes nothing when the create answers a re-point move target', async () => {
      const state: Record<string, ResourceState> = { T: record(T0, 'v1') };
      const revisionMoves: RevisionMoves = new Map([
        ['H', new Map([['arn:aws:sns:us-east-1:123456789012:h-0', T_RE]])],
      ]);
      await replayFailedOperations([failed], state, 'S', ctx, { revisionMoves });
      expect(state['T']!.physicalId).toBe(T_RE);
      expect(ownedMovesOf(revisionMoves).size).toBe(0);
    });

    it('notes nothing when the create answers a superseded entry state lists, with no listedCopies', async () => {
      const state: Record<string, ResourceState> = { T: record(T0, 'v1') };
      const revisionMoves: RevisionMoves = new Map();
      await replayFailedOperations(
        [failed],
        state,
        'S',
        {
          ...ctx,
          supersededResources: [{ logicalId: 'H', state: record(T_RE, 'h') } as SupersededResourceRecord],
        } as RollbackExecutorContext,
        { revisionMoves }
      );
      expect(state['T']!.physicalId).toBe(T_RE);
      expect(ownedMovesOf(revisionMoves).size).toBe(0);
    });

    it('notes nothing when the create answers a listed copy (a name-idempotent re-create)', async () => {
      const state: Record<string, ResourceState> = { T: record(T0, 'v1') };
      const revisionMoves: RevisionMoves = new Map();
      await replayFailedOperations([failed], state, 'S', ctx, {
        revisionMoves,
        listedCopies: () => [{ logicalId: 'H', state: record(T_RE, 'h') } as SupersededResourceRecord],
      });
      expect(state['T']!.physicalId).toBe(T_RE);
      expect(ownedMovesOf(revisionMoves).size).toBe(0);
    });
  });
});

describe('a held delete-first reversal notes no ownership (#9435)', () => {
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
    expect(ownedMovesOf(revisionMoves).size).toBe(0);
  });
});

describe('noteRecreatedCopy notes only a copy the re-create made (#9435)', () => {
  const N = 'arn:aws:sns:us-east-1:123456789012:t-n';
  const note = (
    state: Record<string, ResourceState>,
    over: Partial<{ createdId: unknown; replacedId: unknown }> = {},
    revisionMoves: RevisionMoves = new Map(),
    listedIds: string[] = []
  ) => {
    noteRecreatedCopy(
      revisionMoves,
      state,
      { logicalId: 'T', fromId: T0, createdId: T_NEW, replacedId: N, ...over },
      listedIds
    );
    return ownedMovesOf(revisionMoves).get('T')?.get(T0);
  };

  it('a fresh id is noted', () => {
    expect(note({ T: record(T_NEW, 'v2') })).toBe(T_NEW);
  });

  it('an id a re-point move already targets is not', () => {
    const revisionMoves: RevisionMoves = new Map([['H', new Map([['h-0', T_NEW]])]]);
    expect(note({ T: record(T_NEW, 'v2') }, {}, revisionMoves)).toBeUndefined();
  });

  it('a listed copy is not', () => {
    expect(note({ T: record(T_NEW, 'v2') }, {}, new Map(), [T_NEW])).toBeUndefined();
  });

  it('an id another record names is not', () => {
    expect(note({ T: record(T_NEW, 'v2'), Other: record(T_NEW, 'x') })).toBeUndefined();
  });

  it('the copy it replaces is not', () => {
    expect(note({ T: record(T_NEW, 'v2') }, { replacedId: T_NEW })).toBeUndefined();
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

describe('round 5 (#9435): moved ids and orphaned ids', () => {
  const TOKEN = 'arn:aws:lambda:us-east-1:123456789012:function:h';
  const CR = 'Custom::Thing';
  const crRec = (physicalId: string, v: number): ResourceState => ({
    ...record(physicalId, String(v)),
    resourceType: CR,
    properties: { ServiceToken: TOKEN, V: v },
  });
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

  it('a newer moved-id revert puts the record back on the id the older op reverts (#9713)', async () => {
    // The newer segment's custom resource Update moved name-1 to name-2, leaving name-1 for cleanup.
    const newer: CompletedOperation = {
      logicalId: 'R',
      changeType: 'UPDATE',
      resourceType: CR,
      provisionedBy: 'sdk',
      physicalId: 'name-2-aaaaaa',
      properties: { ServiceToken: TOKEN, V: 3 },
      previousState: crRec('name-1-aaaaaa', 2),
      previousResourceType: CR,
      oldResourceRetained: false,
      oldDeletedBeforeCreate: false,
      wasReplaced: true,
      oldPhysicalIdLeftForCleanup: true,
    };
    const older: CompletedOperation = {
      logicalId: 'R',
      changeType: 'UPDATE',
      resourceType: CR,
      provisionedBy: 'sdk',
      physicalId: 'name-1-aaaaaa',
      properties: { ServiceToken: TOKEN, V: 2 },
      previousState: crRec('name-1-aaaaaa', 1),
      wasReplaced: false,
    };
    const state: Record<string, ResourceState> = { R: crRec('name-2-aaaaaa', 3) };
    const revisionMoves: RevisionMoves = new Map();
    await replayRollback([newer], state, 'S', ctx, { revisionMoves });
    expect(ownedMovesOf(revisionMoves).get('R')).toBeUndefined();
    expect(state['R']!.physicalId).toBe('name-1-aaaaaa');
    expect(provider.update).not.toHaveBeenCalled();
    await replayRollback([older], state, 'S', ctx, { revisionMoves });
    expect(provider.update).toHaveBeenCalledTimes(1);
    expect(provider.update.mock.calls[0]![1]).toBe('name-1-aaaaaa');
    expect(state['R']!.properties).toEqual({ ServiceToken: TOKEN, V: 1 });
  });

  it('a newer revert that reached a deleted old id by an Update lets the older op revert the id it left', async () => {
    // The newer segment's custom resource Update moved name-1 to name-2, leaving name-1 for cleanup.
    const newer: CompletedOperation = {
      logicalId: 'R',
      changeType: 'UPDATE',
      resourceType: CR,
      provisionedBy: 'sdk',
      physicalId: 'name-2-aaaaaa',
      properties: { ServiceToken: TOKEN, V: 3 },
      previousState: crRec('name-1-aaaaaa', 2),
      previousResourceType: CR,
      oldResourceRetained: false,
      oldDeletedBeforeCreate: false,
      wasReplaced: true,
      oldPhysicalIdLeftForCleanup: true,
    };
    const older: CompletedOperation = {
      logicalId: 'R',
      changeType: 'UPDATE',
      resourceType: CR,
      provisionedBy: 'sdk',
      physicalId: 'name-1-aaaaaa',
      properties: { ServiceToken: TOKEN, V: 2 },
      previousState: crRec('name-1-aaaaaa', 1),
      wasReplaced: false,
    };
    const state: Record<string, ResourceState> = { R: crRec('name-2-aaaaaa', 3) };
    const revisionMoves: RevisionMoves = new Map();
    await replayRollback([newer], state, 'S', { ...ctx, supersededResources: [] }, { revisionMoves });
    expect(ownedMovesOf(revisionMoves).get('R')?.get('name-1-aaaaaa')).toBe('name-2-aaaaaa');
    await replayRollback([older], state, 'S', ctx, { revisionMoves });
    expect(provider.update).toHaveBeenCalledTimes(2);
    expect(provider.update.mock.calls[1]![1]).toBe('name-2-aaaaaa');
    expect(state['R']!.properties).toEqual({ ServiceToken: TOKEN, V: 1 });
  });

  it('a stale policy-only update is refused before its policy restore', async () => {
    // Only the policy changed; the record names a copy no re-create of this run made from T0.
    const state: Record<string, ResourceState> = {
      T: { ...record(T_RE, 'v1'), deletionPolicy: 'Delete' },
    };
    const revisionMoves: RevisionMoves = new Map([['T', new Map([[T0, T_RE]])]]);
    const policyOnly: CompletedOperation = {
      ...olderUpdate,
      properties: { DisplayName: 'v1' },
      previousState: { ...record(T0, 'v1'), deletionPolicy: 'Retain' },
    };
    const outcome = await replayRollback([policyOnly], state, 'S', ctx, { revisionMoves });
    expect(outcome.failures).toBe(1);
    expect(state['T']).toEqual({ ...record(T_RE, 'v1'), deletionPolicy: 'Delete' });
    expect(provider.update).not.toHaveBeenCalled();
    expect(provider.delete).not.toHaveBeenCalled();
  });

  it('with nothing skipped, the same CREATE deletes the copy a reversal re-created', async () => {
    const state: Record<string, ResourceState> = { T: record(T_RE, 'v1') };
    const revisionMoves: RevisionMoves = new Map([['T', new Map([[T0, T_RE]])]]);
    replayMovesOf(revisionMoves).noteOwned!('T', T0, T_RE);
    const create: CompletedOperation = {
      logicalId: 'T',
      changeType: 'CREATE',
      resourceType: TOPIC,
      provisionedBy: 'sdk',
      physicalId: T0,
      properties: { DisplayName: 'v1' },
    };
    await replayRollback([create], state, 'S', ctx, { revisionMoves });
    expect(provider.delete).toHaveBeenCalledTimes(1);
  });

  it('a re-create answering an id this run orphaned under Retain notes nothing', async () => {
    const revisionMoves: RevisionMoves = new Map();
    replayMovesOf(revisionMoves).noteKnown!(T_RE);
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
    await replayRollback([reversal], { T: record(T_NEW, 'v3') }, 'S', ctx, { revisionMoves });
    expect(ownedMovesOf(revisionMoves).size).toBe(0);
  });

  it('an orphan-retain notes the id it let go as known', async () => {
    const revisionMoves: RevisionMoves = new Map();
    const create: CompletedOperation = {
      logicalId: 'Kept',
      changeType: 'CREATE',
      resourceType: TOPIC,
      provisionedBy: 'sdk',
      physicalId: T_RE,
      properties: { DisplayName: 'v1' },
    };
    const state: Record<string, ResourceState> = {
      Kept: { ...record(T_RE, 'v1'), deletionPolicy: 'Retain' },
    };
    await replayRollback([create], state, 'S', ctx, { revisionMoves });
    noteRecreatedCopy(
      revisionMoves,
      {},
      { logicalId: 'T', fromId: T0, createdId: T_RE, replacedId: T_NEW },
      []
    );
    expect(ownedMovesOf(revisionMoves).size).toBe(0);
  });
});

describe('round 6 (#9435): kept copies are known', () => {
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
  const recreatedFrom = (moves: RevisionMoves, createdId: string): void =>
    noteRecreatedCopy(moves, {}, { logicalId: 'Z', fromId: T0, createdId, replacedId: 'z-1' }, []);

  it("a failed CREATE's Retain notes the id it left as known", async () => {
    const failedCreate = {
      logicalId: 'Kept',
      changeType: 'CREATE',
      resourceType: TOPIC,
      provisionedBy: 'sdk',
      physicalId: T_RE,
      attemptedProperties: { DisplayName: 'v1' },
    } as FailedOperation;
    const state: Record<string, ResourceState> = {
      Kept: { ...record(T_RE, 'v1'), deletionPolicy: 'Retain' },
    };
    const revisionMoves: RevisionMoves = new Map();
    await replayFailedOperations([failedCreate], state, 'S', ctx, { revisionMoves });
    expect(provider.delete).not.toHaveBeenCalled();
    recreatedFrom(revisionMoves, T_RE);
    expect(ownedMovesOf(revisionMoves).size).toBe(0);
  });

  it("a re-adopt's kept new copy is known", async () => {
    const readopt: CompletedOperation = {
      logicalId: 'T',
      changeType: 'UPDATE',
      resourceType: TOPIC,
      provisionedBy: 'sdk',
      physicalId: T_NEW,
      properties: { DisplayName: 'v2' },
      previousState: record(T0, 'v1'),
      wasReplaced: true,
      oldResourceRetained: true,
      oldDeletedBeforeCreate: false,
    };
    const state: Record<string, ResourceState> = {
      T: { ...record(T_NEW, 'v2'), updateReplacePolicy: 'Retain' },
    };
    const revisionMoves: RevisionMoves = new Map();
    await replayRollback([readopt], state, 'S', ctx, { revisionMoves });
    expect(state['T']!.physicalId).toBe(T0);
    expect(provider.delete).not.toHaveBeenCalled();
    recreatedFrom(revisionMoves, T_NEW);
    expect(ownedMovesOf(revisionMoves).size).toBe(0);
  });

  it("a reversal's Retain-kept new copy is known", async () => {
    const reversal: CompletedOperation = {
      logicalId: 'T',
      changeType: 'UPDATE',
      resourceType: TOPIC,
      provisionedBy: 'sdk',
      physicalId: T_NEW,
      properties: { DisplayName: 'v2' },
      previousState: record(T0, 'v1'),
      wasReplaced: true,
      oldResourceRetained: false,
      oldDeletedBeforeCreate: false,
    };
    const state: Record<string, ResourceState> = {
      T: { ...record(T_NEW, 'v2'), updateReplacePolicy: 'Retain' },
    };
    const revisionMoves: RevisionMoves = new Map();
    await replayRollback([reversal], state, 'S', ctx, { revisionMoves });
    expect(state['T']!.physicalId).toBe(T_RE);
    expect(provider.delete).not.toHaveBeenCalled();
    ownedMovesOf(revisionMoves).clear();
    recreatedFrom(revisionMoves, T_NEW);
    expect(ownedMovesOf(revisionMoves).size).toBe(0);
  });

  it('a CREATE --orphan lets go is known', async () => {
    const create: CompletedOperation = {
      logicalId: 'Kept',
      changeType: 'CREATE',
      resourceType: TOPIC,
      provisionedBy: 'sdk',
      physicalId: T_RE,
      properties: { DisplayName: 'v1' },
    };
    const revisionMoves: RevisionMoves = new Map();
    await replayRollback([create], { Kept: record(T_RE, 'v1') }, 'S', ctx, {
      revisionMoves,
      orphanLogicalIds: new Set(['Kept']),
    });
    expect(provider.delete).not.toHaveBeenCalled();
    recreatedFrom(revisionMoves, T_RE);
    expect(ownedMovesOf(revisionMoves).size).toBe(0);
  });

  it('the copy an in-place revert moved the record off is known', async () => {
    provider.update.mockImplementation(async () => ({ physicalId: T0, wasReplaced: false, attributes: {} }));
    const revisionMoves: RevisionMoves = new Map();
    replayMovesOf(revisionMoves).noteOwned!('T', T0, T_NEW);
    const state: Record<string, ResourceState> = { T: record(T_NEW, 'v3') };
    await replayRollback([olderUpdate], state, 'S', ctx, { revisionMoves });
    expect(state['T']!.physicalId).toBe(T0);
    ownedMovesOf(revisionMoves).clear();
    recreatedFrom(revisionMoves, T_NEW);
    expect(ownedMovesOf(revisionMoves).size).toBe(0);
  });

  it("the copy a failed UPDATE's revert moved the record off is known", async () => {
    const T_ANS = 'arn:aws:sns:us-east-1:123456789012:t-answered';
    provider.update.mockImplementation(async () => ({ physicalId: T_ANS, wasReplaced: true, attributes: {} }));
    const failed = {
      logicalId: 'T',
      changeType: 'UPDATE',
      resourceType: TOPIC,
      provisionedBy: 'sdk',
      physicalId: T_RE,
      previousState: record(T_RE, 'v1'),
      attemptedProperties: { DisplayName: 'v2' },
    } as FailedOperation;
    const state: Record<string, ResourceState> = { T: record(T_RE, 'v2') };
    const revisionMoves: RevisionMoves = new Map();
    await replayFailedOperations([failed], state, 'S', ctx, { revisionMoves });
    expect(state['T']!.physicalId).toBe(T_ANS);
    recreatedFrom(revisionMoves, T_RE);
    expect(ownedMovesOf(revisionMoves).size).toBe(0);
  });

  // The failed path hands deleteMarkedRecreate only an access key, whose id no re-create returns.
  it("a completed delete-first reversal's failed re-create keeps the id it made under Retain, known", async () => {
    const T_MADE = 'arn:aws:sns:us-east-1:123456789012:t-made';
    provider.create.mockImplementation(async () => {
      throw markCreatedBeforeFailure(new Error('InvalidParameter: half made'), 'T', TOPIC, T_MADE);
    });
    const op: CompletedOperation = {
      logicalId: 'T',
      changeType: 'UPDATE',
      resourceType: TOPIC,
      provisionedBy: 'sdk',
      physicalId: T_NEW,
      properties: { DisplayName: 'v2' },
      previousState: { ...record(T0, 'v1'), deletionPolicy: 'Retain' },
      wasReplaced: true,
      oldDeletedBeforeCreate: true,
      oldResourceRetained: false,
    };
    const revisionMoves: RevisionMoves = new Map();
    await replayRollback([op], { T: record(T_NEW, 'v2') }, 'S', ctx, { revisionMoves }).catch(
      () => undefined
    );
    expect(provider.create).toHaveBeenCalled();
    expect(provider.delete.mock.calls.some((c) => c[1] === T_MADE)).toBe(false);
    recreatedFrom(revisionMoves, T_MADE);
    expect(ownedMovesOf(revisionMoves).size).toBe(0);
  });

  it('a failed CREATE skipped as superseded, left in AWS, is known', async () => {
    const T_LEFT = 'arn:aws:sns:us-east-1:123456789012:t-left';
    const failedCreate = {
      logicalId: 'Kept',
      changeType: 'CREATE',
      resourceType: TOPIC,
      provisionedBy: 'sdk',
      physicalId: T_LEFT,
      physicalIdRecoveredFromError: false,
      attemptedProperties: { DisplayName: 'v1' },
    } as FailedOperation;
    const revisionMoves: RevisionMoves = new Map();
    await replayFailedOperations([failedCreate], {}, 'S', ctx, { revisionMoves });
    expect(provider.delete).not.toHaveBeenCalled();
    recreatedFrom(revisionMoves, T_LEFT);
    expect(ownedMovesOf(revisionMoves).size).toBe(0);
  });

  it('a failed CREATE another stack holds, skipped and left in AWS, is known', async () => {
    const T_HELD = 'arn:aws:sns:us-east-1:123456789012:t-held';
    const failedCreate = {
      logicalId: 'Kept',
      changeType: 'CREATE',
      resourceType: TOPIC,
      provisionedBy: 'sdk',
      physicalId: T_HELD,
      physicalIdRecoveredFromError: true,
      attemptedProperties: { DisplayName: 'v1' },
    } as FailedOperation;
    const revisionMoves: RevisionMoves = new Map();
    const held = {
      ...ctx,
      foreignHolder: async () => ({ kind: 'held', by: 'stack Other' }),
    } as unknown as RollbackExecutorContext;
    await replayFailedOperations([failedCreate], {}, 'S', held, { revisionMoves });
    expect(provider.delete).not.toHaveBeenCalled();
    recreatedFrom(revisionMoves, T_HELD);
    expect(ownedMovesOf(revisionMoves).size).toBe(0);
  });

  it('a reversal keeping its new copy for a listed reader notes it known', async () => {
    const op: CompletedOperation = {
      logicalId: 'T',
      changeType: 'UPDATE',
      resourceType: TOPIC,
      provisionedBy: 'sdk',
      physicalId: T_NEW,
      properties: { DisplayName: 'v2' },
      previousState: record(T0, 'v1'),
      wasReplaced: true,
      oldDeletedBeforeCreate: false,
      oldResourceRetained: false,
    };
    const state: Record<string, ResourceState> = { T: record(T_NEW, 'v2') };
    const listed = [
      {
        logicalId: 'R',
        state: { ...record('arn:aws:sns:us-east-1:123456789012:r-1', 'r'), dependencies: ['T'] },
      } as SupersededResourceRecord,
    ];
    const revisionMoves: RevisionMoves = new Map();
    const withListed = { ...ctx, supersededResources: listed } as RollbackExecutorContext;
    await replayRollback([op], state, 'S', withListed, { revisionMoves, onSuperseded: () => undefined }).catch(
      () => undefined
    );
    expect(state['T']!.physicalId).toBe(T_RE);
    expect(provider.delete.mock.calls.some((c) => c[1] === T_NEW)).toBe(false);
    ownedMovesOf(revisionMoves).clear();
    recreatedFrom(revisionMoves, T_NEW);
    expect(ownedMovesOf(revisionMoves).size).toBe(0);
  });

});

describe("a custom resource's moved-id op on a record a later attempt left on a third copy (#9435)", () => {
  const CR = 'Custom::Thing';
  const TOKEN = 'arn:aws:lambda:us-east-1:123456789012:function:h';
  const crRec = (physicalId: string, name: string, extra: Partial<ResourceState> = {}): ResourceState => ({
    physicalId,
    resourceType: CR,
    provisionedBy: 'sdk',
    properties: { ServiceToken: TOKEN, Name: name },
    attributes: {},
    dependencies: [],
    ...extra,
  });
  // S1's forward update moved name-1 to name-2; a held replacement of S2 left the record on c-3.
  const moved: CompletedOperation = {
    logicalId: 'Res',
    changeType: 'UPDATE',
    resourceType: CR,
    provisionedBy: 'sdk',
    physicalId: 'name-2',
    properties: { ServiceToken: TOKEN, Name: 'name-2' },
    previousState: crRec('name-1', 'name-1', { deletionPolicy: 'Retain' }),
    previousResourceType: CR,
    oldResourceRetained: false,
    oldDeletedBeforeCreate: false,
    wasReplaced: true,
    oldPhysicalIdLeftForCleanup: true,
  };

  it("is refused when the third copy holds the op's previous properties under other policies", () => {
    const state = { Res: crRec('c-3', 'name-1', { deletionPolicy: 'Delete' }) };
    expect(classifyRollbackOp(moved, state, new Set())).toBe('refuse-stale-update');
  });

  it('the replay refuses it as a failure and writes no policy onto the third copy', async () => {
    const third = crRec('c-3', 'name-1', { deletionPolicy: 'Delete' });
    const state: Record<string, ResourceState> = { Res: structuredClone(third) };
    const provider = { create: vi.fn(), update: vi.fn(), delete: vi.fn() };
    const replayCtx = {
      region: 'us-east-1',
      logger,
      providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) },
    } as unknown as RollbackExecutorContext;
    const outcome = await replayRollback([moved], state, 'S', replayCtx);
    expect(outcome.failures).toBe(1);
    expect(state['Res']).toEqual(third);
    expect(provider.update).not.toHaveBeenCalled();
    expect(provider.delete).not.toHaveBeenCalled();
  });

  it('is refused when the third copy holds neither what the op wrote nor its previous state', () => {
    expect(classifyRollbackOp(moved, { Res: crRec('c-3', 'other') }, new Set())).toBe(
      'refuse-stale-update'
    );
  });

  it('is refused even when the third copy holds what the op wrote', () => {
    expect(classifyRollbackOp(moved, { Res: crRec('c-3', 'name-2') }, new Set())).toBe(
      'refuse-stale-update'
    );
  });
});

describe('the replay order classifies with the run view (#9435)', () => {
  // A custom resource reads a subscription; a newer segment's in-place revert moved the reader to
  // r-2 (evidence), and this segment re-creates the subscription it reads delete-first.
  it('an in-place revert with evidence waits for the re-create of what it reads', async () => {
    const CR = 'Custom::Reader';
    const subNew = 'arn:aws:sns:us-east-1:123456789012:t:sub-new';
    const subOld = 'arn:aws:sns:us-east-1:123456789012:t:sub-old';
    const subscription: CompletedOperation = {
      logicalId: 'Sub',
      changeType: 'UPDATE',
      resourceType: 'AWS::SNS::Subscription',
      provisionedBy: 'sdk',
      physicalId: subNew,
      properties: { FilterPolicy: { a: ['b'] } },
      previousState: { ...record(subOld, 'x'), resourceType: 'AWS::SNS::Subscription', properties: {} },
      wasReplaced: true,
      oldDeletedBeforeCreate: true,
      oldResourceRetained: false,
    };
    const reader: CompletedOperation = {
      logicalId: 'Reader',
      changeType: 'UPDATE',
      resourceType: CR,
      provisionedBy: 'sdk',
      physicalId: 'r-1',
      properties: { ServiceToken: 'tok', Sub: subNew },
      previousState: {
        ...record('r-1', 'x'),
        resourceType: CR,
        properties: { ServiceToken: 'tok', Sub: subOld },
        dependencies: ['Sub'],
      },
    };
    const state: Record<string, ResourceState> = {
      Sub: { ...record(subNew, 'x'), resourceType: 'AWS::SNS::Subscription', properties: {} },
      Reader: {
        ...record('r-2', 'x'),
        resourceType: CR,
        properties: { ServiceToken: 'tok', Sub: subNew },
        dependencies: ['Sub'],
      },
    };
    const revisionMoves: RevisionMoves = new Map();
    replayMovesOf(revisionMoves).noteOwned!('Reader', 'r-1', 'r-2');
    const view = replayMovesOf(revisionMoves);
    expect(classifyRollbackOp(reader, state, new Set(), view)).toBe('revert');
    const order = replaySteps([subscription, reader], state, new Set(), undefined, view).map(
      (s) => s.op.logicalId
    );
    expect(order.indexOf('Sub')).toBeLessThan(order.indexOf('Reader'));
    // The preview orders it the same way.
    const planned = planRollback([subscription, reader], state, new Set(), view).map(
      (i) => i.op.logicalId
    );
    expect(planned.indexOf('Sub')).toBeLessThan(planned.indexOf('Reader'));

    // The replay orders the same way: the subscription's re-create is sent before the revert.
    const calls: string[] = [];
    const provider = {
      create: vi.fn(async (logicalId: string) => {
        calls.push(`create ${logicalId}`);
        return { physicalId: 'arn:aws:sns:us-east-1:123456789012:t:sub-re', attributes: {} };
      }),
      update: vi.fn(async (logicalId: string, physicalId: string) => {
        calls.push(`update ${logicalId}`);
        return { physicalId, wasReplaced: false, attributes: {} };
      }),
      delete: vi.fn(async (logicalId: string) => {
        calls.push(`delete ${logicalId}`);
      }),
    };
    const replayCtx = {
      region: 'us-east-1',
      logger,
      providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) },
    } as unknown as RollbackExecutorContext;
    const replayed: RevisionMoves = new Map();
    replayMovesOf(replayed).noteOwned!('Reader', 'r-1', 'r-2');
    await replayRollback([subscription, reader], structuredClone(state), 'S', replayCtx, {
      revisionMoves: replayed,
    });
    expect(calls.indexOf('create Sub')).toBeGreaterThanOrEqual(0);
    expect(calls.indexOf('create Sub')).toBeLessThan(calls.indexOf('update Reader'));
  });
});

describe('every replay-order input reads the arm the run takes (#9435)', () => {
  // A newer segment re-created the topic under another ARN (a move t-new -> t-re); its old copy
  // t-0 is gone. This segment reverses the topic's create-first replacement and reverts a reader.
  it("a reader's revert waits for the re-create of the topic it reads", async () => {
    const topicReplacement: CompletedOperation = {
      logicalId: 'T',
      changeType: 'UPDATE',
      resourceType: TOPIC,
      provisionedBy: 'sdk',
      physicalId: T_NEW,
      properties: { DisplayName: 'v2' },
      previousState: record(T0, 'v1'),
      wasReplaced: true,
      oldDeletedBeforeCreate: false,
      oldResourceRetained: false,
    };
    const reader: CompletedOperation = {
      logicalId: 'R',
      changeType: 'UPDATE',
      resourceType: TOPIC,
      provisionedBy: 'sdk',
      physicalId: 'arn:aws:sns:us-east-1:123456789012:r-1',
      properties: { DisplayName: T_NEW },
      previousState: { ...record('arn:aws:sns:us-east-1:123456789012:r-1', T0), dependencies: ['T'] },
    };
    const state: Record<string, ResourceState> = {
      T: record(T_RE, 'v2'),
      R: { ...record('arn:aws:sns:us-east-1:123456789012:r-1', T_NEW), dependencies: ['T'] },
    };
    const calls: string[] = [];
    const provider = {
      create: vi.fn(async (logicalId: string) => {
        calls.push(`create ${logicalId}`);
        return { physicalId: 'arn:aws:sns:us-east-1:123456789012:t-back', attributes: {} };
      }),
      update: vi.fn(async (logicalId: string, physicalId: string) => {
        calls.push(`update ${logicalId}`);
        return { physicalId, wasReplaced: false, attributes: {} };
      }),
      delete: vi.fn(async (logicalId: string) => {
        calls.push(`delete ${logicalId}`);
      }),
    };
    const replayCtx = {
      region: 'us-east-1',
      logger,
      providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) },
    } as unknown as RollbackExecutorContext;
    const revisionMoves: RevisionMoves = new Map([['T', new Map([[T_NEW, T_RE]])]]);
    replayMovesOf(revisionMoves).noteOwned!('T', T_NEW, T_RE);
    // The renamed-reversal test reads the run view too: the re-create runs before the reader's
    // revert, and the new copy's delete after it.
    const view = replayMovesOf(revisionMoves);
    expect(
      replaySteps([topicReplacement, reader], state, new Set(), undefined, view).map(
        (s) => `${s.op.logicalId}:${s.part}`
      )
    ).toEqual(['T:recreate', 'R:all', 'T:delete-new']);
    await replayRollback([topicReplacement, reader], state, 'S', replayCtx, { revisionMoves });
    expect(calls.indexOf('create T')).toBeGreaterThanOrEqual(0);
    expect(calls.indexOf('create T')).toBeLessThan(calls.indexOf('update R'));
  });
});

describe('the releasing set reads the run view (#9435)', () => {
  // T's reversal releases t-re only with the run's move (t-new -> t-re); U's old copy reused that
  // id, so U reads as a renamed reversal only while T releases it.
  it("a replacement's reversal releases its id only under the arm the run takes", () => {
    const U_NEW = 'arn:aws:sns:us-east-1:123456789012:u-new';
    const tOp: CompletedOperation = {
      logicalId: 'T',
      changeType: 'UPDATE',
      resourceType: TOPIC,
      provisionedBy: 'sdk',
      physicalId: T_NEW,
      properties: { DisplayName: 'v2' },
      previousState: record(T0, 'v1'),
      wasReplaced: true,
      oldDeletedBeforeCreate: false,
      oldResourceRetained: false,
    };
    const uOp: CompletedOperation = {
      ...tOp,
      logicalId: 'U',
      physicalId: U_NEW,
      previousState: record(T_RE, 'u1'),
    };
    const R1 = 'arn:aws:sns:us-east-1:123456789012:r-1';
    const reader: CompletedOperation = {
      logicalId: 'R',
      changeType: 'UPDATE',
      resourceType: TOPIC,
      provisionedBy: 'sdk',
      physicalId: R1,
      properties: { DisplayName: U_NEW },
      previousState: { ...record(R1, T_RE), dependencies: ['U'] },
    };
    const state: Record<string, ResourceState> = {
      T: record(T_RE, 'v2'),
      U: record(U_NEW, 'v2'),
      R: { ...record(R1, U_NEW), dependencies: ['U'] },
    };
    const view = replayMovesOf(new Map([['T', new Map([[T_NEW, T_RE]])]]));
    view.noteOwned!('T', T_NEW, T_RE);
    const parts = replaySteps([tOp, uOp, reader], state, new Set(), undefined, view).map(
      (s) => `${s.op.logicalId}:${s.part}`
    );
    expect(parts).toContain('U:recreate');
  });
});

describe('the plan previews the refusal as the run does (#9435)', () => {
  it('a stale in-place update previews REFUSED, keeping the journal', () => {
    const [item] = planRollback([olderUpdate], { T: record(T_NEW, 'v3') }, new Set());
    expect(item!.action).toBe('refuse-stale-update');
    expect(actionLabel(item!, false)).toContain('(REFUSED) T');
    expect(actionLabel(item!, false)).toContain('keeps the journal');
  });
});
