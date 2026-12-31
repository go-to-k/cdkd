/**
 * go-to-k/cdkd#9884, NoThrottleFailsCreate of create-settle/CdkdCreateSettle.tla: a throttled
 * status read after an accepted create or update is read again until the wait's own limit, and the
 * write goes out once. Any other read error still ends the wait.
 */
import { ACMClient } from '@aws-sdk/client-acm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  THROTTLING_ERROR_NAMES,
  isRetryableTransientError,
  retryClassificationText,
} from '../../../src/deployment/retryable-errors.js';
import { withRetry } from '../../../src/deployment/retry.js';
import {
  beginCommandInterruptScope,
  disarmInterruptWatchForTests,
  interruptWatchTestSeam,
  isInterruptedWaitError,
} from '../../../src/provisioning/interrupt-watch.js';
import { ACMCertificateProvider } from '../../../src/provisioning/providers/acm-certificate-provider.js';
import {
  modifyDbInstanceWhenAvailable,
  type InstanceModifyRetryOptions,
} from '../../../src/provisioning/providers/db-instance-modify-retry.js';
import { AgentCoreRuntimeProvider } from '../../../src/provisioning/providers/agentcore-runtime-provider.js';
import { ConnectInstanceProvider } from '../../../src/provisioning/providers/connect-instance-provider.js';
import { DocDBProvider } from '../../../src/provisioning/providers/docdb-provider.js';
import { DynamoDBGlobalTableProvider } from '../../../src/provisioning/providers/dynamodb-globaltable-provider.js';
import { DynamoDBTableProvider } from '../../../src/provisioning/providers/dynamodb-table-provider.js';
import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';
import { ECSProvider } from '../../../src/provisioning/providers/ecs-provider.js';
import { EFSProvider } from '../../../src/provisioning/providers/efs-provider.js';
import { ElastiCacheProvider } from '../../../src/provisioning/providers/elasticache-provider.js';
import { EMRClusterProvider } from '../../../src/provisioning/providers/emr-cluster-provider.js';
import { EMRInstanceFleetConfigProvider } from '../../../src/provisioning/providers/emr-instance-fleet-config-provider.js';
import { EMRInstanceGroupConfigProvider } from '../../../src/provisioning/providers/emr-instance-group-config-provider.js';
import { EventBridgeArchiveProvider } from '../../../src/provisioning/providers/eventbridge-archive-provider.js';
import { FirehoseProvider } from '../../../src/provisioning/providers/firehose-provider.js';
import { FSxFileSystemProvider } from '../../../src/provisioning/providers/fsx-filesystem-provider.js';
import { GameLiftGameServerGroupProvider } from '../../../src/provisioning/providers/gamelift-game-server-group-provider.js';
import { allowUnscopedCreateTokensForTests } from '../../../src/provisioning/providers/idempotency-token.js';
import { KinesisStreamProvider } from '../../../src/provisioning/providers/kinesis-provider.js';
import { KinesisStreamConsumerProvider } from '../../../src/provisioning/providers/kinesis-streamconsumer-provider.js';
import { LambdaNetworkConnectorProvider } from '../../../src/provisioning/providers/lambda-network-connector-provider.js';
import { NeptuneProvider } from '../../../src/provisioning/providers/neptune-provider.js';
import { PipesPipeProvider } from '../../../src/provisioning/providers/pipes-provider.js';
import { RDSDBProxyEndpointProvider } from '../../../src/provisioning/providers/rds-dbproxy-endpoint-provider.js';
import { RDSDBProxyProvider } from '../../../src/provisioning/providers/rds-dbproxy-provider.js';
import { RDSProvider } from '../../../src/provisioning/providers/rds-provider.js';
import { SSMDocumentProvider } from '../../../src/provisioning/providers/ssm-document-provider.js';
import { getLogger } from '../../../src/utils/logger.js';
import { waitReads } from '../../../src/provisioning/status-read-again.js';
import type { ResourceProvider } from '../../../src/types/resource.js';

type Bag = Record<string, unknown>;

const named = (name: string, message: string): Error =>
  Object.assign(new Error(message), { name, $metadata: { httpStatusCode: 400 } });
const throttle = (): Error => named('ThrottlingException', 'Rate exceeded');
const socket = (code: string): Error =>
  Object.assign(new Error(`connect ${code}`), { code });
/** Its text holds what a throttle or a timeout would say, as a role name can. */
const denied = (): Error =>
  named(
    'AccessDeniedException',
    'arn:aws:sts::<ACCOUNT_ID>:assumed-role/CodePipelineDeployRole/throttling-timed-out may not read'
  );

interface Case {
  type: string;
  provider: () => ResourceProvider;
  properties: Bag;
  write: string;
  read: string;
  /** What each command answers once AWS answers; `read` is the settled one. */
  answers: Record<string, Bag | ((sent: readonly string[]) => Bag)>;
  /** Reads the undo sends after the wait has failed. */
  undoReads?: number;
  /** What a Ctrl-C during a failed read comes to, where not the end of the wait. */
  interrupted?: 'goes on without it' | 'finishes the swap first';
  /** Set for an update: the previous properties. */
  previous?: Bag;
}

const ARN = 'arn:aws:x:us-east-1:<ACCOUNT_ID>:thing/one';
const ROLE = 'arn:aws:iam::<ACCOUNT_ID>:role/r';

const CASES: Case[] = [
  {
    type: 'AWS::KinesisFirehose::DeliveryStream',
    provider: () => new FirehoseProvider(),
    properties: {
      DeliveryStreamName: 'one',
      S3DestinationConfiguration: { BucketARN: 'arn:aws:s3:::b', RoleARN: ROLE },
    },
    write: 'CreateDeliveryStreamCommand',
    read: 'DescribeDeliveryStreamCommand',
    answers: {
      CreateDeliveryStreamCommand: { DeliveryStreamARN: ARN },
      DescribeDeliveryStreamCommand: {
        DeliveryStreamDescription: { DeliveryStreamStatus: 'ACTIVE', DeliveryStreamARN: ARN },
      },
    },
  },
  {
    type: 'AWS::Kinesis::Stream',
    provider: () => new KinesisStreamProvider(),
    properties: { Name: 'one', ShardCount: 1 },
    write: 'CreateStreamCommand',
    read: 'DescribeStreamSummaryCommand',
    answers: {
      DescribeStreamSummaryCommand: {
        StreamDescriptionSummary: { StreamStatus: 'ACTIVE', StreamARN: ARN, OpenShardCount: 1 },
      },
    },
  },
  {
    type: 'AWS::Kinesis::StreamConsumer',
    provider: () => new KinesisStreamConsumerProvider(),
    properties: { ConsumerName: 'one', StreamARN: ARN },
    write: 'RegisterStreamConsumerCommand',
    read: 'DescribeStreamConsumerCommand',
    answers: {
      RegisterStreamConsumerCommand: { Consumer: { ConsumerARN: ARN, ConsumerName: 'one' } },
      DescribeStreamConsumerCommand: { ConsumerDescription: { ConsumerStatus: 'ACTIVE' } },
    },
  },
  {
    type: 'AWS::EFS::FileSystem',
    provider: () => new EFSProvider(),
    properties: {},
    write: 'CreateFileSystemCommand',
    read: 'DescribeFileSystemsCommand',
    answers: {
      CreateFileSystemCommand: {
        FileSystemId: 'fs-1',
        FileSystemArn: ARN,
        CreationTime: new Date('2999-01-01T00:00:00Z'),
      },
      DescribeFileSystemsCommand: {
        FileSystems: [{ FileSystemId: 'fs-1', FileSystemArn: ARN, LifeCycleState: 'available' }],
      },
    },
  },
  {
    type: 'AWS::EFS::MountTarget',
    provider: () => new EFSProvider(),
    properties: { FileSystemId: 'fs-1', SubnetId: 'subnet-1', SecurityGroups: ['sg-1'] },
    write: 'CreateMountTargetCommand',
    read: 'DescribeMountTargetsCommand',
    answers: {
      CreateMountTargetCommand: { MountTargetId: 'fsmt-1' },
      DescribeMountTargetsCommand: {
        MountTargets: [{ MountTargetId: 'fsmt-1', LifeCycleState: 'available' }],
      },
    },
  },
  {
    type: 'AWS::RDS::DBCluster',
    provider: () => new RDSProvider(),
    properties: { DBClusterIdentifier: 'one', Engine: 'aurora-mysql' },
    write: 'CreateDBClusterCommand',
    read: 'DescribeDBClustersCommand',
    answers: {
      CreateDBClusterCommand: { DBCluster: { DBClusterIdentifier: 'one' } },
      DescribeDBClustersCommand: {
        DBClusters: [{ DBClusterIdentifier: 'one', Status: 'available' }],
      },
    },
  },
  {
    type: 'AWS::RDS::DBInstance',
    provider: () => new RDSProvider(),
    properties: { DBInstanceIdentifier: 'one', DBInstanceClass: 'db.t3.micro', Engine: 'mysql' },
    write: 'CreateDBInstanceCommand',
    read: 'DescribeDBInstancesCommand',
    answers: {
      CreateDBInstanceCommand: { DBInstance: { DBInstanceIdentifier: 'one' } },
      DescribeDBInstancesCommand: {
        DBInstances: [{ DBInstanceIdentifier: 'one', DBInstanceStatus: 'available' }],
      },
    },
  },
  {
    type: 'AWS::DocDB::DBCluster',
    provider: () => new DocDBProvider(),
    properties: { DBClusterIdentifier: 'one' },
    write: 'CreateDBClusterCommand',
    read: 'DescribeDBClustersCommand',
    answers: {
      CreateDBClusterCommand: { DBCluster: { DBClusterIdentifier: 'one' } },
      DescribeDBClustersCommand: {
        DBClusters: [{ DBClusterIdentifier: 'one', Status: 'available' }],
      },
    },
  },
  {
    type: 'AWS::Neptune::DBCluster',
    provider: () => new NeptuneProvider(),
    properties: { DBClusterIdentifier: 'one' },
    write: 'CreateDBClusterCommand',
    read: 'DescribeDBClustersCommand',
    answers: {
      CreateDBClusterCommand: { DBCluster: { DBClusterIdentifier: 'one' } },
      DescribeDBClustersCommand: {
        DBClusters: [{ DBClusterIdentifier: 'one', Status: 'available' }],
      },
    },
  },
  {
    type: 'AWS::ElastiCache::CacheCluster',
    provider: () => new ElastiCacheProvider(),
    properties: {
      ClusterName: 'one',
      Engine: 'redis',
      CacheNodeType: 'cache.t3.micro',
      NumCacheNodes: 1,
    },
    write: 'CreateCacheClusterCommand',
    read: 'DescribeCacheClustersCommand',
    answers: {
      CreateCacheClusterCommand: { CacheCluster: { CacheClusterId: 'one' } },
      DescribeCacheClustersCommand: {
        CacheClusters: [{ CacheClusterId: 'one', CacheClusterStatus: 'available' }],
      },
    },
  },
  {
    type: 'AWS::RDS::DBProxy',
    provider: () => new RDSDBProxyProvider(),
    properties: {
      DBProxyName: 'one',
      EngineFamily: 'MYSQL',
      Auth: [{ AuthScheme: 'SECRETS' }],
      RoleArn: ROLE,
      VpcSubnetIds: ['subnet-1', 'subnet-2'],
    },
    write: 'CreateDBProxyCommand',
    read: 'DescribeDBProxiesCommand',
    answers: {
      DescribeDBProxiesCommand: {
        DBProxies: [{ Status: 'available', Endpoint: 'e', DBProxyArn: ARN }],
      },
    },
  },
  {
    type: 'AWS::RDS::DBProxyEndpoint',
    provider: () => new RDSDBProxyEndpointProvider(),
    properties: {
      DBProxyName: 'p',
      DBProxyEndpointName: 'one',
      VpcSubnetIds: ['subnet-1', 'subnet-2'],
    },
    write: 'CreateDBProxyEndpointCommand',
    read: 'DescribeDBProxyEndpointsCommand',
    answers: {
      DescribeDBProxyEndpointsCommand: {
        DBProxyEndpoints: [{ Status: 'available', Endpoint: 'e', DBProxyEndpointArn: ARN }],
      },
    },
  },
  {
    type: 'AWS::Lambda::NetworkConnector',
    provider: () => new LambdaNetworkConnectorProvider(),
    properties: {
      Name: 'one',
      OperatorRole: ROLE,
      Configuration: {
        VpcEgressConfiguration: { SubnetIds: ['subnet-1'], SecurityGroupIds: ['sg-1'] },
      },
    },
    write: 'CreateNetworkConnectorCommand',
    read: 'GetNetworkConnectorCommand',
    answers: {
      CreateNetworkConnectorCommand: { Arn: ARN },
      GetNetworkConnectorCommand: { Arn: ARN, State: 'ACTIVE' },
    },
  },
  {
    type: 'AWS::DynamoDB::Table',
    provider: () => new DynamoDBTableProvider(),
    properties: {
      TableName: 'one',
      BillingMode: 'PAY_PER_REQUEST',
      KeySchema: [{ AttributeName: 'k', KeyType: 'HASH' }],
      AttributeDefinitions: [{ AttributeName: 'k', AttributeType: 'S' }],
    },
    write: 'CreateTableCommand',
    read: 'DescribeTableCommand',
    answers: {
      CreateTableCommand: { TableDescription: { TableName: 'one' } },
      DescribeTableCommand: { Table: { TableStatus: 'ACTIVE', TableArn: ARN } },
    },
  },
  {
    type: 'AWS::CertificateManager::Certificate',
    interrupted: 'goes on without it',
    provider: () => new ACMCertificateProvider(),
    properties: { DomainName: 'example.com', ValidationMethod: 'DNS' },
    write: 'RequestCertificateCommand',
    read: 'DescribeCertificateCommand',
    answers: {
      RequestCertificateCommand: { CertificateArn: ARN },
      DescribeCertificateCommand: { Certificate: { Status: 'ISSUED' } },
    },
  },
  {
    type: 'AWS::EC2::Subnet',
    provider: () => new EC2Provider(),
    properties: {
      VpcId: 'vpc-1',
      CidrBlock: '10.0.0.0/24',
      Ipv6CidrBlock: '2001:db8::/64',
    },
    write: 'CreateSubnetCommand',
    read: 'DescribeSubnetsCommand',
    answers: {
      CreateSubnetCommand: {
        Subnet: {
          SubnetId: 'subnet-1',
          Ipv6CidrBlockAssociationSet: [{ AssociationId: 'assoc-1' }],
        },
      },
      DescribeSubnetsCommand: {
        Subnets: [
          {
            SubnetId: 'subnet-1',
            Ipv6CidrBlockAssociationSet: [
              { AssociationId: 'assoc-1', Ipv6CidrBlockState: { State: 'associated' } },
            ],
          },
        ],
      },
    },
  },
  {
    type: 'AWS::ElastiCache::CacheCluster',
    provider: () => new ElastiCacheProvider(),
    previous: { ClusterName: 'one', Engine: 'redis', CacheNodeType: 'a', NumCacheNodes: 1 },
    properties: {
      ClusterName: 'one',
      Engine: 'redis',
      CacheNodeType: 'a',
      NumCacheNodes: 1,
      PreferredMaintenanceWindow: 'sun:05:00-sun:06:00',
    },
    write: 'ModifyCacheClusterCommand',
    read: 'DescribeCacheClustersCommand',
    answers: {
      DescribeCacheClustersCommand: {
        CacheClusters: [
          { CacheClusterId: 'one', CacheClusterStatus: 'available', CacheNodeType: 'a' },
        ],
      },
    },
  },
  {
    type: 'AWS::DynamoDB::GlobalTable',
    undoReads: 1,
    provider: () => new DynamoDBGlobalTableProvider(),
    properties: {
      TableName: 'one',
      BillingMode: 'PAY_PER_REQUEST',
      KeySchema: [{ AttributeName: 'k', KeyType: 'HASH' }],
      AttributeDefinitions: [{ AttributeName: 'k', AttributeType: 'S' }],
      Replicas: [{ Region: 'us-east-1' }],
    },
    write: 'CreateTableCommand',
    read: 'DescribeTableCommand',
    answers: {
      CreateTableCommand: { TableDescription: { TableName: 'one', TableId: 'id-1' } },
      DescribeTableCommand: { Table: { TableStatus: 'ACTIVE', TableArn: ARN, TableId: 'id-1' } },
    },
  },
  {
    type: 'AWS::EC2::Instance',
    interrupted: 'finishes the swap first',
    undoReads: 1,
    provider: () => new EC2Provider(),
    previous: { ImageId: 'ami-1', InstanceType: 't3.micro' },
    properties: { ImageId: 'ami-1', InstanceType: 't3.small' },
    write: 'StopInstancesCommand',
    read: 'DescribeInstancesCommand',
    answers: {
      DescribeInstancesCommand: (sent) => {
        const stopped =
          sent.lastIndexOf('StopInstancesCommand') > sent.lastIndexOf('StartInstancesCommand');
        const Name = stopped ? 'stopped' : 'running';
        return {
          Reservations: [
            { Instances: [{ InstanceId: 'one', InstanceType: 't3.micro', State: { Name } }] },
          ],
        };
      },
    },
  },
  {
    type: 'AWS::EC2::NatGateway',
    provider: () => new EC2Provider(),
    previous: {
      AvailabilityMode: 'regional',
      VpcId: 'vpc-1',
      AvailabilityZoneAddresses: [
        { AvailabilityZone: 'us-east-1a', AllocationIds: ['eipalloc-1', 'eipalloc-2'] },
      ],
    },
    properties: {
      AvailabilityMode: 'regional',
      VpcId: 'vpc-1',
      AvailabilityZoneAddresses: [
        { AvailabilityZone: 'us-east-1a', AllocationIds: ['eipalloc-1', 'eipalloc-3'] },
      ],
    },
    write: 'AssociateNatGatewayAddressCommand',
    read: 'DescribeNatGatewaysCommand',
    answers: {
      DescribeNatGatewaysCommand: (sent) => ({
        NatGateways: [
          {
            NatGatewayId: 'one',
            State: 'available',
            // Address 2 can be released only once its association is reported.
            NatGatewayAddresses: ['1', '2'].map((n) => {
              const held = n === '1' || sent.includes('AssociateNatGatewayAddressCommand');
              return {
                AllocationId: `eipalloc-${n}`,
                AvailabilityZone: 'us-east-1a',
                Status: held ? 'succeeded' : 'associating',
                ...(held && { AssociationId: `eipassoc-${n}` }),
              };
            }),
          },
        ],
      }),
    },
  },
  {
    type: 'AWS::ECS::Cluster',
    provider: () => new ECSProvider(),
    previous: { ClusterName: 'one', CapacityProviders: ['FARGATE'] },
    properties: { ClusterName: 'one', CapacityProviders: ['FARGATE', 'FARGATE_SPOT'] },
    write: 'PutClusterCapacityProvidersCommand',
    read: 'DescribeClustersCommand',
    answers: {
      PutClusterCapacityProvidersCommand: {
        cluster: { clusterArn: ARN, attachmentsStatus: 'UPDATE_IN_PROGRESS' },
      },
      DescribeClustersCommand: {
        clusters: [{ clusterArn: ARN, status: 'ACTIVE', attachmentsStatus: 'UPDATE_COMPLETE' }],
      },
    },
  },
  {
    type: 'AWS::Pipes::Pipe',
    undoReads: 1,
    provider: () => new PipesPipeProvider(),
    properties: { Name: 'one', RoleArn: ROLE, Source: ARN, Target: ARN },
    write: 'CreatePipeCommand',
    read: 'DescribePipeCommand',
    answers: {
      CreatePipeCommand: { Arn: ARN },
      DescribePipeCommand: { Arn: ARN, CurrentState: 'RUNNING' },
    },
  },
  {
    type: 'AWS::FSx::FileSystem',
    provider: () => new FSxFileSystemProvider(),
    properties: {
      FileSystemType: 'LUSTRE',
      StorageCapacity: 1200,
      SubnetIds: ['subnet-1'],
      LustreConfiguration: { DeploymentType: 'SCRATCH_2' },
    },
    write: 'CreateFileSystemCommand',
    read: 'DescribeFileSystemsCommand',
    answers: {
      CreateFileSystemCommand: {
        FileSystem: { FileSystemId: 'fs-1', CreationTime: new Date('2999-01-01T00:00:00Z') },
      },
      DescribeFileSystemsCommand: {
        FileSystems: [{ FileSystemId: 'fs-1', Lifecycle: 'AVAILABLE' }],
      },
    },
  },
  {
    type: 'AWS::EMR::Cluster',
    provider: () => new EMRClusterProvider(),
    properties: {
      Name: 'one',
      ReleaseLabel: 'emr-7.0.0',
      JobFlowRole: 'j',
      ServiceRole: 's',
      Instances: { MasterInstanceGroup: { InstanceCount: 1, InstanceType: 'm5.xlarge' } },
    },
    write: 'RunJobFlowCommand',
    read: 'DescribeClusterCommand',
    answers: {
      RunJobFlowCommand: { JobFlowId: 'j-1' },
      DescribeClusterCommand: { Cluster: { Id: 'j-1', Status: { State: 'WAITING' } } },
    },
  },
  {
    type: 'AWS::EMR::InstanceFleetConfig',
    provider: () => new EMRInstanceFleetConfigProvider(),
    properties: {
      ClusterId: 'j-1',
      InstanceFleetType: 'TASK',
      TargetOnDemandCapacity: 1,
      InstanceTypeConfigs: [{ InstanceType: 'm5.xlarge' }],
    },
    write: 'AddInstanceFleetCommand',
    read: 'ListInstanceFleetsCommand',
    answers: {
      AddInstanceFleetCommand: { InstanceFleetId: 'if-1' },
      ListInstanceFleetsCommand: {
        InstanceFleets: [
          { Id: 'if-1', Status: { State: 'RUNNING' }, ProvisionedOnDemandCapacity: 1 },
        ],
      },
    },
  },
  {
    type: 'AWS::EMR::InstanceGroupConfig',
    provider: () => new EMRInstanceGroupConfigProvider(),
    properties: {
      JobFlowId: 'j-1',
      InstanceRole: 'TASK',
      InstanceType: 'm5.xlarge',
      InstanceCount: 1,
    },
    write: 'AddInstanceGroupsCommand',
    read: 'ListInstanceGroupsCommand',
    answers: {
      AddInstanceGroupsCommand: { InstanceGroupIds: ['ig-1'] },
      ListInstanceGroupsCommand: {
        InstanceGroups: [{ Id: 'ig-1', Status: { State: 'RUNNING' }, RunningInstanceCount: 1 }],
      },
    },
  },
  {
    type: 'AWS::Events::Archive',
    provider: () => new EventBridgeArchiveProvider(),
    properties: { ArchiveName: 'one', SourceArn: ARN },
    write: 'CreateArchiveCommand',
    read: 'DescribeArchiveCommand',
    answers: {
      CreateArchiveCommand: { ArchiveArn: ARN, State: 'CREATING' },
      DescribeArchiveCommand: { ArchiveArn: ARN, State: 'ENABLED' },
    },
  },
  {
    type: 'AWS::SSM::Document',
    provider: () => new SSMDocumentProvider(),
    properties: { Name: 'one', Content: { schemaVersion: '2.2' } },
    write: 'CreateDocumentCommand',
    read: 'DescribeDocumentCommand',
    answers: {
      CreateDocumentCommand: { DocumentDescription: { Status: 'Creating' } },
      DescribeDocumentCommand: { Document: { Status: 'Active' } },
    },
  },
  {
    type: 'AWS::Connect::Instance',
    provider: () => new ConnectInstanceProvider(),
    properties: {
      InstanceAlias: 'one',
      IdentityManagementType: 'CONNECT_MANAGED',
      Attributes: { InboundCalls: true, OutboundCalls: true },
    },
    write: 'CreateInstanceCommand',
    read: 'DescribeInstanceCommand',
    answers: {
      CreateInstanceCommand: { Id: 'i-1', Arn: ARN },
      DescribeInstanceCommand: { Instance: { Id: 'i-1', Arn: ARN, InstanceStatus: 'ACTIVE' } },
    },
  },
  {
    type: 'AWS::GameLift::GameServerGroup',
    undoReads: 1,
    provider: () => new GameLiftGameServerGroupProvider(),
    properties: {
      GameServerGroupName: 'one',
      RoleArn: ROLE,
      InstanceDefinitions: [{ InstanceType: 'c5.large' }, { InstanceType: 'c5.xlarge' }],
      LaunchTemplate: { LaunchTemplateId: 'lt-1' },
      MinSize: 0,
      MaxSize: 1,
    },
    write: 'CreateGameServerGroupCommand',
    read: 'DescribeGameServerGroupCommand',
    answers: {
      CreateGameServerGroupCommand: { GameServerGroup: { GameServerGroupArn: ARN } },
      DescribeGameServerGroupCommand: {
        GameServerGroup: { GameServerGroupArn: ARN, Status: 'ACTIVE' },
      },
    },
  },
  {
    type: 'AWS::BedrockAgentCore::Runtime',
    provider: () => new AgentCoreRuntimeProvider(),
    properties: {
      AgentRuntimeName: 'one',
      RoleArn: ROLE,
      AgentRuntimeArtifact: { ContainerConfiguration: { ContainerUri: 'image:1' } },
      NetworkConfiguration: { NetworkMode: 'PUBLIC' },
    },
    write: 'CreateAgentRuntimeCommand',
    read: 'GetAgentRuntimeCommand',
    answers: {
      CreateAgentRuntimeCommand: { agentRuntimeId: 'r-1', agentRuntimeArn: ARN },
      GetAgentRuntimeCommand: { agentRuntimeId: 'r-1', agentRuntimeArn: ARN, status: 'READY' },
    },
  },
];

describe('a status read that fails after the write was accepted (go-to-k/cdkd#9884)', () => {
  let sent: string[];
  /** The failure of the n-th status read after the write, counted from 1. */
  let failure: (read: number) => Error | undefined;
  let current: Case;
  /** Times the engine entered the provider: its retry must not hide a read that ended the wait. */
  let entered: number;

  beforeEach(() => {
    vi.stubEnv('AWS_REGION', 'us-east-1');
    vi.stubEnv('CDKD_NO_WAIT', undefined);
    vi.useFakeTimers();
    for (const sink of ['log', 'warn', 'error'] as const) {
      vi.spyOn(console, sink).mockImplementation(() => {});
    }
    allowUnscopedCreateTokensForTests(true);
    sent = [];
    entered = 0;
    // Every SDK client inherits this one `send`.
    vi.spyOn(Object.getPrototypeOf(ACMClient.prototype) as ACMClient, 'send').mockImplementation(
      (async (command: object) => {
        const name = command.constructor.name;
        sent.push(name);
        const written = sent.indexOf(current.write);
        if (name === current.read && written >= 0) {
          const error = failure(sent.slice(written).filter((n) => n === current.read).length);
          if (error) throw error;
        }
        const answer = current.answers[name];
        return (typeof answer === 'function' ? answer(sent) : answer) ?? {};
      }) as never
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    allowUnscopedCreateTokensForTests(false);
    vi.unstubAllEnvs();
  });

  const run = async (c: Case): Promise<unknown> => {
    current = c;
    const provider = c.provider();
    // The engine's own retry, with the replay the idempotent creates allow it.
    const outcome = withRetry<unknown>(
      () => {
        entered++;
        return c.previous === undefined
          ? provider.create('Thing', c.type, c.properties)
          : provider.update('Thing', 'one', c.type, c.properties, c.previous);
      },
      'Thing',
      { replayCreatedResource: true, replayAmbiguousSocketError: true }
    ).then(
      () => 'ok',
      (error: unknown) => error
    );
    let done = false;
    void outcome.then(() => (done = true));
    for (let i = 0; i < 20_000 && !done; i++) await vi.advanceTimersByTimeAsync(5_000);
    expect(done).toBe(true);
    return outcome;
  };
  const writes = (): number => sent.filter((name) => name === current.write).length;
  const reads = (): number =>
    sent.slice(sent.indexOf(current.write)).filter((name) => name === current.read).length;

  const titled = CASES.map((c) => [`${c.type} ${c.previous ? 'update' : 'create'}`, c] as const);

  it.each(titled)('%s: throttled 8 times, then ready', async (_title, c) => {
    failure = (read) => (read <= 8 ? throttle() : undefined);
    expect(await run(c)).toBe('ok');
    expect([entered, writes()]).toEqual([1, 1]);
    expect(reads()).toBeGreaterThanOrEqual(9);
  });

  it.each(titled)('%s: the connection of a read is lost, then ready', async (_title, c) => {
    failure = (read) => (read === 1 ? socket('ECONNRESET') : undefined);
    expect(await run(c)).toBe('ok');
    expect([entered, writes()]).toEqual([1, 1]);
  });

  it.each(titled)('%s: a Ctrl-C ends a wait whose reads fail', async (_title, c) => {
    beginCommandInterruptScope();
    interruptWatchTestSeam.forceQuit = () => {};
    try {
      failure = () => {
        process.emit('SIGINT');
        return throttle();
      };
      const outcome = await run(c);
      expect([entered, writes()]).toEqual([1, 1]);
      if (c.interrupted === 'finishes the swap first') return;
      if (c.interrupted === undefined) expect(isInterruptedWaitError(outcome)).toBe(true);
      else expect(outcome).toBe('ok');
      expect(reads()).toBeLessThanOrEqual(1 + (c.undoReads ?? 0));
    } finally {
      disarmInterruptWatchForTests();
      delete interruptWatchTestSeam.forceQuit;
    }
  });

  it.each(titled)('%s: a denied read still fails', async (_title, c) => {
    failure = () => denied();
    const error = await run(c);
    expect(error).toBeInstanceOf(Error);
    expect(writes()).toBe(1);
    expect(reads()).toBe(1 + (c.undoReads ?? 0));
  });

  it.each(titled)('%s: a throttle that never ends stops at the limit', async (_title, c) => {
    failure = () => throttle();
    const error = await run(c);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('last status read failed: ThrottlingException');
    expect((error as Error).message).not.toContain('Rate exceeded');
    expect(isRetryableTransientError(error, retryClassificationText(error))).toBe(false);
    expect(writes()).toBe(1);
    expect(reads()).toBeGreaterThan(2);
  });
});

describe('waitReads', () => {
  const failures = [
    ...[...THROTTLING_ERROR_NAMES].map((name) => named(name, 'Rate exceeded')),
    ...['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'EADDRNOTAVAIL', 'ECONNREFUSED', 'ENOTFOUND'].map(socket),
    named('TimeoutError', 'Rate exceeded'),
    Object.assign(named('InternalServerError', 'Rate exceeded'), {
      $metadata: { httpStatusCode: 500 },
    }),
  ];

  it.each(failures.map((error) => [(error as { code?: string }).code ?? error.name, error]))(
    '%s: read again, and naming it in the timeout does not make the engine send the write again',
    async (name, error) => {
      const reads = waitReads({ debug: () => {} }, 'a wait', 'ends-on-interrupt');
      expect(await reads.next(() => Promise.reject(error as Error))).toBeUndefined();
      const timeout = new Error(`Timed out waiting for it${reads.note()}`);
      expect(timeout.message).toBe(`Timed out waiting for it (last status read failed: ${name})`);
      const write = vi.fn(() => Promise.reject(timeout));
      await expect(withRetry(write, 'Thing', { replayCreatedResource: true })).rejects.toBe(timeout);
      expect(write).toHaveBeenCalledTimes(1);
    }
  );

  it('tells a read that found nothing from one that AWS did not answer', async () => {
    const reads = waitReads({ debug: () => {} }, 'a wait', 'ends-on-interrupt');
    expect(await reads.answer(() => Promise.reject(throttle()))).toBeUndefined();
    expect(reads.note()).not.toBe('');
    expect(await reads.answer(() => Promise.resolve(undefined))).toEqual({ value: undefined });
    expect(reads.note()).toBe('');
    const error = denied();
    await expect(reads.next(() => Promise.reject(error))).rejects.toBe(error);
  });

  it('puts no free text of a failure in the note', async () => {
    const reads = waitReads({ debug: () => {} }, 'a wait', 'ends-on-interrupt');
    await reads.next(() =>
      Promise.reject(Object.assign(throttle(), { name: 'Rate exceeded', $metadata: { httpStatusCode: 429 } }))
    );
    expect(reads.note()).toBe(' (last status read failed: no answer)');
  });
});

describe('modifyDbInstanceWhenAvailable', () => {
  const busy = (message: string): Error => named('InvalidDBInstanceStateFault', message);
  const NOT_AVAILABLE = 'Database instance is not in available state.';
  const rows: Array<[string, string, Partial<InstanceModifyRetryOptions>]> = [
    ['its own limit', NOT_AVAILABLE, { maxWaitMs: 60_000 }],
    ['the resource timeout', NOT_AVAILABLE, { remainingMs: 90_000 }],
    ['a password change', 'The master user password is being modified', { maxWaitMs: 60_000 }],
    ['another refusal', NOT_AVAILABLE, { maxWaitMs: 60_000, isRefusal: () => true }],
  ];

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it.each(rows)('names the last failed read when it stops at %s', async (_what, text, over) => {
    const send = vi.fn(() => Promise.reject(busy(text)));
    const outcome = withRetry(
      () =>
        modifyDbInstanceWhenAvailable({
          send,
          readStatus: () => Promise.reject(throttle()),
          sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
          logger: getLogger(),
          label: 'DBInstance',
          logicalId: 'Thing',
          onInterrupt: 'ends-on-interrupt',
          remainingMs: 3_600_000,
          ...over,
        }),
      'Thing'
    ).then(
      () => undefined,
      (error: unknown) => error as Error
    );
    await vi.advanceTimersByTimeAsync(600_000);
    const error = await outcome;
    expect(error?.message).toContain('(last status read failed: ThrottlingException)');
    expect(error?.message).not.toContain('Rate exceeded');
    expect(send).toHaveBeenCalledTimes(1);
  });
});
