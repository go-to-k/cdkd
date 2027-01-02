/**
 * The run closes the held set over the replay-order edges it takes itself: an op its own order puts
 * after a held one waits too, even when the caller's set leaves it out.
 */
import { describe, expect, it, vi } from 'vite-plus/test';
import { heldOrder } from '../../../src/deployment/rollback-executor/segment-holds.js';
import {
  replayRollback,
  type CompletedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import type { ResourceState } from '../../../src/types/state.js';
import { laterFailedOpPasses } from '../../../src/cli/commands/rollback/deferred-readers.js';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

describe('heldOrder (#9469)', () => {
  it('returns the input set when nothing is held', () => {
    const none = heldOrder(undefined);
    none.onEdge('A', 'B');
    expect(none.held()).toBeUndefined();
    const empty = new Set<string>();
    const order = heldOrder(empty);
    order.onEdge('A', 'B');
    expect(order.held()).toBe(empty);
  });

  it('closes the held set over every recorded edge, transitively, and no edge into it', () => {
    const ops = ['A', 'B', 'C', 'X', 'Y', 'Z'].map((logicalId) => ({ logicalId }));
    const order = heldOrder(new Set(['A']), {}, [ops as unknown as CompletedOperation[], {}]);
    order.onEdge('B', 'C');
    order.onEdge('A', 'B');
    order.onEdge('X', 'A');
    order.onEdge('Y', 'Z');
    expect([...order.held()!].sort()).toEqual(['A', 'B', 'C']);
  });
  it('holds an acting op a held op\'s current record reads, with no order edge between them', () => {
    const ops = ['A', 'B', 'C'].map((logicalId) => ({ logicalId }));
    const state = { A: rec('a', ['C', 'B'], 'after'), B: rec('b', [], 'after'), C: rec('c', [], 'after') };
    // B sends no call now, but a step before its own may change that: it is held as well.
    const order = heldOrder(new Set(['A']), { acting: new Set(['C']) }, [
      ops as unknown as CompletedOperation[],
      state,
    ]);
    expect([...order.held()!].sort()).toEqual(['A', 'B', 'C']);
  });
  it('leaves out the ops the preflight found refusing or orphaned, as the preflight does', () => {
    const ops = ['A', 'B'].map((logicalId) => ({ logicalId }));
    const state = { A: rec('a', ['B'], 'after'), B: rec('b', [], 'after') };
    const order = heldOrder(new Set(['A']), { acting: new Set(), inert: new Set(['B']) }, [
      ops as unknown as CompletedOperation[],
      state,
    ]);
    expect([...order.held()!]).toEqual(['A']);
  });
});

const TYPE = 'AWS::SNS::Topic';
const rec = (physicalId: string, dependencies: string[], tag: string): ResourceState => ({
  physicalId,
  resourceType: TYPE,
  properties: { DisplayName: tag },
  attributes: {},
  dependencies,
  provisionedBy: 'sdk',
});
const update = (logicalId: string, oldDeps: string[] = []): CompletedOperation => ({
  logicalId,
  changeType: 'UPDATE',
  resourceType: TYPE,
  provisionedBy: 'sdk',
  physicalId: logicalId.toLowerCase(),
  properties: { DisplayName: 'after' },
  previousState: rec(logicalId.toLowerCase(), oldDeps, 'before'),
});

describe('replayRollback heldForNewer (#9469)', () => {
  it("holds an op the run's own order puts after a held one, and reverts the rest", async () => {
    const reverted: string[] = [];
    const provider = {
      update: vi.fn((_logicalId: string, physicalId: string) => {
        reverted.push(physicalId);
        return Promise.resolve({ physicalId, wasReplaced: false });
      }),
      readCurrentState: vi.fn().mockResolvedValue({ DisplayName: 'after' }),
    };
    const ctx = {
      region: 'us-east-1',
      logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
      providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) },
      recordEvent: vi.fn(),
    } as unknown as RollbackExecutorContext;
    // C's old record reads A, so C's revert runs after A's: holding A holds C.
    const state = {
      A: rec('a', [], 'after'),
      B: rec('b', [], 'after'),
      C: rec('c', [], 'after'),
    };
    const ops = [update('A'), update('B'), update('C', ['A'])];
    await replayRollback(ops, state, 'S', ctx, { heldForNewer: new Set(['A']) });
    expect(reverted).toEqual(['b']);
    expect(state.A.properties).toEqual({ DisplayName: 'after' });
    expect(state.C.properties).toEqual({ DisplayName: 'after' });
    expect(state.B.properties).toEqual({ DisplayName: 'before' });
  });
  it('holds an acting op the held op\'s current record reads, though no order edge reaches it', async () => {
    const reverted: string[] = [];
    const provider = {
      update: vi.fn((_logicalId: string, physicalId: string) => {
        reverted.push(physicalId);
        return Promise.resolve({ physicalId, wasReplaced: false });
      }),
      readCurrentState: vi.fn().mockResolvedValue({ DisplayName: 'after' }),
    };
    const ctx = {
      region: 'us-east-1',
      logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
      providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) },
      recordEvent: vi.fn(),
    } as unknown as RollbackExecutorContext;
    // A's current record reads C; neither old record reads the other, so the order has no edge.
    const state = {
      A: rec('a', ['C'], 'after'),
      B: rec('b', [], 'after'),
      C: rec('c', [], 'after'),
    };
    const ops = [update('A'), update('B'), update('C')];
    const result = await replayRollback(ops, state, 'S', ctx, {
      heldForNewer: new Set(['A']),
      heldRun: { acting: new Set(['A', 'B', 'C']) },
    });
    expect(reverted).toEqual(['b']);
    expect(state.C.properties).toEqual({ DisplayName: 'after' });
    expect([...(result.heldForNewer ?? [])].sort()).toEqual(['A', 'C']);
  });

  const runCtx = (reverted: string[]) =>
    ({
      region: 'us-east-1',
      logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
      providerRegistry: {
        getProviderFor: () => ({
          provider: {
            update: vi.fn((_logicalId: string, physicalId: string) => {
              reverted.push(physicalId);
              return Promise.resolve({ physicalId, wasReplaced: false });
            }),
            readCurrentState: vi.fn().mockResolvedValue({ DisplayName: 'after' }),
          },
          provisionedBy: 'sdk',
        }),
      },
      recordEvent: vi.fn(),
    }) as unknown as RollbackExecutorContext;
  it("holds what a held op reads that the run's own verdict acts on, though the preflight's did not", async () => {
    const reverted: string[] = [];
    const state = { A: rec('a', ['C'], 'after'), B: rec('b', [], 'after'), C: rec('c', [], 'after') };
    const result = await replayRollback([update('A'), update('B'), update('C')], state, 'S', runCtx(reverted), {
      heldForNewer: new Set(['A']),
      heldRun: { acting: new Set() },
    });
    expect(reverted).toEqual(['b']);
    expect([...(result.heldForNewer ?? [])].sort()).toEqual(['A', 'C']);
  });
  it('holds every later failed op once the run holds a completed op, and never runs a held late op', async () => {
    const reverted: string[] = [];
    const run = vi.fn().mockResolvedValue({ interrupted: false, movedUpstreams: [] });
    const late = { logicalId: 'F', changeType: 'CREATE', resourceType: TYPE } as never;
    const state = { A: rec('a', [], 'after'), B: rec('b', [], 'after') };
    const result = await replayRollback([update('A'), update('B')], state, 'S', runCtx(reverted), {
      heldForNewer: new Set(['A']),
      heldRun: { acting: new Set(), laterFailed: ['F'] },
      lateFailedOps: { ops: [late], run, awaits: new Map() },
    });
    expect([...(result.heldForNewer ?? [])].sort()).toEqual(['A', 'F']);
    expect(run).not.toHaveBeenCalled();
    expect(reverted).toEqual(['b']);
  });
  it("keeps a created resource a failed op's copy reads, when only the run's closure holds that op", async () => {
    const deletes: string[] = [];
    const ctx = runCtx([]);
    (ctx as unknown as { providerRegistry: unknown }).providerRegistry = {
      getProviderFor: () => ({
        provider: {
          update: vi.fn((_l: string, physicalId: string) => Promise.resolve({ physicalId, wasReplaced: false })),
          delete: vi.fn((_l: string, physicalId: string) => {
            deletes.push(physicalId);
            return Promise.resolve();
          }),
          readCurrentState: vi.fn().mockResolvedValue({ DisplayName: 'after' }),
        },
        provisionedBy: 'sdk',
      }),
    };
    const created: CompletedOperation = {
      logicalId: 'B',
      changeType: 'CREATE',
      resourceType: TYPE,
      provisionedBy: 'sdk',
      physicalId: 'b',
      properties: { DisplayName: 'after' },
    };
    // F, a late delete-first replacement, made a copy no record names, which reads B. The preflight
    // would hold F with A; here only the run's closure does, as when the run widens to a completed
    // op the preflight held no failed op beside, so the second seeding alone keeps B.
    const failed = {
      logicalId: 'F',
      changeType: 'UPDATE',
      resourceType: TYPE,
      provisionedBy: 'sdk',
      physicalId: 'f-new',
      oldDeletedBeforeCreate: true,
      previousState: rec('f-old', [], 'before'),
      attemptedProperties: { DisplayName: 'after' },
      reads: ['B'],
    } as never;
    const state = { A: rec('a', [], 'after'), B: rec('b', [], 'after') };
    const result = await replayRollback([update('A'), created], state, 'S', ctx, {
      heldForNewer: new Set(['A']),
      heldRun: { acting: new Set(), laterFailed: ['F'] },
      failedOperations: [failed],
    });
    expect(result.heldForNewer?.has('F')).toBe(true);
    expect(deletes).not.toContain('b');
  });
  it('with nothing held, counts the ops before the order warns of a dropped cycle edge', async () => {
    const ctx = runCtx([]);
    const state = { A: rec('a', [], 'after'), B: rec('b', [], 'after') };
    await replayRollback([update('A', ['B']), update('B', ['A'])], state, 'S', ctx);
    const info = vi.mocked(ctx.logger.info);
    const warn = vi.mocked(ctx.logger.warn);
    const counted = info.mock.calls.findIndex(([m]) => String(m).startsWith('Rolling back 2 '));
    expect(counted).toBeGreaterThanOrEqual(0);
    expect(warn).toHaveBeenCalled();
    expect(info.mock.invocationCallOrder[counted]).toBeLessThan(warn.mock.invocationCallOrder[0]!);
  });
});

describe('the deferred failed-op pass (#9469)', () => {
  it("replays none of the ops the completed ops' run held", async () => {
    const tally = vi.fn();
    const passes = laterFailedOpPasses({} as never, {} as never, true, tally);
    const held = { logicalId: 'F' } as never;
    const interrupted = await passes.deferred([held], {
      failures: 0,
      warnings: 0,
      interrupted: false,
      heldForNewer: new Set(['F']),
    } as never);
    expect(interrupted).toBe(false);
    expect(tally).not.toHaveBeenCalled();
  });
});

describe('heldOrder inline policies (#9469)', () => {
  it('holds an op sharing an inline policy with one the run itself holds through an edge', () => {
    const ops = ['A', 'B', 'C', 'D'].map((logicalId) => ({ logicalId }));
    const order = heldOrder(
      new Set(['A']),
      { sharesName: new Map([['B', new Map([['C', 'slot' as const]])], ['C', new Map([['B', 'slot' as const]])]]) },
      [ops as unknown as CompletedOperation[], {}]
    );
    order.onEdge('A', 'B');
    expect([...order.held()!].sort()).toEqual(['A', 'B', 'C']);
  });
});
