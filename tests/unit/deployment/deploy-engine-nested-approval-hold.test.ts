/**
 * go-to-k/cdkd#7312: under `--require-approval`, a parent stack starts none of
 * the rows its nested-stack rows do not wait on until each child has asked
 * its own approval question, so a declined child leaves them untouched. The
 * nested provider is a stand-in: it reads the release the engine binds, as
 * `NestedStackProvider` hands it to the child engine, and either "asks" and
 * releases or refuses. Harness: `deploy-engine-require-approval.test.ts`.
 */

import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import {
  getNestedApprovalRelease,
  withNestedApprovalRelease,
} from '../../../src/deployment/nested-approval-scope.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState, StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';

vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('./_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => fns,
  };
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

vi.mock('p-limit', () => ({
  default: vi.fn(() => <T>(fn: () => T) => fn()),
}));

const STACK_NAME = 'Parent';
const NESTED = 'AWS::CloudFormation::Stack';

function record(resourceType: string, extra: Partial<ResourceState> = {}): ResourceState {
  return {
    physicalId: 'pid',
    resourceType,
    properties: { Marker: 'old' },
    attributes: {},
    dependencies: [],
    ...extra,
  } as ResourceState;
}

function update(logicalId: string, resourceType: string): ResourceChange {
  return {
    logicalId,
    changeType: 'UPDATE',
    resourceType,
    currentProperties: { Marker: 'old' },
    desiredProperties: { Marker: 'new' },
    propertyChanges: [{ path: 'Marker', oldValue: 'old', newValue: 'new', requiresReplacement: false }],
  };
}

describe('DeployEngine --require-approval with a nested-stack row (go-to-k/cdkd#7312)', () => {
  let getState: ReturnType<typeof vi.fn>;
  let calculateDiff: ReturnType<typeof vi.fn>;
  let order: string[];
  let siblingUpdate: ReturnType<typeof vi.fn>;
  let nestedUpdate: ReturnType<typeof vi.fn>;
  let dependencies: Record<string, string[]>;

  beforeEach(() => {
    vi.clearAllMocks();
    getState = vi.fn();
    calculateDiff = vi.fn();
    order = [];
    dependencies = {};
    siblingUpdate = vi.fn((logicalId: string) => {
      order.push(`update ${logicalId}`);
      return Promise.resolve({ physicalId: 'pid' });
    });
    nestedUpdate = vi.fn();
  });

  function arrange(rows: Array<[string, string]>): CloudFormationTemplate {
    const resources = Object.fromEntries(rows.map(([id, type]) => [id, record(type)]));
    const state: StackState = {
      version: STATE_SCHEMA_VERSION_CURRENT,
      region: 'us-east-1',
      stackName: STACK_NAME,
      resources,
      outputs: {},
      lastModified: 0,
    };
    getState.mockResolvedValue({ state, etag: 'etag-old' });
    calculateDiff.mockResolvedValue(
      new Map(rows.map(([id, type]) => [id, update(id, type)] as const))
    );
    return {
      Resources: Object.fromEntries(
        rows.map(([id, type]) => [
          id,
          {
            Type: type,
            Properties: { Marker: 'new' },
            ...(dependencies[id] !== undefined && { DependsOn: dependencies[id] }),
          },
        ])
      ),
    } as CloudFormationTemplate;
  }

  function makeEngine(options: Record<string, unknown>) {
    const sibling = {
      create: vi.fn(),
      update: siblingUpdate,
      delete: vi.fn(),
      getAttribute: vi.fn(),
    };
    const nested = { create: vi.fn(), update: nestedUpdate, delete: vi.fn(), getAttribute: vi.fn() };
    const providerFor = (type: string) => (type === NESTED ? nested : sibling);
    return new DeployEngine(
      {
        getState,
        listStacks: vi.fn().mockResolvedValue([]),
        saveState: vi.fn().mockResolvedValue('etag-new'),
      } as never,
      {
        acquireLockWithRetry: vi.fn().mockResolvedValue(true),
        releaseLock: vi.fn().mockResolvedValue(undefined),
      } as never,
      {
        buildGraph: vi.fn().mockReturnValue({}),
        getExecutionLevels: vi.fn().mockReturnValue([]),
        getDirectDependencies: vi.fn((_dag: unknown, id: string) => dependencies[id] ?? []),
      } as never,
      {
        calculateDiff,
        hasChanges: vi.fn().mockReturnValue(true),
        filterByType: vi
          .fn()
          .mockImplementation((changes: Map<string, ResourceChange>, type: string) =>
            Array.from(changes.values()).filter((c) => c.changeType === type)
          ),
      } as never,
      {
        getProvider: vi.fn((type: string) => providerFor(type)),
        getProviderFor: vi.fn(({ resourceType }: { resourceType: string }) => ({
          provider: providerFor(resourceType),
          provisionedBy: 'sdk' as const,
        })),
        getRegisteredTypes: vi.fn().mockReturnValue([]),
        validateResourceTypes: vi.fn(),
        validateResourceProperties: vi.fn(),
      } as never,
      { dryRun: false, noRollback: true, ...options } as never,
      'us-east-1',
      {
        updateForStack: vi.fn().mockResolvedValue(undefined),
        prefetch: vi.fn().mockResolvedValue(undefined),
        lookup: vi.fn().mockResolvedValue(null),
        loadCount: 1,
        patchEntry: vi.fn().mockResolvedValue(undefined),
      } as never
    );
  }

  // The parent's own rows need no approval at `destructive` (in-place updates).
  const asking = () => ({
    requireApproval: 'destructive',
    approveDeployment: vi.fn().mockResolvedValue(true),
  });

  it('a child that refuses leaves the parent rows it does not wait on untouched', async () => {
    nestedUpdate.mockImplementation(async () => {
      order.push('child asks');
      await new Promise((resolve) => setTimeout(resolve, 5));
      throw new Error('Deployment of stack Parent~Child was not approved');
    });
    const template = arrange([
      ['Child', NESTED],
      ['Marker', 'AWS::SSM::Parameter'],
    ]);
    await expect(makeEngine(asking()).deploy(STACK_NAME, template)).rejects.toThrow();
    expect(order).toEqual(['child asks']);
    expect(siblingUpdate).not.toHaveBeenCalled();
  });

  it('the held rows start once the child has asked, before the child finishes', async () => {
    nestedUpdate.mockImplementation(async () => {
      const release = getNestedApprovalRelease();
      expect(release).toBeTypeOf('function');
      order.push('child asks');
      release!();
      await new Promise((resolve) => setTimeout(resolve, 5));
      order.push('child done');
      return { physicalId: 'child-pid' };
    });
    const template = arrange([
      ['Child', NESTED],
      ['Marker', 'AWS::SSM::Parameter'],
    ]);
    await makeEngine(asking()).deploy(STACK_NAME, template);
    expect(order).toEqual(['child asks', 'update Marker', 'child done']);
  });

  it('a row the nested row waits on runs first; one depending on it waits as before', async () => {
    dependencies = { Child: ['Input'], After: ['Child'] };
    nestedUpdate.mockImplementation(async () => {
      order.push('child asks');
      throw new Error('not approved');
    });
    const template = arrange([
      ['Child', NESTED],
      ['Input', 'AWS::SSM::Parameter'],
      ['After', 'AWS::SSM::Parameter'],
      ['Other', 'AWS::SSM::Parameter'],
    ]);
    await expect(makeEngine(asking()).deploy(STACK_NAME, template)).rejects.toThrow();
    expect(order).toEqual(['update Input', 'child asks']);
  });

  it('holds nothing with --concurrency 1 either: the nested row is not starved', async () => {
    nestedUpdate.mockImplementation(async () => {
      order.push('child asks');
      getNestedApprovalRelease()!();
      return { physicalId: 'child-pid' };
    });
    const template = arrange([
      ['Marker', 'AWS::SSM::Parameter'],
      ['Child', NESTED],
    ]);
    await makeEngine({ ...asking(), concurrency: 1 }).deploy(STACK_NAME, template);
    expect(order).toEqual(['child asks', 'update Marker']);
  });

  it.each([
    ['no level', {}],
    ['never', { requireApproval: 'never', approveDeployment: vi.fn() }],
    [
      '--yes',
      {
        requireApproval: 'destructive',
        approveDeployment: Object.assign(() => Promise.resolve(true), { autoApproves: true }),
      },
    ],
  ])('holds nothing when no question can be asked (%s)', async (_label, options) => {
    let releaseSeen: unknown = 'unset';
    nestedUpdate.mockImplementation(async () => {
      releaseSeen = getNestedApprovalRelease();
      await new Promise((resolve) => setTimeout(resolve, 5));
      order.push('child done');
      return { physicalId: 'child-pid' };
    });
    const template = arrange([
      ['Child', NESTED],
      ['Marker', 'AWS::SSM::Parameter'],
    ]);
    await makeEngine(options).deploy(STACK_NAME, template);
    expect(releaseSeen).toBeUndefined();
    expect(order).toEqual(['update Marker', 'child done']);
  });

  it('only a gate row sees a release: inside a child, other rows never see the outer one', async () => {
    const outer = vi.fn();
    const seen: Record<string, unknown> = {};
    siblingUpdate.mockImplementation((logicalId: string) => {
      seen[logicalId] = getNestedApprovalRelease();
      return Promise.resolve({ physicalId: 'pid' });
    });
    nestedUpdate.mockImplementation(async () => {
      seen['Child'] = getNestedApprovalRelease();
      getNestedApprovalRelease()!();
      return { physicalId: 'child-pid' };
    });
    const template = arrange([
      ['Child', NESTED],
      ['Marker', 'AWS::SSM::Parameter'],
    ]);
    // As a child engine runs: inside its parent row's release.
    await withNestedApprovalRelease(outer, () =>
      makeEngine({ ...asking(), onApprovalSettled: outer }).deploy(STACK_NAME, template)
    );
    expect(seen['Marker']).toBeUndefined();
    expect(seen['Child']).toBeTypeOf('function');
    expect(seen['Child']).not.toBe(outer);
    expect(outer).toHaveBeenCalledTimes(1);
  });

  it('a nested child itself reports its question settled to its parent', async () => {
    const onApprovalSettled = vi.fn();
    const template = arrange([['Marker', 'AWS::SSM::Parameter']]);
    await makeEngine({ ...asking(), onApprovalSettled }).deploy(STACK_NAME, template);
    expect(onApprovalSettled).toHaveBeenCalledTimes(1);
  });
});
