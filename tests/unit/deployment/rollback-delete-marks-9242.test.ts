/**
 * go-to-k/cdkd#9242: a replay step that deletes a resource its record still names saves the
 * `destroyUnsettled` marker naming that record before the delete is sent, so a kill between the
 * delete and the step's save leaves the next deploy a record to read in AWS first.
 *
 * Each case drives one replay delete site with a driver that saves after each step (`afterOp`)
 * and for the marker, and checks at every delete sent: a saved record naming the deleted
 * physical id is named by the saved marker.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  replayRollback,
  replayFailedOperations,
  type CompletedOperation,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import {
  replayDeleteMarks,
  settlingAfterOp,
} from '../../../src/deployment/rollback-executor/replay-delete-marks.js';
import { destroySuspectsOf } from '../../../src/state/destroy-unsettled.js';
import { markDeleteChangedNothing } from '../../../src/provisioning/delete-started.js';
import { markNonRetryable } from '../../../src/deployment/retryable-errors.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import { ReplacementDeleteMarking } from '../../../src/deployment/deploy-engine/replacement/delete-marker.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const TYPE = 'AWS::S3::Bucket';

const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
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

interface Saved {
  resources: Record<string, ResourceState>;
  suspects: ReadonlySet<string>;
}

/** A driver saving after each step and for the marker, as the three rollback drivers do. */
function driver(
  state: Record<string, ResourceState>,
  provider: Record<string, unknown>,
  opts: { failMarkerSave?: boolean; unmarked?: boolean; lostStepSaves?: boolean } = {}
) {
  const host: Pick<StackState, 'destroyUnsettled'> = {};
  const read = (): Saved => {
    const suspects = destroySuspectsOf(host);
    return {
      resources: structuredClone(state),
      suspects: suspects === undefined || suspects === 'all' ? new Set() : suspects,
    };
  };
  const store = { saved: read(), saves: 0 };
  const marks = replayDeleteMarks(
    host,
    async (onStart) => {
      onStart();
      if (opts.failMarkerSave === true) throw new Error('AccessDenied: cannot write the state');
      store.saved = read();
      store.saves++;
    },
    'S'
  );
  const afterOp = settlingAfterOp(marks, () => {
    if (opts.lostStepSaves === true) return;
    store.saved = read();
    store.saves++;
  });
  /** Each delete sent, with whether a kill there leaves an unmarked record of it. */
  const deletes: Array<{ physicalId: string; unmarked: string[]; inFlight?: string[] }> = [];
  const del = vi.fn(async (_logicalId: string, physicalId: string) => {
    const unmarked = Object.entries(store.saved.resources)
      .filter(([id, record]) => record.physicalId === physicalId && !store.saved.suspects.has(id))
      .map(([id]) => id);
    deletes.push({ physicalId, unmarked, inFlight: [...store.saved.suspects].sort() });
    return undefined;
  });
  const wired = { delete: del, ...provider };
  const ctx: RollbackExecutorContext = {
    region: 'us-east-1',
    logger,
    providerRegistry: {
      getProviderFor: () => ({ provider: wired, provisionedBy: 'sdk' }),
    } as unknown as RollbackExecutorContext['providerRegistry'],
    ...(opts.unmarked !== true && { deleteMarks: marks }),
  };
  return { ctx, afterOp, store, host, deletes, del };
}

const completedCreate: CompletedOperation[] = [
  { logicalId: 'B', changeType: 'CREATE', resourceType: TYPE, physicalId: 'phys-B' },
];
const failedCreate: FailedOperation[] = [
  {
    logicalId: 'B',
    changeType: 'CREATE',
    resourceType: TYPE,
    physicalId: 'phys-B',
    attemptedProperties: {},
  },
];
const readopt = (): CompletedOperation[] => [
  {
    logicalId: 'B',
    changeType: 'UPDATE',
    resourceType: TYPE,
    physicalId: 'new-b',
    previousState: res('old-b', { updateReplacePolicy: 'Retain' }),
    oldResourceRetained: true,
  },
];
const deleteNewFirst = (): CompletedOperation[] => [
  {
    logicalId: 'B',
    changeType: 'UPDATE',
    resourceType: TYPE,
    physicalId: 'new-b',
    oldDeletedBeforeCreate: true,
    previousState: res('old-b', { properties: { a: 1 } }),
  },
];
const createFirst = (): CompletedOperation[] => [
  {
    logicalId: 'B',
    changeType: 'UPDATE',
    resourceType: TYPE,
    physicalId: 'new-b',
    previousState: res('old-b', { properties: { a: 1 } }),
  },
];
const recreated = () => vi.fn().mockResolvedValue({ physicalId: 'old-b', attributes: {} });

type Site = {
  name: string;
  state: () => Record<string, ResourceState>;
  provider: () => Record<string, unknown>;
  run: (d: ReturnType<typeof driver>, state: Record<string, ResourceState>) => Promise<unknown>;
  deleted: string;
  /** The record already named another copy: the settle rides the driver's next save. */
  settledOnNextSave?: true;
};

const SITES: Site[] = [
  {
    name: 'a completed CREATE (replay-orphan-delete)',
    state: () => ({ B: res('phys-B') }),
    provider: () => ({}),
    run: (d, state) => replayRollback(completedCreate, state, 'S', d.ctx, { afterOp: d.afterOp }),
    deleted: 'phys-B',
  },
  {
    name: 'a failed CREATE with its record (replay-failed)',
    state: () => ({ B: res('phys-B') }),
    provider: () => ({}),
    run: (d, state) =>
      replayFailedOperations(failedCreate, state, 'S', d.ctx, { afterOp: d.afterOp }),
    deleted: 'phys-B',
  },
  {
    name: 're-adopting a retained old resource (replay-revert)',
    state: () => ({ B: res('new-b') }),
    provider: () => ({}),
    run: (d, state) => replayRollback(readopt(), state, 'S', d.ctx, { afterOp: d.afterOp }),
    deleted: 'new-b',
  },
  {
    name: 'deleting the new copy first (replay-reverse-replacement/recreate)',
    state: () => ({ B: res('new-b') }),
    provider: () => ({ create: recreated() }),
    run: (d, state) => replayRollback(deleteNewFirst(), state, 'S', d.ctx, { afterOp: d.afterOp }),
    deleted: 'new-b',
  },
  {
    name: 'deleting the new copy after the re-create (replay-reverse-replacement/finish)',
    state: () => ({ B: res('new-b') }),
    provider: () => ({ create: recreated() }),
    run: (d, state) => replayRollback(createFirst(), state, 'S', d.ctx, { afterOp: d.afterOp }),
    deleted: 'new-b',
    settledOnNextSave: true,
  },
];

describe('every replay delete leaves no unmarked saved record of what it deletes (#9242)', () => {
  for (const site of SITES) {
    it(site.name, async () => {
      const state = site.state();
      const d = driver(state, site.provider());
      await site.run(d, state);
      expect(d.deletes.map((x) => x.physicalId)).toContain(site.deleted);
      for (const sent of d.deletes) expect(sent.unmarked, sent.physicalId).toEqual([]);
      // The mark is settled with the record that no longer names the deleted copy.
      expect(destroySuspectsOf(d.host)).toBeUndefined();
      expect(d.store.saved.suspects.size).toBe(site.settledOnNextSave === true ? 1 : 0);
    });
  }

  it('the driver sees the window without the marks: a delete of a saved, unmarked record', async () => {
    let windows = 0;
    for (const site of SITES) {
      const state = site.state();
      const d = driver(state, site.provider(), { unmarked: true });
      await site.run(d, state);
      windows += d.deletes.filter((x) => x.unmarked.length > 0).length;
    }
    // Every site but the finish arm, whose save re-points the record first.
    expect(windows).toBe(SITES.length - 1);
  });

  it("marks the finish arm's delete, whose step save before it may not have landed", async () => {
    const finish = SITES.find((x) => x.name.includes('finish'))!;
    for (const unmarked of [false, true]) {
      const state = finish.state();
      const d = driver(state, finish.provider(), { lostStepSaves: true, unmarked });
      await finish.run(d, state);
      const sent = d.deletes.find((x) => x.physicalId === 'new-b')!;
      expect(sent.unmarked, `unmarked driver: ${unmarked}`).toEqual(unmarked ? ['B'] : []);
    }
  });

  it("saves the marker naming the finish arm's id before its delete of the new copy is sent", async () => {
    const finish = SITES.find((x) => x.name.includes('finish'))!;
    const state = finish.state();
    const d = driver(state, finish.provider());
    await replayRollback(createFirst(), state, 'S', d.ctx, { afterOp: d.afterOp });
    expect(d.deletes.map((x) => x.physicalId)).toEqual(['new-b']);
    expect(d.deletes.find((x) => x.physicalId === 'new-b')?.inFlight).toEqual(['B']);
    expect(state['B']?.physicalId).toBe('old-b');
  });

  it('a marker that cannot be saved sends no delete and keeps the record', async () => {
    const state = { B: res('phys-B') };
    const d = driver(state, {}, { failMarkerSave: true });
    const result = await replayRollback(completedCreate, state, 'S', d.ctx, {
      afterOp: d.afterOp,
    });
    expect(d.del).not.toHaveBeenCalled();
    expect(result.failures).toBe(1);
    expect(state).toHaveProperty('B');
  });

  it('a delete that changed nothing settles its mark; any other failure keeps it', async () => {
    for (const [error, kept] of [
      [markDeleteChangedNothing(markNonRetryable(new Error('refused before sending'))), false],
      [
        markNonRetryable(
          new ProvisioningError('InternalFailure: the delete failed', TYPE, 'B', 'phys-B')
        ),
        true,
      ],
    ] as const) {
      const state = { B: res('phys-B') };
      const d = driver(state, {});
      d.del.mockImplementation(async () => {
        throw error;
      });
      await replayRollback(completedCreate, state, 'S', d.ctx, { afterOp: d.afterOp });
      expect(state).toHaveProperty('B');
      expect(destroySuspectsOf(d.host) !== undefined, String(error)).toBe(kept);
    }
  });

  it("settles back to the forward deploy's mark still pending on the same host", async () => {
    const host: Pick<StackState, 'destroyUnsettled'> = {};
    const named = (): string[] => [...((destroySuspectsOf(host) as Set<string>) ?? [])].sort();
    const forward = new ReplacementDeleteMarking();
    forward.bind(host, async (onStart) => onStart(), 'S');
    await forward.beforeOldDelete('A');
    const marks = replayDeleteMarks(host, async (onStart) => onStart(), 'S');
    await marks.beforeDelete('B');
    expect(named()).toEqual(['A', 'B']);
    marks.settle('B');
    expect(named()).toEqual(['A']);
    // The forward marks settle only after a clean replay, when no rollback mark is pending.
    forward.settle('A');
    expect(destroySuspectsOf(host)).toBeUndefined();
  });

  it("a failed update's revert whose update replaces the resource marks it first", async () => {
    const state = { B: res('phys-B', { properties: { a: 1 } }) };
    const d = driver(state, {});
    const order: string[] = [];
    const update = vi.fn(
      async (
        _logicalId: string,
        physicalId: string,
        _type: string,
        _props: unknown,
        _previous: unknown,
        context?: { beforeReplace?: (order: 'create-first' | 'delete-first') => Promise<void> }
      ) => {
        await context?.beforeReplace?.('delete-first');
        order.push(`marked ${[...d.store.saved.suspects].join(',')}`);
        await d.del('B', physicalId);
        return { physicalId: 'phys-B2', wasReplaced: true, attributes: {} };
      }
    );
    d.ctx.providerRegistry = {
      getProviderFor: () => ({ provider: { update, delete: d.del }, provisionedBy: 'sdk' }),
    } as unknown as RollbackExecutorContext['providerRegistry'];
    const failed: FailedOperation[] = [
      {
        logicalId: 'B',
        changeType: 'UPDATE',
        resourceType: TYPE,
        physicalId: 'phys-B',
        previousState: res('phys-B', { properties: { a: 1 } }),
        attemptedProperties: { a: 2 },
      },
    ];
    await replayFailedOperations(failed, state, 'S', d.ctx, { afterOp: d.afterOp });
    expect(update).toHaveBeenCalledOnce();
    expect(order).toEqual(['marked B']);
    expect(d.deletes).toEqual([{ physicalId: 'phys-B', unmarked: [], inFlight: ['B'] }]);
  });

  it("a revert whose update replaces the resource marks it before the update's delete", async () => {
    const state = { B: res('phys-B', { properties: { a: 2 } }) };
    const order: string[] = [];
    const d = driver(state, {});
    const update = vi.fn(
      async (
        _logicalId: string,
        physicalId: string,
        _type: string,
        _props: unknown,
        _previous: unknown,
        context?: {
          beforeReplace?: (order: 'create-first' | 'delete-first') => Promise<void>;
        }
      ) => {
        await context?.beforeReplace?.('delete-first');
        order.push(`marked ${[...d.store.saved.suspects].join(',')}`);
        await d.del('B', physicalId);
        return { physicalId: 'phys-B2', wasReplaced: true, attributes: {} };
      }
    );
    const ops: CompletedOperation[] = [
      {
        logicalId: 'B',
        changeType: 'UPDATE',
        resourceType: TYPE,
        physicalId: 'phys-B',
        previousState: res('phys-B', { properties: { a: 1 } }),
      },
    ];
    d.ctx.providerRegistry = {
      getProviderFor: () => ({ provider: { update, delete: d.del }, provisionedBy: 'sdk' }),
    } as unknown as RollbackExecutorContext['providerRegistry'];
    await replayRollback(ops, state, 'S', d.ctx, { afterOp: d.afterOp });
    expect(update).toHaveBeenCalledOnce();
    expect(order).toEqual(['marked B']);
    expect(d.deletes).toEqual([{ physicalId: 'phys-B', unmarked: [], inFlight: ['B'] }]);
  });
});
