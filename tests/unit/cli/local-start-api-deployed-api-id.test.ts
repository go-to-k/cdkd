import { afterAll, beforeAll, describe, expect, it, vi } from 'vite-plus/test';

/**
 * go-to-k/cdk-local#1086: a Lambda authorizer's policy is matched against a method ARN that
 * carries the deployed API id when the state source records the API. Drives the real handler
 * with `--from-state` and checks the routes handed to the servers carry `deployedApiId`.
 */

const h = vi.hoisted(() => {
  const stack = {
    stackName: 'StackA',
    displayName: 'StackA',
    template: { Resources: {} },
    region: 'eu-west-1',
  };
  const route = {
    stackName: 'StackA',
    logicalId: 'Route',
    lambdaLogicalId: 'Fn',
    declaredAt: 'StackA/Route',
    apiStackName: 'StackA',
    apiLogicalId: 'HttpApi',
  };
  const authorizer = { kind: 'lambda-token', logicalId: 'Auth', lambdaLogicalId: 'AuthFn' };
  const bundle = {
    state: {
      resources: {
        HttpApi: {
          physicalId: 'a1b2c3d4e5',
          resourceType: 'AWS::ApiGatewayV2::Api',
          properties: {},
        },
      },
    },
    region: 'eu-west-1',
  };
  const wsApi = {
    apiLogicalId: 'WsApi',
    apiStackName: 'StackA',
    stage: 'dev',
    declaredAt: 'StackA/WsApi',
    routes: [],
  };
  const group = { serverKey: 'StackA:HttpApi', displayName: 'HttpApi', routes: [{ route }] };
  const httpSpec = { kind: 'image', lambda: { timeoutSec: 40 }, env: {} as Record<string, string> };
  const wsSpec = { kind: 'image', lambda: { timeoutSec: 1 }, env: {} as Record<string, string>, extraHosts: undefined as unknown };
  const httpSpecs = new Map<string, unknown>([['StackA:Fn', httpSpec]]);
  const wsSpecs = new Map<string, unknown>([['StackA:WsFn', wsSpec]]);
  const allSpecs = new Map<string, unknown>([
    ['StackA:Fn', httpSpec],
    ['StackA:WsFn', wsSpec],
  ]);
  return {
    stack,
    route,
    authorizer,
    bundle,
    wsApi,
    group,
    httpSpecs,
    wsSpecs,
    allSpecs,
    groupedRoutes: [] as unknown[],
    mtlsWarnedStacks: [] as unknown[],
    prewarmCaches: [] as unknown[],
    poolCalls: [] as Array<{ specs: unknown; opts: unknown }>,
    routeTables: [] as unknown[],
    loaders: [] as unknown[],
    startCalls: [] as Array<Record<string, unknown>>,
    started: [] as Array<{ close: ReturnType<typeof vi.fn>; port: number }>,
    pools: [] as Array<{ dispose: ReturnType<typeof vi.fn> }>,
    attached: [] as Array<{ close: ReturnType<typeof vi.fn> }>,
  };
});

vi.mock('../../../src/local/docker-runner.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ensureDockerAvailable: vi.fn(async () => undefined),
  pullImage: vi.fn(async () => undefined),
}));
vi.mock('../../../src/local/local-role-arn.js', () => ({
  applyRoleArnForLocal: vi.fn(async () => undefined),
}));
vi.mock('../../../src/cli/config-loader.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolveApp: vi.fn(() => 'node app.js'),
}));
vi.mock('../../../src/synthesis/synthesizer.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  Synthesizer: class {
    synthesize = vi.fn(async () => ({ stacks: [h.stack], failedLookups: [] }));
  },
}));
vi.mock('../../../src/local/route-discovery.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  discoverRoutes: vi.fn(() => [h.route]),
}));
vi.mock('../../../src/local/authorizer-resolver.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  attachAuthorizers: vi.fn(() => [{ route: h.route, authorizer: h.authorizer }]),
}));
vi.mock('../../../src/local/websocket-route-discovery.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  discoverWebSocketApis: vi.fn(() => ({ apis: [h.wsApi], errors: [] })),
}));
vi.mock('../../../src/cli/commands/local-start-api/state.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  loadStateForRoutedStacks: vi.fn(async () => new Map([['StackA', h.bundle]])),
}));
vi.mock('../../../src/local/api-server-grouping.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  groupRoutesByServer: vi.fn((routes: unknown) => {
    h.groupedRoutes.push(routes);
    return [h.group];
  }),
}));
vi.mock('../../../src/local/sigv4-verify.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  // A fresh loader per call, so a second construction is told apart.
  defaultCredentialsLoader: vi.fn(() => {
    const loader = { tag: `loader-${h.loaders.length}` };
    h.loaders.push(loader);
    return loader;
  }),
}));
vi.mock('../../../src/local/docker-version.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  probeHostGatewaySupport: vi.fn(async () => ({
    supported: true,
    parsed: { major: 27, minor: 0 },
    rawVersion: '27.0.1',
  })),
}));
vi.mock('../../../src/local/container-pool.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createContainerPool: vi.fn((specs: unknown, opts: unknown) => {
    h.poolCalls.push({ specs, opts });
    const pool = { acquire: vi.fn(), release: vi.fn(), dispose: vi.fn(async () => undefined) };
    h.pools.push(pool);
    return pool;
  }),
}));
vi.mock('../../../src/local/http-server.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  startApiServer: vi.fn(async (args: Record<string, unknown>) => {
    h.startCalls.push(args);
    const port = (args['port'] as number) || 7000 + h.started.length;
    const state = args['state'];
    const started = {
      server: {},
      host: args['host'] as string,
      port,
      scheme: 'http',
      close: vi.fn(async () => undefined),
      getServerState: () => state,
      setServerState: vi.fn(),
    };
    h.started.push(started);
    return started;
  }),
}));
vi.mock('../../../src/local/websocket-server.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  attachWebSocketServer: vi.fn(() => {
    const attached = { registry: {}, close: vi.fn(async () => undefined) };
    h.attached.push(attached);
    return attached;
  }),
}));
vi.mock('../../../src/cli/commands/local-start-api/startup-warnings.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  prewarmJwks: vi.fn(async (_routes: unknown, jwksCache: unknown) => {
    h.prewarmCaches.push(jwksCache);
  }),
  warnVpcConfigLambdas: vi.fn(),
  warnUnenforcedMutualTls: vi.fn((stacks: unknown) => {
    h.mtlsWarnedStacks.push(stacks);
  }),
}));
vi.mock('../../../src/cli/commands/local-start-api/served-lambdas.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  assertServedLogicalIdsUnambiguous: vi.fn(),
  groupStackName: vi.fn(() => 'StackA'),
}));
vi.mock('../../../src/cli/commands/local-start-api/servers.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  attachStageContextPerStack: vi.fn(() => []),
  buildCorsConfigByStack: vi.fn(() => new Map()),
  buildServedLambdaSpecs: vi.fn(async () => h.allSpecs),
  filterSpecsForGroup: vi.fn(() => h.httpSpecs),
  filterSpecsForWebSocketApi: vi.fn(() => h.wsSpecs),
  corsConfigForGroup: vi.fn(() => new Map()),
  printPerServerRouteTables: vi.fn((servers: unknown) => {
    h.routeTables.push(servers);
  }),
  warnUnsupportedRoutes: vi.fn(),
  warnUnsupportedWebSocketApis: vi.fn(),
  warnSsrfRiskyIntegrations: vi.fn(),
}));

const { createLocalStartApiCommand } = await import('../../../src/cli/commands/local-start-api.js');

const SIGNALS = ['SIGINT', 'SIGTERM', 'uncaughtException', 'unhandledRejection'];
const writes: string[] = [];
/**
 * Replace `obj[key]` with `vi.fn(impl)` until `restoreStubs()`. A `vi.spyOn`
 * stub would fall back to the REAL method after `mockReset` (go-to-k/cdkd#6928),
 * while `vi.fn(impl)` keeps `impl`.
 */
const stubRestores: Array<() => void> = [];
function stubMethod<T extends object>(obj: T, key: keyof T & string, impl: (...args: never[]) => unknown) {
  const own = Object.getOwnPropertyDescriptor(obj, key);
  const stub = vi.fn(impl as (...args: unknown[]) => unknown);
  Object.defineProperty(obj, key, { value: stub, configurable: true, writable: true, enumerable: own?.enumerable ?? false });
  stubRestores.push(() => {
    if (own) Object.defineProperty(obj, key, own);
    else delete (obj as Record<string, unknown>)[key];
  });
  return stub;
}
function restoreStubs(): void {
  while (stubRestores.length > 0) stubRestores.pop()!();
}
let exitSpy: ReturnType<typeof stubMethod>;
let onSpy: ReturnType<typeof stubMethod>;
let writeSpy: ReturnType<typeof stubMethod>;

beforeAll(async () => {
  const realOn = process.on.bind(process);
  onSpy = stubMethod(process, 'on', ((event: string, fn: () => void) => {
    if (SIGNALS.includes(event)) return process;
    return realOn(event, fn);
  }) as typeof process.on);
  exitSpy = stubMethod(process, 'exit', (() => undefined) as never);
  writeSpy = stubMethod(process.stdout, 'write', ((chunk: string) => {
    writes.push(String(chunk));
    return true;
  }) as typeof process.stdout.write);

  // The handler never resolves: it blocks until a signal exits the process.
  void createLocalStartApiCommand().parseAsync([
    'node',
    'cdkd',
    '--from-state',
  ]);
  await vi.waitFor(() => expect(writes.join('')).toContain('^C to stop'), { timeout: 4000 });
});

afterAll(() => {
  restoreStubs();
});

describe('local start-api --from-state: deployed API id on Lambda-authorized routes (cdk-local#1086)', () => {
  it("hands the servers the route with the state's API physical id", () => {
    const routes = h.groupedRoutes[0] as Array<{ route: Record<string, unknown> }>;
    expect(routes).toHaveLength(1);
    expect(routes[0]!.route['deployedApiId']).toBe('a1b2c3d4e5');
  });

  it('warns about template mTLS when no --mtls-* flag is set', () => {
    expect(h.mtlsWarnedStacks).toEqual([[h.stack]]);
  });
});

describe('warnUnenforcedMutualTls', () => {
  const stackWith = (resources: Record<string, unknown>) =>
    ({ stackName: 'S', displayName: 'S', template: { Resources: resources } }) as never;

  it('warns once per custom domain that declares MutualTlsAuthentication, on both API kinds', async () => {
    const actual = await vi.importActual<
      typeof import('../../../src/cli/commands/local-start-api/startup-warnings.js')
    >('../../../src/cli/commands/local-start-api/startup-warnings.js');
    const { getLogger } = await import('../../../src/utils/logger.js');
    const warn = vi.fn();
    const logger = getLogger();
    const original = logger.warn;
    logger.warn = warn;
    try {
      actual.warnUnenforcedMutualTls([
        stackWith({
          V1: {
            Type: 'AWS::ApiGateway::DomainName',
            Properties: { MutualTlsAuthentication: { TruststoreUri: 's3://b/t.pem' } },
          },
          V2: {
            Type: 'AWS::ApiGatewayV2::DomainName',
            Properties: { MutualTlsAuthentication: { TruststoreUri: 's3://b/t.pem' } },
          },
          Plain: { Type: 'AWS::ApiGateway::DomainName', Properties: {} },
        }),
      ]);
    } finally {
      logger.warn = original;
    }
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls.map((c) => String(c[0]))).toEqual([
      expect.stringContaining('S/V1 requires mutual TLS'),
      expect.stringContaining('S/V2 requires mutual TLS'),
    ]);
  });
});
