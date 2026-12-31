/**
 * go-to-k/cdkd#9884, NoThrottleFailsCreate of create-settle/CdkdCreateSettle.tla: a throttled
 * status read after an accepted create or update is read again until the wait's own limit, and the
 * write goes out once. Any other read error still ends the wait.
 */
import { ACMClient } from '@aws-sdk/client-acm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { isRetryableTransientError } from '../../../src/deployment/retryable-errors.js';
import { ACMCertificateProvider } from '../../../src/provisioning/providers/acm-certificate-provider.js';
import { DocDBProvider } from '../../../src/provisioning/providers/docdb-provider.js';
import { DynamoDBTableProvider } from '../../../src/provisioning/providers/dynamodb-table-provider.js';
import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';
import { EFSProvider } from '../../../src/provisioning/providers/efs-provider.js';
import { ElastiCacheProvider } from '../../../src/provisioning/providers/elasticache-provider.js';
import { FirehoseProvider } from '../../../src/provisioning/providers/firehose-provider.js';
import { allowUnscopedCreateTokensForTests } from '../../../src/provisioning/providers/idempotency-token.js';
import { KinesisStreamProvider } from '../../../src/provisioning/providers/kinesis-provider.js';
import { KinesisStreamConsumerProvider } from '../../../src/provisioning/providers/kinesis-streamconsumer-provider.js';
import { LambdaNetworkConnectorProvider } from '../../../src/provisioning/providers/lambda-network-connector-provider.js';
import { NeptuneProvider } from '../../../src/provisioning/providers/neptune-provider.js';
import { RDSDBProxyEndpointProvider } from '../../../src/provisioning/providers/rds-dbproxy-endpoint-provider.js';
import { RDSDBProxyProvider } from '../../../src/provisioning/providers/rds-dbproxy-provider.js';
import { RDSProvider } from '../../../src/provisioning/providers/rds-provider.js';
import type { ResourceProvider } from '../../../src/types/resource.js';

type Bag = Record<string, unknown>;

const named = (name: string, message: string): Error =>
  Object.assign(new Error(message), { name, $metadata: { httpStatusCode: 400 } });
const throttle = (): Error => named('ThrottlingException', 'Rate exceeded');
const denied = (): Error => named('AccessDeniedException', 'not allowed to read');

interface Case {
  type: string;
  provider: () => ResourceProvider;
  properties: Bag;
  write: string;
  read: string;
  /** What each command answers once AWS answers; `read` is the settled one. */
  answers: Record<string, Bag>;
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
];

describe('a status read that fails after the write was accepted (go-to-k/cdkd#9884)', () => {
  let sent: string[];
  /** The failure of the n-th status read after the write, counted from 1. */
  let failure: (read: number) => Error | undefined;
  let current: Case;

  beforeEach(() => {
    vi.stubEnv('AWS_REGION', 'us-east-1');
    vi.stubEnv('CDKD_NO_WAIT', undefined);
    vi.useFakeTimers();
    allowUnscopedCreateTokensForTests(true);
    sent = [];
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
        return current.answers[name] ?? {};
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
    const outcome = (
      c.previous === undefined
        ? provider.create('Thing', c.type, c.properties)
        : provider.update('Thing', 'one', c.type, c.properties, c.previous)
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

  it.each(titled)('%s: throttled once, then ready', async (_title, c) => {
    failure = (read) => (read === 1 ? throttle() : undefined);
    expect(await run(c)).toBe('ok');
    expect(writes()).toBe(1);
    expect(reads()).toBeGreaterThanOrEqual(2);
  });

  it.each(titled)('%s: a denied read still fails', async (_title, c) => {
    failure = () => denied();
    const error = await run(c);
    expect(error).toBeInstanceOf(Error);
    expect(writes()).toBe(1);
    expect(reads()).toBe(1);
  });

  it.each(titled)('%s: a throttle that never ends stops at the limit', async (_title, c) => {
    failure = () => throttle();
    const error = await run(c);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('last status read failed: ThrottlingException');
    expect((error as Error).message).not.toContain('Rate exceeded');
    expect(isRetryableTransientError(error, (error as Error).message)).toBe(false);
    expect(writes()).toBe(1);
    expect(reads()).toBeGreaterThan(2);
  });
});
