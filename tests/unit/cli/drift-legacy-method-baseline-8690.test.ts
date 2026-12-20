import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';

// go-to-k/cdkd#8690 review: an API Gateway Method record whose baseline an
// older cdkd captured in the SDK's shape (`credentials`, a `requestTemplates`
// map). `drift --accept` patches CFn-named change paths into the baseline it
// writes back: patched into the SDK-shaped bag, a removed `Credentials` would
// survive as `credentials`, and one changed template would replace the map.

vi.mock('../../../src/utils/logger.js', () => {
  const logger = { setLevel: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), getLevel: () => 'info', error: vi.fn() };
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
import { canonicalizeDriftProperties } from '../../../src/provisioning/providers/apigateway/read-state.js';
import { withCfnShapedMethodBaselines } from '../../../src/provisioning/providers/apigateway/method-cfn-shape.js';

const METHOD = 'AWS::ApiGateway::Method';
const ROLE = 'arn:aws:iam::123456789012:role/integration';
const base = { RestApiId: 'api-1', ResourceId: 'res-1', HttpMethod: 'GET', AuthorizationType: 'NONE' };
const record = (): ResourceState =>
  ({
    physicalId: 'api-1|res-1|GET',
    resourceType: METHOD,
    provisionedBy: 'sdk',
    properties: { ...base, Integration: { Type: 'MOCK' } },
    observedProperties: {
      ...base,
      Integration: {
        type: 'MOCK',
        credentials: ROLE,
        requestTemplates: { 'application/json': '{"a":1}', 'text/plain': 'keep' },
        timeoutInMillis: 29000,
      },
      MethodResponses: {},
    },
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
    // `__exit__`); the assertions read what it did. Anything else is a failure.
    const name = (error as { name?: string }).name;
    if (!(error instanceof Error) || (error.message !== '__exit__' && name !== 'CommanderError')) throw error;
  } finally {
    process.stdout.write = original;
  }
}

let exitSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  provider.canonicalizeDriftProperties = (type: string, p: Record<string, unknown>) =>
    canonicalizeDriftProperties.call({} as never, type, p);
  mockGetState.mockReset().mockResolvedValue(state());
  mockSaveState.mockReset().mockResolvedValue('"etag-2"');
  // Out of band: the credentials removed and one request template changed.
  provider.readCurrentState.mockReset().mockResolvedValue({
    ...base,
    Integration: {
      Type: 'MOCK',
      RequestTemplates: { 'application/json': '{"a":2}', 'text/plain': 'keep' },
      TimeoutInMillis: 29000,
    },
    MethodResponses: [],
  });
  provider.update.mockReset();
  exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
    throw new Error('__exit__');
  }) as never);
});
afterEach(() => exitSpy.mockRestore());

describe('drift --accept over an SDK-shaped Method baseline (go-to-k/cdkd#8690 review)', () => {
  it('writes back the live integration, without the removed credentials or a dropped template', async () => {
    await runDrift(['--accept', '--yes']);
    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const saved = mockSaveState.mock.calls[0]![2].resources['M']!.observedProperties!;
    expect(saved['Integration']).toEqual({
      Type: 'MOCK',
      RequestTemplates: { 'application/json': '{"a":2}', 'text/plain': 'keep' },
      TimeoutInMillis: 29000,
    });
    expect(saved['MethodResponses']).toEqual([]);
  });

  it('reports no drift when the old-shape baseline holds what AWS holds', async () => {
    provider.readCurrentState.mockResolvedValue({
      ...base,
      Integration: {
        Type: 'MOCK',
        Credentials: ROLE,
        RequestTemplates: { 'application/json': '{"a":1}', 'text/plain': 'keep' },
        TimeoutInMillis: 29000,
      },
      MethodResponses: [],
    });
    await runDrift(['--accept', '--yes']);
    // It read the method and compared it: not a run that stopped early.
    expect(provider.readCurrentState).toHaveBeenCalledTimes(1);
    expect(exitSpy.mock.calls.filter((call: unknown[]) => call[0] !== 0 && call[0] !== undefined)).toEqual([]);
    expect(mockSaveState).not.toHaveBeenCalled();
  });
});

describe('withCfnShapedMethodBaselines (go-to-k/cdkd#8690 review)', () => {
  it('renames only a Method baseline, and is identity when nothing applies', () => {
    const s = state().state;
    const healed = withCfnShapedMethodBaselines(s);
    expect(healed.resources['M']!.observedProperties!['Integration']).toEqual({
      Type: 'MOCK',
      Credentials: ROLE,
      RequestTemplates: { 'application/json': '{"a":1}', 'text/plain': 'keep' },
      TimeoutInMillis: 29000,
    });
    expect(withCfnShapedMethodBaselines(healed)).toBe(healed);
    const other = { resources: { Q: { resourceType: 'AWS::SQS::Queue', observedProperties: { type: 'x' } } } };
    expect(withCfnShapedMethodBaselines(other)).toBe(other);
  });
});

describe('withCfnShapedMethodBaselines re-points masked-leaf coordinates (go-to-k/cdkd#8690 review)', () => {
  it('follows each coordinate onto the renamed, status-ordered leaf', () => {
    const s = {
      resources: {
        M: {
          resourceType: METHOD,
          observedProperties: {
            Integration: {
              type: 'MOCK',
              requestTemplates: { 'application/json': '***' },
              integrationResponses: {
                '500': { statusCode: '500', responseTemplates: { 'application/json': '***' } },
                '200': { statusCode: '200' },
              },
            },
            MethodResponses: { '400': { statusCode: '400', responseModels: { a: '***' } } },
          },
          observedMaskedLeaves: [
            ['Integration', 'requestTemplates', 'application/json'],
            ['Integration', 'integrationResponses', '500', 'responseTemplates', 'application/json'],
            ['MethodResponses', '400', 'responseModels', 'a'],
            ['Other', 'x'],
          ],
        },
      },
    };
    const healed = withCfnShapedMethodBaselines(s) as typeof s;
    const coordinates = healed.resources.M.observedMaskedLeaves;
    expect(coordinates).toEqual([
      ['Integration', 'RequestTemplates', 'application/json'],
      ['Integration', 'IntegrationResponses', 1, 'ResponseTemplates', 'application/json'],
      ['MethodResponses', 0, 'ResponseModels', 'a'],
      ['Other', 'x'],
    ]);
    // Each re-pointed coordinate names a leaf the healed bag holds as the mask.
    const at = (bag: unknown, path: (string | number)[]): unknown =>
      path.reduce<unknown>((cur, seg) => (cur as Record<string | number, unknown>)?.[seg], bag);
    for (const c of coordinates.slice(0, 3)) {
      expect(at(healed.resources.M.observedProperties, c)).toBe('***');
    }
  });
});

describe('a masked-leaf coordinate under an IntegrationResponses that is no SDK map (go-to-k/cdkd#8690 review)', () => {
  it('follows the renamed key and keeps the rest of the path', () => {
    const s = {
      resources: {
        M: {
          resourceType: METHOD,
          observedProperties: { Integration: { type: 'MOCK', integrationResponses: { odd: { x: '***' } } } },
          observedMaskedLeaves: [['Integration', 'integrationResponses', 'odd', 'x']],
        },
      },
    };
    const healed = withCfnShapedMethodBaselines(s) as typeof s;
    expect(healed.resources.M.observedMaskedLeaves).toEqual([['Integration', 'IntegrationResponses', 'odd', 'x']]);
  });
});

describe('drift with NoEcho response templates (#8698)', () => {
  const response = (StatusCode: string, text: string) => ({ StatusCode, ResponseTemplates: { 'application/json': text } });
  const bag = (IntegrationResponses: unknown[]) => ({ ...base, Integration: { Type: 'MOCK', IntegrationResponses } });
  const target = { StatusCode: '500', SelectionPattern: '5..' };
  const declared = bag([target, response('400', '***'), response('200', '***')]);
  const live = [response('200', 'live200'), response('400', 'live400')];
  it('keeps the stored whole-list mask when a provider narrows a sibling of the unverified list', async () => {
    const loaded = state();
    const masked = response('***', '***');
    const original = [masked, masked, { StatusCode: '***', SelectionPattern: '***' }];
    const withTimeout = (items: unknown[], timeout: number) => ({
      ...base, Integration: { ...bag(items).Integration, TimeoutInMillis: timeout },
    });
    loaded.state.resources['M'] = {
      ...record(), properties: withTimeout(declared.Integration.IntegrationResponses, 3000),
      noEchoLeaves: [1, 2].map((i) => ['Integration', 'IntegrationResponses', i, 'ResponseTemplates', 'application/json']),
      observedProperties: withTimeout(original, 3000),
    };
    mockGetState.mockResolvedValue(loaded);
    const effective = withTimeout([...live, target], 3100);
    provider.readCurrentState.mockResolvedValueOnce(withTimeout([...live, target], 5000)).mockResolvedValue(effective);
    provider.update.mockResolvedValue({ physicalId: 'api-1|res-1|GET', attributes: {}, effectiveProperties: effective });
    await runDrift(['--revert', '--yes']);
    expect(provider.update).toHaveBeenCalledTimes(1);
    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const saved = mockSaveState.mock.calls[0]![2].resources['M']!;
    expect(saved.observedProperties).toEqual(withTimeout(original, 3100));
    expect(JSON.stringify(saved)).not.toMatch(/live200|live400/);
  });
  for (const legacy of [false, true]) {
    it('reverts the public pattern and preserves both live templates (legacy=' + legacy + ')', async () => {
      const loaded = state();
      const masked = response('***', '***');
      loaded.state.resources['M'] = {
        ...record(), properties: declared,
        noEchoLeaves: [1, 2].map((i) => ['Integration', 'IntegrationResponses', i, 'ResponseTemplates', 'application/json']),
        observedProperties: legacy ? bag([masked, masked, { StatusCode: '***', SelectionPattern: '***' }]) : declared,
      };
      mockGetState.mockResolvedValue(loaded);
      provider.readCurrentState
        .mockResolvedValueOnce(bag([...live, { ...target, SelectionPattern: '5x' }]))
        .mockResolvedValue(bag([...live, target]));
      provider.update.mockResolvedValue({ physicalId: 'api-1|res-1|GET', attributes: {} });
      await runDrift(['--revert', '--yes']);
      expect(provider.update).toHaveBeenCalledTimes(1);
      expect(provider.readCurrentState).toHaveBeenCalledTimes(2);
      const sent = provider.update.mock.calls[0]![3];
      expect(sent.Integration.IntegrationResponses).toHaveLength(3);
      expect(sent.Integration.IntegrationResponses).toEqual(expect.arrayContaining([...live, target]));
      expect(exitSpy.mock.calls.filter((call: unknown[]) => call[0] !== 0 && call[0] !== undefined)).toEqual([]);
      expect(JSON.stringify(mockSaveState.mock.calls)).not.toContain('live200');
      expect(JSON.stringify(mockSaveState.mock.calls)).not.toContain('live400');
    });
  }
});
