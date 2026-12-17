import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';

// go-to-k/cdkd#8554: an `AWS::ECS::Service` whose template declares no
// `Monitoring` / `GatewayConnectors`. They live on the service REVISION, read
// with `DescribeServiceRevisions`: only on the drift path for an undeclared
// one (never by a deploy), compared against unset, and `drift --revert`
// clears one set out of band. Shapes measured in us-east-1 (2026-12-17, a
// Fargate service at desiredCount 0): a service created with neither reads
// neither on its revision; `--monitoring` set reads as sent;
// `{metricConfigurations: []}` reads `{metricConfigurations: []}`.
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
import { withDriftOnlyKeysCarried } from '../../../src/provisioning/drift-only-read-keys.js';
import { withRefreshedObservedBaseline } from '../../../src/deployment/rollback-executor/replay-observed-refresh.js';
import { ECSProvider } from '../../../src/provisioning/providers/ecs-provider.js';
import { resetNotReadWarnings } from '../../../src/provisioning/providers/ecs/service-readback.js';

const TYPE = 'AWS::ECS::Service';
const ACCOUNT = '123456789012';
const CLUSTER_ARN = `arn:aws:ecs:us-east-1:${ACCOUNT}:cluster/c1`;
const SERVICE_ARN = `arn:aws:ecs:us-east-1:${ACCOUNT}:service/c1/svc`;
const TD = `arn:aws:ecs:us-east-1:${ACCOUNT}:task-definition/td:1`;
const REVISION = `arn:aws:ecs:us-east-1:${ACCOUNT}:service-revision/c1/svc/2222`;
const GATEWAY = `arn:aws:ecs:us-east-1:${ACCOUNT}:gateway/gw`;

/** A template that declares neither revision member. */
const TEMPLATE: Record<string, unknown> = {
  Cluster: CLUSTER_ARN,
  ServiceName: 'svc',
  TaskDefinition: TD,
  DesiredCount: 0,
  LaunchType: 'FARGATE',
};

const MONITORING_20 = {
  metricConfigurations: [{ metricNames: ['CPUUtilization'], resolutionSeconds: 20 }],
};
const CONNECTOR = { portName: 'web', gatewayArn: GATEWAY, filters: { accessTypes: ['PRIVATE'] } };

interface Live {
  monitoring: Record<string, unknown> | undefined;
  connectors: unknown[] | undefined;
  revisionFails: boolean;
}
const live = vi.hoisted(() => ({}) as Live);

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
        deployments: [{ id: 'ecs-svc/2222', status: 'PRIMARY', taskDefinition: TD }],
        currentServiceRevisions: [{ arn: REVISION }],
      },
    ],
    failures: [],
  };
}

function describeServiceRevisions(): Record<string, unknown> {
  if (live.revisionFails) {
    throw Object.assign(new Error('denied'), { name: 'AccessDeniedException' });
  }
  return {
    serviceRevisions: [
      {
        serviceRevisionArn: REVISION,
        ...(live.monitoring !== undefined && { monitoring: live.monitoring }),
        ...(live.connectors !== undefined && { gatewayConnectors: live.connectors }),
      },
    ],
    failures: [],
  };
}

/** ECS applying an UpdateService, as measured (and as the gateway integ's phase 4 reads `[]`). */
function applyUpdate(input: Record<string, unknown>): void {
  if (input['monitoring'] !== undefined) live.monitoring = input['monitoring'] as Record<string, unknown>;
  const connectors = input['gatewayConnectors'] as unknown[] | undefined;
  if (connectors !== undefined) live.connectors = connectors.length === 0 ? undefined : connectors;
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

/**
 * The record a deploy writes: the deploy's capture read (`afterOwnWrite`, the
 * context the deploy engine passes), stamped.
 */
async function deployedRecord(): Promise<ResourceState> {
  const provider = new ECSProvider();
  const observed = (await provider.readCurrentState(SERVICE_ARN, 'Svc', TYPE, TEMPLATE, {
    afterOwnWrite: true,
  })) as Record<string, unknown>;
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
  live.monitoring = undefined;
  live.connectors = undefined;
  live.revisionFails = false;
  clearWriteOnlyDriftPathsCache();
  ecsSend.mockReset().mockImplementation(
    async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
      switch (cmd.constructor.name) {
        case 'DescribeServicesCommand':
          return describeServices();
        case 'DescribeServiceRevisionsCommand':
          return describeServiceRevisions();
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

describe('AWS::ECS::Service undeclared Monitoring / GatewayConnectors (go-to-k/cdkd#8554)', () => {
  it('a deploy-time read makes no DescribeServiceRevisions call for an undeclared service', async () => {
    const provider = new ECSProvider();
    // The deploy's captures (`afterOwnWrite`), and a read with no context.
    await provider.readCurrentState(SERVICE_ARN, 'Svc', TYPE, TEMPLATE, { afterOwnWrite: true });
    await provider.readCurrentState(SERVICE_ARN, 'Svc', TYPE, TEMPLATE);
    // A read after own write even with a drift baseline in the context.
    await provider.readCurrentState(SERVICE_ARN, 'Svc', TYPE, TEMPLATE, {
      afterOwnWrite: true,
      driftBaseline: {},
    });
    expect(callsNamed('DescribeServiceRevisionsCommand')).toEqual([]);
  });

  it('an untouched service is clean, and drift reads the revision', async () => {
    mockGetState.mockResolvedValue(stackOf(await deployedRecord()));
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    expect(callsNamed('DescribeServiceRevisionsCommand')).toHaveLength(1);
    expect(exitCode()).toBe(0);
  });

  it('a cleared monitoring ({metricConfigurations: []}) reads as unset', async () => {
    live.monitoring = { metricConfigurations: [] };
    mockGetState.mockResolvedValue(stackOf(await deployedRecord()));
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
  });

  it('Monitoring set out of band is reported; --revert clears it; drift is clean after', async () => {
    const record = await deployedRecord();
    live.monitoring = MONITORING_20;
    mockGetState.mockResolvedValue(stackOf(record));
    expect(driftedPaths(await runDrift(['--json']))).toEqual(['Monitoring']);
    exitSpy.mockClear();
    await runDrift(['--revert', '--yes']);
    const updates = callsNamed('UpdateServiceCommand').map((c) => c.input);
    expect(updates).toHaveLength(1);
    expect(updates[0]!['monitoring']).toEqual({ metricConfigurations: [] });
    expect(exitCode()).toBe(0);
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
  });

  it('GatewayConnectors set out of band is reported; --revert sends [] and clears it', async () => {
    const record = await deployedRecord();
    live.connectors = [CONNECTOR];
    mockGetState.mockResolvedValue(stackOf(record));
    expect(driftedPaths(await runDrift(['--json']))).toEqual(['GatewayConnectors']);
    exitSpy.mockClear();
    await runDrift(['--revert', '--yes']);
    const updates = callsNamed('UpdateServiceCommand').map((c) => c.input);
    expect(updates).toHaveLength(1);
    expect(updates[0]!['gatewayConnectors']).toEqual([]);
    expect(exitCode()).toBe(0);
    expect(live.connectors).toBeUndefined();
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
  });

  it('a failed revision read warns and leaves an undeclared member at the baseline (uncompared)', async () => {
    const record = await deployedRecord();
    record.observedProperties = { ...record.observedProperties, Monitoring: { MetricConfigurations: [] } };
    live.monitoring = MONITORING_20;
    live.revisionFails = true;
    mockGetState.mockResolvedValue(stackOf(record));
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    expect(logged.lines.join('\n')).toMatch(/Monitoring, GatewayConnectors not read \(AccessDeniedException; allow ecs:DescribeServiceRevisions\)/);
  });

  it('an accepted out-of-band Monitoring stays recorded through an in-place update capture, and is clean', async () => {
    const record = await deployedRecord();
    live.monitoring = MONITORING_20;
    mockGetState.mockResolvedValue(stackOf(record));
    await runDrift(['--accept', '--yes']);
    const accepted = (saved.mock.calls.at(-1)?.[2] as StackState).resources['Svc']!;
    expect(accepted.observedProperties).toHaveProperty('Monitoring');
    // An in-place update's capture (no revision read) carries the accepted value.
    const captured = (await new ECSProvider().readCurrentState(SERVICE_ARN, 'Svc', TYPE, TEMPLATE, {
      afterOwnWrite: true,
    })) as Record<string, unknown>;
    expect(captured).not.toHaveProperty('Monitoring');
    const carried = withDriftOnlyKeysCarried(
      captured,
      new ECSProvider(),
      TYPE,
      TEMPLATE,
      accepted
    );
    expect(carried['Monitoring']).toEqual(accepted.observedProperties!['Monitoring']);
    mockGetState.mockResolvedValue(stackOf({ ...accepted, observedProperties: carried }));
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
  });

  it('a declared one is never at its default, and the type-level answer keeps both unknown', () => {
    const provider = new ECSProvider();
    expect(provider.getDriftAbsentMeansDefaultKeys(TYPE, TEMPLATE)).toEqual([
      'Monitoring',
      'GatewayConnectors',
    ]);
    expect(
      provider.getDriftAbsentMeansDefaultKeys(TYPE, { ...TEMPLATE, Monitoring: {}, GatewayConnectors: [] })
    ).toEqual([]);
    expect(provider.getDriftOnlyReadKeys(TYPE, TEMPLATE)).toEqual(['Monitoring', 'GatewayConnectors']);
    expect(provider.getDriftUnknownPaths!(TYPE, TEMPLATE)).toEqual(['ForceNewDeployment', 'Role']);
    expect(provider.getDriftUnknownPaths!(TYPE)).toEqual([
      'ForceNewDeployment',
      'Monitoring',
      'GatewayConnectors',
      'Role',
    ]);
    expect(provider.getDriftAbsentMeansDefaultKeys('AWS::ECS::Cluster', {})).toEqual([]);
  });

  describe('a GatewayConnectors the update keeps on removal (#5634) stays recorded', () => {
    const DECLARED = {
      ...TEMPLATE,
      GatewayConnectors: [{ PortName: 'web', GatewayArn: GATEWAY, Filters: { AccessTypes: ['PRIVATE'] } }],
    };
    /** A record captured after a deploy of `properties` (the deploy's own read). */
    async function recordOf(properties: Record<string, unknown>): Promise<ResourceState> {
      const observed = (await new ECSProvider().readCurrentState(SERVICE_ARN, 'Svc', TYPE, properties, {
        afterOwnWrite: true,
      })) as Record<string, unknown>;
      return {
        physicalId: SERVICE_ARN,
        resourceType: TYPE,
        properties,
        attributes: { Name: 'svc' },
        observedProperties: observed,
        provisionedBy: 'sdk',
      } as ResourceState;
    }

    it('declared, then dropped by an in-place deploy: the capture keeps it, drift is clean, --revert sends nothing', async () => {
      live.connectors = [CONNECTOR];
      const previous = await recordOf(DECLARED);
      expect(previous.observedProperties).toHaveProperty('GatewayConnectors');
      // The update that dropped the declaration sent nothing: AWS keeps the connector.
      const captured = (await new ECSProvider().readCurrentState(SERVICE_ARN, 'Svc', TYPE, TEMPLATE, {
        afterOwnWrite: true,
      })) as Record<string, unknown>;
      expect(captured).not.toHaveProperty('GatewayConnectors');
      const carried = withDriftOnlyKeysCarried(captured, new ECSProvider(), TYPE, TEMPLATE, previous);
      expect(carried['GatewayConnectors']).toEqual(previous.observedProperties!['GatewayConnectors']);
      const record = { ...previous, properties: TEMPLATE, observedProperties: carried };
      mockGetState.mockResolvedValue(stackOf(record));
      expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
      exitSpy.mockClear();
      await runDrift(['--revert', '--yes']);
      expect(callsNamed('UpdateServiceCommand')).toEqual([]);
      expect(live.connectors).toEqual([CONNECTOR]);
    });

    it('a rollback reverting a deploy that ADDED one: the revert keeps it, and the refresh records what AWS holds', async () => {
      // The restored record: no connector declared or recorded.
      const restored = await recordOf(TEMPLATE);
      expect(restored.observedProperties).not.toHaveProperty('GatewayConnectors');
      // The forward deploy added it (a completed op: `op.properties` is what it
      // wrote); its record carries no capture, as `update-in-place` writes it.
      live.connectors = [CONNECTOR];
      const forward = { ...restored, properties: DECLARED, observedProperties: undefined };
      // The revert's update() (a removal) sends no gatewayConnectors: AWS keeps it.
      const out = await withRefreshedObservedBaseline(restored, {
        provider: new ECSProvider(),
        routedTo: 'sdk',
        op: { logicalId: 'Svc', resourceType: TYPE, properties: DECLARED },
        desiredProps: TEMPLATE,
        restored,
        stateResources: { Svc: forward },
        secrets: new Map(),
        noEcho: { substituted: [] },
        mask: (text: string) => text,
        logger: { debug: () => {} },
        inScope: <T>(fn: () => T) => fn(),
        capture: undefined,
        publicTokens: new Set(),
      } as never);
      expect(out.observedProperties?.['GatewayConnectors']).toEqual(DECLARED.GatewayConnectors);
      expect(callsNamed('DescribeServiceRevisionsCommand')).toEqual([]);
      mockGetState.mockResolvedValue(stackOf(out));
      expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    });

    it('a dropped declared-empty list carries [], which drift does not report', async () => {
      const previous = await recordOf({ ...TEMPLATE, GatewayConnectors: [] });
      expect(previous.observedProperties!['GatewayConnectors']).toEqual([]);
      const captured = (await new ECSProvider().readCurrentState(SERVICE_ARN, 'Svc', TYPE, TEMPLATE, {
        afterOwnWrite: true,
      })) as Record<string, unknown>;
      const carried = withDriftOnlyKeysCarried(captured, new ECSProvider(), TYPE, TEMPLATE, previous);
      expect(carried['GatewayConnectors']).toEqual([]);
      mockGetState.mockResolvedValue(
        stackOf({ ...previous, properties: TEMPLATE, observedProperties: carried })
      );
      expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    });

    it('a rollback of a FAILED op (attempted only) carries nothing: no evidence the connector landed', async () => {
      const restored = await recordOf(TEMPLATE);
      const out = await withRefreshedObservedBaseline(restored, {
        provider: new ECSProvider(),
        routedTo: 'sdk',
        op: { logicalId: 'Svc', resourceType: TYPE, attemptedProperties: DECLARED },
        desiredProps: TEMPLATE,
        restored,
        stateResources: {},
        secrets: new Map(),
        noEcho: { substituted: [] },
        mask: (text: string) => text,
        logger: { debug: () => {} },
        inScope: <T>(fn: () => T) => fn(),
        capture: undefined,
        publicTokens: new Set(),
      } as never);
      expect(out.observedProperties).not.toHaveProperty('GatewayConnectors');
    });

    it('Monitoring is not kept on removal: a dropped declaration carries nothing', async () => {
      live.monitoring = MONITORING_20;
      const previous = await recordOf({ ...TEMPLATE, Monitoring: { MetricConfigurations: [] } });
      const captured = (await new ECSProvider().readCurrentState(SERVICE_ARN, 'Svc', TYPE, TEMPLATE, {
        afterOwnWrite: true,
      })) as Record<string, unknown>;
      const carried = withDriftOnlyKeysCarried(captured, new ECSProvider(), TYPE, TEMPLATE, previous);
      expect(carried).not.toHaveProperty('Monitoring');
    });
  });
});
