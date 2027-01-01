import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';

// go-to-k/cdkd#8510: DescribeDBClusters returns a DocDB or Neptune cluster's
// AvailabilityZones and a DocDB cluster's MasterUserSecret.KmsKeyId, and
// DescribeGlobalClusters names the global cluster a DocDB cluster is a member
// of; the SDK reads now map them, compared only where the template declares
// them. Real `cdkd drift`, real DocDB / Neptune providers, mocked clients
// answering as AWS did (us-east-1, 2026-12-17, throwaway clusters with no
// instances): a declared [us-east-1a, us-east-1b] read back as
// [us-east-1c, us-east-1a, us-east-1b] on both engines; a managed secret
// declared with `alias/aws/secretsmanager` read back the key's ARN; a global
// cluster made from a DocDB cluster listed it as a member by its ARN (the bare
// global id, looked up in any case), and not once detached; ModifyDBCluster
// refused a new MasterUserSecretKmsKeyId on a managed secret.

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

const dbSend = vi.hoisted(() => vi.fn());
const kmsSend = vi.hoisted(() => vi.fn());
vi.mock('@aws-sdk/client-docdb', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-docdb')>()),
  DocDBClient: function DocDBClient() {
    return { send: dbSend, config: { region: async () => 'us-east-1' } };
  },
}));
vi.mock('@aws-sdk/client-neptune', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-neptune')>()),
  NeptuneClient: function NeptuneClient() {
    return { send: dbSend, config: { region: async () => 'us-east-1' } };
  },
}));
vi.mock('@aws-sdk/client-kms', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-kms')>()),
  KMSClient: function KMSClient() {
    return { send: kmsSend, config: {} };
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
import { DocDBProvider } from '../../../src/provisioning/providers/docdb-provider.js';
import { NeptuneProvider } from '../../../src/provisioning/providers/neptune-provider.js';

const CLUSTER_ARN = 'arn:aws:rds:us-east-1:000000000000:cluster:c-1';
const KEY_ID = '6419a4af-eac7-4cb3-babe-297fdceba8a1';
const KEY_ARN = `arn:aws:kms:us-east-1:000000000000:key/${KEY_ID}`;
const OTHER_KEY_ARN = 'arn:aws:kms:us-east-1:000000000000:key/11111111-2222-3333-4444-555555555555';
const GLOBAL_ARN = 'arn:aws:rds::000000000000:global-cluster:g-1';
const MEASURED_ZONES = ['us-east-1c', 'us-east-1a', 'us-east-1b'];

const live = vi.hoisted(() => ({
  cluster: {} as Record<string, unknown>,
  globals: [] as Array<{ GlobalClusterIdentifier: string; GlobalClusterMembers: unknown[] }>,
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
  dbSend.mock.calls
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

const member = () =>
  live.globals.push({
    GlobalClusterIdentifier: 'g-1',
    GlobalClusterMembers: [{ DBClusterArn: CLUSTER_ARN, IsWriter: true }],
  });

function stack(
  resourceType: string,
  properties: Record<string, unknown>,
  extra: Partial<ResourceState> = {}
): { state: StackState; etag: string } {
  return {
    state: {
      version: 3,
      stackName: 'TestStack',
      region: 'us-east-1',
      resources: {
        C: {
          physicalId: 'c-1',
          resourceType,
          properties: { DBClusterIdentifier: 'c-1', ...properties },
          ...extra,
        } as ResourceState,
      },
      outputs: {},
      lastModified: 0,
    } as StackState,
    etag: '"etag-1"',
  };
}

beforeEach(() => {
  logged.lines.length = 0;
  live.globals = [];
  clearWriteOnlyDriftPathsCache();
  saved.mockReset().mockResolvedValue('"etag-2"');
  dbSend.mockReset().mockImplementation(
    async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
      switch (cmd.constructor.name) {
        case 'DescribeDBClustersCommand':
          return { DBClusters: [structuredClone(live.cluster)] };
        case 'ModifyDBClusterCommand': {
          if (cmd.input['MasterUserSecretKmsKeyId'] !== undefined) {
            throw Object.assign(
              new Error(
                "ModifyDBCluster input MasterUserSecretKmsKeyId is invalid. You can't change an existing master user secret KMS key."
              ),
              { name: 'InvalidParameterValue' }
            );
          }
          if (typeof cmd.input['BackupRetentionPeriod'] === 'number') {
            live.cluster['BackupRetentionPeriod'] = cmd.input['BackupRetentionPeriod'];
          }
          return { DBCluster: structuredClone(live.cluster) };
        }
        case 'ListTagsForResourceCommand':
          return { TagList: [] };
        case 'DescribeGlobalClustersCommand':
          return { GlobalClusters: structuredClone(live.globals) };
        default:
          return {};
      }
    }
  );
  kmsSend.mockReset().mockImplementation(async (cmd: { input: { KeyId?: string } }) => {
    if (cmd.input.KeyId === 'alias/my-key') return { KeyMetadata: { KeyId: KEY_ID, Arn: KEY_ARN } };
    throw Object.assign(new Error('Alias not found'), { name: 'NotFoundException' });
  });
  exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
    throw new Error('__exit__');
  }) as never);
});
afterEach(() => {
  exitSpy.mockRestore();
});

describe('AWS::DocDB::DBCluster members the reads return (go-to-k/cdkd#8510)', () => {
  const DOCDB = 'AWS::DocDB::DBCluster';
  /** A record captured before go-to-k/cdkd#8510: the read's other members, none of the three. */
  const LEGACY_OBSERVED = {
    DBClusterIdentifier: 'c-1',
    VpcSecurityGroupIds: [],
    CopyTagsToSnapshot: false,
    ManageMasterUserPassword: true,
    StorageType: 'standard',
    EnableCloudwatchLogsExports: [],
    Tags: [],
  };
  /** A baseline captured after the read mapped them: what it read at the deploy. */
  const current = (members: Record<string, unknown>) => ({
    observedProperties: {
      ...LEGACY_OBSERVED,
      AvailabilityZones: MEASURED_ZONES,
      MasterUserSecretKmsKeyId: KEY_ARN,
      ...members,
    },
  });
  const docdb = (properties: Record<string, unknown>, extra: Partial<ResourceState> = {}) =>
    stack(DOCDB, { ManageMasterUserPassword: true, ...properties }, extra);

  beforeEach(() => {
    registry.provider = new DocDBProvider();
    (registry.provider as unknown as { sleep: () => Promise<void> }).sleep = async () => {};
    live.cluster = {
      DBClusterIdentifier: 'c-1',
      DBClusterArn: CLUSTER_ARN,
      Status: 'available',
      VpcSecurityGroups: [],
      DBClusterMembers: [],
      AvailabilityZones: [...MEASURED_ZONES],
      MasterUserSecret: { SecretArn: 'arn:secret', SecretStatus: 'active', KmsKeyId: KEY_ARN },
    };
  });

  describe.each([
    ['a template baseline', () => ({})],
    ['an observed baseline', current],
  ] as const)('%s', (_label, extraOf) => {
    it('two declared zones, read back with the zone DocDB added, are clean', async () => {
      mockGetState.mockResolvedValue(
        docdb({ AvailabilityZones: ['us-east-1b', 'us-east-1a'] }, extraOf({}))
      );
      expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    });

    it('a declared global cluster, in another case or as an ARN, is clean while the cluster is its member', async () => {
      member();
      for (const declared of ['G-1', GLOBAL_ARN]) {
        mockGetState.mockResolvedValue(
          docdb({ GlobalClusterIdentifier: declared }, extraOf({ GlobalClusterIdentifier: 'g-1' }))
        );
        expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
      }
    });

    it('a declared global cluster the cluster was detached from out of band is drift', async () => {
      mockGetState.mockResolvedValue(
        docdb({ GlobalClusterIdentifier: 'g-1' }, extraOf({ GlobalClusterIdentifier: 'g-1' }))
      );
      expect(driftedPaths(await runDrift(['--json']))).toEqual(['GlobalClusterIdentifier']);
    });

    it('a secret key declared as an alias, a bare id or an ARN of the live key is clean', async () => {
      for (const declared of ['alias/my-key', KEY_ID, KEY_ARN]) {
        mockGetState.mockResolvedValue(
          docdb({ MasterUserSecretKmsKeyId: declared }, extraOf({}))
        );
        expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
      }
    });

    it('a secret key moved out of band is drift', async () => {
      (live.cluster['MasterUserSecret'] as Record<string, unknown>)['KmsKeyId'] = OTHER_KEY_ARN;
      mockGetState.mockResolvedValue(docdb({ MasterUserSecretKmsKeyId: KEY_ARN }, extraOf({})));
      expect(driftedPaths(await runDrift(['--json']))).toEqual(['MasterUserSecretKmsKeyId']);
    });
  });

  it('a template baseline: a declared zone the cluster does not hold is drift', async () => {
    mockGetState.mockResolvedValue(docdb({ AvailabilityZones: ['us-east-1a', 'us-east-1d'] }));
    expect(driftedPaths(await runDrift(['--json']))).toEqual(['AvailabilityZones']);
  });

  it('a template baseline: an alias naming another key, or one KMS cannot resolve, is drift', async () => {
    for (const declared of ['alias/my-key', 'alias/gone']) {
      (live.cluster['MasterUserSecret'] as Record<string, unknown>)['KmsKeyId'] =
        declared === 'alias/my-key' ? OTHER_KEY_ARN : KEY_ARN;
      mockGetState.mockResolvedValue(docdb({ MasterUserSecretKmsKeyId: declared }));
      expect(driftedPaths(await runDrift(['--json']))).toEqual(['MasterUserSecretKmsKeyId']);
    }
    // The unresolvable one says why.
    expect(logged.lines.join('\n')).toMatch(
      /Could not resolve the declared KMS alias alias\/gone .*kms:DescribeKey/
    );
  });

  it('zones, a membership and a secret key the template never declares are not drift, and list no global clusters', async () => {
    // A CDK GlobalCluster made from the cluster adopted it.
    member();
    for (const extra of [{}, { observedProperties: LEGACY_OBSERVED }, current({})]) {
      mockGetState.mockResolvedValue(docdb({}, extra));
      expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    }
    expect(sent('DescribeGlobalClustersCommand')).toEqual([]);
    expect(kmsSend).not.toHaveBeenCalled();
  });

  it('a secret key declared without ManageMasterUserPassword: true is not compared', async () => {
    delete live.cluster['MasterUserSecret'];
    mockGetState.mockResolvedValue(
      stack(DOCDB, { MasterUserSecretKmsKeyId: KEY_ARN, ManageMasterUserPassword: false })
    );
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
  });

  it("a restore's unapplied global cluster and a point-in-time restore's zones are not drift", async () => {
    for (const restore of [
      { SnapshotIdentifier: 'snap-1' },
      { SourceDBClusterIdentifier: 'src-1', UseLatestRestorableTime: true },
    ]) {
      mockGetState.mockResolvedValue(
        docdb({ ...restore, GlobalClusterIdentifier: 'g-1', AvailabilityZones: ['us-east-1d'] })
      );
      const paths = driftedPaths(await runDrift(['--json']));
      expect(paths).not.toContain('GlobalClusterIdentifier');
      if ('SourceDBClusterIdentifier' in restore) expect(paths).toEqual([]);
    }
  });

  it('a baseline captured before the read mapped them is compared with the template there', async () => {
    (live.cluster['MasterUserSecret'] as Record<string, unknown>)['KmsKeyId'] = OTHER_KEY_ARN;
    mockGetState.mockResolvedValue(
      docdb(
        {
          AvailabilityZones: ['us-east-1a', 'us-east-1d'],
          GlobalClusterIdentifier: 'g-1',
          MasterUserSecretKmsKeyId: KEY_ARN,
        },
        { observedProperties: LEGACY_OBSERVED }
      )
    );
    expect(driftedPaths(await runDrift(['--json']))).toEqual([
      'AvailabilityZones',
      'MasterUserSecretKmsKeyId',
    ]);
  });

  it('a revert of a secret key moved out of band is refused before any write', async () => {
    // Measured: DocumentDB refuses a key change on a managed secret.
    (live.cluster['MasterUserSecret'] as Record<string, unknown>)['KmsKeyId'] = OTHER_KEY_ARN;
    mockGetState.mockResolvedValue(docdb({ MasterUserSecretKmsKeyId: KEY_ARN }, current({})));
    await runDrift(['--revert', '--yes']);
    expect(sent('ModifyDBClusterCommand')).toEqual([]);
    expect(logged.lines.join('\n')).toMatch(
      /cannot restore MasterUserSecretKmsKeyId.*cdkd drift --accept/
    );
    expect(exitCode()).not.toBe(0);
  });

  it('a revert of another member leaves a secret key declared as an alias alone', async () => {
    live.cluster['BackupRetentionPeriod'] = 7;
    mockGetState.mockResolvedValue(
      docdb(
        { MasterUserSecretKmsKeyId: 'alias/my-key', BackupRetentionPeriod: 1 },
        current({ BackupRetentionPeriod: 1 })
      )
    );
    await runDrift(['--revert', '--yes']);
    expect(sent('ModifyDBClusterCommand')).toEqual([
      expect.not.objectContaining({ MasterUserSecretKmsKeyId: expect.anything() }),
    ]);
    expect(sent('ModifyDBClusterCommand')[0]).toMatchObject({ BackupRetentionPeriod: 1 });
    expect(exitCode()).toBe(0);
  });

  it('a revert of a membership detached out of band is refused before any write, and the baseline keeps it', async () => {
    live.cluster['BackupRetentionPeriod'] = 7;
    mockGetState.mockResolvedValue(
      docdb(
        { GlobalClusterIdentifier: 'g-1', BackupRetentionPeriod: 1 },
        current({ GlobalClusterIdentifier: 'g-1', BackupRetentionPeriod: 1 })
      )
    );
    await runDrift(['--revert', '--yes']);
    expect(sent('ModifyDBClusterCommand')).toEqual([]);
    expect(logged.lines.join('\n')).toMatch(/cannot restore GlobalClusterIdentifier.*cdkd drift --accept/);
    expect(exitCode()).not.toBe(0);
    for (const call of saved.mock.calls) {
      const state = call[2] as StackState;
      expect(state.resources['C']?.observedProperties?.['GlobalClusterIdentifier']).toBe('g-1');
    }
    expect(driftedPaths(await runDrift(['--json']))).toEqual([
      'BackupRetentionPeriod',
      'GlobalClusterIdentifier',
    ]);
  });

  it('a revert of a membership moved to another global cluster is refused too', async () => {
    live.globals.push({
      GlobalClusterIdentifier: 'g-2',
      GlobalClusterMembers: [{ DBClusterArn: CLUSTER_ARN }],
    });
    mockGetState.mockResolvedValue(
      docdb({ GlobalClusterIdentifier: 'g-1' }, current({ GlobalClusterIdentifier: 'g-1' }))
    );
    await runDrift(['--revert', '--yes']);
    expect(sent('ModifyDBClusterCommand')).toEqual([]);
    expect(sent('RemoveFromGlobalClusterCommand')).toEqual([]);
    expect(logged.lines.join('\n')).toMatch(/cannot restore GlobalClusterIdentifier/);
    expect(exitCode()).not.toBe(0);
  });

  it('a revert of a member whose membership did not move detaches nothing', async () => {
    member();
    live.cluster['BackupRetentionPeriod'] = 7;
    mockGetState.mockResolvedValue(
      docdb(
        { GlobalClusterIdentifier: 'G-1', BackupRetentionPeriod: 1 },
        current({ GlobalClusterIdentifier: 'G-1', BackupRetentionPeriod: 1 })
      )
    );
    await runDrift(['--revert', '--yes']);
    expect(sent('ModifyDBClusterCommand')).toEqual([
      expect.objectContaining({ BackupRetentionPeriod: 1 }),
    ]);
    expect(sent('RemoveFromGlobalClusterCommand')).toEqual([]);
    expect(logged.lines.join('\n')).not.toMatch(/cannot restore/);
    expect(exitCode()).toBe(0);
  });

  it('a revert of a zone the cluster lost is refused before any write', async () => {
    live.cluster['AvailabilityZones'] = ['us-east-1a', 'us-east-1c'];
    mockGetState.mockResolvedValue(
      docdb(
        { AvailabilityZones: ['us-east-1a', 'us-east-1b'] },
        current({ AvailabilityZones: ['us-east-1a', 'us-east-1b'] })
      )
    );
    await runDrift(['--revert', '--yes']);
    expect(sent('ModifyDBClusterCommand')).toEqual([]);
    expect(logged.lines.join('\n')).toMatch(
      /cannot restore AvailabilityZones \(us-east-1b\).*cdkd drift --accept/
    );
    expect(exitCode()).not.toBe(0);
  });

  it('a failed global cluster listing leaves the cluster not compared, never read as a detach', async () => {
    member();
    const send = dbSend.getMockImplementation()!;
    dbSend.mockImplementation(async (cmd: { constructor: { name: string } }) => {
      if (cmd.constructor.name === 'DescribeGlobalClustersCommand') {
        throw Object.assign(new Error('User is not authorized to perform: rds:DescribeGlobalClusters'), {
          name: 'AccessDenied',
        });
      }
      return send(cmd);
    });
    mockGetState.mockResolvedValue(
      docdb({ GlobalClusterIdentifier: 'g-1' }, current({ GlobalClusterIdentifier: 'g-1' }))
    );
    const [report] = JSON.parse(await runDrift(['--json'])) as Array<{
      drifted: unknown[];
      clean: unknown[];
      notCompared: Array<{ logicalId: string }>;
    }>;
    expect(report!.drifted).toEqual([]);
    expect(report!.clean).toEqual([]);
    expect(report!.notCompared.map((entry) => entry.logicalId)).toEqual(['C']);
    expect(saved).not.toHaveBeenCalled();
  });

  it('drift --accept of a detached membership records the live read, keeps the template intent, and reads clean after', async () => {
    mockGetState.mockResolvedValue(
      docdb({ GlobalClusterIdentifier: 'g-1' }, current({ GlobalClusterIdentifier: 'g-1' }))
    );
    await runDrift(['--accept', '--yes']);
    // As persisted: JSON drops a key accepted as absent.
    const written = JSON.parse(JSON.stringify(saved.mock.calls.at(-1)![2])) as StackState;
    const record = written.resources['C']!;
    expect(record.observedProperties).not.toHaveProperty('GlobalClusterIdentifier');
    // The template intent stays: a deploy of the unchanged template diffs nothing.
    expect(record.properties['GlobalClusterIdentifier']).toBe('g-1');
    mockGetState.mockResolvedValue({ state: written, etag: '"etag-2"' });
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
  });

  it('a moved key that is not an alias is reported without a KMS lookup', async () => {
    (live.cluster['MasterUserSecret'] as Record<string, unknown>)['KmsKeyId'] = OTHER_KEY_ARN;
    mockGetState.mockResolvedValue(docdb({ MasterUserSecretKmsKeyId: KEY_ID }));
    expect(driftedPaths(await runDrift(['--json']))).toEqual(['MasterUserSecretKmsKeyId']);
    expect(kmsSend).not.toHaveBeenCalled();
  });

  it('an alias recorded without ManageMasterUserPassword: true asks KMS nothing and warns nothing', async () => {
    (live.cluster['MasterUserSecret'] as Record<string, unknown>)['KmsKeyId'] = OTHER_KEY_ARN;
    for (const extra of [{}, current({ MasterUserSecretKmsKeyId: 'alias/gone' })]) {
      mockGetState.mockResolvedValue(
        stack(DOCDB, { MasterUserSecretKmsKeyId: 'alias/gone' }, extra)
      );
      expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    }
    expect(kmsSend).not.toHaveBeenCalled();
    expect(logged.lines.join('\n')).not.toMatch(/Could not resolve the declared KMS alias/);
  });

  it('a blank global cluster or key is undeclared: nothing listed, nothing compared', async () => {
    member();
    mockGetState.mockResolvedValue(docdb({ GlobalClusterIdentifier: '', MasterUserSecretKmsKeyId: '' }));
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    expect(sent('DescribeGlobalClustersCommand')).toEqual([]);
  });
});

describe('DocDB / Neptune zones on a deploy update (go-to-k/cdkd#8510)', () => {
  it('an update or rollback replay with other zones is not refused by the revert guard', async () => {
    const { unrestorableZones } = await import(
      '../../../src/provisioning/providers/docdb/cluster-drift.js'
    );
    const desired = { AvailabilityZones: ['us-east-1a', 'us-east-1d'] };
    const live = { AvailabilityZones: ['us-east-1a', 'us-east-1b'] };
    expect(unrestorableZones(desired, live, undefined)).toEqual([]);
    expect(unrestorableZones(desired, live, { replayingState: true })).toEqual([]);
    expect(unrestorableZones(desired, live, { desiredFromAwsReadback: true })).toEqual([
      'us-east-1d',
    ]);
  });
});

describe('AWS::Neptune::DBCluster AvailabilityZones (go-to-k/cdkd#8510)', () => {
  const NEPTUNE = 'AWS::Neptune::DBCluster';
  const LEGACY_OBSERVED = {
    DBClusterIdentifier: 'c-1',
    VpcSecurityGroupIds: [],
    EnableCloudwatchLogsExports: [],
    AssociatedRoles: [],
    Tags: [],
  };

  beforeEach(() => {
    registry.provider = new NeptuneProvider();
    (registry.provider as unknown as { sleep: () => Promise<void> }).sleep = async () => {};
    live.cluster = {
      DBClusterIdentifier: 'c-1',
      DBClusterArn: CLUSTER_ARN,
      Status: 'available',
      VpcSecurityGroups: [],
      DBClusterMembers: [],
      AvailabilityZones: [...MEASURED_ZONES],
    };
  });

  it('two declared zones, read back with the zone Neptune added, are clean on either baseline', async () => {
    for (const extra of [
      {},
      { observedProperties: { ...LEGACY_OBSERVED, AvailabilityZones: MEASURED_ZONES } },
    ]) {
      mockGetState.mockResolvedValue(
        stack(NEPTUNE, { AvailabilityZones: ['us-east-1b', 'us-east-1a'] }, extra)
      );
      expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    }
  });

  it('a declared zone the cluster does not hold is drift', async () => {
    for (const extra of [{}, { observedProperties: LEGACY_OBSERVED }]) {
      mockGetState.mockResolvedValue(
        stack(NEPTUNE, { AvailabilityZones: ['us-east-1a', 'us-east-1d'] }, extra)
      );
      expect(driftedPaths(await runDrift(['--json']))).toEqual(['AvailabilityZones']);
    }
  });

  it("undeclared zones and a point-in-time restore's zones are not drift", async () => {
    for (const [properties, extra] of [
      [{}, {}],
      [{}, { observedProperties: { ...LEGACY_OBSERVED, AvailabilityZones: MEASURED_ZONES } }],
      [{ SourceDBClusterIdentifier: 'src-1', AvailabilityZones: ['us-east-1d'] }, {}],
    ] as const) {
      mockGetState.mockResolvedValue(stack(NEPTUNE, properties, extra));
      expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    }
  });

  it('a revert of a zone the cluster lost is refused before any write', async () => {
    live.cluster['AvailabilityZones'] = ['us-east-1a', 'us-east-1c'];
    const declared = ['us-east-1a', 'us-east-1b'];
    mockGetState.mockResolvedValue(
      stack(
        NEPTUNE,
        { AvailabilityZones: declared },
        { observedProperties: { ...LEGACY_OBSERVED, AvailabilityZones: declared } }
      )
    );
    await runDrift(['--revert', '--yes']);
    expect(sent('ModifyDBClusterCommand')).toEqual([]);
    expect(logged.lines.join('\n')).toMatch(
      /cannot restore AvailabilityZones \(us-east-1b\).*cdkd drift --accept/
    );
    expect(exitCode()).not.toBe(0);
  });
});
