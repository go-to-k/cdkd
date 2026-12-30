/**
 * Property test of the real rollback replay over random custom resource handlers, the twin of
 * `specs/tla/moved-id-revert/CdkdMovedIdRevert.tla` (go-to-k/cdkd#9713):
 *
 *   CommittedStays -> however many failed deploys moved the id, and whatever id the handler
 *     answers an `Update` with, the rollback records the id the last good deploy recorded, and
 *     neither it nor the deploy after it sends that id a `Delete`.
 *   NoLeftover -> once that deploy has run, the ids the failed deploys made are deleted.
 */
import { describe, expect, it, vi } from 'vite-plus/test';
import fc from 'fast-check';
import {
  replayRollback,
  type CompletedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import {
  movedOffIdAlreadyDeleted,
  olderSegmentRestores,
} from '../../../src/deployment/rollback-executor/replay-moved-id-readopt.js';
import { segmentCleanupOptions } from '../../../src/deployment/rollback-executor/replay-moved-id-cleanup.js';
import {
  addSuperseded,
  dropHeldSuperseded,
  supersededAfterRollback,
  supersededResourcesOf,
} from '../../../src/deployment/superseded-resources.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

const CR = 'Custom::Tenant';
const TOKEN = 'arn:aws:lambda:us-east-1:123456789012:function:handler';
const quiet = () => undefined;
const logger = {
  ...{ debug: quiet, info: quiet, warn: quiet, error: quiet, setLevel: quiet },
  child: () => logger,
} as unknown as RollbackExecutorContext['logger'];

const rec = (physicalId: string, plan: number | string, extra: Partial<ResourceState> = {}): ResourceState => ({
  physicalId,
  resourceType: CR,
  properties: { ServiceToken: TOKEN, Plan: plan },
  attributes: {},
  dependencies: [],
  provisionedBy: 'sdk',
  ...extra,
});

/** `minted`: a new object per Update. `derived`: the id follows a property. `kept`: it stays. */
type Handler = 'minted' | 'derived' | 'kept';

interface Case {
  handler: Handler;
  /** The plan each failed deploy asks for: stacked ones may ask for an earlier one again. */
  plans: number[];
  automatic: boolean;
  /** A NoEcho payload: state cannot list the copy, so its absence proves nothing. */
  noEcho: boolean;
  /** Only the NoEcho value changes, so the recorded properties never do. */
  masked: boolean;
  policy: 'Delete' | 'Retain' | 'Snapshot';
}

async function run(c: Case) {
  let minted = 0;
  const live = new Set(['id-0']);
  const sent: string[] = [];
  const answer = (current: string, plan: number): string =>
    c.handler === 'minted' ? `id-new-${++minted}` : c.handler === 'derived' ? `id-${plan}` : current;
  const provider = {
    create: vi.fn(async () => {
      throw new Error('a rollback never re-creates it');
    }),
    update: vi.fn(async (_l: string, physicalId: string, _t: string, desired: { Plan: number }) => {
      const id = answer(physicalId, desired.Plan);
      sent.push(`update ${physicalId} -> ${id}`);
      live.add(id);
      return {
        physicalId: id,
        wasReplaced: id !== physicalId,
        ...(id !== physicalId && { oldPhysicalIdLeftForCleanup: true as const }),
      };
    }),
    delete: vi.fn(async (_l: string, physicalId: string) => {
      sent.push(`delete ${physicalId}`);
      live.delete(physicalId);
      return undefined;
    }),
  };
  const extra: Partial<ResourceState> = {
    updateReplacePolicy: c.policy,
    ...((c.noEcho || c.masked) && { noEchoLeaves: [[c.masked ? 'Plan' : 'Secret']] }),
  };
  const shown = (plan: number): number | string => (c.masked ? '***' : plan);
  const state: Record<string, ResourceState> = { Res: rec('id-0', shown(0), extra) };
  const listed: Pick<StackState, 'supersededResources'> = {};
  const segments: CompletedOperation[] = [];
  for (const plan of c.plans) {
    const before = state['Res']!;
    const result = await provider.update('Res', before.physicalId, CR, { Plan: plan });
    state['Res'] = rec(result.physicalId, shown(plan), extra);
    if (result.wasReplaced && !c.noEcho && !c.masked && c.policy === 'Delete') {
      addSuperseded(listed, { logicalId: 'Res', supersededAt: plan, state: before });
    }
    dropHeldSuperseded(listed, state);
    segments.unshift({
      logicalId: 'Res',
      changeType: 'UPDATE',
      resourceType: CR,
      provisionedBy: 'sdk',
      physicalId: result.physicalId,
      properties: state['Res'].properties,
      previousState: before,
      previousResourceType: CR,
      oldResourceRetained: false,
      oldDeletedBeforeCreate: false,
      wasReplaced: result.wasReplaced,
      ...(result.wasReplaced && { oldPhysicalIdLeftForCleanup: true as const }),
    });
  }
  sent.length = 0;
  const pending: Pick<StackState, 'supersededResources'> = {};
  const ctx: RollbackExecutorContext = {
    region: 'us-east-1',
    logger,
    ...(!c.automatic && { supersededResources: supersededResourcesOf(listed) }),
    providerRegistry: {
      getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
    } as unknown as RollbackExecutorContext['providerRegistry'],
  };
  for (const [index, op] of segments.entries()) {
    ctx.restoredByOlderSegment = (copy) =>
      olderSegmentRestores(
        segments.slice(index + 1).map((older) => ({ operations: [older] })),
        copy
      );
    const outcome = await replayRollback([op], state, 'S', ctx, segmentCleanupOptions(true, pending, listed));
    expect(outcome.failures).toBe(0);
  }
  // The next deploy sends whatever the saved state still lists its Delete.
  for (const entry of supersededResourcesOf(supersededAfterRollback(listed, pending, state))) {
    await provider.delete('Res', entry.state.physicalId);
  }
  return { state, live, sent };
}

describe('a rollback keeps the object a custom resource had before the failed deploy (#9713)', () => {
  it('whatever id the handler answers, over stacked failed deploys', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc
          .record({
            handler: fc.constantFrom<Handler>('minted', 'derived', 'kept'),
            plans: fc
              .array(fc.integer({ min: 0, max: 2 }), { minLength: 1, maxLength: 4 })
              .map((plans) => plans.filter((plan, i) => plan !== (i === 0 ? 0 : plans[i - 1])))
              .filter((plans) => plans.length > 0),
            automatic: fc.boolean(),
            noEcho: fc.boolean(),
            masked: fc.boolean(),
            policy: fc.constantFrom('Delete' as const, 'Retain' as const, 'Snapshot' as const),
          })
          // The automatic rollback undoes the one deploy it belongs to.
          .map((c) => (c.automatic ? { ...c, plans: c.plans.slice(0, 1) } : c)),
        async (c) => {
          const { state, live, sent } = await run(c);
          expect(state['Res']).toMatchObject({
            physicalId: 'id-0', properties: { Plan: c.masked ? '***' : 0 },
          });
          expect(sent).not.toContain('delete id-0');
          if (c.policy === 'Delete') expect([...live]).toEqual(['id-0']);
          else expect(sent.filter((s) => s.startsWith('delete'))).toEqual([]);
          // An id that stayed is the same object: it gets the old properties back.
          expect(sent.filter((s) => s.startsWith('update'))).toHaveLength(
            c.handler === 'kept' && !c.masked ? c.plans.length : 0
          );
        }
      ),
      { numRuns: 400 }
    );
  });
});

describe('a dependency the same rollback re-created under a new id (#9713)', () => {
  it('reaches the restored object by an Update, never by the record alone', async () => {
    const withDep = (id: string, dep: string) =>
      rec(id, 0, { properties: { ServiceToken: TOKEN, Dep: dep }, dependencies: ['Dep'] });
    const op: CompletedOperation = {
      logicalId: 'Res',
      changeType: 'UPDATE',
      resourceType: CR,
      provisionedBy: 'sdk',
      physicalId: 'id-1',
      properties: { ServiceToken: TOKEN, Dep: 'dep-failed' },
      previousState: withDep('id-0', 'dep-old'),
      previousResourceType: CR,
      wasReplaced: true,
      oldPhysicalIdLeftForCleanup: true,
    };
    const state = {
      Dep: rec('dep-new', 0),
      Res: withDep('id-1', 'dep-failed'),
    } as Record<string, ResourceState>;
    const update = vi.fn(async (_l: string, physicalId: string) => ({ physicalId, wasReplaced: false }));
    const ctx: RollbackExecutorContext = {
      region: 'us-east-1',
      logger,
      providerRegistry: {
        getProviderFor: () => ({ provider: { update, delete: vi.fn() }, provisionedBy: 'sdk' }),
      } as unknown as RollbackExecutorContext['providerRegistry'],
    };
    await replayRollback([op], state, 'S', ctx, {
      ...segmentCleanupOptions(true, {}),
      reversalUpstreams: ['Dep'],
      revisionMoves: new Map([['Dep', new Map([['dep-old', 'dep-new']])]]),
    });
    expect(state['Res']!.physicalId).toBe('id-0');
    expect(update.mock.calls.map((c) => c.slice(0, 2))).toEqual([['Res', 'id-0']]);
    expect(state['Res']!.properties!['Dep']).toBe('dep-new');
  });
});

describe('a rollback whose old id is deleted and whose properties did not change', () => {
  it('sends nothing, and puts the template policies back in state', async () => {
    const op: CompletedOperation = {
      logicalId: 'Res',
      changeType: 'UPDATE',
      resourceType: CR,
      provisionedBy: 'sdk',
      physicalId: 'id-1',
      properties: rec('id-1', 0).properties,
      previousState: rec('id-0', 0, { deletionPolicy: 'Retain' }),
      previousResourceType: CR,
      wasReplaced: true,
      oldPhysicalIdLeftForCleanup: true,
    };
    const state: Record<string, ResourceState> = { Res: rec('id-1', 0, { deletionPolicy: 'Delete' }) };
    const provider = { update: vi.fn(), delete: vi.fn(), create: vi.fn() };
    const ctx: RollbackExecutorContext = {
      region: 'us-east-1',
      logger,
      supersededResources: [],
      providerRegistry: {
        getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
      } as unknown as RollbackExecutorContext['providerRegistry'],
    };
    const afterOp = vi.fn(async () => undefined);
    await replayRollback([op], state, 'S', ctx, { ...segmentCleanupOptions(true, {}), afterOp });
    // `cdkd rollback` saves the state there.
    expect(afterOp).toHaveBeenCalledWith('Res');
    expect(provider.update).not.toHaveBeenCalled();
    expect(provider.delete).not.toHaveBeenCalled();
    expect(state['Res']).toMatchObject({ physicalId: 'id-1', deletionPolicy: 'Retain' });
  });
});

describe('movedOffIdAlreadyDeleted', () => {
  const previous = rec('id-0', 0);
  const op = { logicalId: 'Res' } as CompletedOperation;
  const entry = { logicalId: 'Res', supersededAt: 0, state: previous };
  it.each([
    ['the automatic rollback, which ran no cleanup', undefined, {}, previous, false],
    ['a copy state still lists', [entry], {}, previous, false],
    ['a copy state no longer lists', [], {}, previous, true],
    ['a copy only another row of the resource names', [{ ...entry, state: rec('id-9', 0) }], {}, previous, true],
    ['a NoEcho copy state could never list', [], {}, rec('id-0', 0, { noEchoLeaves: [['Secret']] }), false],
    ['a copy another record holds, whose row a save drops', [], { Other: previous }, previous, false],
    ['its own record is no other holder', [], { Res: previous }, previous, true],
    ['a copy UpdateReplacePolicy: Retain keeps', [], { Res: rec('id-1', 1, { updateReplacePolicy: 'Retain' }) }, previous, false],
    ['a copy UpdateReplacePolicy: Snapshot keeps', [], { Res: rec('id-1', 1, { updateReplacePolicy: 'Snapshot' }) }, previous, false],
  ] as const)('%s', (_name, supersededResources, stateResources, prev, expected) => {
    const s = {
      op,
      stateResources: { ...stateResources } as Record<string, ResourceState>,
      ctx: { supersededResources },
    };
    expect(movedOffIdAlreadyDeleted(s, prev)).toBe(expected);
  });

  it('a copy a newer segment moved off under a policy that keeps it', () => {
    const kept = (byPolicy?: true) =>
      movedOffIdAlreadyDeleted(
        {
          op,
          stateResources: {},
          ctx: { supersededResources: [] },
          movedIdCleanups: {
            listedCopies: () => [],
            leftLiveReaders: [{ logicalId: 'Res', record: previous, ...(byPolicy && { byPolicy }) }],
          },
        },
        previous
      );
    expect(kept(true)).toBe(false);
    expect(kept()).toBe(true);
  });

  it('a copy the deploy sent its Delete before it failed, whatever state lists', () => {
    const s = {
      op: { ...op, oldPhysicalIdDeleteSent: true as const },
      stateResources: {},
      ctx: { supersededResources: [entry] },
    };
    expect(movedOffIdAlreadyDeleted(s, rec('id-0', 0, { noEchoLeaves: [['Secret']] }))).toBe(true);
  });
});

describe('olderSegmentRestores', () => {
  const moved = (logicalId: string, from: string): CompletedOperation => ({
    logicalId,
    changeType: 'UPDATE',
    resourceType: CR,
    physicalId: 'id-9',
    previousState: rec(from, 0),
    wasReplaced: true,
    oldPhysicalIdLeftForCleanup: true,
  });
  it.each([
    ['an update of the same resource', [moved('Res', 'id-0')], true],
    ['an update of another resource, whose handler answered the id too', [moved('X', 'id-0')], true],
    ['an update from another id', [moved('Res', 'id-1')], false],
    ['an update that left no id behind', [{ ...moved('Res', 'id-0'), wasReplaced: false }], false],
    ['no older segment', [], false],
  ] as const)('%s', (_name, operations, expected) => {
    const older = [{ operations: [...operations] }] as unknown as Parameters<
      typeof olderSegmentRestores
    >[0];
    expect(olderSegmentRestores(older, rec('id-0', 0))).toBe(expected);
  });
});
