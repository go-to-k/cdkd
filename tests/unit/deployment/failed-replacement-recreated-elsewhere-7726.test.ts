/**
 * go-to-k/cdkd#7726: two journal segments hold the same failed delete-first
 * replacement. The newer segment's replay re-creates the deleted old copy `A`
 * as `C` and records `C`; the older segment's op (journaled against `A`) was
 * still selected for a plain rollback as a re-create, but missed that arm (the
 * record no longer names `A`) and fell through to the `--revert-failed`-only
 * force-revert, which updated `C` and recorded `A` over it. `C` was left named
 * by nothing while the rollback reported success.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  replayFailedOperations,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { classifyFailedOp } from '../../../src/deployment/rollback-executor/plan/failed-ops.js';
import { failedOpsToReplay } from '../../../src/cli/commands/rollback/render.js';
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

const TYPE = 'AWS::EC2::SubnetRouteTableAssociation';

const silentLogger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  setLevel: vi.fn(),
  child: () => silentLogger,
} as unknown as RollbackExecutorContext['logger'];

function record(physicalId: string, properties: Record<string, unknown>, type = TYPE): ResourceState {
  return { physicalId, resourceType: type, properties, attributes: {}, dependencies: [] };
}

/** The older segment's failed delete-first replacement of R0, journaled against `A`. */
function olderOp(extra: Partial<FailedOperation> = {}): FailedOperation {
  return {
    logicalId: 'R0',
    changeType: 'UPDATE',
    resourceType: TYPE,
    physicalId: 'rtbassoc-A',
    oldDeletedBeforeCreate: true,
    attemptedProperties: { SubnetId: 'subnet-1', RouteTableId: 'rtb-new' },
    previousState: record('rtbassoc-A', { SubnetId: 'subnet-1', RouteTableId: 'rtb-old' }),
    ...extra,
  } as unknown as FailedOperation;
}

function ctxWith(provider: { update?: unknown; create?: unknown; delete?: unknown }): RollbackExecutorContext {
  return {
    region: 'us-east-1',
    logger: silentLogger,
    providerRegistry: {
      getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
    } as unknown as RollbackExecutorContext['providerRegistry'],
  };
}

describe('a failed delete-first replacement whose old copy was already re-created (#7726)', () => {
  it('the record names the re-created copy: nothing left to restore, never a force-revert', () => {
    const op = olderOp();
    const state = { R0: record('rtbassoc-C', { SubnetId: 'subnet-1', RouteTableId: 'rtb-old' }) };
    expect(classifyFailedOp(op, state, [op])).toBe('skip-failed-noop');
  });

  it('a plain rollback selects it, and the runtime classification never reaches the force-revert', () => {
    const op = olderOp();
    expect(failedOpsToReplay([op], false)).toEqual([op]);
    for (const id of ['rtbassoc-A', 'rtbassoc-C']) {
      const action = classifyFailedOp(op, { R0: record(id, {}) }, [op]);
      expect(action).not.toBe('revert-failed-update');
    }
  });

  it('the record still names the deleted copy: re-created (negative control)', () => {
    const op = olderOp();
    expect(classifyFailedOp(op, { R0: record('rtbassoc-A', {}) }, [op])).toBe(
      'recreate-failed-replaced-deleted'
    );
  });

  it('a record of another type under the logical id is a warned skip', () => {
    const op = olderOp();
    const state = { R0: record('something-else', {}, 'AWS::EC2::Route') };
    expect(classifyFailedOp(op, state, [op])).toBe('skip-failed-mismatch');
  });

  it("a same-type record that is not the old copy re-created (a later deploy's) is a warned skip, no move", async () => {
    const op = olderOp();
    const later = record('rtbassoc-D', { SubnetId: 'subnet-1', RouteTableId: 'rtb-later' });
    expect(classifyFailedOp(op, { R0: later }, [op])).toBe('skip-failed-mismatch');
    const warn = silentLogger.warn as ReturnType<typeof vi.fn>;
    warn.mockClear();
    const update = vi.fn();
    const create = vi.fn();
    const moves = new Map();
    const state: Record<string, ResourceState> = { R0: later };
    const outcome = await replayFailedOperations([op], state, 'S', ctxWith({ update, create }), {
      revisionMoves: moves,
    });
    expect(outcome.failures).toBe(0);
    expect(update).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(state['R0']).toBe(later);
    expect(moves.size).toBe(0);
    const warned = warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toMatch(/Skipping failed UPDATE of R0 .* it recorded rtbassoc-A, which is not the resource state tracks/);
  });

  it('the old copy re-created with its dependencies moved is read as done and its move rebuilt', () => {
    const op = olderOp({
      previousState: {
        ...record('rtbassoc-A', { SubnetId: 'subnet-1', RouteTableId: 'rtb-old-0001' }),
        dependencies: ['Rtb'],
      },
    } as Partial<FailedOperation>);
    const recreated = {
      ...record('rtbassoc-C', { SubnetId: 'subnet-1', RouteTableId: 'rtb-new-0002' }),
      dependencies: ['Rtb'],
    };
    expect(classifyFailedOp(op, { R0: recreated }, [op])).toBe('skip-failed-mismatch');
    const moves = new Map([['Rtb', new Map([['rtb-old-0001', 'rtb-new-0002']])]]);
    expect(classifyFailedOp(op, { R0: recreated }, [op], moves)).toBe('skip-failed-noop');
  });

  it('the replay leaves the re-created copy and its record as they are', async () => {
    const update = vi.fn();
    const create = vi.fn();
    const op = olderOp();
    const live = record('rtbassoc-C', { SubnetId: 'subnet-1', RouteTableId: 'rtb-old' });
    const state: Record<string, ResourceState> = { R0: live };
    const outcome = await replayFailedOperations([op], state, 'S', ctxWith({ update, create }));
    expect(outcome.failures).toBe(0);
    expect(outcome.remainingFailedOps).toEqual([]);
    expect(update).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(state['R0']).toBe(live);
  });

  it('a force-revert records the id it updated in place, never the journaled one it differs from', async () => {
    // Defence in depth: whatever routes here, the record names the copy the
    // revert updated. A plain failed UPDATE (no replacement flag) over a record
    // that moved to `C`.
    const update = vi.fn().mockResolvedValue({ physicalId: 'rtbassoc-C', wasReplaced: false });
    const op = olderOp({ oldDeletedBeforeCreate: undefined });
    op.previousState!.attributes = { Id: 'rtbassoc-A' };
    const state: Record<string, ResourceState> = {
      R0: {
        ...record('rtbassoc-C', { SubnetId: 'subnet-1', RouteTableId: 'rtb-new' }),
        attributes: { Id: 'rtbassoc-C' },
      },
    };
    const outcome = await replayFailedOperations([op], state, 'S', ctxWith({ update }));
    expect(outcome.failures).toBe(0);
    expect(update).toHaveBeenCalledOnce();
    expect(update.mock.calls[0]![1]).toBe('rtbassoc-C');
    expect(state['R0']!.physicalId).toBe('rtbassoc-C');
    // The updated copy's attributes, never the deleted copy's.
    expect(state['R0']!.attributes).toEqual({ Id: 'rtbassoc-C' });
    expect(state['R0']!.properties).toEqual({ SubnetId: 'subnet-1', RouteTableId: 'rtb-old' });
  });
});
