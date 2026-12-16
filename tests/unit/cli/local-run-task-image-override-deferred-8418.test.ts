import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  setActiveWorkloadAwsWiring,
  setAwsEmulatorServiceRouting,
  type WorkloadAwsWiring,
} from 'cdk-local/internal';

/**
 * go-to-k/cdkd#8418: whether a container's ORIGINAL image resolves is decided by
 * whether `--image-override` replaces it, never by which state source was passed.
 * A state that lacks the same-stack repository's record left the
 * `fromEcrRepository` `Fn::Join` unresolvable, and the resolver THREW before the
 * override applied, although the same run without a state flag deferred the
 * failure to `assertEcsTaskImagesResolvable`.
 *
 * Generated over (image shape × state source × overridden or not), through the
 * real command, the real context builder (each source's state record) and the
 * real resolver, the mixed-mode per-container re-resolution included:
 *   - overridden → the task runs with the override's tag;
 *   - not overridden → the run refuses with the shape's own message before the
 *     runner starts anything, exactly as before the fix.
 * Mocked: synthesis, the state provider's load, STS (fails, so a pseudo
 * parameter stays unresolved), the AWS Emulator activation, `docker build` and
 * the runner.
 */
const h = vi.hoisted(() => ({
  runEcsTask: vi.fn(),
  runImageOverrideBuilds: vi.fn(),
  stsSend: vi.fn(),
  template: {} as Record<string, unknown>,
  provider: undefined as unknown,
  providerFn: undefined as (() => unknown) | undefined,
  wiring: undefined as unknown,
  routing: undefined as unknown,
}));

vi.mock('cdk-local/internal', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  runImageOverrideBuilds: h.runImageOverrideBuilds,
}));
vi.mock('@aws-sdk/client-sts', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  STSClient: vi.fn(() => ({ send: h.stsSend, destroy: vi.fn() })),
}));
vi.mock('../../../src/local/local-aws-wiring.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../src/local/local-aws-wiring.js')>();
  const cdkLocal = await import('cdk-local/internal');
  return {
    ...real,
    // The AWS Emulator copy / mixed-mode sources, without an emulator.
    activateLocalAwsAndRoleArn: vi.fn(async () => {
      cdkLocal.setActiveWorkloadAwsWiring(h.wiring as never);
      cdkLocal.setAwsEmulatorServiceRouting(h.routing as never);
    }),
  };
});
vi.mock('../../../src/local/docker-runner.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ensureDockerAvailable: vi.fn(async () => undefined),
}));
vi.mock('../../../src/local/docker-version.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolveHostGatewayExtraHosts: vi.fn(async () => []),
}));
vi.mock('../../../src/utils/role-arn.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  applyRoleArnIfSet: vi.fn(async () => undefined),
}));
vi.mock('../../../src/cli/config-loader.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolveApp: vi.fn(() => 'node app.js'),
}));
vi.mock('../../../src/synthesis/synthesizer.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  Synthesizer: vi.fn(() => ({
    synthesize: vi.fn(async () => ({
      stacks: [
        {
          stackName: 'S',
          displayName: 'S',
          artifactId: 'S',
          region: 'us-east-1',
          template: h.template,
          dependencyNames: [],
        },
      ],
    })),
  })),
}));
vi.mock('../../../src/cli/commands/local-state-source.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createLocalStateProvider: vi.fn(() => (h.providerFn ? h.providerFn() : h.provider)),
}));
vi.mock('../../../src/cli/commands/local-state-loader.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  loadBootstrapContainerRepo: vi.fn(async () => undefined),
}));
vi.mock('../../../src/local/ecs-task-runner.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createEcsRunState: vi.fn(() => ({ containers: [], entries: new Map() })),
  cleanupEcsRun: vi.fn(async () => undefined),
  runEcsTask: h.runEcsTask,
}));

const { createLocalRunTaskCommand, resolveRunTaskImageOverride } = await import(
  '../../../src/cli/commands/local-run-task.js'
);

const fromEcrRepositoryJoin = (repo: string): unknown => ({
  'Fn::Join': [
    '',
    [
      { 'Fn::Select': [4, { 'Fn::Split': [':', { 'Fn::GetAtt': [repo, 'Arn'] }] }] },
      '.dkr.ecr.',
      { 'Fn::Select': [3, { 'Fn::Split': [':', { 'Fn::GetAtt': [repo, 'Arn'] }] }] },
      '.',
      { Ref: 'AWS::URLSuffix' },
      '/',
      { Ref: repo },
      ':latest',
    ],
  ],
});

const SAME_STACK = /references same-stack ECR repository 'Repo'.*--image-override/s;
// A loaded state without the repository's record names that cause (go-to-k/cdk-local#1067).
const NO_RECORD =
  /references same-stack ECR repository 'Repo'.*The loaded stack state has no record of the repository.*--image-override/s;

/**
 * Each image shape the resolver can fail on, plus a resolvable control. `error`
 * is the refusal WITHOUT an override, by whether a state record was loaded
 * (it never carries the repository): the message each shape threw before the
 * fix, unchanged except where a loaded state lacks the repository's record.
 */
const SHAPES: Array<{
  name: string;
  image: unknown;
  error: { noState: RegExp | null; state: RegExp | null };
}> = [
  {
    name: 'fromEcrRepository Fn::Join',
    image: fromEcrRepositoryJoin('Repo'),
    error: { noState: SAME_STACK, state: NO_RECORD },
  },
  {
    name: 'Fn::Join with a non-string delimiter',
    image: { 'Fn::Join': [1, [{ Ref: 'Repo' }]] },
    error: { noState: /delimiter must be a string/, state: /delimiter must be a string/ },
  },
  {
    name: 'Fn::GetAtt RepositoryUri',
    image: { 'Fn::GetAtt': ['Repo', 'RepositoryUri'] },
    error: { noState: SAME_STACK, state: NO_RECORD },
  },
  {
    name: 'Fn::Sub over the repository',
    image: { 'Fn::Sub': '${Repo.RepositoryUri}:latest' },
    error: { noState: SAME_STACK, state: NO_RECORD },
  },
  {
    name: 'Fn::Sub over an unresolved pseudo parameter',
    image: { 'Fn::Sub': '${AWS::AccountId}.dkr.ecr.us-east-1.amazonaws.com/other:latest' },
    error: { noState: /references AWS pseudo parameters/, state: /references AWS pseudo parameters/ },
  },
  {
    name: 'Fn::Sub over a non-repository resource',
    image: { 'Fn::Sub': 'docker.io/${Bucket}:latest' },
    error: { noState: /unresolved \$\{\.\.\.\} placeholders/, state: /unresolved \$\{\.\.\.\} placeholders/ },
  },
  {
    name: 'unparseable Image',
    image: { 'Fn::If': ['Cond', 'a', 'b'] },
    error: { noState: /unparseable Image property/, state: /unparseable Image property/ },
  },
  {
    name: 'public image (control: resolves, never refused)',
    image: 'public.ecr.aws/docker/library/nginx:latest',
    error: { noState: null, state: null },
  },
];

const MIXED_ROUTING = {
  realServices: ['SSM'],
  override: { endpoint: 'https://127.0.0.1:9381' },
  // `app` excepts a service of its own, so mixed mode re-resolves it apart.
  envOverrides: { app: { AWS_ENDPOINT_URL_DYNAMODB: 'real-aws' } },
};
const WIRING_BASE = {
  mode: 'forward',
  env: {},
  scrubEnvKeys: [],
  mounts: [],
  loopbackPorts: [],
  probeHealth: true,
  dispose: () => {},
};
const MIXED_WIRING = {
  ...WIRING_BASE,
  mixed: {
    realServices: ['SSM'],
    emulatorCredentials: { accessKeyId: 'EMULATORKEY000000000', secretAccessKey: 'e' },
    emulatorEndpoint: { url: 'https://127.0.0.1:9381', hostname: '127.0.0.1', port: 9381, loopback: true },
    resignPort: 47297,
    resignEndpoint: 'https://127.0.0.1:47297',
    resignConfigHostPath: '/tmp/x/resign.json',
    emulatorClientOverride: { endpoint: 'https://127.0.0.1:9381' },
  },
} as WorkloadAwsWiring;

const record = (extra: Record<string, unknown> = {}) => ({
  region: 'us-east-1',
  outputs: {},
  // A deployed stack WITHOUT the repository: the reporter's shape.
  resources: { Param: { physicalId: 'p', resourceType: 'AWS::SSM::Parameter', properties: {} } },
  ...extra,
});

/** Every state source run-task accepts, as the command sees it. */
const SOURCES: Array<{
  name: string;
  flags: string[];
  provider?: () => unknown;
  /** One provider per `createLocalStateProvider` call, in call order. */
  providerFn?: () => () => unknown;
  wiring?: unknown;
  routing?: unknown;
}> = [
  { name: 'no state flag', flags: [] },
  { name: '--from-state', flags: ['--from-state'], provider: () => provider('--from-state', record()) },
  {
    name: '--from-cfn-stack',
    flags: ['--from-cfn-stack'],
    provider: () => provider('--from-cfn-stack', record()),
  },
  {
    name: 'AWS Emulator copy',
    flags: ['--from-cfn-stack'],
    provider: () => provider('--from-state', record()),
    wiring: WIRING_BASE,
  },
  {
    name: 'AWS Emulator mixed mode',
    flags: ['--from-cfn-stack'],
    provider: () => provider('--from-cfn-stack', record({ realSideLogicalIds: [] })),
    wiring: MIXED_WIRING,
    routing: MIXED_ROUTING,
  },
];

function provider(label: string, loaded: unknown): unknown {
  return {
    label,
    load: vi.fn(async () => loaded),
    buildCrossStackResolver: vi.fn(async () => undefined),
    resolveTemplateSsmParameters: vi.fn(async () => ({ values: {}, secureStringLogicalIds: [] })),
    dispose: vi.fn(),
  };
}

function templateFor(
  containers: Array<{ name: string; image: unknown; essential?: boolean; extra?: Record<string, unknown> }>,
  taskProps: Record<string, unknown> = {}
) {
  return {
    Parameters: {},
    Resources: {
      Repo: { Type: 'AWS::ECR::Repository' },
      Bucket: { Type: 'AWS::S3::Bucket' },
      Param: { Type: 'AWS::SSM::Parameter', Properties: { Type: 'String', Value: 'v' } },
      TD: {
        Type: 'AWS::ECS::TaskDefinition',
        Metadata: { 'aws:cdk:path': 'S/TD/Resource' },
        Properties: {
          Family: 'fam',
          ContainerDefinitions: containers.map((c) => ({
            Name: c.name,
            Image: c.image,
            Essential: c.essential ?? true,
            ...c.extra,
          })),
          ...taskProps,
        },
      },
    },
  };
}

let dir: string;
let dockerfile: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cdkd-8418-'));
  dockerfile = join(dir, 'Dockerfile');
  writeFileSync(dockerfile, 'FROM scratch\n');
  h.runEcsTask.mockReset();
  h.runEcsTask.mockResolvedValue({
    state: { network: { networkName: 'n' } },
    exitCode: 0,
    essentialContainerName: undefined,
  });
  h.stsSend.mockReset();
  h.stsSend.mockRejectedValue(new Error('no credentials'));
  h.runImageOverrideBuilds.mockReset();
  h.runImageOverrideBuilds.mockImplementation(
    async (overrides: Map<string, unknown>) =>
      new Map([...overrides.keys()].map((k) => [k, `cdkl-override-${k}:local`]))
  );
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  setActiveWorkloadAwsWiring(undefined);
  setAwsEmulatorServiceRouting(undefined);
});

/** Run the command; the refusal's text, or `undefined` when it did not refuse. */
async function run(
  source: (typeof SOURCES)[number],
  overridden: boolean,
  extra: string[] = []
): Promise<string | undefined> {
  h.provider = source.provider?.();
  h.providerFn = source.providerFn?.();
  h.wiring = source.wiring;
  h.routing = source.routing;
  const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const cmd = createLocalRunTaskCommand();
    cmd.exitOverride();
    await cmd.parseAsync(
      [
        'S/TD',
        '--no-interactive-overrides',
        '--region',
        'us-east-1',
        ...source.flags,
        ...(overridden ? ['--image-override', `S/TD=${dockerfile}`] : []),
        ...extra,
      ],
      { from: 'user' }
    );
    return exit.mock.calls.some((c) => c[0] === 1) ? errSpy.mock.calls.flat().join('\n') : undefined;
  } finally {
    exit.mockRestore();
    errSpy.mockRestore();
  }
}

const CASES = SHAPES.flatMap((shape) =>
  SOURCES.flatMap((source) =>
    [true, false].map((overridden) => ({ shape, source, overridden }))
  )
);

describe('run-task: an overridden container never needs its original image (go-to-k/cdkd#8418)', () => {
  it('covers every shape, source and override arm', () => {
    expect(SHAPES.filter((s) => s.error.state !== null)).toHaveLength(7);
    expect(SOURCES).toHaveLength(5);
    expect(CASES).toHaveLength(SHAPES.length * SOURCES.length * 2);
  });

  it.each(CASES.map((c) => [c.shape.name, c.source.name, c.overridden ? 'overridden' : 'not overridden', c] as const))(
    '%s / %s / %s',
    async (_s, _src, _o, { shape, source, overridden }) => {
      h.template = templateFor([{ name: 'app', image: shape.image }]);
      const refusal = await run(source, overridden);
      const expected = source.provider ? shape.error.state : shape.error.noState;
      if (overridden || expected === null) {
        expect(refusal).toBeUndefined();
        expect(h.runEcsTask).toHaveBeenCalledTimes(1);
        if (overridden) {
          const runOpts = h.runEcsTask.mock.calls[0]![1] as {
            imageOverrideByContainer?: Map<string, string>;
          };
          expect([...(runOpts.imageOverrideByContainer ?? new Map())]).toEqual([
            ['app', 'cdkl-override-S/TD:local'],
          ]);
        }
      } else {
        expect(refusal).toMatch(expected);
        expect(h.runEcsTask).not.toHaveBeenCalled();
        expect(h.runImageOverrideBuilds).not.toHaveBeenCalled();
      }
    }
  );

  it.each(SOURCES.map((s) => [s.name, s] as const))(
    '%s: an unresolvable sidecar the override does not cover still refuses the run',
    async (_n, source) => {
      h.template = templateFor([
        { name: 'app', image: fromEcrRepositoryJoin('Repo') },
        { name: 'sidecar', image: { 'Fn::If': ['Cond', 'a', 'b'] }, essential: false },
      ]);
      const refusal = await run(source, true);
      expect(refusal).toMatch(/Container 'sidecar' in task 'TD' has an unparseable Image property/);
      expect(refusal).not.toMatch(/Container 'app'/);
      expect(h.runEcsTask).not.toHaveBeenCalled();
      // Refused before the override's `docker build`.
      expect(h.runImageOverrideBuilds).not.toHaveBeenCalled();
    }
  );

  it('mixed mode: a container whose own record lacks the repository re-resolves without refusing', async () => {
    // The base record (every container's shared routing) carries the
    // repository; `app`'s own record, read for its own exceptions, does not.
    // The image comes from the base record, so the own record's gap must not
    // refuse the run.
    h.template = templateFor([{ name: 'app', image: fromEcrRepositoryJoin('Repo') }]);
    const base = record({
      realSideLogicalIds: [],
      resources: {
        Repo: {
          physicalId: 'repo',
          resourceType: 'AWS::ECR::Repository',
          properties: {},
          attributes: { Arn: 'arn:aws:ecr:us-east-1:123456789012:repository/repo' },
        },
      },
    });
    const own = record({ realSideLogicalIds: [] });
    const mixed = SOURCES.find((s) => s.name === 'AWS Emulator mixed mode')!;
    const loads: unknown[] = [];
    const refusal = await run(
      {
        ...mixed,
        providerFn: () => {
          let n = 0;
          return () => {
            const p = provider('--from-cfn-stack', n++ === 0 ? base : own) as { load: () => unknown };
            loads.push(p.load);
            return p;
          };
        },
      },
      false
    );
    expect(refusal).toBeUndefined();
    // The container's own record was read: the re-resolution ran.
    expect(loads.length).toBeGreaterThanOrEqual(2);
    expect(h.runEcsTask).toHaveBeenCalledTimes(1);
  });

  it('--strict-overrides keeps the image\'s own refusal when nothing covers it', async () => {
    const task = {
      stack: { stackName: 'S', region: 'us-east-1' },
      taskDefinitionLogicalId: 'TD',
      resource: { Type: 'AWS::ECS::TaskDefinition', Metadata: { 'aws:cdk:path': 'S/TD/Resource' } },
      family: 'fam',
      containers: [
        {
          name: 'app',
          essential: true,
          environment: {},
          image: { kind: 'unresolved', unresolvedReason: 'IMAGE-REASON-8418' },
        },
      ],
    };
    await expect(
      resolveRunTaskImageOverride({
        task: task as never,
        target: 'S/TD',
        options: { strictOverrides: true, interactiveOverrides: false },
      })
    ).rejects.toThrow('IMAGE-REASON-8418');
    expect(h.runImageOverrideBuilds).not.toHaveBeenCalled();
  });
});

/**
 * go-to-k/cdkd#8422: a run certain to be refused for an image is refused
 * before anything else is done for it. The `--image-override` selection (and
 * its image assertion) runs right after the task is resolved, so a sidecar no
 * override can cover refuses before the cross-stack reads, the
 * `--assume-task-role` STS call and the credentials file; and an unresolved
 * Command element no longer hides the image's own refusal.
 */
describe('run-task: the image is decided before any other work (go-to-k/cdkd#8422)', () => {
  const UNRESOLVABLE = SHAPES.filter((s) => s.error.state !== null);
  const SIDECAR_CASES = UNRESOLVABLE.flatMap((shape) => SOURCES.map((source) => ({ shape, source })));
  const ROLE = 'arn:aws:iam::123456789012:role/task-role-8422';
  const assumeRoleCalls = (): unknown[] =>
    h.stsSend.mock.calls.filter((c) => (c[0] as { input?: { RoleArn?: unknown } })?.input?.RoleArn !== undefined);

  it('covers every unresolvable shape on a sidecar, under every source', () => {
    expect(SIDECAR_CASES).toHaveLength(UNRESOLVABLE.length * SOURCES.length);
    expect(UNRESOLVABLE.length).toBeGreaterThanOrEqual(7);
  });

  const STS_EXCEPTED = { app: { AWS_ENDPOINT_URL_DYNAMODB: 'real-aws', AWS_ENDPOINT_URL_STS: 'real-aws' } };
  /** The flags that make app except STS in mixed mode (the role plan reads the --env-vars file). */
  const stsFlags = (source: (typeof SOURCES)[number]): string[] => {
    if (!source.routing) return [];
    const file = join(dir, 'env-sts.json');
    writeFileSync(file, JSON.stringify(STS_EXCEPTED));
    return ['--env-vars', file];
  };
  /** In mixed mode the role is assumed only for a container excepting STS: app does here. */
  const withSts = (source: (typeof SOURCES)[number]): (typeof SOURCES)[number] =>
    source.routing
      ? {
          ...source,
          routing: {
            ...MIXED_ROUTING,
            envOverrides: STS_EXCEPTED,
          },
        }
      : source;

  it.each(SOURCES.map((s) => [s.name, s] as const))(
    '%s: control - with every image resolvable, the role IS assumed (the check below can see it)',
    async (_n, source) => {
      h.template = templateFor(
        [
          { name: 'app', image: fromEcrRepositoryJoin('Repo') },
          { name: 'sidecar', image: 'public.ecr.aws/docker/library/busybox:latest', essential: false },
        ],
        { TaskRoleArn: ROLE }
      );
      await run(withSts(source), true, ['--assume-task-role', ROLE, ...stsFlags(source)]);
      expect(assumeRoleCalls().length).toBeGreaterThan(0);
    }
  );

  it.each(SIDECAR_CASES.map((c) => [c.shape.name, c.source.name, c] as const))(
    'sidecar %s / %s, app overridden, --assume-task-role',
    async (_s, _src, { shape, source: plain }) => {
      const source = withSts(plain);
      h.template = templateFor(
        [
          { name: 'app', image: fromEcrRepositoryJoin('Repo') },
          {
            name: 'sidecar',
            image: shape.image,
            essential: false,
            // A cross-stack value the post-pass would read.
            extra: { Environment: [{ Name: 'X', Value: { 'Fn::ImportValue': 'Shared' } }] },
          },
        ],
        { TaskRoleArn: ROLE }
      );
      const refusal = await run(source, true, ['--assume-task-role', ROLE, ...stsFlags(plain)]);
      const expected = source.provider ? shape.error.state : shape.error.noState;
      expect(refusal).toMatch(expected!);
      expect(refusal).not.toMatch(/Container 'app'/);
      // Nothing was done for a run certain to be refused.
      expect(assumeRoleCalls()).toEqual([]);
      const p = h.provider as { buildCrossStackResolver?: { mock: { calls: unknown[] } } } | undefined;
      expect(p?.buildCrossStackResolver?.mock.calls ?? []).toEqual([]);
      expect(h.runImageOverrideBuilds).not.toHaveBeenCalled();
      expect(h.runEcsTask).not.toHaveBeenCalled();
    }
  );

  it.each(SOURCES.map((s) => [s.name, s] as const))(
    '%s: an unresolved Command element does not hide the image refusal',
    async (_n, source) => {
      // The override covers app, so the run cannot refuse before the override
      // pass on that ground alone: the sidecar's image and its Command are both
      // unresolvable, and the image's refusal must be the one shown.
      h.template = templateFor([
        { name: 'app', image: fromEcrRepositoryJoin('Repo') },
        {
          name: 'sidecar',
          image: { 'Fn::If': ['Cond', 'a', 'b'] },
          essential: false,
          extra: { Command: ['run', { 'Fn::ImportValue': 'Missing' }] },
        },
      ]);
      const refusal = await run(source, true);
      expect(refusal).toMatch(/Container 'sidecar' in task 'TD' has an unparseable Image property/);
      expect(h.runEcsTask).not.toHaveBeenCalled();
    }
  );
});

// The cross-stack need is computed over every task, as origin/main computed it
// (go-to-k/cdkd#8440 scopes only the image needs to the task being run).
describe('run-task: the cross-stack resolver need covers every task, as on main (go-to-k/cdkd#8440)', () => {
  const source = SOURCES.find((s) => s.name === '--from-cfn-stack')!;
  const IMPORT = { Environment: [{ Name: 'X', Value: { 'Fn::ImportValue': 'Shared' } }] };

  it.each([
    ['an import only in another task builds it', false],
    ['an import in the run task builds it', true],
  ])('%s', async (_, inRunTask: boolean) => {
    h.template = templateFor([
      { name: 'app', image: 'public.ecr.aws/x/y:1', ...(inRunTask && { extra: IMPORT }) },
    ]);
    (h.template.Resources as Record<string, unknown>)['Other'] = {
      Type: 'AWS::ECS::TaskDefinition',
      Properties: {
        ContainerDefinitions: [{ Name: 'o', Image: 'public.ecr.aws/x/y:1', ...IMPORT }],
      },
    };
    await run(source, false);
    const p = h.provider as { buildCrossStackResolver: { mock: { calls: unknown[] } } };
    expect(p.buildCrossStackResolver.mock.calls.length).toBeGreaterThan(0);
  });
});
