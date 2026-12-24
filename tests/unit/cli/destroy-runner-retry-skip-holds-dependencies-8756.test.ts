import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { LockManager } from '../../../src/state/lock-manager.js';
import type { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import type { AwsClients } from '../../../src/utils/aws-clients.js';
import type { DeploymentEvent } from '../../../src/types/deployment-events.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

// go-to-k/cdkd#8756 (recurrence of #5670): a custom resource whose Delete
// handler answered FAILED was skipped with its record kept, but the same
// destroy deleted its provider Lambda function, role and policy, so the
// re-run found the function gone and could never send the Delete again. A
// skip whose outcome carries `retryNeedsDependencies` now holds every resource
// the skipped one transitively depends on, as a failed delete does; a skip
// without it holds nothing.

const infoSpy = vi.hoisted(() => vi.fn());
const warnSpy = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: infoSpy,
    warn: warnSpy,
    error: vi.fn(),
    child: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  }),
}));
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(),
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(),
  setAwsClients: vi.fn(),
  getAwsClients: vi.fn(),
}));
vi.mock('../../../src/utils/live-renderer.js', () => ({
  getLiveRenderer: () => ({
    start: vi.fn(),
    stop: vi.fn(),
    addTask: vi.fn(),
    removeTask: vi.fn(),
    updateTaskLabel: vi.fn(),
    printAbove: (write: () => void) => write(),
  }),
}));

import { runDestroyForStack } from '../../../src/cli/commands/destroy-runner.js';
import {
  getCurrentNestedStackContext,
  withNestedStackContext,
  type NestedStackProviderContext,
} from '../../../src/provisioning/nested-stack-context.js';
import { TemplateParser } from '../../../src/analyzer/template-parser.js';
import {
  CR_BACKING_LAMBDA_GONE_SKIP_REASON,
  CR_DELETE_HANDLER_FAILED_SKIP_REASON,
} from '../../../src/provisioning/providers/custom-resource-provider.js';

const REGION = 'us-east-1';
const CR = 'Put7F243C37';
const FN = 'AWS679f53fac002430cb0da5b7982bd22872D164C4C';
const ROLE = 'AWS679f53fac002430cb0da5b7982bd2287ServiceRoleC1EA0FF2';
const POLICY = 'PutCustomResourcePolicyB6B0C1E5';
const QUEUE = 'Queue4A7E3555';

/**
 * The shape `cr.AwsCustomResource` synthesizes (the integ fixture's app):
 * ServiceToken is a GetAtt on the singleton provider function, the custom
 * resource DependsOn its policy, and the function depends on its role.
 */
const TEMPLATE: CloudFormationTemplate = {
  Resources: {
    [ROLE]: { Type: 'AWS::IAM::Role', Properties: {} },
    [FN]: {
      Type: 'AWS::Lambda::Function',
      Properties: { Role: { 'Fn::GetAtt': [ROLE, 'Arn'] } },
      DependsOn: [ROLE],
    },
    [POLICY]: {
      Type: 'AWS::IAM::Policy',
      Properties: { PolicyDocument: {}, PolicyName: 'p', Roles: [{ Ref: ROLE }] },
    },
    [CR]: {
      Type: 'Custom::AWS',
      Properties: { ServiceToken: { 'Fn::GetAtt': [FN, 'Arn'] } },
      DependsOn: [POLICY],
    },
    [QUEUE]: { Type: 'AWS::SQS::Queue', Properties: {} },
  },
};

/** The records a deploy writes: `dependencies` derived from the template, as `withTemplateDependencies` does. */
function crStackState(): StackState {
  const parser = new TemplateParser();
  const resources: Record<string, ResourceState> = {};
  for (const [id, resource] of Object.entries(TEMPLATE.Resources ?? {})) {
    resources[id] = {
      physicalId: `${id}-phys`,
      resourceType: resource.Type,
      // As state records them: resolved, so ServiceToken names no logical id.
      properties: resource.Type === 'Custom::AWS' ? { ServiceToken: 'arn:aws:lambda:x' } : {},
      attributes: {},
      dependencies: parser.resourceDependencies(TEMPLATE, resource),
    };
  }
  lastMadeState = {
    version: 8,
    stackName: 'TestStack',
    region: REGION,
    resources,
    outputs: {},
    lastModified: 1,
  };
  return lastMadeState;
}

let lastMadeState: StackState | undefined;

describe('runDestroyForStack holds what a retried skip depends on (#8756)', () => {
  const mockSaveState = vi.fn();
  const mockDeleteState = vi.fn();
  const mockProviderDelete = vi.fn();
  const recorded: DeploymentEvent[] = [];

  function makeCtx() {
    return {
      stateBackend: {
        saveState: mockSaveState,
        loadCreateTokenLedger: vi.fn(async () => null),
        deleteState: mockDeleteState,
        getState: vi.fn(async () => (lastMadeState ? { state: lastMadeState, etag: 'e' } : null)),
        listStacks: vi.fn().mockResolvedValue([]),
      } as unknown as S3StateBackend,
      lockManager: {
        acquireLock: vi.fn().mockResolvedValue(true),
        releaseLock: vi.fn(),
      } as unknown as LockManager,
      providerRegistry: {
        getProviderFor: () => ({
          provider: { delete: mockProviderDelete, disableOuterRetry: true },
        }),
      } as unknown as ProviderRegistry,
      baseAwsClients: {} as AwsClients,
      baseRegion: REGION,
      stateBucket: 'test-bucket',
      exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) } as never,
      skipConfirmation: true,
      stackDestroy: true,
      eventRecorder: {
        record: (event: DeploymentEvent) => {
          recorded.push(event);
        },
        finalize: vi.fn(),
      },
    };
  }

  // eslint-disable-next-line no-control-regex
  const stripAnsi = (s: string): string => s.replace(/\u001b\[[0-9;]*m/g, '');
  const text = (spy: typeof infoSpy): string =>
    spy.mock.calls.map((c) => stripAnsi(String(c[0]))).join('\n');
  const deleteAttempts = (): string[] => mockProviderDelete.mock.calls.map((c) => String(c[0]));
  const lastSavedIds = (): string[] =>
    Object.keys((mockSaveState.mock.calls.at(-1)![2] as StackState).resources).sort();

  beforeEach(() => {
    mockSaveState.mockReset().mockResolvedValue('"etag"');
    mockDeleteState.mockReset().mockResolvedValue(undefined);
    mockProviderDelete.mockReset();
    infoSpy.mockReset();
    warnSpy.mockReset();
    recorded.length = 0;
  });

  it('records the edges the hold walks: CR -> function, CR -> policy, function / policy -> role', () => {
    const deps = crStackState().resources;
    expect(deps[CR]!.dependencies).toEqual(expect.arrayContaining([FN, POLICY]));
    expect(deps[FN]!.dependencies).toEqual([ROLE]);
    expect(deps[POLICY]!.dependencies).toEqual([ROLE]);
  });

  it('a handler-FAILED skip keeps the provider function, its role and the policy, and still deletes the queue', async () => {
    mockProviderDelete.mockImplementation(async (logicalId: string) =>
      logicalId === CR
        ? {
            outcome: 'skipped',
            reason: CR_DELETE_HANDLER_FAILED_SKIP_REASON,
            retryNeedsDependencies: true,
          }
        : undefined
    );

    const result = await runDestroyForStack('TestStack', crStackState(), makeCtx());

    // The bug: all three were deleted in the same run.
    expect(deleteAttempts()).not.toContain(FN);
    expect(deleteAttempts()).not.toContain(ROLE);
    expect(deleteAttempts()).not.toContain(POLICY);
    expect(deleteAttempts().sort()).toEqual([CR, QUEUE].sort());
    expect(result.skippedCount).toBe(1);
    expect(result.retrySkippedCount).toBe(1);
    expect(result.blockedCount).toBe(3);
    expect(result.deletedCount).toBe(1);
    expect(result.errorCount).toBe(0);
    expect(mockDeleteState).not.toHaveBeenCalled();
    expect(lastSavedIds()).toEqual([CR, FN, POLICY, ROLE].sort());

    const info = text(infoSpy);
    for (const id of [FN, ROLE, POLICY]) {
      expect(info).toContain(`${id} (`);
      expect(info).toContain(`not deleted (${CR} depends on it and a re-run retries its delete)`);
    }
    const blockedEvents = recorded.filter(
      (e) => e.eventType === 'RESOURCE_SKIPPED' && e.logicalId !== CR
    );
    expect(blockedEvents.map((e) => e.logicalId).sort()).toEqual([FN, POLICY, ROLE].sort());

    const warn = text(warnSpy);
    expect(warn).toMatch(
      /3 resource\(s\) not deleted because a resource that depends on them was not deleted \(its delete failed, or a re-run retries it\)/
    );
    // The whole-stack drop would orphan the three held records: not offered.
    expect(warn).not.toMatch(/Drop the record with: cdkd state orphan/);
    expect(warn).toContain(
      "Do not drop the whole record of a stack that keeps blocked resources — this stack's (3 blocked resource(s))"
    );
  });

  it('a skip WITHOUT the flag (backing Lambda gone) holds nothing: its dependencies are deleted', async () => {
    mockProviderDelete.mockImplementation(async (logicalId: string) =>
      logicalId === CR ? { outcome: 'skipped', reason: CR_BACKING_LAMBDA_GONE_SKIP_REASON } : undefined
    );

    const result = await runDestroyForStack('TestStack', crStackState(), makeCtx());

    expect(deleteAttempts().sort()).toEqual([CR, FN, POLICY, QUEUE, ROLE].sort());
    expect(result.blockedCount).toBe(0);
    expect(result.retrySkippedCount).toBe(0);
    expect(lastSavedIds()).toEqual([CR]);
    // Nothing is blocked, so the summary still offers the whole-stack drop.
    expect(text(warnSpy)).toMatch(/Drop the record with: cdkd state orphan/);
  });

  it('a truthy non-boolean flag from an untyped producer is not the flag', async () => {
    mockProviderDelete.mockImplementation(async (logicalId: string) =>
      logicalId === CR
        ? { outcome: 'skipped', reason: 'x', retryNeedsDependencies: 'yes' }
        : undefined
    );

    const result = await runDestroyForStack('TestStack', crStackState(), makeCtx());

    expect(result.blockedCount).toBe(0);
    expect(deleteAttempts()).toContain(FN);
  });

  it('a FAILED delete and a retried skip in one run each name their own blocker', async () => {
    const state = crStackState();
    // A second chain: a failing bucket keeping a parameter.
    state.resources['Bucket'] = {
      physicalId: 'b',
      resourceType: 'AWS::S3::Bucket',
      properties: {},
      attributes: {},
      dependencies: ['Param'],
    };
    state.resources['Param'] = {
      physicalId: 'p',
      resourceType: 'AWS::SSM::Parameter',
      properties: {},
      attributes: {},
    };
    mockProviderDelete.mockImplementation(async (logicalId: string) => {
      if (logicalId === 'Bucket') throw new Error('The bucket you tried to delete is not empty');
      if (logicalId === CR) {
        return {
          outcome: 'skipped',
          reason: CR_DELETE_HANDLER_FAILED_SKIP_REASON,
          retryNeedsDependencies: true,
        };
      }
      return undefined;
    });

    const result = await runDestroyForStack('TestStack', state, makeCtx());

    expect(result.blockedCount).toBe(4);
    const info = text(infoSpy);
    expect(info).toContain('Param (AWS::SSM::Parameter) not deleted (Bucket depends on it and its delete failed)');
    expect(info).toContain(`not deleted (${CR} depends on it and a re-run retries its delete)`);
    // The error arm owns a mixed run: neither its failure hint nor its skip
    // hint may offer dropping this stack's whole record while it keeps blocked
    // resources.
    const warn = text(warnSpy);
    expect(warn).toMatch(/Stack TestStack partially destroyed .*1 errors/);
    expect(warn).toMatch(/^Inspect it with: cdkd state show TestStack --stack-region/m);
    expect(warn).not.toMatch(/Drop the record with: cdkd state orphan '?TestStack'? /);
    expect(warn).toContain("this stack's (4 blocked resource(s))");
  });
  // The blocked records a nested child's own run kept live in the CHILD's
  // record, so the parent's summary must not offer dropping that record whole
  // either: the nested row reports it through the #1989 slot, on its throw
  // (a failed child) and on its skip (a retried one).
  it.each([
    ['throws (a child resource failed)', 'throw'],
    ['skips (a child custom resource is retried)', 'skip'],
  ] as const)(
    'withholds the whole-record drop of a nested child whose run kept blocked records when its row %s',
    async (_label, shape) => {
      mockProviderDelete.mockImplementation(async (logicalId: string) => {
        if (logicalId !== 'Child') return undefined;
        const slot = getCurrentNestedStackContext()?.childUnaddressed;
        if (slot) slot.last = { deleteSkipped: 0, updatePartial: 0, holdsBlocked: true };
        if (shape === 'throw') throw new Error('Nested stack TestStack~Child failed to destroy');
        return { outcome: 'skipped', reason: 'nested stack child skipped 1 resource(s)' };
      });
      const state = crStackState();
      state.resources['Child'] = {
        physicalId: 'arn:cdkd-local:us-east-1:123:nested-stack/TestStack/Child',
        resourceType: 'AWS::CloudFormation::Stack',
        properties: {},
        attributes: {},
      };
      for (const id of [CR, FN, ROLE, POLICY]) delete state.resources[id];

      const result = await withNestedStackContext({} as NestedStackProviderContext, () =>
        runDestroyForStack('TestStack', state, makeCtx())
      );

      expect(result.heldChildTargets).toEqual(['TestStack~Child']);
      const warn = text(warnSpy);
      // The arm was reached (its summary printed), so the absence below is not vacuous.
      expect(warn).toMatch(/Stack TestStack partially destroyed/);
      expect(warn).not.toMatch(/Drop the record with: cdkd state orphan 'TestStack~Child'/);
      expect(warn).toContain('Do not drop the whole record of a stack that keeps blocked resources');
    }
  );

  it('still offers the whole-record drop of a nested child that kept nothing blocked', async () => {
    mockProviderDelete.mockImplementation(async (logicalId: string) => {
      if (logicalId === 'Child') throw new Error('Nested stack TestStack~Child failed to destroy');
      return undefined;
    });
    const state = crStackState();
    state.resources['Child'] = {
      physicalId: 'arn:cdkd-local:us-east-1:123:nested-stack/TestStack/Child',
      resourceType: 'AWS::CloudFormation::Stack',
      properties: {},
      attributes: {},
    };

    const result = await withNestedStackContext({} as NestedStackProviderContext, () =>
      runDestroyForStack('TestStack', state, makeCtx())
    );

    expect(result.heldChildTargets).toBeUndefined();
    expect(text(warnSpy)).toMatch(/Drop the record with: cdkd state orphan 'TestStack~Child'/);
  });
});
