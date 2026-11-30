import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import type { StackState } from '../../../src/types/state.js';

/**
 * Issue [#7430](https://github.com/go-to-k/cdkd/issues/7430): a stack the run
 * TARGETS at one region -- its synthesized `env.region`, or a region the user
 * named for an env-agnostic stack -- never destroys the only state record of
 * its name in ANOTHER region. That record is another deployment's (the same
 * app deployed per region, or a stack moved to a new region), and CloudFormation
 * would find no stack in the targeted region and do nothing. Before the fix
 * `cdkd destroy Solo -f` from an app pinned to us-west-2 deleted the us-east-1
 * stack, data included.
 */
const logged = vi.hoisted(() => ({ info: [] as string[], warn: [] as string[], error: [] as string[] }));
vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn((m: unknown) => logged.info.push(String(m))),
    warn: vi.fn((m: unknown) => logged.warn.push(String(m))),
    error: vi.fn((m: unknown) => logged.error.push(String(m))),
    child: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  }),
}));

/** The account the run's credentials resolve to (`GetCallerIdentity`). */
const caller = vi.hoisted(() => ({
  account: '111111111111',
  fail: false,
  throttles: 0,
  send: undefined as undefined | ReturnType<typeof vi.fn>,
}));
vi.mock('@aws-sdk/client-sts', () => ({
  STSClient: vi.fn(() => ({
    config: { region: async (): Promise<string> => 'eu-west-1' },
    send: vi.fn(),
    destroy: vi.fn(),
  })),
  GetCallerIdentityCommand: vi.fn(),
}));

vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
  resolveApp: vi.fn(() => 'fake-app-cmd'),
}));

vi.mock('../../../src/utils/aws-clients.ts', () => ({
  AwsClients: vi.fn(() => ({
    get s3() {
      return {};
    },
    get sts() {
      caller.send ??= vi.fn(async () => {
        if (caller.fail) throw new Error('ExpiredToken');
        if (caller.throttles > 0) {
          caller.throttles--;
          throw Object.assign(new Error('Rate exceeded'), {
            name: 'Throttling',
            $metadata: { httpStatusCode: 400 },
          });
        }
        return { Account: caller.account };
      });
      return { send: caller.send };
    },
    destroy: vi.fn(),
  })),
  setAwsClients: vi.fn(),
  getAwsClients: vi.fn(),
}));

vi.mock('../../../src/utils/role-arn.js', () => ({
  applyRoleArnIfSet: vi.fn(async () => undefined),
}));

vi.mock('../../../src/state/export-index-store.js', () => ({
  ExportIndexStore: vi.fn(() => ({
    removeStack: vi.fn(async () => undefined),
    removeStackIfPresent: vi.fn(async () => undefined),
  })),
}));

/** The regions holding a state record for the shared name. */
const held = vi.hoisted(() => ({ regions: [] as string[], names: ['Shared'] }));
const getState = vi.hoisted(() => vi.fn());
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    listStacks: vi.fn(async () =>
      held.names.flatMap((stackName) => held.regions.map((region) => ({ stackName, region })))
    ),
    getState,
    stateExistsOwnedBy: vi.fn(async () => false),
    rawObjectExists: vi.fn(async () => false),
    verifyBucketExists: vi.fn(async () => undefined),
  })),
}));

vi.mock('../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    acquireLock: vi.fn().mockResolvedValue(true),
    releaseLock: vi.fn(),
  })),
}));

vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    setCustomResourceResponseBucket: vi.fn(),
    getProvider: vi.fn(),
  })),
}));

vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));

const runDestroyForStack = vi.hoisted(() => vi.fn());
vi.mock('../../../src/cli/commands/destroy-runner.js', () => ({
  runDestroyForStack,
}));

vi.mock('../../../src/cli/commands/deployment-events-run.js', () => ({
  startRunRecorder: vi.fn(() => ({ record: vi.fn(), finalize: vi.fn(async () => {}) })),
  recordRunFailed: vi.fn(),
  recordRunOutcome: vi.fn(),
}));

const synthesize = vi.hoisted(() => vi.fn());
vi.mock('../../../src/synthesis/synthesizer.js', () => ({
  Synthesizer: vi.fn(() => ({ synthesize })),
}));

import { createDestroyCommand } from '../../../src/cli/commands/destroy.js';
import { guardReadRetryDelays } from '../../../src/deployment/guard-read-retry.js';

function stageStack(
  stage: string,
  region: string | undefined,
  stackName = 'Shared',
  id = 'Api',
  template: Record<string, unknown> = { Resources: {} }
) {
  return {
    stackName,
    displayName: `${stage}/${id}`,
    stagePath: stage,
    artifactId: `${stage}${id}`,
    template,
    dependencyNames: [],
    ...(region !== undefined && { region }),
  };
}

function stateIn(region: string): StackState {
  return {
    version: 13,
    stackName: 'Shared',
    region,
    resources: {
      Queue: { physicalId: `q-${region}`, resourceType: 'AWS::SQS::Queue', properties: {} },
    },
    outputs: {},
    lastModified: 0,
  } as unknown as StackState;
}

async function runDestroy(args: string[]): Promise<void> {
  const cmd = createDestroyCommand();
  cmd.exitOverride();
  await cmd.parseAsync(args, { from: 'user' });
}

/** Each runner call as `<stackName>@<region of the record it was handed>`. */
function destroyed(): string[] {
  return runDestroyForStack.mock.calls.map(
    (c) => `${String(c[0])}@${(c[1] as { region?: string }).region ?? '?'}`
  );
}

const saved = { region: process.env['AWS_REGION'], def: process.env['AWS_DEFAULT_REGION'] };
let exitSpy: ReturnType<typeof vi.spyOn>;
let exitCode: number | undefined;
beforeEach(() => {
  vi.clearAllMocks();
  process.env['AWS_REGION'] = 'eu-west-1';
  process.env['AWS_DEFAULT_REGION'] = 'eu-west-1';
  logged.info.length = 0;
  logged.warn.length = 0;
  logged.error.length = 0;
  held.regions = ['us-east-1', 'us-west-2'];
  held.names = ['Shared'];
  caller.account = '111111111111';
  caller.fail = false;
  caller.throttles = 0;
  caller.send = undefined;
  guardReadRetryDelays.sleep = async () => {};
  exitCode = undefined;
  getState.mockImplementation(async (_stack: string, region: string) =>
    held.regions.includes(region) ? { state: stateIn(region), etag: '"e"' } : null
  );
  runDestroyForStack.mockResolvedValue({
    stackName: 'Shared',
    cancelled: false,
    skippedEmpty: false,
    deletedCount: 1,
    retainedCount: 0,
    skippedCount: 0,
    errorCount: 0,
    interrupted: false,
    stateDeleted: true,
  });
  synthesize.mockResolvedValue({
    manifest: {},
    assemblyDir: '/tmp/cdk.out',
    stacks: [stageStack('UsEast', 'us-east-1'), stageStack('UsWest', 'us-west-2')],
  });
  exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    exitCode = code;
    throw new Error('process.exit-mock');
  }) as never);
});

afterEach(() => {
  exitSpy.mockRestore();
  if (saved.region === undefined) delete process.env['AWS_REGION'];
  else process.env['AWS_REGION'] = saved.region;
  if (saved.def === undefined) delete process.env['AWS_DEFAULT_REGION'];
  else process.env['AWS_DEFAULT_REGION'] = saved.def;
});

async function destroySwallowingExit(args: string[]): Promise<void> {
  try {
    await runDestroy(args);
  } catch (err) {
    if (!(err instanceof Error) || err.message !== 'process.exit-mock') throw err;
  }
}


/** The app's only stack, top-level (no Stage), pinned to `region` or env-agnostic. */
function soloStack(region: string | undefined) {
  return {
    stackName: 'Shared',
    displayName: 'Shared',
    artifactId: 'Shared',
    template: { Resources: {} },
    dependencyNames: [],
    ...(region !== undefined && { region }),
  };
}

function appWith(region: string | undefined): void {
  synthesize.mockResolvedValue({
    manifest: {},
    assemblyDir: '/tmp/cdk.out',
    stacks: [soloStack(region)],
  });
}

describe('cdkd destroy targets only the region the run names (#7430)', () => {
  it("an app pinned to us-west-2 does not destroy the name's only record in us-east-1", async () => {
    held.regions = ['us-east-1'];
    appWith('us-west-2');
    await destroySwallowingExit(['Shared', '--force']);
    // A skip is not a failure: no exit code is set (exit 0, as cdk destroy).
    expect(exitCode).toBeUndefined();
    expect(runDestroyForStack).not.toHaveBeenCalled();
    expect(getState).not.toHaveBeenCalled();
    const warn = logged.warn.join('\n');
    expect(warn).toContain("No state found for stack Shared in us-west-2 (the app's env.region), skipping");
    expect(warn).toContain('Its name has state in us-east-1, another deployment this run does not target');
    expect(warn).toMatch(
      /^Destroy it by region with: cdkd state destroy Shared --stack-region '<region>' --state-bucket test-bucket$/m
    );
  });

  it('explains a withheld --profile on the remedy line', async () => {
    held.regions = ['us-east-1'];
    appWith('us-west-2');
    await destroySwallowingExit(['Shared', '--force', '--profile', 'my profile']);
    const warn = logged.warn.join('\n');
    expect(warn).toContain("The '--profile' value this run was given is not a plain identifier");
    expect(warn).toMatch(/^Destroy it by region with: cdkd state destroy Shared --stack-region '<region>' --profile '<profile>'/m);
    expect(warn).not.toContain('my profile');
  });

  it('the pinned region beats a named one: AWS_REGION=us-east-1 still targets the app region', async () => {
    held.regions = ['us-east-1'];
    process.env['AWS_REGION'] = 'us-east-1';
    appWith('us-west-2');
    await destroySwallowingExit(['Shared', '--force']);
    expect(runDestroyForStack).not.toHaveBeenCalled();
  });

  it("an app pinned to the record's region destroys it", async () => {
    held.regions = ['us-east-1'];
    appWith('us-east-1');
    await destroySwallowingExit(['Shared', '--force']);
    expect(destroyed()).toEqual(['Shared@us-east-1']);
  });

  it("an env-agnostic stack with a NAMED --region does not destroy another region's record", async () => {
    held.regions = ['us-east-1'];
    appWith(undefined);
    await destroySwallowingExit(['Shared', '--region', 'us-west-2', '--force']);
    expect(runDestroyForStack).not.toHaveBeenCalled();
    expect(logged.warn.join('\n')).toContain(
      'No state found for stack Shared in us-west-2 (the region you named), skipping'
    );
  });

  it('AWS_REGION is a named region too', async () => {
    held.regions = ['us-east-1'];
    process.env['AWS_REGION'] = 'us-west-2';
    appWith(undefined);
    await destroySwallowingExit(['Shared', '--force']);
    expect(runDestroyForStack).not.toHaveBeenCalled();
  });

  it('an env-agnostic stack with a named region destroys that region of several', async () => {
    held.regions = ['us-east-1', 'us-west-2'];
    appWith(undefined);
    await destroySwallowingExit(['Shared', '--region', 'us-west-2', '--force']);
    expect(destroyed()).toEqual(['Shared@us-west-2']);
  });

  it('a legacy region-less record beside another region keeps the multiple-regions refusal', async () => {
    held.regions = [];
    held.names = [];
    appWith('us-west-2');
    const listed = [
      { stackName: 'Shared' },
      { stackName: 'Shared', region: 'us-east-1' },
    ];
    const { S3StateBackend } = await import('../../../src/state/s3-state-backend.js');
    vi.mocked(S3StateBackend).mockImplementationOnce(
      () =>
        ({
          destroyClient: vi.fn(),
          listStacks: vi.fn(async () => listed),
          getState,
          stateExistsOwnedBy: vi.fn(async () => false),
          rawObjectExists: vi.fn(async () => false),
          verifyBucketExists: vi.fn(async () => undefined),
        }) as never
    );
    await destroySwallowingExit(['Shared', '--force']);
    expect(exitCode).toBe(1);
    expect(logged.error.join('\n')).toContain('has state in multiple regions: (legacy), us-east-1');
    expect(runDestroyForStack).not.toHaveBeenCalled();
  });

  it('an env-agnostic stack with an INFERRED region keeps the only record wherever it is (#2100)', async () => {
    held.regions = ['us-east-1'];
    delete process.env['AWS_REGION'];
    appWith(undefined);
    await destroySwallowingExit(['Shared', '--force']);
    expect(destroyed()).toEqual(['Shared@us-east-1']);
  });
});
