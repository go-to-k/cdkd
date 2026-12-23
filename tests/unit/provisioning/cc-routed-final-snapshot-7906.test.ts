import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

/**
 * go-to-k/cdkd#7906: a Cloud Control-routed atomic final-snapshot type under a
 * `Snapshot` policy (explicit, or CloudFormation's absent default for an RDS
 * cluster or standalone instance) is no longer refused when its SDK provider
 * can take the snapshot. The shared call-site helper
 * (`ccRoutedFinalSnapshotIdentifier`) builds the identifier, and
 * `CloudControlProvider.delete` hands the delete to the RDS / Neptune provider,
 * which sends it as the atomic final-snapshot parameter with the record's
 * `DeleteAutomatedBackups` (#7515), never `DeleteResource` (whose handler
 * would take an untagged snapshot of its own, #3993).
 *
 * The population check walks EVERY atomic type × every live instance shape
 * and asserts the one invariant the policy promises: a delete either takes a
 * final snapshot, is refused before anything is sent, or (an RDS read replica
 * or cluster member only, #6047) goes to `DeleteResource`, whose handler
 * takes none of either.
 */

const awsSend = vi.hoisted(() => vi.fn());
const clientRegions = vi.hoisted(() => [] as Array<string | undefined>);
const cloudControlSend = vi.hoisted(() => vi.fn());
const describeLive = vi.hoisted(() => vi.fn());

function fakeClientModule(path: string, clientName: string) {
  return async () => {
    const actual = await vi.importActual<Record<string, unknown>>(path);
    return {
      ...actual,
      [clientName]: vi.fn((config: { region?: string }) => {
        clientRegions.push(config.region);
        return {
          send: awsSend,
          destroy: vi.fn(),
          config: { region: () => Promise.resolve(config.region ?? 'us-east-1') },
        };
      }),
    };
  };
}
vi.mock('@aws-sdk/client-rds', fakeClientModule('@aws-sdk/client-rds', 'RDSClient'));
vi.mock('@aws-sdk/client-neptune', fakeClientModule('@aws-sdk/client-neptune', 'NeptuneClient'));
vi.mock(
  '@aws-sdk/client-elasticache',
  fakeClientModule('@aws-sdk/client-elasticache', 'ElastiCacheClient')
);
vi.mock('@aws-sdk/client-docdb', fakeClientModule('@aws-sdk/client-docdb', 'DocDBClient'));

vi.mock('../../../src/provisioning/providers/rds/read-replica.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/provisioning/providers/rds/read-replica.js')>();
  return { ...actual, describeDBInstanceInRegion: describeLive };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: {
      send: cloudControlSend,
      config: { region: () => Promise.resolve('eu-west-1') },
    },
    ec2: { send: vi.fn(), config: { region: () => Promise.resolve('eu-west-1') } },
  }),
}));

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
    getLogger: () => ({ child: () => child, debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  };
});

import {
  ATOMIC_FINAL_SNAPSHOT_TYPES,
  CC_ROUTED_SDK_SNAPSHOT_TYPES,
  ccRoutedFinalSnapshotIdentifier,
  finalSnapshotMechanism,
} from '../../../src/provisioning/final-snapshot.js';
import {
  SDK_DELETE_FAMILIES,
  SNAPSHOT_SDK_DELETE_FAMILIES,
} from '../../../src/provisioning/cloud-control/delete-guards.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { prepareCreateFirstFinalSnapshot } from '../../../src/deployment/deploy-engine/replacement/delete-context.js';
import type { ReplacementDeps } from '../../../src/deployment/deploy-engine/replacement/run-state.js';
import { prepareCreateRollbackFinalSnapshot } from '../../../src/deployment/rollback-executor/names.js';
import type { RollbackExecutorContext } from '../../../src/deployment/rollback-executor/types.js';
import { snapshotNote } from '../../../src/cli/commands/rollback/render.js';
import { planItemWillBeRefused } from '../../../src/cli/commands/rollback/preview.js';

const REGION = 'eu-west-1';

/**
 * The SDK delete command, the final-snapshot members it must carry, and its
 * post-delete wait's not-found answer, per type.
 */
const RDS_SNAPSHOT = (id: string) => ({ SkipFinalSnapshot: false, FinalDBSnapshotIdentifier: id });
const SDK_DELETE: Record<
  string,
  { del: string; describe: string; fault: string; snapshot: (id: string) => Record<string, unknown> }
> = {
  'AWS::RDS::DBInstance': {
    del: 'DeleteDBInstanceCommand',
    describe: 'DescribeDBInstancesCommand',
    fault: 'DBInstanceNotFoundFault',
    snapshot: RDS_SNAPSHOT,
  },
  'AWS::RDS::DBCluster': {
    del: 'DeleteDBClusterCommand',
    describe: 'DescribeDBClustersCommand',
    fault: 'DBClusterNotFoundFault',
    snapshot: RDS_SNAPSHOT,
  },
  'AWS::Neptune::DBCluster': {
    del: 'DeleteDBClusterCommand',
    describe: 'DescribeDBClustersCommand',
    fault: 'DBClusterNotFoundFault',
    snapshot: RDS_SNAPSHOT,
  },
  // go-to-k/cdkd#7915: ElastiCache's DeleteCacheCluster names it FinalSnapshotIdentifier.
  'AWS::ElastiCache::CacheCluster': {
    del: 'DeleteCacheClusterCommand',
    describe: 'DescribeCacheClustersCommand',
    fault: 'CacheClusterNotFoundFault',
    snapshot: (id) => ({ CacheClusterId: 'db-1', FinalSnapshotIdentifier: id }),
  },
  // go-to-k/cdkd#8543: DocumentDB's DeleteDBCluster takes the RDS-shaped members.
  'AWS::DocDB::DBCluster': {
    del: 'DeleteDBClusterCommand',
    describe: 'DescribeDBClustersCommand',
    fault: 'DBClusterNotFoundFault',
    snapshot: RDS_SNAPSHOT,
  },
};

function sent(name: string): Array<Record<string, unknown>> {
  return awsSend.mock.calls
    .filter((c) => (c[0] as { constructor: { name: string } }).constructor.name === name)
    .map((c) => (c[0] as { input: Record<string, unknown> }).input);
}

function logger() {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

beforeEach(() => {
  vi.clearAllMocks();
  awsSend.mockReset();
  cloudControlSend.mockReset();
  describeLive.mockReset();
  clientRegions.length = 0;
  describeLive.mockResolvedValue({ DBInstanceIdentifier: 'db-1' });
  // Every post-delete wait reads the resource as gone at once.
  awsSend.mockImplementation((cmd: { constructor: { name: string } }) => {
    const name = cmd.constructor.name;
    const match = Object.values(SDK_DELETE).find((c) => c.describe === name);
    if (match) return Promise.reject(Object.assign(new Error('gone'), { name: match.fault }));
    return Promise.resolve({});
  });
});

describe('the hand-off set', () => {
  it('is exactly the Cloud Control delete hand-off families, all atomic types', () => {
    expect([...CC_ROUTED_SDK_SNAPSHOT_TYPES].sort()).toEqual(
      [...SDK_DELETE_FAMILIES.keys(), ...SNAPSHOT_SDK_DELETE_FAMILIES.keys()].sort()
    );
    // Disjoint: a type in both would take the Delete-policy hand-off too.
    for (const type of SNAPSHOT_SDK_DELETE_FAMILIES.keys()) {
      expect(SDK_DELETE_FAMILIES.has(type), type).toBe(false);
    }
    for (const type of CC_ROUTED_SDK_SNAPSHOT_TYPES) {
      expect(ATOMIC_FINAL_SNAPSHOT_TYPES.has(type)).toBe(true);
      expect(SDK_DELETE[type], type).toBeDefined();
    }
  });
});

describe('CloudControlProvider.delete with a finalSnapshotIdentifier', () => {
  it.each(Object.entries(SDK_DELETE))(
    '%s: ONE SDK delete with the final snapshot and the recorded DeleteAutomatedBackups, no Cloud Control call',
    async (type, { del, snapshot }) => {
      const result = await new CloudControlProvider().delete(
        'Db',
        'db-1',
        type,
        { DeleteAutomatedBackups: false },
        {
          expectedRegion: REGION,
          deletionPolicy: 'Snapshot',
          finalSnapshotIdentifier: 'db-1-final-20261209-000000',
        }
      );
      expect(result).toBeUndefined();
      const inputs = sent(del);
      expect(inputs).toHaveLength(1);
      expect(inputs[0]).toMatchObject(snapshot('db-1-final-20261209-000000'));
      // RDS forwards the record's DeleteAutomatedBackups (#3993, #7515);
      // Neptune's DeleteDBCluster has no such member.
      if (type.startsWith('AWS::RDS::')) {
        expect(inputs[0]).toMatchObject({ DeleteAutomatedBackups: false });
      }
      expect(cloudControlSend).not.toHaveBeenCalled();
      // The delegate is pinned to the Cloud Control client's region.
      expect(clientRegions).toContain(REGION);
    }
  );

  it.each([
    ['an RDS cluster recording an unresolved GlobalClusterIdentifier', 'AWS::RDS::DBCluster', { GlobalClusterIdentifier: { Ref: 'G' } }],
    ['a Neptune cluster in a global cluster', 'AWS::Neptune::DBCluster', { GlobalClusterIdentifier: 'g1' }],
    ['a DocDB cluster recording an unresolved GlobalClusterIdentifier', 'AWS::DocDB::DBCluster', { GlobalClusterIdentifier: { Ref: 'G' } }],
  ])('%s: fails closed before any AWS call', async (_label, type, properties) => {
    await expect(
      new CloudControlProvider().delete('Db', 'db-1', type, properties, {
        expectedRegion: REGION,
        deletionPolicy: 'Snapshot',
        finalSnapshotIdentifier: 'db-1-final-20261209-000000',
      })
    ).rejects.toThrow(/requires a final snapshot/);
    expect(awsSend).not.toHaveBeenCalled();
    expect(cloudControlSend).not.toHaveBeenCalled();
  });
});

describe('go-to-k/cdkd#7915, #8543: a Cloud Control-routed cache or DocDB cluster leaves Cloud Control ONLY for the snapshot', () => {
  it.each([
    ['DeletionPolicy: Delete', 'AWS::ElastiCache::CacheCluster', { deletionPolicy: 'Delete' as const }],
    ['--skip-final-snapshot', 'AWS::ElastiCache::CacheCluster', { deletionPolicy: 'Snapshot' as const, skipFinalSnapshot: true }],
    ['DeletionPolicy: Delete', 'AWS::DocDB::DBCluster', { deletionPolicy: 'Delete' as const }],
    ['--skip-final-snapshot', 'AWS::DocDB::DBCluster', { deletionPolicy: 'Snapshot' as const, skipFinalSnapshot: true }],
  ])('%s, %s: DeleteResource, no SDK delete (its handler takes no snapshot)', async (_l, type, ctx) => {
    cloudControlSend.mockImplementation((cmd: { constructor: { name: string } }) =>
      cmd.constructor.name === 'DeleteResourceCommand'
        ? Promise.resolve({ ProgressEvent: { RequestToken: 't', OperationStatus: 'SUCCESS' } })
        : Promise.resolve({ ProgressEvent: { OperationStatus: 'SUCCESS' } })
    );
    await new CloudControlProvider().delete('Cache', 'db-1', type, {}, {
      expectedRegion: REGION,
      ...ctx,
    });
    expect(
      cloudControlSend.mock.calls.some(
        (c) => (c[0] as { constructor: { name: string } }).constructor.name === 'DeleteResourceCommand'
      )
    ).toBe(true);
    expect(sent(SDK_DELETE[type]!.del)).toHaveLength(0);
  });
});

describe('go-to-k/cdkd#8543: a DocDB final-snapshot hand-off checks the region first', () => {
  it('a record of another region than the Cloud Control client: refused, no SDK delete', async () => {
    await expect(
      new CloudControlProvider().delete('Db', 'db-1', 'AWS::DocDB::DBCluster', {}, {
        expectedRegion: 'us-west-2',
        deletionPolicy: 'Snapshot',
        finalSnapshotIdentifier: 'db-1-final-20261217-000000',
      })
    ).rejects.toThrow(/us-west-2/);
    expect(sent('DeleteDBClusterCommand')).toHaveLength(0);
  });
});

describe('go-to-k/cdkd#8543: --remove-protection hands a protected type to its SDK provider', () => {
  const PROTECTED = [
    'AWS::DocDB::DBCluster',
    'AWS::Neptune::DBInstance',
    'AWS::Cognito::UserPool',
    'AWS::ElasticLoadBalancingV2::LoadBalancer',
  ];

  function arrange() {
    const sdkDelete = vi.fn().mockResolvedValue(undefined);
    const provider = new CloudControlProvider();
    const delegateFor = vi
      .spyOn(provider, 'sdkDeleteDelegateInCcRegion')
      .mockResolvedValue({ delete: sdkDelete } as never);
    cloudControlSend.mockImplementation((cmd: { constructor: { name: string } }) =>
      cmd.constructor.name === 'DeleteResourceCommand'
        ? Promise.resolve({ ProgressEvent: { RequestToken: 't', OperationStatus: 'SUCCESS' } })
        : Promise.resolve({ ProgressEvent: { OperationStatus: 'SUCCESS' } })
    );
    const deleteResourceSent = () =>
      cloudControlSend.mock.calls.some(
        (c) => (c[0] as { constructor: { name: string } }).constructor.name === 'DeleteResourceCommand'
      );
    return { provider, sdkDelete, delegateFor, deleteResourceSent };
  }

  it.each(PROTECTED)('%s: the SDK provider deletes it, no DeleteResource', async (type) => {
    const { provider, sdkDelete, delegateFor, deleteResourceSent } = arrange();
    await provider.delete('R', 'r-1', type, {}, {
      expectedRegion: REGION,
      deletionPolicy: 'Delete',
      removeProtection: true,
    });
    expect(delegateFor).toHaveBeenCalledWith(type, 'R', 'r-1');
    expect(sdkDelete).toHaveBeenCalledTimes(1);
    expect(sdkDelete.mock.calls[0]![4]).toMatchObject({ removeProtection: true });
    expect(deleteResourceSent()).toBe(false);
  });

  it.each(PROTECTED)('%s without --remove-protection stays on DeleteResource', async (type) => {
    const { provider, sdkDelete, deleteResourceSent } = arrange();
    await provider.delete('R', 'r-1', type, {}, { expectedRegion: REGION, deletionPolicy: 'Delete' });
    expect(sdkDelete).not.toHaveBeenCalled();
    expect(deleteResourceSent()).toBe(true);
  });

  it('a DocDB cluster recording an unresolved GlobalClusterIdentifier stays on DeleteResource', async () => {
    const { provider, sdkDelete, deleteResourceSent } = arrange();
    await provider.delete(
      'R',
      'r-1',
      'AWS::DocDB::DBCluster',
      { GlobalClusterIdentifier: { Ref: 'G' } },
      { expectedRegion: REGION, deletionPolicy: 'Delete', removeProtection: true }
    );
    expect(sdkDelete).not.toHaveBeenCalled();
    expect(deleteResourceSent()).toBe(true);
  });
});

describe('a cluster its record keeps on Cloud Control is refused BEFORE any delete', () => {
  const KEPT: Array<[string, string, Record<string, unknown>]> = [
    ['an RDS cluster recording an unresolved GlobalClusterIdentifier', 'AWS::RDS::DBCluster', { GlobalClusterIdentifier: { Ref: 'G' } }],
    ['a Neptune cluster in a global cluster', 'AWS::Neptune::DBCluster', { GlobalClusterIdentifier: 'g1' }],
    ['a DocDB cluster recording an unresolved GlobalClusterIdentifier', 'AWS::DocDB::DBCluster', { GlobalClusterIdentifier: { Ref: 'G' } }],
  ];

  it.each(KEPT)('%s: the call-site helper refuses when it holds the record', async (_l, type, properties) => {
    await expect(
      ccRoutedFinalSnapshotIdentifier({
        resourceType: type,
        logicalId: 'Cl',
        physicalId: 'db-1',
        region: REGION,
        logger: logger(),
        skipFlagHint: '--skip-final-snapshot',
        properties,
      })
    ).rejects.toMatchObject({ code: 'FINAL_SNAPSHOT_UNSUPPORTED' });
    expect(awsSend).not.toHaveBeenCalled();
  });

  it.each(KEPT)(
    '%s: a create-first replacement refuses before it creates the new copy',
    async (_l, type, properties) => {
      const deps = { options: {}, stackRegion: REGION, logger: logger() } as unknown as ReplacementDeps;
      await expect(
        prepareCreateFirstFinalSnapshot(
          deps,
          'Cl',
          type,
          { physicalId: 'db-1', provisionedBy: 'cc-api', properties },
          'Snapshot'
        )
      ).rejects.toMatchObject({ code: 'FINAL_SNAPSHOT_UNSUPPORTED' });
    }
  );

  it.each(KEPT)(
    '%s: a rollback of its CREATE refuses before the delete, and the preview says so',
    async (_l, type, properties) => {
      const ctx = { region: REGION, logger: logger() } as unknown as RollbackExecutorContext;
      await expect(
        prepareCreateRollbackFinalSnapshot(
          { logicalId: 'Cl', resourceType: type, physicalId: 'db-1' },
          'cc-api',
          ctx,
          (t) => t,
          properties,
          undefined
        )
      ).rejects.toMatchObject({ code: 'FINAL_SNAPSHOT_UNSUPPORTED' });
      // The preview reads the same rule: it keeps the record and labels a refusal.
      expect(finalSnapshotMechanism(type, 'cc-api', properties)).toBe('refuse-cc-routed');
      expect(planItemWillBeRefused(type, 'cc-api', false, properties)).toBe(true);
      expect(snapshotNote(type, 'cc-api', false, properties)).toContain('will REFUSE it');
      // Without the membership the same type is handed off, in both.
      expect(planItemWillBeRefused(type, 'cc-api', false, {})).toBe(false);
      expect(snapshotNote(type, 'cc-api', false, {})).toContain('final snapshot, then delete');
    }
  );

  it.each([
    ['an RDS cluster in a global cluster it can detach (a plain name)', 'AWS::RDS::DBCluster', { GlobalClusterIdentifier: 'g1' }],
    ['an RDS cluster with no global membership', 'AWS::RDS::DBCluster', {}],
    ['a Neptune cluster with no global membership', 'AWS::Neptune::DBCluster', {}],
    ['a Neptune cluster recording an empty GlobalClusterIdentifier', 'AWS::Neptune::DBCluster', { GlobalClusterIdentifier: '' }],
    ['a DocDB cluster in a global cluster it can detach (a plain name)', 'AWS::DocDB::DBCluster', { GlobalClusterIdentifier: 'g1' }],
    ['a DocDB cluster with no global membership', 'AWS::DocDB::DBCluster', {}],
  ])('%s gets the identifier', async (_l, type, properties) => {
    const deps = { options: {}, stackRegion: REGION, logger: logger() } as unknown as ReplacementDeps;
    await expect(
      prepareCreateFirstFinalSnapshot(
        deps,
        'Cl',
        type,
        { physicalId: 'db-1', provisionedBy: 'cc-api', properties },
        'Snapshot'
      )
    ).resolves.toMatch(/^db-1-final-/);
  });
});

/**
 * The population check. Every atomic type on the Cloud Control route, under
 * every live shape the instance read can answer: the snapshot the policy
 * promises is never silently dropped.
 */
describe('population: no Cloud Control-routed Snapshot delete drops the snapshot', () => {
  const SHAPES: Array<[string, () => void, 'replica-or-member' | 'other']> = [
    ['a standalone instance', () => describeLive.mockResolvedValue({ DBInstanceIdentifier: 'db-1' }), 'other'],
    ['no instance listed', () => describeLive.mockResolvedValue(undefined), 'other'],
    [
      'a read replica',
      () => describeLive.mockResolvedValue({ ReadReplicaSourceDBInstanceIdentifier: 'src' }),
      'replica-or-member',
    ],
    [
      'a cluster member',
      () => describeLive.mockResolvedValue({ DBClusterIdentifier: 'c1' }),
      'replica-or-member',
    ],
    ['an unreadable instance', () => describeLive.mockRejectedValue(new Error('Rate exceeded')), 'other'],
    [
      'an instance AWS reports gone',
      () =>
        describeLive.mockRejectedValue(
          Object.assign(new Error('DBInstance db-1 not found.'), { name: 'DBInstanceNotFoundFault' })
        ),
      'other',
    ],
  ];
  const CASES = [...ATOMIC_FINAL_SNAPSHOT_TYPES].flatMap((type) =>
    SHAPES.map(([shape, arrange, kind]) => ({ type, shape, arrange, kind }))
  );

  it('walks every atomic type (a floor: the population cannot shrink to nothing)', () => {
    expect(ATOMIC_FINAL_SNAPSHOT_TYPES.size).toBeGreaterThanOrEqual(5);
    expect(CASES.length).toBe(ATOMIC_FINAL_SNAPSHOT_TYPES.size * SHAPES.length);
  });

  it.each(CASES)('$type, $shape', async ({ type, arrange, kind }) => {
    arrange();
    let identifier: string | undefined;
    try {
      identifier = await ccRoutedFinalSnapshotIdentifier({
        resourceType: type,
        logicalId: 'Db',
        physicalId: 'db-1',
        region: REGION,
        logger: logger(),
        skipFlagHint: '--skip-final-snapshot',
      });
    } catch (error) {
      // Refused before any delete: allowed only where no SDK provider takes it.
      expect(error).toMatchObject({ code: 'FINAL_SNAPSHOT_UNSUPPORTED' });
      expect(finalSnapshotMechanism(type, 'cc-api')).toBe('refuse-cc-routed');
      expect(CC_ROUTED_SDK_SNAPSHOT_TYPES.has(type)).toBe(false);
      return;
    }
    expect(finalSnapshotMechanism(type, 'cc-api')).toBe('cc-sdk-provider');
    if (identifier === undefined) {
      // Only a live RDS read replica or cluster member skips the snapshot,
      // which CloudFormation's handler skips too (#6047).
      expect(type).toBe('AWS::RDS::DBInstance');
      expect(kind).toBe('replica-or-member');
      return;
    }
    expect(identifier).toMatch(/^db-1-final-\d{8}-\d{6}$/);
    // The identifier reaches AWS as the SDK delete's snapshot parameter.
    awsSend.mockClear();
    await new CloudControlProvider().delete('Db', 'db-1', type, {}, {
      expectedRegion: REGION,
      deletionPolicy: 'Snapshot',
      finalSnapshotIdentifier: identifier,
    });
    const deletes = sent(SDK_DELETE[type]!.del);
    expect(deletes).toHaveLength(1);
    expect(deletes[0]).toMatchObject(SDK_DELETE[type]!.snapshot(identifier));
    expect(cloudControlSend).not.toHaveBeenCalled();
  });
});
