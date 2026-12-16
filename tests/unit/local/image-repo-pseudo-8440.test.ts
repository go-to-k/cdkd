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
 * route the client was built for, so a wrong route is a wrong account.
 */
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

const wiring = vi.hoisted(() => ({ current: undefined as unknown }));
vi.mock('cdk-local/internal', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  takeAwsEmulatorStateSourceHint: () => undefined,
  getActiveWorkloadAwsWiring: () => wiring.current,
  // Mixed mode here excepts ECR only: STS and IAM stay on the emulator.
  isAwsServiceRoutedToEmulator: (service: string) => service !== 'ECR',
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

const sts = vi.hoisted(() => ({ calls: [] as Array<{ region?: string; realAws: boolean }> }));
vi.mock('@aws-sdk/client-sts', () => ({
  STSClient: vi.fn((cfg: { __realAws: boolean; __caller: boolean; region?: string }) => ({
    send: async () => {
      sts.calls.push({ region: cfg.region, realAws: cfg.__realAws });
      const w = wiring.current as { mode?: string; mixed?: unknown } | undefined;
      if (w?.mode === 'emulator' || (w?.mixed && !cfg.__realAws)) return { Account: EMULATOR };
      if (cfg.__realAws) return { Account: cfg.__caller ? REAL_CALLER : REAL_DEPLOY };
      return { Account: cfg.__caller ? CALLER : DEPLOY };
    },
    destroy: () => undefined,
  })),
  GetCallerIdentityCommand: vi.fn((input: unknown) => ({ input })),
}));

// The bootstrap-marker read (`--from-state` with a custom-named ECR image) asks
// STS for the state bucket; not what this file measures.
vi.mock('../../../src/cli/commands/local-state-loader.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  loadBootstrapContainerRepo: async () => undefined,
}));

import { buildEcsImageResolutionContext } from '../../../src/cli/commands/local-run-task/image-context.js';
import { buildAgentCoreImageContext } from '../../../src/cli/commands/local-invoke-agentcore/image.js';
import { agentCoreTargetContext } from '../../../src/cli/commands/local-invoke-agentcore/image-pseudo.js';
import { resolveAgentCoreTarget } from '../../../src/local/agentcore-resolver.js';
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
    image: { 'Fn::Sub': '${AWS::AccountId}.dkr.ecr.${AWS::Region}.${AWS::URLSuffix}/${Repo}:v2' },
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
  const account = derived ? source.account : RECORDED;
  return {
    uri: `${account}.dkr.ecr.${region}.${suffixOf(region)}/${REPO}${shape.tag}`,
    ...(derived && { stsRegion: region }),
  };
}

afterEach(() => {
  wiring.current = undefined;
  sts.calls = [];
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
      uri: `${CALLER}.dkr.ecr.cn-north-1.amazonaws.com.cn/${REPO}`,
    });
    expect(task.containers[0]!.environment).toMatchObject({ R: 'us-east-1' });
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
      const resolved = resolveAgentCoreTarget(
        'Agent',
        [stack],
        agentCoreTargetContext('Agent', [stack], context)
      );
      expect(resolved.containerUri).toBe(expected(shape, source, region.record).uri);
    }
  );
});
