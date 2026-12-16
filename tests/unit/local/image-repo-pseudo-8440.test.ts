/**
 * go-to-k/cdkd#8440: a same-stack ECR repository image whose record lacks the
 * attribute is built from the record's physical id plus pseudo parameters.
 * Those must name WHERE THE RECORD WAS READ: the record's region (not
 * `--region`), and the account of the side it came from (in AWS Emulator mixed
 * mode, the real account for a record from real AWS, the emulator's for the
 * emulator copy). Generated over (image shape) x (state source) x (record
 * region vs `--region`), driven through the real context builders of both
 * commands that resolve a repository image (`run-task`, `invoke-agentcore`).
 * Only STS and the routing switch are faked: the fake STS answers by the
 * route the client was built for and by its region's partition (a China
 * region answers a China account), so a wrong route or region is a wrong
 * account.
 */
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

const wiring = vi.hoisted(() => ({
  current: undefined as unknown,
  groups: undefined as undefined | ((items: unknown[]) => unknown[]),
}));
vi.mock('cdk-local/internal', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  takeAwsEmulatorStateSourceHint: () => undefined,
  getActiveWorkloadAwsWiring: () => wiring.current,
  groupWorkloadsRoutedApart: (items: unknown[]) => wiring.groups?.(items) ?? [],
  // Mixed mode here excepts ECR for the `app` container only: STS and IAM stay on the emulator.
  isAwsServiceRoutedToEmulator: (service: string, workload?: { containerName?: string }) =>
    !(service === 'ECR' && workload?.containerName === 'app'),
}));
vi.mock('../../../src/utils/aws-client-defaults.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  awsClientDefaults: (o: { realAws?: boolean; ignoreAssumedRole?: boolean }) => ({
    __realAws: o.realAws === true,
    __caller: o.ignoreAssumedRole === true,
  }),
}));

const EMULATOR = '000000000000';
const DEPLOY = '111111111111';
const REAL_DEPLOY = '222222222222';
const CALLER = '444444444444';
const REAL_CALLER = '555555555555';
const RECORDED = '999999999999';

/** The account an STS in `region` answers: a China region's identity differs. */
const inRegion = (account: string, region: string | undefined) =>
  region?.startsWith('cn-') ? `6${account.slice(1)}` : account;
const sts = vi.hoisted(() => ({
  calls: [] as Array<{ region?: string; realAws: boolean }>,
  fail: false,
}));
vi.mock('@aws-sdk/client-sts', () => ({
  STSClient: vi.fn((cfg: { __realAws: boolean; __caller: boolean; region?: string }) => ({
    send: async () => {
      sts.calls.push({ region: cfg.region, realAws: cfg.__realAws });
      if (sts.fail) throw new Error('ExpiredToken');
      const w = wiring.current as { mode?: string; mixed?: unknown } | undefined;
      const base =
        w?.mode === 'emulator' || (w?.mixed && !cfg.__realAws)
          ? EMULATOR
          : cfg.__realAws
            ? cfg.__caller
              ? REAL_CALLER
              : REAL_DEPLOY
            : cfg.__caller
              ? CALLER
              : DEPLOY;
      return { Account: inRegion(base, cfg.region) };
    },
    destroy: () => undefined,
  })),
  GetCallerIdentityCommand: vi.fn((input: unknown) => ({ input })),
}));

const groupProvider = vi.hoisted(() => ({ make: undefined as undefined | (() => unknown) }));
vi.mock('../../../src/cli/commands/local-state-source.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createLocalStateProvider: () => groupProvider.make?.(),
  resolveCfnFallbackRegion: async () => 'us-east-1',
}));

// The bootstrap-marker read (`--from-state` with a custom-named ECR image) asks
// STS for the state bucket; not what this file measures.
// Lets a case make the resolver's Nth call throw (the image call is the 2nd).
const resolverHook = vi.hoisted(() => ({
  throwOn: undefined as undefined | { call: number; error: unknown },
  calls: 0,
}));
vi.mock('../../../src/local/agentcore-resolver.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/local/agentcore-resolver.js')>();
  return {
    ...actual,
    resolveAgentCoreTarget: (...args: Parameters<typeof actual.resolveAgentCoreTarget>) => {
      resolverHook.calls += 1;
      if (resolverHook.throwOn?.call === resolverHook.calls) throw resolverHook.throwOn.error;
      return actual.resolveAgentCoreTarget(...args);
    },
  };
});

vi.mock('../../../src/cli/commands/local-state-loader.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  loadBootstrapContainerRepo: async () => undefined,
}));

import { buildEcsImageResolutionContext } from '../../../src/cli/commands/local-run-task/image-context.js';
import { buildAgentCoreImageContext } from '../../../src/cli/commands/local-invoke-agentcore/image.js';
import { resolveAgentCoreTargetWithImageContext } from '../../../src/cli/commands/local-invoke-agentcore/image-pseudo.js';
import {
  applyPerContainerImages,
  applyPerContainerNames,
  routingGroupRecords,
} from '../../../src/cli/commands/local-run-task/per-container.js';
import { detectEcsImageResolutionNeeds } from '../../../src/local/ecs-task-resolver.js';
import { resolveEcsTaskTarget } from '../../../src/local/ecs-task-resolver.js';
import type { StackInfo } from '../../../src/synthesis/assembly-reader.js';

const REPO = 'deployed-repo';
const suffixOf = (r: string) => (r.startsWith('cn-') ? 'amazonaws.com.cn' : 'amazonaws.com');
const partitionOf = (r: string) => (r.startsWith('cn-') ? 'aws-cn' : 'aws');
const arnPart = (i: number) => ({
  'Fn::Select': [i, { 'Fn::Split': [':', { 'Fn::GetAtt': ['Repo', 'Arn'] }] }],
});

interface Shape {
  name: string;
  image: unknown;
  tag: string;
  /** The image names `${AWS::AccountId}` itself, so a recorded attribute does not spare the account. */
  explicitAccount?: boolean;
  /** `invoke-agentcore` resolves it too (its resolver reads `Fn::Sub` / `Fn::Join` only). */
  agentCore?: boolean;
}
const SHAPES: Shape[] = [
  { name: 'Fn::GetAtt RepositoryUri', image: { 'Fn::GetAtt': ['Repo', 'RepositoryUri'] }, tag: '' },
  { name: 'Fn::Sub ${Repo.RepositoryUri}', image: { 'Fn::Sub': '${Repo.RepositoryUri}:v1' }, tag: ':v1' },
  {
    name: 'Fn::Sub over pseudo parameters and ${Repo}',
    image: {
      'Fn::Sub': '${AWS::AccountId}.dkr.ecr.${AWS::Region}.${AWS::URLSuffix}/${Repo}:v2',
    },
    tag: ':v2',
    explicitAccount: true,
    agentCore: true,
  },
  {
    name: 'fromEcrRepository Fn::Join',
    image: {
      'Fn::Join': [
        '',
        [arnPart(4), '.dkr.ecr.', arnPart(3), '.', { Ref: 'AWS::URLSuffix' }, '/', { Ref: 'Repo' }, ':latest'],
      ],
    },
    tag: ':latest',
    agentCore: true,
  },
  {
    // `Ref AWS::AccountId` asks for the account even beside recorded attributes.
    name: 'Fn::Join over Ref AWS::AccountId',
    image: {
      'Fn::Join': [
        '',
        [
          { Ref: 'AWS::AccountId' },
          '.dkr.ecr.',
          { Ref: 'AWS::Region' },
          '.',
          { Ref: 'AWS::URLSuffix' },
          '/',
          { Ref: 'Repo' },
          ':j1',
        ],
      ],
    },
    tag: ':j1',
    explicitAccount: true,
    agentCore: true,
  },
  {
    // A `Fn::Sub` nested in the Join names the account, beside a separate `Ref: Repo`.
    name: 'Fn::Join over a nested Fn::Sub',
    image: {
      'Fn::Join': [
        '',
        [{ 'Fn::Sub': '${AWS::AccountId}.dkr.ecr.${AWS::Region}.${AWS::URLSuffix}/' }, { Ref: 'Repo' }, ':j2'],
      ],
    },
    tag: ':j2',
    explicitAccount: true,
    agentCore: true,
  },
];

interface Source {
  name: string;
  options: Record<string, unknown>;
  wiring?: unknown;
  recorded?: boolean;
  realSideLogicalIds?: string[];
  /** The account a derivation must use. */
  account: string;
}
const SOURCES: Source[] = [
  { name: '--from-state, attributes recorded', options: { fromState: true }, recorded: true, account: DEPLOY },
  { name: '--from-cfn-stack, attribute-less', options: { fromCfnStack: true }, account: CALLER },
  {
    name: 'AWS Emulator copy (--aws-emulator alone)',
    options: { fromCfnStack: true },
    wiring: { mode: 'emulator' },
    account: EMULATOR,
  },
  {
    name: 'mixed mode, ECR excepted: record read from real AWS (--from-cfn-stack)',
    options: { fromCfnStack: true },
    wiring: { mixed: {} },
    realSideLogicalIds: ['Repo'],
    account: REAL_CALLER,
  },
  {
    name: 'mixed mode, ECR excepted: record read from real AWS (--from-state)',
    options: { fromState: true },
    wiring: { mixed: {} },
    realSideLogicalIds: ['Repo'],
    account: REAL_DEPLOY,
  },
  {
    name: 'mixed mode, record from the emulator copy',
    options: { fromCfnStack: true },
    wiring: { mixed: {} },
    realSideLogicalIds: [],
    account: EMULATOR,
  },
];

const REGIONS = [
  { name: 'record region == --region', record: 'us-east-1', run: 'us-east-1' },
  { name: 'record region != --region', record: 'eu-west-1', run: 'us-east-1' },
  { name: 'China record, commercial --region', record: 'cn-north-1', run: 'us-east-1' },
];

function record(source: Source, region: string) {
  return {
    region,
    outputs: {},
    ...(source.realSideLogicalIds && { realSideLogicalIds: source.realSideLogicalIds }),
    resources: {
      Repo: {
        physicalId: REPO,
        resourceType: 'AWS::ECR::Repository',
        properties: {},
        attributes: source.recorded
          ? {
              RepositoryUri: `${RECORDED}.dkr.ecr.${region}.${suffixOf(region)}/${REPO}`,
              Arn: `arn:${partitionOf(region)}:ecr:${region}:${RECORDED}:repository/${REPO}`,
            }
          : {},
        dependencies: [],
      },
    },
  };
}

function provider(source: Source, region: string) {
  return {
    label: 'state',
    load: vi.fn(async () => record(source, region)),
    buildCrossStackResolver: vi.fn(async () => undefined),
    dispose: vi.fn(),
  };
}

function stackWith(main: Record<string, unknown>): StackInfo {
  return {
    stackName: 'S',
    displayName: 'S',
    artifactId: 'S',
    region: undefined,
    dependencyNames: [],
    template: { Resources: { Repo: { Type: 'AWS::ECR::Repository', Properties: {} }, ...main } },
  } as unknown as StackInfo;
}
const taskStack = (image: unknown, env?: unknown[]) =>
  stackWith({
    Task: {
      Type: 'AWS::ECS::TaskDefinition',
      Properties: {
        ContainerDefinitions: [{ Name: 'app', Image: image, ...(env && { Environment: env }) }],
      },
    },
  });
const agentStack = (image: unknown) =>
  stackWith({
    Agent: {
      Type: 'AWS::BedrockAgentCore::Runtime',
      Properties: { AgentRuntimeArtifact: { ContainerConfiguration: { ContainerUri: image } } },
    },
  });

function expected(shape: Shape, source: Source, region: string): { uri: string; stsRegion?: string } {
  const derived = !source.recorded || shape.explicitAccount;
  const account = derived ? inRegion(source.account, region) : RECORDED;
  return {
    uri: `${account}.dkr.ecr.${region}.${suffixOf(region)}/${REPO}${shape.tag}`,
    ...(derived && { stsRegion: region }),
  };
}

afterEach(() => {
  wiring.current = undefined;
  wiring.groups = undefined;
  groupProvider.make = undefined;
  sts.calls = [];
  sts.fail = false;
  vi.restoreAllMocks();
});

const CASES = SHAPES.flatMap((shape) =>
  SOURCES.flatMap((source) => REGIONS.map((region) => ({ shape, source, region })))
);

describe('local run-task: a same-stack repository image builds from where its record was read', () => {
  it.each(CASES.map((c) => [`${c.shape.name} | ${c.source.name} | ${c.region.name}`, c] as const))(
    '%s',
    async (_, { shape, source, region }) => {
      wiring.current = source.wiring;
      const stack = taskStack(shape.image);
      const { context } = await buildEcsImageResolutionContext(
        stack,
        provider(source, region.record) as never,
        { ...source.options, region: region.run } as never
      );
      const img = resolveEcsTaskTarget('Task', [stack], context).containers[0]!.image;
      const want = expected(shape, source, region.record);
      expect(img).toMatchObject({ kind: 'ecr', uri: want.uri });
      // A recorded attribute asks no account; a derivation asks once, in the record's region.
      expect(sts.calls.map((c) => c.region)).toEqual(want.stsRegion ? [want.stsRegion] : []);
    }
  );

  it.each(SHAPES.map((s) => [s.name, s] as const))(
    '%s with no state source asks STS nothing',
    async (_, shape) => {
      await buildEcsImageResolutionContext(taskStack(shape.image), undefined, {
        region: 'us-east-1',
      } as never);
      expect(sts.calls).toEqual([]);
    }
  );

  it("an env value's ${AWS::Region} keeps the run's region beside a China repository image", async () => {
    const source = SOURCES[1]!;
    const stack = taskStack(SHAPES[0]!.image, [{ Name: 'R', Value: { Ref: 'AWS::Region' } }]);
    const { context } = await buildEcsImageResolutionContext(
      stack,
      provider(source, 'cn-north-1') as never,
      { ...source.options, region: 'us-east-1' } as never
    );
    const task = resolveEcsTaskTarget('Task', [stack], context);
    expect(task.containers[0]!.image).toMatchObject({
      uri: `${inRegion(CALLER, 'cn-north-1')}.dkr.ecr.cn-north-1.amazonaws.com.cn/${REPO}`,
    });
    expect(task.containers[0]!.environment).toMatchObject({ R: 'us-east-1' });
    // The run's account is another partition's: the image asks its own region.
    expect(sts.calls.map((c) => c.region)).toEqual(['us-east-1', 'cn-north-1']);
  });

  it("reuses the run's account on the same side and partition: one STS call", async () => {
    const source = SOURCES[1]!;
    const stack = taskStack(SHAPES[0]!.image, [{ Name: 'A', Value: { Ref: 'AWS::AccountId' } }]);
    const { context } = await buildEcsImageResolutionContext(
      stack,
      provider(source, 'eu-west-1') as never,
      { ...source.options, region: 'us-east-1' } as never
    );
    const task = resolveEcsTaskTarget('Task', [stack], context);
    expect(task.containers[0]!.image).toMatchObject({
      uri: `${CALLER}.dkr.ecr.eu-west-1.amazonaws.com/${REPO}`,
    });
    expect(task.containers[0]!.environment).toMatchObject({ A: CALLER });
    expect(sts.calls.map((c) => c.region)).toEqual(['us-east-1']);
  });

  it('asks no account for a task that is not the one being run', async () => {
    const source = SOURCES[1]!;
    const stack = stackWith({
      Task: {
        Type: 'AWS::ECS::TaskDefinition',
        Properties: { ContainerDefinitions: [{ Name: 'app', Image: 'public.ecr.aws/x/y:1' }] },
      },
      Other: {
        Type: 'AWS::ECS::TaskDefinition',
        Properties: {
          ContainerDefinitions: [{ Name: 'o', Image: { 'Fn::GetAtt': ['Repo', 'RepositoryUri'] } }],
        },
      },
    });
    await buildEcsImageResolutionContext(
      stack,
      provider(source, 'us-east-1') as never,
      { ...source.options, region: 'us-east-1' } as never,
      'Task'
    );
    expect(sts.calls).toEqual([]);
  });

  it('asks no account for an image with pseudo parameters in another task', async () => {
    const source = SOURCES[1]!;
    const stack = stackWith({
      Task: {
        Type: 'AWS::ECS::TaskDefinition',
        Properties: { ContainerDefinitions: [{ Name: 'app', Image: 'public.ecr.aws/x/y:1' }] },
      },
      Other: {
        Type: 'AWS::ECS::TaskDefinition',
        Properties: {
          ContainerDefinitions: [
            { Name: 'o', Image: { 'Fn::Sub': '${AWS::AccountId}.dkr.ecr.${AWS::Region}.amazonaws.com/x:1' } },
          ],
        },
      },
    });
    await buildEcsImageResolutionContext(
      stack,
      provider(source, 'us-east-1') as never,
      { ...source.options, region: 'us-east-1' } as never,
      'Task'
    );
    expect(sts.calls).toEqual([]);
  });

  it('asks no account for a repository the loaded state has no record of', async () => {
    const source = SOURCES[1]!;
    const stack = taskStack({ 'Fn::GetAtt': ['Repo2', 'RepositoryUri'] });
    (stack.template.Resources as Record<string, unknown>)['Repo2'] = {
      Type: 'AWS::ECR::Repository',
      Properties: {},
    };
    const { context } = await buildEcsImageResolutionContext(
      stack,
      provider(source, 'us-east-1') as never,
      { ...source.options, region: 'us-east-1' } as never
    );
    const img = resolveEcsTaskTarget('Task', [stack], context).containers[0]!.image;
    expect(img.kind).toBe('same-stack-ecr');
    expect(sts.calls).toEqual([]);
  });

  it('a failed STS call warns once and names the URI as not buildable', async () => {
    const { getLogger } = await import('../../../src/utils/logger.js');
    const warn = vi.spyOn(getLogger(), 'warn');
    sts.fail = true;
    const source = SOURCES[1]!;
    const stack = taskStack(SHAPES[0]!.image);
    const { context } = await buildEcsImageResolutionContext(
      stack,
      provider(source, 'us-east-1') as never,
      { ...source.options, region: 'us-east-1' } as never
    );
    const img = resolveEcsTaskTarget('Task', [stack], context).containers[0]!.image;
    expect(img.kind).toBe('same-stack-ecr');
    expect(img.kind === 'same-stack-ecr' ? img.unresolvedReason : '').toContain(
      'its URI could not be built'
    );
    const stsWarnings = warn.mock.calls.filter(([m]) => String(m).includes('GetCallerIdentity'));
    expect(stsWarnings).toHaveLength(1);
    expect(String(stsWarnings[0]![0])).toContain('ECR repository image URI cannot be built');
  });

  it('a failed STS call shared by env and image is asked and warned once', async () => {
    const { getLogger } = await import('../../../src/utils/logger.js');
    const warn = vi.spyOn(getLogger(), 'warn');
    sts.fail = true;
    const source = SOURCES[1]!;
    const stack = taskStack(SHAPES[0]!.image, [{ Name: 'A', Value: { Ref: 'AWS::AccountId' } }]);
    await buildEcsImageResolutionContext(
      stack,
      provider(source, 'us-east-1') as never,
      { ...source.options, region: 'us-east-1' } as never
    );
    expect(sts.calls.map((c) => c.region)).toEqual(['us-east-1']);
    expect(warn.mock.calls.filter(([m]) => String(m).includes('GetCallerIdentity'))).toHaveLength(1);
  });

  it('a state source without the stack names that, not a missing --from-state', async () => {
    const stack = taskStack(SHAPES[0]!.image);
    const empty = { ...provider(SOURCES[1]!, 'us-east-1'), load: vi.fn(async () => undefined) };
    const { context } = await buildEcsImageResolutionContext(stack, empty as never, {
      fromCfnStack: true,
      region: 'us-east-1',
    } as never);
    const img = resolveEcsTaskTarget('Task', [stack], context).containers[0]!.image;
    const reason = img.kind === 'same-stack-ecr' ? img.unresolvedReason : '';
    expect(reason).toContain('the state-source attempt failed');
    expect(reason).not.toContain('pass --from-state');
  });
});

describe('local invoke-agentcore: a same-stack repository ContainerUri builds from where its record was read', () => {
  const agentCases = CASES.filter((c) => c.shape.agentCore);
  it.each(agentCases.map((c) => [`${c.shape.name} | ${c.source.name} | ${c.region.name}`, c] as const))(
    '%s',
    async (_, { shape, source, region }) => {
      wiring.current = source.wiring;
      const stack = agentStack(shape.image);
      const { context } = await buildAgentCoreImageContext(
        stack,
        provider(source, region.record) as never,
        { ...source.options, region: region.run } as never
      );
      const resolved = resolveAgentCoreTargetWithImageContext('Agent', [stack], context);
      const want = expected(shape, source, region.record);
      expect(resolved.containerUri).toBe(want.uri);
      // Nothing else reads the run's account: a recorded URI asks none, a
      // derivation asks once, in the record's region.
      expect(sts.calls.map((c) => c.region)).toEqual(want.stsRegion ? [want.stsRegion] : []);
    }
  );

  const JOIN = SHAPES.find((s) => s.name === 'fromEcrRepository Fn::Join')!;

  it('a recorded image beside a RoleArn GetAtt asks STS nothing', async () => {
    const stack = agentStack(JOIN.image);
    (stack.template.Resources!['Agent']!.Properties as Record<string, unknown>)['RoleArn'] = {
      'Fn::GetAtt': ['AgentRole', 'Arn'],
    };
    const { context } = await buildAgentCoreImageContext(
      stack,
      provider(SOURCES[0]!, 'us-east-1') as never,
      { ...SOURCES[0]!.options, region: 'us-east-1' } as never,
      'Agent'
    );
    resolveAgentCoreTargetWithImageContext('Agent', [stack], context);
    expect(sts.calls).toEqual([]);
  });

  it("another runtime's account-reading env asks STS nothing", async () => {
    const stack = agentStack(JOIN.image);
    stack.template.Resources!['Other'] = {
      Type: 'AWS::BedrockAgentCore::Runtime',
      Properties: { EnvironmentVariables: { A: { Ref: 'AWS::AccountId' } } },
    };
    await buildAgentCoreImageContext(
      stack,
      provider(SOURCES[0]!, 'us-east-1') as never,
      { ...SOURCES[0]!.options, region: 'us-east-1' } as never,
      'Agent'
    );
    expect(sts.calls).toEqual([]);
  });

  it('a failed STS call shared by env and image is asked and warned once', async () => {
    const { getLogger } = await import('../../../src/utils/logger.js');
    const warn = vi.spyOn(getLogger(), 'warn');
    sts.fail = true;
    const stack = agentStack(JOIN.image);
    (stack.template.Resources!['Agent']!.Properties as Record<string, unknown>)[
      'EnvironmentVariables'
    ] = { A: { Ref: 'AWS::AccountId' } };
    // The run asks in us-east-1, the image in eu-west-1: one partition, one call.
    await buildAgentCoreImageContext(
      stack,
      provider(SOURCES[1]!, 'eu-west-1') as never,
      { ...SOURCES[1]!.options, region: 'us-east-1' } as never,
      'Agent'
    );
    expect(sts.calls.map((c) => c.region)).toEqual(['us-east-1']);
    expect(warn.mock.calls.filter(([m]) => String(m).includes('GetCallerIdentity'))).toHaveLength(1);
  });
  const authorizer = {
    CustomJWTAuthorizer: {
      DiscoveryUrl: {
        'Fn::Sub':
          'https://idp.example.com/${AWS::AccountId}/${AWS::StackName}/.well-known/openid-configuration',
      },
      AllowedAudience: [{ 'Fn::Sub': '${AWS::StackName}-aud' }],
    },
  };
  it.each([
    ['--from-cfn-stack, attribute-less', SOURCES[1]!],
    ['--from-state, attributes recorded', SOURCES[0]!],
  ])(
    'the JWT authorizer beside a China repository image keeps the run pseudo parameters (%s)',
    async (_, source) => {
      const stack = agentStack(JOIN.image);
      (stack.template.Resources!['Agent']!.Properties as Record<string, unknown>)[
        'AuthorizerConfiguration'
      ] = authorizer;
      const { context } = await buildAgentCoreImageContext(
        stack,
        provider(source, 'cn-north-1') as never,
        { ...source.options, region: 'us-east-1' } as never
      );
      const resolved = resolveAgentCoreTargetWithImageContext('Agent', [stack], context);
      expect(resolved.jwtAuthorizer).toMatchObject({
        discoveryUrl: `https://idp.example.com/${source.account}/S/.well-known/openid-configuration`,
        allowedAudience: ['S-aud'],
      });
      expect(resolved.containerUri).toBe(expected(JOIN, source, 'cn-north-1').uri);
    }
  );

  it.each(['Agent', 'S:Agent', '*:Agent', 'S*:Agent', 'S/Agent'])(
    'finds the runtime by the target form %s',
    async (target) => {
      const source = SOURCES[1]!;
      const stack = agentStack(JOIN.image);
      stack.template.Resources!['Agent']!.Metadata = { 'aws:cdk:path': 'S/Agent/Resource' };
      const { context } = await buildAgentCoreImageContext(
        stack,
        provider(source, 'cn-north-1') as never,
        { ...source.options, region: 'us-east-1' } as never
      );
      expect(resolveAgentCoreTargetWithImageContext(target, [stack], context).containerUri).toBe(
        expected(JOIN, source, 'cn-north-1').uri
      );
    }
  );
});

describe('local run-task, AWS Emulator mixed mode: a container routing ECR apart takes its own record', () => {
  function twoContainerStack(): StackInfo {
    const image = { 'Fn::GetAtt': ['Repo', 'RepositoryUri'] };
    return stackWith({
      Task: {
        Type: 'AWS::ECS::TaskDefinition',
        Properties: {
          ContainerDefinitions: [
            { Name: 'app', Image: image },
            { Name: 'side', Image: image },
          ],
        },
      },
    });
  }

  it.each([
    ['the real copy', true, true],
    ['no copy on its side', false, true],
    // The stack only on the real side: the `Parameters` (emulator) record is missing.
    ['the real copy, with no emulator copy at all', true, false],
  ])('%s', async (_, hasCopy, hasBase) => {
    wiring.current = { mixed: {} };
    // `app` excepts ECR; `side` follows `Parameters` (the emulator copy).
    wiring.groups = (items) => [
      {
        workload: { containerName: 'app' },
        items: (items as Array<{ name: string }>).filter((c) => c.name === 'app'),
      },
    ];
    const loads = vi.fn();
    groupProvider.make = () => {
      const p = provider(SOURCES[3]!, 'us-east-1');
      return {
        ...p,
        load: vi.fn(async () => {
          loads();
          return hasCopy ? p.load() : undefined;
        }),
      };
    };
    const base = provider(SOURCES[5]!, 'us-east-1');
    if (!hasBase) base.load = vi.fn(async () => undefined) as never;
    const stack = twoContainerStack();
    const options = { fromCfnStack: true, region: 'us-east-1' };
    const { context, accountLookup } = await buildEcsImageResolutionContext(
      stack,
      base as never,
      options as never,
      'Task'
    );
    const task = resolveEcsTaskTarget('Task', [stack], context);
    const records = routingGroupRecords(task, stack, options as never);
    await applyPerContainerImages(
      task,
      'Task',
      [stack],
      stack,
      options as never,
      context,
      accountLookup,
      records
    );
    // The names pass shares the group's record: it is read once.
    await applyPerContainerNames(task, 'Task', [stack], stack, options as never, context, undefined, records);
    records.dispose();
    expect(loads).toHaveBeenCalledTimes(1);
    const byName = Object.fromEntries(task.containers.map((c) => [c.name, c.image]));
    if (hasBase) {
      expect(byName['side']).toMatchObject({ uri: `${EMULATOR}.dkr.ecr.us-east-1.amazonaws.com/${REPO}` });
    } else {
      expect(byName['side']?.kind).toBe('same-stack-ecr');
    }
    if (hasCopy) {
      expect(byName['app']).toMatchObject({ uri: `${REAL_CALLER}.dkr.ecr.us-east-1.amazonaws.com/${REPO}` });
    } else {
      expect(byName['app']?.kind).toBe('same-stack-ecr');
    }
  });
});

describe('a Fn::Join whose nested Fn::Sub names the repository and the account', () => {
  const image = {
    'Fn::Join': [
      '',
      [{ 'Fn::Sub': '${AWS::AccountId}.dkr.ecr.${AWS::Region}.${AWS::URLSuffix}/${Repo}' }, ':j3'],
    ],
  };

  it('needs the state', () => {
    expect(detectEcsImageResolutionNeeds(taskStack(image)).needsStateResources).toBe(true);
  });

  it('resolves from the record, asking the account in its region', async () => {
    const source = SOURCES[1]!;
    const stack = taskStack(image);
    const { context } = await buildEcsImageResolutionContext(
      stack,
      provider(source, 'cn-north-1') as never,
      { ...source.options, region: 'us-east-1' } as never
    );
    expect(resolveEcsTaskTarget('Task', [stack], context).containers[0]!.image).toMatchObject({
      uri: `${inRegion(CALLER, 'cn-north-1')}.dkr.ecr.cn-north-1.amazonaws.com.cn/${REPO}:j3`,
    });
    expect(sts.calls.map((c) => c.region)).toEqual(['cn-north-1']);
  });

  it.each([
    ['a nested Sub', image],
    [
      'Ref AWS::AccountId before Ref Repo',
      { 'Fn::Join': ['', [{ Ref: 'AWS::AccountId' }, '.dkr.ecr.x/', { Ref: 'Repo' }]] },
    ],
  ])('%s without a record of the repository is the missing-record refusal', async (_, img) => {
    const source = SOURCES[1]!;
    const stack = taskStack(img);
    const noRepo = {
      ...provider(source, 'us-east-1'),
      load: vi.fn(async () => ({ region: 'us-east-1', outputs: {}, resources: {} })),
    };
    const { context } = await buildEcsImageResolutionContext(
      stack,
      noRepo as never,
      { ...source.options, region: 'us-east-1' } as never
    );
    const got = resolveEcsTaskTarget('Task', [stack], context).containers[0]!.image;
    expect(got.kind).toBe('same-stack-ecr');
    expect(got.kind === 'same-stack-ecr' ? got.unresolvedReason : '').toContain(
      'The loaded stack state has no record of the repository'
    );
  });
});

describe('every invoke-agentcore runtime resolution keeps the image apart', () => {
  it('no src file calls resolveAgentCoreTarget but the wrapper', async () => {
    const { readdirSync, readFileSync, statSync } = await import('node:fs');
    const { join, relative } = await import('node:path');
    const root = join(__dirname, '../../..');
    const allowed = new Set(['src/cli/commands/local-invoke-agentcore/image-pseudo.ts']);
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        if (statSync(full).isDirectory()) walk(full);
        else if (full.endsWith('.ts')) {
          const rel = relative(root, full);
          if (!allowed.has(rel) && /\bresolveAgentCoreTarget\(/.test(readFileSync(full, 'utf8'))) {
            offenders.push(rel);
          }
        }
      }
    };
    walk(join(root, 'src'));
    expect(offenders).toEqual([]);
    // The two call sites go through the wrapper.
    for (const site of [
      'src/cli/commands/local-invoke-agentcore/command.ts',
      'src/cli/commands/local-invoke-agentcore/container.ts',
    ]) {
      expect(readFileSync(join(root, site), 'utf8')).toMatch(/resolveAgentCoreTargetWithImageContext\(/);
    }
  });
});

describe('round 4: every image needs probe follows the resolver selection (go-to-k/cdkd#8440)', () => {
  const CFN = SOURCES[1]!;
  /** A provider whose record lacks the repository. */
  const noRepo = () => ({
    ...provider(CFN, 'us-east-1'),
    load: vi.fn(async () => ({ region: 'us-east-1', outputs: {}, resources: {} })),
  });
  const external = (unselected: unknown) => ({
    'Fn::Join': [
      '',
      [{ 'Fn::Select': [0, ['public.ecr.aws/x/y', unselected]] }, ':1'],
    ],
  });

  // A `Ref: Repo` OBJECT in an unselected arm still loads the state: cdk-local's
  // own Join walk refuses without one (`findEcrRepositoryRefInTree` reads every
  // arm); without a state source it is cdk-local's refusal, so that row runs
  // with a loaded state only. The ACCOUNT need over-approximates: an unselected
  // `Fn::Sub` naming `${AWS::AccountId}` costs one STS call per run that main
  // did NOT make. Main's Join probe (origin/main `needs.ts` `inspectIntrinsicNeeds`
  // ~275-308) walked every arm for a `Ref: AWS::*` OBJECT (so an unselected
  // `Ref: AWS::AccountId` cost main one call too) but read no `Fn::Sub` string
  // inside a Join. A deliberate cost, never a lost value.
  it.each([
    ['${Repo}', { 'Fn::Sub': '${Repo}' }, true, false],
    ['${AWS::AccountId}', { 'Fn::Sub': '${AWS::AccountId}' }, true, true],
    ['Ref Repo inside a Sub variable', { 'Fn::Sub': ['${X}', { X: { Ref: 'Repo' } }] }, false, false],
  ])('an unselected arm holding %s loads no state for it', async (_, unselected, withoutState, account) => {
    const image = external(unselected);
    const stack = taskStack(image);
    const needs = detectEcsImageResolutionNeeds(stack);
    expect(needs).toMatchObject({
      needsStateResources: !withoutState,
      needsPseudoParameters: account,
      needsAccountId: account,
    });
    for (const state of withoutState ? [undefined, noRepo()] : [noRepo()]) {
      const { context } = await buildEcsImageResolutionContext(
        stack,
        state as never,
        { ...(state && CFN.options), region: 'us-east-1' } as never
      );
      expect(resolveEcsTaskTarget('Task', [stack], context).containers[0]!.image).toMatchObject({
        kind: 'public',
        uri: 'public.ecr.aws/x/y:1',
      });
    }
    expect(sts.calls).toHaveLength(account ? (withoutState ? 2 : 1) : 0);
  });

  it('control: the SELECTED arm holding ${Repo} needs the state', () => {
    const image = { 'Fn::Join': ['', [{ 'Fn::Select': [1, ['public.ecr.aws/x/y', { 'Fn::Sub': '${Repo}' }]] }]] };
    expect(detectEcsImageResolutionNeeds(taskStack(image)).needsStateResources).toBe(true);
  });

  it('a nested Sub reading only ${AWS::Region} asks STS nothing', async () => {
    const image = {
      'Fn::Join': ['', [{ 'Fn::Sub': '123456789012.dkr.ecr.${AWS::Region}.amazonaws.com/x' }, ':1']],
    };
    const stack = taskStack(image);
    const { context } = await buildEcsImageResolutionContext(stack, provider(CFN, 'us-east-1') as never, {
      ...CFN.options,
      region: 'us-east-1',
    } as never);
    expect(resolveEcsTaskTarget('Task', [stack], context).containers[0]!.image).toMatchObject({
      kind: 'ecr',
      uri: '123456789012.dkr.ecr.us-east-1.amazonaws.com/x:1',
    });
    expect(sts.calls).toEqual([]);
  });

  it('a Join over a nested ${Repo.RepositoryUri} and a separate Ref AWS::Region builds from the record', async () => {
    const image = { 'Fn::Join': ['', [{ 'Fn::Sub': '${Repo.RepositoryUri}' }, ':', { Ref: 'AWS::Region' }]] };
    const stack = taskStack(image);
    const { context } = await buildEcsImageResolutionContext(stack, provider(CFN, 'cn-north-1') as never, {
      ...CFN.options,
      region: 'us-east-1',
    } as never);
    expect(resolveEcsTaskTarget('Task', [stack], context).containers[0]!.image).toMatchObject({
      kind: 'ecr',
      uri: `${inRegion(CALLER, 'cn-north-1')}.dkr.ecr.cn-north-1.amazonaws.com.cn/${REPO}:cn-north-1`,
    });
  });

  // Each arm of the Join refusal guard (`repositoryImageGap`), reached by an
  // element that fails before the repository is read.
  const CAUSES = [
    {
      arm: 'no-state: the repository only inside a nested Sub, no state source',
      image: { 'Fn::Join': ['', [{ 'Fn::Sub': '${AWS::URLSuffix}/${Repo}' }]] },
      state: undefined,
      ecs: 'cannot resolve the repository URI without state',
      agent: 'cannot resolve the repository URI without state',
    },
    {
      arm: 'no-record: a region element before Ref Repo, the record missing',
      image: { 'Fn::Join': ['', [{ Ref: 'AWS::URLSuffix' }, '/', { Ref: 'Repo' }]] },
      state: noRepo,
      ecs: 'The loaded stack state has no record of the repository',
      agent: 'The loaded stack state has no record of the repository',
    },
    {
      arm: 'no-account: an account element before Ref Repo, STS failing',
      image: { 'Fn::Join': ['', [{ Ref: 'AWS::AccountId' }, '.dkr.ecr.x/', { Ref: 'Repo' }]] },
      state: () => provider(CFN, 'us-east-1'),
      fail: true,
      ecs: 'its URI could not be built',
      agent: 'its URI could not be built',
    },
  ];

  it.each(CAUSES)('run-task names the cause — $arm', async ({ image, state, fail, ecs }) => {
    sts.fail = fail === true;
    const stack = taskStack(image);
    const st = state?.();
    const { context } = await buildEcsImageResolutionContext(stack, st as never, {
      ...(st && CFN.options),
      region: 'us-east-1',
    } as never);
    const got = resolveEcsTaskTarget('Task', [stack], context).containers[0]!.image;
    expect(got.kind).toBe('same-stack-ecr');
    expect(got.kind === 'same-stack-ecr' ? got.unresolvedReason : '').toContain(ecs);
  });

  it.each(CAUSES)('invoke-agentcore names the same cause — $arm', async ({ image, state, fail, agent }) => {
    sts.fail = fail === true;
    const stack = agentStack(image);
    const st = state?.();
    const context = st
      ? (
          await buildAgentCoreImageContext(stack, st as never, {
            ...CFN.options,
            region: 'us-east-1',
          } as never)
        ).context
      : undefined;
    expect(() => resolveAgentCoreTargetWithImageContext('Agent', [stack], context)).toThrow(agent);
  });

  // An ARN asks for no account, recorded or not, in either spelling (no
  // `AWS::AccountId` token); `${AWS::AccountId}` named ANYWHERE asks for it,
  // an unselected arm or an unused Sub variable included (the account need
  // over-approximates). Main asked STS on every invoke-agentcore run, so these
  // rows match main only because of that; the PR keeps the call for them while
  // dropping it for a literal or ARN-only env.
  it.each([
    ['Fn::GetAtt Q.Arn, recorded', { 'Fn::GetAtt': ['Q', 'Arn'] }, true, false],
    ['${Q.Arn}, recorded', { 'Fn::Sub': '${Q.Arn}' }, true, false],
    ['Fn::GetAtt Q.Arn, not recorded', { 'Fn::GetAtt': ['Q', 'Arn'] }, false, false],
    ['${Q.Arn}, not recorded', { 'Fn::Sub': '${Q.Arn}' }, false, false],
    ['${AWS::AccountId}', { 'Fn::Sub': 'acct-${AWS::AccountId}' }, false, true],
    ['an unselected arm reading AWS::AccountId', { 'Fn::Select': [0, ['a', { Ref: 'AWS::AccountId' }]] }, false, true],
    [
      'an unreferenced Sub variable reading it',
      { 'Fn::Sub': ['a-${AWS::Region}', { V: { Ref: 'AWS::AccountId' } }] },
      false,
      true,
    ],
  ])('invoke-agentcore env %s', async (_, value, recorded, asks) => {
    const stack = agentStack('public.ecr.aws/x/y:1');
    (stack.template.Resources!['Agent']!.Properties as Record<string, unknown>)['EnvironmentVariables'] = {
      Q: value,
    };
    const loaded = {
      region: 'us-east-1',
      outputs: {},
      resources: {
        Q: {
          physicalId: 'q',
          resourceType: 'AWS::SQS::Queue',
          properties: {},
          attributes: recorded ? { Arn: 'arn:aws:sqs:us-east-1:999999999999:q' } : {},
          dependencies: [],
        },
      },
    };
    await buildAgentCoreImageContext(
      stack,
      { ...provider(CFN, 'us-east-1'), load: vi.fn(async () => loaded) } as never,
      { ...CFN.options, region: 'us-east-1' } as never,
      'Agent'
    );
    expect(sts.calls.length > 0).toBe(asks);
  });
});

describe('round 5: shapes the pre-PR head resolved keep resolving (go-to-k/cdkd#8440)', () => {
  const CFN = SOURCES[1]!;
  const recordedRepo = () => provider(SOURCES[0]!, 'us-east-1');

  it.each([
    ['AWS::Region', { Ref: 'AWS::Region' }, '123456789012.dkr.ecr.', '.amazonaws.com/x:1', '123456789012.dkr.ecr.us-east-1.amazonaws.com/x:1', 0],
    ['AWS::AccountId', { Ref: 'AWS::AccountId' }, '', '.dkr.ecr.us-east-1.amazonaws.com/x:1', `${DEPLOY}.dkr.ecr.us-east-1.amazonaws.com/x:1`, 1],
  ])(
    'a selected %s beside an unselected Ref Repo arm is still filled',
    async (_, selectedArm, before, after, uri, stsCalls) => {
      const image = {
        'Fn::Join': ['', [before, { 'Fn::Select': [0, [selectedArm, { Ref: 'Repo' }]] }, after]],
      };
      const stack = taskStack(image);
      const { context } = await buildEcsImageResolutionContext(stack, recordedRepo() as never, {
        ...SOURCES[0]!.options,
        region: 'us-east-1',
      } as never);
      expect(resolveEcsTaskTarget('Task', [stack], context).containers[0]!.image).toMatchObject({
        kind: 'ecr',
        uri,
      });
      // Narrower than the pre-PR head, which asked STS for any pseudo
      // parameter: only `AWS::AccountId` asks now.
      expect(sts.calls).toHaveLength(stsCalls);
    }
  );

  it('an unused Sub variable naming the repository asks no state', async () => {
    const image = {
      'Fn::Sub': ['123456789012.dkr.ecr.${AWS::Region}.amazonaws.com/x:1', { Unused: { Ref: 'Repo' } }],
    };
    const stack = taskStack(image);
    expect(detectEcsImageResolutionNeeds(stack)).toMatchObject({
      needsStateResources: false,
      needsPseudoParameters: true,
    });
    const { context } = await buildEcsImageResolutionContext(stack, undefined, {
      region: 'us-east-1',
    } as never);
    expect(resolveEcsTaskTarget('Task', [stack], context).containers[0]!.image).toMatchObject({
      kind: 'ecr',
      uri: '123456789012.dkr.ecr.us-east-1.amazonaws.com/x:1',
    });
    expect(sts.calls).toEqual([]);
  });

  // Over-approximated: an unselected arm naming the account costs one STS call.
  // Main asked STS on every invoke-agentcore run, so this matches main only
  // because of that.
  it('invoke-agentcore: ${AWS::AccountId} only in an unselected arm of an external image asks STS once', async () => {
    const image = {
      'Fn::Join': [
        '',
        [{ 'Fn::Select': [0, ['123456789012', { 'Fn::Sub': '${AWS::AccountId}' }]] }, '.dkr.ecr.us-east-1.amazonaws.com/x:1'],
      ],
    };
    await buildAgentCoreImageContext(
      agentStack(image),
      provider(CFN, 'us-east-1') as never,
      { ...CFN.options, region: 'us-east-1' } as never,
      'Agent'
    );
    expect(sts.calls).toHaveLength(1);
  });

  it('a non-repository image naming ${AWS::AccountId} keeps its account: one STS call', async () => {
    const stack = taskStack({ 'Fn::Sub': '${AWS::AccountId}.dkr.ecr.us-east-1.amazonaws.com/x:1' });
    const { context } = await buildEcsImageResolutionContext(stack, undefined, {
      region: 'us-east-1',
    } as never);
    expect(resolveEcsTaskTarget('Task', [stack], context).containers[0]!.image).toMatchObject({
      kind: 'ecr',
      uri: `${DEPLOY}.dkr.ecr.us-east-1.amazonaws.com/x:1`,
    });
    expect(sts.calls).toHaveLength(1);
  });

  it.each([
    ['"1" selects the external arm', '1', false],
    ['"0" selects the repository arm', '0', true],
  ])('a string Fn::Select index: %s', (_, index, state) => {
    const image = {
      'Fn::Join': ['', [{ 'Fn::Select': [index, [{ 'Fn::Sub': '${Repo}' }, 'public.ecr.aws/x/y']] }, ':1']],
    };
    expect(detectEcsImageResolutionNeeds(taskStack(image)).needsStateResources).toBe(state);
  });
});

describe('round 6: each walk reads an Fn::Sub map as its consumer does (go-to-k/cdkd#8440)', () => {
  const FROM_STATE = SOURCES[0]!;
  const CFN = SOURCES[1]!;
  afterEach(() => {
    resolverHook.throwOn = undefined;
    resolverHook.calls = 0;
  });

  // cdk-local's image resolver reads only the TEMPLATE: `${Repo}` is the
  // repository even beside a same-named variable (the pre-PR outcome).
  const SHADOWED_REPO = { 'Fn::Sub': ['public.ecr.aws/org/${Repo}:1', { Repo: 'demo' }] };
  const SHADOWED_ACCOUNT = {
    'Fn::Sub': ['${AWS::AccountId}.dkr.ecr.us-east-1.amazonaws.com/x:1', { 'AWS::AccountId': 'shadowed' }],
  };

  it('run-task: ${Repo} beside a same-named variable reads the repository record', async () => {
    const stack = taskStack(SHADOWED_REPO);
    expect(detectEcsImageResolutionNeeds(stack).needsStateResources).toBe(true);
    const { context } = await buildEcsImageResolutionContext(stack, provider(FROM_STATE, 'us-east-1') as never, {
      ...FROM_STATE.options,
      region: 'us-east-1',
    } as never);
    expect(resolveEcsTaskTarget('Task', [stack], context).containers[0]!.image).toMatchObject({
      kind: 'public',
      uri: `public.ecr.aws/org/${REPO}:1`,
    });
  });

  it('run-task: ${AWS::AccountId} beside a same-named variable is the account: one STS call', async () => {
    const stack = taskStack(SHADOWED_ACCOUNT);
    const { context } = await buildEcsImageResolutionContext(stack, undefined, {
      region: 'us-east-1',
    } as never);
    expect(resolveEcsTaskTarget('Task', [stack], context).containers[0]!.image).toMatchObject({
      kind: 'ecr',
      uri: `${DEPLOY}.dkr.ecr.us-east-1.amazonaws.com/x:1`,
    });
    expect(sts.calls).toHaveLength(1);
  });

  it('invoke-agentcore: ${Repo} beside a same-named variable reads the repository record', async () => {
    const stack = agentStack(SHADOWED_REPO);
    const { context } = await buildAgentCoreImageContext(stack, provider(FROM_STATE, 'us-east-1') as never, {
      ...FROM_STATE.options,
      region: 'us-east-1',
    } as never);
    expect(resolveAgentCoreTargetWithImageContext('Agent', [stack], context).containerUri).toBe(
      `public.ecr.aws/org/${REPO}:1`
    );
  });

  it.each([
    ['${AWS::AccountId} beside a same-named variable', SHADOWED_ACCOUNT],
    ['a non-repository ${AWS::AccountId} image', { 'Fn::Sub': '${AWS::AccountId}.dkr.ecr.us-east-1.amazonaws.com/x:1' }],
  ])('invoke-agentcore: %s is the run account: one STS call', async (_, image) => {
    const stack = agentStack(image);
    const { context } = await buildAgentCoreImageContext(
      stack,
      provider(CFN, 'us-east-1') as never,
      { ...CFN.options, region: 'us-east-1' } as never,
      'Agent'
    );
    expect(resolveAgentCoreTargetWithImageContext('Agent', [stack], context).containerUri).toBe(
      `${CALLER}.dkr.ecr.us-east-1.amazonaws.com/x:1`
    );
    expect(sts.calls).toHaveLength(1);
  });

  // The account need names `AWS::AccountId` anywhere, bound variable or not,
  // in an env value and in an image alike (the two `nothing` rows of round 6
  // went 0 -> 1).
  it.each([
    ['env: ${A} bound to Ref AWS::AccountId asks', 'env', { 'Fn::Sub': ['x-${A}', { A: { Ref: 'AWS::AccountId' } }] }, 1],
    ['env: ${AWS::AccountId} bound to a literal asks', 'env', { 'Fn::Sub': ['${AWS::AccountId}', { 'AWS::AccountId': 'lit' }] }, 1],
    ['image: ${A} bound to Ref AWS::AccountId asks', 'image', { 'Fn::Sub': ['public.ecr.aws/x/${A}:1', { A: { Ref: 'AWS::AccountId' } }] }, 1],
    ['image: ${AWS::AccountId} bound to a literal asks', 'image', { 'Fn::Sub': ['${AWS::AccountId}.dkr.ecr.us-east-1.amazonaws.com/x:1', { 'AWS::AccountId': 'lit' }] }, 1],
  ])('invoke-agentcore %s', async (_, where, value, calls) => {
    const stack = agentStack(where === 'image' ? value : 'public.ecr.aws/x/y:1');
    if (where === 'env') {
      (stack.template.Resources!['Agent']!.Properties as Record<string, unknown>)['EnvironmentVariables'] = {
        V: value,
      };
    }
    await buildAgentCoreImageContext(
      stack,
      provider(CFN, 'us-east-1') as never,
      { ...CFN.options, region: 'us-east-1' } as never,
      'Agent'
    );
    expect(sts.calls).toHaveLength(calls);
  });

  it('run-task: an image ignores the map — ${A} bound to Ref Repo needs no state', () => {
    const image = { 'Fn::Sub': ['123456789012.dkr.ecr.${AWS::Region}.amazonaws.com/${A}:1', { A: { Ref: 'Repo' } }] };
    expect(detectEcsImageResolutionNeeds(taskStack(image)).needsStateResources).toBe(false);
  });

  const JOIN = SHAPES.find((s) => s.name === 'fromEcrRepository Fn::Join')!;

  it('invoke-agentcore: a failure that is not an AgentCoreResolutionError is rethrown unchanged', async () => {
    // The record lacks the repository, so a resolution error WOULD be renamed.
    const stack = agentStack(JOIN.image);
    const empty = {
      ...provider(CFN, 'us-east-1'),
      load: vi.fn(async () => ({ region: 'us-east-1', outputs: {}, resources: {} })),
    };
    const { context } = await buildAgentCoreImageContext(stack, empty as never, {
      ...CFN.options,
      region: 'us-east-1',
    } as never);
    const boom = new TypeError('not a resolution error');
    resolverHook.calls = 0;
    resolverHook.throwOn = { call: 2, error: boom };
    expect(() => resolveAgentCoreTargetWithImageContext('Agent', [stack], context)).toThrow(boom);
  });

  it('invoke-agentcore: a non-Join image failure keeps its own message', async () => {
    const stack = agentStack({ 'Fn::GetAtt': ['Repo', 'RepositoryUri'] });
    const empty = {
      ...provider(CFN, 'us-east-1'),
      load: vi.fn(async () => ({ region: 'us-east-1', outputs: {}, resources: {} })),
    };
    const { context } = await buildAgentCoreImageContext(stack, empty as never, {
      ...CFN.options,
      region: 'us-east-1',
    } as never);
    let message = '';
    try {
      resolveAgentCoreTargetWithImageContext('Agent', [stack], context);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain('ContainerConfiguration.ContainerUri');
    expect(message).not.toContain('no record of the repository');
  });
});

describe('round 7: a property map is walked value by value (go-to-k/cdkd#8440)', () => {
  // cdk-local substitutes the env map key by key (`substituteEnvVarsFromState`
  // ~4799-4805): an env variable NAMED `Ref` / `Fn::Sub` / `Fn::Select` is a
  // name, and its sibling's account read still counts.
  const VALUES: Array<[string, unknown]> = [
    ['Ref', { Ref: 'AWS::AccountId' }],
    ['Fn::Sub', { 'Fn::Sub': 'acct-${AWS::AccountId}' }],
    ['a bound Sub variable', { 'Fn::Sub': ['acct-${A}', { A: { Ref: 'AWS::AccountId' } }] }],
    ['Fn::Select', { 'Fn::Select': [0, [{ Ref: 'AWS::AccountId' }]] }],
  ];
  const KEYS = ['Ref', 'Fn::Sub', 'Fn::Select'];
  const CASES = KEYS.flatMap((key) =>
    VALUES.flatMap(([path, value]) =>
      [SOURCES[0]!, SOURCES[1]!].map((source) => ({ key, path, value, source }))
    )
  );

  it.each(CASES.map((c) => [`env key '${c.key}' beside a ${c.path} value | ${c.source.name}`, c] as const))(
    'invoke-agentcore: %s asks the account once',
    async (_, { key, value, source }) => {
      const stack = agentStack('public.ecr.aws/x/y:1');
      (stack.template.Resources!['Agent']!.Properties as Record<string, unknown>)['EnvironmentVariables'] = {
        [key]: 'literal',
        ACCOUNT: value,
      };
      await buildAgentCoreImageContext(
        stack,
        provider(source, 'us-east-1') as never,
        { ...source.options, region: 'us-east-1' } as never,
        'Agent'
      );
      expect(sts.calls).toHaveLength(1);
    }
  );

  it.each([SOURCES[0]!, SOURCES[1]!])(
    'invoke-agentcore: an authorizer list entry reading the account asks it ($name)',
    async (source) => {
      const stack = agentStack('public.ecr.aws/x/y:1');
      (stack.template.Resources!['Agent']!.Properties as Record<string, unknown>)[
        'AuthorizerConfiguration'
      ] = {
        CustomJWTAuthorizer: {
          DiscoveryUrl: 'https://idp.example.com/.well-known/openid-configuration',
          AllowedAudience: ['a', { 'Fn::Sub': '${AWS::AccountId}-aud' }],
        },
      };
      await buildAgentCoreImageContext(
        stack,
        provider(source, 'us-east-1') as never,
        { ...source.options, region: 'us-east-1' } as never,
        'Agent'
      );
      expect(sts.calls).toHaveLength(1);
    }
  );

  // Over-approximated (0 -> 1): the scan reads no intrinsic shape.
  it('invoke-agentcore: an env variable named Ref valued AWS::AccountId asks once', async () => {
    const stack = agentStack('public.ecr.aws/x/y:1');
    (stack.template.Resources!['Agent']!.Properties as Record<string, unknown>)['EnvironmentVariables'] = {
      Ref: 'AWS::AccountId',
    };
    await buildAgentCoreImageContext(
      stack,
      provider(SOURCES[1]!, 'us-east-1') as never,
      { ...SOURCES[1]!.options, region: 'us-east-1' } as never,
      'Agent'
    );
    expect(sts.calls).toHaveLength(1);
  });

  // Over-approximated (0 -> 1): a multi-key object is scanned like any other.
  it('invoke-agentcore: an env VALUE with two keys naming the account asks once', async () => {
    const stack = agentStack('public.ecr.aws/x/y:1');
    (stack.template.Resources!['Agent']!.Properties as Record<string, unknown>)['EnvironmentVariables'] = {
      ACCOUNT: { Ref: 'AWS::AccountId', Other: 'x' },
    };
    await buildAgentCoreImageContext(
      stack,
      provider(SOURCES[1]!, 'us-east-1') as never,
      { ...SOURCES[1]!.options, region: 'us-east-1' } as never,
      'Agent'
    );
    expect(sts.calls).toHaveLength(1);
  });
});

describe('round 8: an account read anywhere in the authorizer or the artifact asks STS (go-to-k/cdkd#8440)', () => {
  const ACCOUNT_SUB = { 'Fn::Sub': '${AWS::AccountId}-x' };
  type Where = 'authorizer' | 'artifact';
  /** Place `structure` inside the runtime's authorizer or artifact. */
  function stackWithStructure(where: Where, structure: Record<string, unknown>): StackInfo {
    const stack = agentStack('public.ecr.aws/x/y:1');
    const props = stack.template.Resources!['Agent']!.Properties as Record<string, unknown>;
    if (where === 'authorizer') {
      props['AuthorizerConfiguration'] = {
        CustomJWTAuthorizer: { DiscoveryUrl: 'https://idp.example.com/x', ...structure },
      };
    } else {
      props['AgentRuntimeArtifact'] = {
        ...(props['AgentRuntimeArtifact'] as Record<string, unknown>),
        ...structure,
      };
    }
    return stack;
  }

  it.each<[string, Where, Record<string, unknown>]>([
    // 1: a key NAMED `Ref` beside a value reading the account.
    ['a key named Ref beside an account read', 'artifact', { Ref: 'literal', Extra: ACCOUNT_SUB }],
    ['a key named Ref beside an account read', 'authorizer', { Ref: 'literal', Extra: ACCOUNT_SUB }],
    // 2: a field that IS a `Ref AWS::AccountId` intrinsic.
    ['a Ref AWS::AccountId field', 'artifact', { Extra: { Ref: 'AWS::AccountId' } }],
    ['a Ref AWS::AccountId field', 'authorizer', { AllowedClients: [{ Ref: 'AWS::AccountId' }] }],
    // 3: a multi-key map whose first key is `Ref` / `Fn::Sub` is no intrinsic.
    ['a multi-key map led by Ref', 'artifact', { Extra: { Ref: 'literal', Inner: ACCOUNT_SUB } }],
    ['a multi-key map led by Ref', 'authorizer', { Extra: { Ref: 'literal', Inner: ACCOUNT_SUB } }],
    ['a multi-key map led by Fn::Sub', 'artifact', { Extra: { 'Fn::Sub': 'lit', Inner: ACCOUNT_SUB } }],
    ['a multi-key map led by Fn::Sub', 'authorizer', { Extra: { 'Fn::Sub': 'lit', Inner: ACCOUNT_SUB } }],
  ])('invoke-agentcore: %s in the %s asks the account once', async (_, where, structure) => {
    const stack = stackWithStructure(where, structure);
    await buildAgentCoreImageContext(
      stack,
      provider(SOURCES[1]!, 'us-east-1') as never,
      { ...SOURCES[1]!.options, region: 'us-east-1' } as never,
      'Agent'
    );
    expect(sts.calls).toHaveLength(1);
  });
});

describe('account need over-approximates: shapes the pre-PR head resolved (go-to-k/cdkd#8440)', () => {
  const ACCOUNT_STACK = { 'Fn::Sub': 'Producer-${AWS::AccountId}' };
  const STACK_OUTPUT = { 'Fn::GetStackOutput': { StackName: ACCOUNT_STACK, OutputName: 'Out' } };
  const SOURCES2 = [SOURCES[0]!, SOURCES[1]!];

  async function agentContext(stack: StackInfo, source: Source) {
    return (
      await buildAgentCoreImageContext(
        stack,
        provider(source, 'us-east-1') as never,
        { ...source.options, region: 'us-east-1' } as never,
        'Agent'
      )
    ).context;
  }

  it.each(SOURCES2.map((s) => [s.name, s] as const))(
    'invoke-agentcore: an env Fn::GetStackOutput whose StackName reads the account has it (%s)',
    async (_, source) => {
      const stack = agentStack('public.ecr.aws/x/y:1');
      (stack.template.Resources!['Agent']!.Properties as Record<string, unknown>)['EnvironmentVariables'] = {
        OUT: STACK_OUTPUT,
      };
      expect((await agentContext(stack, source))?.pseudoParameters?.accountId).toBe(source.account);
    }
  );

  it.each(SOURCES2.map((s) => [s.name, s] as const))(
    'invoke-agentcore: a fromS3 Code.S3.Bucket reading the account through Fn::GetStackOutput has it (%s)',
    async (_, source) => {
      const stack = agentStack('public.ecr.aws/x/y:1');
      (stack.template.Resources!['Agent']!.Properties as Record<string, unknown>)['AgentRuntimeArtifact'] = {
        CodeConfiguration: {
          Code: { S3: { Bucket: STACK_OUTPUT, Prefix: 'agent.zip' } },
          Runtime: 'PYTHON_3_12',
          EntryPoint: ['main.py'],
        },
      };
      expect((await agentContext(stack, source))?.pseudoParameters?.accountId).toBe(source.account);
    }
  );

  it.each(SOURCES2.map((s) => [s.name, s] as const))(
    'invoke-agentcore: an import naming the account inside an UNUSED Sub variable has it (%s)',
    async (_, source) => {
      const stack = agentStack('public.ecr.aws/x/y:1');
      (stack.template.Resources!['Agent']!.Properties as Record<string, unknown>)['EnvironmentVariables'] = {
        V: { 'Fn::Sub': ['x', { U: { 'Fn::ImportValue': { 'Fn::Sub': 'exp-${AWS::AccountId}' } } }] },
      };
      expect((await agentContext(stack, source))?.pseudoParameters?.accountId).toBe(source.account);
    }
  );

  it.each(SOURCES2.map((s) => [s.name, s] as const))(
    'run-task: a top-level image Fn::Sub beside another key keeps its account (%s)',
    async (_, source) => {
      const stack = taskStack({
        'Fn::Sub': '${AWS::AccountId}.dkr.ecr.us-east-1.amazonaws.com/x:1',
        Note: 'x',
      });
      const { context } = await buildEcsImageResolutionContext(stack, provider(source, 'us-east-1') as never, {
        ...source.options,
        region: 'us-east-1',
      } as never);
      expect(resolveEcsTaskTarget('Task', [stack], context).containers[0]!.image).toMatchObject({
        kind: 'ecr',
        uri: `${source.account}.dkr.ecr.us-east-1.amazonaws.com/x:1`,
      });
    }
  );

  it.each(SOURCES2.map((s) => [s.name, s] as const))(
    'invoke-agentcore: a top-level ContainerUri Fn::Join beside another key keeps its account (%s)',
    async (_, source) => {
      const stack = agentStack({
        'Fn::Join': ['', [{ Ref: 'AWS::AccountId' }, '.dkr.ecr.us-east-1.amazonaws.com/x:1']],
        Note: 'x',
      });
      const context = await agentContext(stack, source);
      expect(resolveAgentCoreTargetWithImageContext('Agent', [stack], context).containerUri).toBe(
        `${source.account}.dkr.ecr.us-east-1.amazonaws.com/x:1`
      );
    }
  );
});

describe('a multi-key top-level image is read in its own command order (go-to-k/cdkd#8440)', () => {
  const SOURCES2 = [SOURCES[0]!, SOURCES[1]!];
  const ACCOUNT_SUB = '${AWS::AccountId}.dkr.ecr.us-east-1.amazonaws.com/x:1';

  it.each(
    SOURCES2.flatMap((source) => [
      ['Fn::Sub', source, { 'Fn::GetAtt': ['Bucket', 'Arn'], 'Fn::Sub': ACCOUNT_SUB }] as const,
      [
        'Fn::Join',
        source,
        {
          'Fn::GetAtt': ['Bucket', 'Arn'],
          'Fn::Join': ['', [{ Ref: 'AWS::AccountId' }, '.dkr.ecr.us-east-1.amazonaws.com/x:1']],
        },
      ] as const,
    ])
  )(
    'run-task: a non-repository Fn::GetAtt beside an image %s is skipped, as the resolver skips it',
    async (_, source, image) => {
      const stack = taskStack(image);
      (stack.template.Resources as Record<string, unknown>)['Bucket'] = { Type: 'AWS::S3::Bucket' };
      const { context } = await buildEcsImageResolutionContext(stack, provider(source, 'us-east-1') as never, {
        ...source.options,
        region: 'us-east-1',
      } as never);
      expect(resolveEcsTaskTarget('Task', [stack], context).containers[0]!.image).toMatchObject({
        kind: 'ecr',
        uri: `${source.account}.dkr.ecr.us-east-1.amazonaws.com/x:1`,
      });
    }
  );

  it.each(SOURCES2.map((s) => [s.name, s] as const))(
    'invoke-agentcore: an image Fn::Sub beside a repository Fn::Join is read first and keeps the run account (%s)',
    async (_, source) => {
      const join = SHAPES.find((s) => s.name === 'fromEcrRepository Fn::Join')!.image as Record<string, unknown>;
      const stack = agentStack({ 'Fn::Sub': ACCOUNT_SUB, ...join });
      const { context } = await buildAgentCoreImageContext(
        stack,
        provider(source, 'us-east-1') as never,
        { ...source.options, region: 'us-east-1' } as never,
        'Agent'
      );
      expect(resolveAgentCoreTargetWithImageContext('Agent', [stack], context).containerUri).toBe(
        `${source.account}.dkr.ecr.us-east-1.amazonaws.com/x:1`
      );
    }
  );

  // Which root key WINS, per consumer: each case needs only what the winner reads.
  it('run-task: a repository Fn::GetAtt wins over an image Fn::Sub', async () => {
    const stack = taskStack({ 'Fn::GetAtt': ['Repo', 'RepositoryUri'], 'Fn::Sub': 'public.ecr.aws/x/y:1' });
    expect(detectEcsImageResolutionNeeds(stack).needsStateResources).toBe(true);
    const { context } = await buildEcsImageResolutionContext(stack, provider(SOURCES[1]!, 'cn-north-1') as never, {
      ...SOURCES[1]!.options,
      region: 'us-east-1',
    } as never);
    expect(resolveEcsTaskTarget('Task', [stack], context).containers[0]!.image).toMatchObject({
      kind: 'ecr',
      uri: `${inRegion(CALLER, 'cn-north-1')}.dkr.ecr.cn-north-1.amazonaws.com.cn/${REPO}`,
    });
  });

  it('run-task: an image Fn::Join wins over an Fn::Sub naming the repository', async () => {
    const stack = taskStack({
      'Fn::Join': ['', ['public.ecr.aws/x/y:1']],
      'Fn::Sub': '${Repo.RepositoryUri}:v1',
    });
    expect(detectEcsImageResolutionNeeds(stack).needsStateResources).toBe(false);
    const { context } = await buildEcsImageResolutionContext(stack, undefined, { region: 'us-east-1' } as never);
    expect(resolveEcsTaskTarget('Task', [stack], context).containers[0]!.image).toMatchObject({
      kind: 'public',
      uri: 'public.ecr.aws/x/y:1',
    });
  });

  it("invoke-agentcore: an Fn::Sub naming the repository wins over an Fn::Join and builds from the record's region", async () => {
    const stack = agentStack({
      'Fn::Sub': '${AWS::AccountId}.dkr.ecr.${AWS::Region}.${AWS::URLSuffix}/${Repo}:v2',
      'Fn::Join': ['', ['public.ecr.aws/x/y:1']],
    });
    const { context } = await buildAgentCoreImageContext(
      stack,
      provider(SOURCES[1]!, 'cn-north-1') as never,
      { ...SOURCES[1]!.options, region: 'us-east-1' } as never,
      'Agent'
    );
    expect(resolveAgentCoreTargetWithImageContext('Agent', [stack], context).containerUri).toBe(
      `${inRegion(CALLER, 'cn-north-1')}.dkr.ecr.cn-north-1.amazonaws.com.cn/${REPO}:v2`
    );
  });

  it("run-task: the winning Fn::Join alone is read, so it builds from the record's region", async () => {
    const stack = taskStack({
      'Fn::Join': ['', ['123456789012.dkr.ecr.', { Ref: 'AWS::Region' }, '.amazonaws.com/', { Ref: 'Repo' }]],
      'Fn::Sub': 'public.ecr.aws/x/y:1',
    });
    const { context } = await buildEcsImageResolutionContext(stack, provider(SOURCES[1]!, 'cn-north-1') as never, {
      ...SOURCES[1]!.options,
      region: 'us-east-1',
    } as never);
    expect(resolveEcsTaskTarget('Task', [stack], context).containers[0]!.image).toMatchObject({
      uri: `123456789012.dkr.ecr.cn-north-1.amazonaws.com/${REPO}`,
    });
  });

  const CHINA = () => provider(SOURCES[1]!, 'cn-north-1');
  const CHINA_OPTS = { ...SOURCES[1]!.options, region: 'us-east-1' };
  const CHINA_URI = `${inRegion(CALLER, 'cn-north-1')}.dkr.ecr.cn-north-1.amazonaws.com.cn/${REPO}`;

  it('run-task: the winning Fn::Sub alone is read beside a non-repository Fn::GetAtt', async () => {
    const stack = taskStack({ 'Fn::GetAtt': ['Bucket', 'Arn'], 'Fn::Sub': '${Repo.RepositoryUri}:v1' });
    (stack.template.Resources as Record<string, unknown>)['Bucket'] = { Type: 'AWS::S3::Bucket' };
    expect(detectEcsImageResolutionNeeds(stack).needsStateResources).toBe(true);
    const { context } = await buildEcsImageResolutionContext(stack, CHINA() as never, CHINA_OPTS as never);
    expect(resolveEcsTaskTarget('Task', [stack], context).containers[0]!.image).toMatchObject({
      uri: `${CHINA_URI}:v1`,
    });
  });

  it('run-task: a repository Fn::GetAtt wins over an image Fn::Join', async () => {
    const stack = taskStack({
      'Fn::GetAtt': ['Repo', 'RepositoryUri'],
      'Fn::Join': ['', ['public.ecr.aws/x/y:1']],
    });
    const { context } = await buildEcsImageResolutionContext(stack, CHINA() as never, CHINA_OPTS as never);
    expect(resolveEcsTaskTarget('Task', [stack], context).containers[0]!.image).toMatchObject({
      kind: 'ecr',
      uri: CHINA_URI,
    });
  });

  // cdk-local reads an `Fn::Sub` only when it is a non-empty string or a
  // `[string, map]` (`resolveImageUri`); otherwise the Join wins, read alone.
  it.each([
    ['an empty-string Fn::Sub', ''],
    ['a non-string Fn::Sub', 42],
  ])('invoke-agentcore: a repository Fn::Join wins over %s and builds from the record', async (_, sub) => {
    const join = SHAPES.find((s) => s.name === 'fromEcrRepository Fn::Join')!.image as Record<string, unknown>;
    const stack = agentStack({ 'Fn::Sub': sub, ...join });
    const { context } = await buildAgentCoreImageContext(stack, CHINA() as never, CHINA_OPTS as never, 'Agent');
    expect(resolveAgentCoreTargetWithImageContext('Agent', [stack], context).containerUri).toBe(
      `${CHINA_URI}:latest`
    );
  });

  // A run-task Join that is `not-applicable` (an element unresolved, no
  // repository object in it) falls through to the Fn::Sub, as on main.
  const NOT_APPLICABLE_JOIN = { 'Fn::Join': ['', [{ 'Fn::If': ['Cond', 'a', 'b'] }]] };
  it.each(
    [SOURCES[0]!, SOURCES[1]!].flatMap((source) => [
      [
        'an account-dependent Fn::Sub',
        source,
        { ...NOT_APPLICABLE_JOIN, 'Fn::Sub': '${AWS::AccountId}.dkr.ecr.us-east-1.amazonaws.com/x:1' },
        { kind: 'ecr', uri: `${source.account}.dkr.ecr.us-east-1.amazonaws.com/x:1` },
      ] as const,
      [
        'a ${Repo} Fn::Sub',
        source,
        { ...NOT_APPLICABLE_JOIN, 'Fn::Sub': 'public.ecr.aws/org/${Repo}:1' },
        { kind: 'public', uri: `public.ecr.aws/org/${REPO}:1` },
      ] as const,
    ])
  )('run-task: a not-applicable Fn::Join falls through to %s (%s)', async (_, source, image, want) => {
    const stack = taskStack(image);
    const { context } = await buildEcsImageResolutionContext(stack, provider(source, 'us-east-1') as never, {
      ...source.options,
      region: 'us-east-1',
    } as never);
    expect(resolveEcsTaskTarget('Task', [stack], context).containers[0]!.image).toMatchObject(want);
  });

  // A Join holding a repository OBJECT is final (cdk-local never reports it
  // `not-applicable`), so the Fn::Sub beside it asks nothing.
  it('run-task: a Fn::Sub beside a Join holding Ref Repo asks no account', async () => {
    const stack = taskStack({
      'Fn::Join': ['', [{ 'Fn::If': ['Cond', 'a', 'b'] }, { Ref: 'Repo' }]],
      'Fn::Sub': '${AWS::AccountId}.dkr.ecr.us-east-1.amazonaws.com/x:1',
    });
    await buildEcsImageResolutionContext(stack, provider(SOURCES[1]!, 'us-east-1') as never, {
      ...SOURCES[1]!.options,
      region: 'us-east-1',
    } as never);
    expect(sts.calls).toEqual([]);
  });
});
