import { describe, it, expect, vi } from 'vite-plus/test';
import fc from 'fast-check';
import {
  IMPLICIT_DELETE_DEPENDENCIES,
  IMPLICIT_DELETE_EDGE_KINDS,
  advisoryTypePairEdges,
  computeImplicitDeleteEdges,
  retainedReferences,
  type DeleteOrderingResource,
} from '../../../src/analyzer/implicit-delete-deps.js';
import { buildDeleteGraph } from '../../../src/cli/commands/destroy-runner/under-lock-steps.js';
import { scheduleSupersededDeletes } from '../../../src/cli/commands/destroy-runner/superseded-schedule.js';
import { holdRemovalsOfKeptRows } from '../../../src/deployment/deploy-engine/nested-cleanup.js';
import { buildDeletionDependencies } from '../../../src/deployment/deploy-engine/dependencies.js';
import {
  cleanupDeleteOrder,
  removalNodeId,
} from '../../../src/deployment/deploy-engine/replacement/cleanup-order.js';
import { sortRollbackCreates } from '../../../src/deployment/rollback-executor/plan.js';
import type { StackState, SupersededResourceRecord } from '../../../src/types/state.js';

/**
 * go-to-k/cdkd#7888: an implicit delete edge (a type pair of
 * `IMPLICIT_DELETE_DEPENDENCIES`, or a per-resource kind of
 * `IMPLICIT_DELETE_EDGE_KINDS`) never makes a delete graph cyclic. For every
 * entry, a recorded graph deletes the edge's `after` resource FIRST (it
 * depends on the `before` one, directly or through another resource), and
 * every delete graph built from the records — `cdkd destroy` /
 * `cdkd state destroy` (`buildDeleteGraph`), the deploy's removal order
 * (`buildDeletionDependencies`), its cleanup pass (`cleanupDeleteOrder`) and a
 * rollback's CREATE deletes (`sortRollbackCreates`, per-resource kinds only) —
 * still builds and keeps the recorded order. A control without the
 * contradiction shows each edge is applied.
 */

const logger = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };

/** A type no rule names, for the resource between the two. */
const NEUTRAL = 'AWS::SSM::Parameter';

type Records = Record<string, DeleteOrderingResource>;

function stateOf(resources: Records): StackState {
  return {
    version: 18,
    stackName: 'S',
    region: 'us-east-1',
    resources: Object.fromEntries(
      Object.entries(resources).map(([id, r]) => [
        id,
        {
          physicalId: r.physicalId ?? `${id.toLowerCase()}-physical`,
          resourceType: r.resourceType,
          properties: r.properties ?? {},
          ...(r.observedProperties !== undefined && { observedProperties: r.observedProperties }),
          dependencies: [...(r.dependencies ?? [])],
        },
      ])
    ),
    outputs: {},
    lastModified: 0,
  } as unknown as StackState;
}

/** `after` depends on `before`: directly, or through a neutral resource. */
function contradicted(records: Records, before: string, after: string, via: boolean): Records {
  const out: Records = { ...records };
  const a = out[after]!;
  if (via) {
    out['Between'] = { resourceType: NEUTRAL, dependencies: [before] };
    out[after] = { ...a, dependencies: [...(a.dependencies ?? []), 'Between'] };
  } else {
    out[after] = { ...a, dependencies: [...(a.dependencies ?? []), before] };
  }
  return out;
}

/** The deletion step of each id in `buildDeleteGraph`'s levels (reverse of creation). */
function destroyStep(state: StackState): Map<string, number> {
  const { executionLevels } = buildDeleteGraph(state, logger as never);
  const step = new Map<string, number>();
  executionLevels.forEach((level, index) => {
    for (const id of level) step.set(id, executionLevels.length - 1 - index);
  });
  return step;
}

/** The order a rollback deletes every record in, all as created by the failed deploy. */
function rollbackOrder(state: StackState, reverse: boolean): string[] {
  const ops = Object.entries(state.resources).map(([logicalId, r]) => ({
    logicalId,
    changeType: 'CREATE' as const,
    resourceType: r.resourceType,
  }));
  if (reverse) ops.reverse();
  return sortRollbackCreates(ops, state.resources).map((op) => op.logicalId);
}

/** Whether `waitsFor` (id -> ids deleted before it) holds a cycle. */
function hasCycle(waitsFor: ReadonlyMap<string, ReadonlySet<string>>): boolean {
  const state = new Map<string, 'open' | 'done'>();
  const visit = (id: string): boolean => {
    const s = state.get(id);
    if (s === 'open') return true;
    if (s === 'done') return false;
    state.set(id, 'open');
    for (const next of waitsFor.get(id) ?? []) if (visit(next)) return true;
    state.set(id, 'done');
    return false;
  };
  return [...waitsFor.keys()].some(visit);
}

/** Whether `first` is deleted before `id`, through `waitsFor` (id -> ids deleted before it). */
function waitsOn(
  waitsFor: ReadonlyMap<string, ReadonlySet<string>>,
  id: string,
  first: string
): boolean {
  const seen = new Set<string>();
  const queue = [id];
  while (queue.length > 0) {
    for (const next of waitsFor.get(queue.pop()!) ?? []) {
      if (next === first) return true;
      if (!seen.has(next)) queue.push(next), seen.add(next);
    }
  }
  return false;
}

/** Every check below, for one edge `before` -> `after` over `records`. */
/**
 * `perResource`: the edge is a per-resource kind, which a rollback's CREATE
 * deletes read too (#8608); a type pair is not applied there.
 */
function assertEveryGraph(
  records: Records,
  before: string,
  after: string,
  perResource = false
): void {
  // Control: without a contradiction the edge is applied everywhere.
  const control = stateOf(records);
  const controlStep = destroyStep(control);
  expect(controlStep.get(before)!).toBeLessThan(controlStep.get(after)!);
  const ids = new Set(Object.keys(records));
  expect(buildDeletionDependencies(ids, control, logger).get(after)).toContain(before);
  // A rollback deleting them all as this deploy's creates (#8608), in either
  // completion order.
  for (const reverse of perResource ? [false, true] : []) {
    const order = rollbackOrder(control, reverse);
    expect(order.indexOf(before)).toBeLessThan(order.indexOf(after));
  }

  for (const via of [false, true]) {
    const recorded = contradicted(records, before, after, via);
    const state = stateOf(recorded);
    // Destroy: builds, and deletes `after` (the dependent) first.
    const step = destroyStep(state);
    expect(step.get(after)!).toBeLessThan(step.get(before)!);

    // Deploy removal order: acyclic, recorded order kept.
    const all = new Set(Object.keys(recorded));
    const removal = buildDeletionDependencies(all, state, logger);
    expect(hasCycle(removal)).toBe(false);
    expect(waitsOn(removal, before, after)).toBe(true);

    // Rollback of creates: the recorded order survives.
    for (const reverse of [false, true]) {
      const order = rollbackOrder(state, reverse);
      expect(order.indexOf(after)).toBeLessThan(order.indexOf(before));
    }

    // Deploy cleanup pass over those removals: the recorded order survives.
    const nodes = Object.entries(recorded).map(([id, r]) => ({
      id: removalNodeId(id),
      kind: 'removal' as const,
      logicalId: id,
      resourceType: r.resourceType,
      dependencies: r.dependencies ?? [],
      physicalId: state.resources[id]!.physicalId,
      retainedRefs: retainedReferences(r),
      ...(r.properties !== undefined && { properties: r.properties }),
    }));
    const waitsFor = cleanupDeleteOrder(nodes, removal);
    expect(hasCycle(waitsFor)).toBe(false);
    expect(waitsOn(waitsFor, removalNodeId(before), removalNodeId(after))).toBe(true);

    // Old copies (deferred): the cleanup's own recorded, per-resource and
    // type-pair edges are judged here (two removals take `removal` alone).
    const deferred = nodes.map((node) => ({
      ...node,
      id: `old#${node.logicalId}`,
      kind: 'deferred' as const,
    }));
    const deferredWaits = cleanupDeleteOrder(deferred);
    expect(hasCycle(deferredWaits)).toBe(false);
    expect(waitsOn(deferredWaits, `old#${before}`, `old#${after}`)).toBe(true);
  }
}

describe('every type pair is advisory (go-to-k/cdkd#7888)', () => {
  const pairs = Object.entries(IMPLICIT_DELETE_DEPENDENCIES).flatMap(([later, earlier]) =>
    earlier.map((first) => [first, later] as const)
  );

  it('covers the whole table', () => {
    // A literal floor: the table holding fewer pairs is a change to review here.
    expect(pairs.length).toBeGreaterThanOrEqual(19);
  });

  it.each(pairs)('%s before %s yields to a recorded order', (firstType, laterType) => {
    assertEveryGraph(
      { First: { resourceType: firstType }, Later: { resourceType: laterType } },
      'First',
      'Later'
    );
  });
});

describe('two type pairs never close a cycle between them (go-to-k/cdkd#7888)', () => {
  // Pair A (FirstA before LaterA) and pair B (FirstB before LaterB), each
  // consistent with the records alone: LaterA depends (through a neutral
  // resource) on FirstB, and LaterB on FirstA. Together the two pair edges
  // close FirstA -> LaterA -> FirstB -> LaterB -> FirstA.
  const pairs = Object.entries(IMPLICIT_DELETE_DEPENDENCIES).flatMap(([later, earlier]) =>
    earlier.map((first) => [first, later] as const)
  );
  const chains = pairs.flatMap((a) =>
    pairs
      .filter((b) => new Set([...a, ...b]).size === 4)
      .map((b) => [`${a[0]} before ${a[1]}`, `${b[0]} before ${b[1]}`, a, b] as const)
  );

  it('covers pair chains', () => {
    expect(chains.length).toBeGreaterThanOrEqual(100);
  });

  it.each(chains)('%s with %s', (_a, _b, [firstA, laterA], [firstB, laterB]) => {
    const records: Records = {
      FirstA: { resourceType: firstA },
      LaterA: { resourceType: laterA, dependencies: ['ViaA'] },
      ViaA: { resourceType: NEUTRAL, dependencies: ['FirstB'] },
      FirstB: { resourceType: firstB },
      LaterB: { resourceType: laterB, dependencies: ['ViaB'] },
      ViaB: { resourceType: NEUTRAL, dependencies: ['FirstA'] },
    };
    const state = stateOf(records);
    const step = destroyStep(state);
    // The recorded order holds.
    expect(step.get('LaterA')!).toBeLessThan(step.get('FirstB')!);
    expect(step.get('LaterB')!).toBeLessThan(step.get('FirstA')!);
    const removal = buildDeletionDependencies(new Set(Object.keys(records)), state, logger);
    expect(hasCycle(removal)).toBe(false);
  });
});

describe('advisoryTypePairEdges reports what it drops (go-to-k/cdkd#7888)', () => {
  it('drops the contradicted pair edge, keeps the rest', () => {
    const before = new Map<string, Set<string>>([['Vpc', new Set(['Subnet'])]]);
    const { edges, dropped } = advisoryTypePairEdges(
      {
        Vpc: { resourceType: 'AWS::EC2::VPC' },
        Subnet: { resourceType: 'AWS::EC2::Subnet' },
        Sg: { resourceType: 'AWS::EC2::SecurityGroup' },
      },
      before
    );
    expect(dropped).toEqual([{ before: 'Subnet', after: 'Vpc' }]);
    expect(edges).toEqual([{ before: 'Sg', after: 'Vpc' }]);
    expect(before.get('Sg')).toEqual(new Set(['Vpc']));
  });
});

const policyArn =
  'arn:aws:resiliencehub:us-east-1:<ACCOUNT_ID>:resiliency-policy/00000000-0000-0000-0000-000000000001';

/**
 * Per kind: records producing exactly the edge `before` -> `after`. A kind
 * added to `IMPLICIT_DELETE_EDGE_KINDS` without a fixture here fails below.
 */
const KIND_FIXTURES: Record<string, { records: Records; before: string; after: string }> = {
  'access-key-literal-user': {
    records: {
      Key: { resourceType: 'AWS::IAM::AccessKey', properties: { UserName: 'alice' } },
      User: { resourceType: 'AWS::IAM::User', physicalId: 'alice' },
    },
    before: 'Key',
    after: 'User',
  },
  'composite-alarm-rule': {
    records: {
      Composite: {
        resourceType: 'AWS::CloudWatch::CompositeAlarm',
        properties: { AlarmRule: 'ALARM("child-alarm")' },
      },
      Child: { resourceType: 'AWS::CloudWatch::Alarm', physicalId: 'child-alarm' },
    },
    before: 'Composite',
    after: 'Child',
  },
  'custom-resource-runtime': {
    records: {
      Cr: { resourceType: 'Custom::Thing', dependencies: ['Handler'] },
      Handler: { resourceType: 'AWS::Lambda::Function', dependencies: ['Role'] },
      Role: { resourceType: 'AWS::IAM::Role' },
      Grants: { resourceType: 'AWS::IAM::Policy', dependencies: ['Role'] },
    },
    before: 'Cr',
    after: 'Grants',
  },
  'ecs-service-runtime': {
    records: {
      Service: { resourceType: 'AWS::ECS::Service', dependencies: ['Provider'] },
      Provider: { resourceType: 'AWS::ECS::CapacityProvider', dependencies: ['Asg'] },
      Asg: { resourceType: 'AWS::AutoScaling::AutoScalingGroup', dependencies: ['Subnet'] },
      Subnet: { resourceType: 'AWS::EC2::Subnet', dependencies: ['Vpc'] },
      Vpc: { resourceType: 'AWS::EC2::VPC' },
      Table: { resourceType: 'AWS::EC2::RouteTable', dependencies: ['Vpc'] },
      Route: { resourceType: 'AWS::EC2::Route', dependencies: ['Table'] },
    },
    before: 'Service',
    after: 'Route',
  },
  'connect-campaigns': {
    records: {
      Campaign: {
        resourceType: 'AWS::ConnectCampaignsV2::Campaign',
        properties: { ConnectInstanceId: 'instance-a' },
      },
      Onboarding: {
        resourceType: 'AWS::ConnectCampaignsV2::InstanceOnboarding',
        physicalId: 'instance-a',
        properties: { ConnectInstanceId: 'instance-a' },
      },
    },
    before: 'Campaign',
    after: 'Onboarding',
  },
  'ses-contact-list': {
    records: {
      ConfigSet: {
        resourceType: 'AWS::SES::ConfigurationSet',
        properties: { ContactListOptions: { ListManagementOptions: { ContactListName: 'news' } } },
      },
      List: { resourceType: 'AWS::SES::ContactList', physicalId: 'news' },
    },
    before: 'ConfigSet',
    after: 'List',
  },
  'nat-held-address': {
    records: {
      Nat: { resourceType: 'AWS::EC2::NatGateway' },
      Address: { resourceType: 'AWS::EC2::EIP' },
    },
    before: 'Nat',
    after: 'Address',
  },
  'stage-canary': {
    records: {
      Stage: {
        resourceType: 'AWS::ApiGateway::Stage',
        properties: { RestApiId: 'api', CanarySetting: { PercentTraffic: 10 } },
      },
      Deployment: {
        resourceType: 'AWS::ApiGateway::Deployment',
        properties: { RestApiId: 'api' },
      },
    },
    before: 'Stage',
    after: 'Deployment',
  },
  'retained-reference': {
    records: {
      App: {
        resourceType: 'AWS::ResilienceHub::App',
        observedProperties: { ResiliencyPolicyArn: policyArn },
      },
      Policy: { resourceType: 'AWS::ResilienceHub::ResiliencyPolicy', physicalId: policyArn },
    },
    before: 'App',
    after: 'Policy',
  },
  'lambda-vpc-eni': {
    records: {
      Fn: {
        resourceType: 'AWS::Lambda::Function',
        properties: { VpcConfig: { SubnetIds: ['subnet-0abc'], SecurityGroupIds: [] } },
      },
      Subnet: { resourceType: 'AWS::EC2::Subnet', physicalId: 'subnet-0abc' },
    },
    before: 'Fn',
    after: 'Subnet',
  },
  'anomaly-band-alarm': {
    records: {
      BandAlarm: {
        resourceType: 'AWS::CloudWatch::Alarm',
        properties: {
          ThresholdMetricId: 'ad1',
          Metrics: [{ Id: 'ad1', Expression: 'ANOMALY_DETECTION_BAND(m1, 2)' }],
        },
      },
      Detector: { resourceType: 'AWS::CloudWatch::AnomalyDetector' },
    },
    before: 'BandAlarm',
    after: 'Detector',
  },
};

describe('Connect campaign offboarding (#8313)', () => {
  it('matches a resolved ID even when the recorded template still contains a Ref', () => {
    const properties = { ConnectInstanceId: { Ref: 'Instance' } };
    const records: Records = {
      Onboarding: {
        resourceType: 'AWS::ConnectCampaignsV2::InstanceOnboarding',
        properties,
        physicalId: 'instance-a',
      },
      Integration: {
        resourceType: 'AWS::ConnectCampaignsV2::InstanceIntegration',
        properties,
        observedProperties: { ConnectInstanceId: 'instance-a' },
      },
      Campaign: {
        resourceType: 'AWS::ConnectCampaignsV2::Campaign',
        properties,
        observedProperties: { ConnectInstanceId: 'instance-b' },
      },
    };
    expect(computeImplicitDeleteEdges(records)).toEqual([{ before: 'Integration', after: 'Onboarding' }]);
  });

  it('orders every campaign and integration only before its own instance', () => {
    fc.assert(fc.property(
      fc.array(fc.tuple(fc.boolean(), fc.integer({ min: 0, max: 2 })), { minLength: 1, maxLength: 12 }),
      (users) => {
        const records: Records = {};
        const expected: string[] = [];
        for (const [i, [integration, instance]] of users.entries()) {
          records[`Child${i}`] = {
            resourceType: integration
              ? 'AWS::ConnectCampaignsV2::InstanceIntegration'
              : 'AWS::ConnectCampaignsV2::Campaign',
            properties: { ConnectInstanceId: `instance-${instance}` },
          };
          // The third instance is outside this delete set.
          if (instance < 2) expected.push(`Child${i}->Parent${instance}`);
        }
        for (const i of [0, 1]) {
          records[`Parent${i}`] = {
            resourceType: 'AWS::ConnectCampaignsV2::InstanceOnboarding',
            physicalId: `instance-${i}`,
            properties: { ConnectInstanceId: `instance-${i}` },
          };
        }
        const actual = computeImplicitDeleteEdges(records).map(({ before, after }) => `${before}->${after}`);
        expect(actual.sort()).toEqual(expected.sort());
      }
    ));
  });

  it('does not order unrelated instances or unresolved identifiers together', () => {
    for (const value of [undefined, '', '***', { Ref: 'Instance' }]) {
      const properties = { ConnectInstanceId: value };
      expect(computeImplicitDeleteEdges({
        Onboarding: { resourceType: 'AWS::ConnectCampaignsV2::InstanceOnboarding', properties },
        Campaign: { resourceType: 'AWS::ConnectCampaignsV2::Campaign', properties },
      })).toEqual([]);
    }
  });
});

describe('every per-resource edge kind yields to a recorded order (go-to-k/cdkd#7888)', () => {
  it('has a fixture for every kind', () => {
    expect(Object.keys(KIND_FIXTURES).sort()).toEqual(
      IMPLICIT_DELETE_EDGE_KINDS.map((kind) => kind.name).sort()
    );
  });

  it.each(IMPLICIT_DELETE_EDGE_KINDS.map((kind) => [kind.name, kind] as const))(
    '%s',
    (name, kind) => {
      const { records, before, after } = KIND_FIXTURES[name]!;
      // The fixture reaches this kind.
      expect(kind.compute(records, records, [])).toContainEqual({ before, after });
      expect(computeImplicitDeleteEdges(records)).toContainEqual({ before, after });
      assertEveryGraph(records, before, after, true);
    }
  );
});

describe('the ecs-bluegreen lifecycle-hook shape destroys (go-to-k/cdkd#7888)', () => {
  // A non-VPC hook Lambda whose role policy names it, under the service's
  // security group by `service.node.addDependency(hookRole)`; beside it a VPC
  // Lambda in the same subnet and security group.
  const records: Records = {
    Vpc: { resourceType: 'AWS::EC2::VPC', physicalId: 'vpc-0aaa' },
    Subnet: { resourceType: 'AWS::EC2::Subnet', physicalId: 'subnet-0aaa', dependencies: ['Vpc'] },
    HookRole: { resourceType: 'AWS::IAM::Role' },
    HookFn: { resourceType: 'AWS::Lambda::Function', dependencies: ['HookRole'] },
    HookRoleDefaultPolicy: {
      resourceType: 'AWS::IAM::Policy',
      dependencies: ['HookRole', 'HookFn'],
    },
    SvcSecurityGroup: {
      resourceType: 'AWS::EC2::SecurityGroup',
      physicalId: 'sg-0aaa',
      dependencies: ['Vpc', 'HookRole', 'HookRoleDefaultPolicy'],
    },
    VpcFn: {
      resourceType: 'AWS::Lambda::Function',
      properties: { VpcConfig: { SubnetIds: ['subnet-0aaa'], SecurityGroupIds: ['sg-0aaa'] } },
      dependencies: ['HookRole'],
    },
  };

  it('builds the destroy graph, recorded order kept, VPC Lambda before its subnet and SG', () => {
    const step = destroyStep(stateOf(records));
    expect(step.get('SvcSecurityGroup')!).toBeLessThan(step.get('HookRoleDefaultPolicy')!);
    expect(step.get('HookRoleDefaultPolicy')!).toBeLessThan(step.get('HookFn')!);
    expect(step.get('VpcFn')!).toBeLessThan(step.get('Subnet')!);
    expect(step.get('VpcFn')!).toBeLessThan(step.get('SvcSecurityGroup')!);
    // The advisory VPC pair still holds.
    expect(step.get('SvcSecurityGroup')!).toBeLessThan(step.get('Vpc')!);
    expect(step.get('Subnet')!).toBeLessThan(step.get('Vpc')!);
  });

  it('builds the deploy removal order without a cycle', () => {
    const state = stateOf(records);
    const removal = buildDeletionDependencies(new Set(Object.keys(records)), state, logger);
    expect(hasCycle(removal)).toBe(false);
    expect(waitsOn(removal, 'HookFn', 'SvcSecurityGroup')).toBe(true);
    expect(waitsOn(removal, 'Subnet', 'VpcFn')).toBe(true);
  });
});

describe('an old VPC Lambda keeps its ENI order without the type pair (go-to-k/cdkd#7888)', () => {
  it('destroy: an old subnet a stack VPC Lambda names by physical id goes after it', () => {
    const state = stateOf({
      Vpc: { resourceType: 'AWS::EC2::VPC' },
      Fn: {
        resourceType: 'AWS::Lambda::Function',
        properties: { VpcConfig: { SubnetIds: ['subnet-old'] } },
      },
      Param: { resourceType: NEUTRAL, dependencies: ['Fn'] },
    });
    const row = {
      logicalId: 'Subnet',
      state: {
        physicalId: 'subnet-old',
        resourceType: 'AWS::EC2::Subnet',
        properties: {},
        dependencies: ['Vpc'],
      },
    } as unknown as SupersededResourceRecord;
    const { slots } = scheduleSupersededDeletes(
      { ...state, supersededResources: [row] } as StackState,
      buildDeleteGraph(state, logger as never),
      new Set()
    );
    // Fn and Vpc shared a level. There is no cycle: Fn -> old Subnet -> Vpc.
    expect(slots).toEqual([[], [], [row], []]);
  });

  it('deploy: a kept old VPC Lambda holds a removed security group its VpcConfig names', () => {
    const row = {
      logicalId: 'Fn',
      state: {
        physicalId: 'fn-old',
        resourceType: 'AWS::Lambda::Function',
        properties: { VpcConfig: { SubnetIds: ['subnet-1'], SecurityGroupIds: ['sg-1'] } },
        dependencies: ['Role'],
      },
    } as unknown as SupersededResourceRecord;
    const removal = (logicalId: string, resourceType: string, physicalId: string) => ({
      logicalId,
      resourceType,
      physicalId,
      dependencies: [],
      remove: async () => {},
    });
    const removals = {
      removals: [removal('Sg', 'AWS::EC2::SecurityGroup', 'sg-1'), removal('Param', NEUTRAL, 'p')],
      order: new Map(),
      unsent: () => {},
      held: new Map<string, string>(),
    };
    holdRemovalsOfKeptRows([row], removals);
    expect([...removals.held]).toEqual([['Sg', 'Fn']]);
  });
});

describe('SES contact list deletion (#9678)', () => {
  const named = (name: unknown): Record<string, unknown> => ({
    ContactListOptions: { ListManagementOptions: { ContactListName: name } },
  });
  const edges = (set: Partial<DeleteOrderingResource>): unknown[] =>
    IMPLICIT_DELETE_EDGE_KINDS.find((kind) => kind.name === 'ses-contact-list')!.compute(
      {
        ConfigSet: { resourceType: 'AWS::SES::ConfigurationSet', ...set },
        List: { resourceType: 'AWS::SES::ContactList', physicalId: 'news' },
      } as Record<string, DeleteOrderingResource>,
      {},
      []
    );
  const ordered = [{ before: 'ConfigSet', after: 'List' }];

  it('orders by the declared or the observed name', () => {
    expect(edges({ properties: named('news') })).toEqual(ordered);
    expect(edges({ observedProperties: named('news') })).toEqual(ordered);
    expect(edges({ properties: named({ Ref: 'List' }), observedProperties: named('news') })).toEqual(ordered);
  });

  it('adds nothing for another list, no options, or a malformed bag', () => {
    expect(edges({ properties: named('other') })).toEqual([]);
    expect(edges({ properties: {} })).toEqual([]);
    expect(edges({ properties: { ContactListOptions: null } })).toEqual([]);
    expect(edges({ properties: { ContactListOptions: { ListManagementOptions: null } } })).toEqual([]);
  });
});
