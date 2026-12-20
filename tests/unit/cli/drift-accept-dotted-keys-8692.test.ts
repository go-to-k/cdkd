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
import { changeAddress, getAtPath, setAtPath } from '../../../src/cli/commands/drift/accept.js';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';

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

describe('the comparator carries the keys of a dotted path (go-to-k/cdkd#8692)', () => {
  it('sets keys only where a key holds a dot, and they address the exact entry', () => {
    const state = { M: { x: { y: 1 }, 'x.y': 2, plain: 'a' } };
    const aws = { M: { x: { y: 1 }, 'x.y': 3, plain: 'b' } };
    const drifts = calculateResourceDrift(state, aws);
    expect(drifts).toEqual([
      { path: 'M.x.y', keys: ['M', 'x.y'], stateValue: 2, awsValue: 3 },
      { path: 'M.plain', stateValue: 'a', awsValue: 'b' },
    ]);
    // The untouched nested `x.y` and the changed flat one stay apart.
    const bag: Record<string, unknown> = JSON.parse(JSON.stringify(state));
    setAtPath(bag, changeAddress(drifts[0]!), 3);
    expect(bag).toEqual({ M: { x: { y: 1 }, 'x.y': 3, plain: 'a' } });
    expect(getAtPath(bag, ['M', 'x.y'])).toBe(3);
    expect(getAtPath(bag, 'M.x.y')).toBe(1);
  });

  it('keeps the keys out of the --json report', async () => {
    provider.readCurrentState.mockResolvedValue({
      ...base,
      RequestParameters: { 'method.request.header.X-Id': false },
    });
    const chunks: string[] = [];
    const original = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    try {
      const cmd = createDriftCommand();
      cmd.exitOverride();
      await cmd
        .parseAsync(['TestStack', '--state-bucket', 'b', '--region', 'us-east-1', '--json'], { from: 'user' })
        .catch((error: unknown) => {
          if (!(error instanceof Error) || error.message !== '__exit__') throw error;
        });
    } finally {
      process.stdout.write = original;
    }
    const out = chunks.join('');
    expect(out).toContain('RequestParameters.method.request.header.X-Id');
    expect(out).not.toContain('"keys"');
  });
});

describe('redactDriftChanges keeps the keys of an unmasked dotted path (go-to-k/cdkd#8692 security review)', () => {
  it('carries keys on a resource that holds a secret elsewhere, never with a secret key name', async () => {
    const { redactDriftChanges } = await import('../../../src/cli/commands/drift/redaction.js');
    const secret = 'hunter2-secret-value';
    const secrets = new Map([[secret, '{{resolve:secretsmanager:s}}']]);
    // A secret path elsewhere on the resource: the redaction walk runs.
    const secretPaths = new Set(['Other']);
    const out = redactDriftChanges(
      [
        { path: 'P.a.b', keys: ['P', 'a.b'], stateValue: 1, awsValue: 2 },
        { path: `P.x.${secret}`, keys: ['P', `x.${secret}`], stateValue: 1, awsValue: 2 },
      ],
      secrets,
      secretPaths,
      new Set()
    );
    expect(out.changes[0]).toEqual({ path: 'P.a.b', keys: ['P', 'a.b'], stateValue: 1, awsValue: 2 });
    // The key name carries the secret: its path is masked and no keys ride along.
    expect(out.changes[1]!.keys).toBeUndefined();
    expect(JSON.stringify(out.changes[1])).not.toContain(secret);
  });
});
