/**
 * go-to-k/cdkd#7725 review: a failed-op re-create of a deleted old copy (C)
 * whose old record depends on a producer the completed replay reverses (P)
 * runs inside that replay, right after P's reversal (`lateFailedOps`), so a
 * completed op whose OLD record names C (Q) meets C's re-created id, never the
 * one the forward deleted. Before, C ran after the whole completed replay: Q's
 * reversal was sent C's deleted id and refused, on every re-run.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  replayRollback,
  type CompletedOperation,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import {
  failedOpsAfterCompleted,
  recreateAwaitsCompletedReversal,
} from '../../../src/deployment/rollback-executor/plan.js';
import type { ResourceState } from '../../../src/types/state.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const ASSOC = 'AWS::EC2::SubnetRouteTableAssociation';
const silentLogger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  setLevel: vi.fn(),
  child: () => silentLogger,
} as unknown as RollbackExecutorContext['logger'];

function rec(physicalId: string, properties: Record<string, unknown>, dependencies: string[] = []): ResourceState {
  return { physicalId, resourceType: ASSOC, properties, attributes: {}, dependencies } as ResourceState;
}

/** A completed delete-first replacement of `logicalId`: old -> fwd. */
function reversal(logicalId: string, old: ResourceState, fwd: string): CompletedOperation {
  return {
    logicalId,
    changeType: 'UPDATE',
    resourceType: ASSOC,
    physicalId: fwd,
    previousState: old,
    oldDeletedBeforeCreate: true,
  } as CompletedOperation;
}

const P_OLD = 'rtbassoc-p-000000000old';
const P_FWD = 'rtbassoc-p-000000000fwd';
const C_OLD = 'rtbassoc-c-000000000old';
const Q_OLD = 'rtbassoc-q-000000000old';
const Q_FWD = 'rtbassoc-q-000000000fwd';

/** C: P's reader, its delete-first replacement's create failed (old copy deleted). */
const failedC = {
  logicalId: 'C',
  changeType: 'UPDATE',
  resourceType: ASSOC,
  physicalId: C_OLD,
  oldDeletedBeforeCreate: true,
  previousState: rec(C_OLD, { Ref: P_OLD }, ['P']),
} as unknown as FailedOperation;

describe('late failed-op re-creates run inside the completed replay (#7725 review)', () => {
  it("C's re-create runs after P's reversal and before Q's, and Q is sent C's re-created id", async () => {
    const calls: string[] = [];
    let n = 0;
    const provider = {
      create: vi.fn((logicalId: string, _type: string, props: Record<string, unknown>) => {
        calls.push(`create ${logicalId} ${JSON.stringify(props)}`);
        return Promise.resolve({ physicalId: `rtbassoc-${logicalId.toLowerCase()}-re-0000000${++n}`, attributes: {} });
      }),
      delete: vi.fn((logicalId: string) => {
        calls.push(`delete ${logicalId}`);
        return Promise.resolve();
      }),
      update: vi.fn(),
    };
    const ctx: RollbackExecutorContext = {
      region: 'us-east-1',
      logger: silentLogger,
      providerRegistry: {
        getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
      } as unknown as RollbackExecutorContext['providerRegistry'],
    };
    const ops = [
      reversal('P', rec(P_OLD, { Subnet: 's-1' }), P_FWD),
      // Q's OLD record names C's old copy.
      reversal('Q', rec(Q_OLD, { Ref: C_OLD }, ['C']), Q_FWD),
    ];
    const state: Record<string, ResourceState> = {
      P: rec(P_FWD, { Subnet: 's-1' }),
      C: rec(C_OLD, { Ref: P_OLD }, ['P']),
      Q: rec(Q_FWD, { Ref: 'rtbassoc-c-forward-never' }, ['C']),
    };
    const moves = new Map<string, ReadonlyMap<string, string>>();
    const run = vi.fn((late: FailedOperation[]) => {
      calls.push(`late ${late.map((f) => f.logicalId).join(',')}`);
      // The failed-op replay's re-create, as it records and notes its move.
      state['C'] = rec('rtbassoc-c-re-000000099', { Ref: state['P']!.physicalId }, ['P']);
      moves.set('C', new Map([[C_OLD, 'rtbassoc-c-re-000000099']]));
      return Promise.resolve({ interrupted: false, movedUpstreams: ['C'] });
    });
    const result = await replayRollback(ops, state, 'S', ctx, {
      revisionMoves: moves,
      lateFailedOps: { ops: [failedC], run },
    });
    expect(result.failures).toBe(0);
    expect(run).toHaveBeenCalledOnce();
    const createP = calls.findIndex((c) => c.startsWith('create P'));
    const late = calls.indexOf('late C');
    const createQ = calls.findIndex((c) => c.startsWith('create Q'));
    expect(createP).toBeGreaterThanOrEqual(0);
    expect(late).toBeGreaterThan(createP);
    expect(createQ).toBeGreaterThan(late);
    expect(calls[createQ]).toContain('rtbassoc-c-re-000000099');
    expect(calls[createQ]).not.toContain(C_OLD);
  });

  it('defers only a re-create whose producer reversal can mint a new id, and never its orphan', () => {
    const p = reversal('P', rec(P_OLD, {}), P_FWD);
    expect(recreateAwaitsCompletedReversal(failedC, [p])).toBe(true);
    // A retained old copy is re-adopted under its own id: nothing to wait for.
    expect(recreateAwaitsCompletedReversal(failedC, [{ ...p, oldResourceRetained: true }])).toBe(false);
    const orphan = {
      logicalId: 'C',
      changeType: 'CREATE',
      resourceType: ASSOC,
      physicalId: 'rtbassoc-c-orphan',
      replacedPhysicalId: C_OLD,
      physicalIdRecoveredFromError: true,
    } as unknown as FailedOperation;
    expect(failedOpsAfterCompleted([failedC, orphan], [p])).toEqual([failedC]);
  });
});

describe('a settled skip that still uses a copy keeps it without failing the rollback (#7724 / #7736 review)', () => {
  it('a created resource used by a reader a later attempt owns is kept, warned, and the replay does not fail', async () => {
    const del = vi.fn(() => Promise.resolve());
    const warn = silentLogger.warn as ReturnType<typeof vi.fn>;
    warn.mockClear();
    const ctx: RollbackExecutorContext = {
      region: 'us-east-1',
      logger: silentLogger,
      providerRegistry: {
        getProviderFor: () => ({ provider: { delete: del, update: vi.fn(), create: vi.fn() }, provisionedBy: 'sdk' }),
      } as unknown as RollbackExecutorContext['providerRegistry'],
    };
    const X = 'rtbassoc-x-0000000000001';
    const ops = [
      { logicalId: 'X', changeType: 'CREATE', resourceType: ASSOC, physicalId: X } as CompletedOperation,
      // R's replacement (old -> fwd); its record is a later attempt's (a
      // third id): skip-mismatch, settled.
      {
        logicalId: 'R',
        changeType: 'UPDATE',
        resourceType: ASSOC,
        physicalId: 'rtbassoc-r-00000000fwd',
        previousState: rec('rtbassoc-r-00000000old', { Ref: 'none' }),
      } as CompletedOperation,
    ];
    const state: Record<string, ResourceState> = {
      X: rec(X, {}),
      R: rec('rtbassoc-r-0000000later', { Ref: X }, ['X']),
    };
    const result = await replayRollback(ops, state, 'S', ctx, {});
    expect(result.failures).toBe(0);
    expect(del).not.toHaveBeenCalled();
    expect(state['X']!.physicalId).toBe(X);
    const warned = warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toMatch(/keeping created X .*R, left as a later attempt's, still uses it/);
  });

  it('a re-adopt keeps the new copy such a reader uses as superseded and goes back to the old one', async () => {
    const del = vi.fn(() => Promise.resolve());
    const onSuperseded = vi.fn();
    const ctx: RollbackExecutorContext = {
      region: 'us-east-1',
      logger: silentLogger,
      providerRegistry: {
        getProviderFor: () => ({ provider: { delete: del, update: vi.fn(), create: vi.fn() }, provisionedBy: 'sdk' }),
      } as unknown as RollbackExecutorContext['providerRegistry'],
    };
    const OLD = 'rtbassoc-p-00000000keep';
    const NEW = 'rtbassoc-p-000000000new';
    const ops = [
      {
        logicalId: 'P',
        changeType: 'UPDATE',
        resourceType: ASSOC,
        physicalId: NEW,
        previousState: rec(OLD, { Subnet: 's-1' }),
        oldResourceRetained: true,
      } as CompletedOperation,
      {
        logicalId: 'R',
        changeType: 'UPDATE',
        resourceType: ASSOC,
        physicalId: 'rtbassoc-r-00000000fwd',
        previousState: rec('rtbassoc-r-00000000old', { Ref: OLD }, ['P']),
      } as CompletedOperation,
    ];
    const state: Record<string, ResourceState> = {
      P: rec(NEW, { Subnet: 's-2' }),
      R: rec('rtbassoc-r-0000000later', { Ref: NEW }, ['P']),
    };
    const result = await replayRollback(ops, state, 'S', ctx, { onSuperseded });
    expect(result.failures).toBe(0);
    expect(del).not.toHaveBeenCalled();
    expect(onSuperseded).toHaveBeenCalledWith(
      expect.objectContaining({ logicalId: 'P', state: expect.objectContaining({ physicalId: NEW }) })
    );
    expect(state['P']!.physicalId).toBe(OLD);
  });
});
