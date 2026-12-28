/**
 * go-to-k/cdkd#9515: an id the moved-id cleanup keeps only because a failed op's attempt may have
 * written it (a needless keep once the rollback reverted that op) is listed in
 * `supersededResources`, the warning says the next `cdkd deploy` deletes it and nothing is needed,
 * and the next deploy, even one with no change, sends it the Delete.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('./_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);
const printed = vi.hoisted(() => ({ warn: [] as string[] }));
vi.mock('../../../src/utils/logger.js', () => {
  const fns: Record<string, unknown> = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn((m: unknown) => printed.warn.push(String(m))),
    error: vi.fn(),
  };
  fns['child'] = () => fns;
  return { getLogger: () => fns };
});
vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  IntrinsicFunctionResolver: vi.fn(() => ({
    getPhysicalIdFallbackCount: vi.fn().mockReturnValue(0),
    resetPhysicalIdFallbackCount: vi.fn(),
    resolve: vi.fn().mockImplementation((props: unknown) => Promise.resolve(props)),
    resolveParameters: vi.fn().mockResolvedValue({}),
    evaluateConditions: vi.fn().mockResolvedValue({}),
  })),
}));
vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));
vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import {
  replayFailedOperations,
  replayRollback,
  type CompletedOperation,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { segmentCleanupOptions } from '../../../src/deployment/rollback-executor/replay-moved-id-cleanup.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState, StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';
import { getLogger } from '../../../src/utils/logger.js';

const CR = 'Custom::Thing';
const SSM = 'AWS::SSM::Parameter';
const TOKEN = 'arn:aws:lambda:us-east-1:123456789012:function:handler';

const record = (physicalId: string, properties: Record<string, unknown>, extra: Partial<ResourceState> = {}): ResourceState => ({
  physicalId,
  resourceType: CR,
  properties,
  attributes: {},
  dependencies: [],
  provisionedBy: 'sdk',
  ...extra,
});
const ssm = (value: string): ResourceState =>
  record('/app/m', { Type: 'String', Value: value }, { resourceType: SSM, dependencies: ['Res'] });

describe('a needlessly kept moved-off id reaches the next deploy (#9515)', () => {
  const calls: string[] = [];
  const provider = {
    create: vi.fn(),
    update: vi.fn(async (logicalId: string, physicalId: string) => {
      calls.push(`update ${logicalId} ${physicalId}`);
      return logicalId === 'Res'
        ? { physicalId: 'name-1', wasReplaced: true, oldPhysicalIdLeftForCleanup: true }
        : { physicalId, wasReplaced: false };
    }),
    delete: vi.fn(async (logicalId: string, physicalId: string) => {
      calls.push(`delete ${logicalId} ${physicalId}`);
    }),
    getAttribute: vi.fn(),
  };

  beforeEach(() => {
    calls.length = 0;
    printed.warn.length = 0;
  });

  it('keeps it with the reason, lists it, and the next no-change deploy deletes it', async () => {
    const state: Record<string, ResourceState> = {
      Res: record('name-2', { ServiceToken: TOKEN, Name: 'name-2' }),
      M: ssm('name-1'),
    };
    const failed: FailedOperation = {
      logicalId: 'M',
      changeType: 'UPDATE',
      resourceType: SSM,
      provisionedBy: 'sdk',
      physicalId: '/app/m',
      previousState: ssm('name-1'),
      attemptedProperties: { Type: 'String', Value: 'name-2' },
      acceptedWrite: true,
    };
    const moved: CompletedOperation = {
      logicalId: 'Res',
      changeType: 'UPDATE',
      resourceType: CR,
      provisionedBy: 'sdk',
      physicalId: 'name-2',
      properties: { ServiceToken: TOKEN, Name: 'name-2' },
      previousState: record('name-1', { ServiceToken: TOKEN, Name: 'name-1' }),
      previousResourceType: CR,
      oldResourceRetained: false,
      oldDeletedBeforeCreate: false,
      wasReplaced: true,
      oldPhysicalIdLeftForCleanup: true,
    };
    const ctx: RollbackExecutorContext = {
      region: 'us-east-1',
      logger: getLogger(),
      providerRegistry: {
        getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
      } as unknown as RollbackExecutorContext['providerRegistry'],
    };
    const host: Pick<StackState, 'supersededResources'> = {};
    const cleanup = segmentCleanupOptions(true, host, undefined, { failedOperations: [failed] });
    await replayFailedOperations([failed], state, 'MyStack', ctx, cleanup);
    await replayRollback([moved], state, 'MyStack', ctx, cleanup);
    expect(calls).toContain('update M /app/m');
    expect(calls).not.toContain('delete Res name-2');
    const kept = printed.warn.find((l) => l.includes('moved off (name-2) is not sent a Delete'));
    expect(kept).toContain('the failed operation of M may have written it into AWS');
    expect(kept).toContain('the next `cdkd deploy` of this stack retries the delete');
    expect(kept).toContain('no action is needed');
    expect(host.supersededResources?.map((e) => [e.logicalId, e.state.physicalId])).toEqual([
      ['Res', 'name-2'],
    ]);

    // The next deploy of the same template: nothing changes, the listed id gets its Delete.
    const saved: StackState = {
      version: STATE_SCHEMA_VERSION_CURRENT,
      region: 'us-east-1',
      stackName: 'MyStack',
      resources: state,
      supersededResources: host.supersededResources,
      outputs: {},
      lastModified: 0,
    };
    const saveState = vi.fn().mockResolvedValue('etag-new');
    const noChange = (logicalId: string, resourceType: string, props: Record<string, unknown>): ResourceChange => ({
      logicalId,
      changeType: 'NO_CHANGE',
      resourceType,
      currentProperties: props,
      desiredProperties: props,
    });
    const engine = new DeployEngine(
      {
        getState: vi.fn().mockResolvedValue({ state: saved, etag: 'etag-old' }),
        saveState,
        loadRollbackJournal: vi.fn().mockResolvedValue(null),
        purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
        rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
        warmConnections: vi.fn().mockResolvedValue(undefined),
        deleteRollbackJournal: vi.fn().mockResolvedValue(true),
      } as never,
      {
        acquireLockWithRetry: vi.fn().mockResolvedValue(true),
        listRetiringExports: vi.fn(async () => undefined),
        releaseLock: vi.fn().mockResolvedValue(undefined),
      } as never,
      {
        buildGraph: vi.fn().mockReturnValue({}),
        getExecutionLevels: vi.fn().mockReturnValue([]),
        getDirectDependencies: vi.fn().mockReturnValue([]),
      } as never,
      {
        calculateDiff: vi.fn().mockResolvedValue(
          new Map<string, ResourceChange>([
            ['Res', noChange('Res', CR, state['Res']!.properties)],
            ['M', noChange('M', SSM, state['M']!.properties)],
          ])
        ),
        hasChanges: vi.fn().mockReturnValue(false),
        filterByType: vi
          .fn()
          .mockImplementation((changes: Map<string, ResourceChange>, type: string) =>
            [...changes.values()].filter((c) => c.changeType === type)
          ),
      } as never,
      {
        getProvider: vi.fn().mockReturnValue(provider),
        getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' }),
        getRegisteredTypes: vi.fn().mockReturnValue([]),
        validateResourceTypes: vi.fn(),
        validateResourceProperties: vi.fn(),
        ccRouteUnavailableReason: vi.fn().mockReturnValue(undefined),
      } as never,
      {} as never,
      'us-east-1',
      {
        updateForStack: vi.fn().mockResolvedValue(undefined),
        prefetch: vi.fn().mockResolvedValue(undefined),
        lookup: vi.fn().mockResolvedValue(null),
        loadCount: 1,
        patchEntry: vi.fn().mockResolvedValue(undefined),
      } as never
    );
    const template = {
      Resources: {
        Res: { Type: CR, Properties: { ServiceToken: TOKEN, Name: 'name-1' } },
        M: { Type: SSM, Properties: { Type: 'String', Value: 'name-1' } },
      },
    } as unknown as CloudFormationTemplate;
    await engine.deploy('MyStack', template);
    expect(calls).toContain('delete Res name-2');
    const last = saveState.mock.calls.at(-1)?.[2] as StackState | undefined;
    expect(last?.supersededResources ?? []).toEqual([]);
  });
});
