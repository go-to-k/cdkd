import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';

/**
 * go-to-k/cdkd#6610: a member a SIBLING resource of the stack writes into a
 * parent's property is not the parent's. Driven end to end through
 * `cdkd drift` / `--revert` and the real providers (readback AND `update()`),
 * over mocked AWS:
 *  - an `AWS::SNS::Subscription` on a topic that declares an inline
 *    `Subscription` list: `--revert` UNSUBSCRIBED it;
 *  - an `AWS::ECS::ClusterCapacityProviderAssociations` on a cluster:
 *    `--revert` sent the cluster's stale baseline through
 *    `PutClusterCapacityProviders`, detaching what the association attached.
 */

const mockSnsSend = vi.hoisted(() => vi.fn());
const mockStsSend = vi.hoisted(() => vi.fn());
const warn = vi.hoisted(() => vi.fn());
const info = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/logger.js', () => ({
  reserveStdoutForPayload: vi.fn(),
  getLogger: () => ({
    setLevel: vi.fn(),
    debug: vi.fn(),
    info,
    warn,
    getLevel: () => 'info',
    error: vi.fn(),
    child: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  }),
}));

vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(() => ({
    get s3() {
      return {};
    },
    get sns() {
      return { send: mockSnsSend };
    },
    destroy: vi.fn(),
  })),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (_clients: unknown, fn: () => unknown) => fn(),
  getAwsClients: () => ({ sns: { send: mockSnsSend }, sts: { send: mockStsSend } }),
}));

const mockGetState =
  vi.fn<(stackName: string, region: string) => Promise<{ state: StackState; etag: string } | null>>();
const mockListStacks = vi.fn<() => Promise<Array<{ stackName: string; region?: string }>>>();
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getState: mockGetState,
    listStacks: mockListStacks,
    verifyBucketExists: vi.fn(async () => undefined),
    saveState: vi.fn(async () => '"etag-2"'),
  })),
}));

const acquireLock = vi.hoisted(() => vi.fn(async () => true));
vi.mock('../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    acquireLock,
    releaseLock: vi.fn(async () => undefined),
  })),
}));

const mockRegistryGetProvider = vi.fn<(resourceType: string) => unknown>();
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProvider: mockRegistryGetProvider,
    getProviderFor: (input: { resourceType: string; provisionedBy?: string }) => ({
      provider: mockRegistryGetProvider(input.resourceType),
      provisionedBy: input.provisionedBy ?? 'sdk',
    }),
    shouldSkipResource: () => false,
    setCustomResourceResponseBucket: vi.fn(),
  })),
}));

vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));

vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: vi.fn(() => ({
    readCurrentState: vi.fn(async () => undefined),
  })),
}));

vi.mock('../../../src/provisioning/read-only-properties.js', () => ({
  getReadOnlyPropertyPaths: vi.fn(async () => []),
}));
vi.mock('../../../src/provisioning/write-only-properties.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../../src/provisioning/write-only-properties.js')>();
  return {
    ...original,
    tryGetLiveTopLevelWriteOnlyProperties: async (type: string) =>
      original.getSnapshotTopLevelWriteOnlyProperties(type),
  };
});

// go-to-k/cdkd#8605: a pass-through spy, so a test can read which writer
// loader each detection (the run's, and `--revert`'s re-read) was handed.
vi.mock('../../../src/cli/commands/drift/detect.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../../src/cli/commands/drift/detect.js')>();
  return {
    ...original,
    runDriftForStack: vi.fn((...args: Parameters<typeof original.runDriftForStack>) =>
      original.runDriftForStack(...args)
    ),
  };
});

import { createDriftCommand } from '../../../src/cli/commands/drift.js';
import { runDriftForStack } from '../../../src/cli/commands/drift/detect.js';
import { SNSTopicProvider } from '../../../src/provisioning/providers/sns-topic-provider.js';
import { ECSProvider } from '../../../src/provisioning/providers/ecs-provider.js';

const TOPIC = 'arn:aws:sns:us-east-1:123456789012:topic';
const CLUSTER = 'my-cluster';

interface Sub {
  Protocol: string;
  Endpoint: string;
}
const INLINE: Sub = { Protocol: 'email', Endpoint: 'ops@example.com' };
const SIB: Sub = { Protocol: 'sqs', Endpoint: 'arn:aws:sqs:us-east-1:123456789012:q' };
const STRANGER: Sub = { Protocol: 'sqs', Endpoint: 'arn:aws:sqs:us-east-1:123456789012:stranger' };

/** The topic's live subscriptions; the mocked SNS reads and writes them. */
let liveSubs: Sub[] = [];
const subscribed: string[] = [];
const unsubscribed: string[] = [];
const arnOf = (s: Sub): string => `${TOPIC}:${s.Protocol}:${s.Endpoint}`;

function routeSns(cmd: { constructor: { name: string }; input: Record<string, unknown> }) {
  switch (cmd.constructor.name) {
    case 'GetTopicAttributesCommand':
      return { Attributes: { TopicArn: TOPIC, DisplayName: '' } };
    case 'ListTagsForResourceCommand':
      return { Tags: [] };
    case 'ListSubscriptionsByTopicCommand':
      return { Subscriptions: liveSubs.map((s) => ({ ...s, SubscriptionArn: arnOf(s) })) };
    case 'SubscribeCommand': {
      const s = { Protocol: String(cmd.input['Protocol']), Endpoint: String(cmd.input['Endpoint']) };
      subscribed.push(s.Endpoint);
      liveSubs = [...liveSubs, s];
      return { SubscriptionArn: arnOf(s) };
    }
    case 'UnsubscribeCommand': {
      const arn = String(cmd.input['SubscriptionArn']);
      const s = liveSubs.find((x) => arnOf(x) === arn);
      unsubscribed.push(s?.Endpoint ?? arn);
      liveSubs = liveSubs.filter((x) => arnOf(x) !== arn);
      return {};
    }
    default:
      return {};
  }
}

/** The cluster's live capacity providers; the mocked ECS reads and writes them. */
let liveProviders: string[] = [];
let liveInsights = 'disabled';
const capacityPuts: string[][] = [];

function routeEcs(cmd: { constructor: { name: string }; input: Record<string, unknown> }) {
  switch (cmd.constructor.name) {
    case 'DescribeClustersCommand':
      return {
        clusters: [
          {
            clusterName: CLUSTER,
            status: 'ACTIVE',
            capacityProviders: liveProviders,
            defaultCapacityProviderStrategy: liveProviders.map((p) => ({
              capacityProvider: p,
              weight: 1,
              base: 0,
            })),
            settings: [{ name: 'containerInsights', value: liveInsights }],
            tags: [],
            attachments: [],
          },
        ],
      };
    case 'PutClusterCapacityProvidersCommand':
      capacityPuts.push(cmd.input['capacityProviders'] as string[]);
      liveProviders = cmd.input['capacityProviders'] as string[];
      return { cluster: { clusterName: CLUSTER, attachments: [] } };
    case 'UpdateClusterCommand':
    case 'UpdateClusterSettingsCommand': {
      const settings = cmd.input['settings'] as Array<{ name: string; value: string }> | undefined;
      const insights = settings?.find((s) => s.name === 'containerInsights');
      if (insights) liveInsights = insights.value;
      return { cluster: { clusterName: CLUSTER } };
    }
    default:
      return {};
  }
}

function stack(resources: Record<string, ResourceState>): { state: StackState; etag: string } {
  return {
    state: {
      version: 3,
      stackName: 'TestStack',
      region: 'us-east-1',
      resources,
      outputs: {},
      lastModified: 0,
    },
    etag: '"etag-1"',
  };
}

let sns: SNSTopicProvider;
let ecs: ECSProvider;

/** A topic record whose baseline is the provider's own read of `baselineSubs`. */
async function topicRecord(declared: Sub[], baselineSubs: Sub[]): Promise<ResourceState> {
  const saved = liveSubs;
  liveSubs = baselineSubs;
  const properties = { Subscription: declared };
  const observed = (await sns.readCurrentState(
    TOPIC,
    'Topic',
    'AWS::SNS::Topic',
    properties
  )) as Record<string, unknown>;
  liveSubs = saved;
  return {
    physicalId: TOPIC,
    resourceType: 'AWS::SNS::Topic',
    properties,
    observedProperties: observed,
  } as ResourceState;
}

const subscriptionRecord: ResourceState = {
  physicalId: arnOf(SIB),
  resourceType: 'AWS::SNS::Subscription',
  properties: { TopicArn: TOPIC, ...SIB },
} as ResourceState;

/** A cluster record whose baseline is the provider's own read of `baselineProviders`. */
async function clusterRecord(baselineProviders: string[]): Promise<ResourceState> {
  const saved = liveProviders;
  const savedInsights = liveInsights;
  liveProviders = baselineProviders;
  liveInsights = 'disabled';
  const properties = { ClusterName: CLUSTER };
  const observed = (await ecs.readCurrentState(
    CLUSTER,
    'Cluster',
    'AWS::ECS::Cluster'
  )) as Record<string, unknown>;
  liveProviders = saved;
  liveInsights = savedInsights;
  return {
    physicalId: CLUSTER,
    resourceType: 'AWS::ECS::Cluster',
    properties,
    observedProperties: observed,
  } as ResourceState;
}

const associationRecord: ResourceState = {
  physicalId: 'assoc-id',
  resourceType: 'AWS::ECS::ClusterCapacityProviderAssociations',
  properties: {
    Cluster: CLUSTER,
    CapacityProviders: ['FARGATE', 'FARGATE_SPOT'],
    DefaultCapacityProviderStrategy: [
      { CapacityProvider: 'FARGATE', Weight: 1, Base: 0 },
      { CapacityProvider: 'FARGATE_SPOT', Weight: 1, Base: 0 },
    ],
  },
} as ResourceState;

let exitSpy: ReturnType<typeof vi.spyOn>;
let stdout: string;

/** Run `cdkd drift TestStack [...flags]`; returns the exit code it asked for, if any. */
async function runDrift(flags: string[]): Promise<number | undefined> {
  exitSpy.mockClear();
  const original = process.stdout.write.bind(process.stdout);
  stdout = '';
  process.stdout.write = ((chunk: string) => {
    stdout += chunk;
    return true;
  }) as typeof process.stdout.write;
  try {
    const cmd = createDriftCommand();
    cmd.exitOverride();
    await cmd.parseAsync(['TestStack', ...flags], { from: 'user' });
  } catch {
    // The command exits through the stubbed `process.exit`.
  } finally {
    process.stdout.write = original;
  }
  const calls = exitSpy.mock.calls;
  return calls.length === 0 ? undefined : (calls[calls.length - 1]![0] as number | undefined);
}

describe('cdkd drift on a parent a sibling resource writes into (go-to-k/cdkd#6610)', () => {
  beforeEach(() => {
    mockGetState.mockReset();
    mockListStacks.mockReset();
    mockRegistryGetProvider.mockReset();
    mockSnsSend.mockReset();
    mockSnsSend.mockImplementation(async (cmd) => routeSns(cmd));
    mockStsSend.mockReset();
    mockStsSend.mockResolvedValue({
      Account: '123456789012',
      Arn: 'arn:aws:iam::123456789012:user/u',
    });
    subscribed.length = 0;
    unsubscribed.length = 0;
    capacityPuts.length = 0;
    liveInsights = 'disabled';
    sns = new SNSTopicProvider();
    ecs = new ECSProvider();
    (ecs as unknown as { ecsClient: unknown }).ecsClient = {
      send: vi.fn(async (cmd) => routeEcs(cmd)),
    };
    mockRegistryGetProvider.mockImplementation((type) =>
      type === 'AWS::SNS::Topic'
        ? sns
        : type === 'AWS::ECS::Cluster'
          ? ecs
          : // The child resources read back exactly as recorded.
            {
              readCurrentState: async (
                _pid: string,
                _lid: string,
                _type: string,
                recorded: Record<string, unknown>
              ) => recorded,
            }
    );
    mockListStacks.mockResolvedValue([{ stackName: 'TestStack', region: 'us-east-1' }]);
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
  });

  describe('SNS topic <- AWS::SNS::Subscription', () => {
    it.each([
      ['captured before the sibling subscribed', [INLINE]],
      ['captured after the sibling subscribed', [INLINE, SIB]],
    ])('reports no drift (baseline %s)', async (_label, baseline) => {
      liveSubs = [INLINE, SIB];
      mockGetState.mockResolvedValue(
        stack({ Topic: await topicRecord([INLINE], baseline), Sub: subscriptionRecord })
      );

      expect((await runDrift([])) ?? 0).toBe(0);
    });

    it('a subscription nothing in the stack owns still reports drift', async () => {
      liveSubs = [INLINE, SIB];
      mockGetState.mockResolvedValue(stack({ Topic: await topicRecord([INLINE], [INLINE]) }));

      expect(await runDrift([])).toBe(1);
    });

    it.each([
      ['captured before the sibling subscribed', [INLINE]],
      ['captured after the sibling subscribed', [INLINE, SIB]],
    ])('--revert of an out-of-band subscription unsubscribes ONLY it, never the sibling (baseline %s)', async (_label, baseline) => {
      liveSubs = [INLINE, SIB, STRANGER];
      mockGetState.mockResolvedValue(
        stack({ Topic: await topicRecord([INLINE], baseline), Sub: subscriptionRecord })
      );

      await runDrift(['--revert', '--yes']);

      expect(unsubscribed).toEqual([STRANGER.Endpoint]);
      expect(subscribed).toEqual([]);
      expect(liveSubs).toEqual([INLINE, SIB]);
    });

    it.each([
      ['captured before the sibling subscribed', [INLINE]],
      ['captured after the sibling subscribed', [INLINE, SIB]],
    ])('--revert re-subscribes a removed inline subscription and leaves the sibling alone (baseline %s)', async (_label, baseline) => {
      liveSubs = [SIB];
      mockGetState.mockResolvedValue(
        stack({ Topic: await topicRecord([INLINE], baseline), Sub: subscriptionRecord })
      );

      await runDrift(['--revert', '--yes']);

      expect(subscribed).toEqual([INLINE.Endpoint]);
      expect(unsubscribed).toEqual([]);
    });
  });

  // go-to-k/cdkd#8605: a subscription the baseline absorbed from a writer that
  // has since stopped writing it (another stack's, which no deploy here can
  // prune) is neither drift nor re-subscribed by --revert.
  it('--revert never re-subscribes a lost subscription the topic does not declare (#8605)', async () => {
    const LOST: Sub = { Protocol: 'sqs', Endpoint: 'arn:aws:sqs:us-east-1:123456789012:gone' };
    liveSubs = [INLINE, STRANGER];
    mockGetState.mockResolvedValue(stack({ Topic: await topicRecord([INLINE], [INLINE, LOST]) }));

    await runDrift(['--revert', '--yes']);

    expect(unsubscribed).toEqual([STRANGER.Endpoint]);
    expect(subscribed).toEqual([]);
    expect(liveSubs).toEqual([INLINE]);
  });

  // AWS::AmplifyGen3::Environment -> App is a pair #8593 kept refused
  // (unsettled). The App's SourceConfig is write-only through
  // GitHubSource.ProductionBranch; declared without that leaf, the revert
  // resends SourceConfig whole, which is the resend the refusal guards.
  it.each([
    ['SourceConfig', { GitHubSource: { RepositoryUrl: 'https://example.invalid/hidden-repo' } }],
  ] as const)('refuses the write-only resend of %s on a Description-only revert (#8310)', async (key, value) => {
    const observed = { Name: 'app', Description: 'recorded' };
    const branch = { AppId: 'app-id', EnvironmentName: 'main' };
    const update = vi.fn();
    mockRegistryGetProvider.mockImplementation((type) => ({
      readCurrentState: async () => type === 'AWS::AmplifyGen3::App'
        ? { ...observed, Description: 'live' }
        : branch,
      update,
    }));
    mockGetState.mockResolvedValue(stack({
      App: {
        resourceType: 'AWS::AmplifyGen3::App', physicalId: 'app-id', provisionedBy: 'cc-api',
        properties: { ...observed, [key]: value }, observedProperties: observed,
      },
      Branch: {
        resourceType: 'AWS::AmplifyGen3::Environment', physicalId: 'app-id|main', provisionedBy: 'cc-api',
        properties: branch, observedProperties: branch,
      },
    }));
    const refusal = `possible sibling writer AWS::AmplifyGen3::Environment in this stack may manage ${key}`;
    expect((await runDrift(['--revert', '--dry-run'])) ?? 0).toBe(0);
    expect(stdout).toContain(`NOT reverted — ${refusal}`);
    expect(stdout).not.toContain('provider.update on App');
    expect(stdout).not.toContain('hidden-');
    expect(await runDrift(['--revert', '--yes'])).toBe(2);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(refusal));
    expect([stdout, ...warn.mock.calls.flat(), ...info.mock.calls.flat()].join(' ')).not.toContain('hidden-');
    expect(acquireLock).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  // go-to-k/cdkd#8605: the same refusal when the writer's record belongs to
  // another stack of the region and names the app.
  it.each([
    ['names the app', 'app-id', 2],
    ['names another app', 'other-app', 0],
  ] as const)('refuses beside an unreviewed writer in another stack that %s (#8605)', async (_l, appId, exit) => {
    const observed = { Name: 'app', Description: 'recorded' };
    const branch = { AppId: appId, EnvironmentName: 'main' };
    const update = vi.fn(async () => ({}));
    mockRegistryGetProvider.mockImplementation((type) => ({
      readCurrentState: async () =>
        type === 'AWS::AmplifyGen3::App' ? { ...observed, Description: 'live' } : branch,
      update,
    }));
    const own = stack({
      App: {
        resourceType: 'AWS::AmplifyGen3::App', physicalId: 'app-id', provisionedBy: 'cc-api',
        properties: { ...observed, SourceConfig: { GitHubSource: { RepositoryUrl: 'https://example.invalid/r' } } },
        observedProperties: observed,
      },
    });
    const cons = stack({
      Branch: {
        resourceType: 'AWS::AmplifyGen3::Environment', physicalId: `${appId}|main`, provisionedBy: 'cc-api',
        properties: branch, observedProperties: branch,
      },
    });
    mockListStacks.mockResolvedValue([
      { stackName: 'TestStack', region: 'us-east-1' },
      { stackName: 'ConsStack', region: 'us-east-1' },
    ]);
    mockGetState.mockImplementation(async (name: string) => structuredClone(name === 'ConsStack' ? cons : own));

    const refusal = 'possible sibling writer AWS::AmplifyGen3::Environment in another stack of this region';
    expect((await runDrift(['--revert', '--dry-run'])) ?? 0).toBe(0);
    if (exit === 2) {
      expect(stdout).toContain(`NOT reverted — ${refusal}`);
      expect(await runDrift(['--revert', '--yes'])).toBe(2);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(refusal));
      expect(update).not.toHaveBeenCalled();
    } else {
      expect(stdout).not.toContain(refusal);
      expect(stdout).toContain('provider.update on App');
    }
  });

  it.each([
    ['with', ['Queue'], 2],
    ['without', [], 0],
  ] as const)(
    'refuses an undeclared tag recorded empty %s a custom resource depending on the queue (#8568)',
    async (_label, dependencies, exit) => {
      const observed = { QueueName: 'q', Tags: [] };
      let liveTags: unknown[] = [{ Key: 'oob', Value: 'v' }];
      const update = vi.fn(async () => {
        liveTags = [];
        return {};
      });
      mockRegistryGetProvider.mockImplementation(() => ({
        readCurrentState: async () => ({ QueueName: 'q', Tags: liveTags }),
        getDriftReadbackKeys: () => ['QueueName', 'Tags'],
        update,
      }));
      mockGetState.mockResolvedValue(stack({
        Queue: {
          resourceType: 'AWS::SQS::Queue', physicalId: 'q-url', provisionedBy: 'sdk',
          properties: {}, observedProperties: observed,
        },
        Cr: {
          resourceType: 'Custom::Writer', physicalId: 'cr', properties: {}, dependencies: [...dependencies],
        },
      }));
      const refusal = 'custom resource Custom::Writer in this stack depends on or names this resource and may manage Tags';
      expect(await runDrift([])).toBe(1);
      expect((await runDrift(['--revert', '--dry-run'])) ?? 0).toBe(0);
      if (exit === 2) expect(stdout).toContain(`NOT reverted — ${refusal}`);
      else expect(stdout).toContain('provider.update on Queue');
      expect((await runDrift(['--revert', '--yes'])) ?? 0).toBe(exit);
      if (exit === 2) expect(update).not.toHaveBeenCalled();
      else expect(update).toHaveBeenCalled();
    }
  );

  describe('ECS cluster <- ClusterCapacityProviderAssociations', () => {
    const possibleWriter: ResourceState = {
      resourceType: 'AWS::ECS::CapacityProvider',
      physicalId: 'custom-provider',
      properties: { ClusterName: CLUSTER },
    };

    it('warns about a possible writer in the plan and refuses a list removal (#8310)', async () => {
      liveProviders = ['FARGATE', 'FARGATE_SPOT'];
      const cluster = await clusterRecord(['FARGATE']);
      mockGetState.mockResolvedValue(stack({ Cluster: cluster, Provider: possibleWriter }));
      expect(await runDrift([])).toBe(1);
      expect((await runDrift(['--revert', '--dry-run'])) ?? 0).toBe(0);
      expect(stdout).toContain('NOT reverted — possible sibling writer AWS::ECS::CapacityProvider');
      expect(stdout).not.toContain('provider.update on Cluster');
      expect(await runDrift(['--revert', '--yes'])).toBe(2);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('possible sibling writer AWS::ECS::CapacityProvider'));
      expect(info).toHaveBeenCalledWith(expect.stringContaining('0 reverted, 1 possible sibling writer'));
      expect(acquireLock).not.toHaveBeenCalled();
      expect(capacityPuts).toEqual([]);
      expect(liveProviders).toEqual(['FARGATE', 'FARGATE_SPOT']);
    });

    it('reverts an unrelated setting despite the possible writer (#8310)', async () => {
      liveProviders = ['FARGATE'];
      liveInsights = 'enabled';
      mockGetState.mockResolvedValue(stack({ Cluster: await clusterRecord(['FARGATE']), Provider: possibleWriter }));
      await runDrift(['--revert', '--yes']);
      expect(liveInsights).toBe('disabled');
      expect(acquireLock).toHaveBeenCalledTimes(1);
      expect(capacityPuts).toEqual([]);
      expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('possible sibling writer'));
    });

    it('still removes the same member without a possible writer (#8310)', async () => {
      liveProviders = ['FARGATE', 'FARGATE_SPOT'];
      mockGetState.mockResolvedValue(stack({ Cluster: await clusterRecord(['FARGATE']) }));
      await runDrift(['--revert', '--yes']);
      expect(capacityPuts).toEqual([['FARGATE']]);
      expect(liveProviders).toEqual(['FARGATE']);
    });

    it('a baseline captured before the association changed reports no drift', async () => {
      liveProviders = ['FARGATE', 'FARGATE_SPOT'];
      mockGetState.mockResolvedValue(
        stack({ Cluster: await clusterRecord(['FARGATE']), Assoc: associationRecord })
      );

      expect((await runDrift([])) ?? 0).toBe(0);
    });

    it('without the association record, the same difference reports drift', async () => {
      liveProviders = ['FARGATE', 'FARGATE_SPOT'];
      mockGetState.mockResolvedValue(stack({ Cluster: await clusterRecord(['FARGATE']) }));

      expect(await runDrift([])).toBe(1);
    });

    it('--revert of another drifted key sends no capacity-provider change', async () => {
      liveProviders = ['FARGATE', 'FARGATE_SPOT'];
      liveInsights = 'enabled';
      mockGetState.mockResolvedValue(
        stack({ Cluster: await clusterRecord(['FARGATE']), Assoc: associationRecord })
      );

      expect(await runDrift([])).toBe(1);
      await runDrift(['--revert', '--yes']);

      expect(liveInsights).toBe('disabled');
      expect(capacityPuts).toEqual([]);
      expect(liveProviders).toEqual(['FARGATE', 'FARGATE_SPOT']);
    });
  });

  // go-to-k/cdkd#8605: the writer lives in ANOTHER stack of the bucket (a
  // consumer subscribing to a topic it imported). Through the real command:
  // the listing, the per-run loader, detection, `--revert` and its re-read.
  describe('a writer recorded by another stack of the region (go-to-k/cdkd#8605)', () => {
    const route = (topic: { state: StackState; etag: string }, consRegion = 'us-east-1') => {
      mockListStacks.mockResolvedValue([
        { stackName: 'TestStack', region: 'us-east-1' },
        { stackName: 'ConsStack', region: consRegion },
      ]);
      mockGetState.mockImplementation(async (name: string, region: string) => {
        if (name === 'TestStack') return topic;
        if (name === 'ConsStack' && region === consRegion) {
          return { ...stack({ Sub: subscriptionRecord }), etag: '"c"' };
        }
        return null;
      });
    };

    it.each([
      ['captured before the consumer subscribed', [INLINE]],
      ['captured after the consumer subscribed', [INLINE, SIB]],
    ])('reports no drift (baseline %s)', async (_label, baseline) => {
      liveSubs = [INLINE, SIB];
      route(stack({ Topic: await topicRecord([INLINE], baseline) }));

      expect((await runDrift([])) ?? 0).toBe(0);
    });

    it('a consumer in another REGION owns nothing here', async () => {
      liveSubs = [INLINE, SIB];
      route(stack({ Topic: await topicRecord([INLINE], [INLINE]) }), 'eu-west-1');

      expect(await runDrift([])).toBe(1);
    });

    it.each([
      ['captured before the consumer subscribed', [INLINE]],
      ['captured after the consumer subscribed', [INLINE, SIB]],
    ])('--revert unsubscribes only the out-of-band subscription, and its re-read agrees (baseline %s)', async (_label, baseline) => {
      liveSubs = [INLINE, SIB, STRANGER];
      route(stack({ Topic: await topicRecord([INLINE], baseline) }));

      expect((await runDrift(['--revert', '--yes'])) ?? 0).toBe(0);

      expect(unsubscribed).toEqual([STRANGER.Endpoint]);
      expect(subscribed).toEqual([]);
      expect(liveSubs).toEqual([INLINE, SIB]);
    });

    it("--revert's re-read gets the same writer loader as detection", async () => {
      liveSubs = [INLINE, SIB, STRANGER];
      const topicStack = stack({ Topic: await topicRecord([INLINE], [INLINE]) });
      route(topicStack);
      vi.mocked(runDriftForStack).mockClear();

      expect((await runDrift(['--revert', '--yes'])) ?? 0).toBe(0);

      const loaders = vi.mocked(runDriftForStack).mock.calls.map((c) => c[9]);
      expect(loaders.length).toBeGreaterThanOrEqual(2);
      for (const loader of loaders) expect(loader).toBe(loaders[0]);
      const loaded = await loaders[0]!('TestStack', 'us-east-1', topicStack.state);
      expect(Object.keys(loaded.siblings)).toHaveLength(1);
    });

    it('--revert refuses the topic while another stack of the region cannot be read', async () => {
      liveSubs = [INLINE, SIB, STRANGER];
      mockListStacks.mockResolvedValue([
        { stackName: 'TestStack', region: 'us-east-1' },
        { stackName: 'BrokenStack', region: 'us-east-1' },
      ]);
      const topic = stack({ Topic: await topicRecord([INLINE], [INLINE]) });
      mockGetState.mockImplementation(async (name: string) => {
        if (name === 'TestStack') return topic;
        throw new Error('AccessDenied');
      });

      expect(await runDrift(['--revert', '--yes'])).toBe(2);

      expect(unsubscribed).toEqual([]);
      expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(/BrokenStack/);
    });
  });
});
