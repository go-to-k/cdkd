/**
 * go-to-k/cdkd#9625: every type in `RECREATE_MARKER_TYPES`, through its real provider over a faked
 * SDK. The marker proves a copy only if the call that CREATES the resource carries it, and it is
 * removed through the provider's own tag diff, which must write nothing else.
 */
import { describe, expect, it, vi } from 'vite-plus/test';

const { wrap } = vi.hoisted(() => ({
  wrap: async (orig: () => Promise<Record<string, unknown>>, className: string) =>
    (await import('./sdk-wire-harness.js')).wrapClientModule(await orig(), className),
}));
vi.mock('@aws-sdk/client-application-auto-scaling', (orig) =>
  wrap(orig, 'ApplicationAutoScalingClient')
);
vi.mock('@aws-sdk/client-cloudwatch-logs', (orig) => wrap(orig, 'CloudWatchLogsClient'));
vi.mock('@aws-sdk/client-docdb', (orig) => wrap(orig, 'DocDBClient'));
vi.mock('@aws-sdk/client-dynamodb', (orig) => wrap(orig, 'DynamoDBClient'));
vi.mock('@aws-sdk/client-ec2', (orig) => wrap(orig, 'EC2Client'));
vi.mock('@aws-sdk/client-ecr', (orig) => wrap(orig, 'ECRClient'));
vi.mock('@aws-sdk/client-elasticache', (orig) => wrap(orig, 'ElastiCacheClient'));
vi.mock('@aws-sdk/client-eventbridge', (orig) => wrap(orig, 'EventBridgeClient'));
vi.mock('@aws-sdk/client-firehose', (orig) => wrap(orig, 'FirehoseClient'));
vi.mock('@aws-sdk/client-gamelift', (orig) => wrap(orig, 'GameLiftClient'));
vi.mock('@aws-sdk/client-iam', (orig) => wrap(orig, 'IAMClient'));
vi.mock('@aws-sdk/client-kinesis', (orig) => wrap(orig, 'KinesisClient'));
vi.mock('@aws-sdk/client-lambda', (orig) => wrap(orig, 'LambdaClient'));
vi.mock('@aws-sdk/client-neptune', (orig) => wrap(orig, 'NeptuneClient'));
vi.mock('@aws-sdk/client-rds', (orig) => wrap(orig, 'RDSClient'));
vi.mock('@aws-sdk/client-s3', (orig) => wrap(orig, 'S3Client'));
vi.mock('@aws-sdk/client-s3-control', (orig) => wrap(orig, 'S3ControlClient'));
vi.mock('@aws-sdk/client-s3tables', (orig) => wrap(orig, 'S3TablesClient'));
vi.mock('@aws-sdk/client-s3vectors', (orig) => wrap(orig, 'S3VectorsClient'));
vi.mock('@aws-sdk/client-ssm', (orig) => wrap(orig, 'SSMClient'));
vi.mock('@aws-sdk/client-sts', (orig) => wrap(orig, 'STSClient'));

import {
  addOutputOverrides,
  armFor,
  createOnlyOf,
  inputsOfOutcome,
  record,
  type Bag,
  type OutputOverride,
  type TypeCase,
} from './sdk-wire-harness.js';
import { CASES_2 } from './sdk-wire-cases-2.js';
import { CASES_3 } from './sdk-wire-cases-3.js';
import { CASES_4 } from './sdk-wire-cases-4.js';
import { CASES_5 } from './sdk-wire-cases-5.js';
import { CASES_10 } from './sdk-wire-cases-10.js';
import { CASES_12 } from './sdk-wire-cases-12.js';
import { CASES_15 } from './sdk-wire-cases-15.js';
import { CASES_16 } from './sdk-wire-cases-16.js';
import { CASES_18 } from './sdk-wire-cases-18.js';
import { CASES_18_GLOBAL_TABLE } from './sdk-wire-cases-18-globaltable.js';
import { CASES_19 } from './sdk-wire-cases-19.js';
import { CASES_GAMELIFT } from './sdk-wire-cases-gamelift.js';
import { CASES_SSM_DOCUMENT } from './sdk-wire-cases-ssm-document.js';
import { S3TABLES_CASES } from './sdk-wire-cases-7-s3tables.js';
import { LAMBDA_CASES } from './sdk-wire-cases-7-lambda.js';
import { CASES_IAM_SECRETS } from './sdk-wire-cases-iam-secrets.js';
import { EventBridgeBusProvider } from '../../../src/provisioning/providers/eventbridge-bus-provider.js';
import {
  carriesRecreateMarker,
  completeMarkedCopy,
  RECREATE_MARKER_TYPES,
  withRecreateMarker,
  type MarkedCopyScope,
} from '../../../src/deployment/rollback-executor/recreate-marker.js';
import { RECREATE_MARKER_TAG_KEY } from '../../../src/deployment/rollback-executor/recreate-marker-tag.js';
import { NoSuchEntityException } from '@aws-sdk/client-iam';
import { NotFoundException } from '@aws-sdk/client-s3tables';
import type { ResourceProvider } from '../../../src/types/resource.js';

const TOKEN = '0b7c2f1e-token';

const BUS_CASE: TypeCase = {
  resourceType: 'AWS::Events::EventBus',
  provider: () => new EventBridgeBusProvider(),
  physicalId: 'bus',
  createOnly: createOnlyOf('AWS::Events::EventBus'),
  exempt: {},
  targets: [],
  bags: [
    { name: 'tagged', bag: { Name: 'bus', Tags: [{ Key: 'k1', Value: 'v1' }] } },
    {
      name: 'a policy',
      bag: { Name: 'bus', Policy: { Version: '2012-10-17', Statement: [{ Sid: 's', Effect: 'Allow' }] } },
    },
  ],
};

const cases = [
  ...CASES_2,
  ...CASES_3,
  ...CASES_4,
  ...CASES_5,
  ...CASES_10,
  ...CASES_12,
  ...CASES_GAMELIFT,
  ...CASES_SSM_DOCUMENT,
  ...CASES_15,
  ...CASES_16,
  ...CASES_18,
  ...CASES_18_GLOBAL_TABLE,
  ...CASES_19,
  ...LAMBDA_CASES,
  ...S3TABLES_CASES,
  ...CASES_IAM_SECRETS,
  BUS_CASE,
];

const LIST = [{ Key: RECREATE_MARKER_TAG_KEY, Value: TOKEN }];
const MAP = { [RECREATE_MARKER_TAG_KEY]: TOKEN };
const DB_TAGS = { ListTagsForResourceCommand: () => ({ TagList: LIST }) };
const dbReads = (id: string, bag: Bag = {}): Record<string, OutputOverride> => ({
  ...DB_TAGS,
  DescribeDBClustersCommand: () => ({
    DBClusters: [{ ...CLUSTER_ENDPOINTS, AssociatedRoles: ((bag['AssociatedRoles'] ?? []) as Bag[]).map((role) => ({ ...role, Status: 'ACTIVE' })), DBClusterIdentifier: id, DBClusterArn: 'arn:c', Status: 'available', Engine: 'e' }],
  }),
  DescribeDBInstancesCommand: () => ({
    DBInstances: [
      { DBInstanceIdentifier: id, DBInstanceArn: 'arn:i', DBInstanceStatus: 'available', Engine: 'e' },
    ],
  }),
  DescribeDBProxiesCommand: () => ({
    DBProxies: [{ DBProxyName: id, DBProxyArn: 'arn:x', Status: 'available' }],
  }),
  DescribeDBProxyEndpointsCommand: () => ({
    DBProxyEndpoints: [
      { DBProxyEndpointName: id, DBProxyEndpointArn: 'arn:e', DBProxyName: 'x', Status: 'available' },
    ],
  }),
  DescribeDBSubnetGroupsCommand: () => ({
    DBSubnetGroups: [{ DBSubnetGroupName: id, DBSubnetGroupArn: 'arn:g', Subnets: [] }],
  }),
});
/** Each service's own tag read, answering the marker the way AWS spells it. */
const TAG_READS = (type: string, id: string): Record<string, OutputOverride> => {
  if (/::(RDS|DocDB|Neptune)::/.test(type)) return dbReads(id);
  switch (type) {
    case 'AWS::S3Tables::TableBucket':
      return { ListTagsForResourceCommand: () => ({ tags: MAP }) };
    case 'AWS::S3Express::DirectoryBucket':
      return { ListTagsForResourceCommand: () => ({ Tags: LIST }) };
    case 'AWS::ElastiCache::CacheCluster':
      return {
        DescribeCacheClustersCommand: () => ({
          CacheClusters: [{ CacheClusterId: id, ARN: 'arn:c', CacheClusterStatus: 'available' }],
        }),
        ...DB_TAGS,
      };
    case 'AWS::ElastiCache::SubnetGroup':
      return {
        DescribeCacheSubnetGroupsCommand: () => ({
          CacheSubnetGroups: [{ CacheSubnetGroupName: id, ARN: 'arn:g', Subnets: [] }],
        }),
        ...DB_TAGS,
      };
    case 'AWS::GameLift::GameServerGroup':
      return {
        DescribeGameServerGroupCommand: () => ({
          GameServerGroup: { GameServerGroupArn: id, GameServerGroupName: 'g', Status: 'ACTIVE' },
        }),
        ListTagsForResourceCommand: () => ({ Tags: LIST }),
      };
    case 'AWS::KinesisFirehose::DeliveryStream':
      return {
        DescribeDeliveryStreamCommand: () => ({
          DeliveryStreamDescription: {
            DeliveryStreamName: id,
            DeliveryStreamARN: 'arn:s',
            DeliveryStreamStatus: 'ACTIVE',
            VersionId: '1',
            Destinations: [{ DestinationId: 'd-1' }],
          },
        }),
        ListTagsForDeliveryStreamCommand: () => ({ Tags: LIST, HasMoreTags: false }),
      };
    case 'AWS::S3Vectors::VectorBucket':
      return {
        GetVectorBucketCommand: () => ({
          vectorBucket: { vectorBucketName: id, vectorBucketArn: 'arn:b' },
        }),
        ListTagsForResourceCommand: () => ({ tags: MAP }),
      };
    case 'AWS::SSM::Document':
      return {
        DescribeDocumentCommand: () => ({ Document: { Name: id, Status: 'Active', Tags: LIST } }),
        GetDocumentCommand: () => ({ Name: id, Content: '{}' }),
        ListTagsForResourceCommand: () => ({ TagList: LIST }),
      };
    case 'AWS::IAM::ManagedPolicy':
      return {
        GetPolicyCommand: () => ({
          Policy: { PolicyName: 'mp', Arn: id, Path: '/p/', PolicyId: 'ANPAX' },
        }),
        ListPolicyTagsCommand: () => ({ Tags: LIST, IsTruncated: false }),
      };
    case 'AWS::IAM::Role':
      return { ListRoleTagsCommand: () => ({ Tags: LIST, IsTruncated: false }) };
    case 'AWS::IAM::User':
      return { GetUserCommand: () => ({ User: { UserName: id, Arn: 'arn:u', Tags: LIST } }) };
    case 'AWS::IAM::InstanceProfile':
      return {
        GetInstanceProfileCommand: () => ({
          InstanceProfile: { InstanceProfileName: id, Arn: 'arn:ip', InstanceProfileId: 'AIPAX', Roles: [], Tags: LIST },
        }),
      };
    case 'AWS::DynamoDB::GlobalTable':
    case 'AWS::DynamoDB::Table':
      return { ListTagsOfResourceCommand: () => ({ Tags: LIST }) };
    case 'AWS::Kinesis::Stream':
      return { ListTagsForStreamCommand: () => ({ Tags: LIST, HasMoreTags: false }) };
    case 'AWS::Lambda::Function':
      return { GetFunctionCommand: () => ({ Configuration: { FunctionName: id, State: 'Active', LastUpdateStatus: 'Successful' }, Tags: MAP }) };
    case 'AWS::Logs::LogGroup':
      return {
        DescribeLogGroupsCommand: () => ({
          logGroups: [{ logGroupName: id, arn: `arn:aws:logs:us-east-1:123456789012:log-group:${id}:*` }],
        }),
        ListTagsForResourceCommand: () => ({ tags: MAP }),
      };
    case 'AWS::ECR::Repository':
      return {
        DescribeRepositoriesCommand: () => ({
          repositories: [{ repositoryName: id, repositoryArn: 'arn:r' }],
        }),
        ListTagsForResourceCommand: () => ({ tags: LIST }),
      };
    case 'AWS::Events::EventBus':
      return { ListTagsForResourceCommand: () => ({ Tags: LIST }) };
  }
  return {};
};

/** What AWS answers about a finished resource: the values its recorded attributes come from. */
const FINISHED_READS = (type: string, id: string, bag: Bag): Record<string, OutputOverride> => {
  const at = new Date(0);
  switch (type) {
    case 'AWS::ECR::Repository': {
      const repo = {
        repositoryName: id,
        repositoryArn: `arn:aws:ecr:us-east-1:1:repository/${id}`,
        repositoryUri: `1.dkr.ecr.us-east-1.amazonaws.com/${id}`,
        createdAt: at,
      };
      return {
        CreateRepositoryCommand: () => ({ repository: repo }),
        DescribeRepositoriesCommand: () => ({ repositories: [repo] }),
      };
    }
    case 'AWS::ElastiCache::CacheCluster':
      return {
        DescribeCacheClustersCommand: () => ({
          CacheClusters: [
            {
              CacheClusterId: id,
              ARN: 'arn:c',
              CacheClusterStatus: 'available',
              CacheNodes: [{ Endpoint: { Address: 'a', Port: 1 } }],
            },
          ],
        }),
      };
    case 'AWS::IAM::ManagedPolicy': {
      const policy = {
        PolicyName: 'mp',
        Arn: id,
        Path: '/p/',
        PolicyId: 'ANPAX',
        DefaultVersionId: 'v1',
        AttachmentCount: 0,
        PermissionsBoundaryUsageCount: 0,
        IsAttachable: true,
        CreateDate: at,
        UpdateDate: at,
      };
      return {
        CreatePolicyCommand: () => ({ Policy: policy }),
        GetPolicyCommand: () => ({ Policy: policy }),
      };
    }
    case 'AWS::IAM::User':
      return { GetUserCommand: () => ({ User: { UserName: id, Arn: 'arn:u', UserId: 'AIDAX' } }) };
    case 'AWS::Lambda::Function':
      return {
        GetFunctionCommand: () => ({
          Configuration: {
            FunctionName: id,
            FunctionArn: 'arn:f',
            State: 'Active',
            LastUpdateStatus: 'Successful',
            SnapStart: { ApplyOn: 'None', OptimizationStatus: 'Off' },
          },
        }),
      };
    case 'AWS::DocDB::DBCluster':
    case 'AWS::Neptune::DBCluster':
    case 'AWS::RDS::DBCluster':
      return dbReads(id, bag);
    case 'AWS::RDS::DBProxy':
      return {
        DescribeDBProxiesCommand: () => ({
          DBProxies: [
            { DBProxyName: id, DBProxyArn: 'arn:x', Status: 'available', Endpoint: 'e', VpcId: 'v' },
          ],
        }),
      };
    case 'AWS::RDS::DBProxyEndpoint':
      return {
        DescribeDBProxyEndpointsCommand: () => ({
          DBProxyEndpoints: [
            {
              DBProxyEndpointName: id,
              DBProxyEndpointArn: 'arn:e',
              DBProxyName: 'x',
              Status: 'available',
              Endpoint: 'e',
              VpcId: 'v',
              IsDefault: false,
              TargetRole: 'READ_WRITE',
            },
          ],
        }),
      };
    case 'AWS::S3Tables::TableBucket':
      return { CreateTableBucketCommand: () => ({ arn: id }) };
    case 'AWS::S3Vectors::VectorBucket':
      return {
        GetVectorBucketCommand: () => ({
          vectorBucket: { vectorBucketName: id, vectorBucketArn: 'arn:b', creationTime: at },
        }),
      };
  }
  return {};
};

/** What a finished cluster reports, for the attributes create records. */
const CLUSTER_ENDPOINTS = {
  Endpoint: 'writer.example',
  ReaderEndpoint: 'reader.example',
  DbClusterResourceId: 'cluster-X',
};

const logsOf = (input: Record<string, unknown>): unknown =>
  (input['CloudwatchLogsExportConfiguration'] as { EnableLogTypes?: string[] } | undefined)
    ?.EnableLogTypes;

/** What a copy killed right after its creating call reads as, where the shared reads say otherwise. */
const BARE_COPY_READS = (type: string, id: string, bag: Bag): Record<string, OutputOverride> => {
  // What a later write sets, so a wait for it ends.
  let applied: Record<string, unknown> = {};
  const roles: Record<string, unknown>[] = [];
  let http = false;
  if (/::DBCluster$/.test(type)) {
    return {
      ModifyDBClusterCommand: (input) => {
        applied = {
          ...input,
          EnabledCloudwatchLogsExports: logsOf(input),
          VpcSecurityGroups: ((input['VpcSecurityGroupIds'] ?? []) as string[]).map((sg) => ({
            VpcSecurityGroupId: sg,
            Status: 'active',
          })),
        };
        return {};
      },
      EnableHttpEndpointCommand: () => {
        http = true;
        return { HttpEndpointEnabled: true };
      },
      AddRoleToDBClusterCommand: (input) => {
        roles.push({ ...input, Status: 'ACTIVE' });
        return {};
      },
      DescribeDBClustersCommand: () => ({
        DBClusters: [
          {
            ...applied,
            AssociatedRoles: roles,
            HttpEndpointEnabled: http,
            ...CLUSTER_ENDPOINTS,
            DBClusterIdentifier: id,
            DBClusterArn: 'arn:c',
            Status: 'available',
            Engine: bag['Engine'],
          },
        ],
      }),
    };
  }
  if (type === 'AWS::RDS::DBInstance') {
    return {
      ModifyDBInstanceCommand: (input) => {
        applied = { ...input, EnabledCloudwatchLogsExports: logsOf(input) };
        return {};
      },
      AddRoleToDBInstanceCommand: (input) => {
        roles.push({ ...input, Status: 'ACTIVE' });
        return {};
      },
      DescribeDBInstancesCommand: () => ({
        DBInstances: [
          {
            ...applied,
            AssociatedRoles: roles,
            DBInstanceIdentifier: id,
            DBInstanceArn: 'arn:i',
            DBInstanceStatus: 'available',
            Engine: bag['Engine'],
          },
        ],
      }),
    };
  }
  switch (type) {
    case 'AWS::RDS::DBProxyEndpoint':
      return {
        DescribeDBProxyEndpointsCommand: () => ({
          DBProxyEndpoints: [
            {
              DBProxyEndpointName: id,
              DBProxyEndpointArn: 'arn:e',
              DBProxyName: bag['DBProxyName'],
              TargetRole: bag['TargetRole'],
              Endpoint: 'e',
              VpcId: 'v',
              Status: 'available',
            },
          ],
        }),
      };
    case 'AWS::ElastiCache::CacheCluster':
      return {
        ModifyCacheClusterCommand: (input) => {
          applied = input;
          return {};
        },
        DescribeCacheClustersCommand: () => ({
          CacheClusters: [
            {
              ...applied,
              CacheClusterId: id,
              ARN: 'arn:c',
              CacheClusterStatus: 'available',
              CacheNodes: [{ Endpoint: { Address: 'a', Port: 1 } }],
            },
          ],
        }),
      };
    case 'AWS::KinesisFirehose::DeliveryStream':
      return {
        StartDeliveryStreamEncryptionCommand: (input) => {
          applied = {
            DeliveryStreamEncryptionConfiguration: {
              ...(input['DeliveryStreamEncryptionConfigurationInput'] as object),
              Status: 'ENABLED',
            },
          };
          return {};
        },
        DescribeDeliveryStreamCommand: () => ({
          DeliveryStreamDescription: {
            ...applied,
            DeliveryStreamName: id,
            DeliveryStreamARN: 'arn:s',
            DeliveryStreamStatus: 'ACTIVE',
            VersionId: '1',
            Destinations: [{ DestinationId: 'd-1' }],
          },
        }),
      };
    case 'AWS::Lambda::Function':
      return {
        GetFunctionCommand: () => ({
          Configuration: {
            FunctionName: id,
            State: 'Active',
            LastUpdateStatus: 'Successful',
            CapacityProviderConfig: bag['CapacityProviderConfig'],
            FunctionArn: 'arn:f',
            SnapStart: { ApplyOn: 'None', OptimizationStatus: 'Off' },
          },
          Tags: MAP,
        }),
      };
    case 'AWS::GameLift::GameServerGroup':
      return {
        DescribeGameServerGroupCommand: () => ({
          GameServerGroup: {
            GameServerGroupArn: id,
            GameServerGroupName: bag['GameServerGroupName'],
            Status: 'ACTIVE',
          },
        }),
      };
    case 'AWS::Logs::LogGroup':
      return {
        DescribeLogGroupsCommand: () => ({
          logGroups: [
            {
              logGroupName: id,
              arn: `arn:aws:logs:us-east-1:123456789012:log-group:${id}:*`,
              logGroupClass: bag['LogGroupClass'] ?? 'STANDARD',
            },
          ],
        }),
      };
    case 'AWS::S3Tables::TableBucket':
      return {
        GetTableBucketMetricsConfigurationCommand: () => {
          throw new NotFoundException({ message: 'none', $metadata: {} });
        },
      };
    case 'AWS::IAM::User':
      return {
        GetLoginProfileCommand: () => {
          throw new NoSuchEntityException({ message: 'none', $metadata: {} });
        },
      };
  }
  return {};
};

/**
 * Later writes of nothing the template declares: a bare log group's own default, and the retention a
 * restore resets when none is declared (a copy killed before it keeps its source's).
 */
const DECLARES_NOTHING = (command: string, bag: Bag): boolean =>
  (command === 'PutBearerTokenAuthenticationCommand' &&
    bag['BearerTokenAuthenticationEnabled'] === false) ||
  (command === 'ModifyDBClusterCommand' &&
    Object.keys(bag).every((key) =>
      /^(Engine|Tags|RestoreToTime|UseLatestRestorableTime|SourceD[Bb]Cluster\w+)$/.test(key)
    ));

/**
 * Provider waits poll on real intervals. The clock moves on every reading, so a wait whose sleep is a
 * no-op ends at its deadline instead of spinning.
 */
async function withoutWaits<T>(run: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  let now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => (now += 1000));
  try {
    let settled = false;
    const work = run().finally(() => (settled = true));
    work.catch(() => undefined);
    // Real turns between the steps: a module the work imports loads on the real event loop.
    while (!settled) {
      await vi.advanceTimersByTimeAsync(5000);
      await new Promise((resolve) => setImmediate(resolve));
    }
    return await work;
  } finally {
    clock.mockRestore();
    vi.useRealTimers();
  }
}

/** What a copy killed right after its creating call was made with, for an arm that answers from it. */
const bareBag = (type: string, { Replicas, ...bag }: Bag): Bag => {
  if (!type.startsWith('AWS::DynamoDB::')) return {};
  const made = Object.fromEntries(
    Object.entries(bag).filter(([key]) =>
      /^(TableName|KeySchema|AttributeDefinitions|BillingMode|ProvisionedThroughput|StreamSpecification|\w+Indexes)$/.test(key)
    )
  );
  const indexes = made['GlobalSecondaryIndexes'];
  return {
    ...made,
    ...(Array.isArray(indexes) && {
      // Scaling and insights are set by later calls.
      GlobalSecondaryIndexes: (indexes as Bag[]).map((index) =>
        Object.fromEntries(
          Object.entries(index).filter(([key]) => !/Settings$|^ContributorInsights/.test(key))
        )
      ),
    }),
    ...(Replicas !== undefined && { Replicas: [{ Region: 'us-east-1' }] }),
  };
};

const quiet = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
const scopeOf = (
  provider: ResourceProvider,
  oldType: string,
  physicalId: string,
  desired: Bag
): MarkedCopyScope =>
  ({
    op: { logicalId: 'L', resourceType: oldType, changeType: 'UPDATE', physicalId },
    oldType,
    physicalId,
    provider,
    desired: structuredClone(desired),
    prev: { physicalId, resourceType: oldType, properties: desired, attributes: {}, dependencies: [] },
    stackName: 'S',
    secrets: new Map(),
    ctx: { region: 'us-east-1', logger: quiet },
    mask: (text: string) => text,
  }) as unknown as MarkedCopyScope;

const CREATING_COMMAND = /^(Create|Put|Restore)/;

const commandNames = (lines: readonly string[]): string[] =>
  lines.map((line) => (JSON.parse(line) as [string])[0]);

/** The creating command `create()` sends, and the writes it sends after it. */
async function writesOfCreate(
  provider: ResourceProvider,
  type: string,
  arm: Pick<TypeCase, 'arm' | 'physicalId'>,
  bag: Bag
): Promise<{ creating: string | undefined; later: string[] }> {
  const made = await record(() => {
    armFor(arm as TypeCase, {});
    return provider.create('L', type, structuredClone(bag), { replayingState: true });
  });
  const sent = commandNames(inputsOfOutcome(made));
  const at = sent.findIndex((n) => CREATING_COMMAND.test(n));
  return { creating: sent[at], later: sent.slice(at + 1) };
}

describe('the re-create marker through every listed provider (#9625)', () => {
  it('has a case for every listed type', () => {
    const covered = new Set(cases.map((c) => c.resourceType));
    expect([...RECREATE_MARKER_TYPES].filter((type) => !covered.has(type))).toEqual([]);
  });

  for (const type of RECREATE_MARKER_TYPES) {
    it(`${type}: a read finds the marker, and only its own token`, async () => {
      const c = cases.find((candidate) => candidate.resourceType === type)!;
      const target = { physicalId: c.physicalId, logicalId: 'L', resourceType: type };
      armFor({ physicalId: c.physicalId, arm: c.bags[0]!.arm ?? c.arm } as TypeCase, c.bags[0]!.bag);
      addOutputOverrides(TAG_READS(type, c.physicalId));
      expect(await carriesRecreateMarker(c.provider(), target, TOKEN)).toBe(true);
      expect(await carriesRecreateMarker(c.provider(), target, 'another-token')).toBe(false);
    });

    for (const c of cases.filter((candidate) => candidate.resourceType === type)) {
      for (const b of c.bags) {
        for (const tagged of [true, false]) {
          const { Tags, ...untagged } = b.bag;
          const bag: Bag = tagged ? { ...untagged, Tags: Tags ?? [] } : untagged;
          const arm = { arm: b.arm ?? c.arm, physicalId: c.physicalId };
          const name = `${type} (${b.name}, ${tagged ? 'its own tags' : 'no tags'})`;

          it(`${name}: the creating call carries the marker`, async () => {
            const marked = withRecreateMarker(type, 'us-east-1', bag, TOKEN)!;
            const provider = c.provider();
            const outcome = await record(() => {
              armFor(arm as TypeCase, {});
              return provider.create('L', type, structuredClone(marked), { replayingState: true });
            });
            const inputs = inputsOfOutcome(outcome).map(
              (line) => JSON.parse(line) as [string, unknown]
            );
            const creating = inputs.find(([command]) => CREATING_COMMAND.test(command));
            expect(creating, JSON.stringify(outcome)).toBeDefined();
            const sent = JSON.stringify(creating![1]);
            expect(sent).toContain(RECREATE_MARKER_TAG_KEY);
            expect(sent).toContain(TOKEN);
            // Nothing is written before the copy exists under its proof.
            expect(inputs[0]).toBe(creating);
          });

          it(`${name}: a copy killed right after its create gets every later write`, async () => {
            const provider = c.provider();
            const { creating, later } = await writesOfCreate(provider, type, arm, bag);
            const completed = await withoutWaits(() =>
              record(() => {
                armFor(arm as TypeCase, bareBag(type, bag));
                addOutputOverrides(TAG_READS(type, c.physicalId));
                addOutputOverrides(BARE_COPY_READS(type, c.physicalId, bag));
                return completeMarkedCopy(scopeOf(provider, type, c.physicalId, bag), undefined);
              })
            );
            expect(completed, JSON.stringify(completed)).toMatchObject({ threw: false });
            const wrote = commandNames(inputsOfOutcome(completed));
            expect(later.filter((n) => !wrote.includes(n) && !DECLARES_NOTHING(n, bag))).toEqual([]);
            expect(inputsOfOutcome(completed).join('\n')).not.toMatch(/IndexUpdates":\[\{"Create"/);
            // Never a second copy.
            expect(wrote).not.toContain(creating);
          });

          it(`${name}: removing the marker writes only that tag`, async () => {
            const marked = withRecreateMarker(type, 'us-east-1', bag, TOKEN)!;
            const provider = c.provider();
            const outcome = await record(() => {
              armFor(arm as TypeCase, marked);
              return provider.update(
                'L',
                c.physicalId,
                type,
                structuredClone(bag),
                structuredClone(marked),
                { replayingState: true }
              );
            });
            expect(outcome).toMatchObject({ threw: false });
            const removals = inputsOfOutcome(outcome).filter((line) =>
              line.includes(RECREATE_MARKER_TAG_KEY)
            );
            expect(removals).toHaveLength(1);
            expect(removals[0]).toMatch(/^\["(Untag|RemoveTags)/);
            const settled = await record(() => {
              armFor(arm as TypeCase, bag);
              return provider.update(
                'L',
                c.physicalId,
                type,
                structuredClone(bag),
                structuredClone(bag),
                { replayingState: true }
              );
            });
            expect(inputsOfOutcome(outcome).filter((line) => line !== removals[0])).toEqual([
              ...inputsOfOutcome(settled),
            ]);
          });
        }
      }
    }
  }

  it('a cross-region replica that lacks only its settings is not added again', async () => {
    const type = 'AWS::DynamoDB::GlobalTable';
    const c = cases.find((candidate) => candidate.resourceType === type)!;
    const { bag } = c.bags[0]!;
    const done = await withoutWaits(() =>
      record(() => {
        const bare = bareBag(type, bag);
        armFor({ physicalId: c.physicalId, arm: c.arm } as TypeCase, {
          ...bare,
          Replicas: [...(bare['Replicas'] as Bag[]), { Region: 'us-west-2' }],
        });
        return completeMarkedCopy(scopeOf(c.provider(), type, c.physicalId, bag), undefined);
      })
    );
    expect(done, JSON.stringify(done)).toMatchObject({ threw: false });
    const wrote = inputsOfOutcome(done).join('\n');
    expect(wrote).toContain('"RegionName":"us-west-2"');
    expect(wrote).not.toMatch(/"Create":\{[^}]*"RegionName":"us-west-2"/);
  });

  it('an instance profile sends its marker only in a replay, and names no tag in an ordinary read', async () => {
    const type = 'AWS::IAM::InstanceProfile';
    const c = cases.find((candidate) => candidate.resourceType === type)!;
    const tagged = { ...c.bags[0]!.bag, Tags: [{ Key: 'team', Value: 'x' }, ...LIST] };
    for (const replayingState of [true, false]) {
      const made = await record(() => {
        armFor(c, {});
        return c.provider().create('L', type, tagged, { replayingState });
      });
      const sent = inputsOfOutcome(made).join('');
      expect(sent).not.toContain('team');
      expect(sent.includes(RECREATE_MARKER_TAG_KEY)).toBe(replayingState);
    }
    armFor(c, {});
    addOutputOverrides(TAG_READS(type, 'ip'));
    expect(await c.provider().readCurrentState!('ip', 'L', type, {})).not.toHaveProperty('Tags');
  });

  it.each<[string, string, Bag, Record<string, OutputOverride>]>([
    [
      'AWS::IAM::Role',
      'r',
      { ManagedPolicyArns: ['arn:mine'], Policies: [{ PolicyName: 'mine', PolicyDocument: {} }] },
      {
        ListAttachedRolePoliciesCommand: () => ({ AttachedPolicies: [{ PolicyArn: 'arn:foreign' }] }),
        ListRolePoliciesCommand: () => ({ PolicyNames: ['foreign'] }),
        GetRolePolicyCommand: () => ({ PolicyName: 'foreign', PolicyDocument: '%7B%7D' }),
      },
    ],
    [
      'AWS::IAM::User',
      'u',
      { ManagedPolicyArns: ['arn:mine'], Groups: ['mine'] },
      {
        GetUserCommand: () => ({ User: { UserName: 'u', Arn: 'arn:u', UserId: 'AIDAX' } }),
        ListAttachedUserPoliciesCommand: () => ({ AttachedPolicies: [{ PolicyArn: 'arn:foreign' }] }),
        ListGroupsForUserCommand: () => ({ Groups: [{ GroupName: 'foreign' }] }),
        ListUserPoliciesCommand: () => ({ PolicyNames: [] }),
      },
    ],
    [
      'AWS::IAM::ManagedPolicy',
      'arn:aws:iam::123456789012:policy/mp',
      { ManagedPolicyName: 'mp', PolicyDocument: {}, Roles: ['mine'] },
      {
        GetPolicyCommand: () => ({ Policy: { PolicyName: 'mp', DefaultVersionId: 'v1', Path: '/' } }),
        GetPolicyVersionCommand: () => ({ PolicyVersion: { Document: '%7B%7D' } }),
        ListEntitiesForPolicyCommand: () => ({
          PolicyRoles: [{ RoleName: 'foreign' }],
          PolicyUsers: [],
          PolicyGroups: [],
        }),
      },
    ],
  ])('%s: completing a copy keeps what another owner attached', async (type, id, bag, reads) => {
    const c = cases.find((candidate) => candidate.resourceType === type)!;
    const done = await withoutWaits(() =>
      record(() => {
        armFor({ physicalId: id, arm: c.bags[0]!.arm ?? c.arm } as TypeCase, {});
        addOutputOverrides(reads);
        return completeMarkedCopy(scopeOf(c.provider(), type, id, bag), undefined);
      })
    );
    expect(done, JSON.stringify(done)).toMatchObject({ threw: false });
    const wrote = inputsOfOutcome(done).join('\n');
    expect(wrote).toContain('mine');
    expect(wrote).not.toContain('foreign');
  });

  it.each<[string, string, unknown]>([
    ['AWS::ElastiCache::CacheCluster', 'DescribeCacheClustersCommand', { CacheClusters: [{ CacheClusterStatus: 'creating' }] }],
    ['AWS::RDS::DBProxy', 'DescribeDBProxiesCommand', { DBProxies: [{ Status: 'creating' }] }],
    ['AWS::RDS::DBProxyEndpoint', 'DescribeDBProxyEndpointsCommand', { DBProxyEndpoints: [{ Status: 'creating' }] }],
    ['AWS::GameLift::GameServerGroup', 'DescribeGameServerGroupCommand', { GameServerGroup: { Status: 'ACTIVATING' } }],
    ['AWS::SSM::Document', 'DescribeDocumentCommand', { Document: { Status: 'Creating' } }],
    ['AWS::DocDB::DBCluster', 'DescribeDBClustersCommand', { DBClusters: [{ Status: 'creating' }] }],
    ['AWS::DocDB::DBInstance', 'DescribeDBInstancesCommand', { DBInstances: [{ DBInstanceStatus: 'creating' }] }],
    ['AWS::Neptune::DBCluster', 'DescribeDBClustersCommand', { DBClusters: [{ Status: 'creating' }] }],
    ['AWS::Neptune::DBInstance', 'DescribeDBInstancesCommand', { DBInstances: [{ DBInstanceStatus: 'creating' }] }],
    ['AWS::RDS::DBCluster', 'DescribeDBClustersCommand', { DBClusters: [{ Status: 'creating' }] }],
    ['AWS::RDS::DBInstance', 'DescribeDBInstancesCommand', { DBInstances: [{ DBInstanceStatus: 'creating' }] }],
    ['AWS::DynamoDB::Table', 'DescribeTableCommand', { Table: { TableStatus: 'CREATING' } }],
    ['AWS::Kinesis::Stream', 'DescribeStreamSummaryCommand', { StreamDescriptionSummary: { StreamStatus: 'CREATING' } }],
    ['AWS::KinesisFirehose::DeliveryStream', 'DescribeDeliveryStreamCommand', { DeliveryStreamDescription: { DeliveryStreamStatus: 'CREATING' } }],
    ['AWS::Lambda::Function', 'GetFunctionCommand', { Configuration: { State: 'Pending' } }],
    ['AWS::Lambda::Function', 'GetFunctionCommand', { Configuration: { State: 'Failed' } }],
    ['AWS::Lambda::Function', 'GetFunctionConfigurationCommand', { State: 'Failed' }],
    ['AWS::Lambda::Function', 'GetFunctionConfigurationCommand', { State: 'Deactivating' }],
    ['AWS::Lambda::Function', 'GetFunctionConfigurationCommand', { State: 'Active', LastUpdateStatus: 'InProgress' }],
    ['AWS::Lambda::Function', 'GetFunctionConfigurationCommand', { State: 'Active', LastUpdateStatus: 'Failed' }],
  ])('%s: a copy AWS is still creating is refused', async (type, command, answer) => {
    const c = cases.find((candidate) => candidate.resourceType === type)!;
    const outcome = await withoutWaits(() =>
      record(() => {
        armFor({ physicalId: c.physicalId, arm: c.bags[0]!.arm ?? c.arm } as TypeCase, {});
        addOutputOverrides({
          // Only a Managed Instances function has a published version to wait for.
          GetFunctionCommand: () => ({ Configuration: { State: 'Active', CapacityProviderConfig: {} } }),
          [command]: () => answer as Record<string, unknown>,
        });
        return completeMarkedCopy(scopeOf(c.provider(), type, c.physicalId, c.bags[0]!.bag), undefined);
      })
    );
    expect(JSON.stringify(outcome)).toMatch(/and AWS (reports it as|is still creating it)/);
    expect(inputsOfOutcome(outcome)).toEqual([]);
  });

  for (const type of RECREATE_MARKER_TYPES) {
    it(`${type}: a completed copy records every attribute a create does`, async () => {
      const c = cases.find((candidate) => candidate.resourceType === type)!;
      const { bag } = c.bags[0]!;
      const arm = { arm: c.bags[0]!.arm ?? c.arm, physicalId: c.physicalId } as TypeCase;
      const provider = c.provider();
      let physicalId = c.physicalId;
      let created: Record<string, unknown> = {};
      let completed: Record<string, unknown> = {};
      const outcome = await withoutWaits(() =>
        record(async () => {
          armFor(arm, {});
          addOutputOverrides(FINISHED_READS(type, c.physicalId, bag));
          const made = await provider.create('L', type, structuredClone(bag), { replayingState: true });
          created = made.attributes ?? {};
          physicalId = made.physicalId;
          if (type === 'AWS::DynamoDB::GlobalTable') armFor(arm, bareBag(type, bag));
          addOutputOverrides(TAG_READS(type, made.physicalId));
          addOutputOverrides(FINISHED_READS(type, made.physicalId, bag));
          addOutputOverrides(BARE_COPY_READS(type, made.physicalId, bag));
          const scope = scopeOf(provider, type, made.physicalId, bag);
          // Bare, as an import can leave it: what only import() can answer must come from there.
          scope.prev.attributes = {};
          completed = (await completeMarkedCopy(scope, undefined)).attributes ?? {};
        })
      );
      expect(outcome, JSON.stringify(outcome)).toMatchObject({ threw: false });
      const held = (bag: Record<string, unknown>): string[] =>
        Object.keys(bag).filter((key) => bag[key] !== undefined);
      // An SSM document has none; for any other type an empty bag would compare nothing.
      expect(held(created).length > 0).toBe(type !== 'AWS::SSM::Document');
      const lost: string[] = [];
      for (const key of held(created).filter((name) => !held(completed).includes(name))) {
        // One `getAttribute` serves is read when a reference needs it.
        const read = await Promise.resolve(provider.getAttribute?.(physicalId, type, key, 'L')).catch(
          () => undefined
        );
        if (read === undefined || read === null) lost.push(key);
      }
      expect(lost).toEqual([]);
    });
  }

  it('the cases above exercise a later write for each type that has one', async () => {
    const writesLater = new Set<string>();
    for (const c of cases.filter((candidate) => RECREATE_MARKER_TYPES.has(candidate.resourceType))) {
      for (const b of c.bags) {
        const arm = { arm: b.arm ?? c.arm, physicalId: c.physicalId };
        const { later } = await writesOfCreate(c.provider(), c.resourceType, arm, b.bag);
        if (later.length > 0) writesLater.add(c.resourceType);
      }
    }
    expect([...writesLater].sort()).toMatchInlineSnapshot(`
      [
        "AWS::DocDB::DBCluster",
        "AWS::DynamoDB::GlobalTable",
        "AWS::DynamoDB::Table",
        "AWS::ECR::Repository",
        "AWS::Events::EventBus",
        "AWS::IAM::InstanceProfile",
        "AWS::IAM::ManagedPolicy",
        "AWS::IAM::Role",
        "AWS::IAM::User",
        "AWS::Kinesis::Stream",
        "AWS::Lambda::Function",
        "AWS::Logs::LogGroup",
        "AWS::Neptune::DBCluster",
        "AWS::RDS::DBCluster",
        "AWS::RDS::DBInstance",
        "AWS::S3Express::DirectoryBucket",
        "AWS::S3Tables::TableBucket",
        "AWS::S3Vectors::VectorBucket",
      ]
    `);
  });
});
