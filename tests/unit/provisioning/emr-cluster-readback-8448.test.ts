import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

// go-to-k/cdkd#8448: `DescribeCluster` / `ListInstanceGroups` /
// `ListInstanceFleets` return the members `AWS::EMR::Cluster` used to declare
// drift-unknown, and the read maps each in the CloudFormation shape. The
// DescribeCluster / ListInstanceGroups literals below are the ones EMR
// answered for a throwaway emr-7.14.0 cluster (us-east-1, 2026-12-17); the
// fleet and auto-scaling shapes follow the SDK model (no fleet was measured).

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

import { EMRClusterProvider } from '../../../src/provisioning/providers/emr-cluster-provider.js';
import { completeEmrDriftBaseline } from '../../../src/provisioning/providers/emr-cluster/readback.js';

const TYPE = 'AWS::EMR::Cluster';
const ID = 'j-02802469TMHB9W5NLFR';
const KDC_PASSWORD = 'kdc-admin-password-8448';

const routes = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));
beforeEach(() => {
  mockSend.mockReset().mockImplementation(async (command: object) => {
    const name = command.constructor.name;
    if (!(name in routes.value)) throw new Error(`Unexpected command: ${name}`);
    return structuredClone(routes.value[name]);
  });
});

/** DescribeCluster as measured (the KDC password is answered as eight `*`). */
const measuredCluster = (overrides: Record<string, unknown> = {}) => ({
  Id: ID,
  Name: 'cdkd-8448b-probe',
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
  Tags: [{ Key: 'cdkd-probe', Value: '8448b' }],
  ServiceRole: 'EMR_DefaultRole',
  Configurations: [
    { Classification: 'spark-defaults', Properties: { 'spark.executor.memory': '1g' } },
    {
      Classification: 'hadoop-env',
      Configurations: [{ Classification: 'export', Properties: { JAVA_OPTS_PROBE: '1' } }],
      Properties: {},
    },
  ],
  SecurityConfiguration: 'cdkd-8448b-probe-sc',
  KerberosAttributes: { Realm: 'EC2.INTERNAL', KdcAdminPassword: '********' },
  StepConcurrencyLevel: 1,
  PlacementGroups: [],
  MonitoringConfiguration: {
    CloudWatchLogConfiguration: {
      Enabled: true,
      LogGroupName: '/cdkd-8448b-probe',
      LogStreamNamePrefix: '',
      LogTypes: { SPARK_DRIVER: ['STDOUT', 'STDERR'], STEP_LOGS: ['STDOUT', 'STDERR'] },
    },
    S3LoggingConfiguration: {},
  },
  SessionEnabled: false,
  ...overrides,
});

const measuredMaster = {
  Id: 'ig-master',
  Name: 'master',
  Market: 'ON_DEMAND',
  InstanceGroupType: 'MASTER',
  InstanceType: 'm5.xlarge',
  RequestedInstanceCount: 1,
  RunningInstanceCount: 1,
  Configurations: [
    { Classification: 'yarn-site', Properties: { 'yarn.nodemanager.vmem-check-enabled': 'false' } },
  ],
  ConfigurationsVersion: 0,
  EbsBlockDevices: [
    { VolumeSpecification: { VolumeType: 'gp3', SizeInGB: 32 }, Device: '/dev/sdb' },
    { VolumeSpecification: { VolumeType: 'gp3', SizeInGB: 32 }, Device: '/dev/sdc' },
  ],
  ShrinkPolicy: {},
};

const read = async (properties?: Record<string, unknown>) =>
  (await new EMRClusterProvider().readCurrentState(ID, 'C', TYPE, properties)) as Record<
    string,
    unknown
  >;

describe('AWS::EMR::Cluster read in the CloudFormation shape (go-to-k/cdkd#8448)', () => {
  it('maps the measured DescribeCluster / ListInstanceGroups answers', async () => {
    routes.value = {
      DescribeClusterCommand: { Cluster: measuredCluster() },
      ListInstanceGroupsCommand: { InstanceGroups: [measuredMaster] },
    };
    const state = await read();
    expect(state['Configurations']).toEqual([
      { Classification: 'spark-defaults', ConfigurationProperties: { 'spark.executor.memory': '1g' } },
      {
        Classification: 'hadoop-env',
        ConfigurationProperties: {},
        Configurations: [{ Classification: 'export', ConfigurationProperties: { JAVA_OPTS_PROBE: '1' } }],
      },
    ]);
    expect(state['KerberosAttributes']).toEqual({ Realm: 'EC2.INTERNAL' });
    // A single-master cluster reads an empty list: nothing is emitted.
    expect('PlacementGroupConfigs' in state).toBe(false);
    const instances = state['Instances'] as Record<string, unknown>;
    expect(instances['KeepJobFlowAliveWhenNoSteps']).toBe(true);
    expect(instances['Placement']).toEqual({ AvailabilityZone: 'us-east-1a' });
    expect(instances['MasterInstanceGroup']).toEqual({
      Name: 'master',
      Market: 'ON_DEMAND',
      InstanceType: 'm5.xlarge',
      InstanceCount: 1,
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
    });
  });

  it('never reads a Kerberos credential, whatever DescribeCluster answers', async () => {
    routes.value = {
      DescribeClusterCommand: {
        Cluster: measuredCluster({
          KerberosAttributes: {
            Realm: 'EC2.INTERNAL',
            KdcAdminPassword: KDC_PASSWORD,
            CrossRealmTrustPrincipalPassword: KDC_PASSWORD,
            ADDomainJoinUser: 'joiner',
            ADDomainJoinPassword: KDC_PASSWORD,
          },
        }),
      },
      ListInstanceGroupsCommand: { InstanceGroups: [measuredMaster] },
    };
    const state = await read();
    expect(state['KerberosAttributes']).toEqual({ Realm: 'EC2.INTERNAL' });
    expect(JSON.stringify(state)).not.toContain(KDC_PASSWORD);
    expect(JSON.stringify(state)).not.toContain('********');
  });

  it('reads an out-of-band SetKeepJobFlowAliveWhenNoSteps(false) as KeepJobFlowAliveWhenNoSteps: false (measured AutoTerminate: true)', async () => {
    routes.value = {
      DescribeClusterCommand: { Cluster: measuredCluster({ AutoTerminate: true }) },
      ListInstanceGroupsCommand: { InstanceGroups: [measuredMaster] },
    };
    const instances = (await read())['Instances'] as Record<string, unknown>;
    expect(instances['KeepJobFlowAliveWhenNoSteps']).toBe(false);
  });

  it('emits no Placement unless exactly one zone was requested', async () => {
    for (const zones of [[], ['us-east-1a', 'us-east-1b']]) {
      routes.value = {
        DescribeClusterCommand: {
          Cluster: measuredCluster({
            Ec2InstanceAttributes: { RequestedEc2AvailabilityZones: zones, Ec2AvailabilityZone: 'us-east-1a' },
          }),
        },
        ListInstanceGroupsCommand: { InstanceGroups: [measuredMaster] },
      };
      expect('Placement' in ((await read())['Instances'] as Record<string, unknown>)).toBe(false);
    }
  });

  it('maps PlacementGroups to PlacementGroupConfigs', async () => {
    routes.value = {
      DescribeClusterCommand: {
        Cluster: measuredCluster({
          PlacementGroups: [{ InstanceRole: 'MASTER', PlacementStrategy: 'SPREAD' }],
        }),
      },
      ListInstanceGroupsCommand: { InstanceGroups: [measuredMaster] },
    };
    expect((await read())['PlacementGroupConfigs']).toEqual([
      { InstanceRole: 'MASTER', PlacementStrategy: 'SPREAD' },
    ]);
  });

  it("maps a task group's auto-scaling policy without its read-only Status", async () => {
    const rules = [
      {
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
      },
    ];
    routes.value = {
      DescribeClusterCommand: { Cluster: measuredCluster() },
      ListInstanceGroupsCommand: {
        InstanceGroups: [
          measuredMaster,
          {
            InstanceGroupType: 'TASK',
            InstanceType: 'm5.xlarge',
            RequestedInstanceCount: 1,
            EbsOptimized: true,
            AutoScalingPolicy: {
              Status: { State: 'ATTACHED' },
              Constraints: { MinCapacity: 0, MaxCapacity: 1 },
              Rules: rules,
            },
          },
        ],
      },
    };
    const instances = (await read())['Instances'] as Record<string, unknown>;
    expect(instances['TaskInstanceGroups']).toEqual([
      {
        InstanceType: 'm5.xlarge',
        InstanceCount: 1,
        EbsConfiguration: { EbsOptimized: true },
        AutoScalingPolicy: { Constraints: { MinCapacity: 0, MaxCapacity: 1 }, Rules: rules },
      },
    ]);
  });

  it("maps each fleet's sub-specs, its instance type configs in the record's order", async () => {
    routes.value = {
      DescribeClusterCommand: {
        Cluster: measuredCluster({ InstanceCollectionType: 'INSTANCE_FLEET' }),
      },
      ListInstanceFleetsCommand: {
        InstanceFleets: [
          {
            InstanceFleetType: 'MASTER',
            TargetOnDemandCapacity: 1,
            InstanceTypeSpecifications: [
              { InstanceType: 'm5.2xlarge', WeightedCapacity: 1 },
              {
                InstanceType: 'm5.xlarge',
                WeightedCapacity: 1,
                Configurations: [{ Classification: 'yarn-site', Properties: { a: 'b' } }],
                EbsBlockDevices: [
                  { VolumeSpecification: { VolumeType: 'gp2', SizeInGB: 32 }, Device: '/dev/sdb' },
                ],
                EbsOptimized: true,
              },
            ],
            LaunchSpecifications: {
              OnDemandSpecification: { AllocationStrategy: 'lowest-price' },
            },
            ResizeSpecifications: {
              OnDemandResizeSpecification: { TimeoutDurationMinutes: 10 },
            },
          },
          {
            InstanceFleetType: 'TASK',
            TargetSpotCapacity: 2,
            InstanceTypeSpecifications: [{ InstanceType: 'c5.xlarge', BidPriceAsPercentageOfOnDemandPrice: 100 }],
          },
        ],
      },
    };
    const instances = (await read({
      Instances: {
        MasterInstanceFleet: {
          InstanceTypeConfigs: [{ InstanceType: 'm5.xlarge' }, { InstanceType: 'm5.2xlarge' }],
        },
      },
    }))['Instances'] as Record<string, unknown>;
    expect(instances['MasterInstanceFleet']).toEqual({
      TargetOnDemandCapacity: 1,
      InstanceTypeConfigs: [
        {
          InstanceType: 'm5.xlarge',
          WeightedCapacity: 1,
          Configurations: [{ Classification: 'yarn-site', ConfigurationProperties: { a: 'b' } }],
          EbsConfiguration: {
            EbsBlockDeviceConfigs: [
              { VolumeSpecification: { VolumeType: 'gp2', SizeInGB: 32 }, VolumesPerInstance: 1 },
            ],
            EbsOptimized: true,
          },
        },
        { InstanceType: 'm5.2xlarge', WeightedCapacity: 1 },
      ],
      LaunchSpecifications: { OnDemandSpecification: { AllocationStrategy: 'lowest-price' } },
      ResizeSpecifications: { OnDemandResizeSpecification: { TimeoutDurationMinutes: 10 } },
    });
    expect(instances['TaskInstanceFleets']).toEqual([
      {
        TargetSpotCapacity: 2,
        InstanceTypeConfigs: [{ InstanceType: 'c5.xlarge', BidPriceAsPercentageOfOnDemandPrice: 100 }],
      },
    ]);
  });

  it("reads task groups and task fleets in the record's order, each fleet's configs by its own record", async () => {
    const group = (name: string) => ({ InstanceGroupType: 'TASK', Name: name, InstanceType: 'm5.xlarge', RequestedInstanceCount: 1 });
    routes.value = {
      DescribeClusterCommand: { Cluster: measuredCluster() },
      ListInstanceGroupsCommand: { InstanceGroups: [measuredMaster, group('a'), group('b')] },
    };
    const groups = ((await read({ Instances: { TaskInstanceGroups: [{ Name: 'b', InstanceType: 'm5.xlarge' }, { Name: 'a', InstanceType: 'm5.xlarge' }] } }))['Instances'] as any)
      .TaskInstanceGroups as Array<Record<string, unknown>>;
    expect(groups.map((g) => g['Name'])).toEqual(['b', 'a']);

    const fleet = (name: string | undefined) => ({
      InstanceFleetType: 'TASK',
      ...(name !== undefined && { Name: name }),
      TargetSpotCapacity: 1,
      InstanceTypeSpecifications: [{ InstanceType: 'c5.xlarge' }, { InstanceType: 'm5.xlarge' }],
    });
    routes.value = {
      DescribeClusterCommand: { Cluster: measuredCluster({ InstanceCollectionType: 'INSTANCE_FLEET' }) },
      ListInstanceFleetsCommand: { InstanceFleets: [fleet('x'), fleet('y')] },
    };
    const types = (name: string, order: string[]) => ({ Name: name, InstanceTypeConfigs: order.map((t) => ({ InstanceType: t })) });
    const fleets = ((await read({ Instances: { TaskInstanceFleets: [types('y', ['m5.xlarge', 'c5.xlarge']), types('x', ['c5.xlarge', 'm5.xlarge'])] } }))['Instances'] as any)
      .TaskInstanceFleets as Array<{ Name: string; InstanceTypeConfigs: Array<{ InstanceType: string }> }>;
    expect(fleets.map((f) => [f.Name, f.InstanceTypeConfigs.map((c) => c.InstanceType)])).toEqual([
      ['y', ['m5.xlarge', 'c5.xlarge']],
      ['x', ['c5.xlarge', 'm5.xlarge']],
    ]);

    // Unnamed fleets pair with the record by position.
    routes.value = {
      DescribeClusterCommand: { Cluster: measuredCluster({ InstanceCollectionType: 'INSTANCE_FLEET' }) },
      ListInstanceFleetsCommand: { InstanceFleets: [fleet(undefined), fleet(undefined)] },
    };
    const unnamed = ((await read({ Instances: { TaskInstanceFleets: [{ InstanceTypeConfigs: [{ InstanceType: 'c5.xlarge' }, { InstanceType: 'm5.xlarge' }] }, { InstanceTypeConfigs: [{ InstanceType: 'm5.xlarge' }, { InstanceType: 'c5.xlarge' }] }] } }))['Instances'] as any)
      .TaskInstanceFleets as Array<{ InstanceTypeConfigs: Array<{ InstanceType: string }> }>;
    expect(unnamed.map((f) => f.InstanceTypeConfigs.map((c) => c.InstanceType))).toEqual([
      ['c5.xlarge', 'm5.xlarge'],
      ['m5.xlarge', 'c5.xlarge'],
    ]);
  });

  it('declares the newly read top-level keys read back whenever set (go-to-k/cdkd#8234)', () => {
    const keys = new EMRClusterProvider().getDriftReadbackKeys(TYPE);
    for (const key of [
      'Configurations',
      'KerberosAttributes',
      'MonitoringConfiguration',
      'PlacementGroupConfigs',
      'SessionEnabled',
    ]) {
      expect(keys).toContain(key);
    }
  });
});

describe('completeEmrDriftBaseline (go-to-k/cdkd#8448)', () => {
  const live = {
    Applications: [{ Name: 'Hadoop', Version: '3.4.2' }],
    Configurations: [
      {
        Classification: 'hadoop-env',
        ConfigurationProperties: {},
        Configurations: [{ Classification: 'export', ConfigurationProperties: { A: '1' } }],
      },
    ],
    Instances: {
      KeepJobFlowAliveWhenNoSteps: true,
      Placement: { AvailabilityZone: 'us-east-1a' },
      MasterInstanceGroup: {
        InstanceType: 'm5.xlarge',
        InstanceCount: 1,
        Configurations: [{ Classification: 'yarn-site', ConfigurationProperties: { x: 'y' } }],
        EbsConfiguration: { EbsOptimized: true },
      },
      TaskInstanceGroups: [
        {
          InstanceType: 'm5.xlarge',
          InstanceCount: 1,
          AutoScalingPolicy: { Constraints: { MinCapacity: 0, MaxCapacity: 1 } },
        },
      ],
    },
  };

  it('completes every newly read member on a baseline captured before the read (no KeepJobFlowAliveWhenNoSteps)', () => {
    const legacy = {
      Applications: [{ Name: 'Hadoop', Version: '3.4.2' }],
      Instances: {
        MasterInstanceGroup: { InstanceType: 'm5.xlarge', InstanceCount: 1 },
        TaskInstanceGroups: [{ InstanceType: 'm5.xlarge', InstanceCount: 1 }],
      },
    };
    const completed = completeEmrDriftBaseline(legacy, live);
    expect(completed['Instances']).toEqual(live.Instances);
    // A top-level key is not completed: the comparison walks the baseline's keys only.
    expect('Configurations' in completed).toBe(false);
    expect(legacy.Instances.MasterInstanceGroup).toEqual({ InstanceType: 'm5.xlarge', InstanceCount: 1 });
  });

  it('completes nothing but EMR-filled members once a capture holds KeepJobFlowAliveWhenNoSteps', () => {
    const captured = {
      Applications: [{ Name: 'Hadoop' }],
      Configurations: [
        {
          Classification: 'hadoop-env',
          Configurations: [{ Classification: 'export', ConfigurationProperties: { A: '1' } }],
        },
      ],
      Instances: {
        KeepJobFlowAliveWhenNoSteps: true,
        MasterInstanceGroup: { InstanceType: 'm5.xlarge', InstanceCount: 1 },
        TaskInstanceGroups: [{ InstanceType: 'm5.xlarge', InstanceCount: 1 }],
      },
    };
    const completed = completeEmrDriftBaseline(captured, live) as typeof live;
    // Filled: an application's Version, an empty ConfigurationProperties, a group's EBS.
    expect(completed.Applications).toEqual(live.Applications);
    expect(completed.Configurations).toEqual(live.Configurations);
    expect(completed.Instances.MasterInstanceGroup.EbsConfiguration).toEqual({ EbsOptimized: true });
    // Not filled: a group's Configurations, an auto-scaling policy, Placement.
    expect('Configurations' in completed.Instances.MasterInstanceGroup).toBe(false);
    expect('AutoScalingPolicy' in completed.Instances.TaskInstanceGroups[0]!).toBe(false);
    expect('Placement' in completed.Instances).toBe(false);
  });

  it('completes a filled member only at its default value', () => {
    const base = {
      Instances: {
        KeepJobFlowAliveWhenNoSteps: true,
        TaskInstanceFleets: [{ InstanceTypeConfigs: [{ InstanceType: 'c5.xlarge' }, { InstanceType: 'm5.xlarge' }] }],
      },
    };
    const aws = {
      Instances: {
        KeepJobFlowAliveWhenNoSteps: true,
        TaskInstanceFleets: [
          {
            InstanceTypeConfigs: [
              { InstanceType: 'c5.xlarge', WeightedCapacity: 1, BidPriceAsPercentageOfOnDemandPrice: 100 },
              { InstanceType: 'm5.xlarge', WeightedCapacity: 4, BidPriceAsPercentageOfOnDemandPrice: 50 },
            ],
          },
        ],
      },
    };
    const completed = completeEmrDriftBaseline(base, aws) as typeof aws;
    expect(completed.Instances.TaskInstanceFleets[0]!.InstanceTypeConfigs).toEqual([
      { InstanceType: 'c5.xlarge', WeightedCapacity: 1, BidPriceAsPercentageOfOnDemandPrice: 100 },
      { InstanceType: 'm5.xlarge' },
    ]);
  });

  it("completes a template task fleet's filled capacities and specifications, and a task group's ON_DEMAND market", () => {
    const base = {
      Instances: {
        KeepJobFlowAliveWhenNoSteps: true,
        TaskInstanceGroups: [{ InstanceType: 'm5.xlarge', InstanceCount: 1 }],
        TaskInstanceFleets: [{ TargetSpotCapacity: 2 }],
      },
    };
    const aws = {
      Instances: {
        KeepJobFlowAliveWhenNoSteps: true,
        TaskInstanceGroups: [{ InstanceType: 'm5.xlarge', InstanceCount: 1, Market: 'ON_DEMAND' }],
        TaskInstanceFleets: [
          {
            TargetSpotCapacity: 2,
            TargetOnDemandCapacity: 0,
            LaunchSpecifications: { SpotSpecification: { TimeoutDurationMinutes: 60, TimeoutAction: 'SWITCH_TO_ON_DEMAND' } },
            ResizeSpecifications: { SpotResizeSpecification: { TimeoutDurationMinutes: 60 } },
          },
        ],
      },
    };
    expect(completeEmrDriftBaseline(base, aws)).toEqual(aws);
    // A SPOT market or a non-zero capacity is no default: still compared.
    const spot = structuredClone(aws);
    spot.Instances.TaskInstanceGroups[0]!.Market = 'SPOT';
    spot.Instances.TaskInstanceFleets[0]!.TargetOnDemandCapacity = 1;
    const completed = completeEmrDriftBaseline(base, spot) as typeof aws;
    expect('Market' in completed.Instances.TaskInstanceGroups[0]!).toBe(false);
    expect('TargetOnDemandCapacity' in completed.Instances.TaskInstanceFleets[0]!).toBe(false);
  });

  it("completes a declared EBS block's EbsOptimized and a placement group's SPREAD strategy", () => {
    const base = {
      PlacementGroupConfigs: [{ InstanceRole: 'MASTER' }],
      Instances: {
        KeepJobFlowAliveWhenNoSteps: true,
        MasterInstanceGroup: {
          EbsConfiguration: { EbsBlockDeviceConfigs: [{ VolumeSpecification: { VolumeType: 'gp3', SizeInGB: 32 } }] },
        },
      },
    };
    const aws = {
      PlacementGroupConfigs: [{ InstanceRole: 'MASTER', PlacementStrategy: 'SPREAD' }],
      Instances: {
        KeepJobFlowAliveWhenNoSteps: true,
        MasterInstanceGroup: {
          EbsConfiguration: {
            EbsBlockDeviceConfigs: [{ VolumeSpecification: { VolumeType: 'gp3', SizeInGB: 32 } }],
            EbsOptimized: true,
          },
        },
      },
    };
    expect(completeEmrDriftBaseline(base, aws)).toEqual(aws);
    const other = structuredClone(aws);
    other.PlacementGroupConfigs[0]!.PlacementStrategy = 'CLUSTER';
    expect(completeEmrDriftBaseline(base, other)['PlacementGroupConfigs']).toEqual(base.PlacementGroupConfigs);
  });

  it("completes a fleet's newly read specifications on a baseline captured before the read", () => {
    const fleet = {
      TargetOnDemandCapacity: 1,
      InstanceTypeConfigs: [{ InstanceType: 'm5.xlarge', WeightedCapacity: 1 }],
      LaunchSpecifications: { OnDemandSpecification: { AllocationStrategy: 'lowest-price' } },
      ResizeSpecifications: { OnDemandResizeSpecification: { TimeoutDurationMinutes: 10 } },
    };
    const aws = { Instances: { KeepJobFlowAliveWhenNoSteps: true, MasterInstanceFleet: fleet } };
    const legacy = { Instances: { MasterInstanceFleet: { TargetOnDemandCapacity: 1 } } };
    expect(completeEmrDriftBaseline(legacy, aws)).toEqual(aws);
    // Captured by the new read without InstanceTypeConfigs: one EMR now reports is drift.
    const captured = { Instances: { KeepJobFlowAliveWhenNoSteps: true, MasterInstanceFleet: { TargetOnDemandCapacity: 1 } } };
    const completed = completeEmrDriftBaseline(captured, aws) as any;
    expect('InstanceTypeConfigs' in completed.Instances.MasterInstanceFleet).toBe(false);
  });

  it("completes the members EMR fills inside a fleet's partly declared specifications", () => {
    const base = {
      Instances: {
        KeepJobFlowAliveWhenNoSteps: true,
        TaskInstanceFleets: [{ LaunchSpecifications: { SpotSpecification: { TimeoutDurationMinutes: 20 } } }],
      },
    };
    const aws = {
      Instances: {
        KeepJobFlowAliveWhenNoSteps: true,
        TaskInstanceFleets: [
          {
            LaunchSpecifications: {
              SpotSpecification: { TimeoutDurationMinutes: 20, TimeoutAction: 'TERMINATE_CLUSTER', AllocationStrategy: 'price-capacity-optimized' },
            },
          },
        ],
      },
    };
    expect(completeEmrDriftBaseline(base, aws)).toEqual(aws);
    // A declared member's value is still compared.
    const changed = structuredClone(aws);
    changed.Instances.TaskInstanceFleets[0]!.LaunchSpecifications.SpotSpecification.TimeoutDurationMinutes = 30;
    expect(
      (completeEmrDriftBaseline(base, changed) as typeof aws).Instances.TaskInstanceFleets[0]!.LaunchSpecifications
        .SpotSpecification.TimeoutDurationMinutes
    ).toBe(20);
  });

  it("completes a fleet instance type config's EBS that EMR attaches", () => {
    const base = { Instances: { KeepJobFlowAliveWhenNoSteps: true, CoreInstanceFleet: { InstanceTypeConfigs: [{ InstanceType: 'm5.xlarge' }] } } };
    const aws = {
      Instances: {
        KeepJobFlowAliveWhenNoSteps: true,
        CoreInstanceFleet: {
          InstanceTypeConfigs: [
            {
              InstanceType: 'm5.xlarge',
              EbsConfiguration: { EbsBlockDeviceConfigs: [{ VolumeSpecification: { VolumeType: 'gp2', SizeInGB: 32 }, VolumesPerInstance: 2 }] },
            },
          ],
        },
      },
    };
    expect(completeEmrDriftBaseline(base, aws)).toEqual(aws);
  });

  it('returns the baseline by identity when nothing is missing', () => {
    expect(completeEmrDriftBaseline(live, live)).toBe(live);
  });
});


describe('canonicalizeDriftPair (go-to-k/cdkd#7912, #8448)', () => {
  it("compares a master or core group's scaling rule Action.Market as sent (dropped)", async () => {
    const rule = { Name: 'r', Action: { Market: 'ON_DEMAND', SimpleScalingPolicyConfiguration: { ScalingAdjustment: 1 } } };
    const asRead = { Name: 'r', Action: { SimpleScalingPolicyConfiguration: { ScalingAdjustment: 1 } } };
    const baseline = {
      Instances: {
        KeepJobFlowAliveWhenNoSteps: true,
        CoreInstanceGroup: { InstanceCount: 1, AutoScalingPolicy: { Rules: [rule] } },
      },
    };
    const aws = {
      Instances: {
        KeepJobFlowAliveWhenNoSteps: true,
        CoreInstanceGroup: { InstanceCount: 1, AutoScalingPolicy: { Rules: [asRead] } },
      },
    };
    const pair = await new EMRClusterProvider().canonicalizeDriftPair(TYPE, baseline, aws, baseline);
    expect(pair.baseline['Instances']).toEqual(aws.Instances);
  });
});
