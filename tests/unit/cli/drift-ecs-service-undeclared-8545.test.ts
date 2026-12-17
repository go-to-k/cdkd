import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';

// go-to-k/cdkd#8545: an `AWS::ECS::Service` whose template declares no
// `ServiceConnectConfiguration`, `VolumeConfigurations` or
// `VpcLatticeConfigurations`. The read leaves each out while the PRIMARY
// deployment holds none, the capture lists them unset, and one set out of band
// is drift that `--revert` clears. Real `cdkd drift`, real ECS provider, a
// mocked ECS client answering with the shapes measured in us-east-1
// (2026-12-17, a Fargate service at desiredCount 0 created with none of them):
// the PRIMARY deployment carries none; set out of band, each is there as sent
// plus ECS's fills; `{enabled: false}` / `[]` leaves it absent again.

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
import { stampCcUnsetKeysAtCapture } from '../../../src/provisioning/cc-unset-at-capture.js';
import { ECSProvider } from '../../../src/provisioning/providers/ecs-provider.js';
import { resetNotReadWarnings } from '../../../src/provisioning/providers/ecs/service-readback.js';

const TYPE = 'AWS::ECS::Service';
const ACCOUNT = '123456789012';
const CLUSTER_ARN = `arn:aws:ecs:us-east-1:${ACCOUNT}:cluster/c1`;
const SERVICE_ARN = `arn:aws:ecs:us-east-1:${ACCOUNT}:service/c1/svc`;
const TD = `arn:aws:ecs:us-east-1:${ACCOUNT}:task-definition/td:2`;
/** A task definition with a configured-at-launch volume: ECS takes a volume configuration only with one. */
const TD_EBS = `arn:aws:ecs:us-east-1:${ACCOUNT}:task-definition/td:1`;
const INFRA_ROLE = `arn:aws:iam::${ACCOUNT}:role/infra`;
const LATTICE_TG = `arn:aws:vpc-lattice:us-east-1:${ACCOUNT}:targetgroup/tg-1`;
const NS_ARN = `arn:aws:servicediscovery:us-east-1:${ACCOUNT}:namespace/ns-1`;
const DEPLOYMENT_KEYS = [
  'ServiceConnectConfiguration',
  'VolumeConfigurations',
  'VpcLatticeConfigurations',
] as const;
/** `DescribeServices` lists the read now leaves out while empty and undeclared. */
const LIST_KEYS = ['LoadBalancers', 'PlacementConstraints', 'ServiceRegistries'] as const;
const REGISTRY_ARN = `arn:aws:servicediscovery:us-east-1:${ACCOUNT}:service/srv-1`;
const TG_ARN = `arn:aws:elasticloadbalancing:us-east-1:${ACCOUNT}:targetgroup/tg/1`;

/** A template that declares none of the three. */
const TEMPLATE: Record<string, unknown> = {
  Cluster: CLUSTER_ARN,
  ServiceName: 'svc',
  TaskDefinition: TD,
  DesiredCount: 0,
  LaunchType: 'FARGATE',
};

interface Live {
  taskDefinition: string;
  sc: Record<string, unknown> | undefined;
  volumes: unknown[] | undefined;
  lattice: unknown[] | undefined;
  registries: unknown[] | undefined;
  loadBalancers: unknown[] | undefined;
  constraints: unknown[] | undefined;
  launchType: string;
  strategy: unknown[] | undefined;
  tags: Array<{ key: string; value: string }> | undefined;
  controller: string | undefined;
}
const live = vi.hoisted(() => ({}) as Live);

function resetLive(): void {
  live.taskDefinition = TD;
  live.sc = undefined;
  live.volumes = undefined;
  live.lattice = undefined;
  live.registries = undefined;
  live.loadBalancers = undefined;
  live.constraints = undefined;
  live.launchType = 'FARGATE';
  live.strategy = undefined;
  live.tags = undefined;
  live.controller = undefined;
}

/** Service Connect as the PRIMARY deployment holds it once enabled out of band (measured fills). */
const LIVE_SC = {
  enabled: true,
  namespace: NS_ARN,
  services: [{ portName: 'web', discoveryName: 'web', clientAliases: [{ port: 80, dnsName: 'web.ns.local' }] }],
};
const LIVE_VOLUMES = [
  { name: 'ebs', managedEBSVolume: { sizeInGiB: 1, roleArn: INFRA_ROLE, filesystemType: 'xfs' } },
];
const LIVE_LATTICE = [{ roleArn: INFRA_ROLE, targetGroupArn: LATTICE_TG, portName: 'web' }];

function describeServices(): Record<string, unknown> {
  const codeDeploy = live.controller !== undefined && live.controller !== 'ECS';
  return {
    services: [
      {
        serviceArn: SERVICE_ARN,
        serviceName: 'svc',
        status: 'ACTIVE',
        clusterArn: CLUSTER_ARN,
        taskDefinition: live.taskDefinition,
        desiredCount: 0,
        launchType: live.launchType,
        ...(live.launchType === 'EC2' && { placementStrategy: live.strategy ?? [] }),
        loadBalancers: live.loadBalancers ?? [],
        placementConstraints: live.constraints ?? [],
        serviceRegistries: live.registries ?? [],
        ...(live.controller !== undefined && { deploymentController: { type: live.controller } }),
        // CODE_DEPLOY / EXTERNAL run task sets: no deployments.
        deployments: codeDeploy
          ? []
          : [
              {
                id: 'ecs-svc/2222',
                status: 'PRIMARY',
                taskDefinition: live.taskDefinition,
                ...(live.sc !== undefined && { serviceConnectConfiguration: live.sc }),
                ...(live.volumes !== undefined && { volumeConfigurations: live.volumes }),
                ...(live.lattice !== undefined && { vpcLatticeConfigurations: live.lattice }),
              },
            ],
        ...(live.tags !== undefined && { tags: live.tags }),
      },
    ],
    failures: [],
  };
}

/** ECS applying an UpdateService, as measured: `{enabled: false}` / `[]` leave the member absent. */
function applyUpdate(input: Record<string, unknown>): void {
  if (typeof input['taskDefinition'] === 'string') live.taskDefinition = input['taskDefinition'];
  // go-to-k/cdkd#8552 (measured): `[]` clears each list; an omitted member is kept.
  const cleared = (key: string): boolean =>
    Array.isArray(input[key]) && (input[key] as unknown[]).length === 0;
  if (cleared('loadBalancers')) live.loadBalancers = undefined;
  if (cleared('serviceRegistries')) live.registries = undefined;
  if (cleared('placementConstraints')) live.constraints = undefined;
  if (cleared('placementStrategy')) live.strategy = undefined;
  const sc = input['serviceConnectConfiguration'] as Record<string, unknown> | undefined;
  if (sc !== undefined) live.sc = sc['enabled'] === false ? undefined : LIVE_SC;
  const volumes = input['volumeConfigurations'] as unknown[] | undefined;
  if (volumes !== undefined) {
    if (volumes.length > 0 && live.taskDefinition !== TD_EBS) {
      throw Object.assign(new Error('Volume configuration provided but no matching configuredAtLaunch volume found in task definition.'), { name: 'InvalidParameterException' });
    }
    live.volumes = volumes.length === 0 ? undefined : LIVE_VOLUMES;
  }
  if (volumes === undefined && live.taskDefinition === TD_EBS && live.volumes === undefined) {
    throw Object.assign(new Error('Task definition has configuredAtLaunch volume but no volume configuration provided at runtime.'), { name: 'InvalidParameterException' });
  }
  const lattice = input['vpcLatticeConfigurations'] as unknown[] | undefined;
  if (lattice !== undefined) live.lattice = lattice.length === 0 ? undefined : LIVE_LATTICE;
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
const driftedPaths = (out: string): string[] => {
  const [report] = JSON.parse(out) as Array<{ drifted: Array<{ changes: Array<{ path: string }> }> }>;
  return [
    ...new Set(report!.drifted.flatMap((d) => d.changes.map((c) => c.path.split('.')[0]!))),
  ].sort();
};

/** The record the deploy-time capture writes: the read of the live service, stamped. */
async function capturedRecord(observedOverride?: Record<string, unknown>): Promise<ResourceState> {
  const provider = new ECSProvider();
  const observed =
    observedOverride ??
    ((await provider.readCurrentState(SERVICE_ARN, 'Svc', TYPE, TEMPLATE)) as Record<string, unknown>);
  const record = {
    physicalId: SERVICE_ARN,
    resourceType: TYPE,
    properties: TEMPLATE,
    attributes: { Name: 'svc' },
    observedProperties: observed,
    provisionedBy: 'sdk',
  } as ResourceState;
  stampCcUnsetKeysAtCapture(record, provider);
  return record;
}

const stackOf = (record: ResourceState) => ({
  state: {
    version: STATE_SCHEMA_VERSION_CURRENT,
    stackName: 'TestStack',
    region: 'us-east-1',
    resources: { Svc: record },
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
        case 'UpdateServiceCommand':
          applyUpdate(cmd.input);
          return { service: { serviceArn: SERVICE_ARN, deployments: [] } };
        case 'UntagResourceCommand': {
          const keys = cmd.input['tagKeys'] as string[];
          live.tags = (live.tags ?? []).filter((t) => !keys.includes(t.key));
          return {};
        }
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

/** Each member set out of band, as `aws ecs update-service` leaves it (a volume needs TD_EBS). */
const SET_OUT_OF_BAND: Record<(typeof DEPLOYMENT_KEYS)[number], () => void> = {
  ServiceConnectConfiguration: () => {
    live.sc = LIVE_SC;
  },
  VolumeConfigurations: () => {
    live.taskDefinition = TD_EBS;
    live.volumes = LIVE_VOLUMES;
  },
  VpcLatticeConfigurations: () => {
    live.lattice = LIVE_LATTICE;
  },
};

describe('AWS::ECS::Service undeclared deployment members (go-to-k/cdkd#8545)', () => {
  it('the read leaves each out while unset, and the capture lists it unset', async () => {
    const record = await capturedRecord();
    for (const key of [...DEPLOYMENT_KEYS, ...LIST_KEYS]) {
      expect(record.observedProperties).not.toHaveProperty(key);
    }
    expect(record.ccUnsetKeysAtCapture).toEqual(
      expect.arrayContaining([...DEPLOYMENT_KEYS, ...LIST_KEYS])
    );
  });

  it('a declared empty list still reads []', async () => {
    const read = (await new ECSProvider().readCurrentState(SERVICE_ARN, 'Svc', TYPE, {
      ...TEMPLATE,
      LoadBalancers: [],
      PlacementConstraints: [],
      ServiceRegistries: [],
    })) as Record<string, unknown>;
    for (const key of LIST_KEYS) expect(read[key]).toEqual([]);
  });

  it('an EC2 service: an empty undeclared placement strategy is left out, a declared one reads []', async () => {
    live.launchType = 'EC2';
    const record = await capturedRecord();
    expect(record.observedProperties).not.toHaveProperty('PlacementStrategies');
    expect(record.observedProperties).not.toHaveProperty('PlacementStrategy');
    expect(record.ccUnsetKeysAtCapture).toContain('PlacementStrategies');
    const declared = (await new ECSProvider().readCurrentState(SERVICE_ARN, 'Svc', TYPE, {
      ...TEMPLATE,
      PlacementStrategies: [],
    })) as Record<string, unknown>;
    expect(declared['PlacementStrategies']).toEqual([]);
    live.strategy = [{ type: 'spread', field: 'instanceId' }];
    mockGetState.mockResolvedValue(stackOf(record));
    expect(driftedPaths(await runDrift(['--json']))).toContain('PlacementStrategies');
  });

  it('an untagged service reads no Tags; a tag added out of band is reported, and --revert untags it', async () => {
    const record = await capturedRecord();
    expect(record.observedProperties).not.toHaveProperty('Tags');
    expect(record.ccUnsetKeysAtCapture).toContain('Tags');
    const declared = (await new ECSProvider().readCurrentState(SERVICE_ARN, 'Svc', TYPE, {
      ...TEMPLATE,
      Tags: [],
    })) as Record<string, unknown>;
    expect(declared['Tags']).toEqual([]);
    live.tags = [{ key: 'oob', value: 'x' }];
    mockGetState.mockResolvedValue(stackOf(record));
    expect(driftedPaths(await runDrift(['--json']))).toEqual(['Tags']);
    exitSpy.mockClear();
    await runDrift(['--revert', '--yes']);
    expect(callsNamed('UntagResourceCommand').map((c) => c.input['tagKeys'])).toEqual([['oob']]);
    expect(exitCode()).toBe(0);
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
  });

  it('a service with no launch type: an empty undeclared capacity provider strategy is left out', async () => {
    live.launchType = '';
    const record = await capturedRecord();
    expect(record.observedProperties).not.toHaveProperty('CapacityProviderStrategy');
    expect(record.ccUnsetKeysAtCapture).toContain('CapacityProviderStrategy');
    const declared = (await new ECSProvider().readCurrentState(SERVICE_ARN, 'Svc', TYPE, {
      ...TEMPLATE,
      CapacityProviderStrategy: [],
    })) as Record<string, unknown>;
    expect(declared['CapacityProviderStrategy']).toEqual([]);
  });

  it('a volume revert with the task definition unchanged is refused before any write', async () => {
    // The template's task definition is the configured-at-launch one (an
    // external revision), and a volume configuration was added out of band.
    live.taskDefinition = TD_EBS;
    const record = await capturedRecord();
    record.properties = { ...TEMPLATE, TaskDefinition: TD_EBS };
    live.volumes = LIVE_VOLUMES;
    mockGetState.mockResolvedValue(stackOf(record));
    expect(driftedPaths(await runDrift(['--json']))).toEqual(['VolumeConfigurations']);
    exitSpy.mockClear();
    await runDrift(['--revert', '--yes']);
    expect(callsNamed('UpdateServiceCommand')).toEqual([]);
    expect(logged.lines.join('\n')).toMatch(/ECS refuses to clear a service's VolumeConfigurations/);
    expect(exitCode()).not.toBe(0);
    expect(live.volumes).toEqual(LIVE_VOLUMES);
  });

  // go-to-k/cdkd#8552: each list added out of band is reported, and
  // `--revert` sends `[]` (a removal alone is kept, CloudFormation parity).
  const LIST_CASES = [
    {
      key: 'ServiceRegistries',
      input: 'serviceRegistries',
      set: () => (live.registries = [{ registryArn: REGISTRY_ARN }]),
      left: () => live.registries,
    },
    {
      key: 'LoadBalancers',
      input: 'loadBalancers',
      set: () =>
        (live.loadBalancers = [{ targetGroupArn: TG_ARN, containerName: 'web', containerPort: 80 }]),
      left: () => live.loadBalancers,
    },
    {
      key: 'PlacementConstraints',
      input: 'placementConstraints',
      set: () => (live.constraints = [{ type: 'distinctInstance' }]),
      left: () => live.constraints,
    },
    {
      key: 'PlacementStrategies',
      input: 'placementStrategy',
      ec2: true,
      set: () => (live.strategy = [{ type: 'spread', field: 'attribute:ecs.availability-zone' }]),
      left: () => live.strategy,
    },
  ] as const;
  for (const c of LIST_CASES) {
    it(`${c.key} added out of band is reported, and --revert clears it with []`, async () => {
      if ('ec2' in c) live.launchType = 'EC2';
      const record = await capturedRecord();
      c.set();
      mockGetState.mockResolvedValue(stackOf(record));
      expect(driftedPaths(await runDrift(['--json']))).toEqual([c.key]);
      exitSpy.mockClear();
      await runDrift(['--revert', '--yes']);
      const updates = callsNamed('UpdateServiceCommand').map((u) => u.input);
      expect(updates).toHaveLength(1);
      expect(updates[0]![c.input]).toEqual([]);
      expect(exitCode()).toBe(0);
      expect(c.left()).toBeUndefined();
      // The revert's saved record (the last save) still compares the key: added
      // again, it is reported again.
      const after = saved.mock.calls.at(-1)?.[2] as StackState | undefined;
      expect(after?.resources['Svc']).toBeDefined();
      mockGetState.mockResolvedValue(stackOf(after!.resources['Svc']!));
      expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
      c.set();
      expect(driftedPaths(await runDrift(['--json']))).toEqual([c.key]);
    });
  }

  it('a declared member the deployment holds none of still reads cleared', async () => {
    const read = (await new ECSProvider().readCurrentState(SERVICE_ARN, 'Svc', TYPE, {
      ...TEMPLATE,
      ServiceConnectConfiguration: { Enabled: true, Services: [] },
      VolumeConfigurations: [],
      VpcLatticeConfigurations: [],
    })) as Record<string, unknown>;
    expect(read['ServiceConnectConfiguration']).toEqual({ Enabled: false });
    expect(read['VolumeConfigurations']).toEqual([]);
    expect(read['VpcLatticeConfigurations']).toEqual([]);
  });

  it('an untouched service is clean', async () => {
    mockGetState.mockResolvedValue(stackOf(await capturedRecord()));
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    expect(exitCode()).toBe(0);
  });

  for (const key of DEPLOYMENT_KEYS) {
    it(`${key} set out of band is reported`, async () => {
      const record = await capturedRecord();
      SET_OUT_OF_BAND[key]();
      mockGetState.mockResolvedValue(stackOf(record));
      const expected =
        key === 'VolumeConfigurations' ? ['TaskDefinition', key] : [key];
      expect(driftedPaths(await runDrift(['--json']))).toEqual(expected);
      expect(exitCode()).toBe(1);
    });
  }

  it('drift --revert clears all three in one UpdateService, and drift is clean after', async () => {
    const record = await capturedRecord();
    for (const key of DEPLOYMENT_KEYS) SET_OUT_OF_BAND[key]();
    mockGetState.mockResolvedValue(stackOf(record));
    await runDrift(['--revert', '--yes']);
    const updates = callsNamed('UpdateServiceCommand').map((c) => c.input);
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      taskDefinition: TD,
      serviceConnectConfiguration: { enabled: false },
      volumeConfigurations: [],
      vpcLatticeConfigurations: [],
    });
    expect(logged.lines.join('\n')).toMatch(/1 reverted/);
    expect(exitCode()).toBe(0);
    expect(live).toMatchObject({ sc: undefined, volumes: undefined, lattice: undefined });
    mockGetState.mockResolvedValue(stackOf(record));
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
  });

  it('a baseline captured as {Enabled:false} / [] (before #8545) is clean, and an enable is reported', async () => {
    const legacy = {
      ...((await capturedRecord()).observedProperties as Record<string, unknown>),
      ServiceConnectConfiguration: { Enabled: false },
      VolumeConfigurations: [],
      VpcLatticeConfigurations: [],
      LoadBalancers: [],
      PlacementConstraints: [],
      ServiceRegistries: [],
    };
    const record = await capturedRecord(legacy);
    mockGetState.mockResolvedValue(stackOf(record));
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    SET_OUT_OF_BAND.ServiceConnectConfiguration();
    expect(driftedPaths(await runDrift(['--json']))).toEqual(['ServiceConnectConfiguration']);
  });

  it('a capture under a controller with no PRIMARY deployment lists none of them', async () => {
    live.controller = 'CODE_DEPLOY';
    const record = await capturedRecord();
    for (const key of DEPLOYMENT_KEYS) {
      expect(record.observedProperties).not.toHaveProperty(key);
      expect(record.ccUnsetKeysAtCapture).not.toContain(key);
    }
    // Under the ECS controller the same keys are listed.
    live.controller = 'ECS';
    expect((await capturedRecord()).ccUnsetKeysAtCapture).toEqual(
      expect.arrayContaining([...DEPLOYMENT_KEYS])
    );
  });
});
