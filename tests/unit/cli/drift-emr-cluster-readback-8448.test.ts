import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';

// go-to-k/cdkd#8448: `cdkd drift` compares the `AWS::EMR::Cluster` members the
// reads return, which the provider used to declare unreadable. Real
// `cdkd drift`, real EMR cluster provider, a mocked EMR client answering as
// AWS did for a throwaway emr-7.14.0 cluster (us-east-1, 2026-12-17): the
// measured DescribeCluster / ListInstanceGroups answers, an out-of-band
// ModifyInstanceGroups of the master group's configurations, and an
// out-of-band SetKeepJobFlowAliveWhenNoSteps(false) reading back as
// AutoTerminate: true. The task group's auto-scaling rule carries EMR's
// documented defaults (no core or task group was measured).
//
// go-to-k/cdkd#8510: the template also declares `Steps` and
// `BootstrapActions`, answered by ListSteps / ListBootstrapActions as EMR did
// for a throwaway emr-7.14.0 cluster (us-east-1, 2026-12-17): newest first,
// an omitted ActionOnFailure as TERMINATE_CLUSTER, omitted Args / Properties
// as [] / {}, and every step submitted later listed too.

const logged = vi.hoisted(() => ({ lines: [] as string[] }));
vi.mock('../../../src/utils/logger.js', () => {
  const log = (...args: unknown[]) => {
    logged.lines.push(args.map(String).join(' '));
  };
  const logger = {
    setLevel: vi.fn(),
    getLevel: () => 'info',
    debug: log,
    info: log,
    warn: log,
    error: log,
  };
  return { reserveStdoutForPayload: vi.fn(), getLogger: () => ({ ...logger, child: () => logger }) };
});
vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(() => ({
    get s3() {
      return {};
    },
    get iam() {
      return { send: vi.fn() };
    },
    clientsForRegion: () => ({}),
    destroy: vi.fn(),
  })),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (_clients: unknown, fn: () => unknown) => fn(),
  getAwsClients: () => ({ clientsForRegion: () => ({}) }),
}));

const mockGetState = vi.fn<() => Promise<{ state: StackState; etag: string } | null>>();
const saved = vi.hoisted(() => vi.fn());
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getState: mockGetState,
    listStacks: vi.fn(async () => [{ stackName: 'TestStack', region: 'us-east-1' }]),
    verifyBucketExists: vi.fn(async () => undefined),
    saveState: (...args: unknown[]) => saved(...args),
  })),
}));
vi.mock('../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    acquireLock: vi.fn(async () => true),
    getLockInfo: vi.fn(async () => undefined),
    releaseLock: vi.fn(async () => undefined),
  })),
}));

const registry = vi.hoisted(() => ({ provider: undefined as unknown }));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProvider: () => registry.provider,
    getProviderFor: () => ({ provider: registry.provider, provisionedBy: 'sdk' }),
    shouldSkipResource: () => false,
    setCustomResourceResponseBucket: vi.fn(),
  })),
}));
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: vi.fn(() => ({ readCurrentState: vi.fn(async () => undefined) })),
}));
vi.mock('../../../src/provisioning/write-only-properties.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/provisioning/write-only-properties.js')>();
  return {
    ...actual,
    tryGetTopLevelWriteOnlyProperties: vi.fn(async (type: string) =>
      actual.getSnapshotTopLevelWriteOnlyProperties(type)
    ),
  };
});

const emrSend = vi.hoisted(() => vi.fn());
vi.mock('@aws-sdk/client-emr', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-emr')>()),
  EMRClient: function EMRClient() {
    return { send: emrSend, config: { region: async () => 'us-east-1' } };
  },
}));
vi.mock('@aws-sdk/client-sts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-sts')>()),
  STSClient: function STSClient() {
    return { send: async () => ({ Account: '000000000000' }), config: {} };
  },
}));

import { createDriftCommand } from '../../../src/cli/commands/drift.js';
import { clearWriteOnlyDriftPathsCache } from '../../../src/cli/commands/drift/baseline-keys.js';
import { EMRClusterProvider } from '../../../src/provisioning/providers/emr-cluster-provider.js';

const ID = 'j-02802469TMHB9W5NLFR';
const KDC_PASSWORD = 'kdc-admin-password-8448';

/** The live cluster, as the measured DescribeCluster answered it. */
const live = vi.hoisted(() => ({
  cluster: {} as Record<string, unknown>,
  groups: [] as unknown[],
  steps: [] as Array<Record<string, unknown>>,
  actions: [] as Array<Record<string, unknown>>,
}));

const yarnSite = (value: string) => [
  { Classification: 'yarn-site', Properties: { 'yarn.nodemanager.vmem-check-enabled': value } },
];
const TASK_RULE_SENT = {
  Name: 'never',
  Action: { SimpleScalingPolicyConfiguration: { ScalingAdjustment: 1 } },
  Trigger: {
    CloudWatchAlarmDefinition: {
      ComparisonOperator: 'LESS_THAN',
      MetricName: 'YARNMemoryAvailablePercentage',
      Period: 300,
      Threshold: 0,
    },
  },
};
/** The rule as EMR answers it: its documented defaults filled in. */
const TASK_RULE_READ = {
  Name: 'never',
  Action: {
    SimpleScalingPolicyConfiguration: {
      AdjustmentType: 'CHANGE_IN_CAPACITY',
      ScalingAdjustment: 1,
      CoolDown: 0,
    },
  },
  Trigger: {
    CloudWatchAlarmDefinition: {
      ComparisonOperator: 'LESS_THAN',
      EvaluationPeriods: 1,
      MetricName: 'YARNMemoryAvailablePercentage',
      Namespace: 'AWS/ElasticMapReduce',
      Period: 300,
      Statistic: 'AVERAGE',
      Threshold: 0,
      Dimensions: [{ Key: 'JobFlowId', Value: ID }],
    },
  },
};

function measuredLive(): void {
  live.cluster = {
    Id: ID,
    Name: 'emr',
    Status: { State: 'WAITING' },
    Ec2InstanceAttributes: {
      RequestedEc2SubnetIds: [],
      Ec2AvailabilityZone: 'us-east-1a',
      RequestedEc2AvailabilityZones: ['us-east-1a'],
      IamInstanceProfile: 'EMR_EC2_DefaultRole',
    },
    InstanceCollectionType: 'INSTANCE_GROUP',
    ReleaseLabel: 'emr-7.14.0',
    AutoTerminate: false,
    TerminationProtected: false,
    UnhealthyNodeReplacement: true,
    VisibleToAllUsers: true,
    Applications: [
      { Name: 'Hadoop', Version: '3.4.2' },
      { Name: 'AmazonCloudWatchAgent', Version: '1.300032.2' },
    ],
    Tags: [],
    ServiceRole: 'EMR_DefaultRole',
    Configurations: [
      { Classification: 'spark-defaults', Properties: { 'spark.executor.memory': '1g' } },
      {
        Classification: 'hadoop-env',
        Configurations: [{ Classification: 'export', Properties: { JAVA_OPTS_PROBE: '1' } }],
        Properties: {},
      },
    ],
    SecurityConfiguration: 'kerberos',
    AutoScalingRole: 'EMR_AutoScaling_DefaultRole',
    KerberosAttributes: { Realm: 'EC2.INTERNAL', KdcAdminPassword: '********' },
    StepConcurrencyLevel: 1,
    PlacementGroups: [],
    MonitoringConfiguration: {
      CloudWatchLogConfiguration: {
        Enabled: true,
        LogGroupName: '/emr',
        LogStreamNamePrefix: '',
        LogTypes: { SPARK_DRIVER: ['STDOUT', 'STDERR'], STEP_LOGS: ['STDOUT', 'STDERR'] },
      },
      S3LoggingConfiguration: {},
    },
    SessionEnabled: false,
  };
  // ListSteps answers newest first.
  live.steps = [
    {
      Id: 's-2',
      Name: 'probe',
      Config: { Jar: 'command-runner.jar', Properties: { a0: 'v0', k1: 'v1' }, Args: ['false'] },
      ActionOnFailure: 'CONTINUE',
      Status: { State: 'FAILED' },
    },
    {
      Id: 's-1',
      Name: 'setup',
      Config: { Jar: 'command-runner.jar', Properties: {}, Args: ['echo', 'setup'] },
      ActionOnFailure: 'TERMINATE_CLUSTER',
      Status: { State: 'COMPLETED' },
    },
  ];
  live.actions = [{ Name: 'bootstrap', ScriptPath: 's3://emr-probe/ba.sh', Args: [] }];
  live.groups = [
    {
      Id: 'ig-master',
      Name: 'master',
      Market: 'ON_DEMAND',
      InstanceGroupType: 'MASTER',
      InstanceType: 'm5.xlarge',
      RequestedInstanceCount: 1,
      RunningInstanceCount: 1,
      Status: { State: 'RUNNING' },
      Configurations: yarnSite('false'),
      EbsBlockDevices: [
        { VolumeSpecification: { VolumeType: 'gp3', SizeInGB: 32 }, Device: '/dev/sdb' },
        { VolumeSpecification: { VolumeType: 'gp3', SizeInGB: 32 }, Device: '/dev/sdc' },
      ],
      ShrinkPolicy: {},
    },
    {
      Id: 'ig-task',
      Name: 'task',
      Market: 'ON_DEMAND',
      InstanceGroupType: 'TASK',
      InstanceType: 'm5.xlarge',
      RequestedInstanceCount: 1,
      RunningInstanceCount: 1,
      Status: { State: 'RUNNING' },
      // An EBS-only type's default volumes, which the template does not declare.
      EbsBlockDevices: [
        { VolumeSpecification: { VolumeType: 'gp2', SizeInGB: 32 }, Device: '/dev/sdb' },
        { VolumeSpecification: { VolumeType: 'gp2', SizeInGB: 32 }, Device: '/dev/sdc' },
      ],
      EbsOptimized: true,
      AutoScalingPolicy: {
        Status: { State: 'ATTACHED' },
        Constraints: { MinCapacity: 0, MaxCapacity: 1 },
        Rules: [structuredClone(TASK_RULE_READ)],
      },
    },
  ];
}

/** The template, as cdkd records it (the KDC password resolved). */
const template = (): Record<string, unknown> => ({
  Name: 'emr',
  ReleaseLabel: 'emr-7.14.0',
  Applications: [{ Name: 'Hadoop' }, { Name: 'AmazonCloudWatchAgent' }],
  ServiceRole: 'EMR_DefaultRole',
  JobFlowRole: 'EMR_EC2_DefaultRole',
  AutoScalingRole: 'EMR_AutoScaling_DefaultRole',
  VisibleToAllUsers: true,
  SecurityConfiguration: 'kerberos',
  KerberosAttributes: { Realm: 'EC2.INTERNAL', KdcAdminPassword: KDC_PASSWORD },
  Configurations: [
    { Classification: 'spark-defaults', ConfigurationProperties: { 'spark.executor.memory': '1g' } },
    {
      Classification: 'hadoop-env',
      Configurations: [{ Classification: 'export', ConfigurationProperties: { JAVA_OPTS_PROBE: '1' } }],
    },
  ],
  MonitoringConfiguration: { CloudWatchLogConfiguration: { Enabled: true, LogGroupName: '/emr' } },
  Steps: [
    { Name: 'setup', HadoopJarStep: { Jar: 'command-runner.jar', Args: ['echo', 'setup'] } },
    {
      Name: 'probe',
      ActionOnFailure: 'CONTINUE',
      HadoopJarStep: {
        Jar: 'command-runner.jar',
        Args: ['false'],
        StepProperties: [
          { Key: 'k1', Value: 'v1' },
          { Key: 'a0', Value: 'v0' },
        ],
      },
    },
  ],
  BootstrapActions: [{ Name: 'bootstrap', ScriptBootstrapAction: { Path: 's3://emr-probe/ba.sh' } }],
  Instances: {
    KeepJobFlowAliveWhenNoSteps: true,
    TerminationProtected: false,
    Placement: { AvailabilityZone: 'us-east-1a' },
    MasterInstanceGroup: {
      Name: 'master',
      InstanceType: 'm5.xlarge',
      InstanceCount: 1,
      Market: 'ON_DEMAND',
      Configurations: [
        {
          Classification: 'yarn-site',
          ConfigurationProperties: { 'yarn.nodemanager.vmem-check-enabled': 'false' },
        },
      ],
      EbsConfiguration: {
        EbsBlockDeviceConfigs: [
          { VolumeSpecification: { VolumeType: 'gp3', SizeInGB: 32 }, VolumesPerInstance: 2 },
        ],
      },
    },
    TaskInstanceGroups: [
      {
        Name: 'task',
        InstanceType: 'm5.xlarge',
        InstanceCount: 1,
        Market: 'ON_DEMAND',
        AutoScalingPolicy: {
          Constraints: { MinCapacity: 0, MaxCapacity: 1 },
          // CloudFormation admits a rule's Action.Market; EMR keeps none (#7912).
          Rules: [
            {
              ...TASK_RULE_SENT,
              Action: { ...TASK_RULE_SENT.Action, Market: 'ON_DEMAND' },
            },
          ],
        },
      },
    ],
  },
});

/** The baseline the read before go-to-k/cdkd#8448 captured for this cluster. */
const legacyObserved = (): Record<string, unknown> => ({
  Name: 'emr',
  ReleaseLabel: 'emr-7.14.0',
  ServiceRole: 'EMR_DefaultRole',
  LogUri: '',
  LogEncryptionKmsKeyId: '',
  AutoScalingRole: 'EMR_AutoScaling_DefaultRole',
  ScaleDownBehavior: '',
  CustomAmiId: '',
  OSReleaseLabel: '',
  SecurityConfiguration: 'kerberos',
  StepConcurrencyLevel: 1,
  VisibleToAllUsers: true,
  JobFlowRole: 'EMR_EC2_DefaultRole',
  Applications: [
    { Name: 'Hadoop', Version: '3.4.2' },
    { Name: 'AmazonCloudWatchAgent', Version: '1.300032.2' },
  ],
  Tags: [],
  Instances: {
    MasterInstanceGroup: { InstanceType: 'm5.xlarge', InstanceCount: 1, Name: 'master', Market: 'ON_DEMAND' },
    TaskInstanceGroups: [
      { InstanceType: 'm5.xlarge', InstanceCount: 1, Name: 'task', Market: 'ON_DEMAND' },
    ],
    Ec2SubnetIds: [],
    TerminationProtected: false,
    UnhealthyNodeReplacement: true,
  },
  SessionEnabled: false,
  MonitoringConfiguration: {
    CloudWatchLogConfiguration: {
      Enabled: true,
      LogGroupName: '/emr',
      LogStreamNamePrefix: '',
      LogTypes: { SPARK_DRIVER: ['STDOUT', 'STDERR'], STEP_LOGS: ['STDOUT', 'STDERR'] },
    },
  },
});

async function runDrift(args: string[]): Promise<string> {
  const original = process.stdout.write.bind(process.stdout);
  let out = '';
  process.stdout.write = ((chunk: string | Uint8Array) => {
    out += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  try {
    const cmd = createDriftCommand();
    cmd.exitOverride();
    await cmd.parseAsync(['TestStack', '--state-bucket', 'b', '--region', 'us-east-1', ...args], {
      from: 'user',
    });
  } catch {
    // drift exits through the stubbed process.exit
  } finally {
    process.stdout.write = original;
  }
  return out;
}

const WRITES = new Set([
  'SetTerminationProtectionCommand',
  'SetKeepJobFlowAliveWhenNoStepsCommand',
  'ModifyInstanceGroupsCommand',
  'ModifyClusterCommand',
  'PutAutoScalingPolicyCommand',
  'RemoveAutoScalingPolicyCommand',
  'SetVisibleToAllUsersCommand',
  'AddTagsCommand',
  'RemoveTagsCommand',
  'RunJobFlowCommand',
  'TerminateJobFlowsCommand',
]);
const writes = () =>
  emrSend.mock.calls
    .map(([cmd]) => cmd as { constructor: { name: string }; input: Record<string, unknown> })
    .filter((cmd) => WRITES.has(cmd.constructor.name));

let exitSpy: ReturnType<typeof vi.spyOn>;
const exitCode = (): number | undefined => {
  const calls = exitSpy.mock.calls;
  return calls.length === 0 ? 0 : (calls[calls.length - 1]![0] as number | undefined);
};
const driftedPaths = (out: string): string[] => {
  const [report] = JSON.parse(out) as Array<{ drifted: Array<{ changes: Array<{ path: string }> }> }>;
  return report!.drifted.flatMap((d) => d.changes.map((c) => c.path));
};

const stack = (extra: Partial<ResourceState> = {}) => ({
  state: {
    version: 3,
    stackName: 'TestStack',
    region: 'us-east-1',
    resources: {
      C: { physicalId: ID, resourceType: 'AWS::EMR::Cluster', properties: template(), ...extra } as ResourceState,
    },
    outputs: {},
    lastModified: 0,
  } as StackState,
  etag: '"etag-1"',
});

/** The baseline the current read captures (what a deploy records now). */
async function capture(): Promise<Record<string, unknown>> {
  return (await new EMRClusterProvider().readCurrentState(ID, 'C', 'AWS::EMR::Cluster', template())) as Record<
    string,
    unknown
  >;
}

beforeEach(() => {
  logged.lines.length = 0;
  measuredLive();
  clearWriteOnlyDriftPathsCache();
  registry.provider = new EMRClusterProvider();
  saved.mockReset().mockResolvedValue('"etag-2"');
  emrSend.mockReset().mockImplementation(
    async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
      switch (cmd.constructor.name) {
        case 'DescribeClusterCommand':
          return { Cluster: structuredClone(live.cluster) };
        case 'ListInstanceGroupsCommand':
          return { InstanceGroups: structuredClone(live.groups) };
        case 'ListStepsCommand':
          return { Steps: structuredClone(live.steps) };
        case 'ListBootstrapActionsCommand':
          return { BootstrapActions: structuredClone(live.actions) };
        case 'SetTerminationProtectionCommand':
          live.cluster['TerminationProtected'] = cmd.input['TerminationProtected'];
          return {};
        default:
          return {};
      }
    }
  );
  exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
    throw new Error('__exit__');
  }) as never);
});
afterEach(() => {
  exitSpy.mockRestore();
});

const master = () => live.groups[0] as Record<string, unknown>;
const task = () => live.groups[1] as Record<string, unknown>;

describe('AWS::EMR::Cluster drift compares what the reads return (go-to-k/cdkd#8448)', () => {
  for (const [label, extra] of [
    ['a template baseline', async () => ({})],
    ['an observed baseline', async () => ({ observedProperties: await capture() })],
    ['a baseline captured before the read', async () => ({ observedProperties: legacyObserved() })],
  ] as const) {
    it(`${label}: nothing changed is clean, and --json prints no credential`, async () => {
      mockGetState.mockResolvedValue(stack(await extra()));
      const out = await runDrift(['--json']);
      expect(driftedPaths(out)).toEqual([]);
      expect(out + logged.lines.join('\n')).not.toContain(KDC_PASSWORD);
    });
  }

  const omittingKeepAlive = (extra: Partial<ResourceState>) => {
    const recorded = stack(extra);
    const instances = recorded.state.resources['C']!.properties['Instances'] as Record<string, unknown>;
    delete instances['KeepJobFlowAliveWhenNoSteps'];
    return recorded;
  };

  for (const [label, extra] of [
    ['a template baseline', async () => ({})],
    ['an observed baseline', async () => ({ observedProperties: await capture() })],
    ['a baseline captured before the read', async () => ({ observedProperties: legacyObserved() })],
  ] as const) {
    it(`${label}: an undeclared KeepJobFlowAliveWhenNoSteps on a cluster created auto-terminating is clean (go-to-k/cdkd#9002)`, async () => {
      live.cluster['AutoTerminate'] = true;
      mockGetState.mockResolvedValue(omittingKeepAlive(await extra()));
      expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    });
  }

  it('an observed baseline: an undeclared KeepJobFlowAliveWhenNoSteps turned off out of band is drift (go-to-k/cdkd#9002)', async () => {
    const observedProperties = await capture();
    live.cluster['AutoTerminate'] = true;
    mockGetState.mockResolvedValue(omittingKeepAlive({ observedProperties }));
    expect(driftedPaths(await runDrift(['--json']))).toEqual(['Instances.KeepJobFlowAliveWhenNoSteps']);
  });

  for (const [label, extra] of [
    ['a template baseline', async () => ({})],
    ['an observed baseline', async () => ({ observedProperties: await capture() })],
  ] as const) {
    it(`${label}: the master group's configurations changed out of band are drift, and the revert is refused before any write`, async () => {
      const extraState = await extra();
      master()['Configurations'] = yarnSite('true');
      mockGetState.mockResolvedValue(stack(extraState));
      expect(driftedPaths(await runDrift(['--json']))).toEqual([
        'Instances.MasterInstanceGroup.Configurations',
      ]);
      exitSpy.mockClear();
      await runDrift(['--revert', '--yes']);
      expect(writes()).toEqual([]);
      expect(logged.lines.join('\n')).toContain('Instances.MasterInstanceGroup');
      expect(exitCode()).not.toBe(0);
    });

    it(`${label}: KeepJobFlowAliveWhenNoSteps turned off out of band is drift, and the revert is refused before any write`, async () => {
      const extraState = await extra();
      live.cluster['AutoTerminate'] = true;
      mockGetState.mockResolvedValue(stack(extraState));
      expect(driftedPaths(await runDrift(['--json']))).toEqual([
        'Instances.KeepJobFlowAliveWhenNoSteps',
      ]);
      exitSpy.mockClear();
      await runDrift(['--revert', '--yes']);
      expect(writes()).toEqual([]);
      expect(exitCode()).not.toBe(0);
    });
  }

  it("an observed baseline: a task group's auto-scaling rule changed out of band is drift", async () => {
    const observedProperties = await capture();
    const policy = task()['AutoScalingPolicy'] as { Rules: Array<Record<string, any>> };
    policy.Rules[0]!['Trigger']['CloudWatchAlarmDefinition']['Threshold'] = 50;
    mockGetState.mockResolvedValue(stack({ observedProperties }));
    expect(driftedPaths(await runDrift(['--json']))).toEqual(['Instances.TaskInstanceGroups']);
  });

  it("an observed baseline captured with no auto-scaling policy: one put out of band is drift", async () => {
    const policy = task()['AutoScalingPolicy'];
    delete task()['AutoScalingPolicy'];
    const observedProperties = await capture();
    task()['AutoScalingPolicy'] = policy;
    const props = template();
    delete ((props['Instances'] as any).TaskInstanceGroups[0] as Record<string, unknown>)['AutoScalingPolicy'];
    mockGetState.mockResolvedValue({
      ...stack({ observedProperties }),
      state: {
        ...stack().state,
        resources: {
          C: { physicalId: ID, resourceType: 'AWS::EMR::Cluster', properties: props, observedProperties } as ResourceState,
        },
      },
    });
    expect(driftedPaths(await runDrift(['--json']))).toEqual(['Instances.TaskInstanceGroups']);
  });

  it('a template baseline whose task group omits Market (EMR reports ON_DEMAND) is clean', async () => {
    const props = template();
    delete ((props['Instances'] as any).TaskInstanceGroups[0] as Record<string, unknown>)['Market'];
    const state = stack();
    state.state.resources['C']!.properties = props;
    mockGetState.mockResolvedValue(state);
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
  });

  it('a template baseline listing its applications and task groups in another order than EMR is clean', async () => {
    const props = template();
    props['Applications'] = [{ Name: 'AmazonCloudWatchAgent' }, { Name: 'Hadoop' }];
    const tasks = (props['Instances'] as any).TaskInstanceGroups as Array<Record<string, unknown>>;
    tasks.unshift({ Name: 'task-b', InstanceType: 'm5.2xlarge', InstanceCount: 1, Market: 'ON_DEMAND' });
    live.groups.push({
      Id: 'ig-task-b',
      Name: 'task-b',
      Market: 'ON_DEMAND',
      InstanceGroupType: 'TASK',
      InstanceType: 'm5.2xlarge',
      RequestedInstanceCount: 1,
      Status: { State: 'RUNNING' },
    });
    const state = stack();
    state.state.resources['C']!.properties = props;
    mockGetState.mockResolvedValue(state);
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
  });

  it("a template baseline omitting a scaling rule's Statistic: a non-default one EMR holds is drift", async () => {
    const rule = (task()['AutoScalingPolicy'] as { Rules: Array<Record<string, any>> }).Rules[0]!;
    rule['Trigger']['CloudWatchAlarmDefinition']['Statistic'] = 'MAXIMUM';
    mockGetState.mockResolvedValue(stack());
    expect(driftedPaths(await runDrift(['--json']))).toEqual(['Instances.TaskInstanceGroups']);
  });

  it('a baseline captured before the read: a TerminationProtected revert sends only SetTerminationProtection', async () => {
    live.cluster['TerminationProtected'] = true;
    mockGetState.mockResolvedValue(stack({ observedProperties: legacyObserved() }));
    expect(driftedPaths(await runDrift(['--json']))).toEqual(['Instances.TerminationProtected']);
    exitSpy.mockClear();
    await runDrift(['--revert', '--yes']);
    expect(writes().map((c) => [c.constructor.name, c.input])).toEqual([
      ['SetTerminationProtectionCommand', { JobFlowIds: [ID], TerminationProtected: false }],
    ]);
    expect(exitCode()).toBe(0);
  });

  describe('parent review of PR #8499', () => {
    const withProps = (props: Record<string, unknown>, extra: Partial<ResourceState> = {}) => {
      const state = stack(extra);
      state.state.resources['C']!.properties = props;
      return state;
    };

    for (const password of [KDC_PASSWORD, '{{resolve:secretsmanager:emr-kdc:SecretString:password}}']) {
      it(`a template KdcAdminPassword (${password.startsWith('{{') ? 'a dynamic reference' : 'a literal'}) never prints when the read returns no KerberosAttributes`, async () => {
        delete live.cluster['KerberosAttributes'];
        const props = template();
        props['KerberosAttributes'] = { Realm: 'EC2.INTERNAL', KdcAdminPassword: password };
        mockGetState.mockResolvedValue(withProps(props));
        const json = await runDrift(['--json']);
        expect(driftedPaths(json)).toEqual(['KerberosAttributes']);
        const text = await runDrift([]);
        const printed = json + text + logged.lines.join('\n');
        expect(printed).not.toContain(password);
        expect(printed).not.toContain('KdcAdminPassword');
      });
    }

    it("a task group resized by its own scaling policy is no drift; one without a policy is", async () => {
      const observedProperties = await capture();
      task()['RequestedInstanceCount'] = 2;
      master()['Configurations'] = yarnSite('true');
      mockGetState.mockResolvedValue(stack({ observedProperties }));
      expect(driftedPaths(await runDrift(['--json']))).toEqual([
        'Instances.MasterInstanceGroup.Configurations',
      ]);
      // A group with no scaling policy keeps its count compared.
      delete task()['AutoScalingPolicy'];
      const props = template();
      delete ((props['Instances'] as any).TaskInstanceGroups[0] as Record<string, unknown>)['AutoScalingPolicy'];
      task()['RequestedInstanceCount'] = 1;
      master()['Configurations'] = yarnSite('false');
      const unscaled = await capture();
      task()['RequestedInstanceCount'] = 2;
      mockGetState.mockResolvedValue(withProps(props, { observedProperties: unscaled }));
      expect(driftedPaths(await runDrift(['--json']))).toEqual(['Instances.TaskInstanceGroups']);
    });

    it('a cluster with a managed scaling policy: every task group count is the scaler\'s', async () => {
      delete task()['AutoScalingPolicy'];
      const props = template();
      delete ((props['Instances'] as any).TaskInstanceGroups[0] as Record<string, unknown>)['AutoScalingPolicy'];
      props['ManagedScalingPolicy'] = { ComputeLimits: { UnitType: 'Instances', MinimumCapacityUnits: 1, MaximumCapacityUnits: 3 } };
      const policy = { ComputeLimits: { UnitType: 'Instances', MinimumCapacityUnits: 1, MaximumCapacityUnits: 3 } };
      const base = emrSend.getMockImplementation()!;
      emrSend.mockImplementation(async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) =>
        cmd.constructor.name === 'GetManagedScalingPolicyCommand' ? { ManagedScalingPolicy: policy } : base(cmd)
      );
      const observedProperties = (await new EMRClusterProvider().readCurrentState(ID, 'C', 'AWS::EMR::Cluster', props)) as Record<string, unknown>;
      task()['RequestedInstanceCount'] = 3;
      mockGetState.mockResolvedValue(withProps(props, { observedProperties }));
      expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    });

    it("a baseline captured before the read in AWS's order compares clean against a template in another order", async () => {
      live.groups.push({
        Id: 'ig-task-b',
        Name: 'task-b',
        Market: 'ON_DEMAND',
        InstanceGroupType: 'TASK',
        InstanceType: 'm5.2xlarge',
        RequestedInstanceCount: 1,
        Status: { State: 'RUNNING' },
      });
      const props = template();
      (props['Instances'] as any).TaskInstanceGroups.unshift({ Name: 'task-b', InstanceType: 'm5.2xlarge', InstanceCount: 1, Market: 'ON_DEMAND' });
      const legacy = legacyObserved();
      (legacy['Instances'] as any).TaskInstanceGroups.push({ InstanceType: 'm5.2xlarge', InstanceCount: 1, Name: 'task-b', Market: 'ON_DEMAND' });
      mockGetState.mockResolvedValue(withProps(props, { observedProperties: legacy }));
      expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    });

    it('an application EMR installed by itself is no drift; a declared one missing is', async () => {
      const props = template();
      props['Applications'] = [{ Name: 'AmazonCloudWatchAgent' }];
      mockGetState.mockResolvedValue(withProps(props));
      expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
      props['Applications'] = [{ Name: 'AmazonCloudWatchAgent' }, { Name: 'Spark' }];
      mockGetState.mockResolvedValue(withProps(props));
      expect(driftedPaths(await runDrift(['--json']))).toEqual(['Applications']);
    });

    it('two declared EBS configs of one volume spec compare clean against the folded read', async () => {
      const props = template();
      (props['Instances'] as any).MasterInstanceGroup.EbsConfiguration = {
        EbsBlockDeviceConfigs: [
          { VolumeSpecification: { VolumeType: 'gp3', SizeInGB: 32 }, VolumesPerInstance: 1 },
          { VolumeSpecification: { VolumeType: 'gp3', SizeInGB: 32 }, VolumesPerInstance: 1 },
        ],
      };
      mockGetState.mockResolvedValue(withProps(props));
      expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    });
  });
  describe('Steps / BootstrapActions (go-to-k/cdkd#8510)', () => {
    const laterStep = (name: string, state: string) => ({
      Id: `s-${name}`,
      Name: name,
      Config: { Jar: 'command-runner.jar', Properties: {}, Args: ['echo', 'oob'] },
      ActionOnFailure: 'CONTINUE',
      Status: { State: state },
    });

    for (const [label, extra] of [
      ['a template baseline', async () => ({})],
      ['an observed baseline', async () => ({ observedProperties: await capture() })],
      ['a baseline captured before the read', async () => ({ observedProperties: legacyObserved() })],
    ] as const) {
      it(`${label}: steps submitted after creation (one under a declared name, one cancelled) are no drift`, async () => {
        const extraState = await extra();
        live.steps.unshift(laterStep('later', 'CANCELLED'), laterStep('setup', 'COMPLETED'));
        mockGetState.mockResolvedValue(stack(extraState));
        expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
      });

      it(`${label}: a declared step the read lacks is drift, and the revert is refused before any write`, async () => {
        const extraState = await extra();
        live.steps = live.steps.filter((s) => s['Name'] !== 'setup');
        mockGetState.mockResolvedValue(stack(extraState));
        expect(driftedPaths(await runDrift(['--json'])).every((p) => p.startsWith('Steps'))).toBe(true);
        expect(driftedPaths(await runDrift(['--json']))).not.toEqual([]);
        exitSpy.mockClear();
        await runDrift(['--revert', '--yes']);
        expect(writes()).toEqual([]);
        expect(logged.lines.join('\n')).toContain('Steps');
        expect(exitCode()).not.toBe(0);
      });

      it(`${label}: a declared bootstrap action EMR holds differently is drift, and the revert is refused before any write`, async () => {
        const extraState = await extra();
        live.actions[0]!['Args'] = ['changed'];
        mockGetState.mockResolvedValue(stack(extraState));
        expect(driftedPaths(await runDrift(['--json'])).every((p) => p.startsWith('BootstrapActions'))).toBe(true);
        expect(driftedPaths(await runDrift(['--json']))).not.toEqual([]);
        exitSpy.mockClear();
        await runDrift(['--revert', '--yes']);
        expect(writes()).toEqual([]);
        expect(exitCode()).not.toBe(0);
      });
    }

    it("a step history that dropped RunJobFlow's steps is no drift on an observed baseline", async () => {
      const observedProperties = await capture();
      live.cluster['Status'] = { State: 'WAITING', Timeline: { ReadyDateTime: new Date('2026-12-17T06:33:10Z') } };
      const later = { ...laterStep('setup', 'COMPLETED'), Status: { State: 'COMPLETED', Timeline: { CreationDateTime: new Date('2026-12-18T00:00:00Z') } } };
      live.steps = [later];
      mockGetState.mockResolvedValue(stack({ observedProperties }));
      expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
      expect(logged.lines.join('\n')).toContain('Steps not compared');
    });

    it('a TerminationProtected revert beside declared steps sends only SetTerminationProtection', async () => {
      const observedProperties = await capture();
      live.steps.unshift(laterStep('later', 'COMPLETED'));
      live.cluster['TerminationProtected'] = true;
      mockGetState.mockResolvedValue(stack({ observedProperties }));
      expect(driftedPaths(await runDrift(['--json']))).toEqual(['Instances.TerminationProtected']);
      exitSpy.mockClear();
      await runDrift(['--revert', '--yes']);
      expect(writes().map((c) => c.constructor.name)).toEqual(['SetTerminationProtectionCommand']);
      expect(exitCode()).toBe(0);
    });

    it('a template declaring neither makes neither list call', async () => {
      const state = stack();
      const props = template();
      delete props['Steps'];
      delete props['BootstrapActions'];
      state.state.resources['C']!.properties = props;
      mockGetState.mockResolvedValue(state);
      expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
      const names = emrSend.mock.calls.map(([c]) => (c as object).constructor.name);
      expect(names).not.toContain('ListStepsCommand');
      expect(names).not.toContain('ListBootstrapActionsCommand');
    });
  });
});

// go-to-k/cdkd#8554: a policy the template never declared, put out of band.
// GetManagedScalingPolicy / GetAutoTerminationPolicy answer as measured for
// go-to-k/cdkd#6854 (each policy as put; nothing once removed).
describe('AWS::EMR::Cluster drift compares an undeclared scaling / auto-termination policy against unset (go-to-k/cdkd#8554)', () => {
  const policies: { msp?: Record<string, unknown>; atp?: Record<string, unknown>; denied: boolean } = {
    denied: false,
  };
  const MSP = {
    ComputeLimits: { UnitType: 'Instances', MinimumCapacityUnits: 1, MaximumCapacityUnits: 2 },
  };
  const POLICY_WRITES = new Set([
    'PutManagedScalingPolicyCommand',
    'RemoveManagedScalingPolicyCommand',
    'PutAutoTerminationPolicyCommand',
    'RemoveAutoTerminationPolicyCommand',
  ]);
  const sentNames = () =>
    emrSend.mock.calls.map(([cmd]) => (cmd as { constructor: { name: string } }).constructor.name);
  const allWrites = () => [
    ...writes().map((c) => c.constructor.name),
    ...sentNames().filter((name) => POLICY_WRITES.has(name)),
  ];

  beforeEach(() => {
    policies.msp = undefined;
    policies.atp = undefined;
    policies.denied = false;
    const base = emrSend.getMockImplementation()!;
    emrSend.mockImplementation(
      async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
        const denied = () =>
          Object.assign(new Error('not authorized'), { name: 'AccessDeniedException' });
        switch (cmd.constructor.name) {
          case 'GetManagedScalingPolicyCommand':
            if (policies.denied) throw denied();
            return policies.msp === undefined ? {} : { ManagedScalingPolicy: structuredClone(policies.msp) };
          case 'GetAutoTerminationPolicyCommand':
            if (policies.denied) throw denied();
            return policies.atp === undefined ? {} : { AutoTerminationPolicy: structuredClone(policies.atp) };
          case 'RemoveManagedScalingPolicyCommand':
            policies.msp = undefined;
            return {};
          case 'RemoveAutoTerminationPolicyCommand':
            policies.atp = undefined;
            return {};
          default:
            return base(cmd);
        }
      }
    );
  });

  it("the deploy's capture makes no Get*Policy call and records no undeclared policy", async () => {
    policies.msp = MSP;
    const observed = await capture();
    expect(sentNames()).not.toContain('GetManagedScalingPolicyCommand');
    expect(sentNames()).not.toContain('GetAutoTerminationPolicyCommand');
    expect(observed).not.toHaveProperty('ManagedScalingPolicy');
    expect(observed).not.toHaveProperty('AutoTerminationPolicy');
  });

  it('an observed baseline: no policy on either side is clean, and drift reads both', async () => {
    mockGetState.mockResolvedValue(stack({ observedProperties: await capture() }));
    emrSend.mockClear();
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    expect(sentNames()).toEqual(
      expect.arrayContaining(['GetManagedScalingPolicyCommand', 'GetAutoTerminationPolicyCommand'])
    );
  });

  for (const [key, put, remove] of [
    ['ManagedScalingPolicy', () => (policies.msp = MSP), 'RemoveManagedScalingPolicyCommand'],
    ['AutoTerminationPolicy', () => (policies.atp = { IdleTimeout: 3600 }), 'RemoveAutoTerminationPolicyCommand'],
  ] as const) {
    it(`an observed baseline: a ${key} put out of band is drift, and --revert removes it`, async () => {
      mockGetState.mockResolvedValue(stack({ observedProperties: await capture() }));
      put();
      const paths = driftedPaths(await runDrift(['--json']));
      expect(paths.length).toBeGreaterThan(0);
      expect(paths.every((p) => p === key || p.startsWith(`${key}.`))).toBe(true);
      emrSend.mockClear();
      exitSpy.mockClear();
      await runDrift(['--revert', '--yes']);
      expect(allWrites()).toEqual([remove]);
      expect(exitCode()).toBe(0);
      expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    });
  }

  it('an observed baseline: an undeclared policy whose read is denied is not compared', async () => {
    mockGetState.mockResolvedValue(stack({ observedProperties: await capture() }));
    policies.msp = MSP;
    policies.denied = true;
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    expect(logged.lines.join('\n')).toContain('ManagedScalingPolicy not read (AccessDeniedException');
  });

  it('a baseline holding an accepted undeclared policy: its out-of-band removal is drift, and a denied read is not', async () => {
    const observed = { ...(await capture()), ManagedScalingPolicy: structuredClone(MSP) };
    mockGetState.mockResolvedValue(stack({ observedProperties: observed }));
    policies.msp = MSP;
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    policies.msp = undefined;
    expect(driftedPaths(await runDrift(['--json']))).not.toEqual([]);
    policies.denied = true;
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
  });

  it('a baseline refreshed by a drift-path read (state refresh-observed) still reports a policy put afterwards (review of #8556)', async () => {
    const refreshed = (await new EMRClusterProvider().readCurrentState(
      ID,
      'C',
      'AWS::EMR::Cluster',
      template(),
      { driftBaseline: await capture() }
    )) as Record<string, unknown>;
    expect(refreshed).not.toHaveProperty('ManagedScalingPolicy');
    expect(refreshed).not.toHaveProperty('AutoTerminationPolicy');
    mockGetState.mockResolvedValue(stack({ observedProperties: refreshed }));
    policies.msp = MSP;
    expect(driftedPaths(await runDrift(['--json']))[0]).toMatch(/^ManagedScalingPolicy/);
  });

  it('an accepted removal of an accepted policy: a policy put afterwards is drift again', async () => {
    const observed = { ...(await capture()), ManagedScalingPolicy: structuredClone(MSP) };
    mockGetState.mockResolvedValue(stack({ observedProperties: observed }));
    expect(driftedPaths(await runDrift(['--json']))[0]).toMatch(/^ManagedScalingPolicy/);
    saved.mockClear();
    await runDrift(['--accept', '--yes']);
    const acceptedState = saved.mock.calls.at(-1)?.[2] as StackState | undefined;
    // As persisted (JSON drops an own `undefined`).
    const baseline = JSON.parse(
      JSON.stringify(acceptedState?.resources['C']?.observedProperties ?? null)
    ) as Record<string, unknown> | null;
    expect(baseline).not.toBeNull();
    expect(baseline).not.toHaveProperty('ManagedScalingPolicy');
    mockGetState.mockResolvedValue(stack({ observedProperties: baseline! }));
    policies.msp = MSP;
    expect(driftedPaths(await runDrift(['--json']))[0]).toMatch(/^ManagedScalingPolicy/);
  });

  it('a template baseline (no capture) reads no undeclared policy, as before', async () => {
    mockGetState.mockResolvedValue(stack());
    policies.msp = MSP;
    emrSend.mockClear();
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    expect(sentNames()).not.toContain('GetManagedScalingPolicyCommand');
  });
});
