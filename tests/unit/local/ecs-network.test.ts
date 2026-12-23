import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  METADATA_ENDPOINT_IP,
  buildEndpointSubnet,
  buildMetadataEnv,
  createTaskNetwork,
  destroyTaskNetwork,
  newTaskNetworkName,
  taskSidecarName,
} from '../../../src/local/ecs-network.js';
import { resetFinchArgvWarningsForTest } from '../../../src/utils/docker-cmd.js';
import { getLogger } from '../../../src/utils/logger.js';

const AMD64_IMAGE = 'amazon/amazon-ecs-local-container-endpoints:latest-amd64';
const ARM64_IMAGE = 'amazon/amazon-ecs-local-container-endpoints:latest-arm64';

const AMD64_SIDECAR = { image: AMD64_IMAGE, platform: 'linux/amd64' };
const ARM64_SIDECAR = { image: ARM64_IMAGE, platform: 'linux/arm64' };

// The mock must handle BOTH 3-arg (execFile(cmd, args, cb)) AND 4-arg
// (execFile(cmd, args, opts, cb)) forms because promisify(execFile) uses
// the 3-arg form internally. See memory: mock_execfile_3and4arg.
const captured = vi.hoisted<{
  engineArch: string;
  spawned: string[][];
  calls: { cmd: string; args: string[]; opts?: { env?: NodeJS.ProcessEnv } }[];
  // Issue #2440: per-test failure injection. Invoked with the REAL
  // `(cmd, args)` so a fixture can build Node's actual execFile message
  // from the argv the code under test really produced.
  failFor?: (cmd: string, args: string[]) => (Error & { stderr?: string }) | undefined;
}>(() => ({ engineArch: 'amd64', spawned: [], calls: [] }));

vi.mock('node:child_process', async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  return {
    ...actual,
    execFile: (
      cmd: string,
      args: string[],
      a3: unknown,
      a4?: (err: Error | null, res: { stdout: string; stderr: string }) => void
    ) => {
      captured.calls.push({
        cmd,
        args,
        opts: typeof a3 === 'function' ? undefined : (a3 as { env?: NodeJS.ProcessEnv }),
      });
      const cb = typeof a3 === 'function' ? (a3 as typeof a4)! : a4!;
      const injected = captured.failFor?.(cmd, args);
      if (injected) {
        cb(injected, { stdout: '', stderr: injected.stderr ?? '' });
        return { kill: (): void => {} } as unknown as ReturnType<typeof actual.execFile>;
      }
      // docker network create / docker run / docker rm / docker network rm /
      // docker pull all succeed with a synthetic id when applicable.
      const isRun = args[0] === 'run';
      const stdout = isRun
        ? 'sidecar-id-fake\n'
        : args[0] === 'version'
          ? `${captured.engineArch}\n`
          : '';
      cb(null, { stdout, stderr: '' });
      return { kill: (): void => {} } as unknown as ReturnType<typeof actual.execFile>;
    },
    spawn: (_cmd: string, args: string[]) => {
      captured.spawned.push(args);
      // pullImage falls through to spawn for runCaptured. Return a fake
      // proc that fires close(0) on next tick.
      const handlers: Record<string, ((arg?: unknown) => void)[]> = {};
      const proc = {
        stdout: { on: (e: string, h: (chunk: Buffer) => void) => { (handlers['stdout-' + e] = handlers['stdout-' + e] || []).push(h as unknown as typeof handlers[string][number]); } },
        stderr: { on: (e: string, h: (chunk: Buffer) => void) => { (handlers['stderr-' + e] = handlers['stderr-' + e] || []).push(h as unknown as typeof handlers[string][number]); } },
        on: (e: string, h: (arg?: unknown) => void) => { (handlers[e] = handlers[e] || []).push(h); },
        once: (e: string, h: (arg?: unknown) => void) => { (handlers[e] = handlers[e] || []).push(h); },
      };
      setImmediate(() => handlers['close']?.forEach((h) => h(0)));
      return proc as never;
    },
  };
});

beforeEach(() => {
  captured.calls = [];
  captured.spawned = [];
  captured.failFor = undefined;
  captured.engineArch = 'amd64';
});

/** The engine probe is cached per module instance. */
async function freshEcsNetwork(): Promise<typeof import('../../../src/local/ecs-network.js')> {
  vi.resetModules();
  return import('../../../src/local/ecs-network.js');
}

describe('resolveMetadataEndpointImage', () => {
  const archDescriptor = Object.getOwnPropertyDescriptor(process, 'arch')!;
  const setHostArch = (value: string): void => {
    Object.defineProperty(process, 'arch', { ...archDescriptor, value });
  };

  afterEach(() => {
    Object.defineProperty(process, 'arch', archDescriptor);
  });

  it.each([
    ['arm64', 'x64', ARM64_SIDECAR],
    ['aarch64', 'x64', ARM64_SIDECAR],
    ['amd64', 'arm64', AMD64_SIDECAR],
    ['x86_64', 'arm64', AMD64_SIDECAR],
  ])('follows the engine (%s) over the host (%s)', async (engineArch, hostArch, expected) => {
    captured.engineArch = engineArch;
    setHostArch(hostArch);
    expect(await (await freshEcsNetwork()).resolveMetadataEndpointImage()).toEqual(expected);
  });

  it.each([
    ['arm64', ARM64_SIDECAR],
    ['x64', AMD64_SIDECAR],
  ])('falls back to the host (%s) when the engine does not report it', async (hostArch, expected) => {
    setHostArch(hostArch);
    captured.engineArch = '<no value>';
    expect(await (await freshEcsNetwork()).resolveMetadataEndpointImage()).toEqual(expected);

    captured.failFor = () => new Error("can't evaluate field Arch");
    expect(await (await freshEcsNetwork()).resolveMetadataEndpointImage()).toEqual(expected);
  });

  it('probes the engine once per process', async () => {
    const { resolveMetadataEndpointImage } = await freshEcsNetwork();
    await Promise.all([resolveMetadataEndpointImage(), resolveMetadataEndpointImage()]);
    await resolveMetadataEndpointImage();
    expect(captured.calls.map((c) => c.args)).toEqual([
      ['version', '--format', '{{.Server.Arch}}'],
    ]);
  });
});

describe('buildMetadataEnv', () => {
  it('emits ECS_CONTAINER_METADATA_URI_V4 and v3 at the well-known IP', () => {
    const env = buildMetadataEnv({ containerName: 'app' });
    expect(env.ECS_CONTAINER_METADATA_URI_V4).toBe(`http://${METADATA_ENDPOINT_IP}/v4/app`);
    expect(env.ECS_CONTAINER_METADATA_URI).toBe(`http://${METADATA_ENDPOINT_IP}/v3/app`);
    expect(env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI).toBeUndefined();
  });

  // go-to-k/cdkd#5763: the sidecar's `/role/<arn>` route answers 404 for an
  // ARN path; it holds the already-assumed credentials, served at `/creds`.
  it('points the credentials URI at the sidecar /creds route when roleArn is set', () => {
    const env = buildMetadataEnv({
      containerName: 'app',
      roleArn: 'arn:aws:iam::123:role/Foo',
    });
    expect(env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI).toBe('/creds');
  });

  it('refuses a task role on a sidecar away from 169.254.170.2 (SDKs read credentials only there)', () => {
    expect(() =>
      buildMetadataEnv({
        containerName: 'app',
        roleArn: 'arn:aws:iam::123:role/Foo',
        sidecarIp: '169.254.171.2',
      })
    ).toThrow(/needs the metadata sidecar at 169\.254\.170\.2.*put it at 169\.254\.171\.2/);
  });

  it('accepts an explicit 169.254.170.2 sidecarIp with a task role', () => {
    const env = buildMetadataEnv({
      containerName: 'app',
      roleArn: 'arn:aws:iam::123:role/Foo',
      sidecarIp: METADATA_ENDPOINT_IP,
    });
    expect(env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI).toBe('/creds');
  });

  it('forwards region when supplied', () => {
    expect(buildMetadataEnv({ containerName: 'a', region: 'us-east-2' }).AWS_REGION).toBe('us-east-2');
  });

  it('honors a per-replica sidecarIp override (used by cdkd local start-service)', () => {
    const env = buildMetadataEnv({ containerName: 'web', sidecarIp: '169.254.171.2' });
    expect(env.ECS_CONTAINER_METADATA_URI_V4).toBe('http://169.254.171.2/v4/web');
    expect(env.ECS_CONTAINER_METADATA_URI).toBe('http://169.254.171.2/v3/web');
  });
});

describe('buildEndpointSubnet', () => {
  it('returns the default AWS-documented subnet for octet 170', () => {
    expect(buildEndpointSubnet(170)).toEqual({
      cidr: '169.254.170.0/24',
      sidecarIp: '169.254.170.2',
    });
  });

  it('walks subsequent /24 ranges per replica index', () => {
    expect(buildEndpointSubnet(171)).toEqual({
      cidr: '169.254.171.0/24',
      sidecarIp: '169.254.171.2',
    });
    expect(buildEndpointSubnet(254)).toEqual({
      cidr: '169.254.254.0/24',
      sidecarIp: '169.254.254.2',
    });
  });

  it('rejects out-of-range subnetOctet values', () => {
    expect(() => buildEndpointSubnet(0)).toThrow(/must be an integer in 1\.\.254/);
    expect(() => buildEndpointSubnet(255)).toThrow(/must be an integer in 1\.\.254/);
    expect(() => buildEndpointSubnet(-1)).toThrow(/must be an integer in 1\.\.254/);
  });

  it('rejects non-integer subnetOctet values', () => {
    expect(() => buildEndpointSubnet(170.5)).toThrow(/must be an integer/);
  });
});

describe('createTaskNetwork / destroyTaskNetwork', () => {
  it('labels the network and the sidecar on behalf of the retained task', async () => {
    const taskId = 'a'.repeat(32);
    await createTaskNetwork({taskId,skipPull:true});
    const created = captured.calls.filter(({args}) => args[0] !== 'version');
    expect(created).toHaveLength(2);
    for (const {args} of created) {
      expect(args[args.indexOf('--label')+1]).toBe(`io.cdkd.task-id=${taskId}`);
    }
  });

  it.each([
    ['arm64', ARM64_SIDECAR],
    ['amd64', AMD64_SIDECAR],
  ])('pulls and runs the %s sidecar with a matching --platform', async (arch, expected) => {
    captured.engineArch = arch;
    await (await freshEcsNetwork()).createTaskNetwork({ skipPull: false });
    const runArgs = captured.calls.find((c) => c.args[0] === 'run')!.args;
    expect(runArgs.at(-1)).toBe(expected.image);
    expect(runArgs[runArgs.indexOf('--platform') + 1]).toBe(expected.platform);
    expect(captured.spawned).toContainEqual([
      'pull',
      '--platform',
      expected.platform,
      expected.image,
    ]);
  });

  it('creates the network and starts the sidecar with cred env vars', async () => {
    const net = await createTaskNetwork({
      cluster: 'cdkd-local',
      credentials: {
        accessKeyId: 'AKIAFAKEKEYID',
        secretAccessKey: 'super-secret-value-xyz',
        sessionToken: 'session-token-abc',
      },
      skipPull: true,
    });
    expect(net.networkName).toMatch(/^cdkd-local-task-/);
    expect(net.sidecarContainerId).toBe('sidecar-id-fake');

    // Find the docker network create call:
    const networkCreate = captured.calls.find(
      (c) => c.args[0] === 'network' && c.args[1] === 'create'
    );
    expect(networkCreate?.args).toContain('--subnet');

    // Find the sidecar docker run call:
    const runCall = captured.calls.find((c) => c.args[0] === 'run');
    expect(runCall).toBeDefined();
    expect(runCall!.args.join(' ')).toContain(AMD64_IMAGE);
    expect(runCall!.args.join(' ')).toContain('--ip');
    expect(runCall!.args.join(' ')).toContain(METADATA_ENDPOINT_IP);
    // Credentials are passed value-LESS on argv (`-e AWS_ACCESS_KEY_ID`) and
    // their values go through the spawn env, so they never land on
    // `/proc/<pid>/cmdline` (issue #2183). CLUSTER (non-credential) stays inline.
    expect(runCall!.args).toContain('AWS_ACCESS_KEY_ID');
    expect(runCall!.args).toContain('AWS_SECRET_ACCESS_KEY');
    expect(runCall!.args).toContain('AWS_SESSION_TOKEN');
    const joined = runCall!.args.join(' ');
    expect(joined).toContain('CLUSTER=cdkd-local');
    expect(joined).not.toContain('AKIAFAKEKEYID');
    expect(joined).not.toContain('super-secret-value-xyz');
    expect(joined).not.toContain('session-token-abc');
    // ...and are handed to docker through the spawn env instead:
    expect(runCall!.opts?.env?.['AWS_ACCESS_KEY_ID']).toBe('AKIAFAKEKEYID');
    expect(runCall!.opts?.env?.['AWS_SECRET_ACCESS_KEY']).toBe('super-secret-value-xyz');
    expect(runCall!.opts?.env?.['AWS_SESSION_TOKEN']).toBe('session-token-abc');
  });

  // Issue #4495: the runner names the network up front, so a ^C landing inside
  // this call can still remove the network and its sidecar by name.
  it('creates the network and the sidecar under a caller-chosen networkName', async () => {
    const networkName = newTaskNetworkName('cdkd-unit');
    expect(networkName).toMatch(/^cdkd-unit-task-[0-9a-f]{8}$/);
    const net = await createTaskNetwork({ prefix: 'ignored', networkName, skipPull: true });
    expect(net.networkName).toBe(networkName);
    const create = captured.calls.find((c) => c.args[0] === 'network' && c.args[1] === 'create');
    expect(create?.args.at(-1)).toBe(networkName);
    const run = captured.calls.find((c) => c.args[0] === 'run')!;
    expect(run.args[run.args.indexOf('--name') + 1]).toBe(taskSidecarName(networkName));
    expect(taskSidecarName(networkName)).toBe(`${networkName}-metadata`);
  });

  it('without a networkName, names a fresh network from the prefix', async () => {
    const a = await createTaskNetwork({ prefix: 'cdkd-unit', skipPull: true });
    const b = await createTaskNetwork({ prefix: 'cdkd-unit', skipPull: true });
    expect(a.networkName).toMatch(/^cdkd-unit-task-[0-9a-f]{8}$/);
    expect(a.networkName).not.toBe(b.networkName);
  });

  it('destroyTaskNetwork is idempotent on undefined', async () => {
    await expect(destroyTaskNetwork(undefined)).resolves.toBeUndefined();
  });

  it('destroyTaskNetwork runs docker rm and docker network rm', async () => {
    captured.calls = [];
  captured.spawned = [];
    await destroyTaskNetwork({
      networkName: 'cdkd-local-task-abc',
      sidecarContainerId: 'sid',
      sidecarIp: '169.254.170.2',
    });
    const rmCalls = captured.calls.filter((c) => c.args[0] === 'rm' || c.args[0] === 'network');
    expect(rmCalls.length).toBeGreaterThanOrEqual(2);
  });
});


// =====================================================================
// issue #2440 — the sidecar failure text must not echo the argv
// =====================================================================
// `sidecarArgs` carries `-e CLUSTER=<value>` (the AWS credentials travel as
// value-less `-e KEY`, so they are already off the argv). `execFile` folds
// the whole command line into `err.message` — shape measured on Node
// 24.15.0 — and the sidecar's error path fell through to it whenever docker
// died without writing stderr.
describe('createTaskNetwork — sidecar failure redaction (issue #2440)', () => {
  it('masks -e VALUES in the thrown message while keeping the diagnostic', async () => {
    captured.failFor = (cmd, args) =>
      args[0] === 'run'
        ? Object.assign(new Error(`Command failed: ${cmd} ${args.join(' ')}\n`), { stderr: '' })
        : undefined;

    let message = '';
    try {
      await createTaskNetwork({
        prefix: 'cdkd-local',
        cluster: 'prod-cluster-acct-42',
        skipPull: true,
        credentials: {
          accessKeyId: 'AKIAEXAMPLE',
          secretAccessKey: 'do-not-leak-me',
          sessionToken: 'session-token-secret',
        },
      });
    } catch (err) {
      message = (err as Error).message;
    }

    expect(message).toContain('Failed to start metadata-endpoints sidecar: Command failed:');
    expect(message).toContain('-e CLUSTER=***');
    expect(message).not.toContain('prod-cluster-acct-42');
    expect(message).not.toContain('do-not-leak-me');
    expect(message).not.toContain('session-token-secret');
    // The credential claim is asserted against the ARGV, not the message.
    // `expect(message).toContain('-e AWS_SECRET_ACCESS_KEY')` cannot tell
    // "never on the argv" from "was on the argv and got redacted" — the
    // redacted form `-e AWS_SECRET_ACCESS_KEY=***` contains that substring
    // too. Only the recorded call discriminates.
    const runCall = captured.calls.find((c) => c.args[0] === 'run');
    expect(runCall).toBeDefined();
    expect(runCall!.args).toContain('AWS_SECRET_ACCESS_KEY');
    expect(runCall!.args.some((a) => a.startsWith('AWS_SECRET_ACCESS_KEY='))).toBe(false);
    expect(runCall!.args.some((a) => a.includes('do-not-leak-me'))).toBe(false);
    // Non-value-bearing argv survives: it is the diagnostic.
    expect(message).toContain(AMD64_IMAGE);
    expect(message).toContain(`--ip ${METADATA_ENDPOINT_IP}`);
  });
});

// Issue #3600: under finch on macOS / Windows the sidecar's value-less
// credential flags reach the limactl argv as `-e KEY=<value>`. The sidecar is
// still started (credentials are warned about, not refused).
describe('createTaskNetwork under finch on macOS (issue #3600)', () => {
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
  let savedDocker: string | undefined;

  beforeEach(() => {
    savedDocker = process.env['CDK_DOCKER'];
    resetFinchArgvWarningsForTest();
    Object.defineProperty(process, 'platform', { ...platformDescriptor, value: 'darwin' });
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', platformDescriptor);
    if (savedDocker === undefined) delete process.env['CDK_DOCKER'];
    else process.env['CDK_DOCKER'] = savedDocker;
    vi.restoreAllMocks();
  });

  const credentials = {
    accessKeyId: 'AKIAFAKEKEYID',
    secretAccessKey: 'super-secret-value-xyz',
    sessionToken: 'session-token-abc',
  };

  it('starts the sidecar and warns naming the credential keys, not their values', async () => {
    process.env['CDK_DOCKER'] = 'finch';
    const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => undefined);
    await createTaskNetwork({ cluster: 'cdkd-local', credentials, skipPull: true });
    expect(captured.calls.some((c) => c.args[0] === 'run')).toBe(true);
    const msg = warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(msg).toContain('CDK_DOCKER=finch on macOS / Windows puts the values of');
    expect(msg).toContain('AWS_SECRET_ACCESS_KEY');
    expect(msg).not.toContain('super-secret-value-xyz');
  });

  it('does not warn under docker', async () => {
    process.env['CDK_DOCKER'] = 'docker';
    const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => undefined);
    await createTaskNetwork({ cluster: 'cdkd-local', credentials, skipPull: true });
    expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).not.toContain('CDK_DOCKER=finch');
  });
});
