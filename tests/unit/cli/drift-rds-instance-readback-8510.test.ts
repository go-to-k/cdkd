import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';

// go-to-k/cdkd#8510: DescribeDBInstanceAutomatedBackups (the call the read
// already makes for an instance that replicates its backups) returns the
// replication's KmsKeyId, and DescribeDBInstances returns MasterUserSecret,
// whose presence IS the managed master password (CloudFormation's DBInstance
// read handler maps `masterUserSecret() != null`). Real `cdkd drift`, real RDS
// provider, a mocked RDS client.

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
const rdsRegions = vi.hoisted(() => [] as string[]);
vi.mock('@aws-sdk/client-rds', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-rds')>()),
  RDSClient: function RDSClient(config?: { region?: string }) {
    const region = config?.region ?? 'us-east-1';
    return {
      send: (cmd: unknown) => {
        rdsRegions.push(region);
        return rdsSend(cmd, region);
      },
      config: { region: async () => region },
      destroy: () => {},
    };
  },
}));
const kmsSend = vi.hoisted(() => vi.fn());
vi.mock('@aws-sdk/client-kms', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-kms')>()),
  KMSClient: function KMSClient(config?: { region?: string }) {
    const region = config?.region ?? 'us-east-1';
    return { send: (cmd: unknown) => kmsSend(cmd, region), destroy: () => {} };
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
import { RDSProvider } from '../../../src/provisioning/providers/rds-provider.js';

const ACCOUNT = '000000000000';
const INSTANCE_ARN = `arn:aws:rds:us-east-1:${ACCOUNT}:db:db-1`;
const CLUSTER_ARN = `arn:aws:rds:us-east-1:${ACCOUNT}:cluster:c-1`;
const REPLICATION_ARN = `arn:aws:rds:us-west-2:${ACCOUNT}:auto-backup:ab-1`;
const KEY_ID = '1234abcd-12ab-34cd-56ef-1234567890ab';
const KEY_ARN = `arn:aws:kms:us-west-2:${ACCOUNT}:key/${KEY_ID}`;
const OTHER_KEY_ARN = `arn:aws:kms:us-west-2:${ACCOUNT}:key/9999abcd-12ab-34cd-56ef-1234567890ab`;
const SOURCE_ARN = `arn:aws:rds:us-east-1:${ACCOUNT}:db:source-1`;

const live = vi.hoisted(() => ({
  instance: {} as Record<string, unknown>,
  cluster: {} as Record<string, unknown>,
  backup: undefined as Record<string, unknown> | undefined,
}));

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

const sent = (name: string) =>
  rdsSend.mock.calls
    .map(([cmd]) => cmd as { constructor: { name: string }; input: Record<string, unknown> })
    .filter((cmd) => cmd.constructor.name === name)
    .map((cmd) => cmd.input);

let exitSpy: ReturnType<typeof vi.spyOn>;
const exitCode = (): number | undefined => {
  const calls = exitSpy.mock.calls;
  return calls.length === 0 ? 0 : (calls[calls.length - 1]![0] as number | undefined);
};
const driftedPaths = (out: string): string[] => {
  const [report] = JSON.parse(out) as Array<{ drifted: Array<{ changes: Array<{ path: string }> }> }>;
  return report!.drifted.flatMap((d) => d.changes.map((c) => c.path)).sort();
};

const INSTANCE_BASE = {
  DBInstanceIdentifier: 'db-1',
  DBInstanceClass: 'db.t4g.micro',
  Engine: 'postgres',
};
const CLUSTER_BASE = {
  DBClusterIdentifier: 'c-1',
  Engine: 'aurora-postgresql',
  EngineVersion: '17.9',
  MasterUsername: 'probeuser',
};

/** A record captured before go-to-k/cdkd#8510: none of the newly read members. */
const LEGACY_INSTANCE_OBSERVED = {
  ...INSTANCE_BASE,
  AssociatedRoles: [],
  Tags: [],
};

const stackOf = (
  logicalId: string,
  resourceType: string,
  physicalId: string,
  properties: Record<string, unknown>,
  extra: Partial<ResourceState>
) => ({
  state: {
    version: 3,
    stackName: 'TestStack',
    region: 'us-east-1',
    resources: {
      [logicalId]: { physicalId, resourceType, properties, ...extra } as ResourceState,
    },
    outputs: {},
    lastModified: 0,
  } as StackState,
  etag: '"etag-1"',
});
const instance = (properties: Record<string, unknown>, extra: Partial<ResourceState> = {}) =>
  stackOf('I', 'AWS::RDS::DBInstance', 'db-1', { ...INSTANCE_BASE, ...properties }, extra);
const cluster = (properties: Record<string, unknown>, extra: Partial<ResourceState> = {}) =>
  stackOf('C', 'AWS::RDS::DBCluster', 'c-1', { ...CLUSTER_BASE, ...properties }, extra);

/**
 * What a Modify call changes, as RDS applies it. RDS refuses turning the
 * managed password off without a new password, and takes a secret KMS key only
 * while turning it on.
 */
function applyModify(target: Record<string, unknown>, input: Record<string, unknown>): void {
  if (input['ManageMasterUserPassword'] === false && input['MasterUserPassword'] === undefined) {
    throw Object.assign(new Error('MasterUserPassword is required'), {
      name: 'InvalidParameterCombination',
    });
  }
  if (
    input['MasterUserSecretKmsKeyId'] !== undefined &&
    input['ManageMasterUserPassword'] !== true
  ) {
    throw Object.assign(new Error('MasterUserSecretKmsKeyId needs ManageMasterUserPassword'), {
      name: 'InvalidParameterCombination',
    });
  }
  if (typeof input['BackupRetentionPeriod'] === 'number') {
    target['BackupRetentionPeriod'] = input['BackupRetentionPeriod'];
  }
  if (input['ManageMasterUserPassword'] === true) {
    target['MasterUserSecret'] = {
      SecretArn: 'arn:secret',
      SecretStatus: 'active',
      KmsKeyId: input['MasterUserSecretKmsKeyId'] ?? 'k',
    };
  }
  if (input['ManageMasterUserPassword'] === false) delete target['MasterUserSecret'];
}

/** The instance replicating its backups to us-west-2 under `kmsKeyId`. */
function replicating(kmsKeyId: string | undefined): void {
  live.instance['DBInstanceAutomatedBackupsReplications'] = [
    { DBInstanceAutomatedBackupsArn: REPLICATION_ARN },
  ];
  live.backup = {
    DBInstanceAutomatedBackupsArn: REPLICATION_ARN,
    BackupRetentionPeriod: 1,
    Status: 'replicating',
    ...(kmsKeyId !== undefined && { KmsKeyId: kmsKeyId, Encrypted: true }),
  };
}

beforeEach(() => {
  logged.lines.length = 0;
  rdsRegions.length = 0;
  live.instance = {
    ...INSTANCE_BASE,
    DBInstanceArn: INSTANCE_ARN,
    DBInstanceStatus: 'available',
    StorageEncrypted: true,
    AssociatedRoles: [],
  };
  live.cluster = {
    ...CLUSTER_BASE,
    DBClusterArn: CLUSTER_ARN,
    Status: 'available',
    VpcSecurityGroups: [],
    AssociatedRoles: [],
    DBClusterMembers: [],
  };
  live.backup = undefined;
  clearWriteOnlyDriftPathsCache();
  registry.provider = new RDSProvider();
  (registry.provider as unknown as { sleep: (ms: number) => Promise<void> }).sleep = async () => {};
  saved.mockReset().mockResolvedValue('"etag-2"');
  kmsSend.mockReset().mockImplementation(async (cmd: { input: { KeyId?: string } }, region) => {
    if (cmd.input.KeyId === 'alias/replica' && region === 'us-west-2') {
      return { KeyMetadata: { Arn: KEY_ARN, KeyId: KEY_ID } };
    }
    throw Object.assign(new Error('Alias is not found.'), { name: 'NotFoundException' });
  });
  rdsSend.mockReset().mockImplementation(
    async (cmd: { constructor: { name: string }; input: Record<string, unknown> }, region) => {
      switch (cmd.constructor.name) {
        case 'StopDBInstanceAutomatedBackupsReplicationCommand':
          live.instance['DBInstanceAutomatedBackupsReplications'] = [];
          return {};
        case 'StartDBInstanceAutomatedBackupsReplicationCommand':
          live.instance['DBInstanceAutomatedBackupsReplications'] = [
            { DBInstanceAutomatedBackupsArn: REPLICATION_ARN.replace('us-west-2', String(region)) },
          ];
          live.backup = { ...live.backup, KmsKeyId: cmd.input['KmsKeyId'] };
          return {};
        case 'DescribeDBInstancesCommand':
          return { DBInstances: [structuredClone(live.instance)] };
        case 'DescribeDBClustersCommand':
          return { DBClusters: [structuredClone(live.cluster)] };
        case 'DescribeDBInstanceAutomatedBackupsCommand':
          return { DBInstanceAutomatedBackups: live.backup ? [structuredClone(live.backup)] : [] };
        case 'ListTagsForResourceCommand':
          return { TagList: [] };
        case 'DescribeGlobalClustersCommand':
          return { GlobalClusters: [] };
        case 'ModifyDBInstanceCommand':
          applyModify(live.instance, cmd.input);
          return { DBInstance: structuredClone(live.instance) };
        case 'ModifyDBClusterCommand':
          applyModify(live.cluster, cmd.input);
          return { DBCluster: structuredClone(live.cluster) };
        default:
          return {};
      }
    }
  );
  exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
    throw new Error('__exit__');
  }) as never);
});
afterEach(() => {
  exitSpy.mockRestore();
});

describe('AWS::RDS::DBInstance AutomaticBackupReplicationKmsKeyId (go-to-k/cdkd#8510)', () => {
  const REPLICATION = {
    AutomaticBackupReplicationRegion: 'us-west-2',
    AutomaticBackupReplicationRetentionPeriod: 1,
  };
  /** A baseline captured after the read mapped it. */
  const current = (members: Record<string, unknown>) => ({
    observedProperties: { ...LEGACY_INSTANCE_OBSERVED, ...REPLICATION, ...members },
  });

  describe.each([
    ['a template baseline', () => ({})],
    ['an observed baseline', current],
  ] as const)('%s', (_label, extraOf) => {
    it('a declared key, read back as the same key ARN, is clean', async () => {
      replicating(KEY_ARN);
      mockGetState.mockResolvedValue(
        instance(
          { ...REPLICATION, AutomaticBackupReplicationKmsKeyId: KEY_ARN },
          extraOf({ AutomaticBackupReplicationKmsKeyId: KEY_ARN })
        )
      );
      expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    });

    it('a declared key the replication no longer uses is drift', async () => {
      replicating(OTHER_KEY_ARN);
      mockGetState.mockResolvedValue(
        instance(
          { ...REPLICATION, AutomaticBackupReplicationKmsKeyId: KEY_ARN },
          extraOf({ AutomaticBackupReplicationKmsKeyId: KEY_ARN })
        )
      );
      expect(driftedPaths(await runDrift(['--json']))).toEqual([
        'AutomaticBackupReplicationKmsKeyId',
      ]);
    });
  });

  it('a template baseline: a bare key id or an alias of the live key is clean, the alias resolved in the destination region', async () => {
    replicating(KEY_ARN);
    for (const declared of [KEY_ID, `key/${KEY_ID}`, 'alias/replica']) {
      kmsSend.mockClear();
      mockGetState.mockResolvedValue(
        instance({ ...REPLICATION, AutomaticBackupReplicationKmsKeyId: declared })
      );
      expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
      expect(kmsSend.mock.calls.map(([, region]) => region)).toEqual(
        declared.startsWith('alias/') ? ['us-west-2'] : []
      );
    }
  });

  it('a template baseline: an alias KMS cannot resolve is drift, with a warning', async () => {
    replicating(KEY_ARN);
    mockGetState.mockResolvedValue(
      instance({ ...REPLICATION, AutomaticBackupReplicationKmsKeyId: 'alias/missing' })
    );
    expect(driftedPaths(await runDrift(['--json']))).toEqual(['AutomaticBackupReplicationKmsKeyId']);
    expect(logged.lines.join('\n')).toMatch(/Could not resolve the declared KMS alias alias\/missing/);
  });

  it('a key the template never declares (an unencrypted or undeclared replication) is not drift', async () => {
    replicating(KEY_ARN);
    for (const extra of [{}, { observedProperties: LEGACY_INSTANCE_OBSERVED }, current({})]) {
      mockGetState.mockResolvedValue(instance(REPLICATION, extra));
      expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    }
  });

  it('a baseline captured before the read mapped it is compared with the template there', async () => {
    replicating(OTHER_KEY_ARN);
    mockGetState.mockResolvedValue(
      instance(
        { ...REPLICATION, AutomaticBackupReplicationKmsKeyId: KEY_ARN },
        { observedProperties: { ...LEGACY_INSTANCE_OBSERVED, ...REPLICATION } }
      )
    );
    expect(driftedPaths(await runDrift(['--json']))).toEqual([
      'AutomaticBackupReplicationKmsKeyId',
    ]);
  });

  it('the key costs no call on an instance that does not replicate', async () => {
    mockGetState.mockResolvedValue(instance({}));
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    expect(sent('DescribeDBInstanceAutomatedBackupsCommand')).toEqual([]);
  });

  it('a revert restarts the replication with the recorded key', async () => {
    replicating(OTHER_KEY_ARN);
    mockGetState.mockResolvedValue(
      instance(
        { ...REPLICATION, AutomaticBackupReplicationKmsKeyId: KEY_ARN },
        current({ AutomaticBackupReplicationKmsKeyId: KEY_ARN })
      )
    );
    await runDrift(['--revert', '--yes']);
    expect(sent('StartDBInstanceAutomatedBackupsReplicationCommand')).toEqual([
      expect.objectContaining({ KmsKeyId: KEY_ARN }),
    ]);
  });

  it('a revert moving the replication back to another region sends the declared key, never the live one of the old region', async () => {
    // Moved out of band to eu-west-1; the baseline predates the key's read.
    live.instance['DBInstanceAutomatedBackupsReplications'] = [
      { DBInstanceAutomatedBackupsArn: REPLICATION_ARN.replace('us-west-2', 'eu-west-1') },
    ];
    live.backup = {
      BackupRetentionPeriod: 1,
      KmsKeyId: KEY_ARN.replace('us-west-2', 'eu-west-1'),
      Encrypted: true,
    };
    mockGetState.mockResolvedValue(
      instance(
        { ...REPLICATION, AutomaticBackupReplicationKmsKeyId: KEY_ARN },
        { observedProperties: { ...LEGACY_INSTANCE_OBSERVED, ...REPLICATION } }
      )
    );
    await runDrift(['--revert', '--yes']);
    expect(sent('StopDBInstanceAutomatedBackupsReplicationCommand')).toHaveLength(1);
    expect(sent('StartDBInstanceAutomatedBackupsReplicationCommand')).toEqual([
      expect.objectContaining({ KmsKeyId: KEY_ARN }),
    ]);
  });
});

describe('AWS::RDS::DBInstance SourceDBInstanceIdentifier (go-to-k/cdkd#8510)', () => {
  const current = (members: Record<string, unknown>) => ({
    observedProperties: { ...LEGACY_INSTANCE_OBSERVED, ...members },
  });

  it('a declared bare or upper-case source is clean against the replica RDS reports', async () => {
    live.instance['ReadReplicaSourceDBInstanceIdentifier'] = 'source-1';
    for (const declared of ['source-1', 'SOURCE-1', SOURCE_ARN]) {
      for (const extra of [{}, current({ SourceDBInstanceIdentifier: SOURCE_ARN })]) {
        mockGetState.mockResolvedValue(
          instance({ SourceDBInstanceIdentifier: declared }, extra)
        );
        expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
      }
    }
  });

  it('a replica promoted out of band is drift', async () => {
    for (const extra of [{}, current({ SourceDBInstanceIdentifier: SOURCE_ARN })]) {
      mockGetState.mockResolvedValue(instance({ SourceDBInstanceIdentifier: 'source-1' }, extra));
      expect(driftedPaths(await runDrift(['--json']))).toEqual(['SourceDBInstanceIdentifier']);
    }
  });

  it('a revert of a replica promoted out of band is refused before any write, and the baseline keeps the source', async () => {
    live.instance['BackupRetentionPeriod'] = 7;
    mockGetState.mockResolvedValue(
      instance(
        { SourceDBInstanceIdentifier: SOURCE_ARN, BackupRetentionPeriod: 1 },
        current({ SourceDBInstanceIdentifier: SOURCE_ARN, BackupRetentionPeriod: 1 })
      )
    );
    await runDrift(['--revert', '--yes']);
    expect(sent('ModifyDBInstanceCommand')).toEqual([]);
    expect(logged.lines.join('\n')).toMatch(
      /cannot restore SourceDBInstanceIdentifier.*cdkd drift --accept/
    );
    expect(exitCode()).not.toBe(0);
    for (const call of saved.mock.calls) {
      const state = call[2] as StackState;
      expect(state.resources['I']?.observedProperties?.['SourceDBInstanceIdentifier']).toBe(
        SOURCE_ARN
      );
    }
  });
});

describe('ManageMasterUserPassword (go-to-k/cdkd#8510)', () => {
  const SECRET = {
    SecretArn: `arn:aws:secretsmanager:us-east-1:${ACCOUNT}:secret:rds!db-1`,
    SecretStatus: 'active',
    KmsKeyId: `arn:aws:kms:us-east-1:${ACCOUNT}:key/${KEY_ID}`,
  };

  describe.each([
    ['DBInstance', instance, () => live.instance, LEGACY_INSTANCE_OBSERVED],
    [
      'DBCluster',
      cluster,
      () => live.cluster,
      { ...CLUSTER_BASE, VpcSecurityGroupIds: [], AssociatedRoles: [], StorageType: 'aurora', Tags: [] },
    ],
  ] as const)('%s', (_label, record, liveOf, legacy) => {
    it('a template baseline declaring the managed password, with its secret live, is clean', async () => {
      liveOf()['MasterUserSecret'] = SECRET;
      for (const declared of [true, 'true']) {
        mockGetState.mockResolvedValue(record({ ManageMasterUserPassword: declared }));
        expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
      }
    });

    it('a cdkd import record (no observed baseline) declaring it is clean', async () => {
      liveOf()['MasterUserSecret'] = SECRET;
      mockGetState.mockResolvedValue(
        record({ ManageMasterUserPassword: true }, { observedProperties: undefined })
      );
      expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    });

    it('a declared managed password turned off out of band is drift', async () => {
      for (const extra of [
        {},
        { observedProperties: { ...legacy, ManageMasterUserPassword: true } },
      ]) {
        mockGetState.mockResolvedValue(record({ ManageMasterUserPassword: true }, extra));
        expect(driftedPaths(await runDrift(['--json']))).toEqual(['ManageMasterUserPassword']);
      }
    });

    it('declared off with no secret live is clean; an undeclared one is never drift', async () => {
      mockGetState.mockResolvedValue(record({ ManageMasterUserPassword: false }));
      expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
      liveOf()['MasterUserSecret'] = SECRET;
      for (const extra of [{}, { observedProperties: legacy }]) {
        mockGetState.mockResolvedValue(record({}, extra));
        expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
      }
    });

    it('a revert of an unrelated drift never sends an undeclared managed password', async () => {
      // Captured unmanaged; the password was put under management out of band.
      liveOf()['MasterUserSecret'] = SECRET;
      liveOf()['BackupRetentionPeriod'] = 7;
      mockGetState.mockResolvedValue(
        record(
          { BackupRetentionPeriod: 1 },
          {
            observedProperties: {
              ...legacy,
              BackupRetentionPeriod: 1,
              ManageMasterUserPassword: false,
            },
          }
        )
      );
      expect(driftedPaths(await runDrift(['--json']))).toEqual(['BackupRetentionPeriod']);
      await runDrift(['--revert', '--yes']);
      const modifies = [...sent('ModifyDBInstanceCommand'), ...sent('ModifyDBClusterCommand')];
      expect(modifies.length).toBeGreaterThan(0);
      for (const input of modifies) expect(input).not.toHaveProperty('ManageMasterUserPassword');
    });

    it('a revert of a declared managed password turned off out of band turns it back on', async () => {
      mockGetState.mockResolvedValue(
        record(
          { ManageMasterUserPassword: true },
          { observedProperties: { ...legacy, ManageMasterUserPassword: true } }
        )
      );
      await runDrift(['--revert', '--yes']);
      const modifies = [...sent('ModifyDBInstanceCommand'), ...sent('ModifyDBClusterCommand')];
      expect(modifies).toContainEqual(expect.objectContaining({ ManageMasterUserPassword: true }));
    });

    it('a revert of a declared false turned on out of band is refused before any write', async () => {
      liveOf()['MasterUserSecret'] = SECRET;
      mockGetState.mockResolvedValue(
        record(
          { ManageMasterUserPassword: false, MasterUserPassword: 'not-a-real-password-1' },
          { observedProperties: { ...legacy, ManageMasterUserPassword: false } }
        )
      );
      expect(driftedPaths(await runDrift(['--json']))).toEqual(['ManageMasterUserPassword']);
      exitSpy.mockClear();
      await runDrift(['--revert', '--yes']);
      expect([...sent('ModifyDBInstanceCommand'), ...sent('ModifyDBClusterCommand')]).toEqual([]);
      expect(logged.lines.join('\n')).toMatch(
        /cannot restore ManageMasterUserPassword: false.*cdkd drift --accept/
      );
      expect(exitCode()).not.toBe(0);
    });

    it('a revert restoring a recorded secret with no declared managed password is refused before any write', async () => {
      mockGetState.mockResolvedValue(
        record({}, { observedProperties: { ...legacy, MasterUserSecret: { KmsKeyId: SECRET.KmsKeyId } } })
      );
      expect(driftedPaths(await runDrift(['--json']))).toEqual(['MasterUserSecret']);
      exitSpy.mockClear();
      await runDrift(['--revert', '--yes']);
      expect([...sent('ModifyDBInstanceCommand'), ...sent('ModifyDBClusterCommand')]).toEqual([]);
      expect(logged.lines.join('\n')).toMatch(/cannot restore MasterUserSecret.*cdkd drift --accept/);
      expect(exitCode()).not.toBe(0);
    });

    it('a baseline captured before the read mapped it takes the declared value', async () => {
      liveOf()['MasterUserSecret'] = SECRET;
      mockGetState.mockResolvedValue(
        record({ ManageMasterUserPassword: true }, { observedProperties: legacy })
      );
      expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
      delete liveOf()['MasterUserSecret'];
      expect(driftedPaths(await runDrift(['--json']))).toEqual(['ManageMasterUserPassword']);
    });

    it('a revert from a baseline captured before the read mapped it turns the declared managed password back on', async () => {
      // The pre-#8535 capture recorded the secret but no ManageMasterUserPassword;
      // the managed password was then turned off out of band.
      mockGetState.mockResolvedValue(
        record(
          { ManageMasterUserPassword: true },
          { observedProperties: { ...legacy, MasterUserSecret: { KmsKeyId: SECRET.KmsKeyId } } }
        )
      );
      expect(driftedPaths(await runDrift(['--json']))).toEqual([
        'ManageMasterUserPassword',
        'MasterUserSecret',
      ]);
      exitSpy.mockClear();
      await runDrift(['--revert', '--yes']);
      const modifies = [...sent('ModifyDBInstanceCommand'), ...sent('ModifyDBClusterCommand')];
      expect(modifies).toEqual([
        expect.objectContaining({
          ManageMasterUserPassword: true,
          MasterUserSecretKmsKeyId: SECRET.KmsKeyId,
        }),
      ]);
      expect(liveOf()['MasterUserSecret']).toBeDefined();
      expect(exitCode()).toBe(0);
    });
  });
});

describe('the other RDS members no Describe call returns (go-to-k/cdkd#8535 class sweep)', () => {
  it.each([
    ['DBInstance MasterUserAuthenticationType', () => instance({ MasterUserAuthenticationType: 'password' })],
    ['DBInstance MasterUserPassword', () => instance({ MasterUserPassword: 'not-a-real-password-1' })],
    ['DBCluster MasterUserAuthenticationType', () => cluster({ MasterUserAuthenticationType: 'password' })],
    ['DBCluster MasterUserPassword', () => cluster({ MasterUserPassword: 'not-a-real-password-1' })],
  ])('a template baseline declaring the %s is clean', async (_label, record) => {
    mockGetState.mockResolvedValue(record());
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
  });
});

describe('AWS::RDS::DBCluster ClusterScalabilityType limitless (go-to-k/cdkd#8510)', () => {
  it('a declared limitless cluster, read back as the SDK model spells it, is clean; standard is drift', async () => {
    live.cluster['ClusterScalabilityType'] = 'limitless';
    for (const extra of [
      {},
      { observedProperties: { ...CLUSTER_BASE, ClusterScalabilityType: 'limitless' } },
    ]) {
      mockGetState.mockResolvedValue(cluster({ ClusterScalabilityType: 'limitless' }, extra));
      expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    }
    delete live.cluster['ClusterScalabilityType'];
    mockGetState.mockResolvedValue(cluster({ ClusterScalabilityType: 'limitless' }));
    expect(driftedPaths(await runDrift(['--json']))).toEqual(['ClusterScalabilityType']);
  });
});
