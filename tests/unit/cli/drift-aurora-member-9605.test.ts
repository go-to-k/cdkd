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

const mockGetState = vi.fn<() => Promise<{ state: StackState; etag: string } | null>>();
const saved = vi.hoisted(() => vi.fn());
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getState: mockGetState,
    listStacks: vi.fn(async () => [{ stackName: 'TestStack', region: 'us-east-1' }]),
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
import {
  clearWriteOnlyDriftPathsCache,
  undeclaredUncomparedDriftKeys,
} from '../../../src/cli/commands/drift/baseline-keys.js';
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { clusterManagedMemberKeys } from '../../../src/provisioning/providers/rds/cluster-managed-member-keys.js';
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

function record(options: {
  member?: Bag;
  cluster?: Bag;
  clusterElsewhere?: boolean;
  standalone?: boolean;
}): void {
  const { DBClusterIdentifier, ...standalone } = MEMBER_DECLARED;
  const member = { ...(options.standalone ? standalone : MEMBER_DECLARED), ...options.member };
  if (options.standalone) delete live.instance['DBClusterIdentifier'];
  const resources: Record<string, ResourceState> = {
    Writer: {
      physicalId: 'i-1',
      resourceType: 'AWS::RDS::DBInstance',
      properties: member,
      observedProperties: {
        ...member,
        DBInstanceIdentifier: 'i-1',
        AssociatedRoles: [],
        Tags: [],
        ManageMasterUserPassword: true,
        ...valuesOf([...ROWS, ...OWN_ROWS], 'member'),
      },
    } as unknown as ResourceState,
  };
  if (options.clusterElsewhere !== true && options.standalone !== true) {
    const declared = { ...CLUSTER_DECLARED, ...options.cluster };
    resources['Cluster'] = {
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
  }
  state = {
    version: 3,
    stackName: 'TestStack',
    region: 'us-east-1',
    resources,
    outputs: {},
    lastModified: 0,
  } as unknown as StackState;
}

/** `<logical id>.<top-level key>` of everything `cdkd drift` reports. */
async function drifted(): Promise<string[]> {
  const out = await runDrift(['--json']);
  const [report] = JSON.parse(out) as Array<{
    drifted: Array<{ logicalId: string; changes: Array<{ path: string }> }>;
  }>;
  return [
    ...new Set(
      report!.drifted.flatMap((d) => d.changes.map((c) => `${d.logicalId}.${c.path.split('.')[0]}`))
    ),
  ].sort();
}

let exitSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  logged.lines.length = 0;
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
  mockGetState.mockReset().mockImplementation(async () => ({ state, etag: '"etag-1"' }));
  saved.mockReset().mockResolvedValue('"etag-2"');
  rdsSend.mockReset().mockImplementation(async (cmd: { constructor: { name: string }; input: Bag }) => {
    switch (cmd.constructor.name) {
      case 'DescribeDBInstancesCommand':
        return { DBInstances: [structuredClone({ ...live.instance })] };
      case 'DescribeDBClustersCommand':
        return { DBClusters: [structuredClone(live.cluster)] };
      case 'ListTagsForResourceCommand':
        return { TagList: [] };
      case 'ModifyDBInstanceCommand': {
        const refused = REFUSED_INPUTS.filter((name) => cmd.input[name] !== undefined);
        if (live.instance['DBClusterIdentifier'] !== undefined && refused.length > 0) {
          throw Object.assign(
            new Error(`The specified DB Instance is a member of a cluster. ${refused.join(' ')}`),
            { name: 'InvalidParameterCombination' }
          );
        }
        applyModify(live.instance, cmd.input);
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
    expect(ROWS.map((r) => r.member).sort()).toEqual([...clusterManagedMemberKeys(MEMBER_DECLARED)].sort());
  });

  it('starts drift-clean', async () => {
    record({});
    expect(await drifted()).toEqual([]);
  });

  describe.each(ROWS.map((r) => [r.member, r] as const))('%s', (_name, r) => {
    const onCluster = r.cluster === undefined ? [] : [`Cluster.${r.cluster}`];

    it('is reported once, on a cluster of the same stack that does not declare it', async () => {
      record({});
      editCluster(r);
      expect(await drifted()).toEqual(onCluster);
    });

    it('is reported once, on a cluster of the same stack that declares it', async () => {
      record({ ...(r.cluster !== undefined && { cluster: { [r.cluster]: r.recorded } }) });
      editCluster(r);
      expect(await drifted()).toEqual(onCluster);
    });

    it('is not drift of a member whose cluster is in another stack', async () => {
      record({ clusterElsewhere: true });
      editCluster(r);
      expect(await drifted()).toEqual([]);
    });

    if (r.notRead !== true) {
      it('is still compared where the member declares it', async () => {
        record({ clusterElsewhere: true, member: { [r.member]: r.recorded } });
        changeOnMember(r);
        expect(await drifted()).toEqual([`Writer.${r.member}`]);
      });
    }

    it('is still compared on an instance outside a cluster', async () => {
      record({ standalone: true });
      changeOnMember(r);
      expect(await drifted()).toEqual([`Writer.${r.member}`]);
    });

    it('is left out on the Cloud Control route too', async () => {
      const compare = (properties: Bag) =>
        computeDriftChanges({
          resource: {
            physicalId: 'i-1',
            resourceType: 'AWS::RDS::DBInstance',
            provisionedBy: 'cc-api',
            properties,
            observedProperties: { ...properties, [r.member]: r.recorded },
          } as unknown as ResourceState,
          logicalId: 'Writer',
          provider: {} as ResourceProvider,
          comparisonBaseline: { ...properties, [r.member]: r.recorded },
          aws: { ...properties, [r.member]: r.edited },
          resolvePrincipalUniqueId: async () => undefined,
          readOnlyPathsLookup: Promise.resolve([]),
        });
      expect(await compare(MEMBER_DECLARED)).toEqual([]);
      const { DBClusterIdentifier: _cluster, ...standalone } = MEMBER_DECLARED;
      expect(await compare(standalone)).not.toEqual([]);
    });
  });

  it('--revert restores the cluster, sends the member nothing, and ends clean', async () => {
    record({});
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

  it('refuses the whole cluster revert when a key the instance writes changed too', async () => {
    record({});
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
      record({ clusterElsewhere: true });
      for (const shared of ROWS) editCluster(shared);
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

  it.each([
    ['AWS::DocDB::DBInstance'],
    ['AWS::Neptune::DBInstance'],
    ['AWS::RDS::DBCluster'],
  ])('leaves %s alone', (type) => {
    expect(undeclaredUncomparedDriftKeys(type, MEMBER_DECLARED)).toEqual([]);
  });

  it.each([[undefined], [null], ['']])('reads a DBClusterIdentifier of %j as no cluster', (value) => {
    expect(undeclaredUncomparedDriftKeys('AWS::RDS::DBInstance', { DBClusterIdentifier: value })).toEqual([]);
  });
});
