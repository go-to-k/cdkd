/**
 * go-to-k/cdkd#9452: a reversal journals what it did with the new copy once its step's save
 * landed, so a resumed replay, which classifies that op `skip-already-done`, still knows the new
 * copy it deleted. Over every new-copy shape the replay reverses, the resumed run's new-copy set
 * matches the first run's.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  replayRollback,
  type CompletedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { replacementNewCopies } from '../../../src/deployment/rollback-executor/listed-copy-readers.js';
import {
  addRecreatedCopies,
  type RevisionMoves,
} from '../../../src/deployment/rollback-executor/revision-readers.js';
import { classifyRollbackOp } from '../../../src/deployment/rollback-executor/plan/classify.js';
import { withReplaySegmentStart } from '../../../src/deployment/stack-access-keys.js';
import type {
  ReversalFact,
  ReversedNewCopy,
} from '../../../src/deployment/rollback-executor/reversal-stamp.js';
import type { ResourceState, SupersededResourceRecord } from '../../../src/types/state.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import { parseRollbackJournal } from '../../../src/types/rollback-journal.js';
import { noteRunLink } from '../../../src/deployment/rollback-executor/recreated-copy-vouch.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const TYPE = 'AWS::SNS::Topic';
type Policy = ResourceState['updateReplacePolicy'];
const rec = (physicalId: string, extra: Partial<ResourceState> = {}): ResourceState => ({
  physicalId,
  resourceType: TYPE,
  properties: { Side: physicalId },
  attributes: {},
  dependencies: [],
  provisionedBy: 'sdk',
  ...extra,
});

function context(fail = false) {
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => logger,
  };
  const provider = {
    create: vi.fn(async (logicalId: string) => {
      if (fail) throw new Error('ValidationError: refused');
      return { physicalId: `${logicalId.toLowerCase()}-old`, attributes: {} };
    }),
    delete: vi.fn(async () => undefined),
    readCurrentState: vi.fn(async (): Promise<unknown> => ({ Side: 'read' })),
  };
  const ctx: RollbackExecutorContext = {
    region: 'us-east-1',
    logger: logger as unknown as RollbackExecutorContext['logger'],
    providerRegistry: {
      getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
    } as unknown as RollbackExecutorContext['providerRegistry'],
  };
  return { ctx, logger, provider };
}

const replaced = (logicalId: string, extra: Partial<CompletedOperation> = {}): CompletedOperation => {
  const id = logicalId.toLowerCase();
  return {
    logicalId,
    changeType: 'UPDATE',
    resourceType: TYPE,
    provisionedBy: 'sdk',
    physicalId: `${id}-new`,
    properties: { Side: `${id}-new` },
    previousState: rec(`${id}-old`),
    oldResourceRetained: false,
    ...extra,
  };
};

/** Every new-copy shape a reversal can meet: its policy, CFn's in-place update, delete-first order. */
/**
 * Every new-copy shape a reversal can meet: its policy, CFn's in-place update, delete-first order,
 * and a re-adopted old copy the deploy kept. A kept old copy comes only from a create-first
 * replacement without `CFN_UPDATES_IN_PLACE`, so it pairs with neither of the other two.
 */
const SHAPES = (['Delete', 'Retain', 'Snapshot', 'RetainExceptOnCreate', undefined] as Policy[]).flatMap(
  (policy) =>
    [false, true].flatMap((inPlace) =>
      [false, true].flatMap((deleteFirst) =>
        (inPlace || deleteFirst ? [false] : [false, true]).map((readopt) => ({
          policy,
          inPlace,
          deleteFirst,
          readopt,
        }))
      )
    )
);

describe('a resumed replay knows the new copy an earlier run deleted (#9452)', () => {
  it.each(SHAPES)(
    'policy $policy, cfnUpdatesInPlace $inPlace, delete-first $deleteFirst, readopt $readopt',
    async ({ policy, inPlace, deleteFirst, readopt }) => {
      const op = replaced('T', {
        ...(inPlace && { cfnUpdatesInPlace: true as const }),
        ...(deleteFirst && { oldDeletedBeforeCreate: true }),
        ...(readopt && { oldResourceRetained: true }),
      });
      const start: Record<string, ResourceState> = {
        T: rec('t-new', policy === undefined ? {} : { updateReplacePolicy: policy }),
      };
      const firstSet = replacementNewCopies([op], start, new Set());
      const stamps: Array<[CompletedOperation, ReversalFact]> = [];
      const state = structuredClone(start);
      expect(classifyRollbackOp(op, start, new Set())).toBe(
        readopt ? 'reverse-replacement-readopt' : 'reverse-replacement'
      );
      const { ctx, provider } = context();
      await replayRollback([op], state, 'S', ctx, {
        afterOp: async () => undefined,
        recordReversal: async (stamped, fact) => {
          stamps.push([stamped, fact!]);
          stamped.reversal = fact;
          return true;
        },
      });
      expect(state['T']?.physicalId).toBe('t-old');
      expect(stamps.every(([stamped]) => stamped === op)).toBe(true);
      expect(classifyRollbackOp(op, state, new Set())).toBe('skip-already-done');

      const resumedSet = replacementNewCopies([op], state, new Set());
      expect(resumedSet.has('T')).toBe(firstSet.has('T'));
      const last = stamps.at(-1)![1];
      expect(last.newCopy).toBe(firstSet.has('T') ? 'deleted' : 'retained');
      expect(last).toMatchObject({ newCopyId: 't-new', oldCopy: readopt ? 'readopted' : 'recreated' });
      // The stamp says what the reversal did, read off the provider, not off the rule that set it.
      const deletedNew = provider.delete.mock.calls.some((call) => (call as unknown[])[1] === 't-new');
      expect(last.newCopy).toBe(deletedNew ? 'deleted' : 'retained');
      // A delete sent after the re-create's save is stamped again once it lands (#9579).
      const deletedAfter = deletedNew && !deleteFirst && !readopt;
      expect(last.newCopyDeleted).toBe(
        !deletedNew ? undefined : deleteFirst ? 'first' : readopt ? 'readopt' : 'after'
      );
      expect(stamps).toHaveLength(deletedAfter ? 2 : 1);
      if (deletedAfter) expect(stamps[0]![1].newCopyDeleted).toBeUndefined();
      if (firstSet.has('T')) {
        const [first, resumed] = [firstSet.get('T')!, resumedSet.get('T')!];
        expect([resumed.physicalId, resumed.resourceType]).toEqual([first.physicalId, first.resourceType]);
      }
      // An older journal, or a reversal whose save never landed: today's answer.
      expect(replacementNewCopies([{ ...op, reversal: undefined }], state, new Set()).size).toBe(0);
    }
  );

  it('the population covers both answers', () => {
    const answers = new Set(
      SHAPES.map(({ policy, inPlace }) =>
        replacementNewCopies(
          [replaced('T', inPlace ? { cfnUpdatesInPlace: true } : {})],
          { T: rec('t-new', policy === undefined ? {} : { updateReplacePolicy: policy }) },
          new Set()
        ).has('T')
      )
    );
    expect(answers).toEqual(new Set([true, false]));
  });

  it('stamps nothing for a reversal that failed, nor for an op it skips', async () => {
    const stamp = vi.fn(async () => true);
    const failing = context(true);
    await replayRollback([replaced('T')], { T: rec('t-new') }, 'S', failing.ctx, {
      afterOp: async () => undefined,
      recordReversal: stamp,
    });
    const skipped = context();
    await replayRollback([replaced('T')], { T: rec('t-old') }, 'S', skipped.ctx, {
      afterOp: async () => undefined,
      recordReversal: stamp,
    });
    expect(stamp).not.toHaveBeenCalled();
  });

  it('stamps nothing after the delete-first step save, while the record names no copy', async () => {
    const stamp = vi.fn(async () => true);
    const saves: Array<string | undefined> = [];
    const failing = context(true);
    const state: Record<string, ResourceState> = { T: rec('t-new') };
    await replayRollback([replaced('T', { oldDeletedBeforeCreate: true })], state, 'S', failing.ctx, {
      afterOp: async () => {
        saves.push(state['T']?.physicalId);
      },
      recordReversal: stamp,
    });
    expect(saves).toContain(undefined);
    expect(stamp).not.toHaveBeenCalled();
  });
});

describe("a resumed replay warns of a listed copy reading an earlier run's deleted new copy (#9452)", () => {
  const row = (logicalId: string, state: ResourceState): SupersededResourceRecord => ({
    logicalId,
    supersededAt: 1,
    state,
  });
  const resumed = async (stamp: ReversedNewCopy | undefined) => {
    const ops = [
      replaced('T', stamp === undefined ? {} : { reversal: { newCopy: stamp, newCopyId: 't-new', oldCopy: 'recreated' } }),
      replaced('L', { reversal: { newCopy: 'deleted', newCopyId: 'l-new', oldCopy: 'recreated' } }),
    ];
    const state: Record<string, ResourceState> = {
      T: rec('t-old'),
      L: rec('l-old', { dependencies: ['T'] }),
    };
    const { ctx, logger } = context();
    const listed = [row('L', rec('l-new', { dependencies: ['T'] }))];
    const result = await replayRollback(ops, state, 'S', ctx, { listedCopies: () => listed });
    const warned = logger.warn.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.includes('which state no longer tracks'));
    return { warned, result };
  };

  it('names the reader when the journal says the reversal deleted the new copy', async () => {
    const { warned, result } = await resumed('deleted');
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain('a copy of L stays recorded as superseded');
    expect(warned[0]).toContain('the new T');
    expect(result.warnings).toBe(1);
  });

  it('stays silent for a new copy the reversal kept, and for an older journal', async () => {
    expect((await resumed('retained')).warned).toEqual([]);
    expect((await resumed(undefined)).warned).toEqual([]);
  });
});

describe('a resumed replay reads the stamp for what the reversal did (#9452)', () => {
  const fact = (extra: Partial<ReversalFact> = {}): ReversalFact => ({
    newCopy: 'deleted',
    newCopyId: 't-new',
    oldCopy: 'recreated',
    ...extra,
  });

  it('takes the new copy the reversal deleted by its stamped id, a moved one included', () => {
    const op = replaced('T', { reversal: fact({ newCopyId: 't-moved' }) });
    const copies = replacementNewCopies([op], { T: rec('t-old') }, new Set());
    expect(copies.get('T')?.physicalId).toBe('t-moved');
  });

  it('stamps the id the record named: a copy a newer segment re-created under another id', async () => {
    const { ctx } = context();
    const stamped: ReversalFact[] = [];
    const op = replaced('T', { properties: { Side: 'b' } });
    const state: Record<string, ResourceState> = { T: rec('t-moved', { properties: { Side: 'b' } }) };
    // The journal records that a reversal which ran re-created T's copy there (#9446): a re-point
    // move alone makes the copy a newer deploy's, which this op leaves alone and stamps nothing for.
    const moves: RevisionMoves = new Map([['X', new Map([['t-new', 't-moved']])]]);
    noteRunLink(moves, 'T', { from: 't-new', to: 't-moved' });
    await replayRollback([op], state, 'S', ctx, {
      revisionMoves: moves,
      afterOp: async () => undefined,
      recordReversal: async (_op, f) => {
        stamped.push(f!);
        return true;
      },
    });
    expect(stamped).toEqual([
      fact({ newCopyId: 't-moved' }),
      fact({ newCopyId: 't-moved', newCopyDeleted: 'after' }),
    ]);
    const bare: ReversalFact[] = [];
    await replayRollback([op], { T: rec('t-moved', { properties: { Side: 'b' } }) }, 'S', context().ctx, {
      revisionMoves: new Map([['X', new Map([['t-new', 't-moved']])]]),
      afterOp: async () => undefined,
      recordReversal: async (_op, f) => {
        bare.push(f!);
        return true;
      },
    });
    expect(bare).toEqual([]);
  });

  it('stamps no id for a kept new copy its record names by no addressable id, and the journal reads it', async () => {
    const { ctx } = context();
    const stamped: ReversalFact[] = [];
    const op = replaced('T', { physicalId: '' });
    const state: Record<string, ResourceState> = { T: rec('', { updateReplacePolicy: 'Retain' }) };
    await replayRollback([op], state, 'S', ctx, {
      afterOp: async () => undefined,
      recordReversal: async (_op, f) => {
        stamped.push(f!);
        return true;
      },
    });
    expect(stamped).toHaveLength(1);
    for (const f of stamped) {
      expect(f.newCopyId).toBeUndefined();
      expect(() =>
        parseRollbackJournal(
          JSON.stringify({
            journalVersion: 1,
            stackName: 'S',
            region: 'us-east-1',
            segments: [{ timestamp: 1, operations: [{ ...op, reversal: f }] }],
          }),
          'S'
        )
      ).not.toThrow();
    }
    expect(replacementNewCopies([{ ...op, reversal: fact({ newCopyId: undefined }) }], { T: rec('t-old') }, new Set()).size).toBe(0);
  });

  it("stamps the op's own id for a kept new copy its record names by no addressable id", async () => {
    const { ctx } = context();
    const stamped: ReversalFact[] = [];
    await replayRollback([replaced('T')], { T: rec('', { updateReplacePolicy: 'Retain' }) }, 'S', ctx, {
      afterOp: async () => undefined,
      recordReversal: async (_op, f) => {
        stamped.push(f!);
        return true;
      },
    });
    expect(stamped).toEqual([fact({ newCopy: 'retained', newCopyId: 't-new' })]);
  });

  it('stamps a re-create only after its record is in state, not at the save settling a gone old copy', async () => {
    const { ctx, provider } = context();
    provider.readCurrentState.mockImplementation(async () => RESOURCE_NOT_FOUND);
    const stamped: ReversalFact[] = [];
    const saves: Array<string | undefined> = [];
    const state: Record<string, ResourceState> = { T: rec('t-new') };
    await replayRollback([replaced('T', { oldResourceMaySurvive: 'kept' })], state, 'S', ctx, {
      onSupersededSettled: () => true,
      afterOp: async () => {
        saves.push(state['T']?.physicalId);
      },
      recordReversal: async (_op, f) => {
        stamped.push(f!);
        return true;
      },
    });
    expect(saves[0]).toBe('t-new');
    expect(state['T']?.physicalId).toBe('t-old');
    expect(stamped).toEqual([fact(), fact({ newCopyDeleted: 'after' })]);
  });

  it('notes for the settle only an old copy the reversal re-created, never one it re-adopted', async () => {
    const noted = async (reversal: ReversalFact | undefined) => {
      const { ctx } = context();
      const noteRecreated = vi.fn(() => true);
      ctx.deleteMarks = {
        beforeDelete: async () => undefined,
        settle: () => undefined,
        heldMarkedBy: () => true,
        noteRecreated,
      };
      await withReplaySegmentStart(5, () =>
        replayRollback([replaced('T', reversal === undefined ? {} : { reversal })], { T: rec('t-old') }, 'S', ctx)
      );
      return noteRecreated.mock.calls.map((call) => (call as unknown[])[0]);
    };
    expect(await noted(fact())).toEqual(['T']);
    expect(await noted(fact({ oldCopy: 'readopted' }))).toEqual([]);
    expect(await noted(undefined)).toEqual([]);
  });
});
