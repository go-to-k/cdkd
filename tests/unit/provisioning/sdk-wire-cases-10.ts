import { describe, expect, it } from 'vite-plus/test';
import {
  ACCOUNT,
  DECLARED_DEFAULT,
  TAG_THROWS,
  createOnlyOf,
  record,
  setOutputOverrides,
  type Bag,
  type Throw,
  type TypeCase,
} from './sdk-wire-harness.js';
import { EMRClusterProvider } from '../../../src/provisioning/providers/emr-cluster-provider.js';
import { EMRInstanceFleetConfigProvider } from '../../../src/provisioning/providers/emr-instance-fleet-config-provider.js';
import { EMRInstanceGroupConfigProvider } from '../../../src/provisioning/providers/emr-instance-group-config-provider.js';
import { RDSDBProxyProvider } from '../../../src/provisioning/providers/rds-dbproxy-provider.js';
import { RDSDBProxyEndpointProvider } from '../../../src/provisioning/providers/rds-dbproxy-endpoint-provider.js';
import { RDSDBProxyTargetGroupProvider } from '../../../src/provisioning/providers/rds-dbproxy-targetgroup-provider.js';
import { ResourceUpdateNotSupportedError } from '../../../src/utils/error-handler.js';

/**
 * The tenth batch of wire cases (#3723): the EMR cluster, instance fleet and
 * instance group (`@aws-sdk/client-emr`), and the RDS DB proxy, its endpoint
 * and its target group (`@aws-sdk/client-rds`). Every one builds its own
 * clients, so `sdk-wire-coverage-10.test.ts` mocks both packages.
 */

const ALL_DIRECTIONS = ['create', 'update-add', 'update-remove'];
const REQUIRED = (why: string, says: RegExp): Throw => ({ why, says });
const TAG_LIST = [
  { Key: 'k1', Value: 'v1' },
  { Key: 'k2', Value: 'v2' },
];
const KMS = `arn:aws:kms:us-east-1:${ACCOUNT}:key/k1`;

/**
 * A copy sharing no object with any other bag: the harness's `without` is a
 * `structuredClone`, which KEEPS shared references, so a block reused in two
 * places would lose a path in both at once.
 */
const fresh = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

// --- shared EMR blocks ------------------------------------------------------------

const EMR_CONFIGURATIONS = [
  {
    Classification: 'spark-defaults',
    ConfigurationProperties: { 'spark.a': '1', 'spark.b': '2' },
    Configurations: [{ Classification: 'inner', ConfigurationProperties: { c: '3' } }],
  },
];

const EBS_CONFIGURATION = {
  EbsOptimized: true,
  EbsBlockDeviceConfigs: [
    {
      VolumesPerInstance: 2,
      VolumeSpecification: { SizeInGB: 64, VolumeType: 'gp3', Iops: 3000, Throughput: 125 },
    },
  ],
};

const AUTO_SCALING_POLICY = {
  Constraints: { MinCapacity: 1, MaxCapacity: 4 },
  Rules: [
    {
      Name: 'scale-out',
      Description: 'd',
      Action: {
        Market: 'ON_DEMAND',
        SimpleScalingPolicyConfiguration: {
          AdjustmentType: 'CHANGE_IN_CAPACITY',
          ScalingAdjustment: 1,
          CoolDown: 300,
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
          Threshold: 15,
          Unit: 'PERCENT',
          Dimensions: [{ Key: 'JobFlowId', Value: '${emr.clusterId}' }],
        },
      },
    },
  ],
};

const INSTANCE_GROUP = (name: string): Bag =>
  fresh({
    Name: name,
    InstanceType: 'm5.xlarge',
    InstanceCount: 1,
    Market: 'SPOT',
    BidPrice: '0.1',
    CustomAmiId: 'ami-1',
    Configurations: EMR_CONFIGURATIONS,
    EbsConfiguration: EBS_CONFIGURATION,
    AutoScalingPolicy: AUTO_SCALING_POLICY,
  });

const CAPACITY_RESERVATION = {
  UsageStrategy: 'use-capacity-reservations-first',
  CapacityReservationPreference: 'open',
  CapacityReservationResourceGroupArn: `arn:aws:resource-groups:us-east-1:${ACCOUNT}:group/g`,
};

const INSTANCE_TYPE_CONFIGS = [
  {
    InstanceType: 'm5.xlarge',
    WeightedCapacity: 1,
    BidPrice: '0.1',
    BidPriceAsPercentageOfOnDemandPrice: 50,
    CustomAmiId: 'ami-1',
    Priority: 1,
    Configurations: EMR_CONFIGURATIONS,
    EbsConfiguration: EBS_CONFIGURATION,
  },
  { InstanceType: 'm5.2xlarge', WeightedCapacity: 2 },
];

const LAUNCH_SPECIFICATIONS = {
  OnDemandSpecification: {
    AllocationStrategy: 'lowest-price',
    CapacityReservationOptions: CAPACITY_RESERVATION,
  },
  SpotSpecification: {
    AllocationStrategy: 'capacity-optimized',
    BlockDurationMinutes: 60,
    TimeoutAction: 'SWITCH_TO_ON_DEMAND',
    TimeoutDurationMinutes: 10,
  },
};

const RESIZE_SPECIFICATIONS = {
  OnDemandResizeSpecification: {
    AllocationStrategy: 'lowest-price',
    TimeoutDurationMinutes: 20,
    CapacityReservationOptions: CAPACITY_RESERVATION,
  },
  SpotResizeSpecification: { AllocationStrategy: 'capacity-optimized', TimeoutDurationMinutes: 30 },
};

const INSTANCE_FLEET = (name: string): Bag =>
  fresh({
    Name: name,
    TargetOnDemandCapacity: 1,
    TargetSpotCapacity: 2,
    InstanceTypeConfigs: INSTANCE_TYPE_CONFIGS,
    LaunchSpecifications: LAUNCH_SPECIFICATIONS,
    ResizeSpecifications: RESIZE_SPECIFICATIONS,
  });

// --- AWS::EMR::Cluster ------------------------------------------------------------

const CLUSTER_ID = 'j-ABC123';

/** RunJobFlow answers the id, and the ready wait's first DescribeCluster reads WAITING. */
function armCluster(): void {
  setOutputOverrides({
    RunJobFlowCommand: () => ({ JobFlowId: CLUSTER_ID }),
    DescribeClusterCommand: () => ({ Cluster: { Id: CLUSTER_ID, Status: { State: 'WAITING' } } }),
  });
}

const INSTANCES_COMMON = {
  Ec2KeyName: 'key',
  Ec2SubnetId: 'subnet-1',
  HadoopVersion: '3.3',
  Placement: { AvailabilityZone: 'us-east-1a' },
  KeepJobFlowAliveWhenNoSteps: true,
  UnhealthyNodeReplacement: true,
  EmrManagedMasterSecurityGroup: 'sg-m',
  EmrManagedSlaveSecurityGroup: 'sg-s',
  ServiceAccessSecurityGroup: 'sg-sa',
  AdditionalMasterSecurityGroups: ['sg-am1', 'sg-am2'],
  AdditionalSlaveSecurityGroups: ['sg-as1', 'sg-as2'],
};

const CLUSTER_TOP: Bag = fresh({
  Name: 'cluster',
  ReleaseLabel: 'emr-7.0.0',
  ServiceRole: 'EMR_DefaultRole',
  JobFlowRole: 'EMR_EC2_DefaultRole',
  LogUri: 's3://bucket/logs/',
  LogEncryptionKmsKeyId: KMS,
  AdditionalInfo: '{"a":"b"}',
  AutoScalingRole: 'EMR_AutoScaling_DefaultRole',
  ScaleDownBehavior: 'TERMINATE_AT_TASK_COMPLETION',
  CustomAmiId: 'ami-1',
  OSReleaseLabel: '2.0.20240101.0',
  SecurityConfiguration: 'sc',
  EbsRootVolumeSize: 20,
  EbsRootVolumeIops: 3000,
  EbsRootVolumeThroughput: 125,
  StepConcurrencyLevel: 2,
  VisibleToAllUsers: true,
  Applications: [
    { Name: 'Spark', Version: '3.5', Args: ['a1'], AdditionalInfo: { k: 'v' } },
    { Name: 'Hive' },
  ],
  Configurations: EMR_CONFIGURATIONS,
  BootstrapActions: [
    { Name: 'boot', ScriptBootstrapAction: { Path: 's3://bucket/boot.sh', Args: ['x'] } },
  ],
  Steps: [
    {
      Name: 'step',
      ActionOnFailure: 'CONTINUE',
      HadoopJarStep: {
        Jar: 'command-runner.jar',
        MainClass: 'Main',
        Args: ['spark-submit'],
        StepProperties: [{ Key: 'sk', Value: 'sv' }],
      },
    },
  ],
  KerberosAttributes: {
    Realm: 'EC2.INTERNAL',
    KdcAdminPassword: 'kdc',
    CrossRealmTrustPrincipalPassword: 'cross',
    ADDomainJoinUser: 'joiner',
    ADDomainJoinPassword: 'join',
  },
  PlacementGroupConfigs: [{ InstanceRole: 'MASTER', PlacementStrategy: 'SPREAD' }],
  ManagedScalingPolicy: {
    ComputeLimits: {
      UnitType: 'Instances',
      MinimumCapacityUnits: 2,
      MaximumCapacityUnits: 10,
      MaximumOnDemandCapacityUnits: 5,
      MaximumCoreCapacityUnits: 3,
    },
    ScalingStrategy: 'ADVANCED',
    UtilizationPerformanceIndex: 50,
  },
  AutoTerminationPolicy: { IdleTimeout: 3600 },
  MonitoringConfiguration: {
    CloudWatchLogConfiguration: {
      Enabled: true,
      LogGroupName: '/aws/emr/cluster',
      LogStreamNamePrefix: 'prefix',
      EncryptionKeyArn: KMS,
      LogTypes: { STEP_LOGS: ['stdout', 'stderr'] },
    },
  },
  SessionEnabled: true,
  Tags: TAG_LIST,
});

/**
 * The `Instances` members whose change, as `describeEmrRdsExtras` varies it
 * (a string member renamed, a boolean flipped, a list shortened), the deploy
 * diff REPLACES the cluster for (go-to-k/cdkd#5418,
 * `emrClusterInstancesReplaced`): `update()` refuses each before any call, as
 * defence in depth. The schema lists no create-only path under `Instances`,
 * so the case marks each create-only itself, leaving `TerminationProtected`
 * and `UnhealthyNodeReplacement` the updatable paths. Those marks skip every
 * update probe under them, so `describeEmrRdsExtras` checks each member's
 * refusal. A group's or fleet's in-place members (`InstanceCount`,
 * `AutoScalingPolicy`, the target capacities; go-to-k/cdkd#5422) cannot be
 * probed here (the update-vary base drops the whole group, a replacement), so
 * the provider's unit tests cover them.
 */
const INSTANCES_FIXED = [
  'AdditionalMasterSecurityGroups',
  'AdditionalSlaveSecurityGroups',
  'CoreInstanceFleet',
  'CoreInstanceGroup',
  'Ec2KeyName',
  'Ec2SubnetId',
  'Ec2SubnetIds',
  'EmrManagedMasterSecurityGroup',
  'EmrManagedSlaveSecurityGroup',
  'HadoopVersion',
  'KeepJobFlowAliveWhenNoSteps',
  'MasterInstanceFleet',
  'MasterInstanceGroup',
  'Placement',
  'ServiceAccessSecurityGroup',
  'TaskInstanceFleets',
  'TaskInstanceGroups',
].map((member) => `Instances.${member}`);

/**
 * Removing `UnhealthyNodeReplacement` is refused before any call: CloudFormation
 * fails that update too (go-to-k/cdkd#5422).
 */
const UNHEALTHY_REMOVAL_REFUSED: Throw = {
  why: 'removing UnhealthyNodeReplacement fails under CloudFormation too, so update() refuses it (go-to-k/cdkd#5422)',
  says: /removing Instances\.UnhealthyNodeReplacement fails under CloudFormation/,
};

/**
 * go-to-k/cdkd#7912: an instance group's `AutoScalingPolicy.Rules[].Action.Market`
 * is dropped before every send (`toSdkInstanceGroupAutoScalingPolicy`): EMR keeps
 * no such member on a group and `AddInstanceGroups` refuses it, while
 * CloudFormation accepts it and stores nothing.
 */
const ACTION_MARKET_DROPPED =
  "dropped by toSdkInstanceGroupAutoScalingPolicy: EMR keeps no Action.Market on an instance group and refuses it on AddInstanceGroups, where CloudFormation accepts it and stores nothing (go-to-k/cdkd#7912)";

const CLUSTER_CASE: TypeCase = {
  resourceType: 'AWS::EMR::Cluster',
  provider: () => new EMRClusterProvider({ pollIntervalMs: 0 }),
  physicalId: CLUSTER_ID,
  createOnly: new Set([...createOnlyOf('AWS::EMR::Cluster'), ...INSTANCES_FIXED]),
  arm: () => armCluster(),
  exempt: {},
  targets: [
    { path: ['Tags', 0], command: 'RemoveTagsCommand', names: 'k1', notNames: 'k2' },
    { path: ['Tags', 1], command: 'RemoveTagsCommand', names: 'k2', notNames: 'k1' },
  ],
  bags: [
    {
      name: 'every top-level member, instance groups',
      bag: {
        ...CLUSTER_TOP,
        Instances: {
          ...INSTANCES_COMMON,
          MasterInstanceGroup: INSTANCE_GROUP('master'),
          CoreInstanceGroup: INSTANCE_GROUP('core'),
          TaskInstanceGroups: [INSTANCE_GROUP('task')],
        },
      },
      expectedSilent: {
        ...Object.fromEntries(
          ['create', 'create-vary'].flatMap((probe) =>
            [
              'CoreInstanceGroup',
              'MasterInstanceGroup',
              'TaskInstanceGroups.0',
            ].map((group) => [
              `${probe}:Instances.${group}.AutoScalingPolicy.Rules.0.Action.Market`,
              ACTION_MARKET_DROPPED,
            ])
          )
        ),
        'update-vary:Instances.UnhealthyNodeReplacement':
          "the vary probe's base drops all of Instances, a replacing change refused before any call; the 'unhealthy node replacement' bag varies it alone",
        'update-remove:StepConcurrencyLevel':
          'left in place on removal: ModifyCluster keeps a setting it is not sent, and CloudFormation keeps it too (CFn A/B, LEFT_IN_PLACE_ON_REMOVAL in emr-cluster/shared.ts)',
        'update-remove:VisibleToAllUsers':
          'kept on removal: CloudFormation keeps the live value, so update() sends no SetVisibleToAllUsers (CFn A/B on go-to-k/cdkd#7506, keptVisibleToAllUsersWarning in emr-cluster/shared.ts)',
      },
      expectedRemovalThrows: {
        ...TAG_THROWS(ALL_DIRECTIONS, 2),
        'update-remove:Instances.UnhealthyNodeReplacement': UNHEALTHY_REMOVAL_REFUSED,
        'update-remove:ManagedScalingPolicy.ComputeLimits': {
          why: 'a ManagedScalingPolicy with no ComputeLimits has nothing to put, and CloudFormation fails that update (measured, go-to-k/cdkd#7946), so update() refuses it',
          says: /ManagedScalingPolicy declares no ComputeLimits/,
        },
      },
    },
    {
      name: 'instance fleets',
      bag: {
        Name: 'cluster',
        Instances: {
          Ec2SubnetIds: ['subnet-1', 'subnet-2'],
          MasterInstanceFleet: INSTANCE_FLEET('master'),
          CoreInstanceFleet: INSTANCE_FLEET('core'),
          TaskInstanceFleets: [INSTANCE_FLEET('task')],
        },
      },
    },
    {
      // Alone in `Instances`: the update-vary probe's base drops the leaf's
      // parent, and beside any other member that is a refused topology
      // change, not the SetTerminationProtection under test.
      name: 'termination protection',
      bag: { Name: 'cluster', Instances: { TerminationProtected: true } },
    },
    {
      // Alone in `Instances` for the same reason (go-to-k/cdkd#5422).
      name: 'unhealthy node replacement',
      bag: { Name: 'cluster', Instances: { UnhealthyNodeReplacement: false } },
      expectedRemovalThrows: {
        'update-remove:Instances': UNHEALTHY_REMOVAL_REFUSED,
        'update-remove:Instances.UnhealthyNodeReplacement': UNHEALTHY_REMOVAL_REFUSED,
      },
    },
  ],
};

// --- AWS::EMR::InstanceFleetConfig ------------------------------------------------

const FLEET_ID = 'if-1';

/**
 * AddInstanceFleet answers the fleet id, and ListInstanceFleets answers that
 * fleet RUNNING with the capacities the last AddInstanceFleet /
 * ModifyInstanceFleet sent provisioned, so the capacity wait
 * (`waitForFleetReady`) settles on its first poll in either direction. Its
 * live TARGETS start at the bag's (1 / 2) and follow what was sent: update()
 * reads them for a capacity the desired side lacks (go-to-k/cdkd#7506), as
 * AWS always reports both.
 */
function armFleet(): void {
  let provisioned = { onDemand: 0, spot: 0 };
  let targets = { onDemand: 1, spot: 2 };
  const sent = (fleet: unknown): Record<string, unknown> => {
    const f = (fleet ?? {}) as { TargetOnDemandCapacity?: number; TargetSpotCapacity?: number };
    provisioned = { onDemand: f.TargetOnDemandCapacity ?? 0, spot: f.TargetSpotCapacity ?? 0 };
    targets = provisioned;
    return {};
  };
  setOutputOverrides({
    AddInstanceFleetCommand: (input) => ({ ...sent(input['InstanceFleet']), InstanceFleetId: FLEET_ID }),
    ModifyInstanceFleetCommand: (input) => sent(input['InstanceFleet']),
    ListInstanceFleetsCommand: () => ({
      InstanceFleets: [
        {
          Id: FLEET_ID,
          Status: { State: 'RUNNING' },
          ProvisionedOnDemandCapacity: provisioned.onDemand,
          ProvisionedSpotCapacity: provisioned.spot,
          TargetOnDemandCapacity: targets.onDemand,
          TargetSpotCapacity: targets.spot,
        },
      ],
    }),
  });
}

const FLEET_CASE: TypeCase = {
  resourceType: 'AWS::EMR::InstanceFleetConfig',
  provider: () => new EMRInstanceFleetConfigProvider({ pollIntervalMs: 0 }),
  physicalId: FLEET_ID,
  createOnly: createOnlyOf('AWS::EMR::InstanceFleetConfig'),
  arm: () => armFleet(),
  exempt: {},
  targets: [
    // ModifyInstanceFleet re-sends the whole list: the removed type must not ride along.
    {
      path: ['InstanceTypeConfigs', 0],
      command: 'ModifyInstanceFleetCommand',
      names: '"m5.2xlarge"',
      notNames: '"m5.xlarge"',
    },
  ],
  bags: [
    {
      name: 'every property',
      bag: { ClusterId: CLUSTER_ID, InstanceFleetType: 'TASK', ...INSTANCE_FLEET('task') },
      expectedSilent: Object.fromEntries(
        ['InstanceTypeConfigs', 'ResizeSpecifications'].map((key) => [
          `update-remove:${key}`,
          'left in place on removal: ModifyInstanceFleet keeps a field it is not sent, and CloudFormation keeps it too (CFn A/B, emr-instance-fleet-config/shared.ts:48-61)',
        ]).concat(
          ['TargetOnDemandCapacity', 'TargetSpotCapacity'].map((key) => [
            `update-remove:${key}`,
            'kept on removal: CloudFormation keeps the live target, so a removal alone sends no ModifyInstanceFleet (CFn A/B on go-to-k/cdkd#7506, CAPACITIES in emr-instance-fleet-config/shared.ts)',
          ])
        )
      ),
      expectedRemovalThrows: {
        'create:ClusterId': REQUIRED(
          'ClusterId is required: create() refuses a fleet without its cluster before any call (emr-instance-fleet-config/create.ts:44-51)',
          /is missing ClusterId/
        ),
      },
    },
  ],
};

// --- AWS::EMR::InstanceGroupConfig ------------------------------------------------

const GROUP_ID = 'ig-1';

/**
 * AddInstanceGroups answers the group id, and ListInstanceGroups answers that
 * group RUNNING with the count the last AddInstanceGroups /
 * ModifyInstanceGroups sent running and a sent policy ATTACHED, so the waits
 * (`waitForGroupReady`, `waitForAutoScalingPolicySettled`) settle on their
 * first poll.
 */
function armGroup(): void {
  let running = 0;
  let policy = false;
  const sent = (groups: unknown): Record<string, unknown> => {
    running = ((groups as { InstanceCount?: number }[] | undefined)?.[0]?.InstanceCount ?? 0);
    return {};
  };
  setOutputOverrides({
    AddInstanceGroupsCommand: (input) => {
      policy =
        (input['InstanceGroups'] as { AutoScalingPolicy?: unknown }[] | undefined)?.[0]
          ?.AutoScalingPolicy !== undefined;
      return { ...sent(input['InstanceGroups']), InstanceGroupIds: [GROUP_ID] };
    },
    ModifyInstanceGroupsCommand: (input) => sent(input['InstanceGroups']),
    PutAutoScalingPolicyCommand: () => {
      policy = true;
      return {};
    },
    RemoveAutoScalingPolicyCommand: () => {
      policy = false;
      return {};
    },
    ListInstanceGroupsCommand: () => ({
      InstanceGroups: [
        {
          Id: GROUP_ID,
          Status: { State: 'RUNNING' },
          RunningInstanceCount: running,
          // The policy wait after a Put (go-to-k/cdkd#7132) settles at once.
          ...(policy && { AutoScalingPolicy: { Status: { State: 'ATTACHED' } } }),
        },
      ],
    }),
  });
}

const GROUP_CASE: TypeCase = {
  resourceType: 'AWS::EMR::InstanceGroupConfig',
  provider: () => new EMRInstanceGroupConfigProvider({ pollIntervalMs: 0 }),
  physicalId: GROUP_ID,
  createOnly: createOnlyOf('AWS::EMR::InstanceGroupConfig'),
  arm: () => armGroup(),
  exempt: {},
  targets: [],
  bags: [
    {
      name: 'every property',
      bag: { JobFlowId: CLUSTER_ID, InstanceRole: 'TASK', ...INSTANCE_GROUP('task') },
      expectedSilent: {
        'create:AutoScalingPolicy.Rules.0.Action.Market': ACTION_MARKET_DROPPED,
        'create-vary:AutoScalingPolicy.Rules.0.Action.Market': ACTION_MARKET_DROPPED,
        'update-vary:AutoScalingPolicy.Rules.0.Action.Market': ACTION_MARKET_DROPPED,
        'update-add:AutoScalingPolicy.Rules.0.Action.Market': ACTION_MARKET_DROPPED,
        'update-remove:AutoScalingPolicy.Rules.0.Action.Market': ACTION_MARKET_DROPPED,
      },
      expectedRemovalThrows: {
        'create:JobFlowId': REQUIRED(
          'JobFlowId is required: create() refuses a group without its cluster before any call (emr-instance-group-config-provider.ts:314-321)',
          /is missing JobFlowId/
        ),
      },
    },
  ],
};

// --- AWS::RDS::DBProxy ------------------------------------------------------------

const PROXY_ARN = `arn:aws:rds:us-east-1:${ACCOUNT}:db-proxy:prx-1`;

/** DescribeDBProxies answers the proxy available: the create wait returns on its first poll. */
function armProxy(): void {
  setOutputOverrides({
    DescribeDBProxiesCommand: () => ({
      DBProxies: [
        { Status: 'available', Endpoint: 'proxy.example', DBProxyArn: PROXY_ARN, VpcId: 'vpc-1' },
      ],
    }),
  });
}

const PROXY_REQUIRED = (key: string, line: number, says: RegExp): Throw =>
  REQUIRED(
    `${key} is required: create() refuses a proxy without it before any call (rds-dbproxy/create.ts:${line})`,
    says
  );

/**
 * The RDS proxy family reads Tags with an optional Value
 * (`DBPROXY_TAG_OPTIONS`), so only a removed Key is refused before any call.
 */
const RDS_TAG_KEY_THROWS: Record<string, Throw> = Object.fromEntries(
  ALL_DIRECTIONS.flatMap((d) =>
    [0, 1].map((i) => [
      `${d}:Tags.${i}.Key`,
      REQUIRED(
        'a Tags entry without its Key is refused before any call (go-to-k/cdkd#3994; the Value is optional for the RDS proxy family)',
        /is not a list of tags with a non-empty string Key and an optional scalar Value/
      ),
    ])
  )
);

const PROXY_CASE: TypeCase = {
  resourceType: 'AWS::RDS::DBProxy',
  provider: () => new RDSDBProxyProvider(),
  physicalId: 'proxy',
  createOnly: createOnlyOf('AWS::RDS::DBProxy'),
  arm: () => armProxy(),
  exempt: {},
  targets: [
    {
      path: ['Tags', 0],
      command: 'RemoveTagsFromResourceCommand',
      names: 'k1',
      notNames: 'k2',
    },
    // ModifyDBProxy sends the whole desired Auth list (form-encoded: `:` is `%3A`).
    {
      path: ['Auth', 1],
      command: 'ModifyDBProxyCommand',
      names: 'secret%3As1',
      notNames: 'secret%3As2',
    },
  ],
  bags: [
    {
      name: 'every property',
      bag: {
        DBProxyName: 'proxy',
        EngineFamily: 'POSTGRESQL',
        RoleArn: `arn:aws:iam::${ACCOUNT}:role/proxy`,
        VpcSubnetIds: ['subnet-1', 'subnet-2'],
        VpcSecurityGroupIds: ['sg-1', 'sg-2'],
        RequireTLS: true,
        IdleClientTimeout: 900,
        DebugLogging: true,
        DefaultAuthScheme: 'NONE',
        EndpointNetworkType: 'DUAL',
        TargetConnectionNetworkType: 'IPV6',
        Auth: [
          {
            AuthScheme: 'SECRETS',
            SecretArn: `arn:aws:secretsmanager:us-east-1:${ACCOUNT}:secret:s1`,
            IAMAuth: 'REQUIRED',
            ClientPasswordAuthType: 'POSTGRES_SCRAM_SHA_256',
            Description: 'd1',
          },
          {
            AuthScheme: 'SECRETS',
            SecretArn: `arn:aws:secretsmanager:us-east-1:${ACCOUNT}:secret:s2`,
          },
        ],
        Tags: TAG_LIST,
      },
      expectedSilent: {
        ...Object.fromEntries(
          ['DebugLogging', 'IdleClientTimeout', 'RequireTLS', 'VpcSecurityGroupIds'].map((key) => [
            `update-remove:${key}`,
            'left in place on removal: ModifyDBProxy keeps a setting it is not sent, and CloudFormation keeps it too (CFn A/B, rds-dbproxy/shared.ts:4-37)',
          ])
        ),
        'update-remove:RoleArn':
          'RoleArn is required, so no deployable template removes it: create() refuses a proxy without it (rds-dbproxy/create.ts:63-70), and update() sends only a declared value (rds-dbproxy/update.ts:161-171)',
        'update-remove:DefaultAuthScheme':
          'left in place on removal: ModifyDBProxy keeps a setting it is not sent, and the update warns (RETAINED_ON_REMOVAL, rds-dbproxy/shared.ts:4-37; go-to-k/cdkd#2762)',
      },
      expectedRemovalThrows: {
        'create:EngineFamily': PROXY_REQUIRED('EngineFamily', 47, /EngineFamily is required/),
        'create:Auth': REQUIRED(
          'Auth is required while DefaultAuthScheme is NONE (this bag) or unset: create() refuses a proxy without it before any call (rds-dbproxy/create.ts:55-62)',
          /Auth \(at least one entry\) is required/
        ),
        'create:RoleArn': PROXY_REQUIRED('RoleArn', 63, /RoleArn is required/),
        'create:VpcSubnetIds': PROXY_REQUIRED(
          'VpcSubnetIds',
          71,
          /VpcSubnetIds \(at least one\) is required/
        ),
        'update-remove:Auth': REQUIRED(
          'an Auth removal is refused before any call: AWS requires Auth while DefaultAuthScheme is NONE or unset, and CloudFormation fails the same update (CFn A/B, rds-dbproxy/shared.ts:39-95, rds-dbproxy/update.ts:60-79)',
          /Auth was removed from the template/
        ),
        ...RDS_TAG_KEY_THROWS,
      },
    },
  ],
};

// --- AWS::RDS::DBProxyEndpoint ----------------------------------------------------

/** DescribeDBProxyEndpoints answers the endpoint available: the create wait returns at once. */
function armEndpoint(): void {
  setOutputOverrides({
    DescribeDBProxyEndpointsCommand: () => ({
      DBProxyEndpoints: [
        {
          Status: 'available',
          Endpoint: 'ep.example',
          DBProxyEndpointArn: `arn:aws:rds:us-east-1:${ACCOUNT}:db-proxy-endpoint:prx-endpoint-1`,
          IsDefault: false,
          VpcId: 'vpc-1',
        },
      ],
    }),
  });
}

/**
 * The schema lists no create-only `TargetRole`, but `ModifyDBProxyEndpoint`
 * takes no such member: the engine's replacement rules replace on a change
 * (src/analyzer/replacement-rules/rules.ts:525-537), and `update()` refuses one
 * before any call as defence in depth (rds-dbproxy-endpoint-provider.ts:336-357).
 */
const TARGET_ROLE_REFUSED = REQUIRED(
  'a TargetRole change is refused before any call: ModifyDBProxyEndpoint has no TargetRole member (rds-dbproxy-endpoint-provider.ts:336-357). The engine already replaces on a TargetRole change (src/analyzer/replacement-rules.ts:790-799), so this refusal is defence in depth',
  /TargetRole is immutable on AWS::RDS::DBProxyEndpoint/
);

const ENDPOINT_CASE: TypeCase = {
  resourceType: 'AWS::RDS::DBProxyEndpoint',
  provider: () => new RDSDBProxyEndpointProvider(),
  physicalId: 'ep',
  createOnly: createOnlyOf('AWS::RDS::DBProxyEndpoint'),
  arm: () => armEndpoint(),
  exempt: {},
  targets: [
    {
      path: ['Tags', 0],
      command: 'RemoveTagsFromResourceCommand',
      names: 'k1',
      notNames: 'k2',
    },
    {
      path: ['VpcSecurityGroupIds', 0],
      command: 'ModifyDBProxyEndpointCommand',
      names: '=sg-2',
      notNames: '=sg-1',
    },
  ],
  bags: [
    {
      name: 'every property',
      bag: {
        DBProxyEndpointName: 'ep',
        DBProxyName: 'proxy',
        VpcSubnetIds: ['subnet-1', 'subnet-2'],
        VpcSecurityGroupIds: ['sg-1', 'sg-2'],
        TargetRole: 'READ_ONLY',
        EndpointNetworkType: 'DUAL',
        Tags: TAG_LIST,
      },
      expectedSilent: {
        'update-vary:TargetRole': TARGET_ROLE_REFUSED.why,
        'update-remove:VpcSecurityGroupIds':
          'kept on removal: CloudFormation keeps the live security groups when VpcSecurityGroupIds is removed (real CloudFormation A/B, go-to-k/cdkd#7506), so update() sends nothing; only a rollback revert puts back the observed list (rds-dbproxy/endpoint-security-groups.ts)',
      },
      expectedRemovalThrows: {
        'create:DBProxyName': REQUIRED(
          'DBProxyName is required: create() refuses an endpoint without its proxy before any call (rds-dbproxy-endpoint-provider.ts:173-180)',
          /DBProxyName is required/
        ),
        'create:VpcSubnetIds': REQUIRED(
          'VpcSubnetIds is required: create() refuses an endpoint without one before any call (rds-dbproxy-endpoint-provider.ts:184-191)',
          /VpcSubnetIds \(at least one\) is required/
        ),
        'update-add:TargetRole': TARGET_ROLE_REFUSED,
        'update-remove:TargetRole': TARGET_ROLE_REFUSED,
        ...RDS_TAG_KEY_THROWS,
      },
    },
  ],
};

// --- AWS::RDS::DBProxyTargetGroup -------------------------------------------------

const TARGET_GROUP_ARN = `arn:aws:rds:us-east-1:${ACCOUNT}:target-group:prx-tg-1`;

/** DescribeDBProxyTargetGroups answers the default group's ARN, which create records. */
function armTargetGroup(): void {
  const registered = { clusters: new Set<string>(), instances: new Set<string>() };
  setOutputOverrides({
    DescribeDBProxyTargetGroupsCommand: () => ({
      TargetGroups: [{ TargetGroupArn: TARGET_GROUP_ARN, TargetGroupName: 'default' }],
    }),
    // go-to-k/cdkd#7132: each target RegisterDBProxyTargets named reads
    // AVAILABLE, as it does once the proxy health-checks it (a cluster
    // through its member instance rows).
    RegisterDBProxyTargetsCommand: (input) => {
      for (const id of (input['DBClusterIdentifiers'] as string[] | undefined) ?? []) {
        registered.clusters.add(id);
      }
      for (const id of (input['DBInstanceIdentifiers'] as string[] | undefined) ?? []) {
        registered.instances.add(id);
      }
      return {};
    },
    DescribeDBProxyTargetsCommand: () => ({
      Targets: [
        ...[...registered.clusters].map((id) => ({
          Type: 'RDS_INSTANCE',
          RdsResourceId: `${id}-member`,
          TrackedClusterId: id,
          TargetHealth: { State: 'AVAILABLE' },
        })),
        ...[...registered.instances].map((id) => ({
          Type: 'RDS_INSTANCE',
          RdsResourceId: id,
          TargetHealth: { State: 'AVAILABLE' },
        })),
      ],
    }),
  });
}

const TARGET_GROUP_CASE: TypeCase = {
  resourceType: 'AWS::RDS::DBProxyTargetGroup',
  provider: () => new RDSDBProxyTargetGroupProvider(),
  physicalId: TARGET_GROUP_ARN,
  createOnly: createOnlyOf('AWS::RDS::DBProxyTargetGroup'),
  arm: () => armTargetGroup(),
  exempt: {},
  targets: [
    {
      path: ['Tags', 0],
      command: 'RemoveTagsFromResourceCommand',
      names: 'k1',
      notNames: 'k2',
    },
    {
      path: ['DBClusterIdentifiers', 0],
      command: 'DeregisterDBProxyTargetsCommand',
      names: 'cluster-a',
      notNames: 'cluster-b',
    },
    {
      path: ['DBInstanceIdentifiers', 1],
      command: 'DeregisterDBProxyTargetsCommand',
      names: 'inst-b',
      notNames: 'inst-a',
    },
  ],
  bags: [
    {
      name: 'every property',
      bag: {
        DBProxyName: 'proxy',
        TargetGroupName: 'default',
        DBClusterIdentifiers: ['cluster-a', 'cluster-b'],
        DBInstanceIdentifiers: ['inst-a', 'inst-b'],
        ConnectionPoolConfigurationInfo: {
          ConnectionBorrowTimeout: 120,
          InitQuery: 'SET x=1',
          MaxConnectionsPercent: 90,
          MaxIdleConnectionsPercent: 50,
          SessionPinningFilters: ['EXCLUDE_VARIABLE_SETS'],
        },
        Tags: TAG_LIST,
      },
      expectedSilent: {
        // The declared value is the one cdkd sends for an absent name
        // (rds-dbproxy-targetgroup/create.ts:37-42).
        'create:TargetGroupName': DECLARED_DEFAULT,
        'update-remove:ConnectionPoolConfigurationInfo': `kept on removal: CloudFormation keeps the live pool settings when the template removes the block (real CloudFormation A/B, go-to-k/cdkd#7538), so update() sends nothing; only a rollback revert puts back the observed block (rds-dbproxy-targetgroup/pool-config.ts)`,
      },
      expectedRemovalThrows: {
        'create:DBProxyName': REQUIRED(
          'DBProxyName is required: create() refuses a target group without its proxy before any call (rds-dbproxy-targetgroup/create.ts:29-36)',
          /DBProxyName is required/
        ),
        ...RDS_TAG_KEY_THROWS,
      },
    },
  ],
};

export const CASES_10: TypeCase[] = [
  CLUSTER_CASE,
  FLEET_CASE,
  GROUP_CASE,
  PROXY_CASE,
  ENDPOINT_CASE,
  TARGET_GROUP_CASE,
];

/** Direct-call checks the bag probes cannot make. */
export function describeEmrRdsExtras(): void {
  describe('AWS::EMR::Cluster update', () => {
    // Each member the case marks create-only, changed on the bag that carries
    // it: `update()` must refuse it and send nothing.
    const changed = (value: unknown): unknown => {
      if (typeof value === 'string') return `${value}-alt`;
      if (typeof value === 'boolean') return !value;
      if (Array.isArray(value)) return value.slice(1);
      const obj = value as Bag;
      const key = Object.keys(obj).find((k) => typeof obj[k] === 'string')!;
      return { ...obj, [key]: `${obj[key] as string}-alt` };
    };
    const members = INSTANCES_FIXED.map((path) => path.slice('Instances.'.length));
    it.each(members)('refuses an in-place Instances.%s change and sends nothing', async (member) => {
      const bag = CLUSTER_CASE.bags.map((b) => b.bag).find((b) => member in (b['Instances'] as Bag))!;
      const instances = bag['Instances'] as Bag;
      let thrown: unknown;
      armCluster();
      const outcome = await record(async () => {
        try {
          await new EMRClusterProvider({ pollIntervalMs: 0 }).update(
            'L',
            CLUSTER_ID,
            'AWS::EMR::Cluster',
            { ...bag, Instances: { ...instances, [member]: changed(instances[member]) } },
            bag
          );
        } catch (error) {
          thrown = error;
        }
      });
      expect(outcome).toEqual({ threw: false, wire: '' });
      expect(thrown).toBeInstanceOf(ResourceUpdateNotSupportedError);
      expect((thrown as Error).message).toContain(
        `Instances.${member} cannot be updated in place — CloudFormation replaces the cluster`
      );
    });
  });
}
