/**
 * go-to-k/cdkd#7725 final review: a late failed-op re-create waits for its
 * producer's reversal to RUN, not to start. A split reversal's `recreate`
 * part may decline to run ahead (`renamedReverseReplacement` false: the old id
 * is still held) and hand the whole reversal to its `delete-new` step; the
 * late re-create must not run in between, before the producer's old copy
 * exists. The plan's steps and that check are stubbed to force the shape.
 */
import { describe, it, expect, vi } from 'vite-plus/test';

vi.mock('../../../src/deployment/rollback-executor/plan.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/rollback-executor/plan.js')>();
  return {
    ...actual,
    replaySteps: vi.fn((ops: Array<{ logicalId: string }>) => {
      const p = ops.find((o) => o.logicalId === 'P')!;
      const x = ops.find((o) => o.logicalId === 'X')!;
      return [
        { op: p, part: 'recreate' },
        { op: x, part: 'all' },
        { op: p, part: 'delete-new' },
      ];
    }),
    renamedReverseReplacement: vi.fn(() => false),
  };
});

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const { replayRollback } = await import('../../../src/deployment/rollback-executor.js');
type Ctx = import('../../../src/deployment/rollback-executor.js').RollbackExecutorContext;
type Completed = import('../../../src/deployment/rollback-executor.js').CompletedOperation;
type Failed = import('../../../src/deployment/rollback-executor.js').FailedOperation;
type Rec = import('../../../src/types/state.js').ResourceState;

const T = 'AWS::AppSync::Resolver';
const silentLogger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  setLevel: vi.fn(),
  child: () => silentLogger,
} as unknown as Ctx['logger'];
const rec = (physicalId: string, properties: Record<string, unknown>, dependencies: string[] = []): Rec =>
  ({ physicalId, resourceType: T, properties, attributes: {}, dependencies }) as Rec;

describe("a late re-create waits for its producer's reversal to run (#7725 final review)", () => {
  it("a split reversal deferred to its delete-new step runs before the late re-create", async () => {
    const calls: string[] = [];
    const provider = {
      create: vi.fn((logicalId: string) => {
        calls.push(`create ${logicalId}`);
        return Promise.resolve({ physicalId: `${logicalId.toLowerCase()}-re-000000000001`, attributes: {} });
      }),
      delete: vi.fn((logicalId: string) => {
        calls.push(`delete ${logicalId}`);
        return Promise.resolve();
      }),
      update: vi.fn((logicalId: string, physicalId: string) => {
        calls.push(`update ${logicalId}`);
        return Promise.resolve({ physicalId, wasReplaced: false });
      }),
    };
    const ctx = {
      region: 'us-east-1',
      logger: silentLogger,
      providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) },
    } as unknown as Ctx;
    const ops: Completed[] = [
      {
        logicalId: 'P',
        changeType: 'UPDATE',
        resourceType: T,
        physicalId: 'p-new-0000000000001',
        previousState: rec('p-old-0000000000001', { Name: 'old' }),
      } as Completed,
      {
        logicalId: 'X',
        changeType: 'UPDATE',
        resourceType: T,
        physicalId: 'x-000000000000001',
        previousState: rec('x-000000000000001', { V: 1 }),
      } as Completed,
    ];
    const state: Record<string, Rec> = {
      P: rec('p-new-0000000000001', { Name: 'new' }),
      X: rec('x-000000000000001', { V: 2 }),
      C: rec('c-old-0000000000001', { Ref: 'p-old-0000000000001' }, ['P']),
    };
    const failedC = {
      logicalId: 'C',
      changeType: 'UPDATE',
      resourceType: T,
      physicalId: 'c-old-0000000000001',
      oldDeletedBeforeCreate: true,
      previousState: rec('c-old-0000000000001', { Ref: 'p-old-0000000000001' }, ['P']),
    } as unknown as Failed;
    const run = vi.fn(() => {
      calls.push('late C');
      return Promise.resolve({ interrupted: false, movedUpstreams: [], reverted: [] });
    });
    await replayRollback(ops, state, 'S', ctx, { lateFailedOps: { ops: [failedC], run } });
    expect(run).toHaveBeenCalledOnce();
    expect(calls.indexOf('late C')).toBeGreaterThan(calls.indexOf('create P'));
    expect(calls.indexOf('create P')).toBeGreaterThanOrEqual(0);
  });
});
