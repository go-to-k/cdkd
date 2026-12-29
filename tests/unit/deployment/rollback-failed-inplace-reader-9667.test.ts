/**
 * go-to-k/cdkd#9667 (open), pinned so #9651 does not widen it: a failed in-place UPDATE whose write
 * AWS accepted reads a resource the same deploy created; `cdkd rollback` without --revert-failed
 * leaves the update as AWS took it, and the created resource is deleted under it. This is main's
 * verdict too; when #9667 is fixed this test flips.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  replayRollback,
  type CompletedOperation,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { segmentCleanupOptions } from '../../../src/deployment/rollback-executor/replay-moved-id-cleanup.js';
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

const SSM = 'AWS::SSM::Parameter';
const rec = (physicalId: string, properties: Record<string, unknown>, dependencies: string[] = []): ResourceState => ({
  physicalId,
  resourceType: SSM,
  properties,
  attributes: {},
  dependencies,
  provisionedBy: 'sdk',
});

describe('a failed in-place UPDATE left as AWS took it (#9667, pre-existing)', () => {
  it('the created resource its accepted write reads is deleted, as on main', async () => {
    const calls: string[] = [];
    const provider = {
      delete: vi.fn(async (logicalId: string, physicalId: string) => void calls.push(`delete ${logicalId} ${physicalId}`)),
    };
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), setLevel: vi.fn(), child: () => logger };
    const ctx = {
      region: 'us-east-1',
      logger,
      providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) },
      recordEvent: vi.fn(),
    } as unknown as RollbackExecutorContext;
    const failed = {
      logicalId: 'X',
      changeType: 'UPDATE',
      resourceType: SSM,
      provisionedBy: 'sdk',
      physicalId: 'x-1',
      previousState: rec('x-1', { Value: 'old' }),
      attemptedProperties: { Value: 't-1' },
      acceptedWrite: true,
      reads: ['T'],
    } as FailedOperation;
    const created: CompletedOperation = { logicalId: 'T', changeType: 'CREATE', resourceType: SSM, provisionedBy: 'sdk', physicalId: 't-1', properties: {} };
    const state: Record<string, ResourceState> = { X: rec('x-1', { Value: 'old' }), T: rec('t-1', {}) };
    await replayRollback([created], state, 'S', ctx, {
      ...segmentCleanupOptions(true, {}, undefined, { failedOperations: [failed] }),
      failedOperations: [failed],
    });
    expect(calls).toEqual(['delete T t-1']);
  });
});
