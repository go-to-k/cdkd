/**
 * go-to-k/cdkd#8925: a delete that addresses a resource by a name the user chose compares the
 * AWS-assigned value the create recorded before its first write. Every case drives the provider
 * the registry returns; the value shapes were read from real resources.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const log = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('../../../src/utils/logger.js', () => {
  const child = { ...log, child: () => child };
  return { getLogger: () => child };
});

import { DBClusterNotFoundFault as DocDbGone, DocDBClient } from '@aws-sdk/client-docdb';
import { DBClusterNotFoundFault as NeptuneGone, NeptuneClient } from '@aws-sdk/client-neptune';
import { NotFoundException as TableGone, S3TablesClient } from '@aws-sdk/client-s3tables';
import { NotFoundException as VectorGone, S3VectorsClient } from '@aws-sdk/client-s3vectors';
import { DBProxyEndpointNotFoundFault, DBProxyNotFoundFault, RDSClient } from '@aws-sdk/client-rds';
import { NotFoundException as PipeGone, PipesClient } from '@aws-sdk/client-pipes';
import { GameLiftClient, NotFoundException as GroupGone } from '@aws-sdk/client-gamelift';
import {
  FraudDetectorClient,
  ResourceNotFoundException as DetectorGone,
} from '@aws-sdk/client-frauddetector';
import {
  LambdaMicrovmsClient,
  ResourceNotFoundException as ImageGone,
} from '@aws-sdk/client-lambda-microvms';
import {
  LambdaWebClient,
  ResourceNotFoundException as EndpointGone,
} from '@aws-sdk/client-lambda-web';
import {
  ResourceNotFoundException as ScheduleGone,
  SchedulerClient,
} from '@aws-sdk/client-scheduler';
import {
  DELETE_IDENTITY_ATTRIBUTES,
  SURVIVOR_IDENTITY_ATTRIBUTES,
  attributesAfterUpdate,
  isSameIdentityValue,
  replaceDeadIdentity,
} from '../../../src/deployment/recorded-identity-attributes.js';
import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import { EXPRESS_WRITER_RESOURCE_ID_KEY } from '../../../src/provisioning/providers/rds/express-writer.js';
import { SDK_PHYSICAL_ID_CLASSES } from '../../../src/deployment/physical-id-classes.js';
import {
  RecordedIdentityError,
  RecordedIdentityMismatchError,
} from '../../../src/provisioning/recorded-identity.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import { loadProviderRegistries } from '../_provider-registries.js';

const { realAws } = loadProviderRegistries();
const ACCT = 'us-east-1:123456789012';
const TABLE_BUCKET = `arn:aws:s3tables:${ACCT}:bucket/tb`;
const IMAGE = `arn:aws:lambda:${ACCT}:microvm-image:img`;
const ENDPOINT = `arn:aws:lambda:${ACCT}:web-function/web/endpoint/prod`;
const gone = { $metadata: {}, message: 'gone' };

interface Case {
  type: string;
  client: { prototype: { send: unknown } };
  physicalId: string;
  properties?: Record<string, unknown>;
  read: string;
  del: string;
  mine: string;
  other: string;
  answer: (id: string) => unknown;
  gone: () => Error;
}

const CASES: Case[] = [
  {
    type: 'AWS::DocDB::DBCluster',
    client: DocDBClient,
    physicalId: 'c1',
    read: 'DescribeDBClustersCommand',
    del: 'DeleteDBClusterCommand',
    mine: 'cluster-EGNBJ4MLIM5GXCB7W5VMCGLX3U',
    other: 'cluster-GFEVPBC6Y6JIFL32XZYDKR6344',
    answer: (id) => ({ DBClusters: [{ DBClusterIdentifier: 'c1', DbClusterResourceId: id }] }),
    gone: () => new DocDbGone(gone),
  },
  {
    type: 'AWS::Neptune::DBCluster',
    client: NeptuneClient,
    physicalId: 'c1',
    read: 'DescribeDBClustersCommand',
    del: 'DeleteDBClusterCommand',
    mine: 'cluster-EGNBJ4MLIM5GXCB7W5VMCGLX3U',
    other: 'cluster-GFEVPBC6Y6JIFL32XZYDKR6344',
    answer: (id) => ({ DBClusters: [{ DBClusterIdentifier: 'c1', DbClusterResourceId: id }] }),
    gone: () => new NeptuneGone(gone),
  },
  {
    type: 'AWS::S3Tables::Table',
    client: S3TablesClient,
    physicalId: `${TABLE_BUCKET}|ns1|t1`,
    read: 'GetTableCommand',
    del: 'DeleteTableCommand',
    mine: `${TABLE_BUCKET}/table/f199bc8b-e966-4a89-bae3-fa1127a45e88`,
    other: `${TABLE_BUCKET}/table/0c5d2a70-1111-4a89-bae3-fa1127a45e88`,
    answer: (id) => ({ tableARN: id, namespace: ['ns1'], name: 't1' }),
    gone: () => new TableGone(gone),
  },
  {
    type: 'AWS::S3Vectors::VectorBucket',
    client: S3VectorsClient,
    physicalId: 'vb',
    read: 'GetVectorBucketCommand',
    del: 'DeleteVectorBucketCommand',
    mine: '2026-12-22T18:15:15Z',
    other: '2026-12-22T18:19:15Z',
    answer: (id) => ({ vectorBucket: { vectorBucketName: 'vb', creationTime: new Date(id) } }),
    gone: () => new VectorGone(gone),
  },
  {
    type: 'AWS::RDS::DBProxy',
    client: RDSClient,
    physicalId: 'px',
    read: 'DescribeDBProxiesCommand',
    del: 'DeleteDBProxyCommand',
    mine: `arn:aws:rds:${ACCT}:db-proxy:prx-0123456789abcdef0`,
    other: `arn:aws:rds:${ACCT}:db-proxy:prx-0fedcba9876543210`,
    answer: (id) => ({ DBProxies: [{ DBProxyName: 'px', DBProxyArn: id }] }),
    gone: () => new DBProxyNotFoundFault(gone),
  },
  {
    type: 'AWS::RDS::DBProxyEndpoint',
    client: RDSClient,
    physicalId: 'ep',
    read: 'DescribeDBProxyEndpointsCommand',
    del: 'DeleteDBProxyEndpointCommand',
    mine: `arn:aws:rds:${ACCT}:db-proxy-endpoint:prx-endpoint-0123456789abcdef0`,
    other: `arn:aws:rds:${ACCT}:db-proxy-endpoint:prx-endpoint-0fedcba9876543210`,
    answer: (id) => ({
      DBProxyEndpoints: [{ DBProxyEndpointName: 'ep', DBProxyEndpointArn: id }],
    }),
    gone: () => new DBProxyEndpointNotFoundFault(gone),
  },
  {
    type: 'AWS::FraudDetector::Detector',
    client: FraudDetectorClient,
    physicalId: `arn:aws:frauddetector:${ACCT}:detector/d`,
    read: 'GetDetectorsCommand',
    del: 'DeleteDetectorCommand',
    mine: '2026-12-22T18:15:15.123Z',
    other: '2026-12-22T18:19:15.456Z',
    answer: (id) => ({
      detectors: [
        { detectorId: 'd', arn: `arn:aws:frauddetector:${ACCT}:detector/d`, createdTime: id },
      ],
    }),
    gone: () => new DetectorGone(gone),
  },
  {
    type: 'AWS::GameLift::GameServerGroup',
    client: GameLiftClient,
    physicalId: `arn:aws:gamelift:${ACCT}:gameservergroup/g`,
    read: 'DescribeGameServerGroupCommand',
    del: 'DeleteGameServerGroupCommand',
    mine: `arn:aws:autoscaling:${ACCT}:autoScalingGroup:f199bc8b-e966-4a89-bae3-fa1127a45e88:autoScalingGroupName/g`,
    other: `arn:aws:autoscaling:${ACCT}:autoScalingGroup:0c5d2a70-1111-4a89-bae3-fa1127a45e88:autoScalingGroupName/g`,
    answer: (id) => ({ GameServerGroup: { Status: 'ACTIVE', AutoScalingGroupArn: id } }),
    gone: () => new GroupGone(gone),
  },
  {
    type: 'AWS::Pipes::Pipe',
    client: PipesClient,
    physicalId: 'pipe',
    read: 'DescribePipeCommand',
    del: 'DeletePipeCommand',
    mine: '2026-12-22T18:15:17.000Z',
    other: '2026-12-22T18:19:17.000Z',
    answer: (id) => ({ Name: 'pipe', CreationTime: new Date(id) }),
    gone: () => new PipeGone(gone),
  },
  {
    type: 'AWS::Lambda::MicrovmImage',
    client: LambdaMicrovmsClient,
    physicalId: IMAGE,
    read: 'GetMicrovmImageCommand',
    del: 'DeleteMicrovmImageCommand',
    mine: '2026-12-22T18:18:07.413Z',
    other: '2026-12-22T18:28:07.413Z',
    answer: (id) => ({ imageArn: IMAGE, state: 'CREATED', createdAt: new Date(id) }),
    gone: () => new ImageGone(gone),
  },
  {
    type: 'AWS::Lambda::WebFunctionEndpoint',
    client: LambdaWebClient,
    physicalId: ENDPOINT,
    read: 'GetWebFunctionEndpointCommand',
    del: 'DeleteWebFunctionEndpointCommand',
    mine: '2026-12-22T18:18:19.721Z',
    other: '2026-12-22T18:28:19.721Z',
    answer: (id) => ({ endpointArn: ENDPOINT, state: 'Active', createdAt: new Date(id) }),
    gone: () => new EndpointGone(gone),
  },
  {
    type: 'AWS::Scheduler::Schedule',
    client: SchedulerClient,
    physicalId: 'sched',
    read: 'GetScheduleCommand',
    del: 'DeleteScheduleCommand',
    mine: '2026-12-22T18:15:26.470Z',
    other: '2026-12-22T18:19:26.470Z',
    answer: (id) => ({ Name: 'sched', CreationDate: new Date(id) }),
    gone: () => new ScheduleGone({ ...gone, Message: 'gone' }),
  },
];

let sent: string[];
/** Each read takes the next answer; the last one stays. A delete makes the resource gone. */
function answer(c: Case, reads: Array<string | Error>): void {
  let at = 0;
  let deleted = false;
  vi.spyOn(c.client.prototype as { send: (command: object) => Promise<unknown> }, 'send').mockImplementation(
    async (command: object) => {
      const name = command.constructor.name;
      sent.push(name);
      if (name === c.del) {
        deleted = true;
        return {};
      }
      if (name !== c.read) return {};
      if (deleted) throw c.gone();
      const next = reads[Math.min(at++, reads.length - 1)]!;
      if (next instanceof Error) throw next;
      return c.answer(next);
    }
  );
}

async function run(
  c: Case,
  recorded: Record<string, unknown> | undefined,
  extra: { removeProtection?: boolean } = {}
): Promise<unknown> {
  const provider = realAws.getProvider(c.type) as ResourceProvider;
  let done = false;
  const result = provider
    .delete('Res', c.physicalId, c.type, c.properties ?? {}, {
      expectedRegion: 'us-east-1',
      ...extra,
      ...(recorded && { recordedAttributes: recorded }),
    })
    .then(
      () => undefined,
      (error: unknown) => error
    )
    .finally(() => {
      done = true;
    });
  while (!done) await vi.advanceTimersByTimeAsync(1000);
  return result;
}

beforeEach(() => {
  sent = [];
  log.warn.mockClear();
  vi.stubEnv('AWS_REGION', 'us-east-1');
  vi.useFakeTimers({ toFake: ['setTimeout'] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe.each(CASES)('$type is deleted by name only when it is the recorded one', (c) => {
  const key = DELETE_IDENTITY_ATTRIBUTES[c.type]!;
  const writes = (): string[] => sent.filter((name) => name !== c.read);

  it('deletes the recorded one', async () => {
    answer(c, [c.mine]);
    expect(await run(c, { [key]: c.mine })).toBeUndefined();
    expect(sent.indexOf(c.read)).toBeLessThan(sent.indexOf(c.del));
    expect(sent).toContain(c.del);
  });

  it('refuses another one under the name, read twice, before any write', async () => {
    answer(c, [c.other]);
    const error = await run(c, { [key]: c.mine });
    expect(error).toBeInstanceOf(RecordedIdentityMismatchError);
    expect((error as Error).message).toContain(key);
    expect(writes()).toEqual([]);
    expect(sent.slice(0, 2)).toEqual([c.read, c.read]);
  });

  it('deletes it when only the first read was stale', async () => {
    answer(c, [c.other, c.mine]);
    expect(await run(c, { [key]: c.mine })).toBeUndefined();
    expect(sent).toContain(c.del);
  });

  it('refuses when the read is denied, naming the permission', async () => {
    answer(c, [Object.assign(new Error('denied'), { name: 'AccessDeniedException' })]);
    const error = await run(c, { [key]: c.mine });
    expect(error).toBeInstanceOf(RecordedIdentityError);
    expect((error as Error).message).toMatch(/\b(?:rds|frauddetector|s3tables|s3vectors|pipes|lambda|gamelift|scheduler):/);
    expect(writes()).toEqual([]);
  });

  it('sends no delete when the read fails for another reason', async () => {
    answer(c, [Object.assign(new Error('boom'), { name: 'InternalFailure' })]);
    expect(await run(c, { [key]: c.mine })).toBeInstanceOf(Error);
    expect(writes()).toEqual([]);
  });

  it('takes a resource that is gone as deleted', async () => {
    answer(c, [c.gone()]);
    expect(await run(c, { [key]: c.mine })).toBeUndefined();
  });

  it('deletes by name when the record holds no value', async () => {
    answer(c, [c.other]);
    expect(await run(c, {})).toBeUndefined();
    expect(sent).toContain(c.del);
  });
});

it.each(['AWS::DocDB::DBCluster', 'AWS::Neptune::DBCluster'])(
  '%s: protection an earlier attempt turned off is not turned on for another cluster, and said',
  async (type) => {
    const c = CASES.find((each) => each.type === type)!;
    answer(c, [c.other]);
    const flip = { flippedOffByThisRun: true, deleteAccepted: false };
    const provider = realAws.getProvider(type) as unknown as {
      deleteDBClusterOnce: (...args: unknown[]) => Promise<void>;
    };
    const context = { expectedRegion: 'us-east-1', recordedAttributes: { ClusterResourceId: c.mine } };
    let error: unknown;
    let done = false;
    void provider
      .deleteDBClusterOnce('Res', c.physicalId, type, ...(type.includes('DocDB') ? [{}] : []), context, flip)
      .catch((e: unknown) => (error = e))
      .finally(() => (done = true));
    while (!done) await vi.advanceTimersByTimeAsync(1000);
    expect(error).toBeInstanceOf(RecordedIdentityMismatchError);
    expect(flip.flippedOffByThisRun).toBe(false);
    expect(log.warn.mock.calls.flat().join()).toContain('did not turn it back on');
    expect(sent).toEqual([c.read, c.read]);
  }
);

const clusters = (id: string) => ({
  DBClusters: [{ DBClusterIdentifier: 'c1', DbClusterResourceId: id, DeletionProtection: true, Status: 'available' }],
});
const RDS_CLUSTER: Case = {
  ...CASES.find((c) => c.type === 'AWS::DocDB::DBCluster')!,
  type: 'AWS::RDS::DBCluster',
  client: RDSClient,
};
const RDS_INSTANCE: Case = {
  ...RDS_CLUSTER,
  type: 'AWS::RDS::DBInstance',
  read: 'DescribeDBInstancesCommand',
  del: 'DeleteDBInstanceCommand',
  answer: (id) => ({
    DBInstances: [{ DBInstanceIdentifier: 'c1', DbiResourceId: id, DeletionProtection: true, DBInstanceStatus: 'available' }],
  }),
};
it.each([
  ['ClusterResourceId', { ...CASES.find((c) => c.type === 'AWS::DocDB::DBCluster')!, answer: clusters }],
  ['ClusterResourceId', { ...CASES.find((c) => c.type === 'AWS::Neptune::DBCluster')!, answer: clusters }],
  ['DBClusterResourceId', { ...RDS_CLUSTER, answer: clusters }],
  ['DbiResourceId', RDS_INSTANCE],
] as Array<[string, Case]>)(
  'another one that takes the name after the protection flip is not deleted (%s, $type)',
  async (key, c) => {
    answer(c, [c.mine, c.other]);
    const error = await run(c, { [key]: c.mine }, { removeProtection: true });
    expect(error).toBeInstanceOf(RecordedIdentityMismatchError);
    expect(sent).not.toContain(c.del);
    expect(sent.filter((name) => name.startsWith('Modify'))).toHaveLength(1);
  }
);

/** Commands other than the read and the delete of `c`. */
function answerOthers(c: Case, others: (name: string) => unknown): void {
  const send = vi.mocked(c.client.prototype.send as (command: object) => Promise<unknown>);
  const respond = send.getMockImplementation()!;
  send.mockImplementation(async (command: object) => {
    const name = command.constructor.name;
    if (name === c.read || name === c.del) return respond.call(undefined as never, command);
    sent.push(name);
    return others(name) ?? {};
  });
}

it.each([
  ['ClusterResourceId', { ...CASES.find((c) => c.type === 'AWS::DocDB::DBCluster')!, answer: clusters }],
  ['ClusterResourceId', { ...CASES.find((c) => c.type === 'AWS::Neptune::DBCluster')!, answer: clusters }],
  ['DBClusterResourceId', { ...RDS_CLUSTER, answer: clusters }],
  ['DbiResourceId', RDS_INSTANCE],
] as Array<[string, Case]>)(
  'another one that takes the name while a protection flip waits keeps its protection (%s, $type)',
  async (key, c) => {
    answer(c, [c.mine, c.other]);
    answerOthers(c, () => {
      const kind = c === RDS_INSTANCE ? 'Instance' : 'Cluster';
      throw Object.assign(new Error(`${kind} is not in available state`), {
        name: `InvalidDB${kind}StateFault`,
      });
    });
    const error = await run(c, { [key]: c.mine }, { removeProtection: true });
    expect(error).toBeInstanceOf(RecordedIdentityMismatchError);
    expect(sent.filter((name) => name === c.read).length).toBeLessThanOrEqual(4);
    expect(sent).not.toContain(c.del);
    expect(sent.filter((name) => name.startsWith('Modify'))).toHaveLength(1);
  }
);

it('a stale read after the refusal during a flip does not let the delete go on', async () => {
  const c = RDS_INSTANCE;
  // First read, status read, both compares before the re-send, then the old id again.
  answer(c, [c.mine, c.mine, c.other, c.other, c.mine]);
  answerOthers(c, () => {
    throw Object.assign(new Error('Instance is not in available state'), { name: 'InvalidDBInstanceStateFault' });
  });
  expect(await run(c, { DbiResourceId: c.mine }, { removeProtection: true })).toBeInstanceOf(
    RecordedIdentityMismatchError
  );
  expect(sent).not.toContain(c.del);
});

it('a timeout during the compare after the flip sends no express writer delete', async () => {
  const c: Case = {
    ...RDS_CLUSTER,
    properties: { WithExpressConfiguration: true },
    answer: (id) => ({
      DBClusters: [
        { DBClusterIdentifier: 'c1', DbClusterResourceId: id, DeletionProtection: true, DBClusterMembers: [{ DBInstanceIdentifier: 'c1-instance-1' }] },
      ],
    }),
  };
  answer(c, [c.mine]);
  await runPastDeadline(c, c.read, 2, { DBClusterResourceId: c.mine }, { removeProtection: true });
  expect(sent.filter((name) => name.startsWith('Delete'))).toEqual([]);
});

/** Run the delete under a 3 s deadline while the `nth` answer to `read` takes 4 s. */
async function runPastDeadline(
  c: Case,
  read: string,
  nth: number,
  recorded: Record<string, unknown> | undefined,
  extra: { removeProtection?: boolean } = {}
): Promise<void> {
  const send = vi.mocked(c.client.prototype.send as (command: object) => Promise<unknown>);
  const respond = send.getMockImplementation()!;
  let reads = 0;
  send.mockImplementation(async (command: object) => {
    if (command.constructor.name === read && ++reads === nth) await new Promise((resolve) => setTimeout(resolve, 4_000));
    return respond.call(undefined as never, command);
  });
  let done = false;
  void withResourceDeadline(
    () => run(c, recorded, extra).finally(() => (done = true)),
    { warnAfterMs: 1_000, timeoutMs: 3_000, onTimeout: () => new Error('timed out') }
  ).catch(() => undefined);
  while (!done) await vi.advanceTimersByTimeAsync(100);
  expect(reads).toBeGreaterThanOrEqual(nth);
}

it('a timeout during the express writer read sends no delete', async () => {
  const c: Case = {
    ...RDS_CLUSTER,
    properties: { WithExpressConfiguration: true },
    answer: (id) => ({
      DBClusters: [
        { DBClusterIdentifier: 'c1', DbClusterResourceId: id, DBClusterMembers: [{ DBInstanceIdentifier: 'c1-instance-1' }] },
      ],
    }),
  };
  answer(c, [c.mine]);
  answerOthers(c, () => ({
    DBInstances: [{ DBInstanceIdentifier: 'c1-instance-1', DBClusterIdentifier: 'c1', DbiResourceId: 'db-WRITER' }],
  }));
  await runPastDeadline(c, 'DescribeDBInstancesCommand', 1, {
    DBClusterResourceId: c.mine,
    [EXPRESS_WRITER_RESOURCE_ID_KEY]: 'db-WRITER',
  });
  expect(sent.filter((name) => name.startsWith('Delete'))).toEqual([]);
});

const unprotected = (c: Case): Case => ({
  ...c,
  answer: (id) => ({
    DBClusters: [{ DBClusterIdentifier: 'c1', DbClusterResourceId: id, DeletionProtection: false, Status: 'available' }],
    DBInstances: [{ DBInstanceIdentifier: 'c1', DbiResourceId: id, DeletionProtection: false, DBInstanceStatus: 'available' }],
  }),
});
it.each(
  [
    CASES.find((c) => c.type === 'AWS::DocDB::DBCluster')!,
    CASES.find((c) => c.type === 'AWS::Neptune::DBCluster')!,
    RDS_CLUSTER,
    RDS_INSTANCE,
    { ...RDS_INSTANCE, type: 'AWS::Neptune::DBInstance', client: NeptuneClient },
  ].map(unprotected)
)('a timeout during the protection read of a record without an identity sends no delete ($type)', async (c) => {
  answer(c, [c.mine]);
  await runPastDeadline(c, c.read, 1, undefined, { removeProtection: true });
  expect(sent).not.toContain(c.del);
});

it.each([
  ['AWS-made members, none a writer cdkd recorded', { DBClusterMembers: [] }],
  ['the writer is gone when it is deleted', { DBClusterMembers: [{ DBInstanceIdentifier: 'c1-instance-1' }] }],
])('an express cluster is compared again after the writer check (%s)', async (_what, extra) => {
  const c: Case = {
    ...RDS_CLUSTER,
    properties: { WithExpressConfiguration: true },
    answer: (id) => ({ DBClusters: [{ DBClusterIdentifier: 'c1', DbClusterResourceId: id, ...extra }] }),
  };
  answer(c, [c.mine, c.other]);
  answerOthers(c, () => {
    throw Object.assign(new Error('gone'), { name: 'DBInstanceNotFoundFault' });
  });
  expect(await run(c, { DBClusterResourceId: c.mine })).toBeInstanceOf(RecordedIdentityMismatchError);
  expect(sent).not.toContain(c.del);
});

it('the express writer of another cluster that took the name after the flip is not deleted', async () => {
  const c: Case = {
    ...RDS_CLUSTER,
    properties: { WithExpressConfiguration: true },
    answer: (id) => ({
      DBClusters: [
        { DBClusterIdentifier: 'c1', DbClusterResourceId: id, DeletionProtection: true, DBClusterMembers: [{ DBInstanceIdentifier: 'c1-instance-1' }] },
      ],
    }),
  };
  answer(c, [c.mine, c.other]);
  const error = await run(c, { DBClusterResourceId: c.mine }, { removeProtection: true });
  expect(error).toBeInstanceOf(RecordedIdentityMismatchError);
  expect(sent.filter((name) => name.startsWith('Delete'))).toEqual([]);
});

it.each([
  ['ClusterResourceId', { ...CASES.find((c) => c.type === 'AWS::DocDB::DBCluster')!, answer: clusters }],
  ['ClusterResourceId', { ...CASES.find((c) => c.type === 'AWS::Neptune::DBCluster')!, answer: clusters }],
  ['DBClusterResourceId', { ...RDS_CLUSTER, answer: clusters }],
  ['DbiResourceId', RDS_INSTANCE],
] as Array<[string, Case]>)(
  'another one that takes the name while a protection flip fails is not deleted (%s, $type)',
  async (key, c) => {
    answer(c, [c.mine, c.other]);
    answerOthers(c, () => {
      throw Object.assign(new Error('boom'), { name: 'InternalFailure' });
    });
    const error = await run(c, { [key]: c.mine }, { removeProtection: true });
    expect(error).toBeInstanceOf(RecordedIdentityMismatchError);
    expect(sent).not.toContain(c.del);
  }
);

describe.each([
  ['ClusterResourceId', CASES.find((c) => c.type === 'AWS::DocDB::DBCluster')!],
  ['DBClusterResourceId', RDS_CLUSTER],
] as Array<[string, Case]>)('a global cluster member (%s)', (key, base) => {
  const arn = `arn:aws:rds:${ACCT}:cluster:c1`;
  const c: Case = {
    ...base,
    properties: { GlobalClusterIdentifier: 'g1' },
    answer: (id) => ({
      DBClusters: [{ DBClusterIdentifier: 'c1', DBClusterArn: arn, DbClusterResourceId: id, Status: 'available' }],
    }),
  };

  it('is compared again after the check for its membership', async () => {
    answer(c, [c.mine, c.mine, c.other]);
    expect(await run(c, { [key]: c.mine })).toBeInstanceOf(RecordedIdentityMismatchError);
    expect(sent).not.toContain(c.del);
    expect(log.warn.mock.calls.flat().join()).not.toContain('detached');
  });

  it('is not detached when another one took the name since the first read', async () => {
    answer(c, [c.mine, c.other]);
    answerOthers(c, () => ({
      GlobalClusters: [{ GlobalClusterMembers: [{ DBClusterArn: arn, IsWriter: true }] }],
    }));
    expect(await run(c, { [key]: c.mine })).toBeInstanceOf(RecordedIdentityMismatchError);
    expect(sent.filter((name) => /^(?:Remove|Delete)/.test(name))).toEqual([]);
  });

  it('says that it was detached when the delete is refused after it', async () => {
    let member = true;
    answer(c, [c.mine, c.mine, c.mine, c.mine, c.other]);
    answerOthers(c, (name) => {
      if (name === 'RemoveFromGlobalClusterCommand') member = false;
      return { GlobalClusters: [{ GlobalClusterMembers: member ? [{ DBClusterArn: arn, IsWriter: true }] : [] }] };
    });
    expect(await run(c, { [key]: c.mine })).toBeInstanceOf(RecordedIdentityMismatchError);
    expect(sent).not.toContain(c.del);
    expect(log.warn.mock.calls.flat().join()).toContain('already detached it from its global cluster');
  });
});

it('a timeout between the two reads of another cluster turns no protection on by name', async () => {
  const c = { ...CASES.find(({ type }) => type === 'AWS::DocDB::DBCluster')!, answer: clusters };
  answer(c, [c.mine, c.other]);
  let error: unknown;
  let done = false;
  const provider = realAws.getProvider(c.type) as ResourceProvider;
  void withResourceDeadline(
    async () => {
      error = await provider
        .delete('Res', c.physicalId, c.type, {}, {
          expectedRegion: 'us-east-1',
          removeProtection: true,
          recordedAttributes: { ClusterResourceId: c.mine },
        })
        .catch((e: unknown) => e);
      done = true;
    },
    { warnAfterMs: 1_000, timeoutMs: 3_000, onTimeout: () => new Error('timed out') }
  ).catch(() => undefined);
  while (!done) await vi.advanceTimersByTimeAsync(1000);
  expect(error).toBeInstanceOf(RecordedIdentityError);
  expect(sent.filter((name) => name.startsWith('Modify'))).toHaveLength(1);
  expect(sent).not.toContain(c.del);
  expect(log.warn.mock.calls.flat().join()).toContain('did not turn it back on');
});

it('a vector bucket that takes the name before the second try is not deleted', async () => {
  const c = CASES.find(({ type }) => type === 'AWS::S3Vectors::VectorBucket')!;
  answer(c, [c.mine, c.other]);
  const send = vi.mocked(S3VectorsClient.prototype.send as (command: object) => Promise<unknown>);
  const respond = send.getMockImplementation()!;
  send.mockImplementation(async (command: object) => {
    if (command.constructor.name === 'ListIndexesCommand') return { indexes: [] };
    if (command.constructor.name !== c.del) return respond.call(undefined as never, command);
    sent.push(c.del);
    throw Object.assign(new Error('not empty'), { name: 'ConflictException' });
  });
  expect(await run(c, { CreationTime: c.mine })).toBeInstanceOf(RecordedIdentityMismatchError);
  expect(sent.filter((name) => name === c.del)).toHaveLength(1);
});

it('joins the delete of a game server group that lost its Auto Scaling group', async () => {
  const c = CASES.find(({ type }) => type === 'AWS::GameLift::GameServerGroup')!;
  answer({ ...c, answer: () => ({ GameServerGroup: { Status: 'DELETING' } }) }, [c.mine, c.mine, c.gone()]);
  expect(await run(c, { AutoScalingGroupArn: c.mine })).toBeUndefined();
  expect(sent).not.toContain(c.del);
});

it('sends the recorded forced delete to a group whose safe delete still waits', async () => {
  const c = CASES.find(({ type }) => type === 'AWS::GameLift::GameServerGroup')!;
  answer({ ...c, answer: (id) => ({ GameServerGroup: { Status: 'DELETE_SCHEDULED', AutoScalingGroupArn: id } }) }, [c.mine]);
  expect(await run({ ...c, properties: { DeleteOption: 'FORCE_DELETE' } }, { AutoScalingGroupArn: c.mine })).toBeUndefined();
  expect(sent).toContain(c.del);
});

describe('the compared value', () => {
  it('is the same instant in any printing, and never another second', () => {
    expect(isSameIdentityValue('2026-12-22T18:15:17.000Z', '2026-12-22T18:15:17Z')).toBe(true);
    expect(isSameIdentityValue('2026-12-22T18:18:07.413Z', '2026-12-22T18:18:07Z')).toBe(true);
    expect(isSameIdentityValue('2026-12-22T18:18:07.413Z', '2026-12-22T18:18:07.413+00:00')).toBe(true);
    expect(isSameIdentityValue('2026-12-22T18:18:07Z', '2026-12-22T18:18:08Z')).toBe(false);
    expect(isSameIdentityValue('2026-12-22T18:18:19.721Z', '2026-12-22T18:18:19.721808Z')).toBe(true);
    expect(isSameIdentityValue('2026-12-22T18:15:26.900Z', '2026-12-22T18:15:27.100Z')).toBe(false);
    expect(isSameIdentityValue('AROA1', 'AROA2')).toBe(false);
    expect(isSameIdentityValue('2026', '2026-01-01T00:00:00Z')).toBe(false);
  });

  it('outlives an update that prints it differently, without a warning', () => {
    const warn = vi.fn();
    const kept = attributesAfterUpdate(
      'AWS::Pipes::Pipe',
      { CreationTime: '2026-12-22T18:15:17.000Z' },
      { attributes: { CreationTime: '2026-12-22T18:15:17Z', CurrentState: 'STOPPED' } },
      warn
    );
    expect(kept).toEqual({ CreationTime: '2026-12-22T18:15:17.000Z', CurrentState: 'STOPPED' });
    expect(warn).not.toHaveBeenCalled();
  });

  it('is dropped, not replaced by the journaled token, when a new copy was made', () => {
    const old = { CreationTime: '2026-12-22T18:15:17.000Z' };
    expect(replaceDeadIdentity('AWS::Pipes::Pipe', { ...old }, old, 'arn:p@1798000000')).toEqual({});
  });
});

/** Types cdkd deletes by an id the user chose, with why none has a row. */
const NO_ROW: Record<string, string> = Object.fromEntries(
  (
    [
      ['its ARN is built from its name, and create records no other AWS-assigned value', ['AWS::AppSync::DataSource', 'AWS::AppSync::Resolver', 'AWS::CloudTrail::Trail', 'AWS::CloudWatch::Alarm', 'AWS::CodeBuild::Project', 'AWS::DocDB::DBSubnetGroup', 'AWS::ECS::Cluster', 'AWS::ECS::Service', 'AWS::ElastiCache::SubnetGroup', 'AWS::Events::Archive', 'AWS::Events::EventBus', 'AWS::Events::Rule', 'AWS::Glue::Connection', 'AWS::Glue::Crawler', 'AWS::Glue::Database', 'AWS::Glue::Job', 'AWS::Glue::SecurityConfiguration', 'AWS::Glue::Table', 'AWS::Glue::Trigger', 'AWS::Glue::Workflow', 'AWS::KMS::Alias', 'AWS::Kinesis::Stream', 'AWS::KinesisFirehose::DeliveryStream', 'AWS::Lambda::Function', 'AWS::Logs::DeliveryDestination', 'AWS::Logs::DeliverySource', 'AWS::Neptune::DBSubnetGroup', 'AWS::RDS::DBSubnetGroup', 'AWS::S3::Bucket', 'AWS::S3Express::DirectoryBucket', 'AWS::S3Tables::Namespace', 'AWS::S3Tables::TableBucket', 'AWS::SNS::Topic', 'AWS::SQS::Queue', 'AWS::SSM::Document', 'AWS::SSM::Parameter']],
      ['create records no resource id of the instance; its cluster, which holds the data, has a row', ['AWS::DocDB::DBInstance', 'AWS::Neptune::DBInstance']],
      ['create records no AWS-assigned value of the cluster', ['AWS::ElastiCache::CacheCluster']],
      ["part of its parent: the id holds the parent's own id", ['AWS::ApiGateway::Method', 'AWS::ApiGateway::Stage', 'AWS::ApiGatewayV2::Stage', 'AWS::EC2::NetworkAclEntry', 'AWS::EC2::Route', 'AWS::EC2::VPCGatewayAttachment', 'AWS::EC2::VPNGatewayRoutePropagation', 'AWS::Lambda::EventInvokeConfig', 'AWS::Lambda::Permission', 'AWS::Route53::RecordSet', 'AWS::Route53::RecordSetGroup', 'AWS::AppSync::GraphQLSchema', 'AWS::EC2::SecurityGroupIngress']],
      ['a setting of another resource, not an object of its own', ['AWS::ApiGateway::Account', 'AWS::ElasticLoadBalancingV2::ListenerCertificate', 'AWS::IAM::Policy', 'AWS::IAM::UserToGroupAddition', 'AWS::S3::BucketPolicy', 'AWS::SNS::TopicPolicy', 'AWS::SQS::QueuePolicy', 'AWS::Budgets::Budget']],
      [
        'its AnomalyDetectorId is built from the metric: one made again for it gets the same id',
        ['AWS::CloudWatch::AnomalyDetector'],
      ],
      [
        'holds no data; an update puts a missing alarm again, so its own AlarmArn can change',
        ['AWS::Lightsail::Alarm'],
      ],
      [
        "holds no data; Fn::GetAtt serves FunctionUrl, so keeping the recorded one would give a consumer a dead host (FunctionArn is the function's)",
        ['AWS::Lambda::Url'],
      ],
      ['its provider compares the recorded RepositoryId before the delete; its ARN is built from its name', ['AWS::CodeCommit::Repository']],
      ['its provider compares the recorded group ARN, which holds a UUID', ['AWS::AutoScaling::AutoScalingGroup']],
      ["cdkd's own nested stack: no AWS stack, so StackId, ParentId, RootId, ChangeSetId, CreationTime and LastUpdateTime are cdkd's", ['AWS::CloudFormation::Stack']],
      ["cdkd's own object: nothing exists at AWS", ['AWS::CloudFormation::WaitCondition', 'AWS::CloudFormation::WaitConditionHandle']],
    ] as Array<[string, string[]]>
  ).flatMap(([reason, types]) => types.map((type) => [type, reason]))
);

describe('every type deleted by a user-chosen id', () => {
  it('has a row or a written reason, and never both', () => {
    const missing: string[] = [];
    for (const [type, idClass] of SDK_PHYSICAL_ID_CLASSES) {
      if (idClass === 'minted') continue;
      const guarded = Object.hasOwn(DELETE_IDENTITY_ATTRIBUTES, type);
      if (guarded === Object.hasOwn(NO_ROW, type)) missing.push(type);
    }
    expect(missing).toEqual([]);
    const known = new Set(SDK_PHYSICAL_ID_CLASSES.map(([type]) => type));
    expect(Object.keys(NO_ROW).filter((type) => !known.has(type))).toEqual([]);
  });

  // recorded-identity-cc-types-8926.test.ts covers the types only Cloud Control handles.
  it('every row of a type with a provider, outside the rollback table, has a case above', () => {
    const sdkTypes = new Set(SDK_PHYSICAL_ID_CLASSES.map(([type]) => type));
    const added = Object.keys(DELETE_IDENTITY_ATTRIBUTES).filter(
      (type) => !Object.hasOwn(SURVIVOR_IDENTITY_ATTRIBUTES, type) && sdkTypes.has(type)
    );
    const cased = CASES.map((c) => c.type);
    expect(added.filter((type) => !cased.includes(type))).toEqual([]);
  });

  it('a reason names each id or time the CloudFormation schema says AWS assigns', () => {
    const unnamed: string[] = [];
    for (const [type, reason] of Object.entries(NO_ROW)) {
      const file = join(__dirname, '../../fixtures/cfn-schemas', `${type.replace(/::/g, '-')}.json`);
      const schema = JSON.parse(readFileSync(file, 'utf8')) as { readOnlyProperties?: string[] };
      for (const path of schema.readOnlyProperties ?? []) {
        const name = path.replace('/properties/', '');
        if (/(?:[a-z]Id|Time|Date|CreatedAt|Token)$/.test(name) && !reason.includes(name)) {
          unnamed.push(`${type}.${name}`);
        }
        // Some ARNs and URLs hold a part AWS assigns.
        if (/(?:Arn|ARN|Url|URL)$/.test(name) && !reason.includes(name) && !reason.includes('ARN')) {
          unnamed.push(`${type}.${name}`);
        }
      }
    }
    expect(unnamed).toEqual([]);
  });
});
