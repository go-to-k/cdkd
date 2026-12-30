import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';

// go-to-k/cdkd#9684: AWS reads one value back under two properties. `drift --accept` of the copy
// records its source too: a copy alone reads as one an older cdkd left.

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
    getProviderFor: () => ({ provider, provisionedBy: 'cc-api' }),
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

const TEMPLATE = 'VerificationMessageTemplate';
const pool = { UserPoolName: 'p', [TEMPLATE]: { DefaultEmailOption: 'CONFIRM_WITH_CODE' } };
const byHand = {
  ...pool,
  EmailVerificationSubject: 'by hand',
  [TEMPLATE]: { ...pool[TEMPLATE], EmailSubject: 'by hand' },
};
const record = (observedProperties: Record<string, unknown>): ResourceState =>
  ({
    physicalId: 'us-east-1_abc',
    resourceType: 'AWS::Cognito::UserPool',
    provisionedBy: 'cc-api',
    properties: pool,
    observedProperties,
  }) as ResourceState;
const state = (observed: Record<string, unknown> = pool): { state: StackState; etag: string } => ({
  state: {
    version: 2,
    stackName: 'TestStack',
    region: 'us-east-1',
    resources: { M: record(observed) },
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

const saved = (): ResourceState => mockSaveState.mock.calls[0]![2].resources['M']!;

it('drift --accept records a copy with its source, and a later removal is reported', async () => {
  provider.readCurrentState.mockResolvedValue(structuredClone(byHand));
  await runDrift(['--accept', '--yes']);
  expect(mockSaveState).toHaveBeenCalledTimes(1);
  expect(saved().observedProperties).toEqual(byHand);

  mockGetState.mockResolvedValue(state(saved().observedProperties));
  provider.readCurrentState.mockResolvedValue(structuredClone(pool));
  mockSaveState.mockClear();
  await runDrift(['--accept', '--yes']);
  expect(mockSaveState).toHaveBeenCalledTimes(1);
  expect((saved().observedProperties![TEMPLATE] as object)).toEqual(pool[TEMPLATE]);
});

it.each([
  ['a recorded read', true],
  ['no recorded read', false],
])('drift --revert sends both spellings at the declared value, with %s', async (_how, isRecorded) => {
  const template = { ...pool, [TEMPLATE]: { ...pool[TEMPLATE], EmailSubject: 'declared' } };
  const read = (subject: string) => ({
    ...template,
    EmailVerificationSubject: subject,
    [TEMPLATE]: { ...template[TEMPLATE], EmailSubject: subject },
  });
  const seeded = state(read('declared'));
  const resource = seeded.state.resources['M']!;
  resource.properties = template;
  if (!isRecorded) delete resource.observedProperties;
  mockGetState.mockResolvedValue(seeded);
  provider.readCurrentState.mockResolvedValue(read('by hand'));
  provider.update.mockResolvedValue({ physicalId: 'us-east-1_abc', wasReplaced: false });
  await runDrift(['--revert', '--yes']);
  expect(provider.update).toHaveBeenCalledTimes(1);
  expect(provider.update.mock.calls[0]![3]).toEqual(read('declared'));
});

it.each(['***', '{{resolve:secretsmanager:s}}'])('drift --accept without a baseline saves no hidden cookie name (%s)', async (hidden) => {
  const seeded = state();
  const listener = (port: string) => ({ LoadBalancerPort: '80', InstancePort: port, Protocol: 'HTTP' });
  const { observedProperties: _none, ...rest } = seeded.state.resources['M']!;
  seeded.state.resources['M'] = {
    ...rest,
    resourceType: 'AWS::ElasticLoadBalancing::LoadBalancer',
    properties: {
      Listeners: [listener('80')],
      Policies: [{
        PolicyName: 'a', PolicyType: 'AppCookieStickinessPolicyType', LoadBalancerPorts: ['80'],
        Attributes: [{ Name: 'CookieName', Value: hidden }],
      }],
    },
  };
  mockGetState.mockResolvedValue(seeded);
  provider.readCurrentState.mockResolvedValue({
    Listeners: [{ ...listener('81'), PolicyNames: ['a'] }], Policies: [], LBCookieStickinessPolicy: [],
    AppCookieStickinessPolicy: [{ PolicyName: 'a', CookieName: 'mycookie' }],
  });
  await runDrift(['--accept', '--yes']);
  expect(JSON.stringify(saved().observedProperties)).toContain('"InstancePort":"81"');
  expect(JSON.stringify(saved())).not.toContain('mycookie');
});

it('drift --accept never saves the secret a policy attached by hand repeats', async () => {
  const seeded = state();
  const hidden = '{{resolve:secretsmanager:s}}';
  const listener = (names: string[]) => ({ LoadBalancerPort: '80', InstancePort: '80', Protocol: 'HTTP', PolicyNames: names });
  const cookies = (...names: string[]) => names.map((name) => ({ PolicyName: name, CookieName: 'mycookie' }));
  const read = { Policies: [], LBCookieStickinessPolicy: [] };
  Object.assign(seeded.state.resources['M']!, {
    resourceType: 'AWS::ElasticLoadBalancing::LoadBalancer',
    properties: {
      Listeners: [{ ...listener([]), PolicyNames: undefined }],
      Policies: [{
        PolicyName: 'a', PolicyType: 'AppCookieStickinessPolicyType', LoadBalancerPorts: ['80'],
        Attributes: [{ Name: 'CookieName', Value: hidden }],
      }],
    },
    observedProperties: { ...read, Listeners: [listener(['a'])], AppCookieStickinessPolicy: [{ PolicyName: 'a', CookieName: hidden }] },
  });
  mockGetState.mockResolvedValue(seeded);
  provider.readCurrentState.mockResolvedValue({ ...read, Listeners: [listener(['x'])], AppCookieStickinessPolicy: cookies('a', 'x') });
  await runDrift(['--accept', '--yes']);
  expect(JSON.stringify(saved().observedProperties!['Listeners'])).toContain('"x"');
  expect(JSON.stringify(saved())).not.toContain('mycookie');
});
