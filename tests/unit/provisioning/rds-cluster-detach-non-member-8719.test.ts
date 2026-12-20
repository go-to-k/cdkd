/**
 * go-to-k/cdkd#8719: a DBCluster whose record still names a global cluster
 * that no longer lists it (detached outside cdkd, or by a Cloud Control update
 * that failed after its detach) is not detached again. RDS refuses that
 * `RemoveFromGlobalCluster` as `InvalidParameterValue`, which failed every
 * destroy of the stack. Both callers of the detach are driven: the delete and
 * the SDK update removing `GlobalClusterIdentifier`.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const rdsSend = vi.hoisted(() => vi.fn());

vi.mock('@aws-sdk/client-rds', async () => {
  const actual = await vi.importActual('@aws-sdk/client-rds');
  return {
    ...actual,
    RDSClient: vi.fn(() => ({
      send: rdsSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

vi.mock('../../../src/utils/logger.js', () => {
  const child = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
  };
  return {
    getLogger: () => ({
      child: () => child,
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

import { RDSProvider } from '../../../src/provisioning/providers/rds-provider.js';

const CLUSTER = 'AWS::RDS::DBCluster';
const ARN = 'arn:aws:rds:us-east-1:000000000000:cluster:db-1';
const OTHER = 'arn:aws:rds:us-east-1:000000000000:cluster:db-2';
const GLOBAL = 'my-global';

/**
 * The cluster is `available`; the global cluster lists `members`. A detach
 * RDS would refuse (the cluster is no member) answers `InvalidParameterValue`,
 * as measured in #8719.
 */
function script(
  members: ReadonlyArray<{ DBClusterArn: string; IsWriter: boolean }>,
  /** Cluster status per DescribeDBClusters, the last one repeating. */
  statuses: readonly string[] = ['available']
): void {
  let deleted = false;
  const queue = [...statuses];
  let status = queue[0]!;
  rdsSend.mockImplementation((cmd: { constructor: { name: string } }) => {
    const name = cmd.constructor.name;
    if (name === 'DescribeDBClustersCommand') {
      if (deleted) return Promise.reject(gone());
      status = queue.length > 1 ? queue.shift()! : queue[0]!;
      return Promise.resolve({
        DBClusters: [
          {
            DBClusterIdentifier: 'db-1',
            DBClusterArn: ARN,
            Status: status,
            DeletionProtection: false,
          },
        ],
      });
    }
    if (name === 'DescribeGlobalClustersCommand') {
      return Promise.resolve({
        GlobalClusters: [{ GlobalClusterIdentifier: GLOBAL, GlobalClusterMembers: members }],
      });
    }
    if (name === 'RemoveFromGlobalClusterCommand') {
      return Promise.reject(
        Object.assign(new Error('The specified cluster is not a member of the global cluster'), {
          name: 'InvalidParameterValue',
        })
      );
    }
    if ((name === 'DeleteDBClusterCommand' || name === 'ModifyDBClusterCommand') && status !== 'available') {
      return Promise.reject(
        Object.assign(new Error(`DBCluster db-1 is in ${status} state`), {
          name: 'InvalidDBClusterStateFault',
        })
      );
    }
    if (name === 'DeleteDBClusterCommand') deleted = true;
    if (name === 'DeleteDBClusterCommand' || name === 'ModifyDBClusterCommand') {
      return Promise.resolve({ DBCluster: { DBClusterIdentifier: 'db-1', DBClusterArn: ARN } });
    }
    return Promise.resolve({});
  });
}

function gone(): Error {
  return Object.assign(new Error('DBCluster db-1 not found.'), { name: 'DBClusterNotFoundFault' });
}

function sent(name: string): number {
  return rdsSend.mock.calls.filter((c) => String(c[0].constructor.name) === name).length;
}

describe('RDS DBCluster detach skips a cluster its global cluster does not list (go-to-k/cdkd#8719)', () => {
  let provider: RDSProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    rdsSend.mockReset();
    provider = new RDSProvider();
    vi.spyOn(
      provider as unknown as { sleep: (ms: number) => Promise<void> },
      'sleep'
    ).mockResolvedValue(undefined);
  });

  for (const [label, members] of [
    ['an empty global cluster', []],
    ['a global cluster holding another cluster', [{ DBClusterArn: OTHER, IsWriter: true }]],
  ] as const) {
    it(`deletes a recorded member of ${label} without a detach`, async () => {
      script(members);
      await provider.delete('Db', 'db-1', CLUSTER, { GlobalClusterIdentifier: GLOBAL });

      expect(sent('RemoveFromGlobalClusterCommand')).toBe(0);
      expect(sent('DeleteDBClusterCommand')).toBe(1);
    });
  }

  it('waits out the modifying an earlier, interrupted detach left before the delete', async () => {
    script([], ['modifying', 'modifying', 'modifying', 'available']);
    await provider.delete('Db', 'db-1', CLUSTER, { GlobalClusterIdentifier: GLOBAL });

    expect(sent('RemoveFromGlobalClusterCommand')).toBe(0);
    expect(sent('DescribeDBClustersCommand')).toBeGreaterThanOrEqual(4);
    expect(sent('DeleteDBClusterCommand')).toBe(1);
  });

  it('still detaches a listed member before its delete', async () => {
    let detached = false;
    let deleted = false;
    rdsSend.mockImplementation((cmd: { constructor: { name: string } }) => {
      const name = cmd.constructor.name;
      if (name === 'DeleteDBClusterCommand') deleted = true;
      if (name === 'DescribeDBClustersCommand') {
        if (deleted) return Promise.reject(gone());
        return Promise.resolve({
          DBClusters: [{ DBClusterArn: ARN, Status: 'available', DeletionProtection: false }],
        });
      }
      if (name === 'DescribeGlobalClustersCommand') {
        const listed = detached ? [] : [{ DBClusterArn: ARN, IsWriter: true }];
        return Promise.resolve({ GlobalClusters: [{ GlobalClusterMembers: listed }] });
      }
      if (name === 'RemoveFromGlobalClusterCommand') {
        detached = true;
        return Promise.resolve({});
      }
      return Promise.resolve({});
    });
    await provider.delete('Db', 'db-1', CLUSTER, { GlobalClusterIdentifier: GLOBAL });

    expect(sent('RemoveFromGlobalClusterCommand')).toBe(1);
    expect(sent('DeleteDBClusterCommand')).toBe(1);
  });

  it('an update removing GlobalClusterIdentifier of a cluster already detached sends no detach', async () => {
    script([]);
    await provider.update(
      'Db',
      'db-1',
      CLUSTER,
      { Engine: 'aurora-postgresql', BackupRetentionPeriod: 2 },
      { Engine: 'aurora-postgresql', BackupRetentionPeriod: 1, GlobalClusterIdentifier: GLOBAL }
    );

    expect(sent('RemoveFromGlobalClusterCommand')).toBe(0);
    expect(sent('ModifyDBClusterCommand')).toBe(1);
  });
});
