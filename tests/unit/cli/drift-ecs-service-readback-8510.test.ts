import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';

// go-to-k/cdkd#8510: `AWS::ECS::Service` `ServiceConnectConfiguration`,
// `VolumeConfigurations`, `VpcLatticeConfigurations`, `Monitoring`,
// `GatewayConnectors` and `Role` are no longer declared drift-unknown. Real
// `cdkd drift`, real ECS provider, a mocked ECS client answering with the
// shapes measured in us-east-1 (2026-12-17, one Fargate service): the PRIMARY
// deployment carries Service Connect (ECS fills `discoveryName` and
// `clientAliases[].dnsName`) and the volume configuration (ECS fills
// `filesystemType: xfs`); a disabled Service Connect reads absent there; the
// deployment `ecs-svc/<n>` is service revision `.../<n>`, which alone
// carries `monitoring`; `roleArn` is always a full ARN.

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

const ecsSend = vi.hoisted(() => vi.fn());
vi.mock('@aws-sdk/client-ecs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-ecs')>();
  return {
    ...actual,
    ECSClient: vi.fn(() => ({
      send: ecsSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});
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
  getAwsClients: () => ({ ec2: { send: vi.fn() }, clientsForRegion: () => ({}) }),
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
vi.mock('../../../src/provisioning/write-only-properties.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/provisioning/write-only-properties.js')>();
  return {
    ...actual,
    tryGetTopLevelWriteOnlyProperties: vi.fn(async (type: string) =>
      actual.getSnapshotTopLevelWriteOnlyProperties(type)
    ),
  };
});
vi.mock('@aws-sdk/client-sts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-sts')>()),
  STSClient: function STSClient() {
    return { send: async () => ({ Account: '000000000000' }), config: {} };
  },
}));

import { createDriftCommand } from '../../../src/cli/commands/drift.js';
import { clearWriteOnlyDriftPathsCache } from '../../../src/cli/commands/drift/baseline-keys.js';
import { ECSProvider } from '../../../src/provisioning/providers/ecs-provider.js';
import { resetNotReadWarnings } from '../../../src/provisioning/providers/ecs/service-readback.js';

const TYPE = 'AWS::ECS::Service';
const ACCOUNT = '123456789012';
const CLUSTER_ARN = `arn:aws:ecs:us-east-1:${ACCOUNT}:cluster/c1`;
const SERVICE_ARN = `arn:aws:ecs:us-east-1:${ACCOUNT}:service/c1/svc`;
const TD = `arn:aws:ecs:us-east-1:${ACCOUNT}:task-definition/td:1`;
const EBS_ROLE = `arn:aws:iam::${ACCOUNT}:role/ebs`;
const SERVICE_ROLE = `arn:aws:iam::${ACCOUNT}:role/ecs/svc-role`;
const LATTICE_ROLE = `arn:aws:iam::${ACCOUNT}:role/lattice`;
const LATTICE_TG = `arn:aws:vpc-lattice:us-east-1:${ACCOUNT}:targetgroup/tg-1`;
const REVISION = (n: string) => `arn:aws:ecs:us-east-1:${ACCOUNT}:service-revision/c1/svc/${n}`;

/** The template (CFn shape) for a service declaring every member #8510 un-declared but the two needing infrastructure. */
const TEMPLATE: Record<string, unknown> = {
  Cluster: CLUSTER_ARN,
  ServiceName: 'svc',
  TaskDefinition: TD,
  DesiredCount: 0,
  LaunchType: 'FARGATE',
  ServiceConnectConfiguration: {
    Enabled: true,
    Namespace: 'ns.local',
    Services: [{ PortName: 'web', ClientAliases: [{ Port: 80 }] }],
  },
  VolumeConfigurations: [{ Name: 'ebs', ManagedEBSVolume: { RoleArn: EBS_ROLE, SizeInGiB: 1 } }],
  Monitoring: { MetricConfigurations: [{ MetricNames: ['CPUUtilization'], ResolutionSeconds: 20 }] },
  Role: 'svc-role',
};

/** What AWS holds; a test moves one member out of band. */
interface Live {
  sc: Record<string, unknown> | undefined;
  volumeSize: number;
  resolution: number;
  roleArn: string;
  revisionFails: boolean;
  latticePort: string;
  accessTypes: string[];
  connectors: boolean;
}
const live = vi.hoisted(() => ({}) as Live);

function resetLive(): void {
  live.sc = {
    enabled: true,
    namespace: 'ns.local',
    services: [{ portName: 'web', discoveryName: 'web', clientAliases: [{ port: 80, dnsName: 'web.ns.local' }] }],
  };
  live.volumeSize = 1;
  live.resolution = 20;
  live.roleArn = SERVICE_ROLE;
  live.revisionFails = false;
  live.latticePort = 'web';
  live.accessTypes = ['PRIVATE', 'PUBLIC'];
  live.connectors = false;
}

/** The measured DescribeServices answer: a PRIMARY deployment plus an older ACTIVE one mid-rollout. */
function describeServices(): Record<string, unknown> {
  return {
    services: [
      {
        serviceArn: SERVICE_ARN,
        serviceName: 'svc',
        status: 'ACTIVE',
        clusterArn: CLUSTER_ARN,
        taskDefinition: TD,
        desiredCount: 0,
        launchType: 'FARGATE',
        roleArn: live.roleArn,
        deployments: [
          {
            id: 'ecs-svc/2222',
            status: 'PRIMARY',
            ...(live.sc !== undefined && { serviceConnectConfiguration: live.sc }),
            vpcLatticeConfigurations: [
              { roleArn: LATTICE_ROLE, targetGroupArn: LATTICE_TG, portName: live.latticePort },
            ],
            volumeConfigurations: [
              {
                name: 'ebs',
                managedEBSVolume: { sizeInGiB: live.volumeSize, roleArn: EBS_ROLE, filesystemType: 'xfs' },
              },
            ],
          },
          {
            id: 'ecs-svc/1111',
            status: 'ACTIVE',
            serviceConnectConfiguration: { enabled: true, namespace: 'other' },
            volumeConfigurations: [],
          },
        ],
        currentServiceRevisions: [{ arn: REVISION('2222') }, { arn: REVISION('1111') }],
        tags: [],
      },
    ],
    failures: [],
  };
}

function describeServiceRevisions(arns: string[]): Record<string, unknown> {
  if (live.revisionFails) {
    throw Object.assign(new Error('denied'), { name: 'AccessDeniedException' });
  }
  return {
    serviceRevisions: arns.map((arn) => ({
      serviceRevisionArn: arn,
      // go-to-k/cdkd#8554: a connector only on a service whose template declares one.
      ...(live.connectors && {
        gatewayConnectors: [{ portName: 'web', filters: { accessTypes: live.accessTypes } }],
      }),
      monitoring: {
        metricConfigurations: [
          {
            metricNames: ['CPUUtilization'],
            resolutionSeconds: arn === REVISION('2222') ? live.resolution : 60,
          },
        ],
      },
    })),
    failures: [],
  };
}

/** ECS applying an UpdateService: the new PRIMARY deployment and revision carry it, with ECS's fills. */
function applyUpdate(input: Record<string, unknown>): void {
  const sc = input['serviceConnectConfiguration'] as Record<string, unknown> | undefined;
  if (sc !== undefined) {
    live.sc =
      sc['enabled'] === false
        ? undefined
        : {
            ...sc,
            services: (sc['services'] as Array<Record<string, unknown>>).map((svc) => ({
              ...svc,
              discoveryName: svc['discoveryName'] ?? svc['portName'],
              clientAliases: (svc['clientAliases'] as Array<Record<string, unknown>>).map((a) => ({
                ...a,
                dnsName: a['dnsName'] ?? `${String(svc['discoveryName'] ?? svc['portName'])}.${String(sc['namespace'])}`,
              })),
            })),
          };
  }
  const monitoring = input['monitoring'] as
    | { metricConfigurations: Array<{ resolutionSeconds: number }> }
    | undefined;
  if (monitoring !== undefined) live.resolution = monitoring.metricConfigurations[0]!.resolutionSeconds;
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

const callsNamed = (name: string) =>
  ecsSend.mock.calls
    .map(([cmd]) => cmd as { constructor: { name: string }; input: Record<string, unknown> })
    .filter((cmd) => cmd.constructor.name === name);

let exitSpy: ReturnType<typeof vi.spyOn>;
const exitCode = (): number | undefined => {
  const calls = exitSpy.mock.calls;
  return calls.length === 0 ? 0 : (calls[calls.length - 1]![0] as number | undefined);
};
/** The top-level keys the drift report names (a change inside a member reports its nested path). */
const driftedPaths = (out: string): string[] => {
  const [report] = JSON.parse(out) as Array<{ drifted: Array<{ changes: Array<{ path: string }> }> }>;
  return [
    ...new Set(report!.drifted.flatMap((d) => d.changes.map((c) => c.path.split('.')[0]!))),
  ].sort();
};

const stackOf = (properties: Record<string, unknown>, extra: Partial<ResourceState> = {}) => ({
  state: {
    version: STATE_SCHEMA_VERSION_CURRENT,
    stackName: 'TestStack',
    region: 'us-east-1',
    resources: {
      Svc: {
        physicalId: SERVICE_ARN,
        resourceType: TYPE,
        properties,
        attributes: { Name: 'svc' },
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
  resetNotReadWarnings();
  resetLive();
  clearWriteOnlyDriftPathsCache();
  ecsSend.mockReset().mockImplementation(
    async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
      switch (cmd.constructor.name) {
        case 'DescribeServicesCommand':
          return describeServices();
        case 'DescribeServiceRevisionsCommand':
          return describeServiceRevisions(cmd.input['serviceRevisionArns'] as string[]);
        case 'UpdateServiceCommand':
          applyUpdate(cmd.input);
          return { service: { serviceArn: SERVICE_ARN, deployments: [] } };
        default:
          return {};
      }
    }
  );
  registry.provider = new ECSProvider();
  saved.mockReset().mockResolvedValue('"etag-2"');
  exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
    throw new Error('__exit__');
  }) as never);
});
afterEach(() => {
  exitSpy.mockRestore();
});

/** The record's observed baseline, as the read captured it. */
async function observedNow(properties: Record<string, unknown>): Promise<Record<string, unknown>> {
  return (await new ECSProvider().readCurrentState(SERVICE_ARN, 'Svc', TYPE, properties)) as Record<
    string,
    unknown
  >;
}

const UNDECLARED = [
  'ServiceConnectConfiguration',
  'VolumeConfigurations',
  'VpcLatticeConfigurations',
  'Monitoring',
  'GatewayConnectors',
  'Role',
];

/** An observed baseline captured before the read returned the #8510 members. */
async function legacyObserved(): Promise<Record<string, unknown>> {
  const observed = { ...(await observedNow(TEMPLATE)) };
  for (const key of UNDECLARED) delete observed[key];
  return observed;
}

async function baselineOf(kind: 'template' | 'observed' | 'legacy observed') {
  if (kind === 'template') return {};
  return {
    observedProperties: kind === 'observed' ? await observedNow(TEMPLATE) : await legacyObserved(),
  };
}

describe('AWS::ECS::Service drift read-back (go-to-k/cdkd#8510)', () => {
  it('declares none of the members drift-unknown where the template declares them', () => {
    const provider: ResourceProvider = new ECSProvider();
    const declared = provider.getDriftUnknownPaths!(TYPE, { ...TEMPLATE, GatewayConnectors: [] });
    for (const key of UNDECLARED) expect(declared).not.toContain(key);
    expect(declared).toContain('ForceNewDeployment');
    // Undeclared: Role stays unread; the revision members are read on the
    // drift path and compared against unset (go-to-k/cdkd#8554).
    expect(provider.getDriftUnknownPaths!(TYPE, { ServiceName: 'svc' })).toEqual([
      'ForceNewDeployment',
      'Role',
    ]);
    expect(provider.getDriftUnknownPaths!(TYPE)).toEqual([
      'ForceNewDeployment',
      'Monitoring',
      'GatewayConnectors',
      'Role',
    ]);
  });

  it('reads each member from the PRIMARY deployment and its revision, in CFn shape', async () => {
    const read = await observedNow(TEMPLATE);
    expect(read['ServiceConnectConfiguration']).toEqual({
      Enabled: true,
      Namespace: 'ns.local',
      Services: [
        { PortName: 'web', DiscoveryName: 'web', ClientAliases: [{ Port: 80, DnsName: 'web.ns.local' }] },
      ],
    });
    expect(read['VolumeConfigurations']).toEqual([
      { Name: 'ebs', ManagedEBSVolume: { SizeInGiB: 1, RoleArn: EBS_ROLE, FilesystemType: 'xfs' } },
    ]);
    expect(read['VpcLatticeConfigurations']).toEqual([
      { RoleArn: LATTICE_ROLE, TargetGroupArn: LATTICE_TG, PortName: 'web' },
    ]);
    expect(read['Monitoring']).toEqual(TEMPLATE['Monitoring']);
    expect(read['Role']).toBe('svc-role');
    expect(read).not.toHaveProperty('GatewayConnectors');
    expect(callsNamed('DescribeServiceRevisionsCommand').map((c) => c.input)).toEqual([
      { serviceRevisionArns: [REVISION('2222')] },
    ]);
  });

  it('makes no revision call and reads no Role for a template that declares neither', async () => {
    const { Monitoring: _m, Role: _r, ...plain } = TEMPLATE;
    const read = await observedNow(plain);
    expect(callsNamed('DescribeServiceRevisionsCommand')).toEqual([]);
    expect(read).not.toHaveProperty('Monitoring');
    expect(read).not.toHaveProperty('Role');
    expect(read).toHaveProperty('ServiceConnectConfiguration');
  });

  for (const baseline of ['template', 'observed', 'legacy observed'] as const) {
    it(`an untouched service is clean (${baseline} baseline)`, async () => {
      mockGetState.mockResolvedValue(stackOf(TEMPLATE, await baselineOf(baseline)));
      expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
      expect(exitCode()).toBe(0);
    });

    it(`each member changed out of band is reported (${baseline} baseline)`, async () => {
      const extra = await baselineOf(baseline);
      live.sc = {
        enabled: true,
        namespace: 'ns.local',
        services: [{ portName: 'web', discoveryName: 'web', clientAliases: [{ port: 8080, dnsName: 'web.ns.local' }] }],
      };
      live.volumeSize = 2;
      live.resolution = 60;
      live.roleArn = `arn:aws:iam::${ACCOUNT}:role/other`;
      mockGetState.mockResolvedValue(stackOf(TEMPLATE, extra));
      expect(driftedPaths(await runDrift(['--json']))).toEqual([
        'Monitoring',
        'Role',
        'ServiceConnectConfiguration',
        'VolumeConfigurations',
      ]);
      expect(exitCode()).toBe(1);
    });
  }

  it('a Service Connect disabled out of band (absent on the PRIMARY deployment) is reported', async () => {
    live.sc = undefined;
    mockGetState.mockResolvedValue(stackOf(TEMPLATE, { observedProperties: await legacyObserved() }));
    expect(driftedPaths(await runDrift(['--json']))).toEqual(['ServiceConnectConfiguration']);
  });

  it('a declared DiscoveryName or DnsName stays compared', async () => {
    const template = {
      ...TEMPLATE,
      ServiceConnectConfiguration: {
        Enabled: true,
        Namespace: 'ns.local',
        Services: [
          { PortName: 'web', DiscoveryName: 'web', ClientAliases: [{ Port: 80, DnsName: 'api.ns.local' }] },
        ],
      },
    };
    mockGetState.mockResolvedValue(stackOf(template));
    expect(driftedPaths(await runDrift(['--json']))).toEqual(['ServiceConnectConfiguration']);
  });

  it('a revision read that fails leaves Monitoring uncompared, with a warning', async () => {
    const observed = await observedNow(TEMPLATE);
    live.revisionFails = true;
    live.resolution = 60;
    mockGetState.mockResolvedValue(stackOf(TEMPLATE, { observedProperties: observed }));
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    expect(logged.lines.join('\n')).toMatch(
      // go-to-k/cdkd#8554: drift also reads the undeclared GatewayConnectors.
      /Monitoring, GatewayConnectors not read \(AccessDeniedException; allow ecs:DescribeServiceRevisions\)/
    );
  });

  it('drift --revert sends the declared Service Connect and Monitoring back', async () => {
    const observed = await observedNow(TEMPLATE);
    live.sc = undefined;
    live.resolution = 60;
    mockGetState.mockResolvedValue(stackOf(TEMPLATE, { observedProperties: observed }));
    await runDrift(['--revert', '--yes']);
    const updates = callsNamed('UpdateServiceCommand').map((c) => c.input);
    expect(updates).toHaveLength(1);
    expect(updates[0]!['serviceConnectConfiguration']).toMatchObject({
      enabled: true,
      namespace: 'ns.local',
      services: [expect.objectContaining({ portName: 'web' })],
    });
    expect(updates[0]!['monitoring']).toEqual({
      metricConfigurations: [{ metricNames: ['CPUUtilization'], resolutionSeconds: 20 }],
    });
    expect(logged.lines.join('\n')).toMatch(/1 reverted/);
    expect(exitCode()).toBe(0);
  });

  for (const baseline of ['template', 'observed'] as const) {
    it(`drift --revert of another Role is refused before any write (${baseline} baseline)`, async () => {
      const extra = await baselineOf(baseline);
      live.roleArn = `arn:aws:iam::${ACCOUNT}:role/other`;
      mockGetState.mockResolvedValue(stackOf(TEMPLATE, extra));
      await runDrift(['--revert', '--yes']);
      expect(callsNamed('UpdateServiceCommand')).toEqual([]);
      expect(logged.lines.join('\n')).toMatch(/cannot change a service's Role \(create-only\)/);
      expect(exitCode()).not.toBe(0);
    });
  }
});

describe('AWS::ECS::Service VpcLatticeConfigurations / GatewayConnectors (go-to-k/cdkd#8510)', () => {
  /** SDK-model shapes (not measured: they need VPC Lattice / an ECS gateway). */
  const template = {
    ...TEMPLATE,
    VpcLatticeConfigurations: [{ RoleArn: LATTICE_ROLE, TargetGroupArn: LATTICE_TG, PortName: 'web' }],
    GatewayConnectors: [{ PortName: 'web', Filters: { AccessTypes: ['PUBLIC', 'PRIVATE'] } }],
  };
  async function legacy(): Promise<Record<string, unknown>> {
    live.connectors = true;
    const observed = {
      ...((await new ECSProvider().readCurrentState(SERVICE_ARN, 'Svc', TYPE, template)) as Record<
        string,
        unknown
      >),
    };
    for (const key of UNDECLARED) delete observed[key];
    return observed;
  }

  it('an untouched service is clean on a legacy baseline, AccessTypes compared as a set', async () => {
    mockGetState.mockResolvedValue(stackOf(template, { observedProperties: await legacy() }));
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    expect(exitCode()).toBe(0);
  });

  it('each changed out of band is reported on a legacy baseline', async () => {
    const observed = await legacy();
    live.latticePort = 'api';
    live.accessTypes = ['PUBLIC'];
    mockGetState.mockResolvedValue(stackOf(template, { observedProperties: observed }));
    expect(driftedPaths(await runDrift(['--json']))).toEqual([
      'GatewayConnectors',
      'VpcLatticeConfigurations',
    ]);
    expect(exitCode()).toBe(1);
  });
});
