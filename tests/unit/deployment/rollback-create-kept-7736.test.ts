/**
 * go-to-k/cdkd#7736 / #7747: a rolled-back CREATE is kept while a resource
 * whose revert failed in the same replay still uses it. Two kinds of reader:
 * one a re-run can revert (the op fails, the journal stays, #7736), and one
 * whose old record names a copy lost before the deploy (its revert can never
 * succeed: settled, the CREATE kept without a failure, #7747).
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  replayRollback,
  type CompletedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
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

const T = 'AWS::AppSync::Resolver';
const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  setLevel: vi.fn(),
  child: () => logger,
} as unknown as RollbackExecutorContext['logger'];
const rec = (physicalId: string, properties: Record<string, unknown>, dependencies: string[] = []): ResourceState =>
  ({ physicalId, resourceType: T, properties, attributes: {}, dependencies }) as ResourceState;

function run(readerPreviousDeps: string[]) {
  const del = vi.fn(() => Promise.resolve());
  const update = vi.fn(() =>
    Promise.reject(Object.assign(new Error('ValidationException: refused for good'), { name: 'ValidationException' }))
  );
  const ctx = {
    region: 'us-east-1',
    logger,
    providerRegistry: { getProviderFor: () => ({ provider: { delete: del, update, create: vi.fn() }, provisionedBy: 'sdk' }) },
  } as unknown as RollbackExecutorContext;
  const X = 'x-created-00000000001';
  const ops: CompletedOperation[] = [
    { logicalId: 'X', changeType: 'CREATE', resourceType: T, physicalId: X } as CompletedOperation,
    {
      logicalId: 'R',
      changeType: 'UPDATE',
      resourceType: T,
      physicalId: 'r-000000000000000001',
      previousState: rec('r-000000000000000001', { Ref: 'something-else-0001' }, readerPreviousDeps),
    } as CompletedOperation,
  ];
  const state: Record<string, ResourceState> = {
    X: rec(X, {}),
    R: rec('r-000000000000000001', { Ref: X }, ['X']),
  };
  return { ops, state, ctx, del, update };
}

describe('a rolled-back CREATE a reader still uses (#7736 / #7747)', () => {
  it('a reader whose revert failed (a re-run can revert it): the CREATE is kept and the op fails', async () => {
    const warn = logger.warn as ReturnType<typeof vi.fn>;
    warn.mockClear();
    const { ops, state, ctx, del, update } = run([]);
    const result = await replayRollback(ops, state, 'S', ctx, {});
    expect(update).toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
    expect(result.failures).toBeGreaterThanOrEqual(2);
    expect(state['X']).toBeDefined();
    expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(/Not deleting created X yet: R did not revert/);
  });

  it("a reader whose old record names a copy lost before the deploy: settled, the CREATE kept, no failure", async () => {
    const warn = logger.warn as ReturnType<typeof vi.fn>;
    warn.mockClear();
    const { ops, state, ctx, del, update } = run(['X']);
    const result = await replayRollback(ops, state, 'S', ctx, {});
    expect(update).not.toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
    expect(result.failures).toBe(0);
    expect(state['X']).toBeDefined();
    const warned = warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toMatch(/not reverting R: its previous configuration names X .*cdkd deploy/);
    expect(warned).toMatch(/keeping created X/);
  });
});
