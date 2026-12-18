/**
 * go-to-k/cdkd#8255 (a recurrence of #1498): a parent UPDATE re-captured an
 * undeclared key another writer had filled since the create-time capture, so
 * the baseline adopted that writer's value. Once the writer was removed,
 * `cdkd drift` reported the value lost on the parent and `drift --revert` wrote
 * it back. The three pairs measured on AWS in the issue, through the deploy's
 * real drain and drift's real comparison.
 */
import { describe, it, expect } from 'vite-plus/test';
import { ObservedCapture } from '../../../src/deployment/deploy-engine/observed-capture.js';
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { withoutLostUndeclaredMembers } from '../../../src/provisioning/sibling-owned-members.js';
import type { ResourceState } from '../../../src/types/state.js';

const make = (): ObservedCapture =>
  new ObservedCapture({
    logger: { debug: () => {}, warn: () => {} },
    options: { captureObservedState: true, dryRun: false },
    resolver: {} as never,
    providerRegistry: {} as never,
    printingSecretsFor: () => undefined,
    fingerprintNoEchoValues: () => undefined,
    provenanceCapture: () => ({ drainProvenanceCaptures: async () => 0 }) as never,
  });

interface Pair {
  name: string;
  type: string;
  key: string;
  /** The template after the parent update (v2): the key stays undeclared. */
  declared: Record<string, unknown>;
  /** The create-time capture (v1). */
  v1: Record<string, unknown>;
  v1Unset?: string[];
  /** What the read after the parent update returns: the writer's value is live. */
  v2Read: Record<string, unknown>;
  /** What AWS holds once the writer is removed (v3). */
  v3Read: Record<string, unknown>;
}

const HOOK = {
  LifecycleHookName: 'CodeDeploy-managed-automatic-launch-deployment-hook-dg-1',
  LifecycleTransition: 'autoscaling:EC2_INSTANCE_LAUNCHING',
  NotificationTargetARN: 'arn:aws:sqs:us-east-1:123456789012:razorbill-x',
  HeartbeatTimeout: 600,
  DefaultResult: 'ABANDON',
};

const PAIRS: Pair[] = [
  {
    name: 'a CodeDeploy deployment group launch hook on an Auto Scaling group',
    type: 'AWS::AutoScaling::AutoScalingGroup',
    key: 'LifecycleHookSpecificationList',
    declared: { MinSize: '1', MaxSize: '3' },
    v1: { MinSize: '1', MaxSize: '2', LifecycleHookSpecificationList: [] },
    v2Read: { MinSize: '1', MaxSize: '3', LifecycleHookSpecificationList: [HOOK] },
    v3Read: { MinSize: '1', MaxSize: '3', LifecycleHookSpecificationList: [] },
  },
  {
    name: 'a capacity provider created on an ECS cluster',
    type: 'AWS::ECS::Cluster',
    key: 'CapacityProviders',
    declared: { ClusterSettings: [{ Name: 'containerInsights', Value: 'enabled' }] },
    v1: {
      ClusterSettings: [{ Name: 'containerInsights', Value: 'disabled' }],
      CapacityProviders: [],
    },
    v2Read: {
      ClusterSettings: [{ Name: 'containerInsights', Value: 'enabled' }],
      CapacityProviders: ['cp-managed-instances'],
    },
    v3Read: {
      ClusterSettings: [{ Name: 'containerInsights', Value: 'enabled' }],
      CapacityProviders: [],
    },
  },
  {
    name: "a SubnetCidrBlock's IPv6 CIDR on a subnet",
    type: 'AWS::EC2::Subnet',
    key: 'Ipv6CidrBlock',
    declared: { VpcId: 'vpc-1', CidrBlock: '10.0.0.0/24', MapPublicIpOnLaunch: true },
    v1: { VpcId: 'vpc-1', CidrBlock: '10.0.0.0/24', MapPublicIpOnLaunch: false },
    v1Unset: ['Ipv6CidrBlock'],
    v2Read: {
      VpcId: 'vpc-1',
      CidrBlock: '10.0.0.0/24',
      MapPublicIpOnLaunch: true,
      Ipv6CidrBlock: '2600:1f18:abcd:ef00::/64',
    },
    v3Read: { VpcId: 'vpc-1', CidrBlock: '10.0.0.0/24', MapPublicIpOnLaunch: true },
  },
];

/** The v1 template: the capture's keys less the undeclared one. */
const templateOf = (pair: Pair): Record<string, unknown> => {
  const { [pair.key]: _undeclared, ...declared } = pair.v1;
  return declared;
};

/** Deploy v2 (an in-place update of the parent) and return the record it saves. */
async function updateParent(
  pair: Pair,
  passPrevious: boolean,
  inPlace = true
): Promise<ResourceState> {
  const previous: Record<string, ResourceState> = {
    Parent: {
      physicalId: 'parent-1',
      resourceType: pair.type,
      provisionedBy: 'sdk',
      properties: templateOf(pair),
      observedProperties: pair.v1,
      ...(pair.v1Unset !== undefined && { ccUnsetKeysAtCapture: pair.v1Unset }),
      attributes: {},
      dependencies: [],
    },
  };
  // The update rebuilds the record from the template (`provisionResource`).
  const next: Record<string, ResourceState> = {
    Parent: {
      physicalId: 'parent-1',
      resourceType: pair.type,
      provisionedBy: 'sdk',
      properties: pair.declared,
      attributes: {},
      dependencies: [],
    },
  };
  const capture = make();
  const provider = { readCurrentState: async () => structuredClone(pair.v2Read) } as never;
  // An in-place update's own-write mark (`ownWriteSentOf(result, record)`).
  capture.kickOffObservedCapture(
    provider,
    'Parent',
    'parent-1',
    pair.type,
    pair.declared,
    { afterOwnWrite: true },
    undefined,
    undefined,
    inPlace ? { sent: Object.keys(pair.declared), inPlace: true } : { sent: [] }
  );
  await capture.drainObservedCaptures(next, passPrevious ? previous : {});
  return next['Parent']!;
}

const drift = (record: ResourceState, aws: Record<string, unknown>) =>
  computeDriftChanges({
    resource: record,
    logicalId: 'Parent',
    provider: {} as never,
    comparisonBaseline: record.observedProperties!,
    aws,
    resolvePrincipalUniqueId: async () => undefined,
  });

describe('a parent update never makes another writer\'s value on an undeclared key compared (#8255)', () => {
  for (const pair of PAIRS) {
    it(`${pair.name}: the update names the key; the baseline keeps the read`, async () => {
      const record = await updateParent(pair, true);
      expect(record.undeclaredWrittenKeys).toEqual([pair.key]);
      // The baseline stays the truth about AWS (a rollback restores from it).
      expect(record.observedProperties).toEqual(pair.v2Read);
    });

    it(`${pair.name}: drift is clean while the writer exists and after it is removed`, async () => {
      const record = await updateParent(pair, true);
      expect(await drift(record, pair.v2Read)).toEqual([]);
      // No change is detected, so `drift --revert` has nothing to write back.
      expect(await drift(record, pair.v3Read)).toEqual([]);
    });

    it(`${pair.name}: a create or replacement capture (no in-place mark) names nothing`, async () => {
      const record = await updateParent(pair, true, false);
      expect(record.undeclaredWrittenKeys).toBeUndefined();
    });

    it(`${pair.name}: without the earlier record the update adopts the value (the #8255 shape)`, async () => {
      const record = await updateParent(pair, false);
      // The baseline adopted the writer's value: the shape #8255 prevents.
      expect(record.observedProperties?.[pair.key]).toEqual(pair.v2Read[pair.key]);
      // go-to-k/cdkd#8605: a list member nothing declares that AWS lost is no
      // longer reported (a second layer); any other adopted value still is.
      const oneWay =
        withoutLostUndeclaredMembers(pair.type, record.observedProperties ?? {}, pair.v3Read, templateOf(pair)) !==
        record.observedProperties;
      const changes = await drift(record, pair.v3Read);
      expect(changes.map((c) => c.path)).toEqual(oneWay ? [] : [pair.key]);
    });
  }
});

describe("the rollback's post-revert re-read keeps it too (#8255)", () => {
  for (const pair of PAIRS) {
    it(`${pair.name}: the restored record names the key`, async () => {
      const { withRefreshedObservedBaseline } = await import(
        '../../../src/deployment/rollback-executor/replay-observed-refresh.js'
      );
      const restored: ResourceState = {
        physicalId: 'parent-1',
        resourceType: pair.type,
        provisionedBy: 'sdk',
        properties: templateOf(pair),
        observedProperties: pair.v1,
        ...(pair.v1Unset !== undefined && { ccUnsetKeysAtCapture: pair.v1Unset }),
        attributes: {},
        dependencies: [],
      };
      const out = await withRefreshedObservedBaseline(restored, {
        // The revert put v1 back; the writer's value is still live.
        provider: {
          readCurrentState: async () => ({ ...pair.v1, [pair.key]: pair.v2Read[pair.key] }),
        } as never,
        routedTo: 'sdk',
        op: { logicalId: 'Parent', resourceType: pair.type },
        desiredProps: templateOf(pair),
        restored,
        stateResources: {},
        secrets: new Map(),
        noEcho: { substituted: [] },
        mask: (text: string) => text,
        logger: { debug: () => {} },
        inScope: (fn) => fn(),
        capture: undefined,
        publicTokens: new Set(),
      });
      expect(out.undeclaredWrittenKeys).toEqual([pair.key]);
      // The parent is back at v1; the writer is then removed.
      expect(await drift(out, pair.v1)).toEqual([]);
    });
  }
});

describe('the rollback re-read compares against the RESTORED record (#8255)', () => {
  const restored: ResourceState = {
    physicalId: 'parent-1',
    resourceType: 'AWS::AutoScaling::AutoScalingGroup',
    provisionedBy: 'sdk',
    properties: { MinSize: '1', MaxSize: '2' },
    observedProperties: { MinSize: '1', MaxSize: '2', LifecycleHookSpecificationList: [] },
    attributes: {},
    dependencies: [],
  };
  // The live group holds a CodeDeploy hook (another writer's) after the revert.
  const live = { MinSize: '1', MaxSize: '2', LifecycleHookSpecificationList: [HOOK] };
  const refreshOf = async (record: ResourceState, op: Record<string, unknown> = {}) => {
    const { withRefreshedObservedBaseline } = await import(
      '../../../src/deployment/rollback-executor/replay-observed-refresh.js'
    );
    return withRefreshedObservedBaseline(record, {
      provider: { readCurrentState: async () => structuredClone(live) } as never,
      routedTo: 'sdk',
      op: { logicalId: 'Parent', resourceType: restored.resourceType, ...op },
      desiredProps: restored.properties,
      restored,
      stateResources: {},
      secrets: new Map(),
      noEcho: { substituted: [] },
      mask: (text: string) => text,
      logger: { debug: () => {} },
      inScope: (fn) => fn(),
      capture: undefined,
      publicTokens: new Set(),
    });
  };

  it('names the hook even when the failed deploy declared hooks of its own', async () => {
    // The reverted op declared a hook list; the revert removed its own hook
    // and the CodeDeploy one stayed. Undeclared again, it is not compared.
    const out = await refreshOf(restored, {
      properties: { ...restored.properties, LifecycleHookSpecificationList: [{ LifecycleHookName: 'own' }] },
    });
    expect(out.undeclaredWrittenKeys).toEqual(['LifecycleHookSpecificationList']);
    expect(await drift(out, { ...live, LifecycleHookSpecificationList: [] })).toEqual([]);
  });

  it('a revert the provider answered with a new resource names nothing', async () => {
    const out = await refreshOf({ ...restored, physicalId: 'parent-2' });
    expect(out.undeclaredWrittenKeys).toBeUndefined();
  });

  it('a revert the provider answered with a replacement under the same id names nothing', async () => {
    const { recordAfterRollbackUpdate } = await import(
      '../../../src/deployment/rollback-executor/replay-retry.js'
    );
    const reverted = recordAfterRollbackUpdate(
      { ...restored, undeclaredWrittenKeys: ['LifecycleHookSpecificationList'] },
      { physicalId: restored.physicalId, wasReplaced: true }
    );
    // The old resource's names are dropped with the replacement...
    expect(reverted.undeclaredWrittenKeys).toBeUndefined();
    // ...and the re-read names nothing for the new resource.
    const out = await refreshOf(reverted);
    expect(out.undeclaredWrittenKeys).toBeUndefined();
  });

  it('a replacing revert whose re-read fails drops the old resource\'s baseline', async () => {
    const { recordAfterRollbackUpdate } = await import(
      '../../../src/deployment/rollback-executor/replay-retry.js'
    );
    const { withRefreshedObservedBaseline } = await import(
      '../../../src/deployment/rollback-executor/replay-observed-refresh.js'
    );
    const reverted = recordAfterRollbackUpdate(restored, {
      physicalId: restored.physicalId,
      wasReplaced: true,
    });
    const out = await withRefreshedObservedBaseline(reverted, {
      provider: {
        readCurrentState: async () => {
          throw new Error('throttled');
        },
      } as never,
      routedTo: 'sdk',
      op: { logicalId: 'Parent', resourceType: restored.resourceType },
      desiredProps: restored.properties,
      restored,
      stateResources: {},
      secrets: new Map(),
      noEcho: { substituted: [] },
      mask: (text: string) => text,
      logger: { debug: () => {} },
      inScope: (fn) => fn(),
      capture: undefined,
      publicTokens: new Set(),
    });
    // No stale empty key can be named against the new resource later.
    expect(out.observedProperties).toBeUndefined();
    expect(out.undeclaredWrittenKeys).toBeUndefined();
  });
});

describe('the in-place mark the drain keys on (#8255)', () => {
  it('ownWriteSentOf marks only an in-place update', async () => {
    const { ownWriteSentOf } = await import(
      '../../../src/deployment/deploy-engine/own-write-omissions.js'
    );
    expect(ownWriteSentOf({ sentTopLevelKeys: ['A'] }, {})?.inPlace).toBe(true);
    expect(ownWriteSentOf({}, {})?.inPlace).toBe(true);
    expect(ownWriteSentOf({ sentTopLevelKeys: ['A'], wasReplaced: true }, {})?.inPlace).toBeUndefined();
    expect(ownWriteSentOf({ sentTopLevelKeys: ['A'] })?.inPlace).toBeUndefined();
  });
});
