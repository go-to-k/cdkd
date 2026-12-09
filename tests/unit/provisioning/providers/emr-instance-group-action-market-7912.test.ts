import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

/**
 * go-to-k/cdkd#7912: an instance group's `AutoScalingPolicy.Rules[].Action.Market`
 * never reaches EMR. CloudFormation accepts the member and EMR keeps none on
 * an instance group, while sending it makes `AddInstanceGroups` refuse the
 * group ("Auto Scaling Action parameter MarketType is only required for
 * Instance Fleets.").
 *
 * Generated over the policy's rule space (rule count x each rule's Action
 * shape) and driven through EVERY entry point that sends an instance-group
 * policy, each by its own input selection: the InstanceGroupConfig's create
 * (`AddInstanceGroups`) and update (`PutAutoScalingPolicy`), and the Cluster's
 * create (`RunJobFlow`, master / core / task groups) and update (the core
 * group's policy change, delegated to `PutAutoScalingPolicy`). Each sent policy
 * must equal the declared one minus `Action.Market` exactly, so every other
 * member still arrives.
 */

const mockSend = vi.hoisted(() => vi.fn());

vi.mock('@aws-sdk/client-emr', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-emr')>();
  return {
    ...actual,
    EMRClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

vi.mock('../../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

import { EMRInstanceGroupConfigProvider } from '../../../../src/provisioning/providers/emr-instance-group-config-provider.js';
import { EMRClusterProvider } from '../../../../src/provisioning/providers/emr-cluster-provider.js';
import { toSdkInstanceGroupAutoScalingPolicy } from '../../../../src/provisioning/emr-configuration.js';

const CLUSTER_ID = 'j-1A2B3C4D5E6F7';
const GROUP_ID = 'ig-ABCDEF123456';

const SIMPLE = { AdjustmentType: 'CHANGE_IN_CAPACITY', ScalingAdjustment: 1, CoolDown: 300 };
const TRIGGER = {
  CloudWatchAlarmDefinition: {
    ComparisonOperator: 'LESS_THAN',
    EvaluationPeriods: 1,
    MetricName: 'YARNMemoryAvailablePercentage',
    Namespace: 'AWS/ElasticMapReduce',
    Period: 300,
    Statistic: 'AVERAGE',
    Threshold: 15,
    Unit: 'PERCENT',
    Dimensions: [{ Key: 'JobFlowId', Value: CLUSTER_ID }],
  },
};

/** Each rule's Action shape: [label, the declared Action, the Action EMR must receive]. */
const ACTIONS: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
  ['Market ON_DEMAND', { Market: 'ON_DEMAND', SimpleScalingPolicyConfiguration: SIMPLE }, { SimpleScalingPolicyConfiguration: SIMPLE }],
  ['Market SPOT', { Market: 'SPOT', SimpleScalingPolicyConfiguration: SIMPLE }, { SimpleScalingPolicyConfiguration: SIMPLE }],
  ['no Market', { SimpleScalingPolicyConfiguration: SIMPLE }, { SimpleScalingPolicyConfiguration: SIMPLE }],
  ['Market alone', { Market: 'ON_DEMAND' }, {}],
];

interface PolicyCase {
  label: string;
  declared: Record<string, unknown>;
  expected: Record<string, unknown>;
}

/** Every rule list of 1-2 rules over `ACTIONS`, a Market in at least one rule. */
function policyCases(): PolicyCase[] {
  const out: PolicyCase[] = [];
  const lists: Array<Array<(typeof ACTIONS)[number]>> = [
    ...ACTIONS.map((a) => [a]),
    ...ACTIONS.flatMap((a) => ACTIONS.map((b) => [a, b])),
  ];
  for (const list of lists) {
    if (!list.some(([, declared]) => 'Market' in declared)) continue;
    const rule = (i: number, action: Record<string, unknown>) => ({
      Name: `rule-${String(i)}`,
      Description: 'd',
      Action: structuredClone(action),
      Trigger: structuredClone(TRIGGER),
    });
    out.push({
      label: list.map(([label]) => label).join(' + '),
      declared: {
        Constraints: { MinCapacity: 1, MaxCapacity: 4 },
        Rules: list.map(([, declared], i) => rule(i, declared)),
      },
      expected: {
        Constraints: { MinCapacity: 1, MaxCapacity: 4 },
        Rules: list.map(([, , expected], i) => rule(i, expected)),
      },
    });
  }
  return out;
}

const CASES = policyCases();

/** Every `AutoScalingPolicy` member anywhere in a sent command input. */
function sentPolicies(): unknown[] {
  const found: unknown[] = [];
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(walk);
      return;
    }
    if (typeof value !== 'object' || value === null) return;
    for (const [key, member] of Object.entries(value)) {
      if (key === 'AutoScalingPolicy') found.push(member);
      walk(member);
    }
  };
  for (const [command] of mockSend.mock.calls as Array<[{ input?: unknown }]>) walk(command.input);
  return found;
}

/** Route by command class name; a function value is called per send. */
function routeSend(routes: Record<string, unknown>): void {
  mockSend.mockImplementation((command: object) => {
    const name = command.constructor.name;
    if (!(name in routes)) return Promise.reject(new Error(`Unexpected command: ${name}`));
    const value = routes[name];
    return Promise.resolve(typeof value === 'function' ? (value as () => unknown)() : value);
  });
}

const attachedGroup = (id: string, type: string) => ({
  Id: id,
  Name: type === 'CORE' ? 'Core' : 'task-group',
  InstanceGroupType: type,
  RunningInstanceCount: 1,
  RequestedInstanceCount: 1,
  Status: { State: 'RUNNING' },
  AutoScalingPolicy: { Status: { State: 'ATTACHED' } },
});

const GROUP_PROPS = {
  JobFlowId: CLUSTER_ID,
  InstanceRole: 'TASK',
  InstanceType: 'm5.xlarge',
  InstanceCount: 1,
  Name: 'task-group',
  Market: 'ON_DEMAND',
};

const CLUSTER_PROPS = (instances: Record<string, unknown>) => ({
  Name: 'my-emr-cluster',
  ReleaseLabel: 'emr-7.2.0',
  ServiceRole: 'EMR_DefaultRole',
  JobFlowRole: 'EMR_EC2_DefaultRole',
  AutoScalingRole: 'EMR_AutoScaling_DefaultRole',
  Instances: { Ec2SubnetId: 'subnet-abc', KeepJobFlowAliveWhenNoSteps: true, ...instances },
});

const group = (extra: Record<string, unknown> = {}) => ({
  InstanceCount: 1,
  InstanceType: 'm5.xlarge',
  ...extra,
});

/** The entry points, each fed `policy` through its own input selection. */
const ENTRY_POINTS: Array<{
  name: string;
  /** How many policies the entry point sends for one declared policy. */
  sends: number;
  run: (policy: Record<string, unknown>) => Promise<unknown>;
}> = [
  {
    name: 'InstanceGroupConfig create (AddInstanceGroups)',
    sends: 1,
    run: (policy) => {
      routeSend({
        AddInstanceGroupsCommand: { JobFlowId: CLUSTER_ID, InstanceGroupIds: [GROUP_ID] },
        ListInstanceGroupsCommand: { InstanceGroups: [attachedGroup(GROUP_ID, 'TASK')] },
      });
      return new EMRInstanceGroupConfigProvider({ pollIntervalMs: 0, maxWaitMs: 5000 }).create(
        'Grp',
        'AWS::EMR::InstanceGroupConfig',
        { ...GROUP_PROPS, AutoScalingPolicy: policy }
      );
    },
  },
  {
    name: 'InstanceGroupConfig update (PutAutoScalingPolicy)',
    sends: 1,
    run: (policy) => {
      routeSend({
        PutAutoScalingPolicyCommand: {},
        ListInstanceGroupsCommand: { InstanceGroups: [attachedGroup(GROUP_ID, 'TASK')] },
      });
      return new EMRInstanceGroupConfigProvider({ pollIntervalMs: 0, maxWaitMs: 5000 }).update(
        'Grp',
        GROUP_ID,
        'AWS::EMR::InstanceGroupConfig',
        { ...GROUP_PROPS, AutoScalingPolicy: policy },
        GROUP_PROPS
      );
    },
  },
  {
    name: 'Cluster create (RunJobFlow master / core / task groups)',
    sends: 3,
    run: (policy) => {
      routeSend({
        RunJobFlowCommand: { JobFlowId: CLUSTER_ID },
        DescribeClusterCommand: {
          Cluster: { Id: CLUSTER_ID, Name: 'my-emr-cluster', Status: { State: 'WAITING' } },
        },
      });
      return new EMRClusterProvider({ pollIntervalMs: 0, maxWaitMs: 5000 }).create(
        'MyCluster',
        'AWS::EMR::Cluster',
        CLUSTER_PROPS({
          MasterInstanceGroup: group({ AutoScalingPolicy: policy }),
          CoreInstanceGroup: group({ AutoScalingPolicy: policy }),
          TaskInstanceGroups: [group({ Name: 'task-group', AutoScalingPolicy: policy })],
        })
      );
    },
  },
  {
    name: 'Cluster update (core group policy, delegated PutAutoScalingPolicy)',
    sends: 1,
    run: (policy) => {
      routeSend({
        ListInstanceGroupsCommand: { InstanceGroups: [attachedGroup('ig-core', 'CORE')] },
        PutAutoScalingPolicyCommand: {},
        DescribeClusterCommand: {
          Cluster: { Id: CLUSTER_ID, Name: 'my-emr-cluster', Status: { State: 'WAITING' } },
        },
      });
      return new EMRClusterProvider({ pollIntervalMs: 0, maxWaitMs: 5000 }).update(
        'MyCluster',
        CLUSTER_ID,
        'AWS::EMR::Cluster',
        CLUSTER_PROPS({ CoreInstanceGroup: group({ Name: 'Core', AutoScalingPolicy: policy }) }),
        CLUSTER_PROPS({ CoreInstanceGroup: group({ Name: 'Core' }) })
      );
    },
  },
];

describe('instance-group AutoScalingPolicy Action.Market never reaches EMR (go-to-k/cdkd#7912)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('generates a case for every rule-list shape carrying a Market', () => {
    // 4 one-rule lists minus "no Market", 16 two-rule lists minus both "no Market".
    expect(CASES).toHaveLength(3 + 15);
  });

  for (const entry of ENTRY_POINTS) {
    for (const c of CASES) {
      it(`${entry.name}: ${c.label}`, async () => {
        const declared = structuredClone(c.declared);
        await entry.run(declared);
        const sent = sentPolicies();
        expect(sent).toHaveLength(entry.sends);
        for (const policy of sent) expect(policy).toEqual(c.expected);
        // The template's bag is not mutated by the conversion.
        expect(declared).toEqual(c.declared);
      });
    }
  }

  it('sends no Put when only a rule Action.Market changed (compared as sent)', async () => {
    for (const c of CASES) {
      mockSend.mockReset();
      routeSend({ ListInstanceGroupsCommand: { InstanceGroups: [attachedGroup(GROUP_ID, 'TASK')] } });
      await new EMRInstanceGroupConfigProvider({ pollIntervalMs: 0, maxWaitMs: 5000 }).update(
        'Grp',
        GROUP_ID,
        'AWS::EMR::InstanceGroupConfig',
        { ...GROUP_PROPS, AutoScalingPolicy: structuredClone(c.declared) },
        { ...GROUP_PROPS, AutoScalingPolicy: structuredClone(c.expected) }
      );
      expect(mockSend).not.toHaveBeenCalled();
    }
  });

  it('compares drift with a declared Action.Market dropped, idempotently, on both sides', () => {
    const provider = new EMRInstanceGroupConfigProvider({ pollIntervalMs: 0 });
    for (const c of CASES) {
      const declared = { ...GROUP_PROPS, AutoScalingPolicy: structuredClone(c.declared) };
      const once = provider.canonicalizeDriftProperties('AWS::EMR::InstanceGroupConfig', declared);
      expect(once).toEqual({ ...GROUP_PROPS, AutoScalingPolicy: c.expected });
      expect(provider.canonicalizeDriftProperties('AWS::EMR::InstanceGroupConfig', once)).toEqual(once);
      expect(declared.AutoScalingPolicy).toEqual(c.declared);
    }
    const noMarket = { ...GROUP_PROPS, AutoScalingPolicy: CASES[0]!.expected };
    expect(provider.canonicalizeDriftProperties('AWS::EMR::InstanceGroupConfig', noMarket)).toBe(noMarket);
    const noPolicy = { ...GROUP_PROPS };
    expect(provider.canonicalizeDriftProperties('AWS::EMR::InstanceGroupConfig', noPolicy)).toBe(noPolicy);
    const other = { AutoScalingPolicy: CASES[0]!.declared };
    expect(provider.canonicalizeDriftProperties('AWS::EMR::InstanceFleetConfig', other)).toBe(other);
  });

  it('passes a policy without Rules, a non-object rule or Action, and undefined through as they are', () => {
    expect(toSdkInstanceGroupAutoScalingPolicy(undefined)).toBeUndefined();
    const noRules = { Constraints: { MinCapacity: 1, MaxCapacity: 2 } };
    expect(toSdkInstanceGroupAutoScalingPolicy(noRules)).toBe(noRules);
    const intrinsic = { 'Fn::GetAtt': ['X', 'Y'] };
    expect(toSdkInstanceGroupAutoScalingPolicy(intrinsic)).toBe(intrinsic);
    const odd = { Rules: ['not-a-rule', { Name: 'r', Action: 'not-an-action' }] };
    expect(toSdkInstanceGroupAutoScalingPolicy(odd)).toEqual(odd);
  });
});
