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
    const order = heldOrder(new Set(['A']), new Set(), ops);
    order.onEdge('B', 'C');
    order.onEdge('A', 'B');
    order.onEdge('X', 'A');
    order.onEdge('Y', 'Z');
    expect([...order.held()!].sort()).toEqual(['A', 'B', 'C']);
  });
  it('holds an acting op a held op\'s current record reads, with no order edge between them', () => {
    const ops = ['A', 'B', 'C'].map((logicalId) => ({ logicalId }));
    const state = { A: rec('a', ['C', 'B'], 'after'), B: rec('b', [], 'after'), C: rec('c', [], 'after') };
    // B sends no call, so A staying on its new copy asks nothing of it.
    const order = heldOrder(new Set(['A']), new Set(['C']), ops, state);
    expect([...order.held()!].sort()).toEqual(['A', 'C']);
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
      heldActing: new Set(['A', 'B', 'C']),
    });
    expect(reverted).toEqual(['b']);
    expect(state.C.properties).toEqual({ DisplayName: 'after' });
    expect([...(result.heldForNewer ?? [])].sort()).toEqual(['A', 'C']);
  });
});
