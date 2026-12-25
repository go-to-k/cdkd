import { mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { rootCertificates } from 'node:tls';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

/**
 * `cdkd local run-task --profile <p>`: the COMMAND BODY, executed.
 *
 * Issue [#3394](https://github.com/go-to-k/cdkd/issues/3394), and the reason it
 * needed a third round is worth stating before the mechanics.
 * go-to-k/cdkd#3378 covered `resolveTaskCredentialChannels` (whose bytes go in
 * the file) and go-to-k/cdkd#3390 covered `buildRunEcsTaskOptions` (whether the
 * answer reaches the runner). Both are helpers. Between and around them sits
 * `localRunTaskCommand`'s body, which nothing executed: the only file naming
 * that command, `local-run-task.test.ts`, stubs the action to a no-op and reads
 * `cmd.opts()`, so it tests Commander's parser. The measured consequence
 * (go-to-k/cdkd#3390 round 4) was that a sabotage line INSIDE the body —
 * `channels = { ...channels, profileCredsFile: undefined };` right after the
 * resolve — left 161 tests green across nine files.
 *
 * ## Why this is a unit test and not an integ fixture arm
 *
 * The issue body prescribed an integ arm and rejected a unit alternative, but
 * the alternative it considered was "assert the assignment exists", a
 * source-shape check. That is not what this is. This file RUNS the body, with a
 * disposable AWS profile in a temp `AWS_SHARED_CREDENTIALS_FILE`, and reads the
 * bytes of the file the body actually wrote. Four things make it the stronger
 * instrument rather than the cheaper one:
 *
 * 1. **It asserts whose bytes landed**, which is the claim. An integ arm can
 *    assert that a container resolved *a* profile; only reading the host file
 *    can say it holds the credentials of the profile that was asked for.
 * 2. **It covers the DISPOSE path**, which no integ arm can. The residual
 *    go-to-k/cdkd#3390 left open was a mode-0600 tmpdir of live AWS credentials
 *    surviving the run. An integ asserts on AWS resources; a stranded host
 *    tmpdir is invisible to it, and the fixture's own teardown would hide it.
 * 3. **No real AWS, so it runs on every push** rather than behind `integ-local`'s
 *    14-day TTL. The regression it guards is a one-line edit, which is exactly
 *    the kind a gate measured in weeks does not catch.
 * 4. **The maintainer's real profiles are never touched.** The issue's whole
 *    deferral was that verification "needs a NAMED AWS PROFILE provisioned on
 *    the integ host". A synthesized `[cdkd-unit-<pid>]` section in a temp file
 *    is that profile, it costs nothing, and it is unreachable from the real
 *    `~/.aws/credentials`.
 *
 * The one thing an integ arm would add over this — that the container's own
 * `fromIni({ profile })` accepts the mounted file — is a property of docker's
 * bind mount and the AWS SDK, not of cdkd's code, and the three fields the
 * runner mounts with are asserted below.
 *
 * ## What is real and what is mocked
 *
 * REAL, deliberately: `resolveTaskCredentialChannels`,
 * `resolveSidecarCredentials`, `resolveProfileCredentials` (which resolves the
 * temp INI through the AWS SDK's own `fromIni` chain — purely local, no
 * network, and `tests/setup.ts`'s network fence would fail the test if that
 * ever changed), `writeProfileCredentialsFile`, `buildRunEcsTaskOptions`, the
 * `channels` binding, the `cleanup` closure and the `finally` that calls it.
 * That is the whole path under test.
 *
 * MOCKED: everything the body needs to REACH that path — docker, synth, the
 * ECS target resolver, the state provider and the runner. `runEcsTask` is the
 * capture point: the `RunEcsTaskOptions` it receives is what a real docker run
 * would have been given.
 */

const runEcsTaskMock = vi.fn();
const cleanupEcsRunMock = vi.fn();

vi.mock('../../../src/local/docker-runner.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ensureDockerAvailable: vi.fn(async () => undefined),
}));

vi.mock('../../../src/local/docker-version.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolveHostGatewayExtraHosts: vi.fn(async () => []),
}));

// go-to-k/cdkd#6132: the activation order is read off these two spies' calls.
const callOrder = vi.hoisted(() => [] as string[]);
vi.mock('../../../src/utils/role-arn.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  applyRoleArnIfSet: vi.fn(async () => {
    callOrder.push('role-arn');
  }),
}));
// cdk-local's activation, doubled so no emulator is needed; cdkd's own
// `activateLocalAwsAndRoleArn` runs for real around it.
type CdkLocalInternal = typeof import('cdk-local/internal');
const activateMock = vi.hoisted(() =>
  vi.fn(async (o: Parameters<CdkLocalInternal['activateWorkloadAwsWiring']>[0]): Promise<unknown> => {
    callOrder.push('activate');
    const actual = await vi.importActual<CdkLocalInternal>('cdk-local/internal');
    return actual.activateWorkloadAwsWiring(o);
  })
);
vi.mock('cdk-local/internal', async (importOriginal) => {
  const actual = await importOriginal<CdkLocalInternal>();
  return { ...actual, activateWorkloadAwsWiring: activateMock };
});
vi.mock('../../../src/cli/config-loader.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolveApp: vi.fn(() => 'node app.js'),
}));

vi.mock('../../../src/synthesis/synthesizer.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  Synthesizer: vi.fn(() => ({
    synthesize: vi.fn().mockResolvedValue({ stacks: [] }),
  })),
}));

vi.mock('../../../src/cli/commands/local-state-source.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createLocalStateProvider: vi.fn(() => undefined),
}));

vi.mock('../../../src/local/ecs-task-resolver.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  parseEcsTarget: vi.fn(() => ({ stackPattern: undefined })),
  resolveEcsTaskTarget: vi.fn(() => ({
    stack: { stackName: 'CdkdUnitStack', region: 'us-east-1' },
    taskDefinitionLogicalId: 'TaskDef',
    family: 'cdkd-unit-family',
    // A local CDK asset image: `--image-override` has nothing pinned to cover.
    containers: [{ name: 'app', environment: {}, portMappings: [], image: { kind: 'cdk-asset' } }],
    taskRoleArn: undefined,
  })),
  detectEcsImageResolutionNeeds: vi.fn(() => ({ needsCrossStackResolver: false })),
}));

// The real writer, with a hook a case can set to act the instant its directory
// exists (a signal mid-write, go-to-k/cdkd#8421 review). Unset, a pass-through.
const onCredsDirCreated = vi.hoisted(() => ({ hook: undefined as ((hostPath: string) => void) | undefined }));
vi.mock('../../../src/cli/commands/local-profile-credentials-file.js', async (importOriginal) => {
  type Mod = typeof import('../../../src/cli/commands/local-profile-credentials-file.js');
  const actual = await importOriginal<Mod>();
  const write: Mod['writeProfileCredentialsFile'] = (profile, creds, opts) =>
    actual.writeProfileCredentialsFile(profile, creds, {
      ...opts,
      onDirCreated: (hostPath) => {
        opts?.onDirCreated?.(hostPath);
        onCredsDirCreated.hook?.(hostPath);
      },
    });
  return { ...actual, writeProfileCredentialsFile: write };
});

// `--assume-task-role <arn>`'s STS hop, with a hook a case sets to send a
// signal during it (go-to-k/cdkd#8421 review); the resolution after it is
// spied so a case can tell whether it started.
const assumeHook = vi.hoisted(() => ({ hook: undefined as (() => void) | undefined }));
vi.mock('../../../src/cli/commands/local-run-task/stack-account.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  assumeTaskRole: vi.fn(async () => {
    assumeHook.hook?.();
    return { accessKeyId: 'cdkd-unit-role-key', secretAccessKey: 'role', sessionToken: 'token' };
  }),
}));
const resolveChannelsSpy = vi.hoisted(() => vi.fn());
vi.mock('../../../src/cli/commands/local-run-task/credentials.js', async (importOriginal) => {
  type Mod = typeof import('../../../src/cli/commands/local-run-task/credentials.js');
  const actual = await importOriginal<Mod>();
  return {
    ...actual,
    resolveTaskCredentialChannels: (...a: Parameters<Mod['resolveTaskCredentialChannels']>) => {
      resolveChannelsSpy();
      return actual.resolveTaskCredentialChannels(...a);
    },
  };
});

const restoreContext = vi.fn();
vi.mock('../../../src/local/detached-tasks.js', () => ({
  dockerEngine: vi.fn(async () => ({ id: 'unit-engine', restore: restoreContext })),
}));

// go-to-k/cdkd#8402: the subnet preflight, read by its calls.
const subnetPreflightMock = vi.hoisted(() => vi.fn(async (): Promise<unknown> => undefined));
vi.mock('../../../src/local/detached-task-batch.js', () => ({
  assertEndpointSubnetFree: subnetPreflightMock,
}));

// go-to-k/cdkd#8403: the detached health wait, real but observed.
const waitSpy = vi.hoisted(() => ({ fn: undefined as unknown as ReturnType<typeof vi.fn> }));
vi.mock('../../../src/local/detached-health.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/local/detached-health.js')>();
  waitSpy.fn = vi.fn(actual.waitForDetachedTask);
  return { ...actual, waitForDetachedTask: waitSpy.fn };
});

vi.mock('../../../src/local/ecs-task-runner.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createEcsRunState: vi.fn(() => ({ containers: [], entries: new Map() })),
  cleanupEcsRun: cleanupEcsRunMock,
  runEcsTask: runEcsTaskMock,
}));

const { createLocalRunTaskCommand } = await import(
  '../../../src/cli/commands/local-run-task.js'
);
const { resetAwsClientDefaults } = await import('../../../src/utils/aws-client-defaults.js');

/**
 * The disposable profile, and the two properties that make it a control.
 *
 * The NAME is per-process (`cdkd-unit-<pid>`) so it can collide with nothing in
 * a real `~/.aws/credentials`, and the access key id is a literal this repo
 * uses nowhere else — so an assertion matching it cannot be satisfied by an
 * ambient credential the SDK found somewhere else. That is the "fixture pins
 * the value under test" trap read the other way round: here the danger is a
 * DEFAULT that coincides, and `cdkd-unit-probe-access-key-0001` cannot be one.
 *
 * Deliberately NOT `AKIA`-shaped. A realistic-looking literal is the shape
 * `git-secrets` refuses at commit time (measured: it blocked the first draft's
 * 20-character `AKIA...` decoy), and an allow-list entry for it would be the
 * wrong repair -- the fixture's job is to be a value nothing else in the world
 * produces, and a non-key shape is strictly better at that than a fake key.
 * Neither `fromIni` nor `resolveProfileCredentials` validates the format.
 */
const PROFILE_NAME = `cdkd-unit-${process.pid}`;
const PROBE_ACCESS_KEY_ID = 'cdkd-unit-probe-access-key-0001';
const PROBE_SECRET = 'cdkd-unit-secret-do-not-use-0001';

/** A SECOND profile in the same file, never selected. See its assertion. */
const DECOY_PROFILE_NAME = `cdkd-decoy-${process.pid}`;
const DECOY_ACCESS_KEY_ID = 'cdkd-decoy-probe-access-key-0001';

let credsDir: string;
let sharedCredentialsFile: string;
const savedEnv: Record<string, string | undefined> = {};

function setEnv(key: string, value: string | undefined): void {
  if (!(key in savedEnv)) savedEnv[key] = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

/** The options bag `localRunTaskCommand` receives, with this test's overrides. */
async function runTask(extra: string[] = []): Promise<void> {
  const cmd = createLocalRunTaskCommand();
  cmd.exitOverride();
  await cmd.parseAsync(['CdkdUnitStack/TaskDef', '--profile', PROFILE_NAME, ...extra], {
    from: 'user',
  });
}

/**
 * The file's bytes AS THE RUNNER WOULD HAVE SEEN THEM.
 *
 * Read inside the `runEcsTask` mock rather than after `parseAsync` resolves,
 * and that is a correction the first draft of this file needed: the command's
 * `finally` disposes the tmpdir, so by the time the promise settles the path is
 * gone and a post-hoc read is `ENOENT` on a perfectly working body. Capturing
 * at the mount point is also the more faithful instrument — it is the exact
 * instant docker would bind-mount the file.
 */
let mountedBytes: string | undefined;

/**
 * Every credentials tmpdir the subject created during a case, swept in
 * `afterEach` REGARDLESS of how the case ended.
 *
 * Added by go-to-k/cdkd#3408's test review, which measured EIGHT stranded
 * `cdkd-profile-creds-` credentials tmpdirs under `$TMPDIR` from earlier runs
 * of this file. (Spelled without a trailing glob on purpose: a `*` followed by
 * a slash ends this comment block, which is how the first draft of this note
 * turned the whole file into a parse error — and vitest reports that as
 * `Tests  no tests`, a line with no digits in it, not as a failure.)
 * The `--detach` case deliberately leaves one (that is the behaviour
 * under test) and cleaned up inline, so any case failing BEFORE its last
 * statement stranded a mode-0600 file. The contents are this fixture's probe
 * credentials rather than anything real, which is why this is hygiene and not a
 * disclosure — but a test file about not leaking a credentials file should not
 * leak one.
 */
const createdCredsDirs = new Set<string>();

/** The command's own handler: the credentials writer's guard listener may be registered after it. */
function commandListener(signal: 'SIGINT' | 'SIGTERM'): (() => void) | undefined {
  const own = process.listeners(signal).filter((l) => l.name !== 'cdkdProfileCredentialsGuard');
  return own[own.length - 1] as (() => void) | undefined;
}

beforeEach(() => {
  runEcsTaskMock.mockReset();
  cleanupEcsRunMock.mockReset();
  cleanupEcsRunMock.mockResolvedValue(undefined);
  mountedBytes = undefined;
  createdCredsDirs.clear();
  runEcsTaskMock.mockImplementation(
    (_task: unknown, runOpts: { profileCredentialsFile?: { hostPath: string } }) => {
      if (runOpts.profileCredentialsFile) {
        const hostPath = runOpts.profileCredentialsFile.hostPath;
        createdCredsDirs.add(path.dirname(hostPath));
        mountedBytes = readFileSync(hostPath, 'utf8');
      }
      return Promise.resolve({
        state: {
          network: {
            networkName: 'cdkd-unit-net',
            networkId: 'a'.repeat(64),
            sidecarContainerId: 'b'.repeat(64),
          },
          forwarders: [],
          startedContainers: [{ id: 'c'.repeat(64) }],
          dockerVolumeNames: [],
        },
        exitCode: 0,
        essentialContainerName: undefined,
      });
    }
  );

  resetAwsClientDefaults();

  credsDir = mkdtempSync(path.join(tmpdir(), 'cdkd-unit-shared-creds-'));
  sharedCredentialsFile = path.join(credsDir, 'credentials');
  writeFileSync(
    sharedCredentialsFile,
    [
      `[${DECOY_PROFILE_NAME}]`,
      `aws_access_key_id = ${DECOY_ACCESS_KEY_ID}`,
      `aws_secret_access_key = cdkd-decoy-secret-0001`,
      '',
      `[${PROFILE_NAME}]`,
      `aws_access_key_id = ${PROBE_ACCESS_KEY_ID}`,
      `aws_secret_access_key = ${PROBE_SECRET}`,
      '',
    ].join('\n'),
    { mode: 0o600 }
  );

  // Point the SDK's own resolution at the temp file and nothing else. Every
  // ambient credential source is cleared, so a green assertion below cannot be
  // the host's real identity arriving by another route.
  setEnv('AWS_SHARED_CREDENTIALS_FILE', sharedCredentialsFile);
  setEnv('AWS_CONFIG_FILE', path.join(credsDir, 'config-absent'));
  setEnv('AWS_PROFILE', undefined);
  setEnv('AWS_ACCESS_KEY_ID', undefined);
  setEnv('AWS_SECRET_ACCESS_KEY', undefined);
  setEnv('AWS_SESSION_TOKEN', undefined);
  setEnv('AWS_REGION', 'us-east-1');
  setEnv('CDKD_APP', 'node app.js');
});

afterEach(() => {
  // The sweep runs FIRST so a throw in the env restore cannot strand a file,
  // and inside a `try` so the converse cannot happen either -- a throw in
  // `rmSync` would otherwise skip the restore and leak this file's env
  // mutations into every later test in the run (round 2).
  try {
    for (const dir of createdCredsDirs) rmSync(dir, { recursive: true, force: true });
    createdCredsDirs.clear();
  } finally {
    restoreEnv();
  }
});

function restoreEnv(): void {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const key of Object.keys(savedEnv)) delete savedEnv[key];
  resetAwsClientDefaults();
  rmSync(credsDir, { recursive: true, force: true });
}

describe('localRunTaskCommand body: --profile credentials file (issue #3394)', () => {
  it('mounts a credentials file holding THE SELECTED PROFILE\'s bytes', async () => {
    await runTask();

    expect(runEcsTaskMock).toHaveBeenCalledTimes(1);
    const runOpts = runEcsTaskMock.mock.calls[0]?.[1] as {
      profileCredentialsFile?: { hostPath: string; containerPath: string; profileName: string };
      taskCredentials?: { accessKeyId: string };
    };

    // THE WIRING. This is the assertion the round-4 sabotage
    // (`channels = { ...channels, profileCredsFile: undefined }`) makes fail —
    // the one that 161 tests across nine files could not see.
    expect(
      runOpts.profileCredentialsFile,
      'the runner received no credentials file, so nothing is bind-mounted and every ' +
        'handler calling fromIni({ profile }) inside the task container fails'
    ).toBeDefined();
    const mounted = runOpts.profileCredentialsFile!;

    // THE IDENTITY. Reading the file the body wrote is the only thing that can
    // tell "a file was mounted" from "the RIGHT file was mounted" — a mock
    // records what a caller passed, never what the far side wrote.
    expect(mountedBytes, 'the runner never saw a readable credentials file').toBeDefined();
    expect(mountedBytes).toContain(`[${PROFILE_NAME}]`);
    expect(mountedBytes).toContain(PROBE_ACCESS_KEY_ID);
    expect(mountedBytes).toContain(PROBE_SECRET);

    // ...and NOT the decoy sitting in the same source file. Without this, a
    // regression resolving the WRONG section (or the file's first section, a
    // plausible off-by-one in any INI reader) still passes everything above.
    expect(mountedBytes).not.toContain(DECOY_ACCESS_KEY_ID);
    expect(mountedBytes).not.toContain(`[${DECOY_PROFILE_NAME}]`);

    // The three fields the runner mounts with, each pinned: a truncated
    // `containerPath` or a mismatched `profileName` produces a file the
    // container has but `fromIni({ profile })` cannot find.
    expect(mounted.profileName).toBe(PROFILE_NAME);
    expect(mounted.containerPath).toMatch(/credentials$/);
    expect(mounted.hostPath).not.toBe(mounted.containerPath);

    // The SIDECAR channel carries the same identity — it is the other half of
    // `resolveTaskCredentialChannels`, and a change that fixed one while
    // dropping the other would leave the container's two credential sources
    // disagreeing (the precedence bug #658 shipped this path to fix).
    expect(runOpts.taskCredentials?.accessKeyId).toBe(PROBE_ACCESS_KEY_ID);
  });

  it('DISPOSES the credentials tmpdir on the normal exit path', async () => {
    await runTask();

    const mounted = (
      runEcsTaskMock.mock.calls[0]?.[1] as {
        profileCredentialsFile?: { hostPath: string };
      }
    ).profileCredentialsFile!;

    // The residual go-to-k/cdkd#3390 explicitly left open, and the reason this
    // is a unit test: the file is mode-0600 and holds LIVE AWS credentials, so
    // a `finally` that stopped calling `cleanup()` would strand one per run in
    // the host's tmpdir with nothing to notice. No integ arm observes a host
    // tmpdir; its own teardown would remove the evidence.
    expect(
      existsSync(mounted.hostPath),
      `credentials file survived the run at ${mounted.hostPath}`
    ).toBe(false);
    expect(existsSync(path.dirname(mounted.hostPath))).toBe(false);
  });

  it.each(['--detach', '--keep-running'])('preserves untracked %s without a Docker ID', async (flag) => {
    setEnv('HOME', credsDir);
    const { dockerEngine } = await import('../../../src/local/detached-tasks.js');
    const { getLogger } = await import('../../../src/utils/logger.js');
    const warning = vi.spyOn(getLogger(), 'warn');
    vi.mocked(dockerEngine).mockResolvedValueOnce(undefined);
    try {
      if (flag === '--detach') await runTask(['--detach']);
      else await runTask(['--keep-running']);
      expect(warning).toHaveBeenCalledWith(expect.stringContaining('manually'));
    } finally {
      warning.mockRestore();
    }
    expect(runEcsTaskMock).toHaveBeenCalledOnce();
    const { taskIds } = await import('../../../src/local/ecs-task-runner/detached-record.js');
    expect(taskIds()).toEqual([]);
    if (flag === '--detach') {
      expect(cleanupEcsRunMock).not.toHaveBeenCalled();
      expect(existsSync([...createdCredsDirs][0]!)).toBe(true);
    } else {
      const options = cleanupEcsRunMock.mock.calls[0]![1] as {
        keepRunning: boolean;
        retainTask: () => boolean;
      };
      expect(options.keepRunning && options.retainTask()).toBe(true);
    }
  });

  it.each(['--detach', '--keep-running'])('preserves %s when a docker wrapper rejects the ID template', async (flag) => {
    setEnv('HOME', credsDir);
    setEnv('CDK_DOCKER', 'docker');
    const { dockerEngine } = await import('../../../src/local/detached-tasks.js');
    vi.mocked(dockerEngine).mockRejectedValueOnce(new Error('unsupported format'));
    if (flag === '--detach') await runTask(['--detach']);
    else await runTask(['--keep-running']);
    expect(runEcsTaskMock).toHaveBeenCalledOnce();
    const { taskIds } = await import('../../../src/local/ecs-task-runner/detached-record.js');
    expect(taskIds()).toEqual([]);
  });

  it.each(['absent', 'rejected'])('rejects untracked JSON before starting a task (engine ID %s)', async (mode) => {
    const { dockerEngine } = await import('../../../src/local/detached-tasks.js');
    const { localRunTaskCommand } = await import('../../../src/cli/commands/local-run-task/command.js');
    if (mode === 'absent') vi.mocked(dockerEngine).mockResolvedValueOnce(undefined);
    else vi.mocked(dockerEngine).mockRejectedValueOnce(new Error('unsupported format'));
    const cmd = createLocalRunTaskCommand().action(localRunTaskCommand);
    await expect(
      cmd.parseAsync(['Stack/Task', '--detach', '--json'], { from: 'user' })
    ).rejects.toThrow(/engine ID/);
    expect(runEcsTaskMock).not.toHaveBeenCalled();
  });

  it('refuses on the endpoint-subnet preflight before synthesis or any container (go-to-k/cdkd#8402)', async () => {
    const { Synthesizer } = await import('../../../src/synthesis/synthesizer.js');
    vi.mocked(Synthesizer).mockClear();
    subnetPreflightMock.mockClear();
    subnetPreflightMock.mockRejectedValueOnce(new Error('holds the ECS endpoint subnet'));
    const { localRunTaskCommand } = await import('../../../src/cli/commands/local-run-task/command.js');
    const cmd = createLocalRunTaskCommand().action(localRunTaskCommand);
    await expect(cmd.parseAsync(['Stack/Task', '--detach'], { from: 'user' })).rejects.toThrow(
      /endpoint subnet/
    );
    expect(subnetPreflightMock).toHaveBeenCalledExactlyOnceWith();
    expect(Synthesizer).not.toHaveBeenCalled();
    expect(runEcsTaskMock).not.toHaveBeenCalled();
  });

  it('keeps the preflight Docker context pin until the run ends, then restores it (go-to-k/cdkd#8402)', async () => {
    const restore = vi.fn();
    subnetPreflightMock.mockImplementationOnce((async () => ({ id: 'unit-engine', restore })) as never);
    let restoredBeforeStart: boolean | undefined;
    const original = runEcsTaskMock.getMockImplementation()!;
    runEcsTaskMock.mockImplementationOnce((...args: unknown[]) => {
      restoredBeforeStart = restore.mock.calls.length > 0;
      return original(...args);
    });
    await runTask([]);
    expect(restoredBeforeStart).toBe(false);
    expect(restore).toHaveBeenCalledOnce();
  });

  it('waits for health under --detach with the default or given timeout, and not with --no-wait (go-to-k/cdkd#8403)', async () => {
    setEnv('HOME', credsDir);
    waitSpy.fn.mockClear();
    await runTask(['--detach']);
    expect(waitSpy.fn).toHaveBeenCalledOnce();
    expect(waitSpy.fn.mock.calls[0]![2]).toMatchObject({
      timeoutSeconds: 300,
      containerHost: '127.0.0.1',
      stopCommand: expect.stringMatching(/^cdkd local stop-task [a-f0-9]{32}$/),
    });
    await runTask(['--detach', '--wait-timeout', '7']);
    expect(waitSpy.fn.mock.calls[1]![2]).toMatchObject({ timeoutSeconds: 7 });
    await runTask(['--detach', '--no-wait']);
    await runTask([]);
    expect(waitSpy.fn).toHaveBeenCalledTimes(2);
    await runTask(['--detach', '--container-host', '0.0.0.0']);
    expect(waitSpy.fn.mock.calls[2]![2]).toMatchObject({ containerHost: '0.0.0.0' });
  });

  it('a signal during the wait no longer runs the teardown: the task is handed off (go-to-k/cdkd#8403)', async () => {
    setEnv('HOME', credsDir);
    const before = process.listenerCount('SIGINT') + process.listenerCount('SIGTERM');
    let during: number | undefined;
    const actual = waitSpy.fn.getMockImplementation() as (...args: unknown[]) => unknown;
    waitSpy.fn.mockImplementationOnce(async (...args: unknown[]) => {
      during = process.listenerCount('SIGINT') + process.listenerCount('SIGTERM');
      return actual(...args);
    });
    cleanupEcsRunMock.mockClear();
    await runTask(['--detach']);
    expect(during).toBe(before);
    expect(cleanupEcsRunMock).not.toHaveBeenCalled();
  });

  it('--json --no-wait prints only the task ID (go-to-k/cdkd#8403)', async () => {
    setEnv('HOME', credsDir);
    const out = vi.spyOn(process.stdout, 'write');
    try {
      await runTask(['--detach', '--json', '--no-wait']);
      const parsed = JSON.parse(out.mock.calls.map(([chunk]) => String(chunk)).join(''));
      expect(Object.keys(parsed)).toEqual(['taskId']);
    } finally {
      out.mockRestore();
    }
  });

  it('refuses the wait flags outside --detach before starting containers (go-to-k/cdkd#8403)', async () => {
    const { localRunTaskCommand } = await import('../../../src/cli/commands/local-run-task/command.js');
    const c1 = createLocalRunTaskCommand().exitOverride().action(localRunTaskCommand);
    await expect(c1.parseAsync(['Stack/Task', '--no-wait'], { from: 'user' })).rejects.toThrow(
      '--no-wait applies only with --detach.'
    );
    const c2 = createLocalRunTaskCommand().exitOverride().action(localRunTaskCommand);
    await expect(c2.parseAsync(['Stack/Task', '--wait-timeout', '5'], { from: 'user' })).rejects.toThrow(
      '--wait-timeout applies only with --detach'
    );
    const c3 = createLocalRunTaskCommand().exitOverride().action(localRunTaskCommand);
    await expect(
      c3.parseAsync(['Stack/Task', '--detach', '--no-wait', '--wait-timeout', '5'], { from: 'user' })
    ).rejects.toThrow('--wait-timeout applies only with --detach');
    const c4 = createLocalRunTaskCommand().exitOverride().action(localRunTaskCommand);
    await expect(
      c4.parseAsync(['Stack/Task', '--detach', '--wait-timeout', '0'], { from: 'user' })
    ).rejects.toThrow(/whole number of seconds/);
    const c5 = createLocalRunTaskCommand().exitOverride().action(localRunTaskCommand);
    await expect(
      c5.parseAsync(['Stack/Task', '--detach', '--wait-timeout', '1e2'], { from: 'user' })
    ).rejects.toThrow(/whole number of seconds/);
    const c6 = createLocalRunTaskCommand().exitOverride().action(localRunTaskCommand);
    await expect(
      c6.parseAsync(['Stack/Task', '--detach', '--wait-timeout', 'abc'], { from: 'user' })
    ).rejects.toThrow(/whole number of seconds/);
    expect(runEcsTaskMock).not.toHaveBeenCalled();
  });

  it('rejects --json without --detach before starting containers', async () => {
    const { localRunTaskCommand } = await import('../../../src/cli/commands/local-run-task/command.js');
    const cmd = createLocalRunTaskCommand().action(localRunTaskCommand);
    await expect(cmd.parseAsync(['Stack/Task', '--json'], { from: 'user' })).rejects.toThrow(/--detach/);
    expect(runEcsTaskMock).not.toHaveBeenCalled();
  });

  it('routes direct terminal progress to stderr and restores stdout and the context', async () => {
    setEnv('HOME', credsDir);
    const original = runEcsTaskMock.getMockImplementation()!;
    runEcsTaskMock.mockImplementationOnce((...args: unknown[]) => {
      process.stdout.write('test build progress\n');
      return original(...args);
    });
    const out = vi.spyOn(process.stdout, 'write');
    const err = vi.spyOn(process.stderr, 'write');
    restoreContext.mockClear();
    try {
      await runTask(['--detach', '--json']);
      expect(process.stdout.write).toBe(out);
      const parsed = JSON.parse(out.mock.calls.map(([chunk]) => String(chunk)).join(''));
      // One line: the task ID and the health result (go-to-k/cdkd#8403).
      expect(parsed).toEqual({
        taskId: expect.stringMatching(/^[a-f0-9]{32}$/),
        health: { status: 'none', reason: expect.stringMatching(/no essential container/) },
      });
      expect(err.mock.calls.some(([chunk]) => String(chunk).includes('test build progress'))).toBe(true);
      expect(restoreContext).toHaveBeenCalledOnce();
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
  });

  it('KEEPS the file under --detach, and names its path', async () => {
    // The inverse direction, and the one an over-eager "always dispose" fix
    // would break: under `--detach` the containers outlive this process with
    // the file still mounted, so unlinking it breaks them. A fence that only
    // watched the dispose side would reward exactly that regression.
    setEnv('HOME', credsDir);
    const { getLogger } = await import('../../../src/utils/logger.js');
    const info = vi.spyOn(getLogger(), 'info');
    const guards = (): number =>
      process.listeners('exit').length +
      process.listeners('SIGINT').filter((l) => l.name === 'cdkdProfileCredentialsGuard').length;
    const guardsBefore = guards();
    let output: string;
    try {
      await runTask(['--detach']);
      // Released to the task record: this process's exit must not remove it.
      expect(guards(), 'the detached file is still removed at exit').toBe(guardsBefore);
      output = info.mock.calls.map(([message]) => message).join('\n');
    } finally {
      info.mockRestore();
    }
    const { readTask, taskIds } = await import('../../../src/local/ecs-task-runner/detached-record.js');
    expect(taskIds()).toHaveLength(1);
    const record = readTask(taskIds()[0]!)!;
    expect(record.mode).toBe('detach');
    expect(JSON.stringify(record)).not.toContain(PROBE_SECRET);

    const mounted = (
      runEcsTaskMock.mock.calls[0]?.[1] as {
        profileCredentialsFile?: { hostPath: string };
      }
    ).profileCredentialsFile!;

    expect(existsSync(mounted.hostPath)).toBe(true);
    expect(record.profileDir).toBe(path.dirname(mounted.hostPath));
    expect(output).toContain(mounted.hostPath);
    expect(output).toContain(`cdkd local stop-task ${record.taskId}`);
    // NOT cleaned up here: `afterEach` sweeps every tmpdir the subject created,
    // so this case's deliberate survivor is removed on the failure path too.
  });

  it.each([
    { retained: true, started: [{ name: 'app', id: 'c'.repeat(64) }] },
    { retained: false, started: [] },
  ])(
    '--keep-running: a retained task keeps the credentials file for stop-task, an unretained one removes it (retained: $retained)',
    async ({ retained, started }) => {
      setEnv('HOME', credsDir);
      const { createEcsRunState } = await import('../../../src/local/ecs-task-runner.js');
      vi.mocked(createEcsRunState).mockReturnValueOnce({
        network: { networkName: 'n', networkId: 'a'.repeat(64), sidecarContainerId: 'b'.repeat(64) },
        forwarders: [],
        startedContainers: started,
        dockerVolumeNames: [],
      } as never);
      // The runner's retain branch: it consults the hook and stops nothing.
      cleanupEcsRunMock.mockImplementationOnce(
        async (_state: unknown, opts: { retainTask: () => boolean }) => {
          opts.retainTask();
        }
      );
      const guards = (): number =>
        process.listeners('exit').length +
        process.listeners('SIGINT').filter((l) => l.name === 'cdkdProfileCredentialsGuard').length;
      const guardsBefore = guards();
      const { getLogger } = await import('../../../src/utils/logger.js');
      const info = vi.spyOn(getLogger(), 'info');
      let output: string;
      try {
        await runTask(['--keep-running']);
        output = info.mock.calls.map(([message]) => message).join('\n');
      } finally {
        info.mockRestore();
      }
      const mounted = (
        runEcsTaskMock.mock.calls[0]?.[1] as { profileCredentialsFile?: { hostPath: string } }
      ).profileCredentialsFile!;
      expect(existsSync(mounted.hostPath)).toBe(retained);
      expect(guards(), 'a guard is left behind').toBe(guardsBefore);
      if (retained) {
        const { readTask, taskIds } = await import(
          '../../../src/local/ecs-task-runner/detached-record.js'
        );
        expect(readTask(taskIds()[0]!)!.profileDir).toBe(path.dirname(mounted.hostPath));
        expect(output).toContain(`stays at ${mounted.hostPath} until stop-task`);
      }
    }
  );

  it.each(['--detach', '--keep-running'])(
    'KEEPS the wiring files the containers mount under %s, and records them (go-to-k/cdkd#8401)',
    async (flag) => {
      setEnv('HOME', credsDir);
      const ca = path.join(credsDir, 'ca.pem');
      writeFileSync(ca, rootCertificates[0]!);
      if (flag === '--keep-running') {
        // The retain hook records the run's own state: give it a retainable one.
        const { createEcsRunState } = await import('../../../src/local/ecs-task-runner.js');
        vi.mocked(createEcsRunState).mockReturnValueOnce({
          network: { networkName: 'n', networkId: 'a'.repeat(64), sidecarContainerId: 'b'.repeat(64) },
          forwarders: [],
          startedContainers: [{ name: 'app', id: 'c'.repeat(64) }],
          dockerVolumeNames: [],
        } as never);
      }
      await (flag === '--detach'
        ? runTask(['--detach', '--ca-bundle', ca])
        : runTask(['--keep-running', '--ca-bundle', ca]));
      if (flag === '--keep-running') {
        const options = cleanupEcsRunMock.mock.calls[0]![1] as { retainTask: () => boolean };
        expect(options.retainTask()).toBe(true);
      }
      const wiring = await vi.importActual<CdkLocalInternal>('cdk-local/internal');
      const mount = wiring.getActiveWorkloadAwsWiring()!.mounts[0]!.hostPath;
      // The dispose cdkd's exit hook runs.
      wiring.setActiveWorkloadAwsWiring(undefined);
      expect(existsSync(mount)).toBe(true);
      const { readTask, taskIds, removeWiringDirs } = await import(
        '../../../src/local/ecs-task-runner/detached-record.js'
      );
      const record = readTask(taskIds()[0]!)!;
      expect(record.wiringDirs).toEqual([path.dirname(mount)]);
      removeWiringDirs(record);
      expect(existsSync(path.dirname(mount))).toBe(false);
    }
  );

  it.each(['--detach', '--keep-running'])(
    'KEEPS and NAMES the wiring files under %s when no task record can be written (go-to-k/cdkd#8401)',
    async (flag) => {
      setEnv('HOME', credsDir);
      const ca = path.join(credsDir, 'ca.pem');
      writeFileSync(ca, rootCertificates[0]!);
      const { dockerEngine } = await import('../../../src/local/detached-tasks.js');
      vi.mocked(dockerEngine).mockRejectedValueOnce(new Error('unsupported format'));
      if (flag === '--keep-running') {
        // The retain hook keeps the files only for a run that started a container.
        const { createEcsRunState } = await import('../../../src/local/ecs-task-runner.js');
        vi.mocked(createEcsRunState).mockReturnValueOnce({
          containers: [],
          entries: new Map(),
          startedContainers: [{ name: 'app', id: 'c'.repeat(64) }],
        } as never);
      }
      const { getLogger } = await import('../../../src/utils/logger.js');
      const info = vi.spyOn(getLogger(), 'info');
      // Named before the health wait: a ^C during it exits with no later notice.
      let atWait = '';
      waitSpy.fn.mockImplementationOnce(async () => {
        atWait = info.mock.calls.map(([message]) => message).join('\n');
        return undefined as never;
      });
      let output: string;
      try {
        await (flag === '--detach'
        ? runTask(['--detach', '--ca-bundle', ca])
        : runTask(['--keep-running', '--ca-bundle', ca]));
        if (flag === '--keep-running') {
          // The retain hook the run's cleanup consults before keeping the containers.
          const options = cleanupEcsRunMock.mock.calls[0]![1] as { retainTask: () => boolean };
          expect(options.retainTask()).toBe(true);
        }
        output = info.mock.calls.map(([message]) => message).join('\n');
      } finally {
        info.mockRestore();
      }
      const wiring = await vi.importActual<CdkLocalInternal>('cdk-local/internal');
      const dir = path.dirname(wiring.getActiveWorkloadAwsWiring()!.mounts[0]!.hostPath);
      // The dispose cdkd's exit hook runs.
      wiring.setActiveWorkloadAwsWiring(undefined);
      expect(existsSync(dir)).toBe(true);
      expect(output).toContain(dir);
      if (flag === "--detach") expect(atWait).toContain(dir);
      wiring.removeKeptWorkloadTempDir(dir);
    }
  );

  it('keeps NOTHING under --keep-running when no container started and no task record can be written (go-to-k/cdkd#8401)', async () => {
    setEnv('HOME', credsDir);
    const ca = path.join(credsDir, 'ca.pem');
    writeFileSync(ca, rootCertificates[0]!);
    const { dockerEngine } = await import('../../../src/local/detached-tasks.js');
    vi.mocked(dockerEngine).mockRejectedValueOnce(new Error('unsupported format'));
    const { getLogger } = await import('../../../src/utils/logger.js');
    const info = vi.spyOn(getLogger(), 'info');
    let output: string;
    try {
      await runTask(['--keep-running', '--ca-bundle', ca]);
      const options = cleanupEcsRunMock.mock.calls[0]![1] as { retainTask: () => boolean };
      options.retainTask();
      output = info.mock.calls.map(([message]) => message).join('\n');
    } finally {
      info.mockRestore();
    }
    const wiring = await vi.importActual<CdkLocalInternal>('cdk-local/internal');
    const dir = path.dirname(wiring.getActiveWorkloadAwsWiring()!.mounts[0]!.hostPath);
    // The dispose cdkd's exit hook runs takes the files: nothing mounts them.
    wiring.setActiveWorkloadAwsWiring(undefined);
    expect(existsSync(dir)).toBe(false);
    expect(output).not.toContain(dir);
  });

  it('the double-^C force-exit leaves the credentials file to its exit listener', async () => {
    // Issue [#3410](https://github.com/go-to-k/cdkd/issues/3410). The second ^C
    // calls `process.exit(130)`, which runs no `finally` and awaits nothing --
    // so `cleanup()` never fires and the mode-0600 tmpdir survives with live
    // AWS credentials in it. The old message said only "container cleanup
    // skipped", naming the containers an operator can already find in
    // `docker ps` and saying nothing about the one artifact nothing reports.
    //
    // DRIVEN THROUGH THE REAL HANDLER, not by asserting the source. The handler
    // is taken off `process` rather than re-emitted with `process.emit`, so no
    // unrelated `SIGINT` listener in the run is invoked; the body registers it
    // BEFORE `runEcsTask`, and `channels` is assigned between the two, so by
    // the time this mock runs both exist -- which is exactly the state a real
    // double-^C during the run would find.
    const exitCodes: number[] = [];
    const stderrChunks: string[] = [];
    const realExit = process.exit;
    const realWrite = process.stderr.write;
    // REPLACED, not spied: vitest's console interception sits on the console
    // object, and the subject writes to `process.stderr` directly.
    (process as unknown as { exit: (code?: number) => void }).exit = (code?: number): void => {
      exitCodes.push(code ?? 0);
    };
    (process.stderr as unknown as { write: (c: string) => boolean }).write = (
      chunk: string
    ): boolean => {
      stderrChunks.push(String(chunk));
      return true;
    };

    let hostPath: string | undefined;
    try {
      runEcsTaskMock.mockImplementation(
        (_task: unknown, runOpts: { profileCredentialsFile?: { hostPath: string } }) => {
          hostPath = runOpts.profileCredentialsFile?.hostPath;
          if (hostPath) createdCredsDirs.add(path.dirname(hostPath));
          const handler = commandListener('SIGINT');
          expect(handler, 'the command body registered no SIGINT handler').toBeDefined();
          handler!();
          handler!();
          return Promise.resolve({
            state: { network: { networkName: 'cdkd-unit-net' } },
            exitCode: 0,
            essentialContainerName: undefined,
          });
        }
      );

      await runTask();
    } finally {
      (process as unknown as { exit: typeof realExit }).exit = realExit;
      (process.stderr as unknown as { write: typeof realWrite }).write = realWrite;
    }

    // BOUND THE ARM before reading what it printed: without this the case is
    // satisfied by a body that never reached the force-exit at all.
    expect(hostPath, 'no credentials file was mounted, so there is nothing to strand').toBeDefined();
    const forceExit = stderrChunks.find((c) => c.includes('Force-exit on second ^C'));
    expect(forceExit, `no force-exit line in ${JSON.stringify(stderrChunks)}`).toBeDefined();

    // `process.exit` runs the writer's exit listener, which removes the file or names it itself.
    expect(forceExit).not.toContain(hostPath!);
    expect(forceExit).not.toContain('NOT removed');
    expect(exitCodes).toContain(130);
  });

  it('says NOTHING about a credentials file on force-exit when --profile is absent', async () => {
    // The other direction, and the one an unconditional sentence would break:
    // with no `--profile` there is no file, and a message naming `undefined`
    // sends an operator looking for a path that never existed. This is also
    // what makes the case above discriminate -- without it, a builder returning
    // a constant string would satisfy every assertion there.
    const exitCodes: number[] = [];
    const stderrChunks: string[] = [];
    const realExit = process.exit;
    const realWrite = process.stderr.write;
    (process as unknown as { exit: (code?: number) => void }).exit = (code?: number): void => {
      exitCodes.push(code ?? 0);
    };
    (process.stderr as unknown as { write: (c: string) => boolean }).write = (
      chunk: string
    ): boolean => {
      stderrChunks.push(String(chunk));
      return true;
    };

    try {
      runEcsTaskMock.mockImplementation(
        (_task: unknown, runOpts: { profileCredentialsFile?: { hostPath: string } }) => {
          expect(runOpts.profileCredentialsFile).toBeUndefined();
          const handler = commandListener('SIGINT');
          handler!();
          handler!();
          return Promise.resolve({
            state: { network: { networkName: 'cdkd-unit-net' } },
            exitCode: 0,
            essentialContainerName: undefined,
          });
        }
      );

      const cmd = createLocalRunTaskCommand();
      cmd.exitOverride();
      await cmd.parseAsync(['CdkdUnitStack/TaskDef'], { from: 'user' });
    } finally {
      (process as unknown as { exit: typeof realExit }).exit = realExit;
      (process.stderr as unknown as { write: typeof realWrite }).write = realWrite;
    }

    const forceExit = stderrChunks.find((c) => c.includes('Force-exit on second ^C'));
    expect(forceExit, 'the force-exit arm did not run').toBeDefined();
    expect(forceExit).not.toContain('credentials file');
    expect(forceExit).not.toContain('undefined');
    expect(exitCodes).toContain(130);
  });

  it('disposes the credentials file from the hook that runs before the log drain', async () => {
    // Issue #4480: `cleanupEcsRun` now waits (bounded) for the containers'
    // log followers after `docker stop`. A second ^C in that wait force-exits,
    // so the file goes as soon as the containers are stopped, from the hook,
    // not after the whole teardown.
    let hostPath: string | undefined;
    let presentBeforeHook: boolean | undefined;
    let goneAfterHook: boolean | undefined;
    runEcsTaskMock.mockImplementation(
      (_task: unknown, runOpts: { profileCredentialsFile?: { hostPath: string } }) => {
        hostPath = runOpts.profileCredentialsFile?.hostPath;
        if (hostPath) createdCredsDirs.add(path.dirname(hostPath));
        return Promise.resolve({
          state: { network: { networkName: 'cdkd-unit-net' } },
          exitCode: 0,
          essentialContainerName: undefined,
        });
      }
    );
    cleanupEcsRunMock.mockImplementation(
      async (_state: unknown, opts: { afterContainersStopped?: () => Promise<void> }) => {
        presentBeforeHook = hostPath !== undefined && existsSync(hostPath);
        await opts.afterContainersStopped?.();
        goneAfterHook = hostPath !== undefined && !existsSync(path.dirname(hostPath));
      }
    );

    await runTask();

    expect(hostPath, 'no credentials file was mounted').toBeDefined();
    expect(presentBeforeHook).toBe(true);
    expect(goneAfterHook).toBe(true);
  });

  it('still disposes the credentials file when cleanupEcsRun throws before the hook', async () => {
    let hostPath: string | undefined;
    runEcsTaskMock.mockImplementation(
      (_task: unknown, runOpts: { profileCredentialsFile?: { hostPath: string } }) => {
        hostPath = runOpts.profileCredentialsFile?.hostPath;
        if (hostPath) createdCredsDirs.add(path.dirname(hostPath));
        return Promise.resolve({
          state: { network: { networkName: 'cdkd-unit-net' } },
          exitCode: 0,
          essentialContainerName: undefined,
        });
      }
    );
    cleanupEcsRunMock.mockRejectedValue(new Error('docker daemon went away'));

    await runTask();

    expect(hostPath, 'no credentials file was mounted').toBeDefined();
    expect(existsSync(path.dirname(hostPath!))).toBe(false);
  });

  // Issue #3361: the `cleanup failed:` catch rendered the rejection with
  // `err instanceof Error ? err.message : String(err)`, and `String()` THROWS
  // for a null-prototype object -- so the catch itself threw, `cleanup()`
  // rejected, and the dispose after it (the one covering a `cleanupEcsRun`
  // that threw before its hook) never ran, stranding the credentials file.
  it('still disposes the credentials file when cleanupEcsRun rejects with a value String() cannot convert', async () => {
    let hostPath: string | undefined;
    runEcsTaskMock.mockImplementation(
      (_task: unknown, runOpts: { profileCredentialsFile?: { hostPath: string } }) => {
        hostPath = runOpts.profileCredentialsFile?.hostPath;
        if (hostPath) createdCredsDirs.add(path.dirname(hostPath));
        return Promise.resolve({
          state: { network: { networkName: 'cdkd-unit-net' } },
          exitCode: 0,
          essentialContainerName: undefined,
        });
      }
    );
    cleanupEcsRunMock.mockRejectedValue(Object.create(null));

    await runTask();

    expect(hostPath, 'no credentials file was mounted').toBeDefined();
    expect(existsSync(path.dirname(hostPath!))).toBe(false);
  });

  // Issue #4480: the credentials file is removed right after `docker stop`,
  // BEFORE the bounded log drain. A second ^C in the drain must not claim the
  // file is still there; one that lands before the dispose must still name it.
  it.each([
    { when: 'after the credentials were disposed', afterDispose: true },
    { when: 'before the credentials were disposed', afterDispose: false },
  ])('a second ^C $when does not name the file', async ({ afterDispose }) => {
    const stderrChunks: string[] = [];
    const realExit = process.exit;
    const realWrite = process.stderr.write;
    const realOut = process.stdout.write;
    (process as unknown as { exit: (code?: number) => void }).exit = (): void => undefined;
    (process.stdout as unknown as { write: (c: string, ...rest: unknown[]) => boolean }).write = (
      _chunk: string,
      ...rest: unknown[]
    ): boolean => {
      const cb = rest.find((a): a is () => void => typeof a === 'function');
      if (cb) cb();
      return true;
    };
    (process.stderr as unknown as { write: (c: string, ...rest: unknown[]) => boolean }).write = (
      chunk: string,
      ...rest: unknown[]
    ): boolean => {
      stderrChunks.push(String(chunk));
      const cb = rest.find((a): a is () => void => typeof a === 'function');
      if (cb) cb();
      return true;
    };
    let hostPath: string | undefined;
    const sigint = (): void => {
      commandListener('SIGINT')!();
    };
    cleanupEcsRunMock.mockImplementation(
      async (_state: unknown, opts: { afterContainersStopped?: () => Promise<void> }) => {
        if (afterDispose) {
          await opts.afterContainersStopped?.();
          sigint(); // the second ^C, during the drain
        } else {
          // Yield first: a real ^C arrives on a later tick, once the
          // single-flight cleanup promise is assigned.
          await Promise.resolve();
          sigint(); // the second ^C, before docker stop finished
          await opts.afterContainersStopped?.();
        }
      }
    );
    try {
      runEcsTaskMock.mockImplementation(
        (_task: unknown, runOpts: { profileCredentialsFile?: { hostPath: string } }) => {
          hostPath = runOpts.profileCredentialsFile?.hostPath;
          if (hostPath) createdCredsDirs.add(path.dirname(hostPath));
          sigint(); // the first ^C starts the teardown
          return Promise.resolve({
            state: { network: { networkName: 'cdkd-unit-net' } },
            exitCode: 0,
            essentialContainerName: undefined,
          });
        }
      );
      await runTask();
    } finally {
      (process as unknown as { exit: typeof realExit }).exit = realExit;
      (process.stderr as unknown as { write: typeof realWrite }).write = realWrite;
      (process.stdout as unknown as { write: typeof realOut }).write = realOut;
    }

    expect(hostPath, 'no credentials file was mounted').toBeDefined();
    const forceExit = stderrChunks.find((c) => c.includes('Force-exit on second ^C'));
    expect(forceExit, `no force-exit line in ${JSON.stringify(stderrChunks)}`).toBeDefined();
    expect(forceExit).not.toContain('NOT removed');
    expect(forceExit).not.toContain(hostPath!);
  });

  it('flushes stdout and stderr after the cleanup and before the single-^C exit', async () => {
    // Issue #4480. The cleanup drains the containers' `docker logs -f`
    // followers onto our stdout / stderr, and `process.exit` drops writes still
    // queued on a pipe, so the handler hands both streams to the OS first.
    const events: string[] = [];
    const realExit = process.exit;
    const realOut = process.stdout.write;
    const realErr = process.stderr.write;
    let exited!: () => void;
    const exitCalled = new Promise<void>((r) => {
      exited = r;
    });
    (process as unknown as { exit: (code?: number) => void }).exit = (code?: number): void => {
      events.push(`exit:${String(code)}`);
      exited();
    };
    const recorder =
      (name: string) =>
      (chunk: string | Uint8Array, ...rest: unknown[]): boolean => {
        if (String(chunk) === '') events.push(`flush:${name}`);
        const cb = rest.find((a): a is () => void => typeof a === 'function');
        if (cb) cb();
        return true;
      };
    (process.stdout as unknown as { write: unknown }).write = recorder('stdout');
    (process.stderr as unknown as { write: unknown }).write = recorder('stderr');
    cleanupEcsRunMock.mockImplementation(async () => {
      events.push('cleanup');
    });

    try {
      runEcsTaskMock.mockImplementation(async () => {
        const handler = commandListener('SIGINT');
        expect(handler, 'the command body registered no SIGINT handler').toBeDefined();
        handler!();
        await exitCalled;
        return {
          state: { network: { networkName: 'cdkd-unit-net' } },
          exitCode: 0,
          essentialContainerName: undefined,
        };
      });

      await runTask();
    } finally {
      (process as unknown as { exit: typeof realExit }).exit = realExit;
      (process.stdout as unknown as { write: typeof realOut }).write = realOut;
      (process.stderr as unknown as { write: typeof realErr }).write = realErr;
    }

    const exitAt = events.indexOf('exit:130');
    expect(exitAt, JSON.stringify(events)).toBeGreaterThan(0);
    const beforeExit = events.slice(0, exitAt);
    expect(beforeExit[0], JSON.stringify(events)).toBe('cleanup');
    expect(beforeExit).toContain('flush:stdout');
    expect(beforeExit).toContain('flush:stderr');
  });

  // Issue #4495: the runner rejects with `EcsTaskInterruptedError` once a ^C's
  // cleanup has begun mid-step. That is the ^C's exit (130), not an error.
  it.each([
    { kind: 'interrupted', interrupted: true, closingError: false },
    {
      kind: 'a docker failure while the ^C tears down',
      interrupted: true,
      closingError: true,
    },
    { kind: 'any other runner error', interrupted: false, closingError: false },
  ])('a runner rejection that is $kind', async ({ interrupted, closingError }) => {
    const { EcsTaskInterruptedError, EcsTaskRunnerError } = await import(
      '../../../src/local/ecs-task-runner.js'
    );
    const exits: number[] = [];
    const realExit = process.exit;
    const realOut = process.stdout.write;
    const realErr = process.stderr.write;
    const stderrChunks: string[] = [];
    (process as unknown as { exit: (code?: number) => void }).exit = (code?: number): void => {
      exits.push(code ?? 0);
    };
    const sink =
      (into?: string[]) =>
      (chunk: string | Uint8Array, ...rest: unknown[]): boolean => {
        into?.push(String(chunk));
        const cb = rest.find((a): a is () => void => typeof a === 'function');
        if (cb) cb();
        return true;
      };
    (process.stdout as unknown as { write: unknown }).write = sink();
    (process.stderr as unknown as { write: unknown }).write = sink(stderrChunks);
    let error: unknown;
    // As the real teardown does, the ^C's cleanup marks the run closing.
    cleanupEcsRunMock.mockImplementation(async (state: { closing?: boolean }) => {
      state.closing = true;
    });
    try {
      runEcsTaskMock.mockImplementation(async (_task: unknown, _opts: unknown, state) => {
        if (interrupted) {
          commandListener('SIGINT')!();
          await new Promise((r) => setImmediate(r));
          if (closingError) throw new EcsTaskRunnerError('cdkd-unit-network-gone');
          throw new EcsTaskInterruptedError();
        }
        throw new EcsTaskRunnerError('cdkd-unit-runner-failure');
      });
      await runTask().catch((err: unknown) => {
        error = err;
      });
      await new Promise((r) => setImmediate(r));
    } finally {
      (process as unknown as { exit: typeof realExit }).exit = realExit;
      (process.stdout as unknown as { write: typeof realOut }).write = realOut;
      (process.stderr as unknown as { write: typeof realErr }).write = realErr;
    }

    expect(error).toBeUndefined();
    // `handleError` reports any other rejection and exits 1.
    expect(exits).toEqual(interrupted ? [130] : [1]);
    if (interrupted) {
      expect(stderrChunks.join('')).not.toContain(
        closingError ? 'cdkd-unit-network-gone' : 'Interrupted'
      );
    }
    expect(cleanupEcsRunMock).toHaveBeenCalledTimes(1);
  });

  it('writes and mounts NOTHING when --profile is absent', async () => {
    // The gate's other arm. Without it every assertion above is satisfied by a
    // body that writes a credentials file unconditionally — which would mount
    // the caller's ambient identity into a container that asked for none.
    const cmd = createLocalRunTaskCommand();
    cmd.exitOverride();
    await cmd.parseAsync(['CdkdUnitStack/TaskDef'], { from: 'user' });

    // BOUND THE ARM before asserting its outcome. Without this the case is
    // satisfied by a body that threw before reaching `runEcsTask` at all --
    // `mock.calls[0]` is then `undefined` and the optional chain yields
    // `undefined`, which is exactly what the assertion wants. "No file was
    // mounted" and "nothing ran" are different verdicts.
    expect(runEcsTaskMock, 'the command body never reached runEcsTask').toHaveBeenCalledTimes(1);
    const runOpts = runEcsTaskMock.mock.calls[0]?.[1] as {
      profileCredentialsFile?: unknown;
    };
    expect(runOpts.profileCredentialsFile).toBeUndefined();
  });
});

describe('localRunTaskCommand body: --aws-emulator (go-to-k/cdkd#6132)', () => {
  const EMULATOR_KEYS = { accessKeyId: 'EMULATORKEY000000000', secretAccessKey: 'emu-secret' };
  afterEach(async () => {
    const { setActiveWorkloadAwsWiring } = await import('cdk-local/internal');
    setActiveWorkloadAwsWiring(undefined);
    callOrder.length = 0;
  });

  it('activates the wiring with the options BEFORE --role-arn, then serves only the emulator keys and writes no --profile file', async () => {
    const { setActiveWorkloadAwsWiring } = await import('cdk-local/internal');
    activateMock.mockImplementationOnce(async () => {
      callOrder.push('activate');
      setActiveWorkloadAwsWiring({
        mode: 'emulator',
        env: {},
        scrubEnvKeys: [],
        mounts: [],
        loopbackPorts: [],
        probeHealth: false,
        emulatorCredentials: EMULATOR_KEYS,
        dispose: () => {},
      });
    });
    await runTask(['--aws-emulator']);
    expect(activateMock).toHaveBeenCalledWith(
      expect.objectContaining({ awsEmulator: true, profile: PROFILE_NAME })
    );
    expect(callOrder.slice(0, 2)).toEqual(['activate', 'role-arn']);
    expect(runEcsTaskMock, 'the command body never reached runEcsTask').toHaveBeenCalledTimes(1);
    const runOpts = runEcsTaskMock.mock.calls[0]?.[1] as {
      profileCredentialsFile?: unknown;
      taskCredentials?: { accessKeyId: string };
    };
    expect(runOpts.profileCredentialsFile).toBeUndefined();
    expect(runOpts.taskCredentials?.accessKeyId).toBe(EMULATOR_KEYS.accessKeyId);
    expect(mountedBytes).toBeUndefined();
  });
});

describe('localRunTaskCommand body: SIGTERM tears down what SIGINT does (go-to-k/cdkd#6285)', () => {
  // `kill`, `timeout`, an IDE stop button and a CI cancellation send SIGTERM.
  // With only a SIGINT handler armed, Node's default terminate skipped the
  // teardown and left the task containers and the per-task docker network
  // behind; the network's subnet then refused the next run.
  //
  // The handler is taken off `process` rather than re-emitted, so no unrelated
  // listener in the vitest worker runs (see the double-^C case above).
  function fire(signal: 'SIGINT' | 'SIGTERM'): void {
    const handler = commandListener(signal);
    expect(handler, `the command body registered no ${signal} handler`).toBeDefined();
    handler!();
  }

  function captureProcess(): {
    exits: number[];
    stderr: string[];
    exitCalled: Promise<void>;
    restore: () => void;
  } {
    const exits: number[] = [];
    const stderr: string[] = [];
    let exited!: () => void;
    const exitCalled = new Promise<void>((r) => {
      exited = r;
    });
    const realExit = process.exit;
    const realOut = process.stdout.write;
    const realErr = process.stderr.write;
    (process as unknown as { exit: (code?: number) => void }).exit = (code?: number): void => {
      exits.push(code ?? 0);
      exited();
    };
    const sink =
      (into?: string[]) =>
      (chunk: string | Uint8Array, ...rest: unknown[]): boolean => {
        into?.push(String(chunk));
        const cb = rest.find((a): a is () => void => typeof a === 'function');
        if (cb) cb();
        return true;
      };
    (process.stdout as unknown as { write: unknown }).write = sink();
    (process.stderr as unknown as { write: unknown }).write = sink(stderr);
    return {
      exits,
      stderr,
      exitCalled,
      restore: (): void => {
        (process as unknown as { exit: typeof realExit }).exit = realExit;
        (process.stdout as unknown as { write: typeof realOut }).write = realOut;
        (process.stderr as unknown as { write: typeof realErr }).write = realErr;
      },
    };
  }

  const RESULT = {
    state: { network: { networkName: 'cdkd-unit-net' } },
    exitCode: 0,
    essentialContainerName: undefined,
  };

  it('a SIGTERM runs the teardown, then exits 143', async () => {
    const io = captureProcess();
    const events: string[] = [];
    cleanupEcsRunMock.mockImplementation(async () => {
      events.push('cleanup');
    });
    try {
      runEcsTaskMock.mockImplementation(async () => {
        fire('SIGTERM');
        await io.exitCalled;
        events.push(`exit:${String(io.exits[0])}`);
        return RESULT;
      });
      await runTask();
    } finally {
      io.restore();
    }

    expect(events[0], JSON.stringify(events)).toBe('cleanup');
    expect(io.exits[0]).toBe(143);
    // The `finally` re-enters the same single-flight teardown: one run.
    expect(cleanupEcsRunMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    { first: 'SIGTERM', second: 'SIGTERM', label: 'second SIGTERM', code: 143 },
    { first: 'SIGINT', second: 'SIGTERM', label: 'a second signal (SIGTERM)', code: 143 },
    { first: 'SIGTERM', second: 'SIGINT', label: 'a second signal (^C)', code: 130 },
  ] as const)(
    'a $second after a $first is the second signal: force-exit $code',
    async ({ first, second, label, code }) => {
      const io = captureProcess();
      let hostPath: string | undefined;
      try {
        runEcsTaskMock.mockImplementation(
          (_task: unknown, runOpts: { profileCredentialsFile?: { hostPath: string } }) => {
            hostPath = runOpts.profileCredentialsFile?.hostPath;
            if (hostPath) createdCredsDirs.add(path.dirname(hostPath));
            fire(first);
            fire(second);
            return Promise.resolve(RESULT);
          }
        );
        await runTask();
      } finally {
        io.restore();
      }

      const forceExit = io.stderr.find((c) => c.includes(`Force-exit on ${label}`));
      expect(forceExit, `no force-exit line in ${JSON.stringify(io.stderr)}`).toBeDefined();
      expect(hostPath).toBeDefined();
      expect(forceExit).not.toContain(hostPath!);
      // The force-exit is the FIRST exit: it does not wait for the teardown.
      expect(io.exits[0]).toBe(code);
    }
  );

  it.each(['SIGINT', 'SIGTERM'] as const)(
    'a %s while the credentials file is being written: the teardown removes it, and no container starts',
    async (signal) => {
      // go-to-k/cdkd#8421 review: the teardown read the file off `channels`,
      // which is assigned only once the write resolves, so a signal inside the
      // write left the file behind after the teardown had already finished.
      const io = captureProcess();
      let dir: string | undefined;
      onCredsDirCreated.hook = (hostPath): void => {
        onCredsDirCreated.hook = undefined;
        dir = hostPath;
        fire(signal);
      };
      try {
        await runTask();
        await io.exitCalled;
      } finally {
        onCredsDirCreated.hook = undefined;
        io.restore();
      }
      expect(dir, 'the case never reached the write').toBeDefined();
      const tmpdirOfFile = path.dirname(dir!);
      createdCredsDirs.add(tmpdirOfFile);
      expect(
        existsSync(tmpdirOfFile),
        `the credentials tmpdir ${tmpdirOfFile} survived the teardown`
      ).toBe(false);
      expect(runEcsTaskMock).not.toHaveBeenCalled();
      expect(io.exits[0]).toBe(signal === 'SIGINT' ? 130 : 143);
    }
  );

  it('a signal before the credentials resolution starts: it never starts, so nothing is written', async () => {
    // go-to-k/cdkd#8421 review: the teardown found neither `channels` nor a
    // resolution in flight, and the body then started one anyway.
    const io = captureProcess();
    resolveChannelsSpy.mockClear();
    assumeHook.hook = (): void => {
      assumeHook.hook = undefined;
      fire('SIGINT');
    };
    try {
      await runTask(['--assume-task-role', 'arn:aws:iam::000000000000:role/UnitRole']);
      await io.exitCalled;
    } finally {
      assumeHook.hook = undefined;
      io.restore();
    }
    expect(resolveChannelsSpy).not.toHaveBeenCalled();
    expect(runEcsTaskMock).not.toHaveBeenCalled();
    expect(io.exits[0]).toBe(130);
  });

  it('a signal during an await after the credentials resolved (the host-gateway probe): no container starts, the file goes', async () => {
    // go-to-k/cdkd#8421 review: the start was guarded right after the
    // resolution, and the awaits after that guard let a signal through.
    const io = captureProcess();
    const { resolveHostGatewayExtraHosts } = await import('../../../src/local/docker-version.js');
    let hostPath: string | undefined;
    onCredsDirCreated.hook = (p): void => {
      onCredsDirCreated.hook = undefined;
      hostPath = p;
    };
    vi.mocked(resolveHostGatewayExtraHosts).mockImplementationOnce(async () => {
      fire('SIGINT');
      return [];
    });
    try {
      await runTask();
      await io.exitCalled;
    } finally {
      onCredsDirCreated.hook = undefined;
      io.restore();
    }
    expect(hostPath, 'the case never wrote the file').toBeDefined();
    createdCredsDirs.add(path.dirname(hostPath!));
    expect(runEcsTaskMock).not.toHaveBeenCalled();
    expect(existsSync(path.dirname(hostPath!))).toBe(false);
    expect(io.exits[0]).toBe(130);
  });

  it('removes its SIGTERM listener when the run ends', async () => {
    const before = process.listeners('SIGTERM').length;
    let during: number | undefined;
    runEcsTaskMock.mockImplementation(async () => {
      during = process.listeners('SIGTERM').filter(
        (l) => l.name !== 'cdkdProfileCredentialsGuard'
      ).length;
      return RESULT;
    });
    await runTask();

    expect(during).toBe(before + 1);
    expect(process.listeners('SIGTERM').length).toBe(before);
  });
});

describe('localRunTaskCommand body: --host-port', () => {
  it('hands the runner a task whose port mapping carries the moved host port', async () => {
    const { resolveEcsTaskTarget } = await import('../../../src/local/ecs-task-resolver.js');
    const resolved = vi.mocked(resolveEcsTaskTarget)(
      undefined as never,
      undefined as never,
      undefined as never
    );
    resolved.containers[0]!.portMappings = [{ containerPort: 80, protocol: 'tcp' }];
    vi.mocked(resolveEcsTaskTarget).mockReturnValueOnce(resolved);

    await runTask(['--host-port', '80=8080']);

    const [task, runOpts] = runEcsTaskMock.mock.calls[0] as [
      { containers: Array<{ portMappings: Array<{ hostPort?: number }> }> },
      { hostPortOverrides?: Record<number, number> },
    ];
    expect(task.containers[0]?.portMappings[0]?.hostPort).toBe(8080);
    expect(runOpts.hostPortOverrides).toEqual({ 80: 8080 });
  });
});
