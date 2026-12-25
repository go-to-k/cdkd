import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const { send, remoteSend } = vi.hoisted(() => ({ send: vi.fn(), remoteSend: vi.fn() }));

const client = () => ({ send, destroy: vi.fn(), config: { region: () => Promise.resolve('us-east-1') } });

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    rds: client(),
    dynamoDB: client(),
    ec2: client(),
    cloudControl: client(),
  }),
}));
vi.mock('@aws-sdk/client-rds', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  RDSClient: vi.fn(() => client()),
}));
vi.mock('@aws-sdk/client-elastic-load-balancing-v2', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ElasticLoadBalancingV2Client: vi.fn(() => client()),
}));
vi.mock('@aws-sdk/client-codecommit', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  CodeCommitClient: vi.fn(() => client()),
}));
vi.mock('@aws-sdk/client-ecs', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ECSClient: vi.fn(() => client()),
}));
vi.mock('@aws-sdk/client-emr', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  EMRClient: vi.fn(() => client()),
}));
vi.mock('@aws-sdk/client-vpc-lattice', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  VPCLatticeClient: vi.fn(() => client()),
}));
vi.mock('@aws-sdk/client-application-auto-scaling', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ApplicationAutoScalingClient: vi.fn(() => client()),
}));
vi.mock('../../../src/utils/logger.js', () => {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const child: Record<string, unknown> = { ...logger };
  child['child'] = () => child;
  return { getLogger: () => child };
});

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { CodeCommitRepositoryProvider } from '../../../src/provisioning/providers/codecommit-repository-provider.js';
import { DynamoDBGlobalTableProvider } from '../../../src/provisioning/providers/dynamodb-globaltable-provider.js';
import { ECSProvider } from '../../../src/provisioning/providers/ecs-provider.js';
import { resetNotReadWarnings } from '../../../src/provisioning/providers/ecs/service-readback.js';
import { ELBv2Provider } from '../../../src/provisioning/providers/elbv2-provider.js';
import { EMRClusterProvider } from '../../../src/provisioning/providers/emr-cluster-provider.js';
import { RDSProvider } from '../../../src/provisioning/providers/rds-provider.js';
import type { ReadCurrentStateContext } from '../../../src/types/resource.js';

type Command = { constructor: { name: string }; input: Record<string, unknown> };
type Answers = Record<string, unknown>;

const DENIED = Symbol('denied');
const denied = (): Error =>
  Object.assign(new Error('not authorized'), { name: 'AccessDeniedException' });

/** Every command answers its entry (`{}` without one); a `DENIED` entry rejects. */
const answering =
  (answers: Answers) =>
  async (command: Command): Promise<unknown> => {
    const answer = answers[command.constructor.name];
    if (answer === DENIED) throw denied();
    return answer ?? {};
  };

const serve = (answers: Answers): void => {
  send.mockImplementation(answering(answers));
};

interface Reader {
  readCurrentState: (
    physicalId: string,
    logicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>,
    context?: ReadCurrentStateContext
  ) => Promise<unknown>;
}

async function unreadBy(
  provider: Reader,
  type: string,
  physicalId: string,
  properties: Record<string, unknown> = {},
  context: Partial<ReadCurrentStateContext> = {}
): Promise<string[]> {
  const unreadKeys = new Set<string>();
  const read = await provider.readCurrentState(physicalId, 'L', type, properties, {
    ...context,
    unreadKeys,
  });
  expect(read).toBeTypeOf('object');
  return [...unreadKeys].sort();
}

beforeEach(() => {
  resetNotReadWarnings();
});

describe('a denied read is noted as unread (#9150)', () => {
  it('RDS DBInstance: the replicated automated backup', async () => {
    serve({
      DescribeDBInstancesCommand: {
        DBInstances: [
          {
            DBInstanceIdentifier: 'db-1',
            DBInstanceArn: 'arn:aws:rds:us-east-1:123456789012:db:db-1',
            DBInstanceAutomatedBackupsReplications: [
              {
                DBInstanceAutomatedBackupsArn:
                  'arn:aws:rds:us-west-2:123456789012:auto-backup:ab-1',
              },
            ],
          },
        ],
      },
      DescribeDBInstanceAutomatedBackupsCommand: DENIED,
    });
    expect(await unreadBy(new RDSProvider(), 'AWS::RDS::DBInstance', 'db-1')).toEqual([
      'AutomaticBackupReplicationKmsKeyId',
      'AutomaticBackupReplicationRetentionPeriod',
    ]);
  });

  it('ELBv2 gateway load balancer: the capacity reservation', async () => {
    serve({
      DescribeLoadBalancersCommand: { LoadBalancers: [{ Type: 'gateway' }] },
      DescribeCapacityReservationCommand: DENIED,
    });
    expect(
      await unreadBy(
        new ELBv2Provider(),
        'AWS::ElasticLoadBalancingV2::LoadBalancer',
        'arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/gwy/g/1'
      )
    ).toEqual(['MinimumLoadBalancerCapacity']);
  });

  it('CodeCommit repository: the triggers', async () => {
    serve({
      GetRepositoryCommand: {
        repositoryMetadata: {
          repositoryName: 'repo',
          Arn: 'arn:aws:codecommit:us-east-1:123456789012:repo',
        },
      },
      GetRepositoryTriggersCommand: DENIED,
    });
    expect(
      await unreadBy(new CodeCommitRepositoryProvider(), 'AWS::CodeCommit::Repository', 'repo')
    ).toEqual(['Triggers']);
  });
});

describe('ECS service revision members (#9150)', () => {
  const revision = 'arn:aws:ecs:us-east-1:123456789012:service-revision/c1/svc/9';
  const readService = (
    revisions: unknown[],
    described: unknown,
    properties: Record<string, unknown> = { Monitoring: { MetricConfigurations: [] } },
    deployments: unknown[] = [{ id: 'ecs-svc/9', status: 'PRIMARY' }]
  ): Promise<string[]> => {
    serve({
      DescribeServicesCommand: {
        services: [
          {
            serviceName: 'svc',
            status: 'ACTIVE',
            deployments,
            currentServiceRevisions: revisions,
          },
        ],
      },
      DescribeServiceRevisionsCommand: described,
    });
    return unreadBy(
      new ECSProvider(),
      'AWS::ECS::Service',
      'arn:aws:ecs:us-east-1:123456789012:cluster/c1|svc',
      properties,
      properties['Monitoring'] ? {} : { driftBaseline: {} }
    );
  };

  it('undeclared members: unread in a rollout, unset for a service without revisions', async () => {
    const other = 'arn:aws:ecs:us-east-1:123456789012:service-revision/c1/svc/8';
    expect(await readService([{ arn: other }], DENIED, {})).toEqual([
      'GatewayConnectors',
      'Monitoring',
    ]);
    expect(await readService([{ arn: other }, { arn: revision }], DENIED, {}, [])).toEqual([
      'GatewayConnectors',
      'Monitoring',
    ]);
    expect(await readService([], DENIED, {})).toEqual([]);
  });

  it('a denied DescribeServiceRevisions', async () => {
    expect(await readService([{ arn: revision }], DENIED)).toEqual(['Monitoring']);
  });

  it('no revision of the primary deployment', async () => {
    const other = 'arn:aws:ecs:us-east-1:123456789012:service-revision/c1/svc/8';
    expect(await readService([{ arn: other }], DENIED)).toEqual(['Monitoring']);
    expect(send.mock.calls.map(([c]) => (c as Command).constructor.name)).not.toContain(
      'DescribeServiceRevisionsCommand'
    );
  });

  it('DescribeServiceRevisions returning no revision', async () => {
    expect(await readService([{ arn: revision }], { serviceRevisions: [] })).toEqual([
      'Monitoring',
    ]);
  });
});

describe('EMR cluster sub-reads (#9150)', () => {
  const cases: Array<[string, string, Record<string, unknown>]> = [
    ['GetAutoTerminationPolicyCommand', 'AutoTerminationPolicy', { IdleTimeout: 60 }],
    ['GetManagedScalingPolicyCommand', 'ManagedScalingPolicy', { ComputeLimits: {} }],
    ['ListStepsCommand', 'Steps', [{ Name: 's1' }] as never],
    ['ListBootstrapActionsCommand', 'BootstrapActions', [{ Name: 'b1' }] as never],
  ];

  it.each(cases)('a denied %s', async (command, key, declared) => {
    serve({
      DescribeClusterCommand: { Cluster: { Id: 'j-1', Status: { State: 'WAITING' } } },
      [command]: DENIED,
    });
    expect(
      await unreadBy(new EMRClusterProvider(), 'AWS::EMR::Cluster', 'j-1', { [key]: declared })
    ).toEqual([key]);
  });
});

const model = (value: unknown): Answers => ({
  GetResourceCommand: { ResourceDescription: { Properties: JSON.stringify(value) } },
});

describe('EC2 instance DeleteOnTermination through Cloud Control (#9150)', () => {
  const read = (device: string): Promise<string[]> => {
    serve({
      ...model({
        BlockDeviceMappings: [{ DeviceName: '/dev/xvda', Ebs: { DeleteOnTermination: true } }],
      }),
      DescribeInstancesCommand: DENIED,
    });
    return unreadBy(
      new CloudControlProvider(),
      'AWS::EC2::Instance',
      'i-0123456789abcdef0',
      {},
      { driftBaseline: { BlockDeviceMappings: [{ DeviceName: device }] } }
    );
  };

  it('notes a device the baseline holds', async () => {
    expect(await read('/dev/xvda')).toEqual(['BlockDeviceMappings[DeviceName=/dev/xvda]']);
  });

  it('notes nothing for a device the baseline lacks', async () => {
    expect(await read('/dev/sdz')).toEqual([]);
  });
});

describe('VPC Lattice targets through Cloud Control (#9150)', () => {
  const a = { Id: '10.0.0.1', Port: 80 };
  const b = { Id: '10.0.0.2', Port: 80 };
  const read = (live: unknown[], recorded: unknown[]): Promise<string[]> => {
    serve({ ...model({ Targets: live }), ListTargetsCommand: DENIED });
    return unreadBy(
      new CloudControlProvider(),
      'AWS::VpcLattice::TargetGroup',
      'arn:aws:vpc-lattice:us-east-1:123456789012:targetgroup/tg-1',
      {},
      { driftBaseline: { Targets: recorded } }
    );
  };

  it('notes a live target the baseline lacks', async () => {
    expect(await read([a, b], [a])).toEqual(['Targets[Id=10.0.0.2]']);
  });

  it('notes nothing beside a removal or a changed port, so the whole list is compared', async () => {
    expect(await read([b], [a])).toEqual([]);
    expect(await read([{ ...a, Port: 8080 }], [a])).toEqual([]);
  });

  it('notes nothing for a removed target, so the removal stays reported', async () => {
    expect(await read([a], [a, b])).toEqual([]);
    expect(send.mock.calls.map(([c]) => (c as Command).constructor.name)).toContain(
      'ListTargetsCommand'
    );
  });
});

describe('DynamoDB GlobalTable replica AWS is not serving (#9150)', () => {
  const read = (
    context: Partial<ReadCurrentStateContext>,
    denied = 'ListTagsOfResourceCommand',
    properties: Record<string, unknown> = {}
  ): Promise<string[]> => {
    const table = {
      DescribeTableCommand: {
        Table: {
          TableName: 't1',
          TableArn: 'arn:aws:dynamodb:us-east-1:123456789012:table/t1',
          BillingModeSummary: { BillingMode: 'PAY_PER_REQUEST' },
          Replicas: [{ RegionName: 'eu-west-1', ReplicaStatus: 'CREATING' }],
        },
      },
      DescribeContinuousBackupsCommand: { ContinuousBackupsDescription: {} },
      DescribeTimeToLiveCommand: { TimeToLiveDescription: {} },
    };
    serve(table);
    remoteSend.mockImplementation(answering({ ...table, [denied]: DENIED }));
    const provider = new DynamoDBGlobalTableProvider();
    (provider as unknown as { regionalClientCache: Map<string, unknown> }).regionalClientCache.set(
      'eu-west-1',
      { send: remoteSend, config: { region: () => Promise.resolve('eu-west-1') } }
    );
    return unreadBy(provider, 'AWS::DynamoDB::GlobalTable', 't1', properties, context);
  };

  it.each([
    'ListTagsOfResourceCommand',
    'DescribeTableCommand',
    'DescribeContributorInsightsCommand',
    'DescribeContinuousBackupsCommand',
    'DescribeKinesisStreamingDestinationCommand',
  ])('is noted with no driftBaseline when %s fails', async (command) => {
    expect(await read({}, command)).toEqual(['Replicas[Region=eu-west-1]']);
  });

  it('is noted when its declared policy is not read', async () => {
    const ResourcePolicy = { PolicyDocument: { Statement: [] } };
    const declared = { Replicas: [{ Region: 'eu-west-1', ResourcePolicy }] };
    expect(await read({}, 'GetResourcePolicyCommand', declared)).toEqual([
      'Replicas[Region=eu-west-1]',
    ]);
  });

  it('is noted when the baseline holds the region', async () => {
    expect(await read({ driftBaseline: { Replicas: [{ Region: 'eu-west-1' }] } })).toEqual([
      'Replicas[Region=eu-west-1]',
    ]);
  });

  it('is not noted when the baseline lacks the region', async () => {
    expect(await read({ driftBaseline: { Replicas: [{ Region: 'us-east-1' }] } })).toEqual([]);
    expect(remoteSend).toHaveBeenCalled();
  });
});
