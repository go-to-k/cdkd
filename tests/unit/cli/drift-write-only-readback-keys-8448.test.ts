import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';

// go-to-k/cdkd#8448: four schema write-only keys the SDK read reports whenever
// set are declared read back (`getDriftReadbackKeys`), so a capture lists them
// unset and drift reports one that appears. Real `cdkd drift`, real providers,
// mocked clients answering as AWS did (us-east-1, 2026-12-17, a throwaway
// cluster, key, WebSocket route and delivery destination):
// - `DescribeClusters` omits `serviceConnectDefaults` on a cluster with no
//   default namespace, returns it once one is set, and omits it again after
//   `UpdateCluster` with `serviceConnectDefaults: { namespace: "" }`;
// - `GetKeyRotationStatus` omits `RotationPeriodInDays` while rotation is off,
//   returns 365 after `EnableKeyRotation` with no period, and omits it again
//   after `DisableKeyRotation`;
// - `GetRoute` omits `RequestParameters` on a route with none, returns the
//   map once one is set, and omits it again after `DeleteRouteRequestParameter`;
// - `GetDeliveryDestinationPolicy` answers `{ policy: {} }` on a destination
//   with no policy, the document once one is put, and `{ policy: {} }` again
//   after `DeleteDeliveryDestinationPolicy`.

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
const logsSend = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(() => ({
    get s3() {
      return {};
    },
    get iam() {
      return { send: vi.fn() };
    },
    get cloudWatchLogs() {
      return { send: logsSend, config: { region: async () => 'us-east-1' } };
    },
    clientsForRegion: () => ({}),
    destroy: vi.fn(),
  })),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (_clients: unknown, fn: () => unknown) => fn(),
  getAwsClients: () => ({
    clientsForRegion: () => ({}),
    cloudWatchLogs: { send: logsSend, config: { region: async () => 'us-east-1' } },
  }),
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
  const actual = await importOriginal<typeof import('../../../src/provisioning/write-only-properties.js')>();
  return {
    ...actual,
    tryGetTopLevelWriteOnlyProperties: vi.fn(async (type: string) =>
      actual.getSnapshotTopLevelWriteOnlyProperties(type)
    ),
  };
});

const ecsSend = vi.hoisted(() => vi.fn());
vi.mock('@aws-sdk/client-ecs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-ecs')>()),
  ECSClient: function ECSClient() {
    return { send: ecsSend, config: { region: async () => 'us-east-1' } };
  },
}));
const kmsSend = vi.hoisted(() => vi.fn());
vi.mock('@aws-sdk/client-kms', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-kms')>()),
  KMSClient: function KMSClient() {
    return { send: kmsSend, config: { region: async () => 'us-east-1' } };
  },
}));
const apiv2Send = vi.hoisted(() => vi.fn());
vi.mock('@aws-sdk/client-apigatewayv2', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-apigatewayv2')>()),
  ApiGatewayV2Client: function ApiGatewayV2Client() {
    return { send: apiv2Send, config: { region: async () => 'us-east-1' } };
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
import { ECSProvider } from '../../../src/provisioning/providers/ecs-provider.js';
import { KMSProvider } from '../../../src/provisioning/providers/kms-provider.js';
import { stampCcUnsetKeysAtCapture } from '../../../src/provisioning/cc-unset-at-capture.js';
import { ApiGatewayV2Provider } from '../../../src/provisioning/providers/apigatewayv2-provider.js';
import { LogsDeliveryDestinationProvider } from '../../../src/provisioning/providers/logs-delivery-destination-provider.js';
import type { ResourceProvider } from '../../../src/types/resource.js';

const CLUSTER = 'AWS::ECS::Cluster';
const KEY = 'AWS::KMS::Key';
const CLUSTER_ARN = 'arn:aws:ecs:us-east-1:000000000000:cluster/c';
const NAMESPACE_ARN = 'arn:aws:servicediscovery:us-east-1:000000000000:namespace/ns-abc';
const KEY_ID = '11111111-2222-3333-4444-555555555555';
const KEY_ARN = `arn:aws:kms:us-east-1:000000000000:key/${KEY_ID}`;
const POLICY = {
  Version: '2012-10-17',
  Statement: [
    {
      Sid: 'Enable IAM User Permissions',
      Effect: 'Allow',
      Principal: { AWS: 'arn:aws:iam::000000000000:root' },
      Action: 'kms:*',
      Resource: '*',
    },
  ],
};

const ROUTE = 'AWS::ApiGatewayV2::Route';
const DESTINATION = 'AWS::Logs::DeliveryDestination';
const DESTINATION_ARN = 'arn:aws:logs:us-east-1:000000000000:delivery-destination:dest';
const LOG_GROUP_ARN = 'arn:aws:logs:us-east-1:000000000000:log-group:/g:*';
const DESTINATION_POLICY = {
  Version: '2012-10-17',
  Statement: [
    {
      Sid: 'A',
      Effect: 'Allow',
      Principal: { AWS: '111111111111' },
      Action: 'logs:CreateDelivery',
      Resource: DESTINATION_ARN,
    },
  ],
};

const live = vi.hoisted(() => ({
  namespace: undefined as string | undefined,
  rotation: false,
  period: undefined as number | undefined,
  routeParameters: undefined as Record<string, { Required: boolean }> | undefined,
  destinationPolicy: undefined as string | undefined,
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

const READS = new Set([
  'DescribeClustersCommand',
  'DescribeKeyCommand',
  'GetKeyPolicyCommand',
  'GetKeyRotationStatusCommand',
  'ListResourceTagsCommand',
  'GetRouteCommand',
  'GetDeliveryDestinationCommand',
  'GetDeliveryDestinationPolicyCommand',
  'ListTagsForResourceCommand',
]);
const writes = (send: typeof ecsSend) =>
  send.mock.calls
    .map(([cmd]) => cmd as { constructor: { name: string }; input: Record<string, unknown> })
    .filter((cmd) => !READS.has(cmd.constructor.name));

let exitSpy: ReturnType<typeof vi.spyOn>;
const exitCode = (): number | undefined => {
  const calls = exitSpy.mock.calls;
  return calls.length === 0 ? 0 : (calls[calls.length - 1]![0] as number | undefined);
};
const driftedPaths = (out: string): string[] => {
  const [report] = JSON.parse(out) as Array<{ drifted: Array<{ changes: Array<{ path: string }> }> }>;
  return report!.drifted.flatMap((d) => d.changes.map((c) => c.path)).sort();
};

function stack(resource: ResourceState) {
  return {
    state: {
      version: 3,
      stackName: 'TestStack',
      region: 'us-east-1',
      resources: { R: resource },
      outputs: {},
      lastModified: 0,
    } as StackState,
    etag: '"etag-1"',
  };
}

/** A record as the SDK route's deploy captures it: the read now, its unset keys listed. */
async function captured(
  type: string,
  physicalId: string,
  properties: Record<string, unknown>
): Promise<ResourceState> {
  const provider = registry.provider as ResourceProvider;
  const record: ResourceState = {
    physicalId,
    resourceType: type,
    properties,
    attributes: {},
    dependencies: [],
    provisionedBy: 'sdk',
    observedProperties: (await provider.readCurrentState!(physicalId, 'R', type, properties)) as Record<
      string,
      unknown
    >,
  };
  stampCcUnsetKeysAtCapture(record, provider);
  ecsSend.mockClear();
  kmsSend.mockClear();
  apiv2Send.mockClear();
  logsSend.mockClear();
  return record;
}

beforeEach(() => {
  live.namespace = undefined;
  live.rotation = false;
  live.period = undefined;
  live.routeParameters = undefined;
  live.destinationPolicy = undefined;
  apiv2Send.mockReset().mockImplementation(
    async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
      switch (cmd.constructor.name) {
        case 'GetRouteCommand':
          return {
            ApiKeyRequired: false,
            AuthorizationType: 'NONE',
            RouteId: 'route1',
            RouteKey: '$connect',
            ...(live.routeParameters !== undefined && {
              RequestParameters: structuredClone(live.routeParameters),
            }),
          };
        case 'DeleteRouteRequestParameterCommand': {
          const key = cmd.input['RequestParameterKey'] as string;
          const rest = { ...live.routeParameters };
          delete rest[key];
          live.routeParameters = Object.keys(rest).length === 0 ? undefined : rest;
          return {};
        }
        default:
          return {};
      }
    }
  );
  logsSend.mockReset().mockImplementation(
    async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
      switch (cmd.constructor.name) {
        case 'GetDeliveryDestinationCommand':
          return {
            deliveryDestination: {
              name: 'dest',
              arn: DESTINATION_ARN,
              deliveryDestinationType: 'CWL',
              outputFormat: 'json',
              deliveryDestinationConfiguration: { destinationResourceArn: LOG_GROUP_ARN },
            },
          };
        case 'GetDeliveryDestinationPolicyCommand':
          // AWS's measured answer for a destination with no policy: `{ policy: {} }`.
          return {
            policy:
              live.destinationPolicy === undefined
                ? {}
                : { deliveryDestinationPolicy: live.destinationPolicy },
          };
        case 'DeleteDeliveryDestinationPolicyCommand':
          live.destinationPolicy = undefined;
          return {};
        case 'ListTagsForResourceCommand':
          return { tags: {} };
        default:
          return {};
      }
    }
  );
  logged.lines.length = 0;
  clearWriteOnlyDriftPathsCache();
  vi.stubEnv('CDKD_NO_WAIT', 'true');
  saved.mockReset().mockResolvedValue('"etag-2"');
  ecsSend.mockReset().mockImplementation(
    async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
      const cluster = () => ({
        clusterArn: CLUSTER_ARN,
        clusterName: 'c',
        status: 'ACTIVE',
        capacityProviders: [],
        defaultCapacityProviderStrategy: [],
        settings: [{ name: 'containerInsights', value: 'disabled' }],
        tags: [],
        ...(live.namespace !== undefined && {
          serviceConnectDefaults: { namespace: live.namespace },
        }),
      });
      switch (cmd.constructor.name) {
        case 'DescribeClustersCommand':
          return { clusters: [cluster()], failures: [] };
        case 'UpdateClusterCommand': {
          const scd = cmd.input['serviceConnectDefaults'] as { namespace?: string } | undefined;
          // AWS's measured answer: "" clears the default namespace.
          if (scd !== undefined) live.namespace = scd.namespace === '' ? undefined : scd.namespace;
          return { cluster: cluster() };
        }
        default:
          return {};
      }
    }
  );
  kmsSend.mockReset().mockImplementation(
    async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
      switch (cmd.constructor.name) {
        case 'DescribeKeyCommand':
          return {
            KeyMetadata: {
              KeyId: KEY_ID,
              Arn: KEY_ARN,
              Description: '',
              KeySpec: 'SYMMETRIC_DEFAULT',
              KeyUsage: 'ENCRYPT_DECRYPT',
              Enabled: true,
              KeyState: 'Enabled',
              MultiRegion: false,
              Origin: 'AWS_KMS',
            },
          };
        case 'GetKeyPolicyCommand':
          return { Policy: JSON.stringify(POLICY) };
        case 'GetKeyRotationStatusCommand':
          return {
            KeyRotationEnabled: live.rotation,
            ...(live.period !== undefined && { RotationPeriodInDays: live.period }),
          };
        case 'ListResourceTagsCommand':
          return { Tags: [], Truncated: false };
        case 'EnableKeyRotationCommand':
          live.rotation = true;
          live.period = (cmd.input['RotationPeriodInDays'] as number | undefined) ?? 365;
          return {};
        case 'DisableKeyRotationCommand':
          live.rotation = false;
          live.period = undefined;
          return {};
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
  vi.unstubAllEnvs();
});

const clusterTemplate = () => ({ ClusterName: 'c' });
const keyTemplate = () => ({ KeyPolicy: POLICY });

describe('ECS cluster ServiceConnectDefaults set out of band (go-to-k/cdkd#8448)', () => {
  beforeEach(() => {
    registry.provider = new ECSProvider();
  });

  it('is declared, and the read reports it whenever set', async () => {
    expect(new ECSProvider().getDriftReadbackKeys(CLUSTER)).toContain('ServiceConnectDefaults');
    live.namespace = NAMESPACE_ARN;
    const observed = (await (registry.provider as ECSProvider).readCurrentState(
      'c',
      'R',
      CLUSTER
    )) as Record<string, unknown>;
    expect(observed['ServiceConnectDefaults']).toEqual({ Namespace: NAMESPACE_ARN });
  });

  it('a capture lists it, and drift reports the namespace that appears', async () => {
    const resource = await captured(CLUSTER, 'c', clusterTemplate());
    expect(resource.ccUnsetKeysAtCapture).toContain('ServiceConnectDefaults');
    live.namespace = NAMESPACE_ARN;
    mockGetState.mockResolvedValue(stack(resource));
    expect(driftedPaths(await runDrift(['--json']))).toEqual(['ServiceConnectDefaults']);
  });

  it('its revert clears the namespace with the measured "" and reads back clean', async () => {
    const resource = await captured(CLUSTER, 'c', clusterTemplate());
    live.namespace = NAMESPACE_ARN;
    mockGetState.mockResolvedValue(stack(resource));
    await runDrift(['--revert', '--yes']);
    expect(exitCode()).toBe(0);
    expect(writes(ecsSend).map((c) => [c.constructor.name, c.input])).toEqual([
      ['UpdateClusterCommand', { cluster: 'c', serviceConnectDefaults: { namespace: '' } }],
    ]);
    expect(live.namespace).toBeUndefined();
  });

  it('an unchanged cluster stays clean, and one recorded with a namespace keeps comparing it', async () => {
    mockGetState.mockResolvedValue(stack(await captured(CLUSTER, 'c', clusterTemplate())));
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    live.namespace = NAMESPACE_ARN;
    const declared = await captured(CLUSTER, 'c', {
      ...clusterTemplate(),
      ServiceConnectDefaults: { Namespace: 'ns' },
    });
    expect(declared.ccUnsetKeysAtCapture ?? []).not.toContain('ServiceConnectDefaults');
    mockGetState.mockResolvedValue(stack(declared));
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
  });

  it('a record captured before the key was declared stays quiet (its list never proved it unset)', async () => {
    const resource = await captured(CLUSTER, 'c', clusterTemplate());
    resource.ccUnsetKeysAtCapture = resource.ccUnsetKeysAtCapture!.filter(
      (key) => key !== 'ServiceConnectDefaults'
    );
    live.namespace = NAMESPACE_ARN;
    mockGetState.mockResolvedValue(stack(resource));
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
  });
});

describe('KMS key RotationPeriodInDays set out of band (go-to-k/cdkd#8448)', () => {
  beforeEach(() => {
    registry.provider = new KMSProvider();
  });

  it('is declared, and the read reports it exactly while rotation is on', async () => {
    expect(new KMSProvider().getDriftReadbackKeys(KEY)).toContain('RotationPeriodInDays');
    const provider = registry.provider as KMSProvider;
    const off = (await provider.readCurrentState(KEY_ID, 'R', KEY, {})) as Record<string, unknown>;
    expect(off).not.toHaveProperty('RotationPeriodInDays');
    live.rotation = true;
    live.period = 365;
    const on = (await provider.readCurrentState(KEY_ID, 'R', KEY, {})) as Record<string, unknown>;
    expect(on['RotationPeriodInDays']).toBe(365);
  });

  it('a capture lists it, and drift reports the period beside the rotation turned on', async () => {
    const resource = await captured(KEY, KEY_ID, keyTemplate());
    expect(resource.ccUnsetKeysAtCapture).toContain('RotationPeriodInDays');
    live.rotation = true;
    live.period = 90;
    mockGetState.mockResolvedValue(stack(resource));
    expect(driftedPaths(await runDrift(['--json']))).toEqual([
      'EnableKeyRotation',
      'RotationPeriodInDays',
    ]);
  });

  it('its revert turns rotation off, which removes the period, and reads back clean', async () => {
    const resource = await captured(KEY, KEY_ID, keyTemplate());
    live.rotation = true;
    live.period = 90;
    mockGetState.mockResolvedValue(stack(resource));
    await runDrift(['--revert', '--yes']);
    expect(exitCode()).toBe(0);
    expect(writes(kmsSend).map((c) => c.constructor.name)).toEqual(['DisableKeyRotationCommand']);
    expect(live).toMatchObject({ rotation: false, period: undefined });
    mockGetState.mockResolvedValue(stack(resource));
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
  });

  it('with rotation declared on but no period read at capture, its revert sends the default 365', async () => {
    // A capture that read rotation on but no period (a read racing the enable).
    live.rotation = true;
    const resource = await captured(KEY, KEY_ID, { ...keyTemplate(), EnableKeyRotation: true });
    expect(resource.ccUnsetKeysAtCapture).toContain('RotationPeriodInDays');
    live.period = 90;
    mockGetState.mockResolvedValue(stack(resource));
    expect(driftedPaths(await runDrift(['--json']))).toEqual(['RotationPeriodInDays']);
    exitSpy.mockClear();
    kmsSend.mockClear();
    await runDrift(['--revert', '--yes']);
    expect(exitCode()).toBe(0);
    expect(writes(kmsSend).map((c) => [c.constructor.name, c.input])).toEqual([
      ['EnableKeyRotationCommand', { KeyId: KEY_ID, RotationPeriodInDays: 365 }],
    ]);
    // Measured: EnableKeyRotation with 365 on a rotating key reads back 365,
    // the schema default drift does not report.
    expect(live).toMatchObject({ rotation: true, period: 365 });
    mockGetState.mockResolvedValue(stack(resource));
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
  });

  it('a key recorded rotating keeps its period in the baseline, never listed unset', async () => {
    live.rotation = true;
    live.period = 365;
    const resource = await captured(KEY, KEY_ID, { ...keyTemplate(), EnableKeyRotation: true });
    expect(resource.ccUnsetKeysAtCapture ?? []).not.toContain('RotationPeriodInDays');
    mockGetState.mockResolvedValue(stack(resource));
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
  });

  it('a record captured before the key was declared reports only the rotation', async () => {
    const resource = await captured(KEY, KEY_ID, keyTemplate());
    resource.ccUnsetKeysAtCapture = resource.ccUnsetKeysAtCapture!.filter(
      (key) => key !== 'RotationPeriodInDays'
    );
    live.rotation = true;
    live.period = 90;
    mockGetState.mockResolvedValue(stack(resource));
    expect(driftedPaths(await runDrift(['--json']))).toEqual(['EnableKeyRotation']);
  });
});

describe('API Gateway v2 route RequestParameters set out of band (go-to-k/cdkd#8448)', () => {
  const routeTemplate = () => ({ ApiId: 'api1', RouteKey: '$connect' });
  const PARAMETERS = { 'route.request.querystring.foo': { Required: true } };

  beforeEach(() => {
    registry.provider = new ApiGatewayV2Provider();
  });

  it('is declared, and the read reports it whenever set', async () => {
    expect(new ApiGatewayV2Provider().getDriftReadbackKeys(ROUTE)).toContain('RequestParameters');
    live.routeParameters = structuredClone(PARAMETERS);
    const observed = (await (registry.provider as ApiGatewayV2Provider).readCurrentState(
      'route1',
      'R',
      ROUTE,
      routeTemplate()
    )) as Record<string, unknown>;
    expect(observed['RequestParameters']).toEqual(PARAMETERS);
  });

  it('a capture lists it, and drift reports the parameter that appears', async () => {
    const resource = await captured(ROUTE, 'route1', routeTemplate());
    expect(resource.ccUnsetKeysAtCapture).toContain('RequestParameters');
    live.routeParameters = structuredClone(PARAMETERS);
    mockGetState.mockResolvedValue(stack(resource));
    expect(driftedPaths(await runDrift(['--json']))).toEqual(['RequestParameters']);
  });

  it('its revert deletes each parameter and reads back clean', async () => {
    const resource = await captured(ROUTE, 'route1', routeTemplate());
    live.routeParameters = structuredClone(PARAMETERS);
    mockGetState.mockResolvedValue(stack(resource));
    await runDrift(['--revert', '--yes']);
    expect(exitCode()).toBe(0);
    expect(writes(apiv2Send).map((c) => [c.constructor.name, c.input])).toEqual([
      [
        'DeleteRouteRequestParameterCommand',
        { ApiId: 'api1', RouteId: 'route1', RequestParameterKey: 'route.request.querystring.foo' },
      ],
    ]);
    expect(live.routeParameters).toBeUndefined();
  });

  it('an unchanged route stays clean (an HTTP or WebSocket route with none reads no key, measured)', async () => {
    mockGetState.mockResolvedValue(stack(await captured(ROUTE, 'route1', routeTemplate())));
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
  });

  it('a record captured before the key was declared stays quiet', async () => {
    const resource = await captured(ROUTE, 'route1', routeTemplate());
    resource.ccUnsetKeysAtCapture = resource.ccUnsetKeysAtCapture!.filter(
      (key) => key !== 'RequestParameters'
    );
    live.routeParameters = structuredClone(PARAMETERS);
    mockGetState.mockResolvedValue(stack(resource));
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
  });
});

describe('Logs delivery destination policy set out of band (go-to-k/cdkd#8448)', () => {
  const destinationTemplate = () => ({
    Name: 'dest',
    DestinationResourceArn: LOG_GROUP_ARN,
  });

  beforeEach(() => {
    registry.provider = new LogsDeliveryDestinationProvider();
  });

  it('is declared, and the read reports it whenever set', async () => {
    expect(new LogsDeliveryDestinationProvider().getDriftReadbackKeys(DESTINATION)).toContain(
      'DeliveryDestinationPolicy'
    );
    live.destinationPolicy = JSON.stringify(DESTINATION_POLICY);
    const observed = (await (
      registry.provider as LogsDeliveryDestinationProvider
    ).readCurrentState('dest', 'R', DESTINATION, destinationTemplate())) as Record<string, unknown>;
    expect(observed['DeliveryDestinationPolicy']).toEqual({
      DeliveryDestinationPolicy: DESTINATION_POLICY,
    });
  });

  it('a capture lists it, and drift reports the policy that appears', async () => {
    const resource = await captured(DESTINATION, 'dest', destinationTemplate());
    expect(resource.ccUnsetKeysAtCapture).toContain('DeliveryDestinationPolicy');
    live.destinationPolicy = JSON.stringify(DESTINATION_POLICY);
    mockGetState.mockResolvedValue(stack(resource));
    expect(driftedPaths(await runDrift(['--json']))).toEqual(['DeliveryDestinationPolicy']);
  });

  it('its revert deletes the policy and reads back clean', async () => {
    const resource = await captured(DESTINATION, 'dest', destinationTemplate());
    live.destinationPolicy = JSON.stringify(DESTINATION_POLICY);
    mockGetState.mockResolvedValue(stack(resource));
    await runDrift(['--revert', '--yes']);
    expect(exitCode()).toBe(0);
    expect(writes(logsSend).map((c) => c.constructor.name)).toEqual([
      'DeleteDeliveryDestinationPolicyCommand',
    ]);
    expect(live.destinationPolicy).toBeUndefined();
  });

  it('an unchanged destination stays clean (no policy answers `{ policy: {} }`, measured)', async () => {
    mockGetState.mockResolvedValue(stack(await captured(DESTINATION, 'dest', destinationTemplate())));
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
  });

  it('a record captured before the key was declared stays quiet', async () => {
    const resource = await captured(DESTINATION, 'dest', destinationTemplate());
    resource.ccUnsetKeysAtCapture = resource.ccUnsetKeysAtCapture!.filter(
      (key) => key !== 'DeliveryDestinationPolicy'
    );
    live.destinationPolicy = JSON.stringify(DESTINATION_POLICY);
    mockGetState.mockResolvedValue(stack(resource));
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
  });
});
