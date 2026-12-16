import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import type { StackInfo } from '../../../src/synthesis/assembly-reader.js';

/**
 * Issue [#2410](https://github.com/go-to-k/cdkd/issues/2410), the fourth site:
 * `cdkd local invoke-agentcore` writes the AGENT'S RESPONSE to stdout with no
 * flag involved. It has more payload writers than any other command in the
 * issue — three terminal emitters (`emitResult` / `emitMcpResult` /
 * `emitA2aResult`) plus the SSE and WebSocket chunk sinks that write a body
 * incrementally as frames arrive — and interleaving is worse here than on a
 * buffered payload, because a status line can land BETWEEN two frames of one
 * document.
 *
 * THE LOGGER IS DELIBERATELY NOT MOCKED, for the reason
 * `tests/unit/cli/list-json-stream.test.ts` documents: the defect is which
 * `console` method `ConsoleLogger.emit` picks, so the real logger runs and the
 * console methods are spied into ONE ordered fd-1 / fd-2 transcript.
 *
 * Two levels are driven, and the split is deliberate:
 *  - the COMMAND cases run `localInvokeAgentCoreCommand` for real, with
 *    everything below its own logic mocked at the module boundary (Docker,
 *    the AgentCore HTTP / WS clients, synthesis, the STS hop). The ENTRY case
 *    proves the reservation is in effect before the synth whose chatter
 *    `app-executor.ts` re-emits at INFO — it runs through a synth that fails
 *    right after emitting, since the POSITION of the call is the whole fix.
 *    The HAPPY-PATH cases then prove the other half, which the entry case
 *    cannot: that a PAYLOAD lands on stdout while reserved (its own stdout
 *    assertion is `toBe('')`, so on its own no case here would show that).
 *    They drive the real payload sinks — the buffered `emitResult` write, the
 *    SSE `onChunk` closure, the `--ws` `onMessage` closure — and the real
 *    prose of `applyRoleArnIfSet`, which runs AFTER the reservation and
 *    before the synth.
 *  - the EMITTER cases exercise the four exported payload writers directly
 *    while the reservation is active, which is the over-tightening control:
 *    they must keep writing to stdout, byte-exact, while `emitResult`'s own
 *    HTTP >= 400 `logger.warn` goes to stderr exactly once.
 *
 * The CONTAINER's own stdout, which `followContainerLogs` (`src/local/docker-runner.ts`)
 * pipes into ours, is a raw child-process pipe the logger cannot route; since
 * [#2419](https://github.com/go-to-k/cdkd/issues/2419) it follows the
 * reservation instead. Its cases drive the REAL `followContainerLogs` against a fake
 * `docker` binary (`tests/unit/_fake-docker-logs.ts`).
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

// The `platform` each image step received (issue #7857): the image arm stays
// REAL, the wrapper only records the argument the boot passed it.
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

// Lets one test stand in for the target resolution (calls are 1-based).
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

// Counts the state-provider construction (a pass-through), which the failed
// lookup refusal must precede.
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

// Only the LOOP is stubbed. `--watch` wraps the same `/ws` dispatch in a
// reload-driven loop, and the closure the loop calls back
// (`invokeOnce`) is a SECOND, independent call site of the two gates under
// test — it builds its own `frameSource` and passes its own
// `wrapWsOnMessage(..., promptOnStdout)`. Driving the real loop would stand up
// a chokidar watcher and a classifier for no gain; stubbing it to run exactly
// one iteration puts the command's own `invokeOnce` closure under test while
// `softReloadAgentContainer` and the rest of the module stay real.
vi.mock('../../../src/local/invoke-agentcore-watch-loop.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/local/invoke-agentcore-watch-loop.js')>();
  return {
    ...actual,
    runAgentCoreWatchLoop: mocks.runAgentCoreWatchLoop,
    softReloadAgentContainer: mocks.softReloadAgentContainer,
  };
});

// Only the CLIENT is stubbed; `AssumeRoleCommand` and friends stay REAL, so a
// factory that forgot an export cannot surface as an `undefined()` call inside
// the command (the `feedback_mock_factory_missing_export_fails_as_undefined_call`
// shape). `applyRoleArnIfSet` is the only STS caller these cases reach.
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
/** A non-ECR image tag, so `resolveAgentCoreImage` takes the plain `pullImage` arm. */
const AGENT_IMAGE = 'lane2410-agent:local';
const AGENT_PAYLOAD = '{"result":"lane2410-agentcore-response"}';
/** The container id a `--watch` rebuild boots, distinct from the first one. */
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
 * A stack carrying a REAL `AWS::BedrockAgentCore::Runtime` in the shape
 * cdk-local's resolver reads: a literal `ContainerUri` (so the image step is a
 * plain `pullImage`, not an ECR login or an asset build) and no
 * `AuthorizerConfiguration` (so no inbound-JWT verification runs). The
 * resolver is NOT mocked — `resolveAgentCoreTarget` runs for real against this
 * template, which is what makes the `Target: ...` status line the command
 * prints production prose rather than a literal invented here.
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

/** The in-flight capture's two buffers, for a mock that must wait on delivery. */
let live: { out: string[]; err: string[]; seq: string[] } | undefined;
/** The ordered transcript of the last finished capture. */
let lastSeq: string[] = [];

/**
 * Capture fd-1 / fd-2 into one ordered transcript while `body` runs. Shared by
 * the command case and the emitter cases so both measure the same way.
 */
async function capture(body: () => Promise<void> | void): Promise<Streams> {
  const out: string[] = [];
  const err: string[] = [];
  // One ordered transcript across both fds, `out:` / `err:`-prefixed, plus a
  // `flush` / `flush-out` entry for `flushStdio`'s zero-length writes.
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

/** Drive the real `invoke-agentcore` subcommand end to end under {@link capture}. */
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

    // The happy-path scaffolding: everything below the command's own logic is
    // mocked at the module boundary (Docker, the AgentCore HTTP / WS clients,
    // synthesis) so the whole flow from command entry to the payload write
    // runs for real, in-process, with no container involved.
    mocks.synthesize.mockImplementation(async () => {
      // Models `app-executor.ts:165`'s `this.logger.info(line)` re-emission of
      // the CDK app's stderr — same logger, same level, same path through
      // `ConsoleLogger.emit`.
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
    // Shape matches the REAL `AgentCoreInvokeResult` (cdk-local's
    // `agentcore-client`): `{ status, contentType, raw, streamed }`.
    mocks.invokeAgentCore.mockResolvedValue({
      status: 200,
      contentType: 'application/json',
      raw: AGENT_PAYLOAD,
      streamed: false,
    });
    mocks.invokeAgentCoreWs.mockResolvedValue({ frames: 0 });
    // One iteration, then return — the shape a `--watch` session takes when
    // the agent closes with no reload pending.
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
    // This file drives the REAL `applyRoleArnIfSet`, which publishes the
    // assumed credentials process-wide. Without this, they persist into every
    // later case in the file and decide which identity its clients resolve.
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
      // Models `app-executor.ts:165`'s re-emission of the CDK app's stderr.
      getLogger().child('AppExecutor').info(CHATTER);
      // The stack carries no AgentCore runtime, so target resolution fails
      // right after. What is under test is that the reservation was already
      // in effect when the line above was emitted.
      return { stacks: [makeStack()], assemblyDir: 'cdk.out' };
    });

    const { stdout, stderr, error } = await capture(async () => {
      const cmd = createLocalInvokeAgentCoreCommand();
      cmd.exitOverride();
      await cmd.parseAsync(['AgentStack/EchoAgent'], { from: 'user' });
    });

    // The run does not complete. `withErrorHandling` catches the resolution
    // failure and `handleError` prints it at ERROR, so nothing is thrown out
    // of `parseAsync` — the diagnostic on stderr is what says it failed.
    expect(error).toBeUndefined();
    expect(stderr).toContain(
      "AgentCoreResolutionError: Target 'AgentStack/EchoAgent' not found."
    );

    expect(stderr).toContain(CHATTER);
    expect(stdout).not.toContain(CHATTER);
    expect(stderr).toContain('Synthesizing CDK app...');
    expect(stdout).not.toContain('Synthesizing CDK app...');

    // Nothing at all should have reached stdout: no payload was produced.
    expect(stdout).toBe('');
  });

  /**
   * The COMMAND HAPPY PATH, and the case that makes the other command cases
   * mean something. The entry case above proves the reservation is in effect
   * before the synth, but its only stdout assertion is `toBe('')` — so with
   * that case alone, deleting `reserveStdoutForPayload()` from
   * `localInvokeAgentCoreCommand` reds exactly ONE case and NO case shows the
   * command putting a PAYLOAD on stdout while reserved. This one runs the
   * whole flow from command entry to `emitResult`, with everything below the
   * command's own logic mocked at the module boundary, and asserts both
   * halves of the contract at once: the agent response byte-exact on stdout,
   * and every real status line the command prints on stderr instead.
   *
   * The prose asserted on is production output — `local-invoke-agentcore.ts`'s
   * own `logger.info` calls plus the `AppExecutor` child-logger re-emission —
   * never a literal invented here.
   */
  it('puts the agent response on stdout and every status line on stderr', async () => {
    const { stdout, stderr, error } = await runAgentCore(['AgentStack:EchoAgent', '--no-pull']);

    expect(error).toBeUndefined();

    // Byte-exact, and it parses. `toContain` would pass with a status line
    // glued to the front, which is the whole defect.
    expect(stdout).toBe(`${AGENT_PAYLOAD}\n`);
    expect(JSON.parse(stdout)).toEqual({ result: 'lane2410-agentcore-response' });

    // MOVED, not dropped. `Target: ...` is the line that proves the
    // reservation still holds AFTER target resolution, and `Starting agent
    // container` that it holds through the Docker phase — a reservation
    // narrowed to just the synth would leave those two on stdout.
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

  /**
   * Issue #2419. An agent container's stdout is piped into ours by
   * `followContainerLogs` — a raw write the logger never sees. The REAL `followContainerLogs`
   * runs against a fake `docker` binary, and the agent call waits until the
   * fake container's output has been DELIVERED (to either stream) before
   * answering, so the assertion is about routing, not timing.
   */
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

  /**
   * Issue #4480: the agent container's last log lines can reach `docker logs
   * -f` only after the response returned. The fake relays
   * {@link CONTAINER_LATE_TOKEN} only once `docker kill` stopped the
   * container; the teardown must kill, drain, and only then write the result
   * and remove the container.
   */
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

  /**
   * Issue #4480, every other arm that ends the container: each path that
   * serves ONE request drains before it writes the result (so the late line
   * precedes it on the terminal), and every path drains before `docker rm -f`
   * — a `--watch` session at its teardown, and on a rebuild before it removes
   * the OLD container.
   */
  describe.each([
    // A `/ws` frame streams to stdout as it arrives; what follows the drain
    // is `emitWsResult`'s terminator, the LAST stdout write.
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
          // The rebuilt container gets its OWN id, so its late line is told
          // apart from the old one's.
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
        // The FIRST removal (on a rebuild, the old container's) already has it.
        const oldLate = `${CONTAINER_LATE_TOKEN}:cdkd-agentcore-lane2410`;
        expect(removals.length).toBeGreaterThan(0);
        expect(removals[0]!.some((e) => e.includes(oldLate))).toBe(true);
        if (rebuild) {
          // ...and the rebuilt container is followed, then drained before ITS
          // removal at teardown.
          const newLate = `${CONTAINER_LATE_TOKEN}:${REBUILT_ID}`;
          expect(removals[0]!.some((e) => e.includes(newLate))).toBe(false);
          expect(removals.length).toBe(2);
          expect(removals[1]!.some((e) => e.includes(newLate))).toBe(true);
        }
      },
      20_000
    );
  });

  /**
   * Issue #4480, the ^C arm: drain, then flush stderr, then `process.exit(130)`.
   * go-to-k/cdkd#6285: SIGTERM runs the same teardown and exits 143; before,
   * nothing listened for it and `kill` left the agent container running.
   */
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

      // `mockRestore` clears the spy's calls, so the exit is read from the
      // transcript it appended to.
      const seq = seqAtExit ?? [];
      const late = seq.findIndex((e) => e.startsWith('err:') && e.includes(CONTAINER_LATE_TOKEN));
      const flush = seq.lastIndexOf('flush');
      expect(late).toBeGreaterThanOrEqual(0);
      expect(flush).toBeGreaterThan(late);
      expect(seq[seq.length - 1]).toBe(`exit:${code}`);
      // The ^C teardown drains BEFORE it removes the container, too.
      expect(seqAtRemove?.some((e) => e.includes(CONTAINER_LATE_TOKEN))).toBe(true);
    },
    20_000
  );

  /**
   * Issue #4480 on the FAILED-invoke exit: the error unwinds through the
   * `finally`, whose cleanup drains the late line, and `handleError` then
   * calls `process.exit(1)` — which drops writes still queued on a pipe, so
   * the cleanup flushes first. The SIGINT handler also stays installed while
   * that teardown runs, so a ^C there awaits it instead of Node's default exit.
   */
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
      // go-to-k/cdkd#6285: the SIGTERM twin is armed across the teardown too,
      // and removed with it.
      expect(sigtermAtRemove).toBe(sigtermBefore + 1);
      expect(process.listeners('SIGTERM').length).toBe(sigtermBefore);
    },
    20_000
  );

  /**
   * A ^C during a `--watch` rebuild's drain runs `cleanup()` and exits once it
   * is done; a rebuild that went on to boot the next container in that window
   * would orphan it, so the rebuild stops before `docker run`.
   */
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
    // The teardown stops the rebuild itself: it neither re-synthesizes nor
    // reaches the later guard before `docker run`.
    expect(mocks.synthesize).toHaveBeenCalledTimes(1);
    // Only the first boot ran `docker run`.
    expect(mocks.runDetached).toHaveBeenCalledTimes(1);
  });

  /**
   * Issue #4488: the teardown above is not the last window. A ^C landing
   * AFTER it — while the rebuild re-synthesizes, or while its `docker run` is
   * in flight — reaches a cleanup that knows no container id, which exits.
   * Each case drives the rebuild through the command's own callback and fires
   * the command's own SIGINT handler from a later macrotask, as a signal
   * arrives.
   */
  describe('a ^C after a --watch rebuild tore the old container down (issue #4488)', () => {
    const FIRST_ID = 'cdkd-agentcore-lane2410';
    let events: string[];
    let rebuildError: unknown;
    let onSpy: ReturnType<typeof vi.spyOn>;
    let exitSpy: ReturnType<typeof vi.spyOn>;
    let exitCalled: Promise<void>;
    let exited: () => void;
    let inRebuild: boolean;
    /** Whether `cleanup()` had reached its closing stdio flush when it exited. */
    let flushedBeforeExit: boolean | undefined;

    // Runs from a timer, where a failed `expect` would surface only as a
    // timeout: a missing handler is recorded and asserted afterwards instead.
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
          // The synth outlasts the ^C: cleanup has run by the time it returns.
          await exitCalled;
        }
        return { stacks: [makeAgentStack()], assemblyDir: 'cdk.out' };
      });

      await runAgentCore(['AgentStack:EchoAgent', '--no-pull', '--watch']);

      expect(events).not.toContain('no-sigint-handler');
      expect(mocks.synthesize).toHaveBeenCalledTimes(2);
      expect(String(rebuildError)).toContain('Interrupted during the --watch rebuild; not starting a new container');
      // Only the first boot ran `docker run`.
      expect(mocks.runDetached).toHaveBeenCalledTimes(1);
    });

    it('during the docker run: the started container is removed before the exit', async () => {
      mocks.runDetached.mockImplementation(async () => {
        if (!inRebuild) return FIRST_ID;
        setTimeout(fireSigint, 0);
        // The `docker run` returns only after the ^C's cleanup has begun.
        await new Promise((r) => setTimeout(r, 20));
        return REBUILT_ID;
      });

      const { stderr } = await runAgentCore(['AgentStack:EchoAgent', '--no-pull', '--watch']);

      expect(events).not.toContain('no-sigint-handler');
      expect(mocks.runDetached).toHaveBeenCalledTimes(2);
      expect(String(rebuildError)).toContain('Interrupted during the --watch rebuild; removed the container it had just started');
      // The teardown removed the first container; the ^C's removed the
      // rebuilt one, and did so BEFORE `process.exit` ended the process.
      expect(events).toContain(`rm:${FIRST_ID}`);
      const removed = events.indexOf(`rm:${REBUILT_ID}`);
      expect(removed).toBeGreaterThanOrEqual(0);
      expect(removed).toBeLessThan(events.indexOf('exit:130'));
      // The interrupted start rejects; the cleanup still ran to its end (it
      // disposes the credentials file and flushes stdio) before exiting.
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
        // A hung daemon: `docker run` never returns.
        return new Promise<string>(() => undefined);
      });
      // The loop cannot wait for a rebuild that never settles.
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
      // The ^C still exits, after removing the hung start's container by name.
      const removed = events.indexOf(`rm:${rebuildName}`);
      expect(removed).toBeGreaterThanOrEqual(0);
      expect(removed).toBeLessThan(events.indexOf('exit:130'));
      expect(flushedBeforeExit).toBe(true);
      expect(stderr).toContain('did not finish within');
      // Names the container, and does not claim it is gone: a late docker run can still start it.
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
      // The settled start no longer counts as in flight.
      expect(stderr).not.toContain('Waiting for the in-flight docker run');
    });
  });

  /**
   * The REAL chunk sink. `onChunk` is a `process.stdout.write(text)` closure
   * built inside `localInvokeAgentCoreCommand`, so it is reachable only by
   * driving the command: the emitter case below writes its frames itself and
   * therefore never enters it. Here the mocked `invokeAgentCore` calls the
   * closure the command actually passed it, which is what makes "streamed
   * frames are stdout payload" — asserted by this suite's header and by
   * `docs/cli-reference.md` — a tested claim rather than an asserted one.
   */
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
    // Both frames in order, then `emitResult({streamed:true})`'s lone
    // terminator — and nothing between them, which is the interleaving this
    // command is worst-affected by.
    expect(stdout).toBe(`${frame1}${frame2}\n`);
    expect(stderr).toContain('Target: AgentStack/EchoAgent');
    expect(stdout).not.toContain('Target: AgentStack/EchoAgent');
  });

  /**
   * `--role-arn` drives REAL production prose end to end: `applyRoleArnIfSet`
   * (`src/utils/role-arn.ts`) emits `Assumed role ...` at INFO with only STS
   * mocked. It runs from a DIFFERENT module than the command, and — the point
   * of the case — from a call site AFTER `reserveStdoutForPayload()` but
   * before the synth. Without it, a regression that moved the reservation
   * down to just-before-synth would leave this line on stdout with every
   * other case in this file green; `cdkd list` and `cdkd synth` each carry
   * the same case for the same reason.
   */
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

  /**
   * The FOURTH exported emitter, plus the ORDERING around it. `--ws` and SSE
   * write the body incrementally and then call `emitWsResult` /
   * `emitResult({ streamed: true })`, each of which writes ONLY the
   * terminating newline — a shape no other case here reaches, since the
   * `raw`-writing arm of `emitResult` is what the HTTP cases exercise.
   *
   * What this case fences is exactly two things: that both terminator-only
   * emitters keep writing to stdout while reserved, and that frames ALREADY
   * on stdout stay byte-exact and in order with the terminators appended
   * after them. It does NOT reach the real chunk sinks: the frames below are
   * written by the test body, so `local-invoke-agentcore/command.ts`'s own `onChunk`
   * / `onMessage` closures are never entered and routing THEM to stderr would
   * red nothing here. Those are covered by the COMMAND cases instead: the SSE
   * case ABOVE drives the real `onChunk` through a mocked `invokeAgentCore`,
   * and the four `--ws` cases BELOW drive the real `onMessage` through a
   * mocked `invokeAgentCoreWs`.
   */
  it('the streamed shapes write their frames and terminator to stdout', async () => {
    const frame1 = '{"token":"lane2410-frame-1"}';
    const frame2 = '{"token":"lane2410-frame-2"}';

    const { stdout, stderr, error } = await capture(() => {
      reserveStdoutForPayload();
      // Written HERE, not by the command: this case is about what the
      // terminator-only emitters do to bytes already on stdout. The command's
      // own sinks are driven for real by the SSE / `--ws` cases above.
      process.stdout.write(frame1);
      process.stdout.write(frame2);
      emitWsResult({ frames: 2 } as Parameters<typeof emitWsResult>[0]);
      emitResult({ raw: '', status: 200, streamed: true } as Parameters<typeof emitResult>[0]);
    });

    expect(error).toBeUndefined();
    // Both frames, in order, plus one terminator newline per emitter.
    expect(stdout).toBe(`${frame1}${frame2}\n\n`);
    expect(stderr).toBe('');
  });

  /**
   * The `--ws` gate table. Issue #2410 SPLIT one boolean into two, and this
   * table exists to hold both halves apart, at both of the command's `--ws`
   * call sites.
   *
   * WHAT WAS SPLIT. `interactive` (`process.stdin.isTTY`) used to answer two
   * different questions. Reading follow-up frames from stdin is a STDIN
   * concern and still uses it; appending `\n` plus the `> ` REPL prompt is a
   * STDOUT concern, and stdout is this command's PAYLOAD stream, so it moved
   * to `promptOnStdout` = stdin a TTY AND stdout a TTY. Gated on stdin alone,
   * `cdkd local invoke-agentcore Agent --ws > frames.txt` FROM A TERMINAL
   * appended `\n> ` after every frame, so the `| tail -1` this command's own
   * docs prescribe returned `> ` instead of the last frame: the documented
   * workaround, broken by the thing it works around.
   *
   * SO EACH CASE ASSERTS BOTH HALVES, and they disagree in exactly one of the
   * four TTY combinations — a terminal stdin with a redirected stdout, where
   * the frame source must still be wired and the prompt must not be written.
   * A table asserting only the prompt is satisfied by collapsing the split the
   * OTHER way (`frameSource = promptOnStdout ? ... : undefined`), which is the
   * over-tightening this command must not ship: it would silently drop the
   * REPL for a terminal user redirecting the payload to a file.
   *
   * AND EACH IS DRIVEN AT BOTH CALL SITES. `--watch` wraps the same dispatch
   * in a reload loop whose `invokeOnce` closure builds its OWN `frameSource`
   * and passes its OWN `wrapWsOnMessage(..., promptOnStdout)`; the two sites
   * are separate expressions that can drift apart, and with only the plain
   * site driven, reverting the watch site's `promptOnStdout` to `interactive`
   * reds nothing. `runAgentCoreWatchLoop` is stubbed to run one iteration
   * (see its `vi.mock` above), so the `--watch` rows enter the loop's callback
   * for real.
   *
   * All of it runs through the COMMAND rather than through `wrapWsOnMessage`
   * directly (which `tests/unit/cli/local-invoke-agentcore-pure-helpers.test.ts`
   * already covers as a boolean): the gate expressions live in the command, so
   * passing the booleans in by hand would mirror them rather than fence them.
   * `invokeAgentCoreWs` is mocked at the module boundary and calls back the
   * `onMessage` the command actually handed it.
   */
  describe.each([
    { watch: false, stdinTty: true, stdoutTty: true, prompt: true },
    // The regression: a terminal stdin with a REDIRECTED stdout.
    { watch: false, stdinTty: true, stdoutTty: false, prompt: false },
    { watch: false, stdinTty: false, stdoutTty: true, prompt: false },
    { watch: false, stdinTty: false, stdoutTty: false, prompt: false },
    // The same four through the `--watch` loop's `invokeOnce` closure.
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
        // `emitWsResult` writes the lone stream terminator after the frames in
        // both shapes; only the `\n> ` in between is the prompt.
        expect(stdout).toBe(prompt ? `${FRAME}\n${WS_REPL_PROMPT}\n` : `${FRAME}\n`);
        // Whatever the prompt does, the payload contract holds: the frame is on
        // stdout and the command's prose is not.
        expect(stderr).toContain('Target: AgentStack/EchoAgent');
        expect(stdout).not.toContain('Target: AgentStack/EchoAgent');

        // The STDIN half of the split, which the prompt assertion above cannot
        // see. `frameSource` is spread in conditionally, so its presence IS
        // the decision: absent means no REPL, and it must track stdin ALONE.
        // Asserted defined first, so a `--watch` wiring that never reached the
        // WS client could not satisfy the `in` check vacuously.
        expect(wsOptions).toBeDefined();
        expect('frameSource' in (wsOptions as object)).toBe(stdinTty);
      });
    }
  );

  /**
   * The OVER-TIGHTENING control: `emitResult`'s own HTTP >= 400 `logger.warn`
   * must land on stderr exactly once while the payload stays on stdout
   * byte-exact. A fix that routed the payload away, or that duplicated the
   * warn onto stdout, reds here.
   */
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

  /**
   * Issue [#3361](https://github.com/go-to-k/cdkd/issues/3361): the teardown's
   * handlers rendered the failure with `err instanceof Error ? err.message :
   * String(err)`, and `String()` THROWS for a null-prototype object. The
   * rendering throw replaced the failure being reported, so the degradation
   * the handler exists for died with it.
   */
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
      // `drainLogs`'s `.catch` threw on this value, so the drain REJECTED: the
      // response was never written, and `cleanup()` stopped at its own `await
      // drainLogs()`, before `docker rm -f`.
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
      // The `removeContainer` catch threw on this value, which aborted
      // `cleanup()` before the credentials dispose and the stdio flush, and
      // surfaced only as a `cleanup failed:` line naming the converter's own
      // `TypeError`.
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

  // go-to-k/cdkd#5807: a failed context lookup blocks only the stack the runtime is in.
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

      /** The first synthesis is clean; every later one fails the lookup. */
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
        // Refused before the target was resolved again. The first run resolved
        // once, in two resolver calls: the runtime with its image held out, then
        // the image alone (go-to-k/cdkd#8440).
        expect(resolveHook.calls).toBe(2);
      });

    });
  });

  // Issue #7857: `--platform` had a commander default of linux/arm64, so an
  // X86_64 runtime ran as arm64 unless the flag was passed by hand.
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
    // The run's platform, after checking the image step got the SAME one.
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
