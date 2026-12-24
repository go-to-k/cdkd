/**
 * go-to-k/cdkd#8947: every type whose wait after an accepted delete can throw, driven through its
 * provider's own `delete()`. A failed status read must not end the wait, and a refused second
 * delete is joined only when the resource's own status shows the delete.
 */
import { AutoScalingClient } from '@aws-sdk/client-auto-scaling';
import { DocDBClient } from '@aws-sdk/client-docdb';
import {
  DynamoDBClient,
  ResourceNotFoundException as TableNotFound,
} from '@aws-sdk/client-dynamodb';
import { EC2Client } from '@aws-sdk/client-ec2';
import { ECSClient } from '@aws-sdk/client-ecs';
import { EFSClient, MountTargetNotFound } from '@aws-sdk/client-efs';
import { ElastiCacheClient } from '@aws-sdk/client-elasticache';
import { EMRClient } from '@aws-sdk/client-emr';
import { FileSystemNotFound, FSxClient } from '@aws-sdk/client-fsx';
import {
  LambdaClient,
  ResourceNotFoundException as FunctionNotFound,
} from '@aws-sdk/client-lambda';
import {
  LambdaCoreClient,
  ResourceNotFoundException as LambdaNotFound,
} from '@aws-sdk/client-lambda-core';
import {
  LambdaWebClient,
  ResourceNotFoundException as WebNotFound,
} from '@aws-sdk/client-lambda-web';
import {
  LambdaMicrovmsClient,
  ResourceNotFoundException as MicrovmNotFound,
} from '@aws-sdk/client-lambda-microvms';
import { NeptuneClient } from '@aws-sdk/client-neptune';
import { RDSClient } from '@aws-sdk/client-rds';
import { DuplicateRequest, ServiceDiscoveryClient } from '@aws-sdk/client-servicediscovery';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { mayReadAsAlreadyDeleted } from '../../../src/deployment/already-deleted.js';
import { isRetryableTransientError } from '../../../src/deployment/retryable-errors.js';
import { retryWhileInUse } from '../../../src/deployment/superseded-resources.js';
import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import { LakeFormationClient } from '@aws-sdk/client-lakeformation';
import { LakeFormationDataLakeSettingsProvider } from '../../../src/provisioning/providers/lakeformation-data-lake-settings-provider.js';
import { ASGProvider } from '../../../src/provisioning/providers/asg-provider.js';
import { DocDBProvider } from '../../../src/provisioning/providers/docdb-provider.js';
import { DynamoDBGlobalTableProvider } from '../../../src/provisioning/providers/dynamodb-globaltable-provider.js';
import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';
import { ECSProvider } from '../../../src/provisioning/providers/ecs-provider.js';
import { EFSProvider } from '../../../src/provisioning/providers/efs-provider.js';
import { ElastiCacheProvider } from '../../../src/provisioning/providers/elasticache-provider.js';
import { EMRClusterProvider } from '../../../src/provisioning/providers/emr-cluster-provider.js';
import { FSxFileSystemProvider } from '../../../src/provisioning/providers/fsx-filesystem-provider.js';
import { LambdaFunctionProvider } from '../../../src/provisioning/providers/lambda-function-provider.js';
import { LambdaMicrovmImageProvider } from '../../../src/provisioning/providers/lambda-microvm-image-provider.js';
import { LambdaNetworkConnectorProvider } from '../../../src/provisioning/providers/lambda-network-connector-provider.js';
import { LambdaWebFunctionEndpointProvider } from '../../../src/provisioning/providers/lambda-web-function-endpoint-provider.js';
import { LambdaWebFunctionRevisionProvider } from '../../../src/provisioning/providers/lambda-web-function-revision-provider.js';
import { NeptuneProvider } from '../../../src/provisioning/providers/neptune-provider.js';
import { RDSProvider } from '../../../src/provisioning/providers/rds-provider.js';
import { ServiceDiscoveryProvider } from '../../../src/provisioning/providers/servicediscovery-provider.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import { VERDICTS } from './delete-in-flight-verdicts.js';

const META = { $metadata: {} };
const fault = (name: string, message = name, extra: object = {}): Error =>
  Object.assign(new Error(message), { name, ...extra });
const typed = (E: new (o: never) => Error): (() => Error) => {
  return () => new E({ message: 'gone', ...META } as never);
};

interface Driver {
  readonly provider: () => Pick<ResourceProvider, 'delete'>;
  readonly id: string;
  /** The command AWS deletes with. */
  readonly remove: string;
  /** The status read the wait polls. */
  readonly read: string;
  readonly live: string;
  readonly deleting: string;
  readonly answer: (status: string) => object;
  /** What the read answers once the resource is gone: an error to throw, or a response. */
  readonly gone: () => Error | object;
  readonly refusal: () => Error;
  properties?: Record<string, unknown>;
  readonly attributes?: Record<string, unknown>;
}

const DB = 'db-1';
const dbInstance = (provider: Driver['provider'], refusal: string): Driver => ({
  provider,
  id: DB,
  remove: 'DeleteDBInstanceCommand',
  read: 'DescribeDBInstancesCommand',
  live: 'available',
  deleting: 'deleting',
  answer: (s) => ({ DBInstances: [{ DBInstanceIdentifier: DB, DBInstanceStatus: s }] }),
  gone: () => fault('DBInstanceNotFoundFault'),
  refusal: () => fault(refusal, `Instance ${DB} is already being deleted.`),
});
const dbCluster = (provider: Driver['provider']): Driver => ({
  provider,
  id: DB,
  remove: 'DeleteDBClusterCommand',
  read: 'DescribeDBClustersCommand',
  live: 'available',
  deleting: 'deleting',
  answer: (s) => ({ DBClusters: [{ DBClusterIdentifier: DB, Status: s }] }),
  gone: () => fault('DBClusterNotFoundFault'),
  refusal: () => fault('InvalidDBClusterStateFault', 'Cluster is already being deleted.'),
});
const NS = 'ns-1';
const namespace: Driver = {
  provider: () => new ServiceDiscoveryProvider(),
  id: NS,
  remove: 'DeleteNamespaceCommand',
  read: 'GetOperationCommand',
  live: 'other-namespace',
  deleting: 'PENDING',
  answer: (s) => ({
    Operation: {
      Type: 'DELETE_NAMESPACE',
      Status: 'PENDING',
      Targets: { NAMESPACE: s === 'PENDING' ? NS : 'ns-other' },
    },
  }),
  gone: () => ({
    Operation: { Type: 'DELETE_NAMESPACE', Status: 'SUCCESS', Targets: { NAMESPACE: NS } },
  }),
  refusal: () =>
    new DuplicateRequest({ message: 'in progress', DuplicateOperationId: 'op-1', ...META }),
};
const WEB_FN = 'arn:aws:lambda:us-east-1:123456789012:web-function/f';

const DATA_LAKE_ADMINS = [{ DataLakePrincipalIdentifier: 'arn:r' }];

const DRIVERS: Record<string, Driver> = {
  'AWS::RDS::DBInstance': dbInstance(() => new RDSProvider(), 'InvalidDBInstanceState'),
  'AWS::DocDB::DBInstance': dbInstance(() => new DocDBProvider(), 'InvalidDBInstanceStateFault'),
  'AWS::Neptune::DBInstance': dbInstance(
    () => new NeptuneProvider(),
    'InvalidDBInstanceStateFault'
  ),
  'AWS::RDS::DBCluster': dbCluster(() => new RDSProvider()),
  'AWS::DocDB::DBCluster': dbCluster(() => new DocDBProvider()),
  'AWS::Neptune::DBCluster': dbCluster(() => new NeptuneProvider()),
  'AWS::ElastiCache::CacheCluster': {
    provider: () => new ElastiCacheProvider(),
    id: 'cc-1',
    remove: 'DeleteCacheClusterCommand',
    read: 'DescribeCacheClustersCommand',
    live: 'available',
    deleting: 'deleting',
    answer: (s) => ({ CacheClusters: [{ CacheClusterId: 'cc-1', CacheClusterStatus: s }] }),
    gone: () => fault('CacheClusterNotFoundFault'),
    refusal: () => fault('InvalidCacheClusterStateFault'),
  },
  'AWS::FSx::FileSystem': {
    provider: () => new FSxFileSystemProvider(),
    id: 'fs-1',
    remove: 'DeleteFileSystemCommand',
    read: 'DescribeFileSystemsCommand',
    live: 'AVAILABLE',
    deleting: 'DELETING',
    answer: (s) => ({ FileSystems: [{ FileSystemId: 'fs-1', Lifecycle: s }] }),
    gone: typed(FileSystemNotFound as never),
    refusal: () => fault('BadRequest', 'File system is being deleted'),
  },
  'AWS::Lambda::MicrovmImage': {
    provider: () => new LambdaMicrovmImageProvider(),
    id: 'arn:aws:lambda:us-east-1:123456789012:microvm-image:i',
    remove: 'DeleteMicrovmImageCommand',
    read: 'GetMicrovmImageCommand',
    live: 'CREATED',
    deleting: 'DELETING',
    answer: (state) => ({ state }),
    gone: typed(MicrovmNotFound as never),
    refusal: () => fault('ConflictException'),
  },
  'AWS::Lambda::Function': {
    provider: () => new LambdaFunctionProvider(),
    id: 'fn-1',
    remove: 'DeleteFunctionCommand',
    read: 'GetFunctionCommand',
    live: 'Active',
    deleting: 'Deleting',
    answer: (State) => ({ Configuration: { State } }),
    gone: typed(FunctionNotFound as never),
    refusal: () => fault('ResourceConflictException'),
    properties: { CapacityProviderConfig: {} },
  },
  'AWS::Lambda::WebFunctionEndpoint': {
    provider: () => new LambdaWebFunctionEndpointProvider(),
    id: `${WEB_FN}/endpoint/live`,
    remove: 'DeleteWebFunctionEndpointCommand',
    read: 'GetWebFunctionEndpointCommand',
    live: 'Active',
    deleting: 'Deleting',
    answer: (state) => ({ state }),
    gone: typed(WebNotFound as never),
    refusal: () => fault('ResourceConflictException'),
  },
  'AWS::Lambda::WebFunctionRevision': {
    provider: () => new LambdaWebFunctionRevisionProvider(),
    id: `${WEB_FN}/revision/rev-1`,
    remove: 'DeleteWebFunctionRevisionCommand',
    read: 'GetWebFunctionRevisionCommand',
    live: 'Active',
    deleting: 'Active',
    answer: (state) => ({ state }),
    gone: typed(WebNotFound as never),
    refusal: () => fault('ResourceConflictException'),
  },
  'AWS::Lambda::NetworkConnector': {
    provider: () => new LambdaNetworkConnectorProvider(),
    id: 'arn:aws:lambda:us-east-1:123456789012:network-connector:n',
    remove: 'DeleteNetworkConnectorCommand',
    read: 'GetNetworkConnectorCommand',
    live: 'ACTIVE',
    deleting: 'DELETING',
    answer: (State) => ({ State }),
    gone: typed(LambdaNotFound as never),
    refusal: () => fault('ResourceConflictException'),
  },
  'AWS::ServiceDiscovery::HttpNamespace': namespace,
  'AWS::ServiceDiscovery::PrivateDnsNamespace': namespace,
  'AWS::ServiceDiscovery::PublicDnsNamespace': namespace,
  'AWS::EC2::VPCGatewayAttachment': {
    provider: () => new EC2Provider(),
    id: 'vgw-1|vpc-1',
    remove: 'DetachVpnGatewayCommand',
    read: 'DescribeVpnGatewaysCommand',
    live: 'attached',
    deleting: 'detaching',
    answer: (State) => ({ VpnGateways: [{ VpcAttachments: [{ VpcId: 'vpc-1', State }] }] }),
    gone: () => ({ VpnGateways: [{ VpcAttachments: [{ VpcId: 'vpc-1', State: 'detached' }] }] }),
    refusal: () => fault('IncorrectState'),
  },
  'AWS::EC2::Instance': {
    provider: () => new EC2Provider(),
    id: 'i-1',
    remove: 'TerminateInstancesCommand',
    read: 'DescribeInstancesCommand',
    live: 'running',
    deleting: 'shutting-down',
    answer: (Name) => ({
      Reservations: [{ Instances: [{ InstanceId: 'i-1', State: { Name } }] }],
    }),
    gone: () => ({
      Reservations: [{ Instances: [{ InstanceId: 'i-1', State: { Name: 'terminated' } }] }],
    }),
    refusal: () => fault('IncorrectInstanceState'),
  },
  'AWS::ECS::Service': {
    provider: () => new ECSProvider(),
    id: 'arn:aws:ecs:us-east-1:123456789012:service/c/s',
    remove: 'DeleteServiceCommand',
    read: 'DescribeServicesCommand',
    live: 'ACTIVE',
    deleting: 'DRAINING',
    answer: (status) => ({ services: [{ status }] }),
    gone: () => ({ services: [{ status: 'INACTIVE' }] }),
    refusal: () => fault('ServiceNotActiveException'),
    properties: { Cluster: 'c' },
  },
  'AWS::EMR::Cluster': {
    provider: () => new EMRClusterProvider(),
    id: 'j-1',
    remove: 'TerminateJobFlowsCommand',
    read: 'DescribeClusterCommand',
    live: 'WAITING',
    deleting: 'TERMINATING',
    answer: (State) => ({ Cluster: { Id: 'j-1', Status: { State } } }),
    gone: () => ({ Cluster: { Id: 'j-1', Status: { State: 'TERMINATED' } } }),
    refusal: () => fault('ValidationException'),
  },
  'AWS::AutoScaling::AutoScalingGroup': {
    provider: () => new ASGProvider(),
    id: 'asg-1',
    remove: 'DeleteAutoScalingGroupCommand',
    read: 'DescribeAutoScalingGroupsCommand',
    live: '',
    deleting: 'Delete in progress',
    answer: (Status) => ({ AutoScalingGroups: [{ AutoScalingGroupName: 'asg-1', Status }] }),
    gone: () => ({ AutoScalingGroups: [] }),
    refusal: () => fault('ResourceContentionFault'),
  },
  'AWS::LakeFormation::DataLakeSettings': {
    provider: () => new LakeFormationDataLakeSettingsProvider(),
    id: '123456789012|main',
    remove: 'PutDataLakeSettingsCommand',
    read: 'GetDataLakeSettingsCommand',
    live: 'listed',
    deleting: 'gone',
    answer: (s) => ({ DataLakeSettings: { DataLakeAdmins: s === 'listed' ? DATA_LAKE_ADMINS : [] } }),
    gone: () => ({ DataLakeSettings: { DataLakeAdmins: [] } }),
    refusal: () => fault('ConcurrentModificationException'),
    properties: { Admins: DATA_LAKE_ADMINS },
    attributes: { 'cdkd:AddedSettings': JSON.stringify({ all: { Admins: ['arn:r'] } }) },
  },
  'AWS::EFS::MountTarget': {
    provider: () => new EFSProvider(),
    id: 'fsmt-1',
    remove: 'DeleteMountTargetCommand',
    read: 'DescribeMountTargetsCommand',
    live: 'available',
    deleting: 'deleting',
    answer: (s) => ({ MountTargets: [{ MountTargetId: 'fsmt-1', LifeCycleState: s }] }),
    gone: typed(MountTargetNotFound as never),
    refusal: () => fault('BadRequest'),
  },
  'AWS::DynamoDB::GlobalTable': {
    provider: () => new DynamoDBGlobalTableProvider(),
    id: 't-1',
    remove: 'DeleteTableCommand',
    read: 'DescribeTableCommand',
    live: 'ACTIVE',
    deleting: 'DELETING',
    answer: (TableStatus) => ({ Table: { TableName: 't-1', TableStatus } }),
    gone: typed(TableNotFound as never),
    refusal: () => fault('ResourceInUseException'),
  },
};

const JOINING = Object.keys(VERDICTS).filter((type) => VERDICTS[type]!.second === 'joins');
/** Reads the state before it sends, so it has no refusal to join. */
const READS_FIRST = new Set(['AWS::EMR::Cluster']);
const BY_HELPER = JOINING.filter((type) => VERDICTS[type]!.via === 'sendDeleteOrJoin');

const CLIENTS = [
  LakeFormationClient,
  AutoScalingClient,
  DocDBClient,
  DynamoDBClient,
  EC2Client,
  ECSClient,
  EFSClient,
  ElastiCacheClient,
  EMRClient,
  FSxClient,
  LambdaClient,
  LambdaCoreClient,
  LambdaMicrovmsClient,
  LambdaWebClient,
  NeptuneClient,
  RDSClient,
  ServiceDiscoveryClient,
];

let deletes = 0;
const realSetTimeout = globalThis.setTimeout;
let reads = 0;
let respond: (command: string, input: Record<string, unknown>) => unknown;

beforeEach(() => {
  vi.stubEnv('AWS_REGION', 'us-east-1');
  vi.useFakeTimers();
  deletes = 0;
  reads = 0;
  for (const client of CLIENTS) {
    const target = client.prototype as unknown as { send: (command: never) => Promise<unknown> };
    vi.spyOn(target, 'send').mockImplementation(
      (command: { constructor: { name: string }; input: Record<string, unknown> }) =>
        Promise.resolve().then(() => respond(command.constructor.name, command.input))
    );
  }
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function answerOrThrow(value: Error | object): object {
  if (value instanceof Error) throw value;
  return value;
}

function causeNames(error: unknown): string[] {
  const names: string[] = [];
  for (let e = error; e instanceof Error; e = e.cause) names.push(e.name);
  return names;
}

async function run(
  type: string,
  expectedRegion = 'us-east-1',
  removeProtection = false,
  recordedAttributes: Record<string, unknown> | undefined = DRIVERS[type]!.attributes,
  logicalId = 'L'
): Promise<unknown> {
  const d = DRIVERS[type]!;
  let done = false;
  const result = d
    .provider()
    .delete(logicalId, d.id, type, d.properties ?? {}, {
      expectedRegion,
      ...(removeProtection && { removeProtection }),
      ...(recordedAttributes && { recordedAttributes }),
    })
    .then(
      () => undefined,
      (error: unknown) => error ?? new Error('rejected with nothing')
    )
    .finally(() => (done = true));
  for (let i = 0; i < 2000 && !done; i++) {
    await vi.advanceTimersByTimeAsync(5_000);
    // No wait needs this many steps, so it is held by real I/O, which fake time does not move.
    if (i > 100) await new Promise((resolve) => realSetTimeout(resolve, 1));
  }
  expect(done).toBe(true);
  return result;
}

/** The first delete is accepted; the first `failures` polls after it throw `failure`. */
function acceptedThenFailedRead(d: Driver, failure: () => Error, failures = 1): void {
  let after = 0;
  respond = (command) => {
    if (command === d.remove) {
      deletes++;
      if (deletes > 1) throw d.refusal();
      return d.read === 'GetOperationCommand' ? { OperationId: 'op-1' } : {};
    }
    if (command !== d.read) return {};
    reads++;
    if (deletes === 0) return d.answer(d.live);
    after++;
    if (after <= failures) throw failure();
    return after <= failures + 1 ? d.answer(d.deleting) : answerOrThrow(d.gone());
  };
}

/** Every delete is refused; reads go through `statuses`, then the resource is gone. */
function refused(d: Driver, statuses: (string | Error)[]): void {
  const queue = [...statuses];
  respond = (command) => {
    if (command === d.remove) {
      deletes++;
      throw d.refusal();
    }
    if (command !== d.read) return {};
    reads++;
    const next = queue.shift();
    if (next === undefined) return answerOrThrow(d.gone());
    if (next instanceof Error) throw next;
    return d.answer(next);
  };
}

const TRANSIENT: [string, () => Error][] = [
  ['a 503', () => fault('ServiceUnavailable', 'x', { $metadata: { httpStatusCode: 503 } })],
  ['a throttle', () => fault('ThrottlingException', 'Rate exceeded')],
  ['a dropped connection', () => fault('Error', 'read ECONNRESET', { code: 'ECONNRESET' })],
  ['a name lookup failure', () => fault('Error', 'getaddrinfo', { code: 'EAI_AGAIN' })],
];

describe('a wait after an accepted delete (go-to-k/cdkd#8947)', () => {
  it('drives every type whose wait can throw', () => {
    expect(Object.keys(DRIVERS).sort()).toEqual(Object.keys(VERDICTS).sort());
  });

  describe.each(Object.keys(DRIVERS))('%s', (type) => {
    const d = DRIVERS[type]!;

    it.each(TRANSIENT)('%s on a status read does not end the wait', async (_what, failure) => {
      acceptedThenFailedRead(d, failure);
      expect(await run(type)).toBeUndefined();
      expect(deletes).toBe(1);
    });

    it('a throttle through every status read does not send the delete of an old copy again (#9134)', async () => {
      acceptedThenFailedRead(d, TRANSIENT[1]![1], Number.POSITIVE_INFINITY);
      const error = await run(type);
      expect(deletes).toBe(1);
      // Lake Formation reads the settings first and writes only what is still to be taken out.
      if (error === undefined || type === 'AWS::LakeFormation::DataLakeSettings') return;
      const send = vi.fn(() => Promise.reject(error as Error));
      const ended = retryWhileInUse(send, () => false).catch(() => undefined);
      await vi.advanceTimersByTimeAsync(120_000);
      await ended;
      expect(send).toHaveBeenCalledTimes(1);
    });

    it('ten failed status reads in a row do not end the wait', async () => {
      acceptedThenFailedRead(d, TRANSIENT[2]![1], 10);
      expect(await run(type)).toBeUndefined();
      expect(deletes).toBe(1);
    });
  });

  it.each([
    ['AWS::EFS::MountTarget', /ECONNRESET/],
    ['AWS::Lambda::Function', /could not be read/],
  ])('%s: a wait that ends without one good read is not a success', async (type, message) => {
    acceptedThenFailedRead(DRIVERS[type]!, TRANSIENT[2]![1], Number.POSITIVE_INFINITY);
    expect(((await run(type)) as Error).message).toMatch(message);
    expect(deletes).toBe(1);
  });

  it('the replica wait of a global table reads again', async () => {
    let polls = 0;
    respond = () => {
      polls++;
      if (polls === 1) throw TRANSIENT[0]![1]();
      return { Table: { Replicas: [] } };
    };
    const wait = new DynamoDBGlobalTableProvider().waitForReplicaGone('t-1', 'eu-west-1', 'L');
    const outcome = expect(wait).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(30_000);
    await outcome;
    expect(polls).toBe(2);
  });

  // The SDK waiter polls on after any error; the Lambda wait warns and returns.
  const READ_ERROR_DOES_NOT_THROW = new Set(['AWS::EC2::Instance', 'AWS::Lambda::Function']);
  it.each(Object.keys(DRIVERS).filter((t) => !READ_ERROR_DOES_NOT_THROW.has(t)))(
    '%s: a refused status read still ends the wait',
    async (type) => {
      acceptedThenFailedRead(
        DRIVERS[type]!,
        () => fault('AccessDeniedException', 'no', { $metadata: { httpStatusCode: 403 } }),
        1000
      );
      expect(await run(type)).toBeInstanceOf(Error);
      expect(deletes).toBe(1);
    }
  );
});

describe('a refused second delete (go-to-k/cdkd#8947)', () => {
  it.each(JOINING.filter((type) => !READS_FIRST.has(type)))(
    '%s: joins the delete its status shows, sending no other',
    async (type) => {
      const d = DRIVERS[type]!;
      refused(d, [d.deleting, d.deleting]);
      expect(await run(type)).toBeUndefined();
      expect(deletes).toBe(1);
      expect(reads).toBeGreaterThan(2);
    }
  );

  it.each([...READS_FIRST])('%s: sends nothing once its state shows the delete', async (type) => {
    refused(DRIVERS[type]!, [DRIVERS[type]!.deleting, DRIVERS[type]!.deleting]);
    expect(await run(type)).toBeUndefined();
    expect(deletes).toBe(0);
  });

  it.each(BY_HELPER)('%s: fails with the refusal while its status shows no delete', async (type) => {
    const d = DRIVERS[type]!;
    refused(d, Array.from({ length: 1000 }, () => d.live));
    const error = await run(type);
    expect(error).toBeInstanceOf(Error);
    expect(causeNames(error)).toContain(d.refusal().name);
    expect(deletes).toBe(1);
  });

  it.each(BY_HELPER)('%s: fails with the refusal when its status cannot be read', async (type) => {
    const d = DRIVERS[type]!;
    refused(d, Array.from({ length: 1000 }, () => fault('AccessDeniedException', 'denied')));
    const error = await run(type);
    expect(causeNames(error)).toContain(d.refusal().name);
    expect(deletes).toBe(1);
  });

  it.each(BY_HELPER)('%s: a client in another region never joins', async (type) => {
    const d = DRIVERS[type]!;
    refused(d, [d.deleting]);
    const error = await run(type, 'eu-west-1');
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/eu-west-1/);
  });

  it.each(BY_HELPER.filter((type) => DRIVERS[type] !== namespace))(
    '%s: gone by the time its status is read is a success in the recorded region only',
    async (type) => {
      refused(DRIVERS[type]!, []);
      expect(await run(type)).toBeUndefined();
      refused(DRIVERS[type]!, []);
      expect(await run(type, 'eu-west-1')).toBeInstanceOf(Error);
    }
  );

  it.each(BY_HELPER)('%s: one transient failure of the deciding read is read again', async (type) => {
    const d = DRIVERS[type]!;
    refused(d, [fault('ThrottlingException', 'Rate exceeded') as never, d.deleting]);
    expect(await run(type)).toBeUndefined();
    expect(deletes).toBe(1);
  });

  it.each(['AWS::DocDB::DBInstance', 'AWS::Neptune::DBInstance'])(
    '%s: a refusal of another kind is not read as a delete in flight',
    async (type) => {
      const d = { ...DRIVERS[type]!, refusal: () => fault('KMSKeyNotAccessibleFault') };
      refused(d, [d.deleting]);
      expect(await run(type)).toBeInstanceOf(Error);
      expect(reads).toBe(0);
    }
  );
});

it('a joined Lambda delete is waited for without a capacity provider', async () => {
  const d = DRIVERS['AWS::Lambda::Function']!;
  const properties = d.properties;
  d.properties = {};
  try {
    refused(d, [d.deleting, d.deleting]);
    expect(await run('AWS::Lambda::Function')).toBeUndefined();
    expect(reads).toBeGreaterThan(2);
  } finally {
    d.properties = properties;
  }
});

it('a resource timeout during the status re-reads keeps the refusal', async () => {
  const type = 'AWS::DocDB::DBInstance';
  const d = DRIVERS[type]!;
  refused(d, Array.from({ length: 1000 }, () => d.live));
  let inner!: Promise<unknown>;
  const outer = withResourceDeadline(() => (inner = run(type)), {
    warnAfterMs: 1,
    timeoutMs: 1_000,
    onTimeout: () => new Error('deadline fired'),
  });
  await Promise.allSettled([outer, inner]);
  await expect(outer).rejects.toThrow('deadline fired');
  expect(causeNames(await inner)).toContain(d.refusal().name);
  expect(reads).toBe(1);
});

it.each(JOINING.filter((type) => !READS_FIRST.has(type)))(
  '%s: a delete denied or throttled costs no status read',
  async (type) => {
    const d = DRIVERS[type]!;
    for (const name of ['AccessDeniedException', 'ThrottlingException']) {
      refused(d, []);
      const answer = respond;
      respond = (command, input) => {
        if (command === d.remove) throw fault(name, 'no');
        return answer(command, input);
      };
      reads = 0;
      expect(causeNames(await run(type))).toContain(name);
      expect(reads).toBe(0);
    }
  }
);

describe('what is no proof of a delete in flight (go-to-k/cdkd#8947)', () => {
  it.each([
    ['another kind of operation', { Type: 'UPDATE_HTTP_NAMESPACE', Status: 'PENDING' }],
    ['a delete that failed', { Type: 'DELETE_NAMESPACE', Status: 'FAIL' }],
    ['a delete without a status', { Type: 'DELETE_NAMESPACE' }],
  ])('a Cloud Map refusal naming %s of the same namespace', async (_what, operation) => {
    refused(namespace, []);
    const refuse = respond;
    respond = (command, input) =>
      command === namespace.read
        ? { Operation: { ...operation, Targets: { NAMESPACE: NS } } }
        : refuse(command, input);
    expect(causeNames(await run('AWS::ServiceDiscovery::HttpNamespace'))).toContain(
      'DuplicateRequest'
    );
  });

  it.each([
    'AWS::DocDB::DBInstance',
    'AWS::Neptune::DBInstance',
    'AWS::RDS::DBInstance',
    'AWS::DocDB::DBCluster',
    'AWS::Neptune::DBCluster',
    'AWS::RDS::DBCluster',
    'AWS::ElastiCache::CacheCluster',
  ])(
    '%s: another error whose text or logical id says "not found"',
    async (type) => {
      const d = DRIVERS[type]!;
      const other = (): Error => fault('KMSKeyNotAccessibleFault', 'key not found');
      refused(d, Array.from({ length: 1000 }, other));
      expect(causeNames(await run(type))).toContain(d.refusal().name);
      deletes = 0;
      acceptedThenFailedRead(d, other, 1000);
      const failure = await run(type);
      expect(failure).toBeInstanceOf(Error);
      expect(mayReadAsAlreadyDeleted(failure)).toBe(false);
      respond = () => {
        throw fault('AccessDeniedException', 'no');
      };
      // Matches the narrower replacement needle `NotFound` only.
      const denied = await run(type, 'us-east-1', false, undefined, 'NotFoundDb');
      expect((denied as Error).message).toContain('NotFoundDb');
      expect(mayReadAsAlreadyDeleted(denied)).toBe(false);
    }
  );

  it.each(['AWS::Lambda::MicrovmImage', 'AWS::Lambda::WebFunctionEndpoint'])(
    '%s: the delete of another resource that took the name',
    async (type) => {
      const d = DRIVERS[type]!;
      const ours = new Date('2026-01-01T00:00:00.000Z');
      const attributes = { CreatedAt: ours.toISOString() };
      for (const [createdAt, joined] of [
        [ours, true],
        [new Date('2026-02-02T00:00:00.000Z'), false],
      ] as const) {
        deletes = 0;
        let after = 0;
        respond = (command) => {
          if (command === d.remove) {
            deletes++;
            throw d.refusal();
          }
          if (deletes === 0) return { state: d.live, createdAt: ours };
          if (++after > 2 && joined) return answerOrThrow(d.gone());
          return { state: d.deleting, createdAt };
        };
        const outcome = await run(type, 'us-east-1', false, attributes);
        if (joined) expect(outcome).toBeUndefined();
        else expect(causeNames(outcome)).toContain(d.refusal().name);
        expect(deletes).toBe(1);
      }
    }
  );

  it('an EMR cluster terminating as read by a client in another region', async () => {
    const d = DRIVERS['AWS::EMR::Cluster']!;
    refused(d, [d.deleting]);
    expect(((await run('AWS::EMR::Cluster', 'eu-west-1')) as Error).message).toMatch(/eu-west-1/);
  });
});

describe('a status that lags behind the delete (go-to-k/cdkd#8947)', () => {
  it.each(['AWS::DocDB::DBInstance', 'AWS::Neptune::DBInstance'])(
    '%s: is read again until it shows the delete',
    async (type) => {
      const d = DRIVERS[type]!;
      refused(d, ['available', 'available', d.deleting]);
      expect(await run(type)).toBeUndefined();
      expect(deletes).toBe(1);
    }
  );
});

describe('--remove-protection and a joined delete (go-to-k/cdkd#8947)', () => {
  it.each([
    ['joined', true, [false, true]],
    ['accepted', false, [false]],
  ])(
    'a Neptune instance whose %s delete is not confirmed: protection writes',
    async (_what, isRefused, expected) => {
      const d = DRIVERS['AWS::Neptune::DBInstance']!;
      const writes: unknown[] = [];
      let after = 0;
      respond = (command, input) => {
        if (command === 'ModifyDBInstanceCommand') writes.push(input['DeletionProtection']);
        if (command === d.remove) {
          deletes++;
          if (isRefused) throw d.refusal();
        }
        if (command !== d.read) return {};
        if (deletes > 0 && ++after > (isRefused ? 1 : 0)) throw fault('AccessDeniedException');
        const status = deletes > 0 ? d.deleting : d.live;
        return { DBInstances: [{ DBInstanceStatus: status, DeletionProtection: true }] };
      };
      expect(await run('AWS::Neptune::DBInstance', 'us-east-1', true)).toBeInstanceOf(Error);
      expect(writes).toEqual(expected);
    }
  );
});

describe('what the caller repeats (go-to-k/cdkd#8947)', () => {
  it('a 503 of a status read sends the delete again; a dropped connection does not', () => {
    const [, serverError] = TRANSIENT[0]!;
    const [, dropped] = TRANSIENT[2]!;
    expect(isRetryableTransientError(serverError(), serverError().message)).toBe(true);
    expect(isRetryableTransientError(dropped(), dropped().message)).toBe(false);
  });
});
