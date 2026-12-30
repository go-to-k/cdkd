import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';

// go-to-k/cdkd#9684: AWS reads one value back under two properties. `drift --accept` of the copy
// records its source too: a copy alone reads as one an older cdkd left.

const warn = vi.hoisted(() => vi.fn<(message: string) => void>());
vi.mock('../../../src/utils/logger.js', () => {
  const logger = { setLevel: vi.fn(), debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() };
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
  canonicalizeDriftPair: undefined as unknown,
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

async function runDrift(args: string[]): Promise<string> {
  let printed = '';
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((text: string) => (printed += text) !== '') as typeof process.stdout.write;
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
  return printed;
}

let exitSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  mockGetState.mockReset().mockResolvedValue(state());
  mockSaveState.mockReset().mockResolvedValue('"etag-2"');
  provider.readCurrentState.mockReset();
  provider.update.mockReset();
  warn.mockReset();
  exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
    throw new Error('__exit__');
  }) as never);
});
afterEach(() => exitSpy.mockRestore());

const saved = (): ResourceState => mockSaveState.mock.calls.at(-1)![2].resources['M']!;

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

describe('drift --accept of a Classic ELB policy changed by hand', () => {
  beforeEach(async () => {
    const { CloudControlProvider } = await vi.importActual<typeof import('../../../src/provisioning/cloud-control-provider.js')>('../../../src/provisioning/cloud-control-provider.js');
    // Its constructor needs clients, which this method does not.
    provider.canonicalizeDriftPair = CloudControlProvider.prototype.canonicalizeDriftPair;
  });
  afterEach(() => {
    provider.canonicalizeDriftPair = undefined;
  });
  const hidden = '{{resolve:secretsmanager:s}}';
  const listener = (names?: string[]) => ({ LoadBalancerPort: '80', InstancePort: '80', Protocol: 'HTTP', ...(names && { PolicyNames: names }) });
  const cookies = (...names: string[]) => names.map((name) => ({ PolicyName: name, CookieName: 'mycookie' }));
  const read = { Policies: [], LBCookieStickinessPolicy: [] };
  const accept = async (seeded: ReturnType<typeof state>, names: string[], all: string[]) => {
    mockGetState.mockResolvedValue(seeded);
    provider.readCurrentState.mockResolvedValue({ ...read, Listeners: [listener(names)], AppCookieStickinessPolicy: cookies(...all) });
    await runDrift(['--accept', '--yes']);
    const next = { ...seeded, state: { ...seeded.state, resources: { ...seeded.state.resources, M: saved() } } };
    mockGetState.mockResolvedValue(next);
    expect(await runDrift([])).not.toContain('drift detected on');
    return next;
  };
  const seed = (value: string) => {
    const seeded = state();
    Object.assign(seeded.state.resources['M']!, {
      resourceType: 'AWS::ElasticLoadBalancing::LoadBalancer',
      properties: {
        Listeners: [listener()],
        Policies: [{
          PolicyName: 'a', PolicyType: 'AppCookieStickinessPolicyType', LoadBalancerPorts: ['80'],
          Attributes: [{ Name: 'CookieName', Value: value }],
        }],
      },
      observedProperties: { ...read, Listeners: [listener(['a'])], AppCookieStickinessPolicy: [{ PolicyName: 'a', CookieName: value }] },
    });
    return seeded;
  };

  it.each([hidden, '***'])('never saves a secret the policy repeats, nor renames a policy (%s)', async (value) => {
    const held = seed(value);
    if (value === '***') held.state.resources['M']!.observedMaskedLeaves = [['AppCookieStickinessPolicy', 0, 'CookieName']];
    mockGetState.mockResolvedValue(held);
    provider.readCurrentState.mockResolvedValue({ ...read, Listeners: [listener(['x'])], AppCookieStickinessPolicy: cookies('a', 'x') });
    await runDrift(['--accept', '--yes']);
    expect(saved().observedProperties!['Listeners']).toEqual([listener(['x'])]);
    expect(saved().observedProperties!['AppCookieStickinessPolicy']).toEqual([{ PolicyName: 'a', CookieName: value }]);
    expect(JSON.stringify(saved())).not.toContain('mycookie');
  });

  it('a policy the template attaches by its ports is not attached again', async () => {
    const seeded = seed('***');
    const { observedProperties: _none, ...rest } = seeded.state.resources['M']!;
    seeded.state.resources['M'] = { ...rest, properties: { ...rest.properties, Listeners: [listener([])] } };
    await accept(seeded, [], ['a']);
    expect(saved().observedProperties!['Policies']).toEqual([]);
    expect(saved().observedProperties!['AppCookieStickinessPolicy']).toEqual([{ PolicyName: 'a', CookieName: '***' }]);
  });

  it.each([hidden, '***'])('without a baseline, a swap stays accepted and no setting of the template is saved (%s)', async (value) => {
    const seeded = seed(value);
    const { observedProperties: _none, ...rest } = seeded.state.resources['M']!;
    const [a] = rest.properties['Policies'] as Record<string, unknown>[];
    seeded.state.resources['M'] = { ...rest, properties: { ...rest.properties, Policies: [a, { ...a, PolicyName: 'b', LoadBalancerPorts: [] }] } };
    await accept(seeded, ['b'], ['a', 'b']);
    const { observedProperties } = saved();
    expect(observedProperties!['Listeners']).toEqual([listener(['b'])]);
    expect(JSON.stringify(saved())).not.toContain('mycookie');
  });

  const policy = (name: string, type: string, ports: string[], ...attributes: [string, string][]) => ({
    PolicyName: name, PolicyType: type, LoadBalancerPorts: ports, Attributes: attributes.map(([Name, Value]) => ({ Name, Value })),
  });
  const withoutBaseline = (properties: Record<string, unknown>) => {
    const seeded = state();
    const { observedProperties: _none, ...rest } = seeded.state.resources['M']!;
    seeded.state.resources['M'] = { ...rest, resourceType: 'AWS::ElasticLoadBalancing::LoadBalancer', properties };
    return seeded;
  };
  const acceptRead = async (seeded: ReturnType<typeof state>, aws: Record<string, unknown>) => {
    mockGetState.mockResolvedValue(seeded);
    provider.readCurrentState.mockResolvedValue(aws);
    await runDrift(['--accept', '--yes']);
    mockGetState.mockResolvedValue({ ...seeded, state: { ...seeded.state, resources: { M: saved() } } });
    expect(await runDrift([])).not.toContain('drift detected on');
    expect(warn.mock.calls.join()).not.toContain('will keep reporting it');
  };
  const at = (port: string, names?: string[]) => ({ ...listener(names), LoadBalancerPort: port });

  it('a cookie policy deleted outside cdkd stays accepted', async () => {
    const own = [{ PolicyName: 'ck', CookieExpirationPeriod: '9' }];
    const seeded = withoutBaseline({
      Listeners: [at('80', ['ck']), at('81')],
      LBCookieStickinessPolicy: own,
      Policies: [policy('st', 'LBCookieStickinessPolicyType', ['81'], ['CookieExpirationPeriod', '60']), policy('a', 'AppCookieStickinessPolicyType', [], ['CookieName', '***'])],
    });
    await acceptRead(seeded, {
      Listeners: [at('80', ['ck']), at('81', [])], Policies: [], LBCookieStickinessPolicy: own, AppCookieStickinessPolicy: cookies('a'),
    });
    expect(saved().observedProperties!['LBCookieStickinessPolicy']).toEqual(own);
  });

  it('an accepted detach is not said to be reported again', async () => {
    const tls = (names?: string[]) => ({ ...at('443', names), Protocol: 'HTTPS' });
    const ssl = policy('ssl', 'SSLNegotiationPolicyType', ['443'], ['Protocol-TLSv1.2', 'true']);
    const seeded = withoutBaseline({
      Listeners: [at('8081'), tls()],
      Policies: [
        policy('st2', 'LBCookieStickinessPolicyType', ['8081'], ['CookieExpirationPeriod', '60']),
        policy('a2', 'AppCookieStickinessPolicyType', ['8081', '443'], ['CookieName', '***']),
        ssl,
      ],
    });
    await acceptRead(seeded, {
      Listeners: [at('8081', ['st2']), tls(['a2', 'ssl'])],
      Policies: [{ ...ssl, LoadBalancerPorts: [], InstancePorts: [] }],
      LBCookieStickinessPolicy: [{ PolicyName: 'st2', CookieExpirationPeriod: '60' }],
      AppCookieStickinessPolicy: cookies('a2'),
    });
  });

  it('a refused listener change stays reported, and so does a later detach', async () => {
    const tls = (names?: string[]) => ({ ...at('443', names), Protocol: 'HTTPS' });
    const ssl = policy('ssl', 'SSLNegotiationPolicyType', ['443'], ['Protocol-TLSv1.2', 'true']);
    const byDefault = policy('ELBSecurityPolicy-2016-08', 'SSLNegotiationPolicyType', [], ['Reference-Security-Policy', 'ELBSecurityPolicy-2016-08']);
    const seeded = withoutBaseline({
      Listeners: [at('80'), at('81'), tls()],
      Policies: [policy('a', 'AppCookieStickinessPolicyType', ['80'], ['CookieName', hidden]), ssl],
    });
    const aws = (names: string[], sslName: string) => ({
      Listeners: [at('80', names), at('81', []), tls([sslName])],
      Policies: [ssl, byDefault].map((one) => ({ ...one, LoadBalancerPorts: [], InstancePorts: [] })),
      LBCookieStickinessPolicy: [], AppCookieStickinessPolicy: cookies('a'),
    });
    mockGetState.mockResolvedValue(seeded);
    provider.readCurrentState.mockResolvedValue(aws(['a'], 'ELBSecurityPolicy-2016-08'));
    await runDrift(['--accept', '--yes']);
    expect(warn.mock.calls.join()).toContain('Listeners');
    mockGetState.mockResolvedValue({ ...seeded, state: { ...seeded.state, resources: { M: saved() } } });
    expect(await runDrift([])).toContain('drift detected on');
    provider.readCurrentState.mockResolvedValue(aws(['a'], 'ssl'));
    expect(await runDrift([])).not.toContain('drift detected on');
    provider.readCurrentState.mockResolvedValue(aws([], 'ssl'));
    expect(await runDrift([])).toContain('drift detected on');
  });

  it.each([hidden, '***'])('saves no secret of a policy with a predefined reference (%s)', async (value) => {
    const seeded = withoutBaseline({
      Listeners: [at('80')],
      Policies: [
        policy('a', 'AppCookieStickinessPolicyType', ['80'], ['CookieName', value]),
        policy('m', 'SSLNegotiationPolicyType', [], ['Reference-Security-Policy', 'ELBSecurityPolicy-2016-08'], ['Hidden', value]),
      ],
    });
    mockGetState.mockResolvedValue(seeded);
    provider.readCurrentState.mockResolvedValue({
      Listeners: [at('80', [])], LBCookieStickinessPolicy: [], AppCookieStickinessPolicy: cookies('a'),
      Policies: [{ ...policy('m', 'SSLNegotiationPolicyType', [], ['Reference-Security-Policy', 'ELBSecurityPolicy-2016-08'], ['Hidden', 'mycookie']), InstancePorts: [] }],
    });
    await runDrift(['--accept', '--yes']);
    expect(saved().observedProperties!['Listeners']).toEqual([at('80', [])]);
    expect(JSON.stringify(saved())).not.toContain('mycookie');
  });

  it('records that no policy is attached any more', async () => {
    await accept(seed('mycookie'), [], ['a']);
    expect(saved().observedProperties!['Listeners']).toEqual([listener([])]);
    expect(warn.mock.calls.join()).not.toContain('NOT recorded');
  });
});
