/**
 * go-to-k/cdkd#7933: every final-snapshot delete site, driven through its own
 * entry point, against a delete of the same resource already under way (an
 * earlier attempt whose wait failed, or a re-run after it ran out).
 *
 * Each site joins the delete in flight (no second delete, no snapshot
 * dropped) only when it is taking cdkd's snapshot, and fails otherwise:
 * {no snapshot, this run's, an earlier run's in progress, a foreign one, an
 * unreadable listing} per type. The population check fails when a new
 * final-snapshot delete type or call site appears without the shared helper
 * (`src/provisioning/final-snapshot/in-flight-delete.ts`).
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { DeleteContext } from '../../../src/provisioning/region-check.js';

const handlers = vi.hoisted(() => ({ current: undefined as undefined | ((service: string, name: string, input: Record<string, unknown>) => unknown) }));

function fakeSend(service: string) {
  return (cmd: { constructor: { name: string }; input: Record<string, unknown> }) =>
    Promise.resolve().then(() => handlers.current?.(service, cmd.constructor.name, cmd.input));
}

vi.mock('@aws-sdk/client-rds', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@aws-sdk/client-rds');
  return {
    ...actual,
    RDSClient: vi.fn(() => ({
      send: fakeSend('rds'),
      config: { region: () => Promise.resolve('us-east-1') },
      destroy: vi.fn(),
    })),
  };
});
vi.mock('@aws-sdk/client-neptune', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@aws-sdk/client-neptune');
  return {
    ...actual,
    NeptuneClient: vi.fn(() => ({
      send: fakeSend('neptune'),
      config: { region: () => Promise.resolve('us-east-1') },
      destroy: vi.fn(),
    })),
  };
});
vi.mock('@aws-sdk/client-docdb', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@aws-sdk/client-docdb');
  return {
    ...actual,
    DocDBClient: vi.fn(() => ({
      send: fakeSend('docdb'),
      config: { region: () => Promise.resolve('us-east-1') },
      destroy: vi.fn(),
    })),
  };
});
vi.mock('@aws-sdk/client-elasticache', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@aws-sdk/client-elasticache');
  return {
    ...actual,
    ElastiCacheClient: vi.fn(() => ({
      send: fakeSend('elasticache'),
      config: { region: () => Promise.resolve('us-east-1') },
      destroy: vi.fn(),
    })),
  };
});
vi.mock('@aws-sdk/client-memorydb', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@aws-sdk/client-memorydb');
  return {
    ...actual,
    MemoryDBClient: vi.fn(() => ({ send: fakeSend('memorydb'), destroy: vi.fn() })),
  };
});
vi.mock('@aws-sdk/client-redshift-serverless', async () => {
  const actual = await vi.importActual<Record<string, unknown>>(
    '@aws-sdk/client-redshift-serverless'
  );
  return {
    ...actual,
    RedshiftServerlessClient: vi.fn(() => ({
      send: fakeSend('redshift-serverless'),
      destroy: vi.fn(),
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
  return { getLogger: () => ({ ...child, child: () => child }) };
});

import { RDSProvider } from '../../../src/provisioning/providers/rds-provider.js';
import { NeptuneProvider } from '../../../src/provisioning/providers/neptune-provider.js';
import { DocDBProvider } from '../../../src/provisioning/providers/docdb-provider.js';
import { ElastiCacheProvider } from '../../../src/provisioning/providers/elasticache-provider.js';
import {
  elastiCacheServerlessCacheFinalSnapshot,
  memoryDbClusterFinalSnapshot,
  redshiftServerlessNamespaceFinalSnapshot,
} from '../../../src/provisioning/cloud-control/write-only-delete-parameters/final-snapshot-deletes.js';
import { WRITE_ONLY_DELETE_PARAMETERS } from '../../../src/provisioning/cloud-control/write-only-delete-parameters.js';
import {
  ATOMIC_FINAL_SNAPSHOT_TYPES,
  PRE_DELETE_SNAPSHOT_TYPES,
  createPreDeleteFinalSnapshot,
  finalSnapshotDelays,
  type PreDeleteSnapshotClients,
} from '../../../src/provisioning/final-snapshot.js';

const ID = 'db-1';
const OWN = 'db-1-final-20261209-000000';
const EARLIER = 'db-1-final-20261208-230000';
const FOREIGN = 'db-1-final-backup';
const TEMPLATE_NAME = 'my-final';

function awsError(name: string, message = name): Error {
  return Object.assign(new Error(message), { name });
}

interface Snap {
  id: string;
  status: string;
  createdAt?: Date;
  /** The source's creation time the snapshot records (RDS / ElastiCache). */
  sourceCreatedAt?: Date;
}

/** What AWS answers for one scenario. */
interface World {
  /** The first delete's refusal (later deletes are refused the same way). */
  refusal: Error;
  /** The resource's status reads in order; once exhausted it is gone. */
  statuses: string[];
  /** The source's snapshot listing, or a read failure. */
  snapshots: Snap[] | Error;
  createdAt?: Date;
}

/** One final-snapshot site: how AWS spells its calls, and its entry point. */
interface Site {
  service: string;
  deleteCommand: string;
  describeCommand: string;
  notFound: string;
  describe: (status: string, createdAt: Date | undefined) => unknown;
  listCommand: string;
  list: (snaps: Snap[]) => Record<string, unknown>;
  /** The listing's page token, in the request and the response. */
  markerKey: string;
  stateFault: string;
}

const RDS_INSTANCE: Site = {
  service: 'rds',
  deleteCommand: 'DeleteDBInstanceCommand',
  describeCommand: 'DescribeDBInstancesCommand',
  notFound: 'DBInstanceNotFoundFault',
  describe: (s, c) => ({
    DBInstances: [{ DBInstanceIdentifier: ID, DBInstanceStatus: s, InstanceCreateTime: c }],
  }),
  listCommand: 'DescribeDBSnapshotsCommand',
  list: (snaps) => ({
    DBSnapshots: snaps.map((s) => ({
      DBSnapshotIdentifier: s.id,
      Status: s.status,
      InstanceCreateTime: s.sourceCreatedAt,
    })),
  }),
  markerKey: 'Marker',
  stateFault: 'InvalidDBInstanceStateFault',
};
const rdsFamilyCluster = (service: string): Site => ({
  service,
  deleteCommand: 'DeleteDBClusterCommand',
  describeCommand: 'DescribeDBClustersCommand',
  notFound: 'DBClusterNotFoundFault',
  describe: (s, c) => ({
    DBClusters: [{ DBClusterIdentifier: ID, Status: s, ClusterCreateTime: c }],
  }),
  listCommand: 'DescribeDBClusterSnapshotsCommand',
  list: (snaps) => ({
    DBClusterSnapshots: snaps.map((s) => ({
      DBClusterSnapshotIdentifier: s.id,
      Status: s.status,
      ClusterCreateTime: s.sourceCreatedAt,
    })),
  }),
  markerKey: 'Marker',
  stateFault: 'InvalidDBClusterStateFault',
});
const CACHE_CLUSTER: Site = {
  service: 'elasticache',
  deleteCommand: 'DeleteCacheClusterCommand',
  describeCommand: 'DescribeCacheClustersCommand',
  notFound: 'CacheClusterNotFoundFault',
  describe: (s, c) => ({
    CacheClusters: [{ CacheClusterId: ID, CacheClusterStatus: s, CacheClusterCreateTime: c }],
  }),
  listCommand: 'DescribeSnapshotsCommand',
  list: (snaps) => ({
    Snapshots: snaps.map((s) => ({
      SnapshotName: s.id,
      SnapshotStatus: s.status,
      CacheClusterCreateTime: s.sourceCreatedAt,
    })),
  }),
  markerKey: 'Marker',
  stateFault: 'InvalidCacheClusterStateFault',
};
const MEMORYDB: Site = {
  service: 'memorydb',
  deleteCommand: 'DeleteClusterCommand',
  describeCommand: 'DescribeClustersCommand',
  notFound: 'ClusterNotFoundFault',
  describe: (s) => ({ Clusters: [{ Name: ID, Status: s }] }),
  listCommand: 'DescribeSnapshotsCommand',
  list: (snaps) => ({ Snapshots: snaps.map((s) => ({ Name: s.id, Status: s.status })) }),
  markerKey: 'NextToken',
  stateFault: 'InvalidClusterStateFault',
};
const SERVERLESS_CACHE: Site = {
  service: 'elasticache',
  deleteCommand: 'DeleteServerlessCacheCommand',
  describeCommand: 'DescribeServerlessCachesCommand',
  notFound: 'ServerlessCacheNotFoundFault',
  describe: (s) => ({ ServerlessCaches: [{ ServerlessCacheName: ID, Status: s }] }),
  listCommand: 'DescribeServerlessCacheSnapshotsCommand',
  list: (snaps) => ({
    ServerlessCacheSnapshots: snaps.map((s) => ({
      ServerlessCacheSnapshotName: s.id,
      Status: s.status,
    })),
  }),
  markerKey: 'NextToken',
  stateFault: 'InvalidServerlessCacheStateFault',
};
const SERVERLESS_NAMESPACE: Site = {
  service: 'redshift-serverless',
  deleteCommand: 'DeleteNamespaceCommand',
  describeCommand: 'GetNamespaceCommand',
  notFound: 'ResourceNotFoundException',
  describe: (s) => ({ namespace: { namespaceName: ID, status: s.toUpperCase() } }),
  listCommand: 'ListSnapshotsCommand',
  list: (snaps) => ({
    snapshots: snaps.map((s) => ({ snapshotName: s.id, status: s.status.toUpperCase() })),
  }),
  markerKey: 'nextToken',
  stateFault: 'ConflictException',
};

let deletes: Array<{ service: string; name: string; input: Record<string, unknown> }> = [];

/** Install `world` for `site`; every other call answers `{}`. */
function install(site: Site, world: World): void {
  const statuses = [...world.statuses];
  handlers.current = (service, name, input) => {
    if (service !== site.service) return {};
    if (name === site.deleteCommand) {
      deletes.push({ service, name, input });
      throw world.refusal;
    }
    if (name === site.describeCommand) {
      const status = statuses.shift();
      if (status === undefined) throw awsError(site.notFound, 'not found');
      return site.describe(status, world.createdAt);
    }
    if (name === site.listCommand) {
      if (world.snapshots instanceof Error) throw world.snapshots;
      // Two pages: a user's snapshots first, the scenario's on page 2, so a
      // site that drops its page token never sees them.
      if (input[site.markerKey] === 'p2') return site.list(world.snapshots);
      return {
        ...site.list([{ id: 'unrelated-manual', status: 'available' }]),
        [site.markerKey]: 'p2',
      };
    }
    return {};
  };
}

const sleepless = <T extends object>(provider: T): T => {
  vi.spyOn(provider as unknown as { sleep: (ms: number) => Promise<void> }, 'sleep').mockResolvedValue(
    undefined
  );
  return provider;
};

/** The atomic types: cdkd names the snapshot, the delete takes it. */
interface AtomicDriver {
  kind: 'atomic';
  site: Site;
  snapshotExistsFault?: string;
  run: (finalSnapshotId: string | undefined, extra?: Record<string, unknown>) => Promise<unknown>;
}
/** The Cloud Control direct deletes: the template names the snapshot. */
interface DirectDriver {
  kind: 'direct';
  site: Site;
  run: () => Promise<unknown>;
}
/** The pre-delete types: cdkd snapshots, then deletes. */
interface PreDeleteDriver {
  kind: 'pre-delete';
  type: string;
}
type Driver = AtomicDriver | DirectDriver | PreDeleteDriver;

const directRun = (forward: typeof memoryDbClusterFinalSnapshot) => () =>
  forward.run({
    region: 'us-east-1',
    physicalId: ID,
    properties: { FinalSnapshotName: TEMPLATE_NAME },
    logger: { debug: vi.fn(), warn: vi.fn() },
    mask: (text) => text,
  });

const atomicRun =
  (make: () => { delete: (...args: never[]) => Promise<unknown> }, type: string) =>
  (finalSnapshotId: string | undefined, extra?: Record<string, unknown>) =>
    (sleepless(make()) as unknown as {
      delete: (
        l: string,
        p: string,
        t: string,
        props?: Record<string, unknown>,
        ctx?: Record<string, unknown>
      ) => Promise<unknown>;
    }).delete(
      'Res',
      ID,
      type,
      undefined,
      finalSnapshotId === undefined && extra === undefined
        ? undefined
        : {
            ...(finalSnapshotId !== undefined && { finalSnapshotIdentifier: finalSnapshotId }),
            ...extra,
          }
    );

const DRIVERS: Record<string, Driver> = {
  'AWS::RDS::DBInstance': {
    kind: 'atomic',
    site: RDS_INSTANCE,
    snapshotExistsFault: 'DBSnapshotAlreadyExistsFault',
    run: atomicRun(() => new RDSProvider(), 'AWS::RDS::DBInstance'),
  },
  'AWS::RDS::DBCluster': {
    kind: 'atomic',
    site: rdsFamilyCluster('rds'),
    snapshotExistsFault: 'DBClusterSnapshotAlreadyExistsFault',
    run: atomicRun(() => new RDSProvider(), 'AWS::RDS::DBCluster'),
  },
  'AWS::Neptune::DBCluster': {
    kind: 'atomic',
    site: rdsFamilyCluster('neptune'),
    snapshotExistsFault: 'DBClusterSnapshotAlreadyExistsFault',
    run: atomicRun(() => new NeptuneProvider(), 'AWS::Neptune::DBCluster'),
  },
  'AWS::DocDB::DBCluster': {
    kind: 'atomic',
    site: rdsFamilyCluster('docdb'),
    snapshotExistsFault: 'DBClusterSnapshotAlreadyExistsFault',
    run: atomicRun(() => new DocDBProvider(), 'AWS::DocDB::DBCluster'),
  },
  'AWS::ElastiCache::CacheCluster': {
    kind: 'atomic',
    site: CACHE_CLUSTER,
    run: atomicRun(() => new ElastiCacheProvider(), 'AWS::ElastiCache::CacheCluster'),
  },
  'AWS::MemoryDB::Cluster': {
    kind: 'direct',
    site: MEMORYDB,
    run: directRun(memoryDbClusterFinalSnapshot),
  },
  'AWS::ElastiCache::ServerlessCache': {
    kind: 'direct',
    site: SERVERLESS_CACHE,
    run: directRun(elastiCacheServerlessCacheFinalSnapshot),
  },
  'AWS::RedshiftServerless::Namespace': {
    kind: 'direct',
    site: SERVERLESS_NAMESPACE,
    run: directRun(redshiftServerlessNamespaceFinalSnapshot),
  },
  'AWS::Redshift::Cluster': { kind: 'pre-delete', type: 'AWS::Redshift::Cluster' },
  'AWS::ElastiCache::ReplicationGroup': {
    kind: 'pre-delete',
    type: 'AWS::ElastiCache::ReplicationGroup',
  },
};

beforeEach(() => {
  deletes = [];
  handlers.current = undefined;
  vi.spyOn(finalSnapshotDelays, 'sleep').mockResolvedValue(undefined);
});

const atomic = Object.entries(DRIVERS).filter(
  (e): e is [string, AtomicDriver] => e[1].kind === 'atomic'
);
const direct = Object.entries(DRIVERS).filter(
  (e): e is [string, DirectDriver] => e[1].kind === 'direct'
);
const preDelete = Object.entries(DRIVERS).filter(
  (e): e is [string, PreDeleteDriver] => e[1].kind === 'pre-delete'
);

/** Every delete this run sent asked for the snapshot it was given. */
function expectNoSnapshotDropped(finalSnapshotId: string | undefined): void {
  for (const sent of deletes) {
    expect(sent.input['SkipFinalSnapshot']).not.toBe(true);
    const named =
      sent.input['FinalDBSnapshotIdentifier'] ??
      sent.input['FinalSnapshotIdentifier'] ??
      sent.input['FinalSnapshotName'] ??
      sent.input['finalSnapshotName'];
    expect(named).toBe(finalSnapshotId);
  }
}

const NAMESPACE_ARN = 'arn:aws:redshift:us-east-1:123456789012:namespace:11111111-1111-1111-1111-111111111111';

describe('population (go-to-k/cdkd#7933)', () => {
  it('every final-snapshot delete type has a driver here', () => {
    const directTypes = WRITE_ONLY_DELETE_PARAMETERS.filter(
      (row) => /Snapshot(Name|Identifier)$/.test(row.path) && row.verdict.kind === 'forwarded'
    ).map((row) => row.type);
    // EBS is left out: its snapshot is created before DeleteVolume, and a
    // volume that cannot be snapshotted is refused (`ebs.ts`), never skipped.
    const expected = new Set([
      ...ATOMIC_FINAL_SNAPSHOT_TYPES,
      ...[...PRE_DELETE_SNAPSHOT_TYPES].filter((t) => t !== 'AWS::EC2::Volume'),
      ...directTypes,
    ]);
    expect(expected.size).toBeGreaterThanOrEqual(10);
    expect(Object.keys(DRIVERS).sort()).toEqual([...expected].sort());
  });

  it('every src file sending a final-snapshot delete parameter decides through the shared helper', () => {
    const root = join(__dirname, '../../../src');
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir)) {
        const path = join(dir, entry);
        if (statSync(path).isDirectory()) walk(path);
        else if (path.endsWith('.ts') && !path.endsWith('.generated.ts')) files.push(path);
      }
    };
    walk(root);
    const sender =
      /\b(FinalDBSnapshotIdentifier|FinalSnapshotIdentifier|FinalSnapshotName|finalSnapshotName|FinalClusterSnapshotIdentifier)\s*:/;
    // One count per delete command naming a final snapshot, against the
    // helper's call sites in the same file, comments stripped: a second
    // sender in a file that already has one call still fails.
    const code = (f: string): string =>
      readFileSync(f, 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '');
    const deleteSender = new RegExp(
      String.raw`new Delete\w*Command\(\{[^}]*?` + sender.source,
      'g'
    );
    const counts = files
      .map((f) => {
        const text = code(f);
        return {
          f,
          senders: (text.match(deleteSender) ?? []).length,
          helpers: (text.match(/joinsInFlightDelete\(|\binFlight:/g) ?? []).length,
        };
      })
      .filter((c) => c.senders > 0);
    // Five provider files and the direct deletes' file, eight delete calls.
    expect(counts.length).toBeGreaterThanOrEqual(6);
    expect(counts.reduce((n, c) => n + c.senders, 0)).toBeGreaterThanOrEqual(8);
    expect(counts.filter((c) => c.helpers < c.senders)).toEqual([]);
  });
});

describe.each(atomic)('%s: a final-snapshot delete meets one already under way', (_type, d) => {
  const refusal = () => awsError(d.site.stateFault, 'not valid for deletion');

  it.each([
    ['this run\'s snapshot, in progress', [{ id: OWN, status: 'creating' }]],
    ['this run\'s snapshot, done', [{ id: OWN, status: 'available' }]],
    ['an earlier run\'s cdkd snapshot, in progress', [{ id: EARLIER, status: 'creating' }]],
  ] as const)('joins it when it takes %s, without a second delete', async (_l, snaps) => {
    install(d.site, { refusal: refusal(), statuses: ['deleting'], snapshots: [...snaps] });
    await expect(d.run(OWN)).resolves.toBeUndefined();
    expect(deletes).toHaveLength(1);
    expectNoSnapshotDropped(OWN);
  });

  it.each([
    ['no snapshot', []],
    ['a foreign snapshot in progress', [{ id: FOREIGN, status: 'creating' }]],
    ['only an earlier run\'s finished snapshot', [{ id: EARLIER, status: 'available' }]],
    ['this run\'s snapshot, failed', [{ id: OWN, status: 'failed' }]],
    ['an unreadable listing', awsError('ThrottlingException', 'Rate exceeded')],
  ] as const)('fails when the delete in flight takes %s', async (_l, snaps) => {
    install(d.site, {
      refusal: refusal(),
      statuses: ['deleting'],
      snapshots: snaps instanceof Error ? snaps : [...snaps],
    });
    await expect(d.run(OWN)).rejects.toThrow();
    expect(deletes).toHaveLength(1);
    expectNoSnapshotDropped(OWN);
  });

  if (d.snapshotExistsFault !== undefined) {
    it('the same final id refused as existing (also once gone) joins on the snapshot', async () => {
      install(d.site, {
        refusal: awsError(d.snapshotExistsFault!, 'already exists'),
        statuses: [],
        snapshots: [{ id: OWN, status: 'available' }],
      });
      await expect(d.run(OWN)).resolves.toBeUndefined();
      expect(deletes).toHaveLength(1);
    });

    it('the same final id refused as existing with no such snapshot of this source fails', async () => {
      install(d.site, {
        refusal: awsError(d.snapshotExistsFault!, 'already exists'),
        statuses: ['available'],
        snapshots: [],
      });
      await expect(d.run(OWN)).rejects.toThrow();
    });
  }

  it('a plain delete joins one already deleting, re-reading a status that lags', async () => {
    const lagging = d.site === CACHE_CLUSTER ? [] : ['available'];
    install(d.site, { refusal: refusal(), statuses: [...lagging, 'deleting'], snapshots: [] });
    await expect(d.run(undefined)).resolves.toBeUndefined();
    expect(deletes).toHaveLength(1);
  });

  it('a plain delete refused in another state fails', async () => {
    install(d.site, {
      refusal: refusal(),
      statuses: ['modifying', 'modifying'],
      snapshots: [{ id: OWN, status: 'creating' }],
    });
    await expect(d.run(undefined)).rejects.toThrow();
  });

  it('a different refusal is not read as a delete in flight', async () => {
    install(d.site, {
      refusal: awsError('InvalidParameterValue', 'bad'),
      statuses: ['deleting'],
      snapshots: [{ id: OWN, status: 'creating' }],
    });
    await expect(d.run(OWN)).rejects.toThrow();
  });

  it('a refusal carrying only the wire Code (no Fault suffix) is read the same', async () => {
    install(d.site, {
      refusal: Object.assign(new Error('not valid'), { Code: d.site.stateFault.replace(/Fault$/, '') }),
      statuses: ['deleting'],
      snapshots: [{ id: OWN, status: 'creating' }],
    });
    await expect(d.run(OWN)).resolves.toBeUndefined();
  });

  it('a re-run joins an earlier run\'s finished snapshot of THIS generation', async () => {
    const created = new Date('2026-12-01T00:00:00Z');
    install(d.site, {
      refusal: refusal(),
      statuses: ['deleting'],
      createdAt: created,
      snapshots: [{ id: EARLIER, status: 'available', sourceCreatedAt: created }],
    });
    await expect(d.run(OWN)).resolves.toBeUndefined();
    expect(deletes).toHaveLength(1);
  });

  it('an earlier run\'s finished snapshot of another generation is no proof', async () => {
    install(d.site, {
      refusal: refusal(),
      statuses: ['deleting', 'deleting'],
      createdAt: new Date('2026-12-01T00:00:00Z'),
      snapshots: [
        { id: EARLIER, status: 'available', sourceCreatedAt: new Date('2026-11-01T00:00:00Z') },
      ],
    });
    await expect(d.run(OWN)).rejects.toThrow();
  });

  it('a plain delete gives up on a status that keeps reading available', async () => {
    install(d.site, {
      refusal: refusal(),
      statuses: Array.from({ length: 8 }, () => 'available'),
      snapshots: [],
    });
    await expect(d.run(undefined)).rejects.toThrow();
  });
});

describe.each(direct)('%s: a FinalSnapshotName delete meets one already under way', (_type, d) => {
  const refusal = () => awsError(d.site.stateFault, 'not valid for deletion');

  it('joins it when it takes the template\'s snapshot, in progress', async () => {
    install(d.site, {
      refusal: refusal(),
      // The refusal's own read, then the gone-wait finds it gone.
      statuses: ['deleting'],
      snapshots: [{ id: TEMPLATE_NAME, status: 'creating' }],
    });
    await expect(d.run()).resolves.toBeUndefined();
    expect(deletes).toHaveLength(1);
    expectNoSnapshotDropped(TEMPLATE_NAME);
  });

  it.each([
    ['no snapshot', []],
    ['a foreign snapshot in progress', [{ id: 'other', status: 'creating' }]],
    // The template's name outlives an earlier generation's delete.
    ['only a finished snapshot of the name', [{ id: TEMPLATE_NAME, status: 'available' }]],
    ['a cdkd-named snapshot in progress', [{ id: EARLIER, status: 'creating' }]],
    ['an unreadable listing', awsError('ThrottlingException', 'Rate exceeded')],
  ] as const)('fails when the delete in flight takes %s', async (_l, snaps) => {
    install(d.site, {
      refusal: refusal(),
      statuses: ['deleting', 'deleting'],
      snapshots: snaps instanceof Error ? snaps : [...snaps],
    });
    await expect(d.run()).rejects.toThrow();
    expect(deletes).toHaveLength(1);
  });
  it('a different refusal is not read as a delete in flight', async () => {
    install(d.site, {
      refusal: awsError('InvalidParameterValue', 'bad'),
      statuses: ['deleting', 'deleting'],
      snapshots: [{ id: TEMPLATE_NAME, status: 'creating' }],
    });
    await expect(d.run()).rejects.toThrow();
  });
});

describe.each(preDelete)('%s: a pre-delete snapshot refused on a source already deleting', (_type, d) => {
  const NOW = Date.now();
  const CREATED = new Date(NOW - 24 * 3600_000);
  const AFTER = new Date(NOW - 60_000);
  const STALE = new Date(NOW - 4 * 3600_000);
  const BEFORE = new Date(NOW - 48 * 3600_000);
  const isRedshift = d.type === 'AWS::Redshift::Cluster';
  /** Reads before the wait: Redshift's join read; the group's source pick and join read. */
  const joinReads = (status: string): string[] => (isRedshift ? [status] : [status, status]);

  /** Answers for a cluster / group reading `statuses` in order, then gone. */
  function clients(opts: {
    statuses: string[];
    snapshots: Array<Snap & { group?: string }> | Error;
    createdAt?: Date | undefined;
    /** The reuse probe's listing fails (it is best-effort), the join's does not. */
    probeFails?: boolean;
    /** The group's snapshot call is refused with this fault. */
    createFault?: string;
    /** What an in-progress snapshot reads once the source is gone (default available). */
    endsAs?: string;
    /** The snapshot is no longer listed once the source is gone. */
    vanishes?: boolean;
    /** The group's listing answers an empty first page, the snapshots on page 2. */
    paged?: boolean;
    /** Once the source is gone, every listing page points at another. */
    endlessAfterGone?: boolean;
    /**
     * The shape measured on a throwaway group (#7933, `b8-rgjoin-*`): while
     * the group's own final-snapshot delete runs, the snapshot is listed with
     * no ReplicationGroupId under the node cluster `node`, its NodeSnapshots
     * carry no SnapshotCreateTime until it is done, and the deleting group
     * reports no MemberClusters or NodeGroups.
     */
    measuredNode?: string;
  }): { clients: PreDeleteSnapshotClients; creates: () => number } {
    let creates = 0;
    let probeFails = opts.probeFails === true;
    const statuses = [...opts.statuses];
    let gone = false;
    const list = (): Array<Snap & { group?: string }> => {
      if (probeFails) {
        probeFails = false;
        throw awsError('ThrottlingException', 'Rate exceeded');
      }
      if (opts.snapshots instanceof Error) throw opts.snapshots;
      if (gone && opts.vanishes === true) return [];
      return opts.snapshots.map((s) =>
        gone && s.status === 'creating' ? { ...s, status: opts.endsAs ?? 'available' } : s
      );
    };
    const nextStatus = (): string | undefined => {
      const status = statuses.shift();
      if (status === undefined) gone = true;
      return status;
    };
    const redshift = {
      send: vi.fn((cmd: { constructor: { name: string } }) => {
        const name = cmd.constructor.name;
        if (name === 'DescribeClusterSnapshotsCommand') {
          if (gone && opts.endlessAfterGone === true) {
            return Promise.resolve({ Snapshots: [], Marker: 'more' });
          }
          return Promise.resolve().then(() => ({
            Snapshots: list().map((s) => ({
              SnapshotIdentifier: s.id,
              Status: s.status,
              SnapshotCreateTime: s.createdAt,
            })),
          }));
        }
        if (name === 'CreateClusterSnapshotCommand') {
          creates++;
          return Promise.reject(awsError('InvalidClusterStateFault', 'operation running'));
        }
        if (name === 'DescribeClustersCommand') {
          const status = nextStatus();
          if (status === undefined) {
            return Promise.reject(awsError('ClusterNotFoundFault', 'not found'));
          }
          return Promise.resolve({
            Clusters: [
              {
                ClusterStatus: status,
                ClusterCreateTime: opts.createdAt,
                ClusterNamespaceArn: NAMESPACE_ARN,
              },
            ],
          });
        }
        return Promise.resolve({});
      }),
    };
    const elastiCache = {
      send: vi.fn((cmd: { constructor: { name: string } }) => {
        const name = cmd.constructor.name;
        if (name === 'DescribeSnapshotsCommand') {
          const marker = (cmd as unknown as { input: { Marker?: string } }).input.Marker;
          if (gone && opts.endlessAfterGone === true) {
            return Promise.resolve({ Snapshots: [], Marker: 'more' });
          }
          if (opts.paged === true && marker === undefined) {
            return Promise.resolve({ Snapshots: [], Marker: 'p2' });
          }
          return Promise.resolve().then(() => ({
            Snapshots: list().map((s) =>
              opts.measuredNode !== undefined
                ? {
                    SnapshotName: s.id,
                    CacheClusterId: opts.measuredNode,
                    SnapshotStatus: s.status,
                    SnapshotSource: 'manual',
                    NodeSnapshots: [
                      {
                        CacheNodeId: '0001',
                        ...(s.status === 'available' && { SnapshotCreateTime: s.createdAt }),
                      },
                    ],
                  }
                : {
                    SnapshotName: s.id,
                    SnapshotStatus: s.status,
                    ReplicationGroupId: s.group ?? ID,
                    NodeSnapshots: [{ SnapshotCreateTime: s.createdAt }],
                  }
            ),
          }));
        }
        if (name === 'CreateSnapshotCommand') {
          creates++;
          return Promise.reject(
            awsError(opts.createFault ?? 'InvalidCacheClusterStateFault', 'must be available')
          );
        }
        if (name === 'DescribeReplicationGroupsCommand') {
          const status = nextStatus();
          if (status === undefined) {
            return Promise.reject(awsError('ReplicationGroupNotFoundFault', 'not found'));
          }
          if (opts.measuredNode !== undefined && status === 'deleting') {
            return Promise.resolve({
              ReplicationGroups: [
                {
                  ReplicationGroupId: ID,
                  Status: status,
                  ReplicationGroupCreateTime: opts.createdAt,
                  NodeGroups: [],
                },
              ],
            });
          }
          return Promise.resolve({
            ReplicationGroups: [
              {
                ReplicationGroupId: ID,
                Status: status,
                ClusterEnabled: false,
                ReplicationGroupCreateTime: opts.createdAt,
                MemberClusters: [`${ID}-001`],
                NodeGroups: [
                  { NodeGroupMembers: [{ CacheClusterId: `${ID}-001`, CurrentRole: 'primary' }] },
                ],
              },
            ],
          });
        }
        return Promise.resolve({});
      }),
    };
    return {
      clients: { ec2: { send: vi.fn() }, redshift, elastiCache } as unknown as PreDeleteSnapshotClients,
      creates: () => creates,
    };
  }
  const logger = { info: vi.fn(), debug: vi.fn() };
  const run = (
    c: PreDeleteSnapshotClients,
    options?: {
      refuseUnsnapshottableState?: boolean;
      stop?: () => boolean;
      recorded?: DeleteContext;
    }
  ) => createPreDeleteFinalSnapshot(d.type, ID, 'Res', c, logger, { recorded: undefined, ...options });

  // AWS keeps answering the namespace while the cluster is deleted (measured, us-east-1).
  it.runIf(isRedshift).each(['deleting', 'final-snapshot'])(
    'joins the delete of the recorded cluster that reads %s (#8926)',
    async (status) => {
      const world = clients({
        statuses: [status, ...joinReads(status)],
        createdAt: CREATED,
        snapshots: [{ id: EARLIER, status: 'available', createdAt: AFTER }],
      });
      await expect(
        run(world.clients, { recorded: { recordedAttributes: { ClusterNamespaceArn: NAMESPACE_ARN } } })
      ).resolves.toBe(EARLIER);
      expect(world.creates()).toBe(1);
    }
  );

  it('joins a delete that follows cdkd\'s finished snapshot of this generation, and waits it out', async () => {
    const world = clients({
      statuses: joinReads('deleting'),
      createdAt: CREATED,
      snapshots: [{ id: EARLIER, status: 'available', createdAt: AFTER }],
    });
    await expect(run(world.clients)).resolves.toBe(EARLIER);
    // A group already reading `deleting` at its first describe is sent no
    // snapshot call; a Redshift cluster is read only after the refusal.
    expect(world.creates()).toBe(isRedshift ? 1 : 0);
  });

  it('joins a delete taking an earlier run\'s cdkd snapshot still in progress, then waits for it to finish', async () => {
    const world = clients({
      statuses: joinReads('deleting'),
      createdAt: undefined,
      snapshots: [{ id: EARLIER, status: 'creating' }],
      // A readable reuse probe resumes it instead (the pre-#7933 path); a
      // group already `deleting` skips that probe.
      probeFails: isRedshift,
    });
    await expect(run(world.clients)).resolves.toBe(EARLIER);
  });

  it('fails when the joined delete\'s snapshot does not finish', async () => {
    const world = clients({
      statuses: joinReads('deleting'),
      createdAt: CREATED,
      snapshots: [{ id: EARLIER, status: 'creating' }],
      probeFails: isRedshift,
      endsAs: 'failed',
    });
    await expect(run(world.clients)).rejects.toThrow(/reads 'failed', not 'available'/);
  });

  it('fails when the joined delete\'s snapshot is gone with the source', async () => {
    const world = clients({
      statuses: joinReads('deleting'),
      createdAt: CREATED,
      snapshots: [{ id: EARLIER, status: 'available', createdAt: AFTER }],
      vanishes: true,
    });
    await expect(run(world.clients)).rejects.toThrow(/reads 'absent'/);
  });

  it('says the joined snapshot could not be read when the listing outruns its page cap', async () => {
    const world = clients({
      statuses: joinReads('deleting'),
      createdAt: CREATED,
      snapshots: [{ id: EARLIER, status: 'available', createdAt: AFTER }],
      endlessAfterGone: true,
    });
    await expect(run(world.clients)).rejects.toThrow(/could not be read within 20 pages/);
  });

  it('stops waiting on an interrupt, without reporting the delete', async () => {
    const world = clients({
      statuses: joinReads('deleting'),
      createdAt: CREATED,
      snapshots: [{ id: EARLIER, status: 'available', createdAt: AFTER }],
    });
    // The snapshot wait for a resumed snapshot also reads `stop`; only the
    // join's wait is reached here.
    await expect(run(world.clients, { stop: () => true })).rejects.toThrow(/Stopped waiting/);
  });

  it('fails when the delete in flight stops and the source reads available again', async () => {
    const world = clients({
      statuses: [...joinReads('deleting'), 'available'],
      createdAt: CREATED,
      snapshots: [{ id: EARLIER, status: 'available', createdAt: AFTER }],
    });
    await expect(run(world.clients)).rejects.toThrow(/'available' again/);
  });

  if (isRedshift) {
    it('joins while the cluster reads final-snapshot', async () => {
      const world = clients({
        statuses: ['final-snapshot'],
        createdAt: CREATED,
        snapshots: [{ id: EARLIER, status: 'available', createdAt: AFTER }],
      });
      await expect(run(world.clients)).resolves.toBe(EARLIER);
    });
  } else {
    it.each(['InvalidReplicationGroupStateFault', 'InvalidCacheClusterStateFault'])(
      'joins when the snapshot call is refused with %s and the group then reads deleting',
      async (fault) => {
        const world = clients({
          statuses: ['available', 'deleting'],
          createdAt: CREATED,
          createFault: fault,
          snapshots: [{ id: EARLIER, status: 'available', createdAt: AFTER }],
        });
        await expect(run(world.clients)).resolves.toBe(EARLIER);
        expect(world.creates()).toBe(1);
      }
    );

    it('walks the unfiltered listing to its second page', async () => {
      const world = clients({
        statuses: joinReads('deleting'),
        createdAt: CREATED,
        paged: true,
        snapshots: [{ id: EARLIER, status: 'available', createdAt: AFTER }],
      });
      await expect(run(world.clients)).resolves.toBe(EARLIER);
    });

    it.each([
      ['in progress', 'creating'],
      ['done', 'available'],
    ])('joins its own final-snapshot delete in the measured shape, snapshot %s', async (_l, status) => {
      const world = clients({
        statuses: joinReads('deleting'),
        createdAt: CREATED,
        measuredNode: `${ID}-001`,
        snapshots: [{ id: EARLIER, status, createdAt: AFTER }],
      });
      await expect(run(world.clients)).resolves.toBe(EARLIER);
    });

    it.each([
      ['another group', 'other-group-001'],
      ['a group named after this one\'s node', `${ID}-001-001`],
    ])('in the measured shape, a node of %s is no proof', async (_l, node) => {
      const world = clients({
        statuses: joinReads('deleting'),
        createdAt: CREATED,
        measuredNode: node,
        snapshots: [{ id: EARLIER, status: 'creating', createdAt: AFTER }],
      });
      await expect(run(world.clients)).rejects.toThrow(/NOT deleted/);
    });

    it('a sibling group sharing cdkd\'s cut name prefix is no proof', async () => {
      const world = clients({
        statuses: joinReads('deleting'),
        createdAt: CREATED,
        snapshots: [{ id: EARLIER, status: 'available', createdAt: AFTER, group: 'other-group' }],
      });
      await expect(run(world.clients)).rejects.toThrow(/NOT deleted/);
    });
  }

  it.each([
    ['no snapshot', { snapshots: [] }],
    ['a foreign snapshot in progress', { snapshots: [{ id: FOREIGN, status: 'creating', createdAt: AFTER }] }],
    [
      'only an earlier generation\'s cdkd snapshot',
      { snapshots: [{ id: EARLIER, status: 'available', createdAt: BEFORE }] },
    ],
    [
      'a recent cdkd snapshot taken before this generation was created',
      {
        snapshots: [{ id: EARLIER, status: 'available', createdAt: new Date(NOW - 3600_000) }],
        createdAt: new Date(NOW - 1800_000),
      },
    ],
    [
      'a finished cdkd snapshot with no start time reported',
      { snapshots: [{ id: EARLIER, status: 'available' }] },
    ],
    [
      // Inside 3 h by this clock, outside it once the skew margin is taken off.
      'a cdkd snapshot finished just inside the window but within the clock-skew margin',
      { snapshots: [{ id: EARLIER, status: 'available', createdAt: new Date(NOW - 3 * 3600_000 + 5 * 60_000) }] },
    ],
    [
      'a cdkd snapshot finished too long ago for this delete',
      { snapshots: [{ id: EARLIER, status: 'available', createdAt: STALE }] },
    ],
    [
      'a finished cdkd snapshot, the source\'s creation unknown',
      { snapshots: [{ id: EARLIER, status: 'available', createdAt: AFTER }], createdAt: undefined },
    ],
    ['an unreadable listing', { snapshots: awsError('ThrottlingException', 'Rate exceeded') }],
    [
      'another operation running (not a delete)',
      {
        snapshots: [{ id: EARLIER, status: 'available', createdAt: AFTER }],
        statuses: ['modifying', 'modifying'],
      },
    ],
  ] as const)('refuses when the source shows %s', async (_l, over) => {
    const world = clients({
      statuses: joinReads('deleting'),
      createdAt: CREATED,
      ...(over as object),
    } as never);
    await expect(run(world.clients)).rejects.toThrow(/NOT deleted/);
  });

  it('a caller deleting a live old copy refuses even a joinable delete (go-to-k/cdkd#6463)', async () => {
    const world = clients({
      statuses: joinReads('deleting'),
      createdAt: CREATED,
      snapshots: [{ id: EARLIER, status: 'available', createdAt: AFTER }],
    });
    await expect(run(world.clients, { refuseUnsnapshottableState: true })).rejects.toThrow(
      /NOT deleted/
    );
  });
});

describe.each(atomic.filter(([type]) => type !== 'AWS::ElastiCache::CacheCluster'))(
  '%s: a joined delete under --remove-protection',
  (_type, d) => {
    it('puts the deletion protection back when the joined delete\'s wait fails', async () => {
      const site = d.site;
      let reads = 0;
      const modifies: Array<Record<string, unknown>> = [];
      handlers.current = (service, name, input) => {
        if (service !== site.service) return {};
        if (name === site.deleteCommand) {
          deletes.push({ service, name, input });
          throw awsError(site.stateFault, 'not valid for deletion');
        }
        if (name.startsWith('Modify')) {
          modifies.push(input);
          return {};
        }
        if (name === site.describeCommand) {
          reads++;
          // The observe before the flip, the join's status read, then a wait
          // that cannot read the resource.
          if (reads === 1) {
            const answer = site.describe('available', undefined) as Record<string, unknown[]>;
            const key = Object.keys(answer)[0]!;
            return { [key]: [{ ...(answer[key]![0] as object), DeletionProtection: true }] };
          }
          if (reads === 2) return site.describe('deleting', undefined);
          throw awsError('AccessDeniedException', 'denied');
        }
        return {};
      };
      await expect(
        d.run(undefined, { removeProtection: true })
      ).rejects.toThrow();
      expect(deletes).toHaveLength(1);
      expect(modifies.map((m) => m['DeletionProtection'])).toEqual([false, true]);
    });
  }
);
