/**
 * go-to-k/cdkd#8440: where the PR's machinery cannot do strictly better than
 * origin/main, the outcome is main's. Two families, each case's outcome being
 * the one origin/main produced:
 * - a recorded repository image whose record side's STS fails (a China
 *   record): the image falls back to the run's own pseudo set, built exactly
 *   as main built it, the account included (both commands, both state
 *   sources; an agentcore tag matching a local asset hash still builds it);
 * - the needs fields main computed over every task (the asset-repo marker,
 *   env / secret substitution, the cross-stack resolver, the task-role state),
 *   and the marker read that classifies the run task's own custom-asset image.
 *
 * The {@link MAIN} table is the record: these cases were run on an origin/main
 * extract at 0c3d76080 (cdk-local 0.174.0 from its lockfile), each outcome
 * captured and pasted here unchanged.
 */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const mocks = vi.hoisted(() => ({
  stsCalls: [] as Array<string | undefined>,
  /** The regions whose STS fails (the record's side). */
  failRegions: ['cn-north-1'] as string[],
  buildContainerImage: vi.fn(),
  lookedUp: [] as string[],
  markerReads: 0,
}));
vi.mock('cdk-local/internal', async (o) => ({
  ...(await o<object>()),
  takeAwsEmulatorStateSourceHint: () => undefined,
}));
vi.mock('@aws-sdk/client-sts', () => ({
  STSClient: vi.fn((cfg: { region?: string }) => ({
    send: async () => {
      mocks.stsCalls.push(cfg.region);
      if (mocks.failRegions.includes(cfg.region ?? '')) throw new Error('ExpiredToken');
      return { Account: '111111111111' };
    },
    destroy: () => undefined,
  })),
  GetCallerIdentityCommand: vi.fn((i: unknown) => ({ input: i })),
}));
vi.mock('../../../src/cli/commands/local-state-loader.js', async (o) => ({
  ...(await o<object>()),
  loadBootstrapContainerRepo: async () => {
    mocks.markerReads += 1;
    return 'my-assets';
  },
}));
vi.mock('../../../src/local/docker-image-builder.js', async (o) => ({
  ...(await o<object>()),
  buildContainerImage: mocks.buildContainerImage,
}));
vi.mock('../../../src/assets/asset-manifest-loader.js', async (o) => {
  class FakeLoader {
    async loadStackManifest(): Promise<object> {
      return {};
    }
  }
  return {
    ...(await o<object>()),
    AssetManifestLoader: FakeLoader,
    getDockerImageBySourceHash: (_m: unknown, uri: string) => {
      mocks.lookedUp.push(uri);
      return uri.endsWith(':abc123') ? { asset: { source: { directory: 'asset.abc123' } } } : undefined;
    },
  };
});

import { buildEcsImageResolutionContext } from '../../../src/cli/commands/local-run-task/image-context.js';
import { detectEcsImageResolutionNeeds, resolveEcsTaskTarget } from '../../../src/local/ecs-task-resolver.js';
import { buildAgentCoreImageContext, resolveAgentCoreImage } from '../../../src/cli/commands/local-invoke-agentcore.js';
import { resolveAgentCoreTarget } from '../../../src/local/agentcore-resolver.js';

const arnPart = (i: number) => ({ 'Fn::Select': [i, { 'Fn::Split': [':', { 'Fn::GetAtt': ['Repo', 'Arn'] }] }] });
const REPO_JOIN = {
  'Fn::Join': ['', [arnPart(4), '.dkr.ecr.', arnPart(3), '.', { Ref: 'AWS::URLSuffix' }, '/', { Ref: 'Repo' }, ':latest']],
};
const PSEUDO_SUB = (tag: string) => ({
  'Fn::Sub': `\${AWS::AccountId}.dkr.ecr.\${AWS::Region}.\${AWS::URLSuffix}/\${Repo}:${tag}`,
});
const SOURCES = { 'from-state': { fromState: true }, 'from-cfn-stack': { fromCfnStack: true } };

const base = (main: Record<string, unknown>) =>
  ({
    stackName: 'S',
    displayName: 'S',
    artifactId: 'S',
    region: undefined,
    dependencyNames: [],
    assetManifestPath: '/tmp/cdk.out/S.assets.json',
    template: {
      Resources: {
        Repo: { Type: 'AWS::ECR::Repository', Properties: {} },
        Role: { Type: 'AWS::IAM::Role', Properties: {} },
        ...main,
      },
    },
  }) as never;
/** A record in `region` holding the repository (its side's STS fails). */
const recordProvider = (region: string) => ({
  label: 'state',
  load: vi.fn(async () => ({
    region,
    outputs: {},
    resources: { Repo: { physicalId: 'deployed-repo', resourceType: 'AWS::ECR::Repository', properties: {}, attributes: {}, dependencies: [] } },
  })),
  buildCrossStackResolver: vi.fn(async () => undefined),
  dispose: vi.fn(),
});
/** A China record holding the repository (its side's STS fails). */
const chinaProvider = () => recordProvider('cn-north-1');
const task = (images: unknown[], extra: Record<string, unknown> = {}) => ({
  Type: 'AWS::ECS::TaskDefinition',
  Properties: { ContainerDefinitions: images.map((Image, i) => ({ Name: `c${i}`, Image })), ...extra },
});

async function runTask(
  image: unknown,
  opts: object,
  make: () => unknown = chinaProvider,
  siblings: unknown[] = [],
  others: unknown[] = []
): Promise<string> {
  mocks.stsCalls = [];
  const s = base({ Task: task([image, ...siblings]), ...(others.length > 0 && { Other: task(others) }) });
  const { context } = await buildEcsImageResolutionContext(s, make() as never, { ...opts, region: 'us-east-1' } as never, 'Task');
  const img = resolveEcsTaskTarget('Task', [s], context).containers[0]!.image as { kind: string; uri?: string };
  return `${img.kind} ${img.uri ?? ''}`;
}

async function agent(image: unknown, opts: object, make: () => unknown = chinaProvider): Promise<string> {
  mocks.lookedUp = [];
  const s = base({
    Agent: { Type: 'AWS::BedrockAgentCore::Runtime', Properties: { AgentRuntimeArtifact: { ContainerConfiguration: { ContainerUri: image } } } },
  });
  const options = { ...opts, region: 'us-east-1', output: 'cdk.out', build: true } as never;
  const { context } = await buildAgentCoreImageContext(s, make() as never, options);
  const wrapper = (await import(
    '../../../src/cli/commands/local-invoke-agentcore/' + 'image-pseudo.js'
  ).catch(() => undefined)) as { resolveAgentCoreTargetWithImageContext?: typeof resolveAgentCoreTarget } | undefined;
  const resolve = wrapper?.resolveAgentCoreTargetWithImageContext ?? resolveAgentCoreTarget;
  try {
    const resolved = resolve('Agent', [s], context as never);
    const built = resolved.containerUri?.endsWith(':abc123')
      ? await resolveAgentCoreImage(resolved, options, '/tmp/cdk.out', 'linux/arm64')
      : '';
    return `${resolved.containerUri ?? ''} ${built}`.trim();
  } catch {
    return 'refused';
  }
}

/** The four needs fields main computed over every task, for a run of `Task`. */
function needsFields(other: Record<string, unknown>): string {
  const s = base({ Task: task(['public.ecr.aws/x/y:1']), Other: other });
  const n = detectEcsImageResolutionNeeds(s, 'Task') as unknown as Record<string, boolean>;
  return ['needsAssetRepoMarker', 'needsEnvOrSecretSubstitution', 'needsCrossStackResolver', 'needsTaskRoleState']
    .map((k) => `${k}=${n[k]}`)
    .join(' ');
}

beforeEach(() => {
  mocks.failRegions = ['cn-north-1'];
  mocks.buildContainerImage.mockReset();
  mocks.buildContainerImage.mockResolvedValue('cdkd-local-image');
  mocks.markerReads = 0;
});

const CASES: Array<readonly [string, () => Promise<string> | string]> = [
  ...Object.entries(SOURCES).flatMap(([source, opts]) => [
    [`run-task | Sub | ${source}`, () => runTask(PSEUDO_SUB('v2'), opts)] as const,
    [`run-task | Join | ${source}`, () => runTask(REPO_JOIN, opts)] as const,
    [`invoke-agentcore | Sub | ${source}`, () => agent(PSEUDO_SUB('v2'), opts)] as const,
    [`invoke-agentcore | Join | ${source}`, () => agent(REPO_JOIN, opts)] as const,
    [`invoke-agentcore | Sub matching a local asset | ${source}`, () => agent(PSEUDO_SUB('abc123'), opts)] as const,
  ]),
  // The record's region (eu-west-1) fails; the run's own region (us-east-1),
  // same partition, is still asked, as main asked it.
  ...Object.entries(SOURCES).flatMap(([source, opts]) => {
    const euFails = () => {
      mocks.failRegions = ['eu-west-1'];
      return recordProvider('eu-west-1');
    };
    return [
      [`eu record fails | run-task | Sub | ${source}`, () => runTask(PSEUDO_SUB('v2'), opts, euFails)] as const,
      [`eu record fails | run-task | Join | ${source}`, () => runTask(REPO_JOIN, opts, euFails)] as const,
      [`eu record fails | invoke-agentcore | Sub | ${source}`, () => agent(PSEUDO_SUB('v2'), opts, euFails)] as const,
      [`eu record fails | invoke-agentcore | Join | ${source}`, () => agent(REPO_JOIN, opts, euFails)] as const,
      [`eu record fails | invoke-agentcore | Sub matching a local asset | ${source}`, () => agent(PSEUDO_SUB('abc123'), opts, euFails)] as const,
    ];
  }),
  // A China record fails; main built the run's own set because ANOTHER image
  // of the stack (same task or another) asked for a pseudo parameter.
  ...Object.entries(SOURCES).flatMap(([source, opts]) => {
    const nested = { 'Fn::Join': ['', [{ 'Fn::Sub': '${AWS::AccountId}.dkr.ecr.us-east-1.amazonaws.com/' }, { Ref: 'Repo' }]] };
    const getAtt = { 'Fn::GetAtt': ['Repo', 'RepositoryUri'] };
    const regionSub = { 'Fn::Sub': '123456789012.dkr.ecr.${AWS::Region}.amazonaws.com/b:1' };
    return [
      [`china record | nested-Sub Join, same task Region Sub | ${source}`, () => runTask(nested, opts, chinaProvider, [regionSub])] as const,
      [`china record | nested-Sub Join, other task Region Sub | ${source}`, () => runTask(nested, opts, chinaProvider, [], [regionSub])] as const,
      [`china record | RepositoryUri GetAtt, same task Region Sub | ${source}`, () => runTask(getAtt, opts, chinaProvider, [regionSub])] as const,
      [`china record | RepositoryUri GetAtt, other task Region Sub | ${source}`, () => runTask(getAtt, opts, chinaProvider, [], [regionSub])] as const,
    ];
  }),
  ['needs | another task: a non-asset ECR image', () => needsFields(task(['123456789012.dkr.ecr.us-east-1.amazonaws.com/team-app:1']))],
  ['needs | another task: an intrinsic env value', () => needsFields({ ...task([]), Properties: { ContainerDefinitions: [{ Name: 'o', Image: 'public.ecr.aws/x/y:1', Environment: [{ Name: 'R', Value: { Ref: 'AWS::Region' } }] }] } })],
  ['needs | another task: an ImportValue env value', () => needsFields({ ...task([]), Properties: { ContainerDefinitions: [{ Name: 'o', Image: 'public.ecr.aws/x/y:1', Environment: [{ Name: 'X', Value: { 'Fn::ImportValue': 'Shared' } }] }] } })],
  ['needs | another task: a same-stack task role', () => needsFields(task(['public.ecr.aws/x/y:1'], { TaskRoleArn: { 'Fn::GetAtt': ['Role', 'Arn'] } }))],
  [
    'run-task | a plain-string ${Repo.RepositoryUri} image builds no attribute (beside an account Sub and a repository GetAtt)',
    async () => {
      const s = base({
        Task: task([
          '${Repo.RepositoryUri}:v1',
          { 'Fn::Sub': '${AWS::AccountId}.dkr.ecr.us-east-1.amazonaws.com/x:1' },
          { 'Fn::GetAtt': ['Repo', 'RepositoryUri'] },
        ]),
      });
      const provider = { ...chinaProvider(), load: vi.fn(async () => ({ ...(await chinaProvider().load()), region: 'us-east-1' })) };
      const { context } = await buildEcsImageResolutionContext(s, provider as never, { fromCfnStack: true, region: 'us-east-1' } as never, 'Task');
      // The plain-string and account images only: the one-key GetAtt beside
      // them is built from its record by the PR, strictly better than main.
      return resolveEcsTaskTarget('Task', [s], context)
        .containers.slice(0, 2)
        .map((c) => (c.image as { kind: string }).kind)
        .join(' | ');
    },
  ],
  [
    'run-task --from-state | custom-asset Join beside another task with a non-asset ECR image',
    async () => {
      const image = { 'Fn::Join': ['', ['123456789012.dkr.ecr.', { Ref: 'AWS::Region' }, '.amazonaws.com/my-assets:abc']] };
      const s = base({ Task: task([image]), Other: task(['123456789012.dkr.ecr.us-east-1.amazonaws.com/team-app:1']) });
      const { context } = await buildEcsImageResolutionContext(s, chinaProvider() as never, { fromState: true, region: 'us-east-1' } as never, 'Task');
      const img = resolveEcsTaskTarget('Task', [s], context).containers[0]!.image as { kind: string };
      return `${img.kind} markerReads=${mocks.markerReads}`;
    },
  ],
];

describe('outcomes where the PR cannot do strictly better are main\'s (go-to-k/cdkd#8440)', () => {
  it.each(CASES)('%s', async (name, run) => {
    expect(await run()).toBe(MAIN[name]);
  });
});

/** origin/main's outcomes at 0c3d76080 (see the header). */
const MAIN: Record<string, string> = {
  "run-task | Sub | from-state": "ecr 111111111111.dkr.ecr.us-east-1.amazonaws.com/deployed-repo:v2",
  "run-task | Join | from-state": "ecr 111111111111.dkr.ecr.us-east-1.amazonaws.com/deployed-repo:latest",
  "invoke-agentcore | Sub | from-state": "111111111111.dkr.ecr.us-east-1.amazonaws.com/deployed-repo:v2",
  "invoke-agentcore | Join | from-state": "111111111111.dkr.ecr.us-east-1.amazonaws.com/deployed-repo:latest",
  "invoke-agentcore | Sub matching a local asset | from-state": "111111111111.dkr.ecr.us-east-1.amazonaws.com/deployed-repo:abc123 cdkd-local-image",
  "run-task | Sub | from-cfn-stack": "ecr 111111111111.dkr.ecr.us-east-1.amazonaws.com/deployed-repo:v2",
  "run-task | Join | from-cfn-stack": "ecr 111111111111.dkr.ecr.us-east-1.amazonaws.com/deployed-repo:latest",
  "invoke-agentcore | Sub | from-cfn-stack": "111111111111.dkr.ecr.us-east-1.amazonaws.com/deployed-repo:v2",
  "invoke-agentcore | Join | from-cfn-stack": "111111111111.dkr.ecr.us-east-1.amazonaws.com/deployed-repo:latest",
  "invoke-agentcore | Sub matching a local asset | from-cfn-stack": "111111111111.dkr.ecr.us-east-1.amazonaws.com/deployed-repo:abc123 cdkd-local-image",
  "eu record fails | run-task | Sub | from-state": "ecr 111111111111.dkr.ecr.us-east-1.amazonaws.com/deployed-repo:v2",
  "eu record fails | run-task | Join | from-state": "ecr 111111111111.dkr.ecr.us-east-1.amazonaws.com/deployed-repo:latest",
  "eu record fails | invoke-agentcore | Sub | from-state": "111111111111.dkr.ecr.us-east-1.amazonaws.com/deployed-repo:v2",
  "eu record fails | invoke-agentcore | Join | from-state": "111111111111.dkr.ecr.us-east-1.amazonaws.com/deployed-repo:latest",
  "eu record fails | invoke-agentcore | Sub matching a local asset | from-state": "111111111111.dkr.ecr.us-east-1.amazonaws.com/deployed-repo:abc123 cdkd-local-image",
  "eu record fails | run-task | Sub | from-cfn-stack": "ecr 111111111111.dkr.ecr.us-east-1.amazonaws.com/deployed-repo:v2",
  "eu record fails | run-task | Join | from-cfn-stack": "ecr 111111111111.dkr.ecr.us-east-1.amazonaws.com/deployed-repo:latest",
  "eu record fails | invoke-agentcore | Sub | from-cfn-stack": "111111111111.dkr.ecr.us-east-1.amazonaws.com/deployed-repo:v2",
  "eu record fails | invoke-agentcore | Join | from-cfn-stack": "111111111111.dkr.ecr.us-east-1.amazonaws.com/deployed-repo:latest",
  "eu record fails | invoke-agentcore | Sub matching a local asset | from-cfn-stack": "111111111111.dkr.ecr.us-east-1.amazonaws.com/deployed-repo:abc123 cdkd-local-image",
  "china record | nested-Sub Join, same task Region Sub | from-state": "ecr 111111111111.dkr.ecr.us-east-1.amazonaws.com/deployed-repo",
  "china record | nested-Sub Join, other task Region Sub | from-state": "ecr 111111111111.dkr.ecr.us-east-1.amazonaws.com/deployed-repo",
  "china record | RepositoryUri GetAtt, same task Region Sub | from-state": "same-stack-ecr ",
  "china record | RepositoryUri GetAtt, other task Region Sub | from-state": "same-stack-ecr ",
  "china record | nested-Sub Join, same task Region Sub | from-cfn-stack": "ecr 111111111111.dkr.ecr.us-east-1.amazonaws.com/deployed-repo",
  "china record | nested-Sub Join, other task Region Sub | from-cfn-stack": "ecr 111111111111.dkr.ecr.us-east-1.amazonaws.com/deployed-repo",
  "china record | RepositoryUri GetAtt, same task Region Sub | from-cfn-stack": "same-stack-ecr ",
  "china record | RepositoryUri GetAtt, other task Region Sub | from-cfn-stack": "same-stack-ecr ",
  "needs | another task: a non-asset ECR image": "needsAssetRepoMarker=true needsEnvOrSecretSubstitution=false needsCrossStackResolver=false needsTaskRoleState=false",
  "needs | another task: an intrinsic env value": "needsAssetRepoMarker=false needsEnvOrSecretSubstitution=true needsCrossStackResolver=false needsTaskRoleState=false",
  "needs | another task: an ImportValue env value": "needsAssetRepoMarker=false needsEnvOrSecretSubstitution=true needsCrossStackResolver=true needsTaskRoleState=false",
  "needs | another task: a same-stack task role": "needsAssetRepoMarker=false needsEnvOrSecretSubstitution=false needsCrossStackResolver=false needsTaskRoleState=true",
  "run-task | a plain-string ${Repo.RepositoryUri} image builds no attribute (beside an account Sub and a repository GetAtt)": "same-stack-ecr | ecr",
  "run-task --from-state | custom-asset Join beside another task with a non-asset ECR image": "cdk-asset markerReads=1",
};
