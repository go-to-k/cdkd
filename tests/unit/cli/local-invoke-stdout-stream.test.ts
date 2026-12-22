import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StackInfo } from '../../../src/synthesis/assembly-reader.js';
import type { ResolvedZipLambda } from '../../../src/local/lambda-resolver.js';

/**
 * The logger must stay unmocked: these cases depend on which console method ConsoleLogger.emit
 * picks.
 */

const mocks = vi.hoisted(() => ({
  synthesize: vi.fn(),
  resolveApp: vi.fn(),
  resolveLambdaTarget: vi.fn(),
  ensureDockerAvailable: vi.fn(),
  pullImage: vi.fn(),
  pickFreePort: vi.fn(),
  runDetached: vi.fn(),
  followContainerLogs: vi.fn(),
  killAndDrainContainerLogs: vi.fn(),
  removeContainer: vi.fn(),
  resolveHostGatewayExtraHosts: vi.fn(),
  waitForRieReady: vi.fn(),
  invokeRie: vi.fn(),
  stsSend: vi.fn(),
}));

vi.mock('../../../src/synthesis/synthesizer.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/synthesis/synthesizer.js')>();
  return {
    ...actual,
    Synthesizer: vi.fn(() => ({ synthesize: mocks.synthesize })),
  };
});

vi.mock('../../../src/cli/config-loader.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/cli/config-loader.js')>();
  return { ...actual, resolveApp: (cliApp?: string) => mocks.resolveApp(cliApp) };
});

vi.mock('../../../src/local/lambda-resolver.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/local/lambda-resolver.js')>();
  return { ...actual, resolveLambdaTarget: mocks.resolveLambdaTarget };
});

vi.mock('../../../src/local/docker-runner.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/local/docker-runner.js')>();
  return {
    ...actual,
    ensureDockerAvailable: mocks.ensureDockerAvailable,
    pullImage: mocks.pullImage,
    pickFreePort: mocks.pickFreePort,
    runDetached: mocks.runDetached,
    followContainerLogs: mocks.followContainerLogs,
    killAndDrainContainerLogs: mocks.killAndDrainContainerLogs,
    removeContainer: mocks.removeContainer,
  };
});

vi.mock('../../../src/local/docker-version.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/local/docker-version.js')>();
  return { ...actual, resolveHostGatewayExtraHosts: mocks.resolveHostGatewayExtraHosts };
});

vi.mock('@aws-sdk/client-sts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-sts')>();
  return {
    ...actual,
    STSClient: vi.fn(() => ({ send: mocks.stsSend, destroy: vi.fn() })),
  };
});

vi.mock('../../../src/local/rie-client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/local/rie-client.js')>();
  return {
    ...actual,
    waitForRieReady: mocks.waitForRieReady,
    invokeRie: mocks.invokeRie,
  };
});

import { createLocalCommand } from '../../../src/cli/commands/local-invoke.js';
import {
  CONTAINER_LATE_TOKEN,
  CONTAINER_STDERR_TOKEN,
  CONTAINER_STDOUT_TOKEN,
  installFakeDockerLogs,
  waitForContainerOutput,
} from '../_fake-docker-logs.js';
import { getLogger, releaseStdoutForPayload } from '../../../src/utils/logger.js';
import { resetAwsClientDefaults } from '../../../src/utils/aws-client-defaults.js';

const CHATTER = 'Bundling asset LocalStack/EchoHandler/Code/Stage...';
const PAYLOAD = '{"statusCode":200,"body":"lane2410-local-invoke-response"}';
const ROLE_ARN = 'arn:aws:iam::111122223333:role/cdkd-local-invoke-stream-reader';
const ASSUMED_LINE = `Assumed role ${ROLE_ARN}`;

let codeDir: string;

function makeStack(): StackInfo {
  return {
    artifactId: 'LocalStack',
    stackName: 'LocalStack',
    displayName: 'LocalStack',
    template: { Resources: {} },
    dependencyNames: [],
    region: 'us-east-1',
    account: '111111111111',
  } as unknown as StackInfo;
}

function makeZipLambda(): ResolvedZipLambda {
  return {
    kind: 'zip',
    stack: makeStack(),
    logicalId: 'EchoHandler',
    resource: { Type: 'AWS::Lambda::Function', Properties: {} },
    memoryMb: 128,
    timeoutSec: 3,
    layers: [],
    runtime: 'nodejs20.x',
    handler: 'index.handler',
    codePath: codeDir,
    architecture: 'x86_64',
  } as unknown as ResolvedZipLambda;
}

interface Streams {
  stdout: string;
  stderr: string;
  error: unknown;
}

let live: { out: string[]; err: string[]; seq: string[] } | undefined;
let lastSeq: string[] = [];

async function runInvoke(args: string[]): Promise<Streams> {
  const out: string[] = [];
  const err: string[] = [];
  const seq: string[] = [];
  live = { out, err, seq };
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]): boolean => {
    const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8');
    out.push(text);
    seq.push(text === '' ? 'flush-out' : `out:${text}`);
    const cb = rest.find((a): a is () => void => typeof a === 'function');
    if (cb) cb();
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]): boolean => {
    const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8');
    err.push(text);
    seq.push(text === '' ? 'flush' : `err:${text}`);
    const cb = rest.find((a): a is () => void => typeof a === 'function');
    if (cb) cb();
    return true;
  }) as typeof process.stderr.write;
  const toFd1 = (line: unknown): void => void out.push(`${String(line)}\n`);
  const toFd2 = (line: unknown): void => void err.push(`${String(line)}\n`);
  const consoleSpies = [
    vi.spyOn(console, 'log').mockImplementation(toFd1),
    vi.spyOn(console, 'info').mockImplementation(toFd1),
    vi.spyOn(console, 'debug').mockImplementation(toFd1),
    vi.spyOn(console, 'warn').mockImplementation(toFd2),
    vi.spyOn(console, 'error').mockImplementation(toFd2),
  ];

  let error: unknown;
  try {
    const local = createLocalCommand();
    local.exitOverride();
    for (const sub of local.commands) sub.exitOverride();
    await local.parseAsync(['invoke', ...args], { from: 'user' });
  } catch (e) {
    error = e;
  } finally {
    for (const spy of consoleSpies) spy.mockRestore();
    process.stdout.write = origOut;
    process.stderr.write = origErr;
    live = undefined;
    lastSeq = seq;
  }
  return { stdout: out.join(''), stderr: err.join(''), error };
}

describe('local invoke keeps stdout to the response payload (issue #2410)', () => {
  let envBefore: Record<string, string | undefined>;

  beforeEach(() => {
    envBefore = {
      AWS_ACCESS_KEY_ID: process.env['AWS_ACCESS_KEY_ID'],
      AWS_SECRET_ACCESS_KEY: process.env['AWS_SECRET_ACCESS_KEY'],
      AWS_SESSION_TOKEN: process.env['AWS_SESSION_TOKEN'],
    };
    codeDir = mkdtempSync(join(tmpdir(), 'cdkd-lane2410-code-'));
    writeFileSync(join(codeDir, 'index.js'), 'exports.handler = async () => ({});\n');

    for (const m of Object.values(mocks)) m.mockReset();
    mocks.resolveApp.mockReturnValue('node app.js');
    mocks.synthesize.mockImplementation(async () => {
      getLogger().child('AppExecutor').info(CHATTER);
      return { stacks: [makeStack()], assemblyDir: 'cdk.out' };
    });
    mocks.resolveLambdaTarget.mockImplementation(() => makeZipLambda());
    mocks.ensureDockerAvailable.mockResolvedValue(undefined);
    mocks.pullImage.mockResolvedValue(undefined);
    mocks.pickFreePort.mockResolvedValue(19410);
    mocks.runDetached.mockResolvedValue('cdkd-local-lane2410');
    mocks.followContainerLogs.mockReturnValue({
      stop: () => undefined,
      drain: async () => true,
    });
    mocks.killAndDrainContainerLogs.mockResolvedValue(undefined);
    mocks.removeContainer.mockResolvedValue(undefined);
    mocks.resolveHostGatewayExtraHosts.mockResolvedValue([]);
    mocks.waitForRieReady.mockResolvedValue(undefined);
    mocks.invokeRie.mockResolvedValue({ payload: JSON.parse(PAYLOAD), raw: PAYLOAD });
    mocks.stsSend.mockResolvedValue({
      Credentials: {
        AccessKeyId: 'AKIA_LANE2410_TEST',
        SecretAccessKey: 'secret-lane2410-test',
        SessionToken: 'token-lane2410-test',
        Expiration: new Date('2030-01-01T00:00:00.000Z'),
      },
    });
  });

  afterEach(() => {
    // The real applyRoleArnIfSet publishes credentials process-wide; reset them or later cases
    // inherit them.
    resetAwsClientDefaults();
    rmSync(codeDir, { recursive: true, force: true });
    for (const [k, v] of Object.entries(envBefore)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    releaseStdoutForPayload();
    getLogger().setLevel('info');
  });

  it('leaves stdout to the response payload alone, every status line on stderr', async () => {
    const { stdout, stderr, error } = await runInvoke(['LocalStack/EchoHandler', '--no-pull']);

    expect(error).toBeUndefined();

    expect(stdout).toBe(`${PAYLOAD}\n`);
    expect(JSON.parse(stdout)).toEqual({
      statusCode: 200,
      body: 'lane2410-local-invoke-response',
    });

    for (const line of [
      CHATTER,
      'Synthesizing CDK app...',
      'Target: LocalStack/EchoHandler (nodejs20.x)',
      'Starting container',
    ]) {
      expect(stderr).toContain(line);
      expect(stdout).not.toContain(line);
    }
  });

  it('--role-arn moves the real role-assumption notice to stderr, payload untouched', async () => {
    const { stdout, stderr, error } = await runInvoke([
      'LocalStack/EchoHandler',
      '--no-pull',
      '--role-arn',
      ROLE_ARN,
    ]);

    expect(error).toBeUndefined();
    expect(stdout).toBe(`${PAYLOAD}\n`);
    expect(stderr).toContain(ASSUMED_LINE);
    expect(stdout).not.toContain(ASSUMED_LINE);
  });

  it('an --assume-role warning lands on stderr exactly once, payload untouched', async () => {
    const { stdout, stderr, error } = await runInvoke([
      'LocalStack/EchoHandler',
      '--no-pull',
      '--assume-role',
    ]);

    expect(error).toBeUndefined();

    expect(stdout).toBe(`${PAYLOAD}\n`);
    expect(stderr).not.toContain('lane2410-local-invoke-response');

    const warnNeedle = '--assume-role passed without an ARN';
    expect(stderr.split(warnNeedle).length - 1).toBe(1);
    expect(stdout).not.toContain(warnNeedle);
    expect(stderr).toContain("pass the ARN explicitly: --assume-role '<arn>'.");
  });
  it.skipIf(process.platform === 'win32')(
    "moves the container's own stdout to stderr, payload alone on stdout",
    async () => {
      const actual = await vi.importActual<typeof import('../../../src/local/docker-runner.js')>(
        '../../../src/local/docker-runner.js'
      );
      mocks.followContainerLogs.mockImplementation(actual.followContainerLogs);
      mocks.killAndDrainContainerLogs.mockImplementation(actual.killAndDrainContainerLogs);
      mocks.invokeRie.mockImplementation(async () => {
        await waitForContainerOutput(() =>
          live ? live.out.join('') + live.err.join('') : ''
        );
        return { payload: JSON.parse(PAYLOAD), raw: PAYLOAD };
      });
      const fake = installFakeDockerLogs();
      let streams: Streams;
      try {
        streams = await runInvoke(['LocalStack/EchoHandler', '--no-pull']);
      } finally {
        fake.restore();
      }
      const { stdout, stderr, error } = streams;

      expect(error).toBeUndefined();
      expect(stdout).toBe(`${PAYLOAD}\n`);
      expect(stderr).toContain(`${CONTAINER_STDOUT_TOKEN}logs -f cdkd-local-lane2410`);
      expect(stderr).toContain(CONTAINER_STDERR_TOKEN);
    },
    20_000
  );

  it.skipIf(process.platform === 'win32')(
    "relays the container's late log line before the payload and before docker rm",
    async () => {
      const actual = await vi.importActual<typeof import('../../../src/local/docker-runner.js')>(
        '../../../src/local/docker-runner.js'
      );
      mocks.followContainerLogs.mockImplementation(actual.followContainerLogs);
      mocks.killAndDrainContainerLogs.mockImplementation(actual.killAndDrainContainerLogs);
      let seqAtRemove: string[] | undefined;
      mocks.removeContainer.mockImplementation(async () => {
        seqAtRemove = live ? [...live.seq] : undefined;
      });
      mocks.invokeRie.mockImplementation(async () => {
        await waitForContainerOutput(() =>
          live ? live.out.join('') + live.err.join('') : ''
        );
        return { payload: JSON.parse(PAYLOAD), raw: PAYLOAD };
      });
      const fake = installFakeDockerLogs();
      let streams: Streams;
      let seq: string[] = [];
      try {
        streams = await runInvoke(['LocalStack/EchoHandler', '--no-pull']);
        seq = lastSeq;
      } finally {
        fake.restore();
      }
      const { stdout, stderr, error } = streams;

      expect(error).toBeUndefined();
      expect(stdout).toBe(`${PAYLOAD}\n`);
      expect(stderr).toContain(CONTAINER_LATE_TOKEN);
      const late = seq.findIndex((e) => e.startsWith('err:') && e.includes(CONTAINER_LATE_TOKEN));
      const payload = seq.indexOf(`out:${PAYLOAD}\n`);
      expect(late).toBeGreaterThanOrEqual(0);
      expect(payload).toBeGreaterThan(late);
      expect(mocks.removeContainer).toHaveBeenCalledWith('cdkd-local-lane2410');
      expect(seqAtRemove?.some((e) => e.includes(CONTAINER_LATE_TOKEN))).toBe(true);
    },
    20_000
  );

  it.skipIf(process.platform === 'win32').each([
    { signal: 'SIGINT', code: 130 },
    { signal: 'SIGTERM', code: 143 },
  ])(
    'on $signal, relays the late log line before docker rm, and flushes stdio before process.exit($code)',
    async ({ signal, code }) => {
      const actual = await vi.importActual<typeof import('../../../src/local/docker-runner.js')>(
        '../../../src/local/docker-runner.js'
      );
      mocks.followContainerLogs.mockImplementation(actual.followContainerLogs);
      mocks.killAndDrainContainerLogs.mockImplementation(actual.killAndDrainContainerLogs);
      let seqAtRemove: string[] | undefined;
      mocks.removeContainer.mockImplementation(async () => {
        seqAtRemove = live ? [...live.seq] : undefined;
      });
      const onSpy = vi.spyOn(process, 'on');
      let seqAtExit: string[] | undefined;
      let exited!: () => void;
      const exitCalled = new Promise<void>((r) => {
        exited = r;
      });
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
        seqAtExit = live ? [...live.seq, `exit:${String(code)}`] : undefined;
        exited();
        return undefined as never;
      }) as typeof process.exit);
      mocks.invokeRie.mockImplementation(async () => {
        await waitForContainerOutput(() =>
          live ? live.out.join('') + live.err.join('') : ''
        );
        const call = onSpy.mock.calls.find(([event]) => event === signal);
        expect(call, `the command body registered no ${signal} handler`).toBeDefined();
        (call![1] as () => void)();
        await exitCalled;
        return { payload: JSON.parse(PAYLOAD), raw: PAYLOAD };
      });
      const fake = installFakeDockerLogs();
      try {
        await runInvoke(['LocalStack/EchoHandler', '--no-pull']);
      } finally {
        fake.restore();
        onSpy.mockRestore();
        exitSpy.mockRestore();
      }

      // mockRestore clears the spy's calls, so the exit is read from the transcript.
      const seq = seqAtExit ?? [];
      const late = seq.findIndex((e) => e.startsWith('err:') && e.includes(CONTAINER_LATE_TOKEN));
      const flush = seq.lastIndexOf('flush');
      expect(late).toBeGreaterThanOrEqual(0);
      expect(flush).toBeGreaterThan(late);
      expect(seq[seq.length - 1]).toBe(`exit:${code}`);
      expect(seqAtRemove?.some((e) => e.includes(CONTAINER_LATE_TOKEN))).toBe(true);
    },
    20_000
  );
  it.skipIf(process.platform === 'win32')(
    'on a failed invoke, relays the late line and flushes stdio before exit(1), handler kept',
    async () => {
      const actual = await vi.importActual<typeof import('../../../src/local/docker-runner.js')>(
        '../../../src/local/docker-runner.js'
      );
      mocks.followContainerLogs.mockImplementation(actual.followContainerLogs);
      mocks.killAndDrainContainerLogs.mockImplementation(actual.killAndDrainContainerLogs);
      const sigintBefore = process.listeners('SIGINT').length;
      const sigtermBefore = process.listeners('SIGTERM').length;
      let sigintAtRemove: number | undefined;
      let sigtermAtRemove: number | undefined;
      mocks.removeContainer.mockImplementation(async () => {
        sigintAtRemove = process.listeners('SIGINT').length;
        sigtermAtRemove = process.listeners('SIGTERM').length;
      });
      let seqAtExit: string[] | undefined;
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
        seqAtExit = live ? [...live.seq, `exit:${String(code)}`] : undefined;
        return undefined as never;
      }) as typeof process.exit);
      mocks.invokeRie.mockImplementation(async () => {
        await waitForContainerOutput(() =>
          live ? live.out.join('') + live.err.join('') : ''
        );
        throw new Error('lane4480 invoke timed out');
      });
      const fake = installFakeDockerLogs();
      try {
        await runInvoke(['LocalStack/EchoHandler', '--no-pull']);
      } finally {
        fake.restore();
        exitSpy.mockRestore();
      }

      const seq = seqAtExit ?? [];
      const late = seq.findIndex((e) => e.startsWith('err:') && e.includes(CONTAINER_LATE_TOKEN));
      expect(late).toBeGreaterThanOrEqual(0);
      expect(seq.lastIndexOf('flush')).toBeGreaterThan(late);
      expect(seq.lastIndexOf('flush-out')).toBeGreaterThan(late);
      expect(seq[seq.length - 1]).toBe('exit:1');
      expect(sigintAtRemove).toBe(sigintBefore + 1);
      expect(process.listeners('SIGINT').length).toBe(sigintBefore);
      expect(sigtermAtRemove).toBe(sigtermBefore + 1);
      expect(process.listeners('SIGTERM').length).toBe(sigtermBefore);
    },
    20_000
  );

  describe('a failure String() cannot convert does not stop the teardown (issue #3361)', () => {
    const PLACEHOLDER = 'a value that could not be converted to text';

    async function runInvokeNoExit(args: string[]): Promise<Streams & { exitCodes: unknown[] }> {
      const exitCodes: unknown[] = [];
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
        exitCodes.push(code);
        return undefined as never;
      }) as typeof process.exit);
      try {
        return { ...(await runInvoke(args)), exitCodes };
      } finally {
        exitSpy.mockRestore();
      }
    }

    it('a log drain rejecting with one still removes the container and writes the payload', async () => {
      mocks.killAndDrainContainerLogs.mockRejectedValue(Object.create(null));

      const { stdout, stderr, error, exitCodes } = await runInvokeNoExit([
        'LocalStack/EchoHandler',
        '--no-pull',
        '--verbose',
      ]);

      expect(error).toBeUndefined();
      expect(exitCodes).toEqual([]);
      expect(mocks.removeContainer).toHaveBeenCalledWith('cdkd-local-lane2410');
      expect(stdout).toContain(`${PAYLOAD}\n`);
      expect(stdout + stderr).toContain(`container log drain failed: ${PLACEHOLDER}`);
    });

    it('a docker rm rejecting with one is reported, and the rest of the cleanup still runs', async () => {
      mocks.removeContainer.mockRejectedValue(Object.create(null));

      const { stdout, stderr, error, exitCodes } = await runInvokeNoExit([
        'LocalStack/EchoHandler',
        '--no-pull',
        '--verbose',
      ]);

      expect(error).toBeUndefined();
      expect(exitCodes).toEqual([]);
      const transcript = stdout + stderr;
      expect(transcript).toContain(`removeContainer(cdkd-local-lane2410) failed: ${PLACEHOLDER}`);
      expect(transcript).not.toContain('cleanup failed:');
      // The stdio flush follows the disposes, so reaching it proves the rest of the cleanup ran.
      expect(lastSeq).toContain('flush');
    });
  });
});
