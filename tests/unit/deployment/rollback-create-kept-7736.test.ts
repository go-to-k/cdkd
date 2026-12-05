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
import { ProvisioningError } from '../../../src/utils/error-handler.js';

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

function run(
  readerPrevious: Record<string, unknown>,
  readerCurrent: Record<string, unknown>,
  revert: 'refused' | 'ok',
  extra: Record<string, ResourceState> = {}
) {
  const del = vi.fn(() => Promise.resolve());
  const update = vi.fn(() =>
    revert === 'ok'
      ? Promise.resolve({ physicalId: 'r-000000000000000001', wasReplaced: false })
      : Promise.reject(
          // As an SDK provider throws it: AWS's error wrapped.
          new ProvisioningError(
            'Failed to update R',
            T,
            'R',
            'r-000000000000000001',
            Object.assign(new Error('Invalid request: the referenced resource x-lost-0000000001 was not found'), {
              name: 'InvalidRequestException',
            })
          )
        )
  );
  const ctx = {
    region: 'us-east-1',
    logger,
    providerRegistry: { getProviderFor: () => ({ provider: { delete: del, update, create: vi.fn() }, provisionedBy: 'sdk' }) },
  } as unknown as RollbackExecutorContext;
  const ops: CompletedOperation[] = [
    { logicalId: 'X', changeType: 'CREATE', resourceType: T, physicalId: X } as CompletedOperation,
    {
      logicalId: 'R',
      changeType: 'UPDATE',
      resourceType: T,
      physicalId: 'r-000000000000000001',
      previousState: rec('r-000000000000000001', readerPrevious, ['X']),
    } as CompletedOperation,
  ];
  const state: Record<string, ResourceState> = {
    X: rec(X, {}),
    R: rec('r-000000000000000001', readerCurrent, ['X']),
    ...extra,
  };
  return { ops, state, ctx, del, update };
}

const X = 'x-created-00000000001';
const warned = (): string => (logger.warn as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0])).join('\n');

describe('a rolled-back CREATE a reader still uses (#7736 / #7747)', () => {
  it('a reader whose revert a re-run can fix (its old id is still held): the CREATE is kept and the op fails', async () => {
    (logger.warn as ReturnType<typeof vi.fn>).mockClear();
    const { ops, state, ctx, del, update } = run({ Ref: 'y-held-00000000001' }, { Ref: X }, 'refused', {
      Y: rec('y-held-00000000001', {}),
    });
    const result = await replayRollback(ops, state, 'S', ctx, {});
    expect(update).toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
    expect(result.failures).toBeGreaterThanOrEqual(2);
    expect(state['X']).toBeDefined();
    expect(warned()).toMatch(/Not deleting created X yet: R did not revert/);
  });

  it('a reader whose old record names a copy lost before the deploy: tried, refused, settled; the CREATE kept, no failure', async () => {
    (logger.warn as ReturnType<typeof vi.fn>).mockClear();
    const { ops, state, ctx, del, update } = run({ Ref: 'x-lost-0000000001' }, { Ref: X }, 'refused');
    const recordEvent = vi.fn();
    ctx.recordEvent = recordEvent;
    const result = await replayRollback(ops, state, 'S', ctx, {});
    expect(recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'ROLLBACK_RESOURCE_SKIPPED',
        logicalId: 'R',
        reason: expect.stringMatching(/names a resource copy lost before this deploy, which AWS refuses/),
      })
    );
    expect(update).toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
    expect(result.failures).toBe(0);
    expect(state['X']).toBeDefined();
    expect(warned()).toMatch(/not reverting R: its previous configuration names a copy of X lost before this deploy.*cdkd deploy/);
    expect(warned()).toMatch(/keeping created X .*lost before this deploy/);
  });

  // The review's probe: reverts that SUCCEED are never settled, whatever the
  // dependency edge says.
  for (const [name, previous, current] of [
    ['a conditional reference (Fn::If ... NoValue) to the created resource', { Name: 'r', KmsKey: { Ref: 'AWS::NoValue' } }, { Name: 'r', KmsKey: X }],
    ['a DependsOn-only edge', { Name: 'r' }, { Name: 'r2' }],
    ['a fixed-name producer', { Target: 'fixed-name-target' }, { Target: 'fixed-name-target', V: 2 }],
  ] as const) {
    it(`${name}: the revert is sent, succeeds, and nothing is settled`, async () => {
      (logger.warn as ReturnType<typeof vi.fn>).mockClear();
      const { ops, state, ctx, update } = run(previous, current, 'ok');
      const result = await replayRollback(ops, state, 'S', ctx, {});
      expect(update).toHaveBeenCalled();
      expect(result.failures).toBe(0);
      expect(result.skipped).toBe(0);
      expect(warned()).not.toMatch(/not reverting R/);
    });
  }
});
