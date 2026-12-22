import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import type { StackInfo } from '../../../src/synthesis/assembly-reader.js';

/**
 * The logger must stay unmocked: these cases depend on which console method ConsoleLogger.emit
 * picks.
 */

const mocks = vi.hoisted(() => ({
  synthesize: vi.fn(),
  resolveApp: vi.fn(),
  ensureDockerAvailable: vi.fn(),
  pullImage: vi.fn(),
  pickFreePort: vi.fn(),
  runDetached: vi.fn(),
  followContainerLogs: vi.fn(),
  killAndDrainContainerLogs: vi.fn(),
  removeContainer: vi.fn(),
  waitForAgentCorePing: vi.fn(),
  invokeAgentCore: vi.fn(),
  invokeAgentCoreWs: vi.fn(),
  runAgentCoreWatchLoop: vi.fn(),
  mcpInvokeOnce: vi.fn(),
  a2aInvokeOnce: vi.fn(),
  stsSend: vi.fn(),
  softReloadAgentContainer: vi.fn(),
}));

const imagePlatforms = vi.hoisted(() => ({ seen: [] as string[] }));
vi.mock('../../../src/cli/commands/local-invoke-agentcore/image.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/cli/commands/local-invoke-agentcore/image.js')>();
  return {
    ...actual,
    resolveAgentCoreImage: (...args: Parameters<typeof actual.resolveAgentCoreImage>) => {
      imagePlatforms.seen.push(args[3]);
      return actual.resolveAgentCoreImage(...args);
    },
  };
});

// Lets a test stand in for target resolution; calls are 1-based.
const resolveHook = vi.hoisted(() => ({
  fn: undefined as ((call: number) => unknown | undefined) | undefined,
  calls: 0,
}));

vi.mock('../../../src/synthesis/synthesizer.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/synthesis/synthesizer.js')>();
  return {
    ...actual,
    Synthesizer: vi.fn(() => ({ synthesize: mocks.synthesize })),
  };
});

vi.mock('../../../src/local/agentcore-resolver.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/local/agentcore-resolver.js')>();
  return {
    ...actual,
    resolveAgentCoreTarget: (...args: Parameters<typeof actual.resolveAgentCoreTarget>) => {
      resolveHook.calls += 1;
      const stood = resolveHook.fn?.(resolveHook.calls);
      return stood ?? actual.resolveAgentCoreTarget(...args);
    },
  };
});

const stateProviderCalls = vi.hoisted(() => ({ n: 0 }));
vi.mock('../../../src/cli/commands/local-state-source.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/cli/commands/local-state-source.js')>();
  return {
    ...actual,
    createLocalStateProvider: (...args: Parameters<typeof actual.createLocalStateProvider>) => {
      stateProviderCalls.n += 1;
      return actual.createLocalStateProvider(...args);
    },
  };
});

vi.mock('../../../src/cli/config-loader.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/cli/config-loader.js')>();
  return { ...actual, resolveApp: (cliApp?: string) => mocks.resolveApp(cliApp) };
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

vi.mock('../../../src/local/agentcore-client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/local/agentcore-client.js')>();
  return {
    ...actual,
    waitForAgentCorePing: mocks.waitForAgentCorePing,
    invokeAgentCore: mocks.invokeAgentCore,
  };
});

vi.mock('../../../src/local/agentcore-mcp-client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/local/agentcore-mcp-client.js')>();
  return { ...actual, mcpInvokeOnce: mocks.mcpInvokeOnce };
});

vi.mock('../../../src/local/agentcore-a2a-client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/local/agentcore-a2a-client.js')>();
  return { ...actual, a2aInvokeOnce: mocks.a2aInvokeOnce };
});

vi.mock('../../../src/local/agentcore-ws-client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/local/agentcore-ws-client.js')>();
  return { ...actual, invokeAgentCoreWs: mocks.invokeAgentCoreWs };
});

vi.mock('../../../src/local/invoke-agentcore-watch-loop.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/local/invoke-agentcore-watch-loop.js')>();
  return {
    ...actual,
    runAgentCoreWatchLoop: mocks.runAgentCoreWatchLoop,
    softReloadAgentContainer: mocks.softReloadAgentContainer,
  };
});

vi.mock('@aws-sdk/client-sts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-sts')>();
  return {
    ...actual,
    STSClient: vi.fn(() => ({ send: mocks.stsSend, destroy: vi.fn() })),
  };
});

import {
  containerStartWait,
  createLocalInvokeAgentCoreCommand,
  emitResult,
  emitMcpResult,
  emitA2aResult,
  emitWsResult,
  WS_REPL_PROMPT,
} from '../../../src/cli/commands/local-invoke-agentcore.js';
import {
  getLogger,
  releaseStdoutForPayload,
  reserveStdoutForPayload,
} from '../../../src/utils/logger.js';
import { resetAwsClientDefaults } from '../../../src/utils/aws-client-defaults.js';
import {
  CONTAINER_LATE_TOKEN,
  CONTAINER_STDERR_TOKEN,
  CONTAINER_STDOUT_TOKEN,
  installFakeDockerLogs,
  waitForContainerOutput,
} from '../_fake-docker-logs.js';

const CHATTER = 'Bundling asset AgentStack/EchoAgent/Code/Stage...';
/** A non-ECR image tag, so resolveAgentCoreImage takes the plain pullImage arm. */
const AGENT_IMAGE = 'lane2410-agent:local';
const AGENT_PAYLOAD = '{"result":"lane2410-agentcore-response"}';
const REBUILT_ID = 'cdkd-agentcore-rebuilt-4480';
const ROLE_ARN = 'arn:aws:iam::111122223333:role/cdkd-agentcore-stream-reader';
const ASSUMED_LINE = `Assumed role ${ROLE_ARN}`;

interface Streams {
  stdout: string;
  stderr: string;
  error: unknown;
}

function makeStack(): StackInfo {
  return {
    artifactId: 'AgentStack',
    stackName: 'AgentStack',
    displayName: 'AgentStack',
    template: { Resources: {} },
    dependencyNames: [],
    region: 'us-east-1',
    account: '111111111111',
  } as unknown as StackInfo;
}

/**
 * Keep ContainerUri literal (plain pullImage) and omit AuthorizerConfiguration (no inbound-JWT
 * check).
 */
function makeAgentStack(protocol?: 'MCP' | 'A2A'): StackInfo {
  return {
    artifactId: 'AgentStack',
    stackName: 'AgentStack',
    displayName: 'AgentStack',
    template: {
      Resources: {
        EchoAgent: {
          Type: 'AWS::BedrockAgentCore::Runtime',
          Properties: {
            AgentRuntimeArtifact: { ContainerConfiguration: { ContainerUri: AGENT_IMAGE } },
            EnvironmentVariables: {},
            ...(protocol !== undefined && { ProtocolConfiguration: protocol }),
          },
        },
      },
    },
    dependencyNames: [],
    region: 'us-east-1',
    account: '111111111111',
  } as unknown as StackInfo;
}

let live: { out: string[]; err: string[]; seq: string[] } | undefined;
let lastSeq: string[] = [];

async function capture(body: () => Promise<void> | void): Promise<Streams> {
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
    await body();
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

async function runAgentCore(args: string[]): Promise<Streams> {
  return capture(async () => {
    const cmd = createLocalInvokeAgentCoreCommand();
    cmd.exitOverride();
    await cmd.parseAsync(args, { from: 'user' });
  });
}

describe('local invoke-agentcore keeps stdout to the agent response (issue #2410)', () => {
  let exitCodeBefore: typeof process.exitCode;
  let envBefore: Record<string, string | undefined>;
  let ttyBefore: { stdin: boolean | undefined; stdout: boolean | undefined };

  beforeEach(() => {
    exitCodeBefore = process.exitCode;
    envBefore = {
      AWS_ACCESS_KEY_ID: process.env['AWS_ACCESS_KEY_ID'],
      AWS_SECRET_ACCESS_KEY: process.env['AWS_SECRET_ACCESS_KEY'],
      AWS_SESSION_TOKEN: process.env['AWS_SESSION_TOKEN'],
    };
    ttyBefore = { stdin: process.stdin.isTTY, stdout: process.stdout.isTTY };

    for (const m of Object.values(mocks)) m.mockReset();
    mocks.resolveApp.mockReturnValue('node app.js');
    mocks.ensureDockerAvailable.mockResolvedValue(undefined);

    mocks.synthesize.mockImplementation(async () => {
      getLogger().child('AppExecutor').info(CHATTER);
      return { stacks: [makeAgentStack()], assemblyDir: 'cdk.out' };
    });
    mocks.pullImage.mockResolvedValue(undefined);
    mocks.pickFreePort.mockResolvedValue(19411);
    mocks.runDetached.mockResolvedValue('cdkd-agentcore-lane2410');
    mocks.followContainerLogs.mockReturnValue({
      stop: () => undefined,
      drain: async () => true,
    });
    mocks.killAndDrainContainerLogs.mockResolvedValue(undefined);
    mocks.removeContainer.mockResolvedValue(undefined);
    mocks.waitForAgentCorePing.mockResolvedValue(undefined);
    mocks.invokeAgentCore.mockResolvedValue({
      status: 200,
      contentType: 'application/json',
      raw: AGENT_PAYLOAD,
      streamed: false,
    });
    mocks.invokeAgentCoreWs.mockResolvedValue({ frames: 0 });
    mocks.runAgentCoreWatchLoop.mockImplementation(
      async (args: {
        hostPort: number;
        invokeOnce: (a: {
          hostPort: number;
          abortSignal: AbortSignal;
          firstIteration: boolean;
        }) => Promise<unknown>;
      }) => {
        await args.invokeOnce({
          hostPort: args.hostPort,
          abortSignal: new AbortController().signal,
          firstIteration: true,
        });
      }
    );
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
    process.exitCode = exitCodeBefore;
    for (const [k, v] of Object.entries(envBefore)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    process.stdin.isTTY = ttyBefore.stdin as boolean;
    process.stdout.isTTY = ttyBefore.stdout as boolean;
    releaseStdoutForPayload();
    getLogger().setLevel('info');
  });

  it('claims stdout at command ENTRY, so synth chatter never reaches it', async () => {
    mocks.synthesize.mockImplementation(async () => {
      getLogger().child('AppExecutor').info(CHATTER);
      return { stacks: [makeStack()], assemblyDir: 'cdk.out' };
    });

    const { stdout, stderr, error } = await capture(async () => {
      const cmd = createLocalInvokeAgentCoreCommand();
      cmd.exitOverride();
      await cmd.parseAsync(['AgentStack/EchoAgent'], { from: 'user' });
    });

    expect(error).toBeUndefined();
    expect(stderr).toContain(
      "AgentCoreResolutionError: Target 'AgentStack/EchoAgent' not found."
    );

    expect(stderr).toContain(CHATTER);
    expect(stdout).not.toContain(CHATTER);
    expect(stderr).toContain('Synthesizing CDK app...');
    expect(stdout).not.toContain('Synthesizing CDK app...');

    expect(stdout).toBe('');
  });

  it('puts the agent response on stdout and every status line on stderr', async () => {
    const { stdout, stderr, error } = await runAgentCore(['AgentStack:EchoAgent', '--no-pull']);

    expect(error).toBeUndefined();

    expect(stdout).toBe(`${AGENT_PAYLOAD}\n`);
    expect(JSON.parse(stdout)).toEqual({ result: 'lane2410-agentcore-response' });

    for (const line of [
      CHATTER,
      'Synthesizing CDK app...',
      'Target: AgentStack/EchoAgent',
      'Starting agent container',
    ]) {
      expect(stderr).toContain(line);
      expect(stdout).not.toContain(line);
    }
  });

  it.skipIf(process.platform === 'win32')(
    "moves the agent container's own stdout to stderr, response alone on stdout",
    async () => {
      const actual = await vi.importActual<typeof import('../../../src/local/docker-runner.js')>(
        '../../../src/local/docker-runner.js'
      );
      mocks.followContainerLogs.mockImplementation(actual.followContainerLogs);
      mocks.killAndDrainContainerLogs.mockImplementation(actual.killAndDrainContainerLogs);
      mocks.invokeAgentCore.mockImplementation(async () => {
        await waitForContainerOutput(() =>
          live ? live.out.join('') + live.err.join('') : ''
        );
        return { status: 200, contentType: 'application/json', raw: AGENT_PAYLOAD, streamed: false };
      });
      const fake = installFakeDockerLogs();
      let streams: Streams;
      try {
        streams = await runAgentCore(['AgentStack:EchoAgent', '--no-pull']);
      } finally {
        fake.restore();
      }
      const { stdout, stderr, error } = streams;

      expect(error).toBeUndefined();
      expect(stdout).toBe(`${AGENT_PAYLOAD}\n`);
      expect(stderr).toContain(`${CONTAINER_STDOUT_TOKEN}logs -f cdkd-agentcore-lane2410`);
      expect(stderr).toContain(CONTAINER_STDERR_TOKEN);
    },
    20_000
  );

  it.skipIf(process.platform === 'win32')(
    "relays the agent container's late log line before the response and before docker rm",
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
      mocks.invokeAgentCore.mockImplementation(async () => {
        await waitForContainerOutput(() =>
          live ? live.out.join('') + live.err.join('') : ''
        );
        return { status: 200, contentType: 'application/json', raw: AGENT_PAYLOAD, streamed: false };
      });
      const fake = installFakeDockerLogs();
      let streams: Streams;
      let seq: string[] = [];
      try {
        streams = await runAgentCore(['AgentStack:EchoAgent', '--no-pull']);
        seq = lastSeq;
      } finally {
        fake.restore();
      }
      const { stdout, stderr, error } = streams;

      expect(error).toBeUndefined();
      expect(stdout).toBe(`${AGENT_PAYLOAD}\n`);
      expect(stderr).toContain(CONTAINER_LATE_TOKEN);
      const late = seq.findIndex((e) => e.startsWith('err:') && e.includes(CONTAINER_LATE_TOKEN));
      const response = seq.findIndex((e) => e.startsWith('out:') && e.includes(AGENT_PAYLOAD));
      expect(late).toBeGreaterThanOrEqual(0);
      expect(response).toBeGreaterThan(late);
      expect(mocks.removeContainer).toHaveBeenCalledWith('cdkd-agentcore-lane2410');
      expect(seqAtRemove?.some((e) => e.includes(CONTAINER_LATE_TOKEN))).toBe(true);
    },
    20_000
  );

  describe.each([
    { arm: '--ws', args: ['--ws'], protocol: undefined, beforePayload: undefined, lastOut: true },
    { arm: 'MCP', args: [], protocol: 'MCP' as const, beforePayload: 'lane4480-mcp' },
    { arm: 'A2A', args: [], protocol: 'A2A' as const, beforePayload: 'lane4480-a2a' },
    { arm: '--watch (HTTP)', args: ['--watch'], protocol: undefined, beforePayload: undefined },
    { arm: '--ws --watch', args: ['--ws', '--watch'], protocol: undefined, beforePayload: undefined },
    {
      arm: '--watch rebuild',
      args: ['--watch'],
      protocol: undefined,
      beforePayload: undefined,
      rebuild: true,
    },
    {
      arm: '--ws --watch rebuild',
      args: ['--ws', '--watch'],
      protocol: undefined,
      beforePayload: undefined,
      rebuild: true,
    },
  ])('the $arm arm', ({ args, protocol, beforePayload, lastOut, rebuild }) => {
    it.skipIf(process.platform === 'win32')(
      'relays the late log line before its result and before docker rm',
      async () => {
        const actual = await vi.importActual<typeof import('../../../src/local/docker-runner.js')>(
          '../../../src/local/docker-runner.js'
        );
        mocks.followContainerLogs.mockImplementation(actual.followContainerLogs);
        mocks.killAndDrainContainerLogs.mockImplementation(actual.killAndDrainContainerLogs);
        mocks.synthesize.mockImplementation(async () => ({
          stacks: [makeAgentStack(protocol)],
          assemblyDir: 'cdk.out',
        }));
        const delivered = (): Promise<void> =>
          waitForContainerOutput(() => (live ? live.out.join('') + live.err.join('') : ''));
        mocks.invokeAgentCoreWs.mockImplementation(
          async (_h: string, _p: number, _e: unknown, options: { onMessage: (t: string) => void }) => {
            await delivered();
            options.onMessage('{"token":"lane4480-ws"}');
            return { frames: 1 };
          }
        );
        mocks.mcpInvokeOnce.mockImplementation(async () => {
          await delivered();
          return { raw: '{"jsonrpc":"2.0","result":"lane4480-mcp"}', ok: true };
        });
        mocks.a2aInvokeOnce.mockImplementation(async () => {
          await delivered();
          return { raw: '{"jsonrpc":"2.0","result":"lane4480-a2a"}', ok: true };
        });
        mocks.invokeAgentCore.mockImplementation(async () => {
          await delivered();
          return { status: 200, contentType: 'application/json', raw: AGENT_PAYLOAD, streamed: false };
        });
        if (rebuild) {
          mocks.runDetached
            .mockResolvedValueOnce('cdkd-agentcore-lane2410')
            .mockResolvedValueOnce(REBUILT_ID);
          mocks.runAgentCoreWatchLoop.mockImplementation(
            async (loop: { rebuild: () => Promise<unknown> }) => {
              await delivered();
              await loop.rebuild();
            }
          );
        }
        const removals: string[][] = [];
        mocks.removeContainer.mockImplementation(async () => {
          removals.push(live ? [...live.seq] : []);
        });
        const fake = installFakeDockerLogs();
        let error: unknown;
        let seq: string[] = [];
        try {
          ({ error } = await runAgentCore(['AgentStack:EchoAgent', '--no-pull', ...args]));
          seq = lastSeq;
        } finally {
          fake.restore();
        }

        expect(error).toBeUndefined();
        const late = seq.findIndex(
          (e) => e.startsWith('err:') && e.includes(CONTAINER_LATE_TOKEN)
        );
        expect(late).toBeGreaterThanOrEqual(0);
        if (beforePayload !== undefined) {
          const payload = seq.findIndex((e) => e.startsWith('out:') && e.includes(beforePayload));
          expect(payload).toBeGreaterThan(late);
        }
        if (lastOut === true) {
          const outs = seq.flatMap((e, i) => (e.startsWith('out:') ? [i] : []));
          expect(outs[outs.length - 1]).toBeGreaterThan(late);
        }
        const oldLate = `${CONTAINER_LATE_TOKEN}:cdkd-agentcore-lane2410`;
        expect(removals.length).toBeGreaterThan(0);
        expect(removals[0]!.some((e) => e.includes(oldLate))).toBe(true);
        if (rebuild) {
          const newLate = `${CONTAINER_LATE_TOKEN}:${REBUILT_ID}`;
          expect(removals[0]!.some((e) => e.includes(newLate))).toBe(false);
          expect(removals.length).toBe(2);
          expect(removals[1]!.some((e) => e.includes(newLate))).toBe(true);
        }
      },
      20_000
    );
  });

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
      mocks.invokeAgentCore.mockImplementation(async () => {
        await waitForContainerOutput(() =>
          live ? live.out.join('') + live.err.join('') : ''
        );
        const call = onSpy.mock.calls.find(([event]) => event === signal);
        expect(call, `the command body registered no ${signal} handler`).toBeDefined();
        (call![1] as () => void)();
        await exitCalled;
        return { status: 200, contentType: 'application/json', raw: AGENT_PAYLOAD, streamed: false };
      });
      const fake = installFakeDockerLogs();
      try {
        await runAgentCore(['AgentStack:EchoAgent', '--no-pull']);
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
      mocks.invokeAgentCore.mockImplementation(async () => {
        await waitForContainerOutput(() =>
          live ? live.out.join('') + live.err.join('') : ''
        );
        throw new Error('lane4480 invoke timed out');
      });
      const fake = installFakeDockerLogs();
      try {
        await runAgentCore(['AgentStack:EchoAgent', '--no-pull']);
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

  it('a ^C during a --watch rebuild starts no new container', async () => {
    const onSpy = vi.spyOn(process, 'on');
    let exited!: () => void;
    const exitCalled = new Promise<void>((r) => {
      exited = r;
    });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      exited();
      return undefined as never;
    }) as typeof process.exit);
    let rebuildError: unknown;
    mocks.runAgentCoreWatchLoop.mockImplementation(
      async (loop: { rebuild: () => Promise<unknown> }) => {
        const call = onSpy.mock.calls.find(([event]) => event === 'SIGINT');
        expect(call).toBeDefined();
        (call![1] as () => void)();
        try {
          await loop.rebuild();
        } catch (err) {
          rebuildError = err;
        }
        await exitCalled;
      }
    );
    try {
      await runAgentCore(['AgentStack:EchoAgent', '--no-pull', '--watch']);
    } finally {
      onSpy.mockRestore();
      exitSpy.mockRestore();
    }

    expect(String(rebuildError)).toContain('Interrupted during the --watch rebuild');
    expect(mocks.synthesize).toHaveBeenCalledTimes(1);
    expect(mocks.runDetached).toHaveBeenCalledTimes(1);
  });

  describe('a ^C after a --watch rebuild tore the old container down (issue #4488)', () => {
    const FIRST_ID = 'cdkd-agentcore-lane2410';
    let events: string[];
    let rebuildError: unknown;
    let onSpy: ReturnType<typeof vi.spyOn>;
    let exitSpy: ReturnType<typeof vi.spyOn>;
    let exitCalled: Promise<void>;
    let exited: () => void;
    let inRebuild: boolean;
    let flushedBeforeExit: boolean | undefined;

    // Runs from a timer, where a failed expect only shows as a timeout: record a missing handler,
    // assert later.
    const fireSigint = (): void => {
      const call = onSpy.mock.calls.find((args: unknown[]) => args[0] === 'SIGINT');
      if (!call) {
        events.push('no-sigint-handler');
        exited();
        return;
      }
      (call[1] as () => void)();
    };

    beforeEach(() => {
      events = [];
      rebuildError = undefined;
      inRebuild = false;
      flushedBeforeExit = undefined;
      onSpy = vi.spyOn(process, 'on');
      exitCalled = new Promise<void>((r) => {
        exited = r;
      });
      exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
        flushedBeforeExit = live?.seq.includes('flush');
        events.push(`exit:${String(code)}`);
        exited();
        return undefined as never;
      }) as typeof process.exit);
      mocks.removeContainer.mockImplementation(async (id: string) => {
        events.push(`rm:${id}`);
      });
      mocks.runAgentCoreWatchLoop.mockImplementation(
        async (loop: { rebuild: () => Promise<unknown> }) => {
          inRebuild = true;
          try {
            await loop.rebuild();
          } catch (err) {
            rebuildError = err;
          }
          await exitCalled;
        }
      );
    });

    afterEach(() => {
      onSpy.mockRestore();
      exitSpy.mockRestore();
    });

    it('during the re-synth: the rebuild starts no container', async () => {
      mocks.synthesize.mockImplementation(async () => {
        if (inRebuild) {
          setTimeout(fireSigint, 0);
          await exitCalled;
        }
        return { stacks: [makeAgentStack()], assemblyDir: 'cdk.out' };
      });

      await runAgentCore(['AgentStack:EchoAgent', '--no-pull', '--watch']);

      expect(events).not.toContain('no-sigint-handler');
      expect(mocks.synthesize).toHaveBeenCalledTimes(2);
      expect(String(rebuildError)).toContain('Interrupted during the --watch rebuild; not starting a new container');
      expect(mocks.runDetached).toHaveBeenCalledTimes(1);
    });

    it('during the docker run: the started container is removed before the exit', async () => {
      mocks.runDetached.mockImplementation(async () => {
        if (!inRebuild) return FIRST_ID;
        setTimeout(fireSigint, 0);
        // The delay makes `docker run` return only after the ^C cleanup has begun.
        await new Promise((r) => setTimeout(r, 20));
        return REBUILT_ID;
      });

      const { stderr } = await runAgentCore(['AgentStack:EchoAgent', '--no-pull', '--watch']);

      expect(events).not.toContain('no-sigint-handler');
      expect(mocks.runDetached).toHaveBeenCalledTimes(2);
      expect(String(rebuildError)).toContain('Interrupted during the --watch rebuild; removed the container it had just started');
      expect(events).toContain(`rm:${FIRST_ID}`);
      const removed = events.indexOf(`rm:${REBUILT_ID}`);
      expect(removed).toBeGreaterThanOrEqual(0);
      expect(removed).toBeLessThan(events.indexOf('exit:130'));
      expect(flushedBeforeExit).toBe(true);
      expect(stderr).toContain('Waiting for the in-flight docker run');
    });

    it('during a docker run that never returns: the wait is bounded and removes the container by name', async () => {
      const waitBefore = containerStartWait.ms;
      containerStartWait.ms = 50;
      let rebuildName: string | undefined;
      mocks.runDetached.mockImplementation(async (opts: { name: string }) => {
        if (!inRebuild) return FIRST_ID;
        rebuildName = opts.name;
        setTimeout(fireSigint, 0);
        return new Promise<string>(() => undefined);
      });
      mocks.runAgentCoreWatchLoop.mockImplementation(
        async (loop: { rebuild: () => Promise<unknown> }) => {
          inRebuild = true;
          void loop.rebuild();
          await exitCalled;
        }
      );

      let stderr: string;
      try {
        ({ stderr } = await runAgentCore(['AgentStack:EchoAgent', '--no-pull', '--watch']));
      } finally {
        containerStartWait.ms = waitBefore;
      }

      expect(events).not.toContain('no-sigint-handler');
      expect(rebuildName).toMatch(new RegExp(`-agentcore-${process.pid}-`));
      const removed = events.indexOf(`rm:${rebuildName}`);
      expect(removed).toBeGreaterThanOrEqual(0);
      expect(removed).toBeLessThan(events.indexOf('exit:130'));
      expect(flushedBeforeExit).toBe(true);
      expect(stderr).toContain('did not finish within');
      expect(stderr).toContain(`run 'docker rm -f ${rebuildName}' if it appears`);
    });

    it('with no ^C, the rebuilt container is the one the command removes at exit', async () => {
      mocks.runDetached.mockImplementation(async () => (inRebuild ? REBUILT_ID : FIRST_ID));
      mocks.runAgentCoreWatchLoop.mockImplementation(
        async (loop: { rebuild: () => Promise<unknown> }) => {
          inRebuild = true;
          await loop.rebuild();
        }
      );

      const { error, stderr } = await runAgentCore([
        'AgentStack:EchoAgent',
        '--no-pull',
        '--watch',
      ]);

      expect(error).toBeUndefined();
      expect(events).toEqual([`rm:${FIRST_ID}`, `rm:${REBUILT_ID}`]);
      expect(stderr).not.toContain('Waiting for the in-flight docker run');
    });
  });

  it('streams SSE chunks through the command\'s own sink to stdout, prose on stderr', async () => {
    const frame1 = '{"token":"lane2410-sse-1"}';
    const frame2 = '{"token":"lane2410-sse-2"}';
    mocks.invokeAgentCore.mockImplementation(
      async (_host: string, _port: number, _event: unknown, options: { onChunk?: (t: string) => void }) => {
        options.onChunk?.(frame1);
        options.onChunk?.(frame2);
        return { status: 200, contentType: 'text/event-stream', raw: '', streamed: true };
      }
    );

    const { stdout, stderr, error } = await runAgentCore(['AgentStack:EchoAgent', '--no-pull']);

    expect(error).toBeUndefined();
    expect(stdout).toBe(`${frame1}${frame2}\n`);
    expect(stderr).toContain('Target: AgentStack/EchoAgent');
    expect(stdout).not.toContain('Target: AgentStack/EchoAgent');
  });

  it('--role-arn moves the real role-assumption notice to stderr, payload untouched', async () => {
    const { stdout, stderr, error } = await runAgentCore([
      'AgentStack:EchoAgent',
      '--no-pull',
      '--role-arn',
      ROLE_ARN,
    ]);

    expect(error).toBeUndefined();
    expect(stdout).toBe(`${AGENT_PAYLOAD}\n`);
    expect(stderr).toContain(ASSUMED_LINE);
    expect(stdout).not.toContain(ASSUMED_LINE);
  });

  it('the three payload emitters keep writing to stdout while reserved', async () => {
    const httpRaw = '{"agent":"lane2410-http"}';
    const mcpRaw = '{"jsonrpc":"2.0","result":{"marker":"lane2410-mcp"}}';
    const a2aRaw = '{"jsonrpc":"2.0","result":{"marker":"lane2410-a2a"}}';

    const { stdout, stderr, error } = await capture(() => {
      reserveStdoutForPayload();
      emitResult({ raw: httpRaw, status: 200, streamed: false } as Parameters<
        typeof emitResult
      >[0]);
      emitMcpResult({ raw: mcpRaw, ok: true } as Parameters<typeof emitMcpResult>[0]);
      emitA2aResult({ raw: a2aRaw, ok: true } as Parameters<typeof emitA2aResult>[0]);
    });

    expect(error).toBeUndefined();
    expect(stdout).toBe(`${httpRaw}\n${mcpRaw}\n${a2aRaw}\n`);
    expect(stderr).toBe('');
  });

  it('the streamed shapes write their frames and terminator to stdout', async () => {
    const frame1 = '{"token":"lane2410-frame-1"}';
    const frame2 = '{"token":"lane2410-frame-2"}';

    const { stdout, stderr, error } = await capture(() => {
      reserveStdoutForPayload();
      process.stdout.write(frame1);
      process.stdout.write(frame2);
      emitWsResult({ frames: 2 } as Parameters<typeof emitWsResult>[0]);
      emitResult({ raw: '', status: 200, streamed: true } as Parameters<typeof emitResult>[0]);
    });

    expect(error).toBeUndefined();
    expect(stdout).toBe(`${frame1}${frame2}\n\n`);
    expect(stderr).toBe('');
  });

  describe.each([
    { watch: false, stdinTty: true, stdoutTty: true, prompt: true },
    { watch: false, stdinTty: true, stdoutTty: false, prompt: false },
    { watch: false, stdinTty: false, stdoutTty: true, prompt: false },
    { watch: false, stdinTty: false, stdoutTty: false, prompt: false },
    { watch: true, stdinTty: true, stdoutTty: true, prompt: true },
    { watch: true, stdinTty: true, stdoutTty: false, prompt: false },
    { watch: true, stdinTty: false, stdoutTty: true, prompt: false },
    { watch: true, stdinTty: false, stdoutTty: false, prompt: false },
  ])(
    '--ws --watch=$watch with stdin TTY=$stdinTty, stdout TTY=$stdoutTty',
    ({ watch, stdinTty, stdoutTty, prompt }) => {
      const FRAME = '{"token":"lane2410-ws-frame"}';

      const title =
        `writes the raw frame to stdout, ${prompt ? 'appends' : 'does NOT append'} the ` +
        `REPL prompt, and ${stdinTty ? 'wires' : 'omits'} the stdin frame source`;

      it(title, async () => {
        process.stdin.isTTY = stdinTty;
        process.stdout.isTTY = stdoutTty;
        let wsOptions: object | undefined;
        mocks.invokeAgentCoreWs.mockImplementation(
          async (
            _host: string,
            _port: number,
            _event: unknown,
            options: { onMessage: (text: string) => void }
          ) => {
            wsOptions = options;
            options.onMessage(FRAME);
            return { frames: 1 };
          }
        );

        const { stdout, stderr, error } = await runAgentCore([
          'AgentStack:EchoAgent',
          '--no-pull',
          '--ws',
          ...(watch ? ['--watch'] : []),
        ]);

        expect(error).toBeUndefined();
        expect(stdout).toBe(prompt ? `${FRAME}\n${WS_REPL_PROMPT}\n` : `${FRAME}\n`);
        expect(stderr).toContain('Target: AgentStack/EchoAgent');
        expect(stdout).not.toContain('Target: AgentStack/EchoAgent');

        // frameSource is spread in conditionally, so its presence is the REPL decision and must
        // track stdin alone.
        expect(wsOptions).toBeDefined();
        expect('frameSource' in (wsOptions as object)).toBe(stdinTty);
      });
    }
  );

  it('an HTTP-error warn goes to stderr exactly once, payload still on stdout', async () => {
    const raw = '{"error":"lane2410-agent-refused"}';

    const { stdout, stderr, error } = await capture(() => {
      reserveStdoutForPayload();
      emitResult({ raw, status: 500, streamed: false } as Parameters<typeof emitResult>[0]);
    });

    expect(error).toBeUndefined();
    expect(stdout).toBe(`${raw}\n`);
    expect(stderr).not.toContain('lane2410-agent-refused');

    const warnNeedle = 'Agent /invocations returned HTTP 500.';
    expect(stderr.split(warnNeedle).length - 1).toBe(1);
    expect(stdout).not.toContain(warnNeedle);
  });

  describe('a failure String() cannot convert does not stop the teardown (issue #3361)', () => {
    const PLACEHOLDER = 'a value that could not be converted to text';

    async function runAgentCoreNoExit(
      args: string[]
    ): Promise<Streams & { exitCodes: unknown[] }> {
      const exitCodes: unknown[] = [];
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
        exitCodes.push(code);
        return undefined as never;
      }) as typeof process.exit);
      try {
        return { ...(await runAgentCore(args)), exitCodes };
      } finally {
        exitSpy.mockRestore();
      }
    }

    it('a log drain rejecting with one still removes the container and writes the response', async () => {
      mocks.killAndDrainContainerLogs.mockRejectedValue(Object.create(null));

      const { stdout, stderr, error, exitCodes } = await runAgentCoreNoExit([
        'AgentStack:EchoAgent',
        '--no-pull',
        '--verbose',
      ]);

      expect(error).toBeUndefined();
      expect(exitCodes).toEqual([]);
      expect(mocks.removeContainer).toHaveBeenCalledWith('cdkd-agentcore-lane2410');
      expect(stdout).toContain(`${AGENT_PAYLOAD}\n`);
      expect(stdout + stderr).toContain(`container log drain failed: ${PLACEHOLDER}`);
    });

    it('a docker rm rejecting with one is reported, and the rest of the cleanup still runs', async () => {
      mocks.removeContainer.mockRejectedValue(Object.create(null));

      const { stdout, stderr, error, exitCodes } = await runAgentCoreNoExit([
        'AgentStack:EchoAgent',
        '--no-pull',
        '--verbose',
      ]);

      expect(error).toBeUndefined();
      expect(exitCodes).toEqual([]);
      const transcript = stdout + stderr;
      expect(transcript).toContain(
        `removeContainer(cdkd-agentcore-lane2410) failed: ${PLACEHOLDER}`
      );
      expect(transcript).not.toContain('cleanup failed:');
      expect(lastSeq).toContain('flush');
    });
  });

  describe('a failed context lookup (go-to-k/cdkd#5807)', () => {
    const annotation = [{ level: 'error', path: '/OtherStack', message: 'AccessDenied' }];

    async function runWithLookup(
      stacks: StackInfo[]
    ): Promise<Streams & { exitCodes: unknown[] }> {
      stateProviderCalls.n = 0;
      mocks.synthesize.mockImplementation(async () => ({
        stacks,
        assemblyDir: 'cdk.out',
        failedLookups: [{ key: 'ssm:k', error: 'AccessDenied' }],
      }));
      const exitCodes: unknown[] = [];
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
        exitCodes.push(code);
        return undefined as never;
      }) as typeof process.exit);
      try {
        return { ...(await runAgentCore(['AgentStack:EchoAgent', '--no-pull'])), exitCodes };
      } finally {
        exitSpy.mockRestore();
      }
    }

    it('refuses a runtime in the stack that asked, before the state read and the container', async () => {
      const r = await runWithLookup([{ ...makeAgentStack(), messages: annotation } as StackInfo]);

      expect(r.exitCodes).toEqual([1]);
      expect(r.stdout + r.stderr).toContain('Context lookup failed: ssm:k: AccessDenied');
      expect(r.stdout + r.stderr).not.toContain('Target:');
      expect(mocks.synthesize.mock.calls[0]![0]).toMatchObject({
        failedLookupsCheckedByCaller: true,
      });
      expect(stateProviderCalls.n).toBe(0);
      expect(mocks.runDetached).not.toHaveBeenCalled();
    });

    it('invokes a runtime in a stack that did not ask', async () => {
      const other = {
        ...makeAgentStack(),
        artifactId: 'OtherStack',
        stackName: 'OtherStack',
        displayName: 'OtherStack',
        messages: annotation,
      } as StackInfo;
      const r = await runWithLookup([makeAgentStack(), other]);

      expect(r.exitCodes).toEqual([]);
      expect(r.stdout + r.stderr).not.toContain('Context lookup failed');
      expect(stateProviderCalls.n).toBe(1);
      expect(mocks.runDetached).toHaveBeenCalledTimes(1);
    });

    it('passes failedLookupsCheckedByCaller on every synthesis, the --watch rebuild included', async () => {
      mocks.runDetached
        .mockResolvedValueOnce('cdkd-agentcore-lane2410')
        .mockResolvedValueOnce(REBUILT_ID);
      mocks.runAgentCoreWatchLoop.mockImplementation(
        async (loop: { rebuild: () => Promise<unknown> }) => {
          await loop.rebuild();
        }
      );
      await runAgentCore(['AgentStack:EchoAgent', '--no-pull', '--watch']);

      expect(mocks.synthesize.mock.calls.length).toBeGreaterThanOrEqual(2);
      for (const call of mocks.synthesize.mock.calls) {
        expect(call[0]).toMatchObject({ failedLookupsCheckedByCaller: true });
      }
    });

    describe('after the first synthesis', () => {
      const asking = (name = 'AgentStack'): StackInfo =>
        ({
          ...makeAgentStack(),
          artifactId: name,
          stackName: name,
          displayName: name,
          messages: annotation,
        }) as StackInfo;
      const failedLookups = [{ key: 'ssm:k', error: 'AccessDenied' }];

      function synthThen(later: StackInfo[]): void {
        let n = 0;
        mocks.synthesize.mockImplementation(async () => {
          n += 1;
          return n === 1
            ? { stacks: [makeAgentStack()], assemblyDir: 'cdk.out' }
            : { stacks: later, assemblyDir: 'cdk.out', failedLookups };
        });
      }

      beforeEach(() => {
        resolveHook.fn = undefined;
        resolveHook.calls = 0;
      });
      afterEach(() => {
        resolveHook.fn = undefined;
      });

      it.each([
        ['soft reload (HTTP)', ['--watch']],
        ['soft reload (--ws)', ['--ws', '--watch']],
      ])('refuses a %s whose re-synthesis failed a lookup the invoked stack asked for', async (_n, args) => {
        synthThen([asking()]);
        let outcome: unknown;
        mocks.runAgentCoreWatchLoop.mockImplementation(
          async (loop: { softReload: (dir: string) => Promise<unknown> }) => {
            outcome = await loop.softReload('/tmp/new-src').catch((e: Error) => e);
          }
        );
        await runAgentCore(['AgentStack:EchoAgent', '--no-pull', ...args]);

        expect(mocks.softReloadAgentContainer).toHaveBeenCalledTimes(1);
        expect(String((outcome as Error).message)).toContain('Context lookup failed');
      });

      it.each([
        ['soft reload (HTTP)', ['--watch']],
        ['soft reload (--ws)', ['--ws', '--watch']],
      ])('lets a %s through when only another stack asked', async (_n, args) => {
        synthThen([makeAgentStack(), asking('OtherStack')]);
        let outcome: unknown;
        mocks.runAgentCoreWatchLoop.mockImplementation(
          async (loop: { softReload: (dir: string) => Promise<unknown> }) => {
            outcome = await loop.softReload('/tmp/new-src');
          }
        );
        await runAgentCore(['AgentStack:EchoAgent', '--no-pull', ...args]);

        expect(outcome).toMatchObject({ stacks: expect.any(Array) });
      });

      function driveRebuild(): void {
        mocks.runAgentCoreWatchLoop.mockImplementation(
          async (loop: { rebuild: () => Promise<unknown> }) => {
            await loop.rebuild().catch((e: Error) => {
              rebuildError = e;
            });
          }
        );
      }
      let rebuildError: unknown;

      it('refuses a --watch rebuild whose candidate stack asked, before booting a container', async () => {
        rebuildError = undefined;
        synthThen([asking()]);
        driveRebuild();
        await runAgentCore(['AgentStack:EchoAgent', '--no-pull', '--watch']);

        expect(String((rebuildError as Error).message)).toContain('Context lookup failed');
        expect(mocks.runDetached).toHaveBeenCalledTimes(1);
        // One resolution makes two resolver calls: the runtime with its image held out, then the
        // image alone.
        expect(resolveHook.calls).toBe(2);
      });

    });
  });

  describe('the image build and docker run --platform follow the runtime CpuConfigurations (issue #7857)', () => {
    beforeEach(() => {
      imagePlatforms.seen = [];
    });
    const withCpu = (cpu: unknown): void => {
      mocks.synthesize.mockImplementation(async () => {
        const stack = makeAgentStack();
        const props = (stack.template.Resources['EchoAgent'] as { Properties: Record<string, unknown> })
          .Properties;
        if (cpu !== undefined) props['CpuConfigurations'] = cpu;
        return { stacks: [stack], assemblyDir: 'cdk.out' };
      });
    };
    const runPlatform = (): unknown => {
      const run = (mocks.runDetached.mock.calls[0]?.[0] as { platform?: string } | undefined)
        ?.platform;
      expect(imagePlatforms.seen).toEqual([run]);
      return run;
    };

    it.each([
      ['X86_64', 'linux/amd64', [{ Architecture: 'X86_64' }]],
      ['ARM64', 'linux/arm64', [{ Architecture: 'ARM64' }]],
      ['absent', 'linux/arm64', undefined],
    ])('%s without --platform runs %s', async (_label, expected, cpu) => {
      withCpu(cpu);
      const r = await runAgentCore(['AgentStack:EchoAgent', '--no-pull']);

      expect(r.error).toBeUndefined();
      expect(runPlatform()).toBe(expected);
    });

    it('an explicit --platform wins over the template', async () => {
      withCpu([{ Architecture: 'X86_64' }]);
      await runAgentCore(['AgentStack:EchoAgent', '--no-pull', '--platform', 'linux/arm64']);

      expect(runPlatform()).toBe('linux/arm64');
    });

    it('an unresolved Architecture runs as linux/arm64 and says so', async () => {
      withCpu([{ Architecture: { Ref: 'ArchParam' } }]);
      const r = await runAgentCore(['AgentStack:EchoAgent', '--no-pull']);

      expect(runPlatform()).toBe('linux/arm64');
      expect(r.stderr).toContain('CpuConfigurations Architecture is not a literal');
    });
  });
});
