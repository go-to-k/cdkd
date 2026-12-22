/**
 * go-to-k/cdkd#8841: the readers a kept credential copy holds provisionally are scanned only for a
 * copy with a create-only credential, so an ordinary rollback does no per-op scan of every op.
 */
import { describe, it, expect, vi } from 'vite-plus/test';

const scans = vi.hoisted(() => ({ count: 0 }));
vi.mock('../../../src/deployment/rollback-executor/plan.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/rollback-executor/plan.js')>();
  return {
    ...actual,
    revertReferences: (...args: Parameters<typeof actual.revertReferences>) => {
      scans.count++;
      return actual.revertReferences(...args);
    },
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

import {
  replayRollback,
  type CompletedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';

describe('an ordinary rollback scans no unreverted readers (#8841)', () => {
  it('rolling back N independent CREATEs reads each op a bounded number of times', async () => {
    const n = 40;
    const ops: CompletedOperation[] = Array.from({ length: n }, (_, i) => ({
      logicalId: `Q${i}`,
      changeType: 'CREATE',
      resourceType: 'AWS::SQS::Queue',
      physicalId: `q${i}`,
      properties: {},
    }));
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => logger };
    const provider = { delete: vi.fn().mockResolvedValue(undefined) };
    const ctx = {
      region: 'us-east-1',
      logger,
      providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) },
    } as unknown as RollbackExecutorContext;
    const before = scans.count;
    const state = Object.fromEntries(
      ops.map((op) => [
        op.logicalId,
        { physicalId: op.physicalId!, resourceType: op.resourceType, properties: {}, attributes: {}, dependencies: [] },
      ])
    );
    await replayRollback(ops, state, 'S', ctx);
    expect(provider.delete).toHaveBeenCalledTimes(n);
    // A per-delete scan of every op would read n * (n - 1) times.
    expect(scans.count - before).toBeLessThan(n * 4);
  });

  it('reversing N replacements of a type with no credential scans no unreverted readers', async () => {
    const n = 30;
    const ops: CompletedOperation[] = Array.from({ length: n }, (_, i) => ({
      logicalId: `Q${i}`,
      changeType: 'UPDATE',
      resourceType: 'AWS::SQS::Queue',
      provisionedBy: 'sdk',
      physicalId: `new${i}`,
      wasReplaced: true,
      previousState: {
        physicalId: `old${i}`,
        resourceType: 'AWS::SQS::Queue',
        provisionedBy: 'sdk',
        properties: {},
        attributes: {},
        dependencies: [],
      },
    }) as CompletedOperation);
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => logger };
    const provider = {
      create: vi.fn(async (id: string) => ({ physicalId: `old${id.slice(1)}`, attributes: {} })),
      delete: vi.fn().mockResolvedValue(undefined),
      readCurrentState: vi.fn().mockResolvedValue(undefined),
    };
    const ctx = {
      region: 'us-east-1',
      logger,
      providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) },
    } as unknown as RollbackExecutorContext;
    const state = Object.fromEntries(
      ops.map((op) => [
        op.logicalId,
        { physicalId: op.physicalId!, resourceType: op.resourceType, provisionedBy: 'sdk' as const, properties: {}, attributes: {}, dependencies: [] },
      ])
    );
    const before = scans.count;
    await replayRollback(ops, state, 'S', ctx);
    expect(provider.create).toHaveBeenCalledTimes(n);
    expect(scans.count - before).toBeLessThan(n * 4);
  });
});
