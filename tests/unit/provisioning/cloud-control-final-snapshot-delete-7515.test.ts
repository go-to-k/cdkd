/**
 * go-to-k/cdkd#7515 -- Cloud Control-routed records whose write-only delete
 * parameter `DeleteResource` cannot carry are deleted with the service's own
 * delete call carrying it:
 *
 * - `FinalSnapshotName` (ElastiCache serverless cache, MemoryDB cluster,
 *   Redshift Serverless namespace with `FinalSnapshotRetentionPeriod`): the
 *   final snapshot the template asks for is taken.
 * - RDS DB instance `DeleteAutomatedBackups: false` on a live read replica
 *   (the Snapshot-policy record #6047 sends to Cloud Control): its automated
 *   backups are kept. Anything else read live keeps the Cloud Control delete.
 *
 * Every case asserts the ROUTE (which client got which call); the negative
 * controls keep a record without the parameter on Cloud Control with no
 * service call at all.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

const mockCloudControlSend = vi.fn();
const mockServiceSend = vi.fn();
const clientConfigs: Array<{ service: string; config: Record<string, unknown> }> = [];
const clientDestroys: Array<ReturnType<typeof vi.fn>> = [];
let ccRegion = 'us-east-1';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: {
      send: mockCloudControlSend,
      config: { region: () => Promise.resolve(ccRegion) },
    },
  }),
}));

function fakeClient(service: string) {
  return class {
    constructor(config: Record<string, unknown>) {
      clientConfigs.push({ service, config });
      clientDestroys.push(this.destroy);
    }
    send = mockServiceSend;
    destroy = vi.fn();
  };
}
function fakeCommand(name: string) {
  const C = class {
    constructor(readonly input: unknown) {}
  };
  Object.defineProperty(C, 'name', { value: name });
  return C;
}

vi.mock('@aws-sdk/client-elasticache', () => ({
  ElastiCacheClient: fakeClient('elasticache'),
  DeleteServerlessCacheCommand: fakeCommand('DeleteServerlessCacheCommand'),
  DescribeServerlessCachesCommand: fakeCommand('DescribeServerlessCachesCommand'),
  DescribeServerlessCacheSnapshotsCommand: fakeCommand('DescribeServerlessCacheSnapshotsCommand'),
}));
vi.mock('@aws-sdk/client-memorydb', () => ({
  MemoryDBClient: fakeClient('memorydb'),
  DeleteClusterCommand: fakeCommand('DeleteClusterCommand'),
  DescribeClustersCommand: fakeCommand('DescribeClustersCommand'),
  DescribeSnapshotsCommand: fakeCommand('DescribeSnapshotsCommand'),
}));
vi.mock('@aws-sdk/client-redshift-serverless', () => ({
  RedshiftServerlessClient: fakeClient('redshift-serverless'),
  DeleteNamespaceCommand: fakeCommand('DeleteNamespaceCommand'),
  GetNamespaceCommand: fakeCommand('GetNamespaceCommand'),
  ListSnapshotsCommand: fakeCommand('ListSnapshotsCommand'),
}));
vi.mock('@aws-sdk/client-rds', () => ({
  RDSClient: fakeClient('rds'),
  DeleteDBInstanceCommand: fakeCommand('DeleteDBInstanceCommand'),
  DescribeDBInstancesCommand: fakeCommand('DescribeDBInstancesCommand'),
}));

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  getAccountInfo: () =>
    Promise.resolve({ partition: 'aws', region: 'us-east-1', accountId: '123456789012' }),
}));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => {
    const child = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      child: vi.fn(() => child),
    };
    return { child: () => child, debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  },
}));

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';

const callsOf = (send: ReturnType<typeof vi.fn>, cmdName: string) =>
  send.mock.calls.filter((c) => c[0]?.constructor?.name === cmdName);

function awsError(name: string, message = name): Error {
  const e = new Error(message);
  e.name = name;
  return e;
}

interface Case {
  type: string;
  service: string;
  deleteCmd: string;
  describeCmd: string;
  notFound: string;
  declared: Record<string, unknown>;
  expectedInput: Record<string, unknown>;
  /** A describe answer for a resource still deleting. */
  deleting: Record<string, unknown>;
}

const ID = 'my-resource';
const CASES: Case[] = [
  {
    type: 'AWS::ElastiCache::ServerlessCache',
    service: 'elasticache',
    deleteCmd: 'DeleteServerlessCacheCommand',
    describeCmd: 'DescribeServerlessCachesCommand',
    notFound: 'ServerlessCacheNotFoundFault',
    declared: { ServerlessCacheName: ID, Engine: 'valkey', FinalSnapshotName: 'final-1' },
    expectedInput: { ServerlessCacheName: ID, FinalSnapshotName: 'final-1' },
    deleting: { ServerlessCaches: [{ Status: 'deleting' }] },
  },
  {
    type: 'AWS::MemoryDB::Cluster',
    service: 'memorydb',
    deleteCmd: 'DeleteClusterCommand',
    describeCmd: 'DescribeClustersCommand',
    notFound: 'ClusterNotFoundFault',
    declared: {
      ClusterName: ID,
      FinalSnapshotName: 'final-1',
      MultiRegionClusterName: 'virxk-mr',
    },
    expectedInput: {
      ClusterName: ID,
      FinalSnapshotName: 'final-1',
      MultiRegionClusterName: 'virxk-mr',
    },
    deleting: { Clusters: [{ Status: 'deleting' }] },
  },
  {
    type: 'AWS::RedshiftServerless::Namespace',
    service: 'redshift-serverless',
    deleteCmd: 'DeleteNamespaceCommand',
    describeCmd: 'GetNamespaceCommand',
    notFound: 'ResourceNotFoundException',
    declared: {
      NamespaceName: ID,
      FinalSnapshotName: 'final-1',
      FinalSnapshotRetentionPeriod: '7',
    },
    expectedInput: {
      namespaceName: ID,
      finalSnapshotName: 'final-1',
      finalSnapshotRetentionPeriod: 7,
    },
    deleting: { namespace: { status: 'DELETING' } },
  },
];

describe('CloudControlProvider.delete: final-snapshot delete parameters (#7515)', () => {
  let provider: CloudControlProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    clientConfigs.length = 0;
    clientDestroys.length = 0;
    ccRegion = 'us-east-1';
    mockCloudControlSend.mockImplementation((cmd: { constructor: { name: string } }) => {
      const name = cmd.constructor.name;
      if (name === 'DeleteResourceCommand') {
        return Promise.resolve({ ProgressEvent: { RequestToken: 'tok-1' } });
      }
      if (name === 'GetResourceRequestStatusCommand') {
        return Promise.resolve({ ProgressEvent: { OperationStatus: 'SUCCESS' } });
      }
      return Promise.resolve({});
    });
    provider = new CloudControlProvider();
    (provider as unknown as { sleep: (ms: number) => Promise<void> }).sleep = vi.fn(() =>
      Promise.resolve()
    );
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe.each(CASES)('$type', (c) => {
    it('sends the service delete with the recorded snapshot parameters, waits until gone, never DeleteResource', async () => {
      vi.useFakeTimers();
      let describes = 0;
      mockServiceSend.mockImplementation((cmd: { constructor: { name: string } }) => {
        const name = cmd.constructor.name;
        if (name === c.describeCmd) {
          describes++;
          return describes === 1
            ? Promise.resolve(c.deleting)
            : Promise.reject(awsError(c.notFound));
        }
        return Promise.resolve({});
      });

      let settled = false;
      const pending = provider
        .delete('Res', ID, c.type, c.declared, {
          expectedRegion: 'us-east-1',
        })
        .finally(() => {
          settled = true;
        });
      // Still deleting: the delete has not returned (the record is kept).
      await vi.advanceTimersByTimeAsync(1_000);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(60_000);
      const result = await pending;

      expect(result).toBeUndefined();
      const deletes = callsOf(mockServiceSend, c.deleteCmd);
      expect(deletes).toHaveLength(1);
      expect(deletes[0]![0].input).toEqual(c.expectedInput);
      // It waited past the deleting read to the not-found one.
      expect(callsOf(mockServiceSend, c.describeCmd)).toHaveLength(2);
      expect(callsOf(mockCloudControlSend, 'DeleteResourceCommand')).toHaveLength(0);
      expect(clientConfigs.map((x) => x.service)).toEqual([c.service]);
      expect(clientConfigs[0]!.config['region']).toBe('us-east-1');
      expect(clientDestroys[0]).toHaveBeenCalledTimes(1);
    });

    it('an already-gone resource (the delete and a read both answer not-found) is success', async () => {
      mockServiceSend.mockImplementation(() => Promise.reject(awsError(c.notFound)));
      await expect(
        provider.delete('Res', ID, c.type, c.declared, { expectedRegion: 'us-east-1' })
      ).resolves.toBeUndefined();
      expect(callsOf(mockServiceSend, c.describeCmd)).toHaveLength(1);
      expect(callsOf(mockCloudControlSend, 'DeleteResourceCommand')).toHaveLength(0);
    });

    it('a delete refused with a not-found while the resource still reads live fails, never read as gone', async () => {
      // Measured: Redshift Serverless refuses a final snapshot of a namespace
      // with no workgroup as ResourceNotFoundException, the namespace AVAILABLE.
      mockServiceSend.mockImplementation((cmd: { constructor: { name: string } }) =>
        cmd.constructor.name === c.deleteCmd
          ? Promise.reject(
              awsError(c.notFound, "You can't create a snapshot because there isn't a workgroup")
            )
          : Promise.resolve(c.deleting)
      );
      await expect(
        provider.delete('Res', ID, c.type, c.declared, { expectedRegion: 'us-east-1' })
      ).rejects.toBeInstanceOf(ProvisioningError);
      expect(callsOf(mockCloudControlSend, 'DeleteResourceCommand')).toHaveLength(0);
    });

    it('a not-found thrown by the delete is never read as gone by the Cloud Control arm', async () => {
      // The read itself fails: the delete's own not-found must still fail.
      mockServiceSend.mockImplementation((cmd: { constructor: { name: string } }) =>
        cmd.constructor.name === c.deleteCmd
          ? Promise.reject(awsError('ResourceNotFoundException', 'a snapshot source was not found'))
          : Promise.reject(awsError('ThrottlingException'))
      );
      await expect(
        provider.delete('Res', ID, c.type, c.declared, { expectedRegion: 'us-east-1' })
      ).rejects.toBeInstanceOf(ProvisioningError);
    });

    it('a service refusal fails the delete (the record is kept), wrapped as a ProvisioningError', async () => {
      mockServiceSend.mockRejectedValue(awsError('InvalidStateFault', 'snapshot name in use'));
      await expect(
        provider.delete('Res', ID, c.type, c.declared, { expectedRegion: 'us-east-1' })
      ).rejects.toBeInstanceOf(ProvisioningError);
      expect(callsOf(mockCloudControlSend, 'DeleteResourceCommand')).toHaveLength(0);
      expect(clientDestroys[0]).toHaveBeenCalledTimes(1);
    });

    it('a resource back in available after its delete was accepted fails the delete (record kept)', async () => {
      vi.useFakeTimers();
      const available =
        c.service === 'redshift-serverless'
          ? { namespace: { status: 'AVAILABLE' } }
          : c.service === 'memorydb'
            ? { Clusters: [{ Status: 'available' }] }
            : { ServerlessCaches: [{ Status: 'available' }] };
      let describes = 0;
      mockServiceSend.mockImplementation((cmd: { constructor: { name: string } }) => {
        if (cmd.constructor.name !== c.describeCmd) return Promise.resolve({});
        describes++;
        return Promise.resolve(describes === 1 ? c.deleting : available);
      });
      const pending = provider
        .delete('Res', ID, c.type, c.declared, { expectedRegion: 'us-east-1' })
        .then(
          () => 'resolved',
          (error: unknown) => error
        );
      await vi.advanceTimersByTimeAsync(60_000);
      const outcome = await pending;
      expect(outcome).toBeInstanceOf(ProvisioningError);
      expect(String((outcome as Error).message)).toMatch(/AWS did not delete it/);
      expect(callsOf(mockCloudControlSend, 'DeleteResourceCommand')).toHaveLength(0);
    });

    it.each([
      ['masked', '***'],
      ['a secret reference', '{{resolve:secretsmanager:s}}'],
    ])('a %s FinalSnapshotName is refused before any call, never deleted without the snapshot', async (_l, name) => {
      await expect(
        provider.delete('Res', ID, c.type, { ...c.declared, FinalSnapshotName: name }, {
          expectedRegion: 'us-east-1',
        })
      ).rejects.toThrow(/cannot name the final snapshot/);
      expect(mockServiceSend).not.toHaveBeenCalled();
      expect(callsOf(mockCloudControlSend, 'DeleteResourceCommand')).toHaveLength(0);
    });

    it.each([
      ['absent', {}],
      ['blank', { FinalSnapshotName: ' ' }],
      ['an unresolved intrinsic', { FinalSnapshotName: { Ref: 'P' } }],
    ])('a record with FinalSnapshotName %s keeps the Cloud Control delete and makes no service call', async (_l, extra) => {
      const { FinalSnapshotName: _drop, ...rest } = c.declared;
      await provider.delete('Res', ID, c.type, { ...rest, ...extra }, {
        expectedRegion: 'us-east-1',
      });
      expect(callsOf(mockCloudControlSend, 'DeleteResourceCommand')).toHaveLength(1);
      expect(mockServiceSend).not.toHaveBeenCalled();
      expect(clientConfigs).toHaveLength(0);
    });
  });

  it('a Redshift Serverless namespace without a retention period sends the name alone', async () => {
    mockServiceSend.mockImplementation((cmd: { constructor: { name: string } }) =>
      cmd.constructor.name === 'GetNamespaceCommand'
        ? Promise.reject(awsError('ResourceNotFoundException'))
        : Promise.resolve({})
    );
    await provider.delete(
      'Res',
      ID,
      'AWS::RedshiftServerless::Namespace',
      { NamespaceName: ID, FinalSnapshotName: 'final-1' },
      { expectedRegion: 'us-east-1' }
    );
    expect(callsOf(mockServiceSend, 'DeleteNamespaceCommand')[0]![0].input).toEqual({
      namespaceName: ID,
      finalSnapshotName: 'final-1',
    });
  });

  it.each([['abc'], [7.5], [true]])(
    'a Redshift Serverless retention period AWS cannot take (%s) is not sent',
    async (retention) => {
      mockServiceSend.mockImplementation((cmd: { constructor: { name: string } }) =>
        cmd.constructor.name === 'GetNamespaceCommand'
          ? Promise.reject(awsError('ResourceNotFoundException'))
          : Promise.resolve({})
      );
      await provider.delete(
        'Res',
        ID,
        'AWS::RedshiftServerless::Namespace',
        { NamespaceName: ID, FinalSnapshotName: 'final-1', FinalSnapshotRetentionPeriod: retention },
        { expectedRegion: 'us-east-1' }
      );
      expect(callsOf(mockServiceSend, 'DeleteNamespaceCommand')[0]![0].input).toEqual({
        namespaceName: ID,
        finalSnapshotName: 'final-1',
      });
    }
  );

  it('a MemoryDB cluster outside a multi-Region cluster sends no MultiRegionClusterName', async () => {
    mockServiceSend.mockImplementation((cmd: { constructor: { name: string } }) =>
      cmd.constructor.name === 'DescribeClustersCommand'
        ? Promise.resolve({ Clusters: [] })
        : Promise.resolve({})
    );
    await provider.delete(
      'Res',
      ID,
      'AWS::MemoryDB::Cluster',
      { ClusterName: ID, FinalSnapshotName: 'final-1' },
      { expectedRegion: 'us-east-1' }
    );
    expect(callsOf(mockServiceSend, 'DeleteClusterCommand')[0]![0].input).toEqual({
      ClusterName: ID,
      FinalSnapshotName: 'final-1',
    });
  });
});

describe('CloudControlProvider.delete: RDS DB instance DeleteAutomatedBackups false (#7515)', () => {
  const TYPE = 'AWS::RDS::DBInstance';
  const DB = 'my-replica';
  let provider: CloudControlProvider;
  /** What DescribeDBInstances answers before the delete. */
  let live: Record<string, unknown> | Error;
  let deleted: boolean;

  beforeEach(() => {
    vi.clearAllMocks();
    clientConfigs.length = 0;
    clientDestroys.length = 0;
    deleted = false;
    ccRegion = 'us-east-1';
    live = { DBInstanceIdentifier: DB, ReadReplicaSourceDBInstanceIdentifier: 'src' };
    mockServiceSend.mockImplementation((cmd: { constructor: { name: string } }) => {
      const name = cmd.constructor.name;
      if (name === 'DescribeDBInstancesCommand') {
        if (deleted) return Promise.reject(awsError('DBInstanceNotFoundFault'));
        return live instanceof Error
          ? Promise.reject(live)
          : Promise.resolve({ DBInstances: [live] });
      }
      if (name === 'DeleteDBInstanceCommand') deleted = true;
      return Promise.resolve({});
    });
    mockCloudControlSend.mockImplementation((cmd: { constructor: { name: string } }) => {
      const name = cmd.constructor.name;
      if (name === 'DeleteResourceCommand') {
        return Promise.resolve({ ProgressEvent: { RequestToken: 'tok-1' } });
      }
      if (name === 'GetResourceRequestStatusCommand') {
        return Promise.resolve({ ProgressEvent: { OperationStatus: 'SUCCESS' } });
      }
      return Promise.resolve({});
    });
    provider = new CloudControlProvider();
    (provider as unknown as { sleep: (ms: number) => Promise<void> }).sleep = vi.fn(() =>
      Promise.resolve()
    );
  });

  // The Snapshot-policy record #6047 lets reach Cloud Control's delete.
  const snapshotPolicy = { expectedRegion: 'us-east-1', deletionPolicy: 'Snapshot' } as const;

  it.each([
    ['of an instance', { ReadReplicaSourceDBInstanceIdentifier: 'src' }],
    ['of a cluster', { ReadReplicaSourceDBClusterIdentifier: 'src-cluster' }],
  ])(
    'a live read replica %s is deleted with RDS DeleteDBInstance keeping its automated backups, never DeleteResource',
    async (_l, source) => {
      live = { DBInstanceIdentifier: DB, ...source };
      for (const value of [false, 'false']) {
        deleted = false;
        mockServiceSend.mockClear();
        mockCloudControlSend.mockClear();
        await expect(
          provider.delete('Replica', DB, TYPE, { DeleteAutomatedBackups: value }, snapshotPolicy)
        ).resolves.toBeUndefined();
        const deletes = callsOf(mockServiceSend, 'DeleteDBInstanceCommand');
        expect(deletes).toHaveLength(1);
        expect(deletes[0]![0].input).toEqual({
          DBInstanceIdentifier: DB,
          SkipFinalSnapshot: true,
          DeleteAutomatedBackups: false,
        });
        expect(callsOf(mockCloudControlSend, 'DeleteResourceCommand')).toHaveLength(0);
      }
    }
  );

  it.each([
    ['a standalone instance (the handler takes its final snapshot)', { DBInstanceIdentifier: DB }],
    [
      'a cluster member (no automated backups of its own)',
      { DBInstanceIdentifier: DB, DBClusterIdentifier: 'c1' },
    ],
    [
      'a replica in a cluster',
      { DBInstanceIdentifier: DB, ReadReplicaSourceDBInstanceIdentifier: 'src', DBClusterIdentifier: 'c1' },
    ],
  ])('%s keeps the Cloud Control delete: one read, no RDS delete', async (_l, instance) => {
    live = instance;
    await provider.delete('Replica', DB, TYPE, { DeleteAutomatedBackups: false }, snapshotPolicy);
    expect(callsOf(mockServiceSend, 'DescribeDBInstancesCommand')).toHaveLength(1);
    expect(callsOf(mockServiceSend, 'DeleteDBInstanceCommand')).toHaveLength(0);
    expect(callsOf(mockCloudControlSend, 'DeleteResourceCommand')).toHaveLength(1);
  });

  it('an instance already gone keeps the Cloud Control delete (its region-checked not-found arm)', async () => {
    live = awsError('DBInstanceNotFoundFault');
    await provider.delete('Replica', DB, TYPE, { DeleteAutomatedBackups: false }, snapshotPolicy);
    expect(callsOf(mockServiceSend, 'DeleteDBInstanceCommand')).toHaveLength(0);
    expect(callsOf(mockCloudControlSend, 'DeleteResourceCommand')).toHaveLength(1);
  });

  it('pins the RDS client to the Cloud Control client region and releases it', async () => {
    ccRegion = 'eu-west-1';
    await provider.delete('Replica', DB, TYPE, { DeleteAutomatedBackups: false }, {
      expectedRegion: 'eu-west-1',
      deletionPolicy: 'Snapshot',
    });
    expect(clientConfigs.map((x) => x.config['region'])).toEqual(['eu-west-1']);
    expect(clientDestroys[0]).toHaveBeenCalledTimes(1);
  });

  it('a DeleteDBInstance not-found while the replica still reads live fails, never read as gone', async () => {
    mockServiceSend.mockImplementation((cmd: { constructor: { name: string } }) =>
      cmd.constructor.name === 'DeleteDBInstanceCommand'
        ? Promise.reject(awsError('DBInstanceNotFoundFault', 'source not found'))
        : Promise.resolve({ DBInstances: [live] })
    );
    await expect(
      provider.delete('Replica', DB, TYPE, { DeleteAutomatedBackups: false }, snapshotPolicy)
    ).rejects.toBeInstanceOf(ProvisioningError);
    expect(callsOf(mockCloudControlSend, 'DeleteResourceCommand')).toHaveLength(0);
  });

  it('an unreadable instance fails the delete before any delete call', async () => {
    live = awsError('AccessDenied', 'not authorized to perform rds:DescribeDBInstances');
    await expect(
      provider.delete('Replica', DB, TYPE, { DeleteAutomatedBackups: false }, snapshotPolicy)
    ).rejects.toBeInstanceOf(ProvisioningError);
    expect(callsOf(mockServiceSend, 'DeleteDBInstanceCommand')).toHaveLength(0);
    expect(callsOf(mockCloudControlSend, 'DeleteResourceCommand')).toHaveLength(0);
  });

  it.each([
    ['absent', {}],
    ['true (the AWS default)', { DeleteAutomatedBackups: true }],
  ])('a record with DeleteAutomatedBackups %s makes no RDS call', async (_l, props) => {
    await provider.delete('Replica', DB, TYPE, props, snapshotPolicy);
    expect(mockServiceSend).not.toHaveBeenCalled();
    expect(callsOf(mockCloudControlSend, 'DeleteResourceCommand')).toHaveLength(1);
  });
});
