import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import fc from 'fast-check';
import type { ResourceState, StackState } from '../../../src/types/state.js';

// go-to-k/cdkd#9846: `Fn::GetAtt` reads the recorded `attributes`, so `drift --accept` of a value
// an attribute mirrors must move the attribute too.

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

const provider = vi.hoisted(() => ({ readCurrentState: vi.fn(), update: vi.fn() }));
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

import { ReplacementRulesRegistry } from '../../../src/analyzer/replacement-rules.js';
import { createDriftCommand } from '../../../src/cli/commands/drift.js';
import { readersThatKeep, withAcceptedAttributes } from '../../../src/cli/commands/drift/accept-attributes.js';

const MASK = '***';
const record = (extra: Partial<ResourceState>): ResourceState => ({
  physicalId: 'p',
  resourceType: 'AWS::SSM::Parameter',
  properties: {},
  provisionedBy: 'sdk',
  ...extra,
});

/** `withAcceptedAttributes` for one path moving from `before` to `after`. */
function accept(
  path: string[],
  before: unknown,
  after: unknown,
  attributes: Record<string, unknown>,
  extra: Partial<ResourceState> = {}
): Record<string, unknown> | undefined {
  const bag = (value: unknown): Record<string, unknown> =>
    path.reduceRight<unknown>((inner, key) => (inner === undefined ? {} : { [key]: inner }), value) as Record<
      string,
      unknown
    >;
  const previous = record({ observedProperties: bag(before), attributes, ...extra });
  const next = { ...previous, observedProperties: bag(after) };
  return withAcceptedAttributes(next, previous, [path]).record.attributes;
}

describe('withAcceptedAttributes', () => {
  const scalar = fc.oneof(
    fc.string({ minLength: 1 }).filter((s) => !s.includes(MASK) && !s.includes('{{resolve:')),
    fc.integer(),
    fc.boolean()
  );
  const name = fc.constantFrom('Value', 'Port', 'Endpoint', '__proto__');

  it('moves exactly the attribute that mirrored the accepted value', () => {
    fc.assert(
      fc.property(
        fc.array(name, { minLength: 1, maxLength: 3 }),
        scalar,
        scalar,
        fc.constantFrom('same', 'text', 'other', 'absent'),
        (path, before, after, kind) => {
          fc.pre(String(before) !== String(after));
          const key = path.join('.');
          const held = { same: before, text: String(before), other: 'arn:elsewhere', absent: undefined }[kind];
          fc.pre(kind !== 'other' || String(before) !== held);
          const attributes = Object.fromEntries([['Arn', 'arn:x'], ...(kind === 'absent' ? [] : [[key, held]])]);
          const got = accept(path, before, after, attributes)!;
          const mirrored = kind === 'same' || kind === 'text';
          expect(String(Object.getOwnPropertyDescriptor(got, key)?.value)).toBe(
            String(mirrored ? after : held)
          );
          expect(got['Arn']).toBe('arn:x');
          expect(typeof Object.getOwnPropertyDescriptor(got, key)?.value).toBe(
            mirrored && typeof held === 'string' ? 'string' : typeof (mirrored ? after : held)
          );
        }
      )
    );
  });

  it.each([
    ['a masked attribute', { Value: MASK }, 'one', 'hand', {}],
    ['a masked accepted value', { Value: 'one' }, 'one', MASK, {}],
    ['a dynamic reference', { Value: 'one' }, 'one', '{{resolve:ssm-secure:x}}', {}],
    ['a NoEcho attribute', { Value: 'one' }, 'one', 'hand', { noEchoAttributeNames: ['Value'] }],
  ] as const)('leaves %s alone', (_what, attributes, before, after, extra) => {
    expect(accept(['Value'], before, after, attributes, extra as Partial<ResourceState>)).toEqual(attributes);
  });

  it('drops the attribute of a removed value, and moves a whole-struct attribute with a nested change', () => {
    expect(accept(['Value'], 'one', undefined, { Value: 'one', Arn: 'a' })).toEqual({ Arn: 'a' });
    expect(accept(['Endpoint', 'Port'], 1, 2, { Endpoint: { Port: 1 }, 'Endpoint.Port': '1' })).toEqual({
      Endpoint: { Port: 2 },
      'Endpoint.Port': '2',
    });
  });

  it('moves one member of a block that also holds a mask, and one added to it', () => {
    expect(accept(['Config', 'A'], 'x', 'y', { Config: { A: 'x', Pw: MASK } })).toEqual({
      Config: { A: 'y', Pw: MASK },
    });
    const previous = record({ observedProperties: { Config: { A: 'x' } }, attributes: { Config: { A: 'x' } } });
    const next = { ...previous, observedProperties: { Config: { A: 'x', B: 'z' } } };
    expect(withAcceptedAttributes(next, previous, [['Config', 'B']]).record.attributes).toEqual({
      Config: { A: 'x', B: 'z' },
    });
  });

  it('moves every endpoint port with the declared Port, and nothing that only looks alike', () => {
    const attributes = {
      'Endpoint.Port': '5432',
      'ListenerEndpoint.Port': '5432',
      'ConfigurationEndPoint.Port': '5432',
      'ReadEndpoint.Port': '1',
      'Endpoint.Address': '5432',
    };
    expect(accept(['Port'], 5432, 5433, attributes)).toEqual({
      ...attributes,
      'Endpoint.Port': '5433',
      'ListenerEndpoint.Port': '5433',
      'ConfigurationEndPoint.Port': '5433',
    });
  });

  it('moves the port a cluster declares as DBPort, and its text form', () => {
    const attributes = { Port: '8182', PortAsString: '8182', 'Endpoint.Port': '8182' };
    expect(accept(['DBPort'], 8182, 8183, attributes)).toEqual({
      Port: '8183',
      PortAsString: '8183',
      'Endpoint.Port': '8183',
    });
  });

  it('moves every member added to one block', () => {
    const previous = record({ observedProperties: { C: { A: 'x' } }, attributes: { C: { A: 'x' } } });
    const next = { ...previous, observedProperties: { C: { A: 'x', B: 'y', D: 'z' } } };
    expect(
      withAcceptedAttributes(next, previous, [['C', 'B'], ['C', 'D']]).record.attributes
    ).toEqual({ C: { A: 'x', B: 'y', D: 'z' } });
  });

  it('leaves a member of an attribute that is a secret as a whole', () => {
    const now = record({ observedProperties: { C: { A: 'y' } }, attributes: { 'C.A': 'x' }, noEchoAttributeNames: ['C'] });
    const previous = { ...now, observedProperties: { C: { A: 'x' } } };
    expect(withAcceptedAttributes(now, previous, [['C', 'A']]).record).toBe(now);
  });

  type State = Parameters<typeof readersThatKeep>[0];
  const reader = (resourceType: string, properties: Record<string, unknown>, more: Partial<State> = {}): State => ({
    outputs: {},
    exportNames: [],
    ...more,
    resources: {
      Between: record({ dependencies: ['S'] }),
      R: record({ resourceType, properties, dependencies: ['Between'] }),
      Stranger: record({ properties: { Name: 'one' } }),
      ...more.resources,
    },
  });
  const SSM = 'AWS::SSM::Parameter';
  const TASK = 'AWS::ECS::TaskDefinition';
  const env = { ContainerDefinitions: [{ Environment: [{ Name: 'V', Value: 'one' }] }] };
  it.each<[string, State, string, boolean, string?]>([
    ['a name built from it', reader(SSM, { Name: '/x/one' }), 'one', true],
    ['a name built from a part of it', reader(SSM, { Name: '/x/one' }), 'one,two', true],
    ['a name built from the part that stays', reader(SSM, { Name: '/x/hand' }), 'hand,two', true],
    ['a masked name', reader(SSM, { Name: MASK }), 'one', true],
    ['a property updated in place', reader(SSM, { Value: 'one' }), 'one', false],
    ['a nested stack parameter', reader('AWS::CloudFormation::Stack', { Parameters: { P: 'one' } }), 'one', true],
    ['a create-only property of a stream', reader('AWS::Kinesis::Stream', { Name: 'one' }), 'one', true],
    ['a replacement that loses nothing', reader(TASK, env), 'one', false],
    [
      'data named after the replacement of such a resource',
      reader(TASK, env, {
        resources: { Named: record({ properties: { Name: 'p' }, dependencies: ['R'] }) },
      }),
      'one',
      true,
    ],
    [
      'data named after the end of the id of such a replacement',
      reader(TASK, env, {
        resources: {
          R: record({
            resourceType: TASK, properties: env, dependencies: ['Between'],
            physicalId: 'arn:aws:ecs:us-east-1:111111111111:task-definition/fam:12',
          }),
          Named: record({ properties: { Name: '/rev/12' }, dependencies: ['R'] }),
        },
      }),
      'one',
      true,
    ],
    ['a replacement under a name that stays', reader('AWS::IAM::Role', { RoleName: 'p', Path: '/one/' }), 'one', true],
    ['a security group whose name stays', reader('AWS::EC2::SecurityGroup', { GroupName: 'g', GroupDescription: 'one' }), 'one', true],
    ['a target group whose name stays', reader('AWS::ElasticLoadBalancingV2::TargetGroup', { Name: 't', Port: 80 }), '80', true],
    ['a name that holds the value by chance', reader('AWS::IAM::Role', { RoleName: 'zone', Path: '/one/' }), 'one', true],
    ['a task definition with a family', reader(TASK, { ...env, Family: 'fam' }), 'one', false],
    ['a replacement under a generated name', reader('AWS::IAM::Role', { Path: '/one/' }), 'one', false],
    ['an export', reader(SSM, {}, { outputs: { E: 'one' }, exportNames: ['E'] }), 'one', true],
    ['an output nothing imports', reader(SSM, {}, { outputs: { E: 'one' } }), 'one', false],
    ['an output of a nested stack', reader(SSM, {}, { outputs: { E: 'one' }, parentStack: 'P' }), 'one', true],
    ['a name built from a value the new one contains', reader(SSM, { Name: '/x/v2' }), 'v2', true, 'prod-v2'],
    ['an export of a value the new one contains', reader(SSM, {}, { outputs: { E: 'prod' }, exportNames: ['E'] }), 'prod', true, 'prod-v2'],
    ['a name built from a part that changes its place', reader(SSM, { Name: '/x/a1' }), 'a1,b1', true, 'b1,a1'],
    ['a name built from a list entry the new one extends', reader(SSM, { Name: '/x/prod' }), 'prod,dev', true, 'prod-v2,dev'],
    ['a name built from a part whose separator changes', reader(SSM, { Name: '/x/a1' }), 'a1-b1', true, 'a1.b1'],
    ['a name built from an account of an ARN whose end changes', reader(SSM, { Name: '/x/111' }), 'arn:aws:iam::111:role/a', true, 'arn:aws:iam::111:role/b'],
    ['a name built from a part before a longer separator', reader(SSM, { Name: '/x/prod' }), 'prod--blue', true, 'prod-blue'],
    ['a name built from a part of a part', reader(SSM, { Name: '/x/prod' }), 'svc:prod,dev', true, 'svc:prod-v2,dev'],
    ['a name built from a part before a separator with a letter', reader(SSM, { Name: '/x/orders-api' }), 'orders-api-v1', true, 'orders-api-canary'],
    ['a name whose word only contains one of it', reader(SSM, { Name: '/x/11' }), 'rate-1', false, 'rate-2'],
    ['a name that has no word of it', reader(SSM, { Name: '/x/web' }), 'orders-api-v1', false, 'orders-api-canary'],
    ['a name built from the end of an ARN', reader(SSM, { Name: '/x/web' }), 'arn:aws:iam::111:role/web', true, 'arn:aws:iam::111:role/api'],
    ['a masked name, for a value the new one contains', reader(SSM, { Name: MASK }), 'app', true, '/app/data'],
  ])('decides whether the old value stays: %s', (_label, state, old, kept, now = 'hand') => {
    const source = record({ observedProperties: { Value: old }, attributes: { Value: old } });
    const all = { ...state, resources: { ...state.resources, S: source } };
    const next = { ...source, observedProperties: { Value: now } };
    const result = withAcceptedAttributes(
      next,
      source,
      [['Value']],
      readersThatKeep(all, 'S', new ReplacementRulesRegistry())
    );
    expect(result.kept).toEqual(kept ? ['Value'] : []);
    expect(result.record.attributes).toEqual({ Value: kept ? old : now });
  });

  it('follows the last part of a generated id a replacement changes', () => {
    const resources = {
      G: record({
        resourceType: 'AWS::EC2::SecurityGroup', physicalId: 'sg-0abc', properties: { GroupDescription: 'one' },
        dependencies: ['S'],
      }),
      N: record({
        resourceType: SSM, physicalId: '/x/0abc', properties: { Name: '/x/0abc' }, dependencies: ['G'],
      }),
    } as State['resources'];
    const keeps = (all: State['resources']) =>
      readersThatKeep({ outputs: {}, exportNames: [], resources: all }, 'S', new ReplacementRulesRegistry())('one', 'two');
    expect(keeps(resources)).toBe(true);
    expect(keeps({ G: resources['G']! })).toBe(false);
  });

  it('asks each resource once in a chain of replacements', () => {
    const chain = Array.from({ length: 40 }, (_, i) => [
      `T${i}`,
      record({
        resourceType: TASK, physicalId: `t${i}`, properties: { ContainerDefinitions: MASK },
        dependencies: i === 0 ? ['S'] : [`T${i - 1}`],
      }),
    ]);
    const state = { outputs: {}, exportNames: [], resources: Object.fromEntries(chain) as State['resources'] };
    expect(readersThatKeep(state, 'S', new ReplacementRulesRegistry())('one', 'two')).toBe(false);
  });

  it('heals an attribute an earlier accept left at the declared value', () => {
    expect(
      accept(['Value'], 'hand', 'hand2', { Value: 'one' }, { properties: { Value: 'one' } })
    ).toEqual({ Value: 'hand2' });
  });

  it('returns the same record when nothing moves', () => {
    const same = record({ observedProperties: { Value: 'x' }, attributes: { Arn: 'a' } });
    expect(withAcceptedAttributes(same, same, [['Value']]).record).toBe(same);
  });
});

describe('drift --accept', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    mockSaveState.mockReset().mockResolvedValue('"etag-2"');
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
  });
  afterEach(() => exitSpy.mockRestore());

  it('saves the accepted value as the attribute a reader gets, and leaves `properties` alone', async () => {
    const properties = { Name: 'p', Type: 'String', Value: 'one' };
    mockGetState.mockResolvedValue({
      state: {
        version: 2,
        stackName: 'TestStack',
        region: 'us-east-1',
        resources: {
          P: record({
            properties,
            observedProperties: properties,
            attributes: { Type: 'String', Value: 'one', Arn: 'arn:x' },
          }),
        },
        outputs: {},
        lastModified: 0,
      } as StackState,
      etag: '"etag-1"',
    });
    provider.readCurrentState.mockResolvedValue({ ...properties, Value: 'hand' });
    const cmd = createDriftCommand();
    cmd.exitOverride();
    const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    try {
      await cmd.parseAsync(['TestStack', '--state-bucket', 'b', '--region', 'us-east-1', '--accept', '--yes'], {
        from: 'user',
      });
    } catch (error) {
      if ((error as Error).message !== '__exit__') throw error;
    } finally {
      write.mockRestore();
    }
    const saved = mockSaveState.mock.calls[0]![2].resources['P']!;
    expect(saved.attributes).toEqual({ Type: 'String', Value: 'hand', Arn: 'arn:x' });
    expect(saved.properties).toEqual(properties);
  });
});
