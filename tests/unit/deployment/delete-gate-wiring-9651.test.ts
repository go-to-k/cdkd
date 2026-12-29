/**
 * go-to-k/cdkd#9651: every rollback delete reaches the gate with the run's own left-live registry,
 * the array every segment's queue shares, never an empty or fresh one. Each kind is driven through
 * the real replay; a site handed `EMPTY_DELETE_REGISTRY` or a new queue fails here.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  replayFailedOperations,
  replayRollback,
  type CompletedOperation,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import {
  leftLiveReadersOf,
  segmentCleanupOptions,
} from '../../../src/deployment/rollback-executor/replay-moved-id-cleanup.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { markCreatedBeforeFailure } from '../../../src/provisioning/auxiliary-failure.js';

const seen = vi.hoisted(() => ({
  calls: [] as Array<{ kind: string; site: string; registry: unknown }>,
}));

vi.mock('../../../src/deployment/rollback-executor/delete-gate.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/deployment/rollback-executor/delete-gate.js')>();
  const record = (req: Parameters<typeof actual.gatedDeleteSend>[0]): void => {
    const site =
      (new Error().stack ?? '')
        .split('\n')
        .map((line) => /rollback-executor\/([\w/-]+\.ts)/.exec(line)?.[1])
        .find((file) => file !== undefined && file !== 'delete-gate.ts') ?? '?';
    seen.calls.push({ kind: req.target.kind, site, registry: req.registry.leftLiveReaders });
  };
  return {
    ...actual,
    gatedDeleteSend: (req: Parameters<typeof actual.gatedDeleteSend>[0]) => {
      record(req);
      return actual.gatedDeleteSend(req);
    },
    sendGatedDelete: (req: Parameters<typeof actual.sendGatedDelete>[0]) => {
      record(req);
      return actual.sendGatedDelete(req);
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

const SSM = 'AWS::SSM::Parameter';
const CR = 'Custom::Thing';
const TOKEN = 'arn:aws:lambda:us-east-1:123456789012:function:handler';
const rec = (physicalId: string, properties: Record<string, unknown>, extra: Partial<ResourceState> = {}): ResourceState => ({
  physicalId,
  resourceType: SSM,
  properties,
  attributes: {},
  dependencies: [],
  provisionedBy: 'sdk',
  ...extra,
});
const replaced = (logicalId: string, extra: Partial<CompletedOperation> = {}): CompletedOperation => ({
  logicalId,
  changeType: 'UPDATE',
  resourceType: SSM,
  provisionedBy: 'sdk',
  physicalId: `${logicalId.toLowerCase()}-new`,
  properties: { Type: 'String', Value: 'b' },
  previousState: rec(`${logicalId.toLowerCase()}-old`, { Type: 'String', Value: 'a' }),
  previousResourceType: SSM,
  oldResourceRetained: false,
  oldDeletedBeforeCreate: false,
  wasReplaced: true,
  ...extra,
});

describe('every gated delete gets the run registry (#9651)', () => {
  let ctx: RollbackExecutorContext;
  beforeEach(() => {
    seen.calls.length = 0;
    const provider = {
      create: vi.fn(async (logicalId: string, type: string) => {
        if (logicalId === 'Made') throw markCreatedBeforeFailure(new Error('ThrottlingException'), 'Made', type, 'made-1');
        return { physicalId: `${logicalId.toLowerCase()}-old`, attributes: {} };
      }),
      update: vi.fn(async (logicalId: string, physicalId: string) =>
        logicalId === 'Res'
          ? { physicalId: 'name-1', wasReplaced: true, oldPhysicalIdLeftForCleanup: true }
          : { physicalId, wasReplaced: false }
      ),
      delete: vi.fn(async () => undefined),
      readCurrentState: vi.fn(async (physicalId: string) => ({ physicalId })),
    };
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), setLevel: vi.fn(), child: () => logger } as unknown as RollbackExecutorContext['logger'];
    ctx = {
      region: 'us-east-1',
      logger,
      providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) } as unknown as RollbackExecutorContext['providerRegistry'],
      recordEvent: vi.fn(),
    };
  });

  it('reaches every kind, each with the shared array', async () => {
    const host: Pick<StackState, 'supersededResources'> = {};
    const completed: CompletedOperation[] = [
      replaced('After'),
      replaced('First', { oldDeletedBeforeCreate: true }),
      replaced('Readopt', { oldResourceRetained: true }),
      replaced('Made', { oldDeletedBeforeCreate: true }),
      {
        logicalId: 'Created',
        changeType: 'CREATE',
        resourceType: SSM,
        provisionedBy: 'sdk',
        physicalId: 'created-1',
        properties: { Type: 'String', Value: 'v' },
      },
      {
        logicalId: 'Res',
        changeType: 'UPDATE',
        resourceType: CR,
        provisionedBy: 'sdk',
        physicalId: 'name-2',
        properties: { ServiceToken: TOKEN, Name: 'name-2' },
        previousState: rec('name-1', { ServiceToken: TOKEN, Name: 'name-1' }, { resourceType: CR }),
        previousResourceType: CR,
        oldResourceRetained: false,
        oldDeletedBeforeCreate: false,
        wasReplaced: true,
        oldPhysicalIdLeftForCleanup: true,
      },
    ];
    const state: Record<string, ResourceState> = {
      After: rec('after-new', { Type: 'String', Value: 'b' }),
      First: rec('first-new', { Type: 'String', Value: 'b' }),
      Readopt: rec('readopt-new', { Type: 'String', Value: 'b' }),
      Made: rec('made-new', { Type: 'String', Value: 'b' }),
      Created: rec('created-1', { Type: 'String', Value: 'v' }),
      Res: rec('name-2', { ServiceToken: TOKEN, Name: 'name-2' }, { resourceType: CR }),
    };
    await replayRollback(completed, state, 'S', ctx, segmentCleanupOptions(true, host)).catch(() => undefined);
    const failed: FailedOperation = {
      logicalId: 'Partial',
      changeType: 'CREATE',
      resourceType: 'AWS::SQS::Queue',
      provisionedBy: 'sdk',
      physicalId: 'partial-1',
      physicalIdRecoveredFromError: true,
      attemptedProperties: {},
    };
    await replayFailedOperations([failed], state, 'S', ctx, segmentCleanupOptions(true, host));
    const kinds = [...new Set(seen.calls.map((c) => c.kind))].sort();
    expect(kinds).toEqual(['created', 'failed-create', 'moved-off', 'new-copy', 'readopt', 'recreate-leftover']);
    expect([...new Set(seen.calls.map((c) => c.site))].sort()).toEqual([
      'replay-failed.ts',
      'replay-moved-id-cleanup.ts',
      'replay-orphan-delete.ts',
      'replay-reverse-replacement/failures.ts',
      'replay-reverse-replacement/finish.ts',
      'replay-reverse-replacement/recreate.ts',
      'replay-revert.ts',
    ]);
    const shared = leftLiveReadersOf(host);
    expect(seen.calls.filter((c) => c.registry !== shared)).toEqual([]);
  });
});
