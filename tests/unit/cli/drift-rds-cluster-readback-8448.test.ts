import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';

// go-to-k/cdkd#8448: DescribeDBClusters returns a DB cluster's EngineMode,
// AvailabilityZones, GlobalClusterIdentifier, ReplicationSourceIdentifier and
// GlobalWriteForwardingRequested, and the SDK read now maps them. Real
// `cdkd drift`, real RDS provider, a mocked RDS client answering as AWS did
// (us-east-1, 2026-12-17, a throwaway aurora-postgresql 17.9 cluster with no
// instances): a declared two-zone list read back with a third zone RDS added;
// `standard` declared, no ClusterScalabilityType; a global cluster's primary
// read back its bare id and `GlobalWriteForwardingRequested: false`; once
// detached, neither member, and none on a cluster outside a global cluster.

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
  RDSClient: function RDSClient() {
    return { send: rdsSend, config: { region: async () => 'us-east-1' } };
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

const CLUSTER_ARN = 'arn:aws:rds:us-east-1:000000000000:cluster:c-1';
const SOURCE_ARN = 'arn:aws:rds:us-east-1:000000000000:cluster:source-1';

const live = vi.hoisted(() => ({ cluster: {} as Record<string, unknown> }));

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

const BASE = {
  DBClusterIdentifier: 'c-1',
  Engine: 'aurora-postgresql',
  EngineVersion: '17.9',
  MasterUsername: 'probeuser',
};

/** A record captured before go-to-k/cdkd#8448: the read's other members, none of the five. */
const LEGACY_OBSERVED = {
  ...BASE,
  VpcSecurityGroupIds: [],
  AssociatedRoles: [],
  StorageType: 'aurora',
  Tags: [],
};

const cluster = (properties: Record<string, unknown>, extra: Partial<ResourceState> = {}) => ({
  state: {
    version: 3,
    stackName: 'TestStack',
    region: 'us-east-1',
    resources: {
      C: {
        physicalId: 'c-1',
        resourceType: 'AWS::RDS::DBCluster',
        properties: { ...BASE, ...properties },
        ...extra,
      } as ResourceState,
    },
    outputs: {},
    lastModified: 0,
  } as StackState,
  etag: '"etag-1"',
});

beforeEach(() => {
  logged.lines.length = 0;
  live.cluster = {
    DBClusterIdentifier: 'c-1',
    DBClusterArn: CLUSTER_ARN,
    Status: 'available',
    Engine: 'aurora-postgresql',
    EngineVersion: '17.9',
    MasterUsername: 'probeuser',
    VpcSecurityGroups: [],
    AssociatedRoles: [],
    DBClusterMembers: [],
    // As measured: RDS added us-east-1c to a declared [us-east-1a, us-east-1b].
    EngineMode: 'provisioned',
    AvailabilityZones: ['us-east-1c', 'us-east-1a', 'us-east-1b'],
  };
  clearWriteOnlyDriftPathsCache();
  registry.provider = new RDSProvider();
  (registry.provider as unknown as { sleep: (ms: number) => Promise<void> }).sleep = async () => {};
  saved.mockReset().mockResolvedValue('"etag-2"');
  rdsSend.mockReset().mockImplementation(
    async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
      switch (cmd.constructor.name) {
        case 'DescribeDBClustersCommand':
          return { DBClusters: [structuredClone(live.cluster)] };
        case 'ModifyDBClusterCommand': {
          const flag = cmd.input['EnableGlobalWriteForwarding'];
          if (typeof flag === 'boolean') live.cluster['GlobalWriteForwardingRequested'] = flag;
          return { DBCluster: structuredClone(live.cluster) };
        }
        case 'ListTagsForResourceCommand':
          return { TagList: [] };
        case 'DescribeGlobalClustersCommand':
          return { GlobalClusters: [] };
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

describe('AWS::RDS::DBCluster members DescribeDBClusters returns (go-to-k/cdkd#8448)', () => {
  /** A baseline captured after the read mapped them: what it read at the deploy. */
  const current = (members: Record<string, unknown>) => ({
    observedProperties: {
      ...LEGACY_OBSERVED,
      EngineMode: 'provisioned',
      AvailabilityZones: ['us-east-1c', 'us-east-1a', 'us-east-1b'],
      ...members,
    },
  });

  describe.each([
    ['a template baseline', () => ({})],
    ['an observed baseline', current],
  ] as const)('%s', (_label, extraOf) => {
    it('a declared engine mode and two zones, read back with the zone RDS added, are clean', async () => {
      mockGetState.mockResolvedValue(
        cluster(
          { EngineMode: 'provisioned', AvailabilityZones: ['us-east-1b', 'us-east-1a'] },
          extraOf({})
        )
      );
      expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    });

    it('a declared engine mode the cluster no longer has is drift', async () => {
      live.cluster['EngineMode'] = 'serverless';
      mockGetState.mockResolvedValue(cluster({ EngineMode: 'provisioned' }, extraOf({})));
      expect(driftedPaths(await runDrift(['--json']))).toEqual(['EngineMode']);
    });

    it('a declared global cluster, in another case, is clean while the cluster is its member', async () => {
      live.cluster['GlobalClusterIdentifier'] = 'g-1';
      live.cluster['GlobalWriteForwardingRequested'] = false;
      mockGetState.mockResolvedValue(
        cluster(
          { GlobalClusterIdentifier: 'G-1' },
          extraOf({ GlobalClusterIdentifier: 'G-1', EnableGlobalWriteForwarding: false })
        )
      );
      expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    });

    it('a declared global cluster the cluster was detached from out of band is drift', async () => {
      mockGetState.mockResolvedValue(
        cluster(
          { GlobalClusterIdentifier: 'g-1' },
          extraOf({ GlobalClusterIdentifier: 'g-1', EnableGlobalWriteForwarding: false })
        )
      );
      expect(driftedPaths(await runDrift(['--json']))).toEqual(['GlobalClusterIdentifier']);
    });

    it('declared write forwarding turned off out of band is drift', async () => {
      live.cluster['GlobalClusterIdentifier'] = 'g-1';
      live.cluster['GlobalWriteForwardingRequested'] = false;
      mockGetState.mockResolvedValue(
        cluster(
          { GlobalClusterIdentifier: 'g-1', EnableGlobalWriteForwarding: 'true' },
          extraOf({ GlobalClusterIdentifier: 'g-1', EnableGlobalWriteForwarding: true })
        )
      );
      expect(driftedPaths(await runDrift(['--json']))).toEqual(['EnableGlobalWriteForwarding']);
    });

    it('a declared bare replica source is clean against the ARN RDS reports', async () => {
      live.cluster['ReplicationSourceIdentifier'] = SOURCE_ARN;
      mockGetState.mockResolvedValue(
        cluster(
          { ReplicationSourceIdentifier: 'source-1' },
          extraOf({ ReplicationSourceIdentifier: SOURCE_ARN })
        )
      );
      expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    });

    it('a replica source in another region, or promoted away, is drift', async () => {
      for (const liveSource of [SOURCE_ARN.replace('us-east-1', 'us-west-2'), undefined]) {
        live.cluster['ReplicationSourceIdentifier'] = liveSource;
        mockGetState.mockResolvedValue(
          cluster(
            { ReplicationSourceIdentifier: SOURCE_ARN },
            extraOf({ ReplicationSourceIdentifier: SOURCE_ARN })
          )
        );
        expect(driftedPaths(await runDrift(['--json']))).toEqual(['ReplicationSourceIdentifier']);
      }
    });
  });

  it('a template baseline: a declared zone the cluster does not hold is drift', async () => {
    mockGetState.mockResolvedValue(cluster({ AvailabilityZones: ['us-east-1a', 'us-east-1d'] }));
    expect(driftedPaths(await runDrift(['--json']))).toEqual(['AvailabilityZones']);
  });

  it('a template baseline: declared write forwarding off is clean where RDS reports no request', async () => {
    mockGetState.mockResolvedValue(cluster({ EnableGlobalWriteForwarding: false }));
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
  });

  it('declared write forwarding on, on a cluster outside any global cluster, is not drift and sends nothing', async () => {
    // rds-aurora's phase 2 drops the membership but keeps the flag declared.
    for (const extra of [{}, current({ EnableGlobalWriteForwarding: true })]) {
      mockGetState.mockResolvedValue(cluster({ EnableGlobalWriteForwarding: true }, extra));
      expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    }
    await runDrift(['--revert', '--yes']);
    expect(sent('ModifyDBClusterCommand')).toEqual([]);
  });

  it('a declared standard scalability type, which RDS does not report, is clean; another reported one is drift', async () => {
    for (const extra of [{}, current({})]) {
      mockGetState.mockResolvedValue(cluster({ ClusterScalabilityType: 'standard' }, extra));
      expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    }
    live.cluster['ClusterScalabilityType'] = 'limitless';
    mockGetState.mockResolvedValue(cluster({ ClusterScalabilityType: 'standard' }));
    expect(driftedPaths(await runDrift(['--json']))).toEqual(['ClusterScalabilityType']);
  });

  it('a revert of an engine mode or zone list changed out of band is refused before any write', async () => {
    live.cluster['EngineMode'] = 'serverless';
    live.cluster['BackupRetentionPeriod'] = 7;
    mockGetState.mockResolvedValue(
      cluster({ EngineMode: 'provisioned', BackupRetentionPeriod: 1 }, current({ BackupRetentionPeriod: 1 }))
    );
    await runDrift(['--revert', '--yes']);
    expect(sent('ModifyDBClusterCommand')).toEqual([]);
    expect(logged.lines.join('\n')).toMatch(/cannot restore EngineMode.*cdkd drift --accept/);
    expect(exitCode()).not.toBe(0);
  });

  it('a membership, mode, zones and forwarding request the template never declares are not drift', async () => {
    // A CDK GlobalCluster made with SourceDBClusterIdentifier adopted the cluster.
    live.cluster['GlobalClusterIdentifier'] = 'g-1';
    live.cluster['GlobalWriteForwardingRequested'] = false;
    for (const extra of [{}, { observedProperties: LEGACY_OBSERVED }, current({})]) {
      mockGetState.mockResolvedValue(cluster({}, extra));
      expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    }
  });

  it('a baseline captured before the read mapped them is compared with the template there', async () => {
    live.cluster['GlobalClusterIdentifier'] = 'g-1';
    live.cluster['GlobalWriteForwardingRequested'] = false;
    live.cluster['ReplicationSourceIdentifier'] = SOURCE_ARN;
    mockGetState.mockResolvedValue(
      cluster(
        {
          EngineMode: 'provisioned',
          AvailabilityZones: ['us-east-1a', 'us-east-1b'],
          GlobalClusterIdentifier: 'g-1',
          EnableGlobalWriteForwarding: true,
          ReplicationSourceIdentifier: 'source-1',
        },
        { observedProperties: LEGACY_OBSERVED }
      )
    );
    expect(driftedPaths(await runDrift(['--json']))).toEqual(['EnableGlobalWriteForwarding']);
  });

  it("a restore's unapplied global cluster and replica source are not drift", async () => {
    mockGetState.mockResolvedValue(
      cluster({
        SnapshotIdentifier: 'snap-1',
        GlobalClusterIdentifier: 'g-1',
        ReplicationSourceIdentifier: SOURCE_ARN,
      })
    );
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
  });

  it('a revert sends the recorded write forwarding back, and detaches or re-points nothing', async () => {
    live.cluster['GlobalClusterIdentifier'] = 'g-1';
    live.cluster['GlobalWriteForwardingRequested'] = false;
    mockGetState.mockResolvedValue(
      cluster(
        { GlobalClusterIdentifier: 'g-1', EnableGlobalWriteForwarding: true },
        current({ GlobalClusterIdentifier: 'g-1', EnableGlobalWriteForwarding: true })
      )
    );
    await runDrift(['--revert', '--yes']);
    const modifies = sent('ModifyDBClusterCommand');
    expect(modifies.some((input) => input['EnableGlobalWriteForwarding'] === true)).toBe(true);
    expect(live.cluster['GlobalWriteForwardingRequested']).toBe(true);
    expect(sent('RemoveFromGlobalClusterCommand')).toEqual([]);
    expect(logged.lines.join('\n')).not.toMatch(/never adds an existing cluster/);
    expect(exitCode()).toBe(0);
  });

  it('a revert of a membership detached out of band is refused before any write, and the baseline keeps it', async () => {
    const extra = current({ GlobalClusterIdentifier: 'g-1', EnableGlobalWriteForwarding: true });
    mockGetState.mockResolvedValue(
      cluster({ GlobalClusterIdentifier: 'g-1', EnableGlobalWriteForwarding: true }, extra)
    );
    await runDrift(['--revert', '--yes']);
    expect(sent('ModifyDBClusterCommand')).toEqual([]);
    expect(logged.lines.join('\n')).toMatch(/cannot restore GlobalClusterIdentifier.*cdkd drift --accept/);
    expect(exitCode()).not.toBe(0);
    // Nothing recorded the read's absence: the next run still reports it.
    const written = saved.mock.calls.map((call) => call[2] as StackState);
    for (const state of written) {
      expect(state.resources['C']?.observedProperties?.['GlobalClusterIdentifier']).toBe('g-1');
    }
    expect(driftedPaths(await runDrift(['--json']))).toEqual(['GlobalClusterIdentifier']);
  });

  it('a revert of a replica promoted out of band is refused before any write, naming the remedies', async () => {
    mockGetState.mockResolvedValue(
      cluster({ ReplicationSourceIdentifier: SOURCE_ARN }, current({ ReplicationSourceIdentifier: SOURCE_ARN }))
    );
    await runDrift(['--revert', '--yes']);
    expect(sent('ModifyDBClusterCommand')).toEqual([]);
    expect(logged.lines.join('\n')).toMatch(
      /cannot restore ReplicationSourceIdentifier.*cdkd drift --accept/
    );
    expect(exitCode()).not.toBe(0);
  });

  it('a revert of a member cluster whose membership did not move lists no global clusters', async () => {
    live.cluster['GlobalClusterIdentifier'] = 'g-1';
    live.cluster['GlobalWriteForwardingRequested'] = false;
    mockGetState.mockResolvedValue(
      cluster(
        { GlobalClusterIdentifier: 'g-1', EnableGlobalWriteForwarding: true },
        current({ GlobalClusterIdentifier: 'g-1', EnableGlobalWriteForwarding: true })
      )
    );
    await runDrift(['--revert', '--yes']);
    expect(sent('DescribeGlobalClustersCommand')).toEqual([]);
    expect(live.cluster['GlobalWriteForwardingRequested']).toBe(true);
    expect(exitCode()).toBe(0);
  });
});
