/**
 * go-to-k/cdkd#8440: a MULTI-KEY image object (several of `Fn::GetAtt` /
 * `Fn::Join` / `Fn::Sub`, or one beside another key) is invalid
 * CloudFormation CDK never synthesizes. It engages none of the PR's
 * repository-record machinery and resolves exactly as before the PR: each
 * shape's outcome (kind, URI, STS calls) is the one origin/main produced.
 *
 * The {@link MAIN} table is that record: this file's cases were run on an
 * origin/main extract at 0c3d76080 (cdk-local 0.174.0 from its lockfile), each
 * outcome string captured, and pasted here unchanged.
 */
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

const sts = vi.hoisted(() => ({ calls: 0 }));
vi.mock('cdk-local/internal', async (o) => ({
  ...(await o<object>()),
  takeAwsEmulatorStateSourceHint: () => undefined,
}));
vi.mock('@aws-sdk/client-sts', () => ({
  STSClient: vi.fn(() => ({
    send: async () => {
      sts.calls += 1;
      return { Account: '111111111111' };
    },
    destroy: () => undefined,
  })),
  GetCallerIdentityCommand: vi.fn((i: unknown) => ({ input: i })),
}));
vi.mock('../../../src/cli/commands/local-state-loader.js', async (o) => ({
  ...(await o<object>()),
  loadBootstrapContainerRepo: async () => undefined,
}));

import { buildEcsImageResolutionContext } from '../../../src/cli/commands/local-run-task/image-context.js';
import { resolveEcsTaskTarget } from '../../../src/local/ecs-task-resolver.js';
import { buildAgentCoreImageContext } from '../../../src/cli/commands/local-invoke-agentcore/image.js';
import { resolveAgentCoreTarget } from '../../../src/local/agentcore-resolver.js';

const ACCOUNT_SUB = '${AWS::AccountId}.dkr.ecr.us-east-1.amazonaws.com/x:1';
const arnPart = (i: number) => ({ 'Fn::Select': [i, { 'Fn::Split': [':', { 'Fn::GetAtt': ['Repo', 'Arn'] }] }] });
const REPO_JOIN = {
  'Fn::Join': ['', [arnPart(4), '.dkr.ecr.', arnPart(3), '.', { Ref: 'AWS::URLSuffix' }, '/', { Ref: 'Repo' }, ':latest']],
};
const IF_JOIN = { 'Fn::Join': ['', [{ 'Fn::If': ['Cond', 'a', 'b'] }]] };

/** Every multi-key shape reviewed in rounds 8-11. */
const SHAPES: Record<string, unknown> = {
  'Sub beside a non-intrinsic key': { 'Fn::Sub': ACCOUNT_SUB, Note: 'x' },
  'Join beside a non-intrinsic key': { 'Fn::Join': ['', [{ Ref: 'AWS::AccountId' }, '.dkr.ecr.us-east-1.amazonaws.com/x:1']], Note: 'x' },
  'non-repository GetAtt beside an account Sub': { 'Fn::GetAtt': ['Bucket', 'Arn'], 'Fn::Sub': ACCOUNT_SUB },
  'non-repository GetAtt beside an account Join': { 'Fn::GetAtt': ['Bucket', 'Arn'], 'Fn::Join': ['', [{ Ref: 'AWS::AccountId' }, '.dkr.ecr.us-east-1.amazonaws.com/x:1']] },
  'account Sub beside a repository Join': { 'Fn::Sub': ACCOUNT_SUB, ...REPO_JOIN },
  'repository GetAtt beside an external Sub': { 'Fn::GetAtt': ['Repo', 'RepositoryUri'], 'Fn::Sub': 'public.ecr.aws/x/y:1' },
  'literal Join beside a ${Repo.RepositoryUri} Sub': { 'Fn::Join': ['', ['public.ecr.aws/x/y:1']], 'Fn::Sub': '${Repo.RepositoryUri}:v1' },
  'region + Ref Repo Join beside an external Sub': { 'Fn::Join': ['', ['123456789012.dkr.ecr.', { Ref: 'AWS::Region' }, '.amazonaws.com/', { Ref: 'Repo' }]], 'Fn::Sub': 'public.ecr.aws/x/y:1' },
  'pseudo + ${Repo} Sub beside a literal Join': { 'Fn::Sub': '${AWS::AccountId}.dkr.ecr.${AWS::Region}.${AWS::URLSuffix}/${Repo}:v2', 'Fn::Join': ['', ['public.ecr.aws/x/y:1']] },
  '${Repo.RepositoryUri} Sub beside a non-repository GetAtt': { 'Fn::GetAtt': ['Bucket', 'Arn'], 'Fn::Sub': '${Repo.RepositoryUri}:v1' },
  'repository GetAtt beside a literal Join': { 'Fn::GetAtt': ['Repo', 'RepositoryUri'], 'Fn::Join': ['', ['public.ecr.aws/x/y:1']] },
  'empty Sub beside a repository Join': { 'Fn::Sub': '', ...REPO_JOIN },
  'non-string Sub beside a repository Join': { 'Fn::Sub': 42, ...REPO_JOIN },
  'not-applicable Join beside an account Sub': { ...IF_JOIN, 'Fn::Sub': ACCOUNT_SUB },
  'not-applicable Join beside a ${Repo} Sub': { ...IF_JOIN, 'Fn::Sub': 'public.ecr.aws/org/${Repo}:1' },
  'Join holding Ref Repo beside an account Sub': { 'Fn::Join': ['', [{ 'Fn::If': ['Cond', 'a', 'b'] }, { Ref: 'Repo' }]], 'Fn::Sub': ACCOUNT_SUB },
  'null-element Join beside an account Sub': { 'Fn::Join': ['', [null]], 'Fn::Sub': ACCOUNT_SUB },
  'region Join beside a ${Repo} Sub': { 'Fn::Join': ['', ['123456789012.dkr.ecr.', { Ref: 'AWS::Region' }, '.amazonaws.com/x:1']], 'Fn::Sub': 'public.ecr.aws/org/${Repo}:1' },
  'unrecorded ${Repo} Join beside an external Sub': { 'Fn::Join': ['', ['public.ecr.aws/org/', { Ref: 'Repo2' }, ':1']], 'Fn::Sub': 'public.ecr.aws/x/y:1' },
  'unrecorded GetAtt Repo.Arn beside a not-applicable Join': { 'Fn::GetAtt': ['Repo2', 'Arn'], ...IF_JOIN },
  'non-string delimiter Join beside an account Sub': { 'Fn::Join': [1, ['a']], 'Fn::Sub': ACCOUNT_SUB },
  // True `${Repo}` placeholders inside an Fn::Sub string.
  'nested ${Repo} Sub Join beside a key': { 'Fn::Join': ['', [{ 'Fn::Sub': 'public.ecr.aws/org/${Repo}' }, ':1']], Note: 'x' },
  'nested unrecorded ${Repo2} Sub Join beside an external Sub': {
    'Fn::Join': ['', [{ 'Fn::Sub': 'public.ecr.aws/org/${Repo2}' }, ':1']],
    'Fn::Sub': 'public.ecr.aws/x/y:1',
  },
  'unrecorded ${Repo2} Sub beside a key': { 'Fn::Sub': 'public.ecr.aws/org/${Repo2}:1', Note: 'x' },
  // Shapes where the PR's record-built attribute WOULD change the outcome.
  'record-built Sub attribute beside a key': { 'Fn::Sub': '${Repo.RepositoryUri}:${AWS::AccountId}', Note: 'x' },
  'record-built nested Sub attribute in a Join beside a key': {
    'Fn::Join': ['', [{ 'Fn::Sub': '${Repo.RepositoryUri}' }, '-', { Ref: 'Repo' }, '-', { Ref: 'AWS::AccountId' }]],
    Note: 'x',
  },
  'repository GetAtt beside an account Join': { 'Fn::GetAtt': ['Repo', 'RepositoryUri'], 'Fn::Join': ['', [{ Ref: 'AWS::AccountId' }]] },
};

const resources = (main: Record<string, unknown>) => ({
  Repo: { Type: 'AWS::ECR::Repository', Properties: {} },
  Repo2: { Type: 'AWS::ECR::Repository', Properties: {} },
  Bucket: { Type: 'AWS::S3::Bucket' },
  ...main,
});
const stack = (main: Record<string, unknown>) =>
  ({ stackName: 'S', displayName: 'S', artifactId: 'S', region: undefined, dependencyNames: [], template: { Resources: resources(main) } }) as never;
const provider = () => ({
  label: 'state',
  load: vi.fn(async () => ({
    region: 'us-east-1',
    outputs: {},
    resources: { Repo: { physicalId: 'deployed-repo', resourceType: 'AWS::ECR::Repository', properties: {}, attributes: {}, dependencies: [] } },
  })),
  buildCrossStackResolver: vi.fn(async () => undefined),
  dispose: vi.fn(),
});
const SOURCES = { 'from-state': { fromState: true }, 'from-cfn-stack': { fromCfnStack: true } };

async function runTask(
  image: unknown,
  opts: object,
  siblings: unknown[] = [],
  /** Other task definitions in the stack, and which task is run. */
  stackTasks: { others?: Record<string, unknown[]>; target?: string } = {}
): Promise<string> {
  sts.calls = 0;
  const task = (imgs: unknown[]) => ({
    Type: 'AWS::ECS::TaskDefinition',
    Properties: { ContainerDefinitions: imgs.map((Image, i) => ({ Name: `c${i}`, Image })) },
  });
  const others = Object.fromEntries(
    Object.entries(stackTasks.others ?? {}).map(([lid, imgs]) => [lid, task(imgs)])
  );
  const s = stack({ Task: task([image, ...siblings]), ...others });
  const target = stackTasks.target ?? 'Task';
  const { context } = await buildEcsImageResolutionContext(s, provider() as never, { ...opts, region: 'us-east-1' } as never, target);
  const images = resolveEcsTaskTarget(target, [s], context).containers.map(
    (c) => c.image as { kind: string; uri?: string }
  );
  return `${images.map((img) => `${img.kind} ${img.uri ?? ''}`).join(' | ')} sts=${sts.calls}`;
}

/**
 * invoke-agentcore only: a one-key Sub naming an UNRECORDED repository beside
 * pseudo parameters keeps main's own pseudo set (its asset lookup sees the
 * account and region). run-task refuses it on both heads; this PR skips the
 * STS call main made for that refusal, so it is not pinned here.
 */
const AGENTCORE_SHAPES: Record<string, unknown> = {
  'one-key pseudo + unrecorded ${Repo2} Sub': {
    'Fn::Sub': '${AWS::AccountId}.dkr.ecr.${AWS::Region}.${AWS::URLSuffix}/${Repo2}:abc123',
  },
};

const REGION_ONLY = { 'Fn::Sub': '123456789012.dkr.ecr.${AWS::Region}.amazonaws.com/b:1' };
/** Multi-container run-task shapes: a multi-key image beside other containers. */
const TASKS: Record<string, unknown[]> = {
  'unrecorded GetAtt Repo2.Arn + account Join, beside a Region-only Sub': [
    { 'Fn::GetAtt': ['Repo2', 'Arn'], 'Fn::Join': ['', [{ Ref: 'AWS::AccountId' }, '.dkr.ecr.us-east-1.amazonaws.com/x:1']] },
    REGION_ONLY,
  ],
  'account Sub beside a key, beside a Region-only Sub': [{ 'Fn::Sub': ACCOUNT_SUB, Note: 'x' }, REGION_ONLY],
  'two multi-key images': [
    { 'Fn::Sub': 'public.ecr.aws/org/${Repo}:1', Note: 'x' },
    { 'Fn::GetAtt': ['Bucket', 'Arn'], 'Fn::Sub': ACCOUNT_SUB },
  ],
  'unrecorded GetAtt Repo2.Arn + account Join, beside a ${Repo} + Region Sub': [
    { 'Fn::GetAtt': ['Repo2', 'Arn'], 'Fn::Join': ['', [{ Ref: 'AWS::AccountId' }, '.dkr.ecr.us-east-1.amazonaws.com/x:1']] },
    { 'Fn::Sub': '123456789012.dkr.ecr.${AWS::Region}.amazonaws.com/${Repo}:1' },
  ],
  'unrecorded GetAtt Repo2.Arn + account Join, beside an ECR Join': [
    { 'Fn::GetAtt': ['Repo2', 'Arn'], 'Fn::Join': ['', [{ Ref: 'AWS::AccountId' }, '.dkr.ecr.us-east-1.amazonaws.com/x:1']] },
    REPO_JOIN,
  ],
  'plain-string account image, beside a Region-only Sub': [
    '${AWS::AccountId}.dkr.ecr.us-east-1.amazonaws.com/x:1',
    REGION_ONLY,
  ],
  'plain-string account image, beside an ECR Join': ['${AWS::AccountId}.dkr.ecr.us-east-1.amazonaws.com/x:1', REPO_JOIN],
  // A one-key sibling here is a literal: a one-key repository image resolves
  // by the PR's own rules, which this file does not pin.
  'multi-key image beside a literal image': [
    { 'Fn::GetAtt': ['Repo2', 'Arn'], 'Fn::Join': ['', [{ Ref: 'AWS::AccountId' }, '.dkr.ecr.us-east-1.amazonaws.com/x:1']] },
    'public.ecr.aws/x/y:1',
  ],
};

async function agent(image: unknown, opts: object): Promise<string> {
  sts.calls = 0;
  const s = stack({ Agent: { Type: 'AWS::BedrockAgentCore::Runtime', Properties: { AgentRuntimeArtifact: { ContainerConfiguration: { ContainerUri: image } } } } });
  const { context } = await buildAgentCoreImageContext(s, provider() as never, { ...opts, region: 'us-east-1' } as never);
  // The command's own call site on the PR head; the plain resolver on main.
  const wrapper = (await import(
    '../../../src/cli/commands/local-invoke-agentcore/' + 'image-pseudo.js'
  ).catch(() => undefined)) as { resolveAgentCoreTargetWithImageContext?: typeof resolveAgentCoreTarget } | undefined;
  const resolve = wrapper?.resolveAgentCoreTargetWithImageContext ?? resolveAgentCoreTarget;
  try {
    return `${resolve('Agent', [s], context as never).containerUri ?? ''} sts=${sts.calls}`;
  } catch (e) {
    return `refused sts=${sts.calls}`;
  }
}

afterEach(() => {
  sts.calls = 0;
});

const MULTI_KEY_ACCOUNT_JOIN = {
  'Fn::GetAtt': ['Repo2', 'Arn'],
  'Fn::Join': ['', [{ Ref: 'AWS::AccountId' }, '.dkr.ecr.us-east-1.amazonaws.com/x:1']],
};
/** Two-task stacks: [run task's images, the other task's images, which task is run]. */
const STACKS: Record<string, { run: unknown[]; other: unknown[]; target: string }> = {
  'multi-key image, another task with a Region-only Sub': {
    run: [MULTI_KEY_ACCOUNT_JOIN],
    other: [REGION_ONLY],
    target: 'Task',
  },
  'mixed stack, the multi-key task run': {
    run: [MULTI_KEY_ACCOUNT_JOIN],
    other: [{ 'Fn::GetAtt': ['Repo', 'RepositoryUri'] }],
    target: 'Task',
  },
  // A multi-key image in a task NOT run still makes the stack's needs main's.
  'run task: pseudo Sub; other task: multi-key account Join': {
    run: [{ 'Fn::Sub': '${AWS::AccountId}.dkr.ecr.${AWS::Region}.amazonaws.com/x:1' }],
    other: [MULTI_KEY_ACCOUNT_JOIN],
    target: 'Task',
  },
  'run task: ${Repo} Sub; other task: multi-key account Sub': {
    run: [{ 'Fn::Sub': 'public.ecr.aws/org/${Repo}:1' }],
    other: [{ 'Fn::Sub': ACCOUNT_SUB, Note: 'x' }],
    target: 'Task',
  },
  'run task: literal + Region Sub; other task: multi-key ${Repo} Sub': {
    run: ['public.ecr.aws/x/y:1', REGION_ONLY],
    other: [{ 'Fn::Sub': 'public.ecr.aws/org/${Repo}:1', Note: 'x' }],
    target: 'Task',
  },
  'run task: plain-string ${Repo}; other task: one-key ECR Sub': {
    run: ['public.ecr.aws/org/${Repo}:1'],
    other: [{ 'Fn::Sub': '${Repo.RepositoryUri}:1' }],
    target: 'Task',
  },
  'run task: plain-string ${Repo}; other task: one-key ECR Join': {
    run: ['public.ecr.aws/org/${Repo}:1'],
    other: [REPO_JOIN],
    target: 'Task',
  },
  'mixed stack, the one-key task run': {
    run: [MULTI_KEY_ACCOUNT_JOIN],
    other: ['public.ecr.aws/x/y:1'],
    target: 'Other',
  },
};

describe('a multi-key image object resolves as on origin/main (go-to-k/cdkd#8440)', () => {
  const CASES = [
    ...Object.entries(SHAPES).flatMap(([shape, image]) =>
      Object.entries(SOURCES).flatMap(([source, opts]) => [
        [`run-task | ${shape} | ${source}`, () => runTask(image, opts)] as const,
        [`invoke-agentcore | ${shape} | ${source}`, () => agent(image, opts)] as const,
      ])
    ),
    ...Object.entries(AGENTCORE_SHAPES).flatMap(([shape, image]) =>
      Object.entries(SOURCES).map(
        ([source, opts]) =>
          [`invoke-agentcore | ${shape} | ${source}`, () => agent(image, opts)] as const
      )
    ),
    ...Object.entries(TASKS).flatMap(([shape, [image, ...siblings]]) =>
      Object.entries(SOURCES).map(
        ([source, opts]) =>
          [`run-task task | ${shape} | ${source}`, () => runTask(image, opts, siblings)] as const
      )
    ),
    ...Object.entries(STACKS).flatMap(([shape, { run, other, target }]) =>
      Object.entries(SOURCES).map(
        ([source, opts]) =>
          [
            `run-task stack | ${shape} | ${source}`,
            () => runTask(run[0], opts, run.slice(1), { others: { Other: other }, target }),
          ] as const
      )
    ),
  ];
  it.each(CASES)('%s', async (name, run) => {
    expect(await run()).toBe(MAIN[name]);
  });
});

/** origin/main's outcomes at 0c3d76080 (see the header). */
const MAIN: Record<string, string> = {
  "run-task | Sub beside a non-intrinsic key | from-state": "ecr 111111111111.dkr.ecr.us-east-1.amazonaws.com/x:1 sts=1",
  "invoke-agentcore | Sub beside a non-intrinsic key | from-state": "111111111111.dkr.ecr.us-east-1.amazonaws.com/x:1 sts=1",
  "run-task | Sub beside a non-intrinsic key | from-cfn-stack": "ecr 111111111111.dkr.ecr.us-east-1.amazonaws.com/x:1 sts=1",
  "invoke-agentcore | Sub beside a non-intrinsic key | from-cfn-stack": "111111111111.dkr.ecr.us-east-1.amazonaws.com/x:1 sts=1",
  "run-task | Join beside a non-intrinsic key | from-state": "ecr 111111111111.dkr.ecr.us-east-1.amazonaws.com/x:1 sts=1",
  "invoke-agentcore | Join beside a non-intrinsic key | from-state": "111111111111.dkr.ecr.us-east-1.amazonaws.com/x:1 sts=1",
  "run-task | Join beside a non-intrinsic key | from-cfn-stack": "ecr 111111111111.dkr.ecr.us-east-1.amazonaws.com/x:1 sts=1",
  "invoke-agentcore | Join beside a non-intrinsic key | from-cfn-stack": "111111111111.dkr.ecr.us-east-1.amazonaws.com/x:1 sts=1",
  "run-task | non-repository GetAtt beside an account Sub | from-state": "ecr 111111111111.dkr.ecr.us-east-1.amazonaws.com/x:1 sts=1",
  "invoke-agentcore | non-repository GetAtt beside an account Sub | from-state": "111111111111.dkr.ecr.us-east-1.amazonaws.com/x:1 sts=1",
  "run-task | non-repository GetAtt beside an account Sub | from-cfn-stack": "ecr 111111111111.dkr.ecr.us-east-1.amazonaws.com/x:1 sts=1",
  "invoke-agentcore | non-repository GetAtt beside an account Sub | from-cfn-stack": "111111111111.dkr.ecr.us-east-1.amazonaws.com/x:1 sts=1",
  "run-task | non-repository GetAtt beside an account Join | from-state": "ecr 111111111111.dkr.ecr.us-east-1.amazonaws.com/x:1 sts=1",
  "invoke-agentcore | non-repository GetAtt beside an account Join | from-state": "111111111111.dkr.ecr.us-east-1.amazonaws.com/x:1 sts=1",
  "run-task | non-repository GetAtt beside an account Join | from-cfn-stack": "ecr 111111111111.dkr.ecr.us-east-1.amazonaws.com/x:1 sts=1",
  "invoke-agentcore | non-repository GetAtt beside an account Join | from-cfn-stack": "111111111111.dkr.ecr.us-east-1.amazonaws.com/x:1 sts=1",
  "run-task | account Sub beside a repository Join | from-state": "ecr 111111111111.dkr.ecr.us-east-1.amazonaws.com/deployed-repo:latest sts=1",
  "invoke-agentcore | account Sub beside a repository Join | from-state": "111111111111.dkr.ecr.us-east-1.amazonaws.com/x:1 sts=1",
  "run-task | account Sub beside a repository Join | from-cfn-stack": "ecr 111111111111.dkr.ecr.us-east-1.amazonaws.com/deployed-repo:latest sts=1",
  "invoke-agentcore | account Sub beside a repository Join | from-cfn-stack": "111111111111.dkr.ecr.us-east-1.amazonaws.com/x:1 sts=1",
  "run-task | repository GetAtt beside an external Sub | from-state": "same-stack-ecr  sts=0",
  "invoke-agentcore | repository GetAtt beside an external Sub | from-state": "public.ecr.aws/x/y:1 sts=1",
  "run-task | repository GetAtt beside an external Sub | from-cfn-stack": "same-stack-ecr  sts=0",
  "invoke-agentcore | repository GetAtt beside an external Sub | from-cfn-stack": "public.ecr.aws/x/y:1 sts=1",
  "run-task | literal Join beside a ${Repo.RepositoryUri} Sub | from-state": "public public.ecr.aws/x/y:1 sts=0",
  "invoke-agentcore | literal Join beside a ${Repo.RepositoryUri} Sub | from-state": "${Repo.RepositoryUri}:v1 sts=1",
  "run-task | literal Join beside a ${Repo.RepositoryUri} Sub | from-cfn-stack": "public public.ecr.aws/x/y:1 sts=0",
  "invoke-agentcore | literal Join beside a ${Repo.RepositoryUri} Sub | from-cfn-stack": "${Repo.RepositoryUri}:v1 sts=1",
  "run-task | region + Ref Repo Join beside an external Sub | from-state": "ecr 123456789012.dkr.ecr.us-east-1.amazonaws.com/deployed-repo sts=1",
  "invoke-agentcore | region + Ref Repo Join beside an external Sub | from-state": "public.ecr.aws/x/y:1 sts=1",
  "run-task | region + Ref Repo Join beside an external Sub | from-cfn-stack": "ecr 123456789012.dkr.ecr.us-east-1.amazonaws.com/deployed-repo sts=1",
  "invoke-agentcore | region + Ref Repo Join beside an external Sub | from-cfn-stack": "public.ecr.aws/x/y:1 sts=1",
  "run-task | pseudo + ${Repo} Sub beside a literal Join | from-state": "public public.ecr.aws/x/y:1 sts=1",
  "invoke-agentcore | pseudo + ${Repo} Sub beside a literal Join | from-state": "111111111111.dkr.ecr.us-east-1.amazonaws.com/deployed-repo:v2 sts=1",
  "run-task | pseudo + ${Repo} Sub beside a literal Join | from-cfn-stack": "public public.ecr.aws/x/y:1 sts=1",
  "invoke-agentcore | pseudo + ${Repo} Sub beside a literal Join | from-cfn-stack": "111111111111.dkr.ecr.us-east-1.amazonaws.com/deployed-repo:v2 sts=1",
  "run-task | ${Repo.RepositoryUri} Sub beside a non-repository GetAtt | from-state": "same-stack-ecr  sts=0",
  "invoke-agentcore | ${Repo.RepositoryUri} Sub beside a non-repository GetAtt | from-state": "${Repo.RepositoryUri}:v1 sts=1",
  "run-task | ${Repo.RepositoryUri} Sub beside a non-repository GetAtt | from-cfn-stack": "same-stack-ecr  sts=0",
  "invoke-agentcore | ${Repo.RepositoryUri} Sub beside a non-repository GetAtt | from-cfn-stack": "${Repo.RepositoryUri}:v1 sts=1",
  "run-task | repository GetAtt beside a literal Join | from-state": "same-stack-ecr  sts=0",
  "invoke-agentcore | repository GetAtt beside a literal Join | from-state": "public.ecr.aws/x/y:1 sts=1",
  "run-task | repository GetAtt beside a literal Join | from-cfn-stack": "same-stack-ecr  sts=0",
  "invoke-agentcore | repository GetAtt beside a literal Join | from-cfn-stack": "public.ecr.aws/x/y:1 sts=1",
  "run-task | empty Sub beside a repository Join | from-state": "ecr 111111111111.dkr.ecr.us-east-1.amazonaws.com/deployed-repo:latest sts=1",
  "invoke-agentcore | empty Sub beside a repository Join | from-state": "111111111111.dkr.ecr.us-east-1.amazonaws.com/deployed-repo:latest sts=1",
  "run-task | empty Sub beside a repository Join | from-cfn-stack": "ecr 111111111111.dkr.ecr.us-east-1.amazonaws.com/deployed-repo:latest sts=1",
  "invoke-agentcore | empty Sub beside a repository Join | from-cfn-stack": "111111111111.dkr.ecr.us-east-1.amazonaws.com/deployed-repo:latest sts=1",
  "run-task | non-string Sub beside a repository Join | from-state": "ecr 111111111111.dkr.ecr.us-east-1.amazonaws.com/deployed-repo:latest sts=1",
  "invoke-agentcore | non-string Sub beside a repository Join | from-state": "111111111111.dkr.ecr.us-east-1.amazonaws.com/deployed-repo:latest sts=1",
  "run-task | non-string Sub beside a repository Join | from-cfn-stack": "ecr 111111111111.dkr.ecr.us-east-1.amazonaws.com/deployed-repo:latest sts=1",
  "invoke-agentcore | non-string Sub beside a repository Join | from-cfn-stack": "111111111111.dkr.ecr.us-east-1.amazonaws.com/deployed-repo:latest sts=1",
  "run-task | not-applicable Join beside an account Sub | from-state": "ecr 111111111111.dkr.ecr.us-east-1.amazonaws.com/x:1 sts=1",
  "invoke-agentcore | not-applicable Join beside an account Sub | from-state": "111111111111.dkr.ecr.us-east-1.amazonaws.com/x:1 sts=1",
  "run-task | not-applicable Join beside an account Sub | from-cfn-stack": "ecr 111111111111.dkr.ecr.us-east-1.amazonaws.com/x:1 sts=1",
  "invoke-agentcore | not-applicable Join beside an account Sub | from-cfn-stack": "111111111111.dkr.ecr.us-east-1.amazonaws.com/x:1 sts=1",
  "run-task | not-applicable Join beside a ${Repo} Sub | from-state": "public public.ecr.aws/org/deployed-repo:1 sts=0",
  "invoke-agentcore | not-applicable Join beside a ${Repo} Sub | from-state": "public.ecr.aws/org/deployed-repo:1 sts=1",
  "run-task | not-applicable Join beside a ${Repo} Sub | from-cfn-stack": "public public.ecr.aws/org/deployed-repo:1 sts=0",
  "invoke-agentcore | not-applicable Join beside a ${Repo} Sub | from-cfn-stack": "public.ecr.aws/org/deployed-repo:1 sts=1",
  "run-task | Join holding Ref Repo beside an account Sub | from-state": "unresolved  sts=0",
  "invoke-agentcore | Join holding Ref Repo beside an account Sub | from-state": "111111111111.dkr.ecr.us-east-1.amazonaws.com/x:1 sts=1",
  "run-task | Join holding Ref Repo beside an account Sub | from-cfn-stack": "unresolved  sts=0",
  "invoke-agentcore | Join holding Ref Repo beside an account Sub | from-cfn-stack": "111111111111.dkr.ecr.us-east-1.amazonaws.com/x:1 sts=1",
  "run-task | null-element Join beside an account Sub | from-state": "ecr 111111111111.dkr.ecr.us-east-1.amazonaws.com/x:1 sts=1",
  "invoke-agentcore | null-element Join beside an account Sub | from-state": "111111111111.dkr.ecr.us-east-1.amazonaws.com/x:1 sts=1",
  "run-task | null-element Join beside an account Sub | from-cfn-stack": "ecr 111111111111.dkr.ecr.us-east-1.amazonaws.com/x:1 sts=1",
  "invoke-agentcore | null-element Join beside an account Sub | from-cfn-stack": "111111111111.dkr.ecr.us-east-1.amazonaws.com/x:1 sts=1",
  "run-task | region Join beside a ${Repo} Sub | from-state": "ecr 123456789012.dkr.ecr.us-east-1.amazonaws.com/x:1 sts=1",
  "invoke-agentcore | region Join beside a ${Repo} Sub | from-state": "public.ecr.aws/org/deployed-repo:1 sts=1",
  "run-task | region Join beside a ${Repo} Sub | from-cfn-stack": "ecr 123456789012.dkr.ecr.us-east-1.amazonaws.com/x:1 sts=1",
  "invoke-agentcore | region Join beside a ${Repo} Sub | from-cfn-stack": "public.ecr.aws/org/deployed-repo:1 sts=1",
  "run-task | unrecorded ${Repo} Join beside an external Sub | from-state": "same-stack-ecr  sts=0",
  "invoke-agentcore | unrecorded ${Repo} Join beside an external Sub | from-state": "public.ecr.aws/x/y:1 sts=1",
  "run-task | unrecorded ${Repo} Join beside an external Sub | from-cfn-stack": "same-stack-ecr  sts=0",
  "invoke-agentcore | unrecorded ${Repo} Join beside an external Sub | from-cfn-stack": "public.ecr.aws/x/y:1 sts=1",
  "run-task | unrecorded GetAtt Repo.Arn beside a not-applicable Join | from-state": "unresolved  sts=0",
  "invoke-agentcore | unrecorded GetAtt Repo.Arn beside a not-applicable Join | from-state": "refused sts=1",
  "run-task | unrecorded GetAtt Repo.Arn beside a not-applicable Join | from-cfn-stack": "unresolved  sts=0",
  "invoke-agentcore | unrecorded GetAtt Repo.Arn beside a not-applicable Join | from-cfn-stack": "refused sts=1",
  "run-task | non-string delimiter Join beside an account Sub | from-state": "unresolved  sts=1",
  "invoke-agentcore | non-string delimiter Join beside an account Sub | from-state": "111111111111.dkr.ecr.us-east-1.amazonaws.com/x:1 sts=1",
  "run-task | non-string delimiter Join beside an account Sub | from-cfn-stack": "unresolved  sts=1",
  "invoke-agentcore | non-string delimiter Join beside an account Sub | from-cfn-stack": "111111111111.dkr.ecr.us-east-1.amazonaws.com/x:1 sts=1",
  "run-task | nested ${Repo} Sub Join beside a key | from-state": "same-stack-ecr  sts=0",
  "invoke-agentcore | nested ${Repo} Sub Join beside a key | from-state": "public.ecr.aws/org/deployed-repo:1 sts=1",
  "run-task | nested ${Repo} Sub Join beside a key | from-cfn-stack": "same-stack-ecr  sts=0",
  "invoke-agentcore | nested ${Repo} Sub Join beside a key | from-cfn-stack": "public.ecr.aws/org/deployed-repo:1 sts=1",
  "run-task | nested unrecorded ${Repo2} Sub Join beside an external Sub | from-state": "public public.ecr.aws/x/y:1 sts=0",
  "invoke-agentcore | nested unrecorded ${Repo2} Sub Join beside an external Sub | from-state": "public.ecr.aws/x/y:1 sts=1",
  "run-task | nested unrecorded ${Repo2} Sub Join beside an external Sub | from-cfn-stack": "public public.ecr.aws/x/y:1 sts=0",
  "invoke-agentcore | nested unrecorded ${Repo2} Sub Join beside an external Sub | from-cfn-stack": "public.ecr.aws/x/y:1 sts=1",
  "run-task | unrecorded ${Repo2} Sub beside a key | from-state": "same-stack-ecr  sts=0",
  "invoke-agentcore | unrecorded ${Repo2} Sub beside a key | from-state": "public.ecr.aws/org/${Repo2}:1 sts=1",
  "run-task | unrecorded ${Repo2} Sub beside a key | from-cfn-stack": "same-stack-ecr  sts=0",
  "invoke-agentcore | unrecorded ${Repo2} Sub beside a key | from-cfn-stack": "public.ecr.aws/org/${Repo2}:1 sts=1",
  "invoke-agentcore | one-key pseudo + unrecorded ${Repo2} Sub | from-state": "111111111111.dkr.ecr.us-east-1.amazonaws.com/${Repo2}:abc123 sts=1",
  "invoke-agentcore | one-key pseudo + unrecorded ${Repo2} Sub | from-cfn-stack": "111111111111.dkr.ecr.us-east-1.amazonaws.com/${Repo2}:abc123 sts=1",
  "run-task | record-built Sub attribute beside a key | from-state": "same-stack-ecr  sts=1",
  "invoke-agentcore | record-built Sub attribute beside a key | from-state": "${Repo.RepositoryUri}:111111111111 sts=1",
  "run-task | record-built Sub attribute beside a key | from-cfn-stack": "same-stack-ecr  sts=1",
  "invoke-agentcore | record-built Sub attribute beside a key | from-cfn-stack": "${Repo.RepositoryUri}:111111111111 sts=1",
  "run-task | record-built nested Sub attribute in a Join beside a key | from-state": "unresolved  sts=1",
  "invoke-agentcore | record-built nested Sub attribute in a Join beside a key | from-state": "refused sts=1",
  "run-task | record-built nested Sub attribute in a Join beside a key | from-cfn-stack": "unresolved  sts=1",
  "invoke-agentcore | record-built nested Sub attribute in a Join beside a key | from-cfn-stack": "refused sts=1",
  "run-task | repository GetAtt beside an account Join | from-state": "same-stack-ecr  sts=0",
  "invoke-agentcore | repository GetAtt beside an account Join | from-state": "111111111111 sts=1",
  "run-task | repository GetAtt beside an account Join | from-cfn-stack": "same-stack-ecr  sts=0",
  "invoke-agentcore | repository GetAtt beside an account Join | from-cfn-stack": "111111111111 sts=1",
  "run-task task | unrecorded GetAtt Repo2.Arn + account Join, beside a Region-only Sub | from-state": "ecr 111111111111.dkr.ecr.us-east-1.amazonaws.com/x:1 | ecr 123456789012.dkr.ecr.us-east-1.amazonaws.com/b:1 sts=1",
  "run-task task | unrecorded GetAtt Repo2.Arn + account Join, beside a Region-only Sub | from-cfn-stack": "ecr 111111111111.dkr.ecr.us-east-1.amazonaws.com/x:1 | ecr 123456789012.dkr.ecr.us-east-1.amazonaws.com/b:1 sts=1",
  "run-task task | account Sub beside a key, beside a Region-only Sub | from-state": "ecr 111111111111.dkr.ecr.us-east-1.amazonaws.com/x:1 | ecr 123456789012.dkr.ecr.us-east-1.amazonaws.com/b:1 sts=1",
  "run-task task | account Sub beside a key, beside a Region-only Sub | from-cfn-stack": "ecr 111111111111.dkr.ecr.us-east-1.amazonaws.com/x:1 | ecr 123456789012.dkr.ecr.us-east-1.amazonaws.com/b:1 sts=1",
  "run-task task | two multi-key images | from-state": "public public.ecr.aws/org/deployed-repo:1 | ecr 111111111111.dkr.ecr.us-east-1.amazonaws.com/x:1 sts=1",
  "run-task task | two multi-key images | from-cfn-stack": "public public.ecr.aws/org/deployed-repo:1 | ecr 111111111111.dkr.ecr.us-east-1.amazonaws.com/x:1 sts=1",
  "run-task task | unrecorded GetAtt Repo2.Arn + account Join, beside a ${Repo} + Region Sub | from-state": "ecr 111111111111.dkr.ecr.us-east-1.amazonaws.com/x:1 | ecr 123456789012.dkr.ecr.us-east-1.amazonaws.com/deployed-repo:1 sts=1",
  "run-task task | unrecorded GetAtt Repo2.Arn + account Join, beside a ${Repo} + Region Sub | from-cfn-stack": "ecr 111111111111.dkr.ecr.us-east-1.amazonaws.com/x:1 | ecr 123456789012.dkr.ecr.us-east-1.amazonaws.com/deployed-repo:1 sts=1",
  "run-task task | unrecorded GetAtt Repo2.Arn + account Join, beside an ECR Join | from-state": "ecr 111111111111.dkr.ecr.us-east-1.amazonaws.com/x:1 | ecr 111111111111.dkr.ecr.us-east-1.amazonaws.com/deployed-repo:latest sts=1",
  "run-task task | unrecorded GetAtt Repo2.Arn + account Join, beside an ECR Join | from-cfn-stack": "ecr 111111111111.dkr.ecr.us-east-1.amazonaws.com/x:1 | ecr 111111111111.dkr.ecr.us-east-1.amazonaws.com/deployed-repo:latest sts=1",
  "run-task task | plain-string account image, beside a Region-only Sub | from-state": "ecr 111111111111.dkr.ecr.us-east-1.amazonaws.com/x:1 | ecr 123456789012.dkr.ecr.us-east-1.amazonaws.com/b:1 sts=1",
  "run-task task | plain-string account image, beside a Region-only Sub | from-cfn-stack": "ecr 111111111111.dkr.ecr.us-east-1.amazonaws.com/x:1 | ecr 123456789012.dkr.ecr.us-east-1.amazonaws.com/b:1 sts=1",
  "run-task task | plain-string account image, beside an ECR Join | from-state": "ecr 111111111111.dkr.ecr.us-east-1.amazonaws.com/x:1 | ecr 111111111111.dkr.ecr.us-east-1.amazonaws.com/deployed-repo:latest sts=1",
  "run-task task | plain-string account image, beside an ECR Join | from-cfn-stack": "ecr 111111111111.dkr.ecr.us-east-1.amazonaws.com/x:1 | ecr 111111111111.dkr.ecr.us-east-1.amazonaws.com/deployed-repo:latest sts=1",
  "run-task task | multi-key image beside a literal image | from-state": "unresolved  | public public.ecr.aws/x/y:1 sts=0",
  "run-task task | multi-key image beside a literal image | from-cfn-stack": "unresolved  | public public.ecr.aws/x/y:1 sts=0",
  "run-task stack | multi-key image, another task with a Region-only Sub | from-state": "ecr 111111111111.dkr.ecr.us-east-1.amazonaws.com/x:1 sts=1",
  "run-task stack | multi-key image, another task with a Region-only Sub | from-cfn-stack": "ecr 111111111111.dkr.ecr.us-east-1.amazonaws.com/x:1 sts=1",
  "run-task stack | mixed stack, the multi-key task run | from-state": "unresolved  sts=0",
  "run-task stack | mixed stack, the multi-key task run | from-cfn-stack": "unresolved  sts=0",
  "run-task stack | run task: pseudo Sub; other task: multi-key account Join | from-state": "ecr 111111111111.dkr.ecr.us-east-1.amazonaws.com/x:1 sts=1",
  "run-task stack | run task: pseudo Sub; other task: multi-key account Join | from-cfn-stack": "ecr 111111111111.dkr.ecr.us-east-1.amazonaws.com/x:1 sts=1",
  "run-task stack | run task: ${Repo} Sub; other task: multi-key account Sub | from-state": "public public.ecr.aws/org/deployed-repo:1 sts=1",
  "run-task stack | run task: ${Repo} Sub; other task: multi-key account Sub | from-cfn-stack": "public public.ecr.aws/org/deployed-repo:1 sts=1",
  "run-task stack | run task: literal + Region Sub; other task: multi-key ${Repo} Sub | from-state": "public public.ecr.aws/x/y:1 | ecr 123456789012.dkr.ecr.us-east-1.amazonaws.com/b:1 sts=1",
  "run-task stack | run task: literal + Region Sub; other task: multi-key ${Repo} Sub | from-cfn-stack": "public public.ecr.aws/x/y:1 | ecr 123456789012.dkr.ecr.us-east-1.amazonaws.com/b:1 sts=1",
  "run-task stack | run task: plain-string ${Repo}; other task: one-key ECR Sub | from-state": "public public.ecr.aws/org/deployed-repo:1 sts=0",
  "run-task stack | run task: plain-string ${Repo}; other task: one-key ECR Sub | from-cfn-stack": "public public.ecr.aws/org/deployed-repo:1 sts=0",
  "run-task stack | run task: plain-string ${Repo}; other task: one-key ECR Join | from-state": "public public.ecr.aws/org/deployed-repo:1 sts=1",
  "run-task stack | run task: plain-string ${Repo}; other task: one-key ECR Join | from-cfn-stack": "public public.ecr.aws/org/deployed-repo:1 sts=1",
  "run-task stack | mixed stack, the one-key task run | from-state": "public public.ecr.aws/x/y:1 sts=0",
  "run-task stack | mixed stack, the one-key task run | from-cfn-stack": "public public.ecr.aws/x/y:1 sts=0",
};
