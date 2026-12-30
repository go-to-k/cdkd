/**
 * go-to-k/cdkd#5111: an UNCHANGED deploy still retries the delete of a
 * superseded resource an earlier deploy recorded, and saves the record
 * without it once it is gone; `--dry-run` sends nothing. A nested child
 * reports the ones still owed, pending on its parent's row (go-to-k/cdkd#7243).
 */

import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { getStackRecords } from '../../../src/deployment/stack-records-scope.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { DeploymentApprovalRequest } from '../../../src/deployment/deploy-engine/options.js';
import type { ResourceChange, ResourceState, StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';
import {
  ACCESS_KEY_HELD_SKIP_REASON,
  ACCESS_KEY_REFUSED_SKIP_REASON,
} from '../../../src/deployment/stack-access-keys.js';
import {
  NestedCleanupQueue,
  withNestedCleanupQueue,
} from '../../../src/deployment/nested-cleanup-scope.js';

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
const TG = 'AWS::ElasticLoadBalancingV2::TargetGroup';
const OLD = 'arn:aws:elasticloadbalancing:us-east-1:1:targetgroup/Tg-gen1/aaa';
const NEW = 'arn:aws:elasticloadbalancing:us-east-1:1:targetgroup/Tg-gen2/bbb';

describe('an unchanged deploy retries a recorded superseded delete (#5111)', () => {
  const del = vi.fn();
  const saveState = vi.fn();
  const getState = vi.fn();

  function makeEngine(dryRun = false, approval: Record<string, unknown> = {}, changed = false) {
    const update = vi.fn(async () => ({ physicalId: NEW, wasReplaced: false }));
    const provider = { create: vi.fn(), update, delete: del, getAttribute: vi.fn() };
    const change: ResourceChange = changed
      ? {
          logicalId: 'Tg',
          changeType: 'UPDATE',
          resourceType: TG,
          currentProperties: { Port: 9090 },
          desiredProperties: { Port: 9091 },
          propertyChanges: [{ path: 'Port', oldValue: 9090, newValue: 9091, requiresReplacement: false }],
        }
      : {
          logicalId: 'Tg',
          changeType: 'NO_CHANGE',
          resourceType: TG,
          currentProperties: { Port: 9090 },
          desiredProperties: { Port: 9090 },
        };
    return new DeployEngine(
      {
        getState,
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
        getExecutionLevels: vi.fn().mockReturnValue(changed ? [['Tg']] : []),
        getDirectDependencies: vi.fn().mockReturnValue([]),
      } as never,
      {
        calculateDiff: vi.fn().mockResolvedValue(new Map<string, ResourceChange>([['Tg', change]])),
        hasChanges: vi.fn().mockReturnValue(changed),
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
      { dryRun, ...approval } as never,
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

  beforeEach(() => {
    vi.clearAllMocks();
    del.mockReset().mockResolvedValue(undefined);
    saveState.mockReset().mockResolvedValue('etag-new');
    const state: StackState = {
      version: STATE_SCHEMA_VERSION_CURRENT,
      region: 'us-east-1',
      stackName: STACK_NAME,
      resources: { Tg: record(NEW) },
      supersededResources: [{ logicalId: 'Tg', supersededAt: 1, state: record(OLD) }],
      outputs: {},
      lastModified: 0,
    };
    getState.mockReset().mockResolvedValue({ state, etag: 'etag-old' });
  });

  it('deletes it and saves the record without it', async () => {
    await makeEngine().deploy(STACK_NAME, template);

    expect(del.mock.calls.map((c) => c[1])).toEqual([OLD]);
    const last = saveState.mock.calls.at(-1)?.[2] as StackState | undefined;
    expect(last).toBeDefined();
    expect(last!.supersededResources).toBeUndefined();
    expect(last!.resources['Tg']!.physicalId).toBe(NEW);
  });

  // go-to-k/cdkd#7235: the delete is destructive, so `--require-approval`
  // asks before it, though no resource changes.
  it('asks --require-approval=destructive first, and deletes nothing on a no', async () => {
    const approveDeployment = vi.fn(async () => false);
    await expect(
      makeEngine(false, { requireApproval: 'destructive', approveDeployment }).deploy(
        STACK_NAME,
        template
      )
    ).rejects.toThrow(/was not approved/);
    expect(approveDeployment).toHaveBeenCalledTimes(1);
    expect(del).not.toHaveBeenCalled();
  });

  it('deletes it once --require-approval=destructive is answered yes', async () => {
    const approveDeployment = vi.fn(async () => true);
    await makeEngine(false, { requireApproval: 'destructive', approveDeployment }).deploy(
      STACK_NAME,
      template
    );
    expect(approveDeployment).toHaveBeenCalledTimes(1);
    expect(del.mock.calls.map((c) => c[1])).toEqual([OLD]);
  });

  it('asks one question under any-change when the Outputs change too', async () => {
    const approveDeployment = vi.fn(async (_request: DeploymentApprovalRequest) => true);
    const withOutput = {
      ...template,
      Outputs: { Out: { Value: 'v' } },
    } as unknown as CloudFormationTemplate;
    await makeEngine(false, { requireApproval: 'any-change', approveDeployment }).deploy(
      STACK_NAME,
      withOutput
    );
    // Premise: the Outputs change alone asks (`requireOutputsOnlyApproval`).
    expect(saveState.mock.calls.at(-1)?.[2]?.outputs).toEqual({ Out: 'v' });
    expect(approveDeployment).toHaveBeenCalledTimes(1);
    // The one question names both: the old copy and the Outputs change.
    const request = approveDeployment.mock.calls[0]![0];
    expect(request.outputsOnly).toBe(true);
    expect(request.destructiveChanges.map((c) => c.logicalId)).toEqual(['Tg']);
    expect(del.mock.calls.map((c) => c[1])).toEqual([OLD]);
  });

  it('does not name an Outputs change under any-change when none changes', async () => {
    const approveDeployment = vi.fn(async (_request: DeploymentApprovalRequest) => true);
    await makeEngine(false, { requireApproval: 'any-change', approveDeployment }).deploy(
      STACK_NAME,
      template
    );
    expect(approveDeployment).toHaveBeenCalledTimes(1);
    const request = approveDeployment.mock.calls[0]![0];
    expect(request.outputsOnly).toBeUndefined();
  });

  it('a no under any-change with an Outputs change deletes and saves nothing', async () => {
    const approveDeployment = vi.fn(async () => false);
    const withOutput = {
      ...template,
      Outputs: { Out: { Value: 'v' } },
    } as unknown as CloudFormationTemplate;
    await expect(
      makeEngine(false, { requireApproval: 'any-change', approveDeployment }).deploy(
        STACK_NAME,
        withOutput
      )
    ).rejects.toThrow(/was not approved/);
    expect(approveDeployment).toHaveBeenCalledTimes(1);
    expect(del).not.toHaveBeenCalled();
    expect(saveState.mock.calls.some((c) => (c[2] as StackState).outputs?.['Out'] === 'v')).toBe(
      false
    );
  });

  // go-to-k/cdkd#7258: the old copies go after the outputs resolved, as on the
  // change path (go-to-k/cdkd#7209), so a failed outputs pass deletes none.
  it('deletes nothing when the outputs pass fails', async () => {
    const engine = makeEngine();
    vi.spyOn(engine, 'outputsDeps').mockImplementation(() => {
      throw new Error('outputs pass failed');
    });
    await expect(engine.deploy(STACK_NAME, template)).rejects.toThrow(/outputs pass failed/);
    expect(del).not.toHaveBeenCalled();
  });

  it('--dry-run asks nothing under --require-approval', async () => {
    const approveDeployment = vi.fn(async () => true);
    await makeEngine(true, { requireApproval: 'destructive', approveDeployment }).deploy(
      STACK_NAME,
      template
    );
    expect(approveDeployment).not.toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
  });

  // go-to-k/cdkd#7243: the parent runs no engine for an unchanged row, so an
  // owed old copy is pending on it: the next deploy runs this child again.
  describe('a nested child', () => {
    const nested = {
      parentStackInfo: { parentStack: 'Root', parentLogicalId: 'Child', parentRegion: 'us-east-1' },
    };

    it('reports the old copy pending while its pass waits in the root queue', async () => {
      const queue = new NestedCleanupQueue();
      const result = await withNestedCleanupQueue(queue, () =>
        makeEngine(false, nested).deploy(STACK_NAME, template)
      );

      expect(del).not.toHaveBeenCalled();
      expect(queue.size).toBe(1);
      expect(result.queuedRemovals).toBe(1);
    });

    it("counts a refused old copy its queued pass skipped as the root's skip", async () => {
      del.mockResolvedValue({ outcome: 'skipped', reason: ACCESS_KEY_REFUSED_SKIP_REASON });
      const queue = new NestedCleanupQueue();
      await withNestedCleanupQueue(queue, () => makeEngine(false, nested).deploy(STACK_NAME, template));
      const outcome = await queue.runAll({ interrupted: () => false }, {
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
      } as never);
      expect(del.mock.calls.map((c) => c[1])).toEqual([OLD]);
      expect(outcome.deleteSkipped).toBe(1);
    });

    it.each([[false], [true]])(
      "retries it from the root queue under the child's own stack name (changed: %s)",
      async (changed) => {
        const seen: unknown[] = [];
        del.mockImplementation(async () => {
          seen.push(getStackRecords()?.stackName);
        });
        const queue = new NestedCleanupQueue();
        await withNestedCleanupQueue(queue, () =>
          makeEngine(false, nested, changed).deploy(STACK_NAME, template)
        );
        await queue.runAll({ interrupted: () => false }, {
          debug: vi.fn(),
          info: vi.fn(),
          warn: vi.fn(),
        } as never);
        expect(seen).toEqual([STACK_NAME]);
      }
    );

    it('reports the one its own retry kept, and none once it deleted it', async () => {
      del.mockRejectedValueOnce(
        Object.assign(new Error('Cannot delete entity'), { name: 'DeleteConflict' })
      );
      const kept = await makeEngine(false, nested).deploy(STACK_NAME, template);
      expect(del).toHaveBeenCalledTimes(1);
      expect(kept.queuedRemovals).toBe(1);

      const deleted = await makeEngine(false, nested).deploy(STACK_NAME, template);
      expect(del).toHaveBeenCalledTimes(2);
      expect(deleted.queuedRemovals).toBeUndefined();
    });

    it('a top-level stack reports none', async () => {
      del.mockRejectedValueOnce(
        Object.assign(new Error('Cannot delete entity'), { name: 'DeleteConflict' })
      );
      const result = await makeEngine().deploy(STACK_NAME, template);
      expect(del).toHaveBeenCalledTimes(1);
      expect(result.queuedRemovals).toBeUndefined();
    });
  });

  // A refused old copy is an unaddressed delete (exit 2); the intended hold is not.
  it.each([
    ['refused', ACCESS_KEY_REFUSED_SKIP_REASON, 1],
    ['held', ACCESS_KEY_HELD_SKIP_REASON, 0],
  ])('counts an access-key %s skip of the old copy as skipped: %s', async (_l, reason, skipped) => {
    for (const changed of [false, true]) {
      del.mockReset().mockResolvedValue({ outcome: 'skipped', reason });
      const result = await makeEngine(false, {}, changed).deploy(STACK_NAME, template);
      expect(del.mock.calls.map((c) => c[1]), `changed: ${changed}`).toEqual([OLD]);
      expect(result.deleteSkipped, `changed: ${changed}`).toBe(skipped);
    }
  });

  it('--dry-run sends nothing', async () => {
    await makeEngine(true).deploy(STACK_NAME, template);

    expect(del).not.toHaveBeenCalled();
  });
});
