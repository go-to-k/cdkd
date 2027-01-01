import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';

// go-to-k/cdkd#9605: DescribeDBInstances repeats settings of the cluster on a member instance, and
// ModifyDBInstance refuses them there. Real `cdkd drift`, real RDS provider, a mocked RDS client
// that echoes and refuses as RDS does.

const logged = vi.hoisted(() => ({ lines: [] as string[] }));
vi.mock('../../../src/utils/logger.js', () => {
  const log = (...args: unknown[]) => {
    logged.lines.push(args.map(String).join(' '));
  };
  const logger = {
    setLevel: vi.fn(),
    getLevel: () => 'info',
    debug: log,
    info: log,
    warn: log,
    error: log,
  };
  return { reserveStdoutForPayload: vi.fn(), getLogger: () => ({ ...logger, child: () => logger }) };
});
vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(() => ({
    get s3() {
      return {};
    },
    get iam() {
      return { send: vi.fn() };
    },
    clientsForRegion: () => ({}),
    destroy: vi.fn(),
  })),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (_clients: unknown, fn: () => unknown) => fn(),
  getAwsClients: () => ({ clientsForRegion: () => ({}) }),
}));

const mockGetState =
  vi.fn<(stackName: string) => Promise<{ state: StackState; etag: string } | null>>();
const stacks = vi.hoisted(() => ({ names: ['TestStack'] }));
const saved = vi.hoisted(() => vi.fn());
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getState: mockGetState,
    listStacks: vi.fn(async () =>
      stacks.names.map((stackName) => ({ stackName, region: 'us-east-1' }))
    ),
    verifyBucketExists: vi.fn(async () => undefined),
    saveState: (...args: unknown[]) => saved(...args),
  })),
}));
vi.mock('../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    acquireLock: vi.fn(async () => true),
    getLockInfo: vi.fn(async () => undefined),
    releaseLock: vi.fn(async () => undefined),
  })),
}));

const registry = vi.hoisted(() => ({ provider: undefined as unknown }));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProvider: () => registry.provider,
    getProviderFor: () => ({ provider: registry.provider, provisionedBy: 'sdk' }),
    shouldSkipResource: () => false,
    setCustomResourceResponseBucket: vi.fn(),
  })),
}));
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: vi.fn(() => ({ readCurrentState: vi.fn(async () => undefined) })),
}));

const rdsSend = vi.hoisted(() => vi.fn());
vi.mock('@aws-sdk/client-rds', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-rds')>()),
  RDSClient: function RDSClient(config?: { region?: string }) {
    const region = config?.region ?? 'us-east-1';
    return {
      send: (cmd: unknown) => rdsSend(cmd),
      config: { region: async () => region },
      destroy: () => {},
    };
  },
}));
vi.mock('@aws-sdk/client-sts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-sts')>()),
  STSClient: function STSClient() {
    return { send: async () => ({ Account: '000000000000' }), config: {} };
  },
}));

import { createDriftCommand } from '../../../src/cli/commands/drift.js';
import { clearWriteOnlyDriftPathsCache } from '../../../src/cli/commands/drift/baseline-keys.js';
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import {
  CLUSTER_MANAGED_MEMBER_KEYS,
  keysReportedOnCluster,
} from '../../../src/provisioning/providers/rds/cluster-managed-member-keys.js';
import { RDSProvider } from '../../../src/provisioning/providers/rds-provider.js';
import type { ResourceProvider } from '../../../src/types/resource.js';

type Bag = Record<string, unknown>;
const ARN = 'arn:aws:rds:us-east-1:000000000000';
const sg = (id: string) => [{ VpcSecurityGroupId: id, Status: 'active' }];

/** One setting: its key on each type, its value in both spellings, before and after a hand edit. */
interface Row {
  readonly member: string;
  /** Undefined where the cluster read of an Aurora cluster has no such key. */
  readonly cluster: string | undefined;
  readonly field: string;
  readonly recorded: unknown;
  readonly edited: unknown;
  readonly recordedLive?: unknown;
  readonly editedLive?: unknown;
  /** False where the member's own value stays as it is when the cluster's changes. */
  readonly repeated?: false;
  /** The member's Describe response carries it in no form cdkd reads. */
  readonly notRead?: true;
}
const row = (
  key: string,
  recorded: unknown,
  edited: unknown,
  extra: Partial<Row> = {}
): Row => ({ member: key, cluster: key, field: key, recorded, edited, ...extra });

const ROWS: readonly Row[] = [
  row('BackupRetentionPeriod', 1, 5),
  row('DatabaseInsightsMode', 'standard', 'advanced'),
  row('DeletionProtection', false, true, { repeated: false }),
  row('EnableIAMDatabaseAuthentication', false, true, { field: 'IAMDatabaseAuthenticationEnabled' }),
  row('EngineVersion', '16.11', '16.13'),
  row('NetworkType', 'IPV4', 'DUAL'),
  row('PerformanceInsightsRetentionPeriod', 7, 31),
  row('PreferredBackupWindow', '03:00-03:30', '05:00-05:30'),
  row('StorageType', 'aurora', 'aurora-iopt1'),
  row('Port', 5432, 5433),
  row('VPCSecurityGroups', ['sg-1'], ['sg-2'], {
    cluster: 'VpcSecurityGroupIds',
    field: 'VpcSecurityGroups',
    recordedLive: sg('sg-1'),
    editedLive: sg('sg-2'),
  }),
  row('MasterUserSecret', { KmsKeyId: 'k-1' }, { KmsKeyId: 'k-2' }),
  row('AllocatedStorage', 1, 2, { cluster: undefined }),
  row('Iops', 1000, 2000, { cluster: undefined }),
  row('EnableCloudwatchLogsExports', ['postgresql'], ['instance'], {
    field: 'EnabledCloudwatchLogsExports',
    notRead: true,
  }),
];

/** Settings a member instance has of its own. */
const OWN_ROWS: readonly Row[] = [
  row('DBInstanceClass', 'db.t4g.medium', 'db.t4g.large'),
  row('PromotionTier', 1, 5),
  row('PreferredMaintenanceWindow', 'sun:05:00-sun:05:30', 'mon:05:00-mon:05:30'),
  row('AutoMinorVersionUpgrade', true, false),
  row('CopyTagsToSnapshot', false, true),
  row('PubliclyAccessible', false, true),
  row('MonitoringInterval', 0, 60),
  row('EnablePerformanceInsights', false, true, { field: 'PerformanceInsightsEnabled' }),
];

const liveValue = (r: Row, which: 'recorded' | 'edited') =>
  (which === 'recorded' ? r.recordedLive : r.editedLive) ?? r[which];
const valuesOf = (rows: readonly Row[], key: 'member' | 'cluster'): Bag =>
  Object.fromEntries(rows.filter((r) => r[key] !== undefined).map((r) => [r[key]!, r.recorded]));

const live = { instance: {} as Bag, cluster: {} as Bag };
const editCluster = (r: Row): void => {
  live.cluster[r.field] = liveValue(r, 'edited');
  if (r.repeated !== false) live.instance[r.field] = liveValue(r, 'edited');
};
const changeOnMember = (r: Row): void => {
  live.instance[r.field] = liveValue(r, 'edited');
};

/** What ModifyDBInstance refuses on a cluster member, by its own parameter names. */
const REFUSED_INPUTS = [
  'AllocatedStorage',
  'BackupRetentionPeriod',
  'CloudwatchLogsExportConfiguration',
  'DBPortNumber',
  'DatabaseInsightsMode',
  'DeletionProtection',
  'EnableIAMDatabaseAuthentication',
  'EngineVersion',
  'Iops',
  'ManageMasterUserPassword',
  'MasterUserAuthenticationType',
  'MasterUserPassword',
  'MasterUserSecretKmsKeyId',
  'NetworkType',
  'PreferredBackupWindow',
  'StorageType',
  'VpcSecurityGroupIds',
];
const INPUT_FIELDS: Readonly<Record<string, string>> = {
  EnableIAMDatabaseAuthentication: 'IAMDatabaseAuthenticationEnabled',
  EnablePerformanceInsights: 'PerformanceInsightsEnabled',
};
function applyModify(target: Bag, input: Bag): void {
  for (const [name, value] of Object.entries(input)) {
    if (value === undefined || name === 'ApplyImmediately' || name.endsWith('Identifier')) continue;
    if (name === 'VpcSecurityGroupIds') target['VpcSecurityGroups'] = sg((value as string[])[0]!);
    else target[INPUT_FIELDS[name] ?? name] = value;
  }
}

async function runDrift(args: string[]): Promise<string> {
  const original = process.stdout.write.bind(process.stdout);
  let out = '';
  process.stdout.write = ((chunk: string | Uint8Array) => {
    out += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  try {
    const cmd = createDriftCommand();
    cmd.exitOverride();
    await cmd.parseAsync(['TestStack', '--state-bucket', 'b', '--region', 'us-east-1', ...args], {
      from: 'user',
    });
  } catch {
    // drift exits through the stubbed process.exit
  } finally {
    process.stdout.write = original;
  }
  return out;
}

const sent = (name: string): Bag[] =>
  rdsSend.mock.calls
    .map(([cmd]) => cmd as { constructor: { name: string }; input: Bag })
    .filter((cmd) => cmd.constructor.name === name)
    .map((cmd) => Object.fromEntries(Object.entries(cmd.input).filter(([, v]) => v !== undefined)));

let state: StackState;
const MEMBER_DECLARED: Bag = {
  DBClusterIdentifier: 'c-1',
  DBInstanceClass: 'db.t4g.medium',
  Engine: 'aurora-postgresql',
};
const CLUSTER_DECLARED: Bag = { Engine: 'aurora-postgresql', MasterUsername: 'probeuser' };

/** Where the cluster the member names is recorded. */
type ClusterAt = 'same state' | 'another stack' | 'unmanaged';

const clusterRecord = (cluster: Bag = {}): ResourceState => {
  const declared = { ...CLUSTER_DECLARED, ...cluster };
  return {
    physicalId: 'c-1',
    resourceType: 'AWS::RDS::DBCluster',
    properties: declared,
    observedProperties: {
      ...declared,
      DBClusterIdentifier: 'c-1',
      AssociatedRoles: [],
      Tags: [],
      ManageMasterUserPassword: true,
      ...valuesOf(ROWS, 'cluster'),
    },
  } as unknown as ResourceState;
};
const stackOf = (stackName: string, resources: Record<string, ResourceState>): StackState =>
  ({
    version: 3,
    stackName,
    region: 'us-east-1',
    resources,
    outputs: {},
    lastModified: 0,
  }) as unknown as StackState;
let otherStack: StackState | undefined;

function record(
  options: {
    member?: Bag;
    cluster?: Bag;
    at?: ClusterAt;
    /** The template names no cluster and the instance is in none. */
    standalone?: boolean;
    /** The template names a cluster, but a restore made the instance standalone. */
    restored?: boolean;
    /** Recorded by a cdkd that read the log exports on a member. */
    earlierBaseline?: boolean;
  } = {}
): void {
  const { DBClusterIdentifier, ...standalone } = MEMBER_DECLARED;
  const member = { ...(options.standalone ? standalone : MEMBER_DECLARED), ...options.member };
  const observed: Bag = {
    ...member,
    DBInstanceIdentifier: 'i-1',
    AssociatedRoles: [],
    Tags: [],
    ManageMasterUserPassword: true,
    ...valuesOf([...ROWS, ...OWN_ROWS], 'member'),
  };
  if (options.standalone || options.restored) {
    delete live.instance['DBClusterIdentifier'];
    delete observed['DBClusterIdentifier'];
  } else if (!options.earlierBaseline) delete observed['EnableCloudwatchLogsExports'];
  const at = options.standalone ? 'unmanaged' : (options.at ?? 'same state');
  state = stackOf('TestStack', {
    Writer: {
      physicalId: 'i-1',
      resourceType: 'AWS::RDS::DBInstance',
      properties: member,
      observedProperties: observed,
    } as unknown as ResourceState,
    ...(at === 'same state' && { Cluster: clusterRecord(options.cluster) }),
  });
  otherStack =
    at === 'another stack'
      ? stackOf('OtherStack', { Cluster: clusterRecord(options.cluster) })
      : undefined;
  stacks.names = otherStack ? ['TestStack', 'OtherStack'] : ['TestStack'];
}

/** `<logical id>.<top-level key>` of everything `cdkd drift` reports. */
async function drifted(): Promise<string[]> {
  return (await reported()).drifted;
}
async function reported(): Promise<{ drifted: string[]; notCompared: string[] }> {
  const out = await runDrift(['--json']);
  const [report] = JSON.parse(out) as Array<{
    notCompared?: Array<{ logicalId: string }>;
    drifted: Array<{ logicalId: string; changes: Array<{ path: string }> }>;
  }>;
  return {
    drifted: [
      ...new Set(
        report!.drifted.flatMap((d) =>
          d.changes.map((c) => `${d.logicalId}.${c.path.split('.')[0]}`)
        )
      ),
    ].sort(),
    notCompared: (report!.notCompared ?? []).map((n) => n.logicalId),
  };
}

let clusterReadFails = false;
let clusterMissing = false;
/** RDS shows a member's new value only after this many more reads, `available` all the while. */
let readsUntilShown = 0;
let showLater: (() => void) | undefined;
let readsLeft = 0;
/** What the cluster holds after a member wrote AutoMinorVersionUpgrade through, if not that. */
let clusterAfterWriteThrough: boolean | undefined;
let memberReadFails = false;
let exitSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  logged.lines.length = 0;
  clusterReadFails = false;
  clusterMissing = false;
  readsUntilShown = 0;
  showLater = undefined;
  clusterAfterWriteThrough = undefined;
  memberReadFails = false;
  const shared = Object.fromEntries(ROWS.map((r) => [r.field, liveValue(r, 'recorded')]));
  live.instance = {
    DBInstanceIdentifier: 'i-1',
    DBClusterIdentifier: 'c-1',
    DBInstanceArn: `${ARN}:db:i-1`,
    DBInstanceStatus: 'available',
    Engine: 'aurora-postgresql',
    AssociatedRoles: [],
    ...Object.fromEntries(OWN_ROWS.map((r) => [r.field, r.recorded])),
    ...shared,
  };
  live.cluster = {
    DBClusterIdentifier: 'c-1',
    DBClusterArn: `${ARN}:cluster:c-1`,
    Status: 'available',
    Engine: 'aurora-postgresql',
    MasterUsername: 'probeuser',
    AssociatedRoles: [],
    DBClusterMembers: [{ DBInstanceIdentifier: 'i-1', IsClusterWriter: true }],
    ...shared,
  };
  // An instance spells the port as its endpoint's.
  Object.defineProperty(live.instance, 'Endpoint', {
    enumerable: true,
    get: () => ({ Address: 'h', Port: live.instance['Port'] }),
  });
  clearWriteOnlyDriftPathsCache();
  registry.provider = new RDSProvider();
  (registry.provider as unknown as { sleep: () => Promise<void> }).sleep = async () => {};
  mockGetState.mockReset().mockImplementation(async (stackName) => {
    const found = stackName === 'OtherStack' ? otherStack : state;
    return found ? { state: found, etag: '"etag-1"' } : null;
  });
  saved.mockReset().mockResolvedValue('"etag-2"');
  rdsSend.mockReset().mockImplementation(async (cmd: { constructor: { name: string }; input: Bag }) => {
    switch (cmd.constructor.name) {
      case 'DescribeDBInstancesCommand':
        if (memberReadFails) throw new Error('read failed');
        if (showLater !== undefined && readsLeft-- <= 0) {
          showLater();
          showLater = undefined;
        }
        return { DBInstances: [structuredClone({ ...live.instance })] };
      case 'DescribeDBClustersCommand':
        if (clusterReadFails) throw new Error('read failed');
        if (clusterMissing) return { DBClusters: [] };
        return { DBClusters: [structuredClone(live.cluster)] };
      case 'ListTagsForResourceCommand':
        return { TagList: [] };
      case 'ModifyDBInstanceCommand': {
        const refused = REFUSED_INPUTS.filter((name) => cmd.input[name] !== undefined);
        if (
          cmd.input['PerformanceInsightsRetentionPeriod'] !== undefined &&
          live.cluster['PerformanceInsightsRetentionPeriod'] !== undefined
        ) {
          refused.push('PerformanceInsightsRetentionPeriod');
        }
        if (live.instance['DBClusterIdentifier'] !== undefined && refused.length > 0) {
          throw Object.assign(
            new Error(`The specified DB Instance is a member of a cluster. ${refused.join(' ')}`),
            { name: 'InvalidParameterCombination' }
          );
        }
        if (readsUntilShown > 0) {
          readsLeft = readsUntilShown;
          showLater = () => applyModify(live.instance, cmd.input);
        } else applyModify(live.instance, cmd.input);
        if (cmd.input['AutoMinorVersionUpgrade'] !== undefined) {
          live.cluster['AutoMinorVersionUpgrade'] =
            clusterAfterWriteThrough ?? cmd.input['AutoMinorVersionUpgrade'];
        }
        return { DBInstance: structuredClone({ ...live.instance }) };
      }
      case 'ModifyDBClusterCommand': {
        applyModify(live.cluster, cmd.input);
        for (const { field, repeated } of ROWS) {
          if (repeated !== false) live.instance[field] = live.cluster[field];
        }
        return { DBCluster: structuredClone(live.cluster) };
      }
      default:
        return {};
    }
  });
  exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
    throw new Error('__exit__');
  }) as never);
});
afterEach(() => {
  exitSpy.mockRestore();
});

describe('a hand edit of an Aurora cluster beside its member instance (go-to-k/cdkd#9605)', () => {
  it('has a row for every key left out of a member', () => {
    expect(ROWS.map((r) => r.member).sort()).toEqual([...CLUSTER_MANAGED_MEMBER_KEYS].sort());
  });

  it('starts drift-clean', async () => {
    record();
    expect(await drifted()).toEqual([]);
  });

  describe.each(ROWS.map((r) => [r.member, r] as const))('%s', (_name, r) => {
    // An Aurora cluster's read has no storage size, so a change of one stays on the member.
    const onCluster = [r.cluster === undefined ? `Writer.${r.member}` : `Cluster.${r.cluster}`];

    it('is reported once, on a cluster of the same stack that does not declare it', async () => {
      record();
      editCluster(r);
      expect(await drifted()).toEqual(onCluster);
    });

    it('is reported once, on a cluster of the same stack that declares it', async () => {
      record({ ...(r.cluster !== undefined && { cluster: { [r.cluster]: r.recorded } }) });
      editCluster(r);
      expect(await drifted()).toEqual(onCluster);
    });

    // The member's own read leaves the log exports out, so no change of them can show there.
    const onMember = r.notRead === true || r.repeated === false ? [] : [`Writer.${r.member}`];

    it.each([['another stack'], ['unmanaged']] as const)(
      'stays reported on a member whose cluster is in: %s',
      async (at) => {
        record({ at });
        editCluster(r);
        expect(await drifted()).toEqual(onMember);
      }
    );

    if (r.notRead !== true) {
      it.each([['same state'], ['another stack'], ['unmanaged']] as const)(
        'is compared where the member declares it, cluster in: %s',
        async (at) => {
          record({ at, member: { [r.member]: r.recorded } });
          changeOnMember(r);
          expect(await drifted()).toEqual([`Writer.${r.member}`]);
        }
      );
    }

    it.each([['same state'], ['another stack'], ['unmanaged']] as const)(
      'is compared on a restored instance outside the cluster it declares, cluster in: %s',
      async (at) => {
        record({ restored: true, at });
        changeOnMember(r);
        expect(await drifted()).toEqual([`Writer.${r.member}`]);
      }
    );

    it('is compared on an instance that declares no cluster', async () => {
      record({ standalone: true });
      changeOnMember(r);
      expect(await drifted()).toEqual([`Writer.${r.member}`]);
    });

    it('follows the live membership on the Cloud Control route too', async () => {
      const compare = (options: { live: Bag; cluster?: ResourceState }) =>
        computeDriftChanges({
          resource: {
            physicalId: 'i-1',
            resourceType: 'AWS::RDS::DBInstance',
            provisionedBy: 'cc-api',
            properties: MEMBER_DECLARED,
            observedProperties: { ...options.live, [r.member]: r.recorded },
          } as unknown as ResourceState,
          logicalId: 'Writer',
          provider: {} as ResourceProvider,
          comparisonBaseline: { ...options.live, [r.member]: r.recorded },
          aws: { ...options.live, [r.member]: r.edited },
          resolvePrincipalUniqueId: async () => undefined,
          readOnlyPathsLookup: Promise.resolve([]),
          ownStackResources: options.cluster ? { Cluster: options.cluster } : {},
        });
      const { DBClusterIdentifier: _cluster, ...outside } = MEMBER_DECLARED;
      const declaring = clusterRecord(r.cluster ? {} : { [r.member]: r.recorded });
      expect(await compare({ live: MEMBER_DECLARED, cluster: declaring })).toEqual([]);
      expect(await compare({ live: MEMBER_DECLARED })).not.toEqual([]);
      expect(await compare({ live: outside, cluster: declaring })).not.toEqual([]);
    });
  });

  it('--revert restores the cluster, sends the member nothing, and ends clean', async () => {
    record();
    for (const key of ['VPCSecurityGroups', 'BackupRetentionPeriod', 'DeletionProtection']) {
      editCluster(ROWS.find((r) => r.member === key)!);
    }
    await runDrift(['--revert', '--yes']);
    expect(sent('ModifyDBInstanceCommand')).toEqual([]);
    expect(sent('ModifyDBClusterCommand')).toEqual([
      expect.objectContaining({
        VpcSecurityGroupIds: ['sg-1'],
        BackupRetentionPeriod: 1,
        DeletionProtection: false,
      }),
    ]);
    expect(await drifted()).toEqual([]);
  });

  const groups = ROWS.find((r) => r.member === 'VPCSecurityGroups')!;

  it('finds the cluster without regard to case', async () => {
    record();
    state.resources['Cluster']!.physicalId = 'C-1';
    editCluster(groups);
    expect(await drifted()).toEqual(['Cluster.VpcSecurityGroupIds']);
  });

  it('marks the cluster not compared when its read fails, so the run is not clean', async () => {
    record();
    editCluster(groups);
    clusterReadFails = true;
    expect(await reported()).toEqual({ drifted: [], notCompared: ['Cluster'] });
    expect(exitSpy).toHaveBeenCalledWith(2);
  });

  it('marks the member not compared when its own read fails', async () => {
    record();
    editCluster(groups);
    memberReadFails = true;
    expect(await reported()).toEqual({
      drifted: ['Cluster.VpcSecurityGroupIds'],
      notCompared: ['Writer'],
    });
  });

  // Declared or not x with a baseline or not x the key in it, empty or not.
  it.each<[declared: boolean, baseline: 'none' | 'without the key' | 'empty' | 'holds it', onCluster: boolean]>([
    [true, 'none', true],
    [true, 'without the key', false],
    [true, 'empty', true],
    [true, 'holds it', true],
    [false, 'none', false],
    [false, 'without the key', false],
    [false, 'empty', false],
    [false, 'holds it', true],
  ])('cluster key declared: %s, baseline: %s, so left to the cluster: %s', (declared, baseline, onCluster) => {
    const cluster = clusterRecord(declared ? { VpcSecurityGroupIds: ['sg-1'] } : {});
    if (baseline === 'none') delete cluster.observedProperties;
    if (baseline === 'without the key') delete cluster.observedProperties!['VpcSecurityGroupIds'];
    if (baseline === 'empty') cluster.observedProperties!['VpcSecurityGroupIds'] = [];
    const member = { resourceType: 'AWS::RDS::DBInstance', properties: MEMBER_DECLARED };
    expect(
      keysReportedOnCluster(member, MEMBER_DECLARED, { Cluster: cluster }).includes('VPCSecurityGroups')
    ).toBe(onCluster);
  });

  it.each([[true], [false]])(
    'never loses a change when the cluster baseline lacks the key, declared there: %s',
    async (declared) => {
      record({ ...(declared && { cluster: { VpcSecurityGroupIds: ['sg-1'] } }) });
      delete state.resources['Cluster']!.observedProperties!['VpcSecurityGroupIds'];
      editCluster(groups);
      expect(await drifted()).toEqual([
        ...(declared ? ['Cluster.VpcSecurityGroupIds'] : []),
        'Writer.VPCSecurityGroups',
      ]);
    }
  );

  it('keeps the change on the member when the cluster leaves the key to another writer', async () => {
    record();
    state.resources['Cluster']!.undeclaredWrittenKeys = ['VpcSecurityGroupIds'];
    editCluster(groups);
    expect(await drifted()).toEqual(['Writer.VPCSecurityGroups']);
  });

  it('compares the retention on the member after --accept of Performance Insights off on the cluster', async () => {
    const key = 'PerformanceInsightsRetentionPeriod';
    record({ cluster: { [key]: 7 } });
    delete live.cluster[key];
    expect(await drifted()).toEqual([`Cluster.${key}`]);
    await runDrift(['--accept', '--yes']);
    // As S3 returns it: an undefined value is no key.
    state = JSON.parse(JSON.stringify(saved.mock.calls.at(-1)![2])) as StackState;
    expect(state.resources['Cluster']!.properties![key]).toBe(7);
    live.instance[key] = 31;
    expect(await drifted()).toEqual([`Writer.${key}`]);
  });

  it('restores the Performance Insights retention of a member whose cluster has none', async () => {
    record();
    delete state.resources['Cluster']!.observedProperties!['PerformanceInsightsRetentionPeriod'];
    delete live.cluster['PerformanceInsightsRetentionPeriod'];
    live.instance['PerformanceInsightsRetentionPeriod'] = 31;
    expect(await drifted()).toEqual(['Writer.PerformanceInsightsRetentionPeriod']);
    await runDrift(['--revert', '--yes']);
    expect(live.instance['PerformanceInsightsRetentionPeriod']).toBe(7);
  });

  it.each(
    // A changed secret key is withheld on any instance before the call is built.
    ROWS.filter((r) => r.notRead !== true && r.member !== 'MasterUserSecret').map((r) => [r.member, r] as const)
  )('--revert refuses %s on a member of an unmanaged cluster and names the cluster', async (_name, r) => {
    record({ at: 'unmanaged' });
    changeOnMember(r);
    await runDrift(['--revert', '--yes']);
    expect(sent('ModifyDBInstanceCommand')).toEqual([]);
    expect(logged.lines.join('\n')).toContain(
      `cannot restore ${r.member} on this instance: its DB cluster c-1 manages it`
    );
  });

  it('--revert sends nothing when the cluster that may set the retention cannot be read', async () => {
    record({ at: 'unmanaged' });
    live.instance['PerformanceInsightsRetentionPeriod'] = 31;
    clusterReadFails = true;
    await runDrift(['--revert', '--yes']);
    expect(sent('ModifyDBInstanceCommand')).toEqual([]);
    expect(logged.lines.join('\n')).toContain('could not read its DB cluster c-1');
  });

  it('--revert sends nothing when RDS describes no cluster', async () => {
    record({ at: 'unmanaged' });
    live.instance['PerformanceInsightsRetentionPeriod'] = 31;
    clusterMissing = true;
    await runDrift(['--revert', '--yes']);
    expect(sent('ModifyDBInstanceCommand')).toEqual([]);
    expect(logged.lines.join('\n')).toContain('could not read its DB cluster c-1');
  });

  /** With the waits run through at once. */
  const revert = async (): Promise<string> => {
    vi.useFakeTimers();
    try {
      const run = runDrift(['--revert', '--yes']);
      await vi.runAllTimersAsync();
      await run;
    } finally {
      vi.useRealTimers();
    }
    return logged.lines.join('\n');
  };

  describe('a value RDS shows some time after it accepted it, still `available`', () => {
    const applied = OWN_ROWS.filter((r) => r.member !== 'AutoMinorVersionUpgrade');

    it.each(applied.map((r) => [r.member, r] as const))(
      '%s: --revert waits until the value reads back',
      async (_name, r) => {
        record();
        live.instance['DBInstanceStatus'] = 'available';
        changeOnMember(r);
        readsUntilShown = 30;
        expect(await revert()).not.toContain('not applied by AWS');
        expect(await drifted()).toEqual([]);
      }
    );

    it('stops waiting for a value that never shows, and says it was not applied', async () => {
      record();
      live.instance['DBInstanceStatus'] = 'available';
      changeOnMember(OWN_ROWS.find((r) => r.member === 'PromotionTier')!);
      readsUntilShown = 1000;
      expect(await revert()).toContain('not applied by AWS');
      expect(readsLeft).toBeGreaterThan(800);
    });

    describe('the wait in the update itself', () => {
      const slept = vi.fn(async (): Promise<void> => {});
      const revertUpdate = async (extra: { desired?: Bag; live?: Bag } = {}): Promise<unknown> => {
        record();
        Object.assign(live.instance, { DBInstanceStatus: 'available', PromotionTier: 5, ...extra.live });
        (registry.provider as unknown as { sleep: () => Promise<void> }).sleep = slept;
        return (registry.provider as ResourceProvider).update(
          'Writer',
          'i-1',
          'AWS::RDS::DBInstance',
          { ...MEMBER_DECLARED, PromotionTier: 1, ...extra.desired },
          { ...MEMBER_DECLARED, PromotionTier: 5, ...extra.live },
          { desiredFromAwsReadback: true }
        );
      };
      beforeEach(() => {
        slept.mockReset().mockResolvedValue(undefined);
      });

      it('does not wait for a drifted key the update never sends', async () => {
        await revertUpdate({
          desired: { AvailabilityZone: 'us-east-1a' },
          live: { AvailabilityZone: 'us-east-1b' },
        });
        expect(sent('ModifyDBInstanceCommand')).toEqual([
          expect.not.objectContaining({ AvailabilityZone: expect.anything() }),
        ]);
        expect(slept).not.toHaveBeenCalled();
      });

      it('goes on after a failed read, and sends the update once', async () => {
        readsUntilShown = 10;
        slept.mockImplementationOnce(async () => {
          memberReadFails = true;
        });
        slept.mockImplementationOnce(async () => {
          memberReadFails = false;
        });
        await revertUpdate();
        expect(live.instance['PromotionTier']).toBe(1);
        expect(sent('ModifyDBInstanceCommand')).toHaveLength(1);
      });

      it('leaves a terminal status to the check after the revert', async () => {
        readsUntilShown = 1000;
        slept.mockImplementationOnce(async () => {
          live.instance['DBInstanceStatus'] = 'failed';
        });
        await expect(revertUpdate()).resolves.toMatchObject({ physicalId: 'i-1' });
        expect(slept).toHaveBeenCalledTimes(1);
      });

      it('waits for the security groups, which the call names otherwise', async () => {
        const r = ROWS.find(({ member }) => member === 'VPCSecurityGroups')!;
        record({ standalone: true });
        live.instance['DBInstanceStatus'] = 'available';
        changeOnMember(r);
        readsUntilShown = 30;
        await revert();
        expect(sent('ModifyDBInstanceCommand')[0]).toHaveProperty('VpcSecurityGroupIds');
        expect(readsLeft).toBeLessThan(0);
      });
    });

    it('a deploy does not wait for it', async () => {
      record();
      live.instance['DBInstanceStatus'] = 'available';
      live.instance['PromotionTier'] = 5;
      readsUntilShown = 1000;
      const provider = registry.provider as ResourceProvider;
      const before = { ...MEMBER_DECLARED, PromotionTier: 5 };
      const after = { ...MEMBER_DECLARED, PromotionTier: 1 };
      await provider.update('Writer', 'i-1', 'AWS::RDS::DBInstance', after, before);
      expect(sent('ModifyDBInstanceCommand')).toEqual([expect.objectContaining({ PromotionTier: 1 })]);
      expect(readsLeft).toBeGreaterThan(995);
    });
  });

  describe('AutoMinorVersionUpgrade, which a member writes on its cluster too', () => {
    const KEY = 'AutoMinorVersionUpgrade';
    const MOVED = /! TestStack\/Cluster \(AWS::RDS::DBCluster\): now differs from cdkd state at AutoMinorVersionUpgrade.* cdkd reverted Writer\./;
    const setUp = (clusterRecorded: boolean | undefined, liveCluster: boolean): void => {
      record();
      const observed = state.resources['Cluster']!.observedProperties as Bag;
      delete observed[KEY];
      if (clusterRecorded !== undefined) observed[KEY] = clusterRecorded;
      live.instance[KEY] = false;
      live.cluster[KEY] = liveCluster;
    };

    it.each<[string, recorded: boolean | undefined, stays: boolean | undefined, moved: boolean]>([
      ['another member keeps it off there', false, false, false],
      ['this was the last member with it off', false, undefined, true],
      ['its record holds no value', undefined, undefined, false],
    ])('is sent, and the cluster is named only if it moved: %s', async (_name, recorded, stays, moved) => {
      setUp(recorded, false);
      clusterAfterWriteThrough = stays;
      const lines = await revert();
      expect(sent('ModifyDBInstanceCommand')).toEqual([expect.objectContaining({ [KEY]: true })]);
      expect(live.instance[KEY]).toBe(true);
      expect(MOVED.test(lines)).toBe(moved);
      expect(lines).not.toContain('not applied by AWS');
    });

    it.each([
      ['was reverted', 'BackupRetentionPeriod', 5],
      ['was refused', 'MonitoringInterval', 60],
    ])('names the moved cluster whose other drifted key %s', async (_name, key, edited) => {
      setUp(false, false);
      const observed = state.resources['Cluster']!.observedProperties as Bag;
      observed[key] ??= 0;
      live.cluster[key] = observed[key];
      live.instance[key] ??= observed[key];
      live.cluster[key] = edited;
      expect(await drifted()).toEqual([`Cluster.${key}`, `Writer.${KEY}`]);
      const lines = await revert();
      expect(lines).toMatch(MOVED);
      expect(lines).not.toContain('please report it');
    });

    it('names a cluster two members moved once, with both', async () => {
      setUp(false, false);
      state.resources['Reader'] = structuredClone(state.resources['Writer']!);
      const rows = (await revert()).split('\n').filter((line) => line.includes('now differs from cdkd state'));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toContain('cdkd reverted Reader, Writer.');
      expect(logged.lines.join('\n')).toContain('1 differ where nothing drifted before');
    });

    it('restores a cluster that drifted with it', async () => {
      setUp(true, false);
      const lines = await revert();
      expect(await drifted()).toEqual([]);
      expect(lines).not.toMatch(MOVED);
    });

    it('does not hold back what else drifted on the instance', async () => {
      setUp(false, false);
      clusterAfterWriteThrough = false;
      live.instance['PromotionTier'] = 5;
      await revert();
      expect(live.instance['PromotionTier']).toBe(1);
    });
  });

  it('leaves out the log exports an earlier baseline holds for the member', async () => {
    record({ earlierBaseline: true });
    editCluster(ROWS.find((r) => r.member === 'EnableCloudwatchLogsExports')!);
    expect(await drifted()).toEqual(['Cluster.EnableCloudwatchLogsExports']);
  });

  it('refuses the whole cluster revert when a key the instance writes changed too', async () => {
    record();
    live.cluster['AutoMinorVersionUpgrade'] = true;
    (state.resources['Cluster']!.observedProperties as Bag)['AutoMinorVersionUpgrade'] = false;
    editCluster(ROWS.find((r) => r.member === 'DeletionProtection')!);
    await runDrift(['--revert', '--yes']);
    expect(sent('ModifyDBClusterCommand')).toEqual([]);
    expect(logged.lines.join('\n')).toContain(
      'possible sibling writer AWS::RDS::DBInstance in this stack may manage AutoMinorVersionUpgrade'
    );
  });
});

describe('what a member instance has of its own (go-to-k/cdkd#9605)', () => {
  it.each(OWN_ROWS.map((r) => [r.member, r] as const))(
    '%s is reported and reverted beside a changed cluster, without a cluster setting in the call',
    async (_name, r) => {
      record({ at: 'unmanaged' });
      live.instance[r.field] = r.edited;
      expect(await drifted()).toEqual([`Writer.${r.member}`]);
      await runDrift(['--revert', '--yes']);
      const calls = sent('ModifyDBInstanceCommand');
      expect(calls).toHaveLength(1);
      expect(Object.keys(calls[0]!).filter((name) => REFUSED_INPUTS.includes(name))).toEqual([]);
      expect(live.instance[r.field]).toEqual(r.recorded);
    }
  );

  it('still sends an instance outside a cluster its protection, port and groups', async () => {
    record({ standalone: true });
    live.instance['PromotionTier'] = 5;
    await runDrift(['--revert', '--yes']);
    expect(sent('ModifyDBInstanceCommand')).toEqual([
      expect.objectContaining({
        DeletionProtection: false,
        DBPortNumber: 5432,
        EnableIAMDatabaseAuthentication: false,
        VpcSecurityGroupIds: ['sg-1'],
      }),
    ]);
  });

  it.each([['AWS::DocDB::DBInstance'], ['AWS::Neptune::DBInstance'], ['AWS::RDS::DBCluster']])(
    'leaves %s alone',
    (resourceType) => {
      const resources = { Cluster: clusterRecord() };
      const keys = (type: string) =>
        keysReportedOnCluster({ resourceType: type, properties: {} }, MEMBER_DECLARED, resources);
      expect(keys(resourceType)).toEqual([]);
      expect(keys('AWS::RDS::DBInstance')).not.toEqual([]);
    }
  );
});
