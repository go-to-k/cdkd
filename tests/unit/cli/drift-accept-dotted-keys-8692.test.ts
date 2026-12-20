import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';

// go-to-k/cdkd#8692: the drift comparator joins keys with `.`, so a map key
// holding dots (API Gateway's `method.request.header.X-Id`) spans several path
// segments. `--accept` must write the read-back value under that flat key, not
// nest it four levels deep beside the stale one.

vi.mock('../../../src/utils/logger.js', () => {
  const logger = { setLevel: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { reserveStdoutForPayload: vi.fn(), getLogger: () => ({ ...logger, child: () => logger }) };
});
vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
}));
vi.mock('../../../src/utils/aws-clients.ts', () => ({
  AwsClients: vi.fn(() => ({
    get s3() {
      return {};
    },
    get iam() {
      return { send: vi.fn() };
    },
    destroy: vi.fn(),
  })),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (_clients: unknown, fn: () => unknown) => fn(),
  getAwsClients: vi.fn(),
}));

const mockGetState = vi.fn<() => Promise<{ state: StackState; etag: string } | null>>();
const mockSaveState = vi.fn<(s: string, r: string, state: StackState) => Promise<string>>();
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getState: mockGetState,
    listStacks: vi.fn(async () => [{ stackName: 'TestStack', region: 'us-east-1' }]),
    verifyBucketExists: vi.fn(async () => undefined),
    saveState: mockSaveState,
  })),
}));
vi.mock('../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    acquireLock: vi.fn(async () => true),
    getLockInfo: vi.fn(async () => undefined),
    releaseLock: vi.fn(async () => undefined),
  })),
}));

const provider = vi.hoisted(() => ({
  readCurrentState: vi.fn(),
  update: vi.fn(),
  canonicalizeDriftProperties: undefined as unknown,
}));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProvider: () => provider,
    getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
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

import { createDriftCommand } from '../../../src/cli/commands/drift.js';
import { getAtPath, setAtPath } from '../../../src/cli/commands/drift/accept.js';

const base = { RestApiId: 'api-1', ResourceId: 'res-1', HttpMethod: 'GET', AuthorizationType: 'NONE' };
const record = (): ResourceState =>
  ({
    physicalId: 'api-1|res-1|GET',
    resourceType: 'AWS::ApiGateway::Method',
    provisionedBy: 'sdk',
    properties: { ...base, RequestParameters: { 'method.request.header.X-Id': true } },
    observedProperties: { ...base, RequestParameters: { 'method.request.header.X-Id': true } },
  }) as ResourceState;
const state = (): { state: StackState; etag: string } => ({
  state: {
    version: 2,
    stackName: 'TestStack',
    region: 'us-east-1',
    resources: { M: record() },
    outputs: {},
    lastModified: 0,
  } as StackState,
  etag: '"etag-1"',
});

async function runDrift(args: string[]): Promise<void> {
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = (() => true) as typeof process.stdout.write;
  try {
    const cmd = createDriftCommand();
    cmd.exitOverride();
    await cmd.parseAsync(['TestStack', '--state-bucket', 'b', '--region', 'us-east-1', ...args], {
      from: 'user',
    });
  } catch (error) {
    // drift exits non-zero over drift (the process.exit stub throws
    // `__exit__`); anything else is a failure.
    const name = (error as { name?: string }).name;
    if (!(error instanceof Error) || (error.message !== '__exit__' && name !== 'CommanderError')) throw error;
  } finally {
    process.stdout.write = original;
  }
}

let exitSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  mockGetState.mockReset().mockResolvedValue(state());
  mockSaveState.mockReset().mockResolvedValue('"etag-2"');
  provider.readCurrentState.mockReset();
  provider.update.mockReset();
  exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
    throw new Error('__exit__');
  }) as never);
});
afterEach(() => exitSpy.mockRestore());

const savedParameters = (): unknown =>
  mockSaveState.mock.calls[0]![2].resources['M']!.observedProperties!['RequestParameters'];

describe('drift --accept of a dotted map key (go-to-k/cdkd#8692)', () => {
  it('writes a changed value under the flat key', async () => {
    provider.readCurrentState.mockResolvedValue({
      ...base,
      RequestParameters: { 'method.request.header.X-Id': false },
    });
    await runDrift(['--accept', '--yes']);
    expect(mockSaveState).toHaveBeenCalledTimes(1);
    expect(savedParameters()).toEqual({ 'method.request.header.X-Id': false });
  });

  it('writes a key added out of band under the flat key the read-back names', async () => {
    provider.readCurrentState.mockResolvedValue({
      ...base,
      RequestParameters: { 'method.request.header.X-Id': true, 'method.request.querystring.q': false },
    });
    await runDrift(['--accept', '--yes']);
    expect(mockSaveState).toHaveBeenCalledTimes(1);
    expect(savedParameters()).toEqual({
      'method.request.header.X-Id': true,
      'method.request.querystring.q': false,
    });
  });
});

describe('getAtPath / setAtPath resolve a dotted key (go-to-k/cdkd#8692)', () => {
  it('reads the longest own key a run of segments names', () => {
    const bag = { A: { 'x.y.z': 1, x: { y: 2 } } };
    expect(getAtPath(bag, 'A.x.y.z')).toBe(1);
    expect(getAtPath(bag, 'A.x.y')).toBe(2);
    expect(getAtPath(bag, 'A.missing.key')).toBeUndefined();
  });

  it('writes an existing dotted key in place and a new one as the shape names it', () => {
    const bag: Record<string, unknown> = { A: { 'x.y': 1 } };
    setAtPath(bag, 'A.x.y', 2);
    expect(bag).toEqual({ A: { 'x.y': 2 } });
    setAtPath(bag, 'A.p.q', 3, { A: { 'p.q': 3 } });
    expect(JSON.parse(JSON.stringify(bag))).toEqual({ A: { 'x.y': 2, 'p.q': 3 } });
    // With no key in either bag, each segment is a level, as before.
    setAtPath(bag, 'B.c', 4);
    expect(JSON.parse(JSON.stringify(bag))).toEqual({ A: { 'x.y': 2, 'p.q': 3 }, B: { c: 4 } });
  });
});

describe('the revert rebuilds a dotted key in place (go-to-k/cdkd#8692 review)', () => {
  it('keepBaselineAtUncertifiedPaths restores the baseline value under the flat key', async () => {
    const { keepBaselineAtUncertifiedPaths } = await import(
      '../../../src/cli/commands/drift/revert-live-values.js'
    );
    const path = 'RequestParameters.method.request.header.X-Id';
    const delta = { RequestParameters: { 'method.request.header.X-Id': 'live' } };
    const baseline = { RequestParameters: { 'method.request.header.X-Id': 'kept' } };
    expect(keepBaselineAtUncertifiedPaths(delta, [path], baseline)).toEqual({
      RequestParameters: { 'method.request.header.X-Id': 'kept' },
    });
  });
});

describe('one key resolution for every bag a revert path touches (go-to-k/cdkd#8692 security review)', () => {
  it('overlays the live value of the SAME key the masked baseline names', async () => {
    const { overlayLiveAtUncertifiedPaths } = await import(
      '../../../src/cli/commands/drift/revert-live-values.js'
    );
    // AWS holds both `a` (an object) and `a.b`; the baseline masks `a.b`.
    const aws = { M: { a: { b: 'nested-secret' }, 'a.b': 'flat-live' } };
    const baseline = { M: { 'a.b': '***' } };
    const send = { M: { 'a.b': '***' } };
    const secrets = new Map();
    const out = overlayLiveAtUncertifiedPaths(send, ['M.a.b'], aws, baseline, secrets, new Set(['M']));
    expect(out).toEqual({ M: { 'a.b': 'flat-live' } });
  });
});

describe('an ambiguous dotted path never moves a live value into another key (go-to-k/cdkd#8692 security review)', () => {
  it('leaves the mask in place rather than overlaying a different key', async () => {
    const { overlayLiveAtUncertifiedPaths } = await import(
      '../../../src/cli/commands/drift/revert-live-values.js'
    );
    const aws = { M: { a: { b: 'REAL-SECRET' }, 'a.b': 'other' } };
    const baseline = { M: { a: { b: '***' } } };
    const send = { M: { a: { b: '***' } } };
    const secrets = new Map<string, string>();
    const out = overlayLiveAtUncertifiedPaths(send, ['M.a.b'], aws, baseline, secrets, new Set(['M']));
    expect(JSON.stringify(out)).not.toContain('other');
    expect(JSON.stringify(out)).not.toContain('REAL-SECRET');
  });
});
