/**
 * go-to-k/cdkd#8666: an old copy held for consumers (go-to-k/cdkd#7017) that a
 * stack outside the run still names is kept by the deploy's cleanup, so
 * `--require-approval=destructive` does not ask about it, on the no-change
 * path or the change path, and the change summary counts it as kept. One no
 * consumer names is still asked about.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { DeploymentApprovalRequest } from '../../../src/deployment/deploy-engine/options.js';
import type { ResourceChange, ResourceState, StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';
import { getLogger } from '../../../src/utils/logger.js';

// No real AWS client: the create-only DescribeType prefetch reads the
// process-global client factory (see _inert-cloudformation-client.ts).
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

const STACK_NAME = 'MyStack';
const REACHED = 'reached the provider update';
const TG = 'AWS::ElasticLoadBalancingV2::TargetGroup';
const OLD = 'arn:aws:elasticloadbalancing:us-east-1:1:targetgroup/Tg-gen1/aaa';
const NEW = 'arn:aws:elasticloadbalancing:us-east-1:1:targetgroup/Tg-gen2/bbb';


import { inRunStackKey } from '../../../src/deployment/export-change-guard.js';

describe('--require-approval and an old copy a consumer outside the run uses (#8666)', () => {
  const del = vi.fn();
  const saveState = vi.fn();
  const getState = vi.fn();
  const listStacks = vi.fn();
  const reachedUpdate = vi.fn();
  const loadRollbackJournal = vi.fn();

  function makeEngine(changed: boolean, approval: Record<string, unknown> = {}) {
    const provider = { create: vi.fn(), update: reachedUpdate, delete: del, getAttribute: vi.fn() };
    return new DeployEngine(
      {
        getState,
        saveState,
        listStacks,
        loadRollbackJournal,
        purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
        rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
        warmConnections: vi.fn().mockResolvedValue(undefined),
        deleteRollbackJournal: vi.fn().mockResolvedValue(true),
      } as never,
      {
        acquireLockWithRetry: vi.fn().mockResolvedValue(true),
        listRetiringExports: vi.fn().mockResolvedValue([]),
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
            [
              'Tg',
              {
                logicalId: 'Tg',
                changeType: changed ? 'UPDATE' : 'NO_CHANGE',
                resourceType: TG,
                currentProperties: { Port: 9090 },
                desiredProperties: { Port: changed ? 9091 : 9090 },
                ...(changed && {
                  propertyChanges: [
                    { path: 'Port', oldValue: 9090, newValue: 9091, requiresReplacement: false },
                  ],
                }),
              },
            ],
          ])
        ),
        hasChanges: vi.fn().mockReturnValue(changed),
        filterByType: vi.fn().mockReturnValue([]),
      } as never,
      {
        getProvider: vi.fn().mockReturnValue(provider),
        getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' }),
        getRegisteredTypes: vi.fn().mockReturnValue([]),
        validateResourceTypes: vi.fn(),
        validateResourceProperties: vi.fn(),
        ccRouteUnavailableReason: vi.fn().mockReturnValue(undefined),
      } as never,
      {
        inRunStacks: new Set([inRunStackKey(STACK_NAME, 'us-east-1')]),
        ...approval,
      } as never,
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

  const record = (physicalId: string): ResourceState => ({
    physicalId,
    resourceType: TG,
    properties: { Port: physicalId === OLD ? 8080 : 9090 },
    attributes: {},
    dependencies: [],
  });
  const template = {
    Resources: { Tg: { Type: TG, Properties: { Port: 9090 } } },
  } as unknown as CloudFormationTemplate;
  const consumer = (names: string): StackState => ({
    version: STATE_SCHEMA_VERSION_CURRENT,
    region: 'us-east-1',
    stackName: 'Consumer',
    resources: {
      Listener: {
        physicalId: 'listener',
        resourceType: 'AWS::ElasticLoadBalancingV2::Listener',
        properties: { DefaultActions: [{ Type: 'forward', TargetGroupArn: names }] },
        attributes: {},
        dependencies: [],
      },
    },
    imports: [{ sourceStack: STACK_NAME, sourceRegion: 'us-east-1', exportName: 'X' } as never],
    outputs: {},
    lastModified: 0,
  });

  function arrange(consumerNames: string): void {
    del.mockReset().mockResolvedValue(undefined);
    saveState.mockReset().mockResolvedValue('etag-new');
    reachedUpdate.mockReset().mockRejectedValue(new Error(REACHED));
    loadRollbackJournal.mockReset().mockResolvedValue(null);
    const state: StackState = {
      version: STATE_SCHEMA_VERSION_CURRENT,
      region: 'us-east-1',
      stackName: STACK_NAME,
      resources: { Tg: record(NEW) },
      supersededResources: [
        { logicalId: 'Tg', supersededAt: 1, state: record(OLD), heldForConsumers: true },
      ],
      outputs: {},
      lastModified: 0,
    };
    listStacks.mockReset().mockResolvedValue([
      { stackName: STACK_NAME, region: 'us-east-1' },
      { stackName: 'Consumer', region: 'us-east-1' },
    ]);
    getState.mockReset().mockImplementation(async (name: string) =>
      name === 'Consumer'
        ? { state: consumer(consumerNames), etag: 'c' }
        : { state: structuredClone(state), etag: 'etag-old' }
    );
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('no-change path: does not ask, and keeps the copy', async () => {
    arrange(OLD);
    const approveDeployment = vi.fn(async () => false);
    await makeEngine(false, { requireApproval: 'destructive', approveDeployment }).deploy(
      STACK_NAME,
      template
    );
    expect(approveDeployment).not.toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
  });

  it.each([
    ['a copy kept for a consumer', OLD],
    ['a stale entry a live record holds', NEW],
  ])('no-change path: a refused output change leaves an earlier failed deploy to roll back: %s (#9713)', async (_n, listed) => {
    arrange(OLD);
    const load = getState.getMockImplementation()!;
    getState.mockImplementation(async (name: string) => {
      const loaded = await load(name);
      if (name === STACK_NAME) {
        loaded.state.outputs = { Dropped: 'x' };
        loaded.state.supersededResources[0].state = record(listed);
      }
      return loaded;
    });
    loadRollbackJournal.mockResolvedValue({
      journalVersion: 1,
      stackName: STACK_NAME,
      region: 'us-east-1',
      segments: [
        {
          timestamp: 1000,
          runId: 'run-failed',
          reason: 'no-rollback-failure',
          operations: [
            {
              logicalId: 'Other',
              changeType: 'UPDATE',
              resourceType: 'Custom::Tenant',
              physicalId: 't-2',
              properties: {},
              previousState: { ...record('t-1'), resourceType: 'Custom::Tenant' },
              wasReplaced: true,
              oldPhysicalIdLeftForCleanup: true,
            },
          ],
        },
      ],
    });
    const approveDeployment = vi.fn(async () => false);
    await expect(
      makeEngine(false, { requireApproval: 'any-change', approveDeployment }).deploy(
        STACK_NAME,
        template
      )
    ).rejects.toThrow(/was not approved/);
    expect(approveDeployment).toHaveBeenCalledTimes(1);
    expect(saveState).not.toHaveBeenCalled();
  });

  it('no-change path: asks when no consumer names it', async () => {
    arrange(NEW);
    const approveDeployment = vi.fn(async () => false);
    await expect(
      makeEngine(false, { requireApproval: 'destructive', approveDeployment }).deploy(
        STACK_NAME,
        template
      )
    ).rejects.toThrow(/was not approved/);
    expect(approveDeployment).toHaveBeenCalledTimes(1);
  });

  it('change path: does not ask, and the summary counts it kept', async () => {
    arrange(OLD);
    const approveDeployment = vi.fn(async () => false);
    await expect(
      makeEngine(true, { requireApproval: 'destructive', approveDeployment }).deploy(
        STACK_NAME,
        template
      )
    ).rejects.toThrow(/Failed to update resource Tg/);
    // Past the gate: the provider's update ran.
    expect(reachedUpdate).toHaveBeenCalled();
    expect(approveDeployment).not.toHaveBeenCalled();
    const lines = vi
      .mocked(getLogger().info)
      // eslint-disable-next-line no-control-regex
      .mock.calls.map((c) => String(c[0]).replace(/\u001b\[\d+m/g, ''));
    const summary = lines.find((line) => line.startsWith('Changes:'));
    expect(summary).toMatch(/, 1 old resource\(s\) kept for a stack still using them$/);
    expect(summary).not.toMatch(/replaced to delete/);
  });

  it('change path: asks when no consumer names it', async () => {
    arrange(NEW);
    const approveDeployment = vi.fn(async () => false);
    await expect(
      makeEngine(true, { requireApproval: 'destructive', approveDeployment }).deploy(
        STACK_NAME,
        template
      )
    ).rejects.toThrow(/was not approved/);
    expect(approveDeployment).toHaveBeenCalledTimes(1);
  });
});
