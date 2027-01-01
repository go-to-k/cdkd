import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';

// go-to-k/cdkd#8510: a CodeBuild project's `Triggers`, `Source.Auth` (and a
// secondary source's), and `Environment.RegistryCredential` are compared.
// Real `cdkd drift`, real CodeBuild provider, a mocked CodeBuild client
// answering as BatchGetProjects did (us-east-1, 2026-12-17, throwaway
// projects): `auth` and `registryCredential` read back as sent; a webhook
// created with filters reads every filter with `excludeMatchedPattern: false`,
// a `pullRequestBuildPolicy` of ALL_PULL_REQUESTS with the write / maintain /
// admin roles, and no `buildType`; `UpdateWebhook` sets what it is sent; a
// GITHUB secondary source reads `reportBuildStatus` / `insecureSsl: false`.

const logged = vi.hoisted(() => ({ lines: [] as string[] }));
// A secondary source's connection the template reads by a dynamic reference.
const secretsSend = vi.hoisted(() =>
  vi.fn(async () => ({
    SecretString: 'arn:aws:codestar-connections:us-east-1:000000000000:connection/c-1',
  }))
);
vi.mock('../../../src/utils/logger.js', () => {
  const log = (...args: unknown[]) => {
    logged.lines.push(args.map(String).join(' '));
  };
  const logger = {
    setLevel: vi.fn(),
    getLevel: () => 'info',
    debug: log,
    info: log,
    warn: log,
    error: log,
  };
  return { reserveStdoutForPayload: vi.fn(), getLogger: () => ({ ...logger, child: () => logger }) };
});
vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(() => ({
    get s3() {
      return {};
    },
    get iam() {
      return { send: vi.fn() };
    },
    clientsForRegion: () => ({}),
    destroy: vi.fn(),
  })),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (_clients: unknown, fn: () => unknown) => fn(),
  getAwsClients: () => ({
    clientsForRegion: () => ({ secretsManager: { send: secretsSend } }),
    secretsManager: { send: secretsSend },
  }),
}));

const mockGetState = vi.fn<() => Promise<{ state: StackState; etag: string } | null>>();
const saved = vi.hoisted(() => vi.fn());
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getState: mockGetState,
    listStacks: vi.fn(async () => [{ stackName: 'TestStack', region: 'us-east-1' }]),
    verifyBucketExists: vi.fn(async () => undefined),
    saveState: (...args: unknown[]) => saved(...args),
  })),
}));
vi.mock('../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    acquireLock: vi.fn(async () => true),
    getLockInfo: vi.fn(async () => undefined),
    releaseLock: vi.fn(async () => undefined),
  })),
}));

const registry = vi.hoisted(() => ({ provider: undefined as unknown }));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProvider: () => registry.provider,
    getProviderFor: () => ({ provider: registry.provider, provisionedBy: 'sdk' }),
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
vi.mock('../../../src/provisioning/write-only-properties.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/provisioning/write-only-properties.js')>();
  return {
    ...actual,
    tryGetTopLevelWriteOnlyProperties: vi.fn(async (type: string) =>
      actual.getSnapshotTopLevelWriteOnlyProperties(type)
    ),
  };
});

const cbSend = vi.hoisted(() => vi.fn());
vi.mock('@aws-sdk/client-codebuild', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-codebuild')>()),
  CodeBuildClient: function CodeBuildClient() {
    return { send: cbSend, config: { region: async () => 'us-east-1' } };
  },
}));
vi.mock('@aws-sdk/client-sts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-sts')>()),
  STSClient: function STSClient() {
    return { send: async () => ({ Account: '000000000000' }), config: {} };
  },
}));

import { createDriftCommand } from '../../../src/cli/commands/drift.js';
import { clearWriteOnlyDriftPathsCache } from '../../../src/cli/commands/drift/baseline-keys.js';
import { CodeBuildProvider } from '../../../src/provisioning/providers/codebuild-provider.js';
import { baselineHoldingExpected } from '../../../src/deployment/expected-baseline.js';
import { stampCcUnsetKeysAtCapture } from '../../../src/provisioning/cc-unset-at-capture.js';

type Bag = Record<string, unknown>;
const TYPE = 'AWS::CodeBuild::Project';
const NAME = 'proj';
const ROLE = 'arn:aws:iam::000000000000:role/build';
const CONN = 'arn:aws:codestar-connections:us-east-1:000000000000:connection/c-1';
const CONN_2 = 'arn:aws:codestar-connections:us-east-1:000000000000:connection/c-2';
const REG = 'arn:aws:secretsmanager:us-east-1:000000000000:secret:reg-AbCdEf';
const REPO = 'https://github.com/o/r.git';
const LIB = 'https://github.com/o/lib.git';
const WEBHOOK_SECRET = 'webhook-secret-8510-never-printed';
const DEFAULT_POLICY = {
  requiresCommentApproval: 'ALL_PULL_REQUESTS',
  approverRoles: ['GITHUB_WRITE', 'GITHUB_MAINTAIN', 'GITHUB_ADMIN'],
};

/** What the live project holds, in BatchGetProjects' (SDK) shape. */
const live = vi.hoisted(() => ({ project: {} as Record<string, unknown> }));

const filtersOf = (groups: Bag[][] | undefined) =>
  groups?.map((g) => g.map((f) => ({ excludeMatchedPattern: false, ...f })));

const sourceDefaults = (source: Bag | undefined) =>
  source && { reportBuildStatus: false, insecureSsl: false, ...source };

function handle(cmd: { constructor: { name: string }; input: Bag }): unknown {
  const p = live.project;
  const input = cmd.input;
  switch (cmd.constructor.name) {
    case 'BatchGetProjectsCommand':
      return { projects: [structuredClone(p)] };
    case 'UpdateProjectCommand':
      for (const key of ['description', 'environment', 'serviceRole', 'artifacts'] as const) {
        if (input[key] !== undefined) p[key] = structuredClone(input[key]);
      }
      if (input['source'] !== undefined) p['source'] = sourceDefaults(structuredClone(input['source'] as Bag));
      if (input['secondarySources'] !== undefined) {
        p['secondarySources'] = (input['secondarySources'] as Bag[]).map((s) => sourceDefaults(structuredClone(s)));
      }
      return { project: { name: NAME, arn: `arn:aws:codebuild:us-east-1:000000000000:project/${NAME}`, webhook: p['webhook'] } };
    case 'CreateWebhookCommand':
      p['webhook'] = {
        ...(input['filterGroups'] !== undefined && { filterGroups: filtersOf(input['filterGroups'] as Bag[][]) }),
        ...(input['buildType'] !== undefined && { buildType: input['buildType'] }),
        pullRequestBuildPolicy: input['pullRequestBuildPolicy'] ?? DEFAULT_POLICY,
        status: 'ACTIVE',
      };
      return { webhook: { ...(p['webhook'] as Bag), secret: WEBHOOK_SECRET } };
    case 'UpdateWebhookCommand': {
      const hook = p['webhook'] as Bag;
      hook['filterGroups'] = filtersOf(input['filterGroups'] as Bag[][]);
      if (input['buildType'] !== undefined) hook['buildType'] = input['buildType'];
      if (input['pullRequestBuildPolicy'] !== undefined) hook['pullRequestBuildPolicy'] = input['pullRequestBuildPolicy'];
      return { webhook: hook };
    }
    case 'DeleteWebhookCommand':
      delete p['webhook'];
      return {};
    default:
      return {};
  }
}

async function runDrift(args: string[]): Promise<string> {
  const original = process.stdout.write.bind(process.stdout);
  let out = '';
  process.stdout.write = ((chunk: string | Uint8Array) => {
    out += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  try {
    const cmd = createDriftCommand();
    cmd.exitOverride();
    await cmd.parseAsync(['TestStack', '--state-bucket', 'b', '--region', 'us-east-1', ...args], {
      from: 'user',
    });
  } catch {
    // drift exits through the stubbed process.exit
  } finally {
    process.stdout.write = original;
  }
  return out;
}

const sent = (name: string) =>
  cbSend.mock.calls
    .map(([cmd]) => cmd as { constructor: { name: string }; input: Bag })
    .filter((cmd) => cmd.constructor.name === name)
    .map((cmd) => cmd.input);

let exitSpy: ReturnType<typeof vi.spyOn>;
const exitCode = (): number | undefined => {
  const calls = exitSpy.mock.calls;
  return calls.length === 0 ? 0 : (calls[calls.length - 1]![0] as number | undefined);
};
const driftedPaths = (out: string): string[] => {
  const [report] = JSON.parse(out) as Array<{ drifted: Array<{ changes: Array<{ path: string }> }> }>;
  return report!.drifted.flatMap((d) => d.changes.map((c) => c.path)).sort();
};

/** A template declaring all four members, as CDK synthesizes it. */
const declaringTemplate = (): Bag => ({
  Name: NAME,
  ServiceRole: ROLE,
  Source: { Type: 'GITHUB', Location: REPO, Auth: { Type: 'CODECONNECTIONS', Resource: CONN } },
  SecondarySources: [
    { Type: 'GITHUB', Location: LIB, SourceIdentifier: 'lib', Auth: { Type: 'CODECONNECTIONS', Resource: CONN } },
  ],
  Artifacts: { Type: 'NO_ARTIFACTS' },
  Environment: {
    Type: 'LINUX_CONTAINER',
    Image: 'public.ecr.aws/docker/library/alpine:3.20',
    ComputeType: 'BUILD_GENERAL1_SMALL',
    ImagePullCredentialsType: 'SERVICE_ROLE',
    RegistryCredential: { Credential: REG, CredentialProvider: 'SECRETS_MANAGER' },
  },
  Triggers: {
    Webhook: true,
    FilterGroups: [
      [
        { Type: 'EVENT', Pattern: 'PUSH' },
        { Type: 'HEAD_REF', Pattern: '^refs/heads/main$' },
      ],
    ],
  },
});
/** A template declaring none of them. */
const bareTemplate = (): Bag => ({
  Name: NAME,
  ServiceRole: ROLE,
  Source: { Type: 'NO_SOURCE', BuildSpec: 'version: 0.2' },
  Artifacts: { Type: 'NO_ARTIFACTS' },
  Environment: { Type: 'LINUX_CONTAINER', Image: 'aws/codebuild/standard:7.0', ComputeType: 'BUILD_GENERAL1_SMALL' },
});

/** The live project a deploy of `template` leaves, defaults filled as measured. */
function liveFor(template: Bag): Bag {
  const provider = new CodeBuildProvider();
  const input = provider.mapProperties(() => NAME, template) as unknown as Bag;
  const project: Bag = {
    name: NAME,
    arn: `arn:aws:codebuild:us-east-1:000000000000:project/${NAME}`,
    serviceRole: ROLE,
    source: input['source'] && (input['source'] as Bag)['type'] === 'GITHUB'
      ? sourceDefaults(structuredClone(input['source'] as Bag))
      : structuredClone(input['source']),
    secondarySources: ((input['secondarySources'] as Bag[] | undefined) ?? []).map((s) => sourceDefaults(structuredClone(s))),
    artifacts: { type: 'NO_ARTIFACTS' },
    environment: structuredClone(input['environment']),
    projectVisibility: 'PRIVATE',
    tags: [],
  };
  const triggers = template['Triggers'] as Bag | undefined;
  if (triggers?.['Webhook'] === true) {
    const groups = triggers['FilterGroups'] as Bag[][] | undefined;
    project['webhook'] = {
      ...(groups && {
        filterGroups: groups.map((g) => g.map((f) => ({ type: f['Type'], pattern: f['Pattern'], excludeMatchedPattern: false }))),
      }),
      pullRequestBuildPolicy: structuredClone(DEFAULT_POLICY),
      status: 'ACTIVE',
      // BatchGetProjects answers no secret (measured); the read must drop one anyway.
      secret: WEBHOOK_SECRET,
    };
  }
  return project;
}

function stack(resource: ResourceState) {
  return {
    state: {
      version: 3,
      stackName: 'TestStack',
      region: 'us-east-1',
      resources: { P: resource },
      outputs: {},
      lastModified: 0,
    } as StackState,
    etag: '"etag-1"',
  };
}

const templateRecord = (properties: Bag): ResourceState => ({
  physicalId: NAME,
  resourceType: TYPE,
  properties,
  attributes: {},
  dependencies: [],
  provisionedBy: 'sdk',
});

/** A record as the SDK route's deploy captures it: the read now, stamped. */
async function captured(properties: Bag): Promise<ResourceState> {
  const provider = registry.provider as CodeBuildProvider;
  const record: ResourceState = {
    ...templateRecord(properties),
    observedProperties: (await provider.readCurrentState(NAME, 'P', TYPE)) as Bag,
  };
  stampCcUnsetKeysAtCapture(record, provider);
  cbSend.mockClear();
  return record;
}

/** A record captured by the read before go-to-k/cdkd#8510: none of the four members, no stamp. */
async function legacy(properties: Bag): Promise<ResourceState> {
  const record = await captured(properties);
  const observed = structuredClone(record.observedProperties) as Bag;
  delete observed['Triggers'];
  delete (observed['Source'] as Bag)['Auth'];
  delete (observed['Environment'] as Bag)['RegistryCredential'];
  observed['SecondarySources'] = (observed['SecondarySources'] as Bag[]).map(({ Auth: _a, ...rest }) => rest);
  const { lateReadPathsUnsetAtCapture: _l, ...rest } = record;
  return { ...rest, observedProperties: observed };
}

const hook = () => live.project['webhook'] as Bag | undefined;

beforeEach(() => {
  logged.lines.length = 0;
  live.project = liveFor(declaringTemplate());
  clearWriteOnlyDriftPathsCache();
  const provider = new CodeBuildProvider();
  provider.ownWriteRereadDelaysMs = [];
  registry.provider = provider;
  saved.mockReset().mockResolvedValue('"etag-2"');
  cbSend.mockReset().mockImplementation(async (cmd: { constructor: { name: string }; input: Bag }) => handle(cmd));
  exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
    throw new Error('__exit__');
  }) as never);
});
afterEach(() => {
  exitSpy.mockRestore();
});

describe("a CodeBuild project's webhook, source auth and registry credential on drift (go-to-k/cdkd#8510)", () => {
  for (const label of ['a template baseline', 'an observed baseline'] as const) {
    const record = async (template: Bag) =>
      label === 'a template baseline' ? templateRecord(template) : await captured(template);

    it(`${label}: nothing changed is clean, AWS-filled defaults included`, async () => {
      mockGetState.mockResolvedValue(stack(await record(declaringTemplate())));
      const out = await runDrift(['--json']);
      expect(driftedPaths(out)).toEqual([]);
      expect(out).not.toContain(WEBHOOK_SECRET);
    });

    it(`${label}: a project declaring none of them is clean`, async () => {
      live.project = liveFor(bareTemplate());
      mockGetState.mockResolvedValue(stack(await record(bareTemplate())));
      expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    });

    it(`${label}: filters, connection, secondary auth and registry credential changed out of band are drift`, async () => {
      const resource = await record(declaringTemplate());
      hook()!['filterGroups'] = [[{ type: 'EVENT', pattern: 'PUSH', excludeMatchedPattern: false }]];
      ((live.project['source'] as Bag)['auth'] as Bag)['resource'] = CONN_2;
      (((live.project['secondarySources'] as Bag[])[0]!)['auth'] as Bag)['resource'] = CONN_2;
      ((live.project['environment'] as Bag)['registryCredential'] as Bag)['credential'] = 'other-secret';
      mockGetState.mockResolvedValue(stack(resource));
      const out = await runDrift(['--json']);
      expect(driftedPaths(out)).toEqual([
        'Environment.RegistryCredential.Credential',
        'SecondarySources',
        'Source.Auth.Resource',
        'Triggers.FilterGroups',
      ]);
      expect(out).not.toContain(WEBHOOK_SECRET);
    });

    it(`${label}: a webhook deleted out of band is drift, and the revert creates it again`, async () => {
      const resource = await record(declaringTemplate());
      delete live.project['webhook'];
      mockGetState.mockResolvedValue(stack(resource));
      expect(driftedPaths(await runDrift(['--json']))).toContain('Triggers.Webhook');
      cbSend.mockClear();
      exitSpy.mockClear();
      await runDrift(['--revert', '--yes']);
      const [created] = sent('CreateWebhookCommand');
      expect(created?.['filterGroups']).toEqual([
        [
          expect.objectContaining({ type: 'EVENT', pattern: 'PUSH' }),
          expect.objectContaining({ type: 'HEAD_REF', pattern: '^refs/heads/main$' }),
        ],
      ]);
      expect(hook()).toBeDefined();
      expect(exitCode()).toBe(0);
      expect(logged.lines.join('\n')).not.toContain(WEBHOOK_SECRET);
    });

    it(`${label}: the revert puts the connection and the registry credential back`, async () => {
      const resource = await record(declaringTemplate());
      ((live.project['source'] as Bag)['auth'] as Bag)['resource'] = CONN_2;
      ((live.project['environment'] as Bag)['registryCredential'] as Bag)['credential'] = 'other-secret';
      mockGetState.mockResolvedValue(stack(resource));
      await runDrift(['--revert', '--yes']);
      const [update] = sent('UpdateProjectCommand');
      expect((update?.['source'] as Bag)['auth']).toEqual({ type: 'CODECONNECTIONS', resource: CONN });
      expect((update?.['environment'] as Bag)['registryCredential']).toEqual({
        credential: REG,
        credentialProvider: 'SECRETS_MANAGER',
      });
      expect(exitCode()).toBe(0);
    });
  }

  it('an observed baseline: a webhook added out of band to a project that had none is drift, and the revert deletes it', async () => {
    live.project = liveFor(bareTemplate());
    const resource = await captured(bareTemplate());
    live.project['webhook'] = { pullRequestBuildPolicy: structuredClone(DEFAULT_POLICY), status: 'ACTIVE' };
    mockGetState.mockResolvedValue(stack(resource));
    expect(driftedPaths(await runDrift(['--json']))).toEqual([
      'Triggers.PullRequestBuildPolicy',
      'Triggers.Webhook',
    ]);
    cbSend.mockClear();
    exitSpy.mockClear();
    await runDrift(['--revert', '--yes']);
    expect(sent('DeleteWebhookCommand')).toHaveLength(1);
    expect(hook()).toBeUndefined();
    expect(exitCode()).toBe(0);
  });

  it('an observed baseline: a connection added out of band to a source that had none is drift', async () => {
    const template: Bag = { ...declaringTemplate(), Source: { Type: 'GITHUB', Location: REPO } };
    live.project = liveFor(template);
    delete (live.project['source'] as Bag)['auth'];
    const resource = await captured(template);
    expect(resource.lateReadPathsUnsetAtCapture).toEqual(['Source.Auth']);
    (live.project['source'] as Bag)['auth'] = { type: 'CODECONNECTIONS', resource: CONN };
    mockGetState.mockResolvedValue(stack(resource));
    expect(driftedPaths(await runDrift(['--json']))).toEqual(['Source.Auth']);
  });

  it('a template baseline: a live webhook the template does not manage is not drift', async () => {
    live.project = liveFor(bareTemplate());
    live.project['webhook'] = { pullRequestBuildPolicy: structuredClone(DEFAULT_POLICY), status: 'ACTIVE' };
    mockGetState.mockResolvedValue(stack(templateRecord(bareTemplate())));
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    // `Triggers` naming no `Webhook` manages nothing either.
    const unmanaged = { ...bareTemplate(), Triggers: { PullRequestBuildPolicy: { RequiresCommentApproval: 'DISABLED' } } };
    mockGetState.mockResolvedValue(stack(templateRecord(unmanaged)));
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
  });

  it('a template baseline: Webhook false against a project with none is clean, and BUILD / [] / reordered roles fold', async () => {
    live.project = liveFor(bareTemplate());
    const disabled = { ...bareTemplate(), Triggers: { Webhook: false } };
    mockGetState.mockResolvedValue(stack(templateRecord(disabled)));
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);

    // A webhook UpdateWebhook rewrote with the defaults it sends for none.
    const enabled = {
      ...bareTemplate(),
      Triggers: { Webhook: true, PullRequestBuildPolicy: { RequiresCommentApproval: 'ALL_PULL_REQUESTS', ApproverRoles: ['GITHUB_ADMIN', 'GITHUB_WRITE', 'GITHUB_MAINTAIN'] } },
    };
    live.project['webhook'] = { filterGroups: [], buildType: 'BUILD', pullRequestBuildPolicy: structuredClone(DEFAULT_POLICY), status: 'ACTIVE' };
    mockGetState.mockResolvedValue(stack(templateRecord(enabled)));
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
  });

  it('an observed baseline: a secondary auth removed out of band stays accepted after --accept (review of #8523)', async () => {
    const resource = await captured(declaringTemplate());
    delete ((live.project['secondarySources'] as Bag[])[0]!)['auth'];
    mockGetState.mockResolvedValue(stack(resource));
    expect(driftedPaths(await runDrift(['--json']))).toEqual(['SecondarySources']);
    await runDrift(['--accept', '--yes']);
    const written = (saved.mock.calls.at(-1) ?? []).find(
      (arg): arg is StackState => typeof arg === 'object' && arg !== null && 'resources' in arg
    );
    expect(written).toBeDefined();
    const record = written!.resources['P']!;
    expect(((record.observedProperties!['SecondarySources'] as Bag[])[0]!)['Auth']).toBeUndefined();
    mockGetState.mockResolvedValue(stack(record));
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
  });

  it('a template baseline: Webhook false compares only Webhook (review of #8523)', async () => {
    live.project = liveFor(bareTemplate());
    const template = {
      ...bareTemplate(),
      Triggers: { Webhook: false, PullRequestBuildPolicy: { RequiresCommentApproval: 'DISABLED' } },
    };
    mockGetState.mockResolvedValue(stack(templateRecord(template)));
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
  });

  it('an OAUTH source auth is compared on its Type, and a Resource there is never printed', async () => {
    const token = 'oauth-token-8510-never-printed';
    const template: Bag = { ...declaringTemplate(), Source: { Type: 'GITHUB', Location: REPO, Auth: { Type: 'OAUTH', Resource: token } } };
    live.project = liveFor(template);
    (live.project['source'] as Bag)['auth'] = { type: 'OAUTH' };
    mockGetState.mockResolvedValue(stack(templateRecord(template)));
    const out = await runDrift(['--json']);
    expect(driftedPaths(out)).toEqual([]);
    expect(out).not.toContain(token);
  });
});

describe('a CodeBuild baseline captured before the read returned them (go-to-k/cdkd#8510)', () => {
  it('a webhook deleted out of band is reported against the template, and the revert re-creates it (parent review of #8523)', async () => {
    const resource = await legacy(declaringTemplate());
    delete live.project['webhook'];
    mockGetState.mockResolvedValue(stack(resource));
    expect(driftedPaths(await runDrift(['--json']))).toEqual(['Triggers.FilterGroups', 'Triggers.Webhook']);
    cbSend.mockClear();
    exitSpy.mockClear();
    await runDrift(['--revert', '--yes']);
    expect(sent('CreateWebhookCommand')).toHaveLength(1);
    expect(hook()).toBeDefined();
    expect(exitCode()).toBe(0);
  });

  it('a filter changed out of band is reported against the template', async () => {
    const resource = await legacy(declaringTemplate());
    hook()!['filterGroups'] = [[{ type: 'EVENT', pattern: 'PUSH', excludeMatchedPattern: false }]];
    mockGetState.mockResolvedValue(stack(resource));
    expect(driftedPaths(await runDrift(['--json']))).toEqual(['Triggers.FilterGroups']);
  });

  it('a name-only ScopeConfiguration keeps the Scope AWS holds (code review of #8523)', async () => {
    const template: Bag = {
      ...declaringTemplate(),
      Source: { Type: 'GITHUB', Location: 'CODEBUILD_DEFAULT_WEBHOOK_SOURCE_LOCATION', Auth: { Type: 'CODECONNECTIONS', Resource: CONN } },
      Triggers: { Webhook: true, ScopeConfiguration: { Name: 'org' }, PullRequestBuildPolicy: { RequiresCommentApproval: 'ALL_PULL_REQUESTS' } },
    };
    live.project = liveFor(template);
    hook()!['scopeConfiguration'] = { name: 'org', scope: 'GITHUB_ORGANIZATION' };
    const resource = await legacy(template);
    mockGetState.mockResolvedValue(stack(resource));
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    hook()!['scopeConfiguration'] = { name: 'other-org', scope: 'GITHUB_ORGANIZATION' };
    expect(driftedPaths(await runDrift(['--json']))).toEqual(['Triggers.ScopeConfiguration.Name']);
  });

  it('a template naming no Webhook completes nothing: a live webhook is not compared', async () => {
    live.project = liveFor(bareTemplate());
    const resource = await legacy(bareTemplate());
    live.project['webhook'] = { pullRequestBuildPolicy: structuredClone(DEFAULT_POLICY), status: 'ACTIVE' };
    mockGetState.mockResolvedValue(stack(resource));
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
  });

  it('an OAUTH secondary auth completed into a legacy baseline is clean and never printed (review of #8523)', async () => {
    const token = 'oauth-secondary-token-8510';
    const template = declaringTemplate();
    (template['SecondarySources'] as Bag[])[0]!['Auth'] = { Type: 'OAUTH', Resource: token };
    live.project = liveFor(template);
    ((live.project['secondarySources'] as Bag[])[0]!)['auth'] = { type: 'OAUTH' };
    mockGetState.mockResolvedValue(stack(await legacy(template)));
    const out = await runDrift(['--json']);
    expect(driftedPaths(out)).toEqual([]);
    expect(out).not.toContain(token);
  });

  it("a secondary auth the template names by a dynamic reference is completed from AWS, never as the literal", async () => {
    // State keeps `{{resolve:...}}` as written; the completion must not compare
    // or send it (security review of #8523).
    const reference = '{{resolve:secretsmanager:conn-ref-8510}}';
    const template = declaringTemplate();
    ((template['SecondarySources'] as Bag[])[0]!['Auth'] as Bag)['Resource'] = reference;
    const resource = await legacy(template);
    mockGetState.mockResolvedValue(stack(resource));
    const out = await runDrift(['--json']);
    expect(driftedPaths(out)).toEqual([]);
    live.project['description'] = 'changed';
    exitSpy.mockClear();
    await runDrift(['--revert', '--yes']);
    const [update] = sent('UpdateProjectCommand');
    expect(JSON.stringify(update)).not.toContain('{{resolve:');
    expect(((update?.['secondarySources'] as Bag[])[0]!)['auth']).toEqual({ type: 'CODECONNECTIONS', resource: CONN });
    expect(exitCode()).toBe(0);
  });

  it('is clean, the AWS-held values unchanged', async () => {
    mockGetState.mockResolvedValue(stack(await legacy(declaringTemplate())));
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
  });

  it('a Description-only revert keeps the webhook, connections and registry credential', async () => {
    const resource = await legacy(declaringTemplate());
    live.project['description'] = 'changed';
    const before = structuredClone({
      webhook: hook(),
      source: live.project['source'],
      secondary: live.project['secondarySources'],
      env: live.project['environment'],
    });
    mockGetState.mockResolvedValue(stack(resource));
    await runDrift(['--revert', '--yes']);
    expect(sent('UpdateProjectCommand')).toHaveLength(1);
    expect(sent('DeleteWebhookCommand')).toHaveLength(0);
    // CloudFormation's UpdateWebhook on every project update sends BUILD (#5627).
    expect(hook()).toEqual({ ...before.webhook, buildType: 'BUILD' });
    expect(live.project['source']).toEqual(before.source);
    expect(live.project['secondarySources']).toEqual(before.secondary);
    expect((live.project['environment'] as Bag)['registryCredential']).toEqual(
      (before.env as Bag)['registryCredential']
    );
    expect(exitCode()).toBe(0);
  });

  const secondary = () => (live.project['secondarySources'] as Bag[])[0]!;
  const PUSH_ONLY = [[{ type: 'EVENT', pattern: 'PUSH', excludeMatchedPattern: false }]];
  const afterRefresh = async (resource: ResourceState): Promise<ResourceState> => {
    const provider = registry.provider as CodeBuildProvider;
    const expected = await baselineHoldingExpected({
      logicalId: 'P',
      record: resource,
      read: (await provider.readCurrentState(NAME, 'P', TYPE)) as Bag,
      provider,
      against: 'drift-baseline',
      keys: new Set(Object.keys(resource.properties)),
    });
    expect(expected.compared).toBe(true);
    return { ...resource, observedProperties: expected.baseline };
  };
  const afterUnsentDeploy = async (resource: ResourceState): Promise<ResourceState> => {
    const provider = registry.provider as CodeBuildProvider;
    const expected = await baselineHoldingExpected({
      logicalId: 'P',
      record: resource,
      read: (await provider.readCurrentState(NAME, 'P', TYPE)) as Bag,
      provider,
      against: 'template',
      keys: new Set(Object.keys(resource.properties)),
      unsent: resource.observedProperties!,
      sentFrom: [resource.properties],
    });
    expect(expected.compared).toBe(true);
    return { ...resource, observedProperties: expected.baseline };
  };

  for (const [name, write] of [
    ['a refresh', afterRefresh],
    ['a deploy that sends neither', afterUnsentDeploy],
  ] as const) {
    it(`${name} keeps the connection of a source edited out of band, and the revert sends it`, async () => {
      const resource = await legacy(declaringTemplate());
      secondary()['location'] = 'https://github.com/o/other.git';
      hook()!['filterGroups'] = PUSH_ONLY;
      const written = await write(resource);
      expect(written.observedProperties).toHaveProperty('Triggers');
      mockGetState.mockResolvedValue(stack(written));
      expect(driftedPaths(await runDrift(['--json']))).toEqual(['SecondarySources', 'Triggers.FilterGroups']);
      await runDrift(['--revert', '--yes']);
      expect(secondary()).toMatchObject({
        location: LIB,
        auth: { type: 'CODECONNECTIONS', resource: CONN },
      });
    });

    it(`${name} keeps a connection removed out of band reported`, async () => {
      const resource = await legacy(declaringTemplate());
      delete secondary()['auth'];
      mockGetState.mockResolvedValue(stack(await write(resource)));
      expect(driftedPaths(await runDrift(['--json']))).toEqual(['SecondarySources']);
    });
  }

  it('an accepted filter leaves the unchanged secondary source clean', async () => {
    const resource = await legacy(declaringTemplate());
    hook()!['filterGroups'] = PUSH_ONLY;
    mockGetState.mockResolvedValue(stack(resource));
    await runDrift(['--accept', '--yes']);
    const state = saved.mock.calls.at(-1)?.find((arg) => (arg as StackState)?.resources) as StackState;
    mockGetState.mockResolvedValue({ state, etag: '"etag-2"' });
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
  });

  it('a masked connection stays out of the new baseline, and the source reverts with what AWS holds', async () => {
    for (const write of [afterRefresh, afterUnsentDeploy]) {
      live.project = liveFor(declaringTemplate());
      const template = declaringTemplate();
      ((template['SecondarySources'] as Bag[])[0]!['Auth'] as Bag)['Resource'] = '***';
      const resource = { ...(await legacy(declaringTemplate())), properties: template };
      secondary()['location'] = 'https://github.com/o/other.git';
      const written = await write(resource);
      expect(JSON.stringify(written.observedProperties)).not.toContain('***');
      // A refresh keeps the read at a list holding a mask.
      if (write === afterRefresh) continue;
      mockGetState.mockResolvedValue(stack(written));
      expect(driftedPaths(await runDrift(['--json']))).toEqual(['SecondarySources']);
      await runDrift(['--revert', '--yes']);
      expect(secondary()).toMatchObject({
        location: LIB,
        auth: { type: 'CODECONNECTIONS', resource: CONN },
      });
    }
  });

  it('a current baseline without the masked connection reports another auth type added out of band', async () => {
    const template = declaringTemplate();
    ((template['SecondarySources'] as Bag[])[0]!['Auth'] as Bag)['Resource'] = '***';
    delete secondary()['auth'];
    const resource = { ...(await captured(declaringTemplate())), properties: template };
    secondary()['auth'] = { type: 'OAUTH' };
    mockGetState.mockResolvedValue(stack(resource));
    expect(driftedPaths(await runDrift(['--json']))).toEqual(['SecondarySources']);
  });
});
