import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import * as path from 'node:path';
import type {
  ResolvedEcsContainer,
  ResolvedEcsTask,
  ResolvedEcsVolume,
} from '../../../src/local/ecs-task-resolver.js';

// Logger spy (issue #2183 item 9): the collision `logger.warn` is the only
// user-visible signal that a secret did not reach the container, so it is
// fenced directly. `ecs-task-runner` logs via `getLogger().child('ecs-runner')`.
const warnSpy = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/logger.js', () => {
  const leaf = { info: vi.fn(), debug: vi.fn(), warn: warnSpy, error: vi.fn(), setLevel: vi.fn() };
  return { getLogger: () => ({ ...leaf, child: () => leaf }) };
});

// =====================================================================
// Mocking strategy
// =====================================================================
// `runEcsTask` calls these helpers in order:
//   1. prepareImages → pullImage / pullEcrImage / buildDockerImage
//   2. resolveEcsSecrets (ecs-secrets-resolver)
//   3. createTaskNetwork (ecs-network)
//   4. realizeDockerVolumes → execFileAsync('docker', ['volume', 'create', ...])
//   5. Per-container start loop:
//        - awaitDependencies → execFileAsync('docker', ['wait', id])
//          OR execFileAsync('docker', ['inspect', '--format', '<status exit health>', id])
//        - execFileAsync('docker', args) → returns container id
//        - streamContainerLogs → spawn('docker', ['logs', '-f', id])
//   6. waitForContainerExit on the essential container
//   7. destroyTaskNetwork on cleanup
//
// child_process.execFile MUST support both 3-arg `execFile(cmd, args, cb)`
// (used by `promisify(execFile)(cmd, args)`) AND 4-arg
// `execFile(cmd, args, opts, cb)` shapes (used by `execFileAsync(cmd, args,
// { maxBuffer })`). See `feedback_mock_execfile_3and4arg.md`.
//
// Each test sets `execFileResponder` to a per-test callback that returns
// the stdout/stderr/err for one invocation. We capture every call in
// `captured.calls` for assertions.

const captured = vi.hoisted(() => ({
  calls: [] as { cmd: string; args: string[]; opts: unknown }[],
  // Fake `docker logs -f` followers by container id. `end` models the
  // container stopping: the follower relays its container's LAST line (issue
  // #4480: the daemon relays it only then) and closes. `docker wait <id>` /
  // `docker stop <id>` end it, as a real container exit does.
  // A list per id: some cases give every container the same id.
  followers: new Map<string, (() => void)[]>(),
  // One ordered transcript: `docker <args>` per execFile, `relay <id>` per
  // follower's last line, for the #4480 ordering cases.
  events: [] as string[],
  // When set, the last line is relayed WITHOUT a trailing newline.
  partialLastLine: false,
  // Per-test responder; defaults to "return synthetic id".
  responder: undefined as
    | ((cmd: string, args: string[]) =>
        | { stdout?: string; stderr?: string; err?: Error }
        | Promise<{ stdout?: string; stderr?: string; err?: Error }>)
    | undefined,
}));

vi.mock('node:child_process', async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  return {
    ...actual,
    execFile: (...allArgs: unknown[]) => {
      const cb = allArgs[allArgs.length - 1] as (
        err: Error | null,
        res?: { stdout: string; stderr: string }
      ) => void;
      const cmd = allArgs[0] as string;
      const args = allArgs[1] as string[];
      const opts = allArgs.length === 4 ? allArgs[2] : undefined;
      captured.calls.push({ cmd, args, opts });
      captured.events.push(`docker ${args.join(' ')}`);
      const respond = (
        out: { stdout?: string; stderr?: string; err?: Error } | void
      ): void => {
        if (out?.err) {
          // Match the SDK shape — provider code reads `err.stderr` /
          // `err.message`. Tack the captured stderr on so the error path
          // surfaces useful text.
          const e = out.err as Error & { stderr?: string };
          if (out.stderr !== undefined) e.stderr = out.stderr;
          cb(e);
          return;
        }
        cb(null, { stdout: out?.stdout ?? 'fake-id\n', stderr: out?.stderr ?? '' });
      };
      const endFollower = (): void => {
        if (args[0] === 'wait' || args[0] === 'stop') {
          const id = args[args.length - 1]!;
          setImmediate(() => {
            for (const end of captured.followers.get(id) ?? []) end();
          });
        }
      };
      const r = captured.responder?.(cmd, args);
      if (r && 'then' in r) {
        (r as Promise<{ stdout?: string; stderr?: string; err?: Error }>).then((out) => {
          respond(out);
          endFollower();
        });
      } else {
        respond(r as { stdout?: string; stderr?: string; err?: Error } | void);
        endFollower();
      }
      return { kill: (): void => {} } as never;
    },
    spawn: (_cmd: string, args: string[]) => {
      // streamContainerLogs uses this (`logs -f <id>`). A fake proc whose
      // handlers fire only through `end` (container stopped) or `kill`.
      const handlers: Record<string, ((arg?: unknown) => void)[]> = {};
      const id = args[args.length - 1]!;
      let closed = false;
      const close = (): void => {
        if (closed) return;
        closed = true;
        for (const h of handlers['close'] ?? []) h(0);
      };
      const end = (): void => {
        if (closed) return;
        captured.events.push(`relay ${id}`);
        const last = captured.partialLastLine ? `partial-${id}` : `last-line-${id}\n`;
        for (const h of handlers['stdout-data'] ?? []) h(Buffer.from(last));
        close();
      };
      captured.followers.set(id, [...(captured.followers.get(id) ?? []), end]);
      const proc = {
        killed: false,
        stdout: {
          on: (e: string, h: (chunk: Buffer) => void): unknown => {
            (handlers['stdout-' + e] = handlers['stdout-' + e] || []).push(
              h as unknown as (arg?: unknown) => void
            );
            return proc;
          },
        },
        stderr: {
          on: (e: string, h: (chunk: Buffer) => void): unknown => {
            (handlers['stderr-' + e] = handlers['stderr-' + e] || []).push(
              h as unknown as (arg?: unknown) => void
            );
            return proc;
          },
        },
        on: (e: string, h: (arg?: unknown) => void): unknown => {
          (handlers[e] = handlers[e] || []).push(h);
          return proc;
        },
        kill: (_sig?: string): boolean => {
          proc.killed = true;
          setImmediate(close);
          return true;
        },
      };
      return proc as never;
    },
  };
});

// docker-runner: pullImage / removeContainer get stubbed so we never hit
// real docker. DockerRunnerError must come from the actual module so
// `instanceof` checks the runner depends on stay correct.
const dockerRunnerStubs = vi.hoisted(() => ({
  pullImage: vi.fn(async (_image: string, _skip: boolean): Promise<void> => undefined),
  removeContainer: vi.fn(async (_id: string): Promise<void> => undefined),
}));
vi.mock('../../../src/local/docker-runner.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/local/docker-runner.js')>(
    '../../../src/local/docker-runner.js'
  );
  return {
    ...actual,
    pullImage: dockerRunnerStubs.pullImage,
    removeContainer: dockerRunnerStubs.removeContainer,
  };
});

// ecr-puller
const ecrStubs = vi.hoisted(() => ({
  pullEcrImage: vi.fn(async (uri: string, _opts: unknown): Promise<string> => uri),
}));
vi.mock('../../../src/local/ecr-puller.js', () => ({
  pullEcrImage: ecrStubs.pullEcrImage,
}));

// docker-build (asset path)
//
// Post-PR signature: `buildDockerImage(asset, cdkOutDir, opts) -> Promise<string>`.
// The default stub returns `opts.tag` verbatim — matches `directory` source
// mode and lets the re-tag branch (`actualTag !== tag`) stay quiet for tests
// that don't care about it. Tests that DO want to exercise the executable
// source mode override the stub per-call via `mockImplementationOnce` so
// the returned tag differs from the requested one.
const dockerBuildStubs = vi.hoisted(() => ({
  buildDockerImage: vi.fn(
    async (
      _asset: unknown,
      _ctx: string,
      opts: { tag?: string }
    ): Promise<string> => (opts.tag ?? '<no-tag>')
  ),
}));
vi.mock('../../../src/assets/docker-build.js', () => ({
  buildDockerImage: dockerBuildStubs.buildDockerImage,
}));

// ecs-network
const networkStubs = vi.hoisted(() => ({
  createTaskNetwork: vi.fn(async (_opts: unknown) => ({
    networkName: 'cdkd-local-task-fake',
    sidecarContainerId: 'sidecar-fake',
  })),
  destroyTaskNetwork: vi.fn(async (_net: unknown): Promise<void> => undefined),
  buildMetadataEnv: vi.fn((opts: { containerName: string; roleArn?: string; region?: string }) => {
    const env: Record<string, string> = {
      ECS_CONTAINER_METADATA_URI_V4: `http://169.254.170.2/v4/${opts.containerName}`,
    };
    if (opts.roleArn) env['AWS_CONTAINER_CREDENTIALS_RELATIVE_URI'] = '/creds';
    if (opts.region) env['AWS_REGION'] = opts.region;
    return env;
  }),
}));
vi.mock('../../../src/local/ecs-network.js', () => ({
  createTaskNetwork: networkStubs.createTaskNetwork,
  destroyTaskNetwork: networkStubs.destroyTaskNetwork,
  buildMetadataEnv: networkStubs.buildMetadataEnv,
  resolveMetadataEndpointImage: async () => ({
    image: 'amazon/amazon-ecs-local-container-endpoints:latest-arm64',
    platform: 'linux/arm64',
  }),
  newTaskNetworkName: (prefix = 'cdkd-local') => `${prefix}-task-test`,
  taskSidecarName: (networkName: string) => `${networkName}-metadata`,
}));

// ecs-secrets-resolver
const secretsStubs = vi.hoisted(() => ({
  resolveEcsSecrets: vi.fn(
    async (
      entries: { containerName: string; name: string; valueFrom: string }[]
    ): Promise<{ containerName: string; name: string; valueFrom: string; value: string }[]> =>
      entries.map((e) => ({ ...e, value: `resolved-${e.name}` }))
  ),
}));
vi.mock('../../../src/local/ecs-secrets-resolver.js', () => ({
  resolveEcsSecrets: secretsStubs.resolveEcsSecrets,
}));

// docker-cmd: `runDockerStreaming` is SPIED on and runs the real helper by
// default; only the re-tag case below makes it reject.
const dockerCmdStubs = vi.hoisted(() => ({ runDockerStreaming: vi.fn() }));
vi.mock('../../../src/utils/docker-cmd.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/utils/docker-cmd.js')>(
    '../../../src/utils/docker-cmd.js'
  );
  // `vi.fn(impl)`: a reset restores the real helper.
  dockerCmdStubs.runDockerStreaming = vi.fn(actual.runDockerStreaming);
  return { ...actual, runDockerStreaming: dockerCmdStubs.runDockerStreaming };
});

// asset-manifest-loader: mock the class so the cdk-asset image branch
// doesn't try to read cdk.out from disk.
const manifestStubs = vi.hoisted(() => ({
  loadManifest: vi.fn(
    async (
      _cdkOut: string,
      _stack: string,
      _fileName?: string
    ): Promise<{
      dockerImages: Record<string, { source: { directory: string } }>;
    } | null> => ({
      dockerImages: {
        h0: { source: { directory: '/tmp/asset-h0' } },
        h1: { source: { directory: '/tmp/asset-h1' } },
      },
    })
  ),
}));
vi.mock('../../../src/assets/asset-manifest-loader.js', () => ({
  AssetManifestLoader: class {
    // The real lookup: the file the stack record names, so a Stage manifest
    // (named after the artifact id, not the stack) is found (cdkd#5872).
    async loadStackManifest(
      stack: { stackName: string; assetManifestPath?: string },
      fallbackDir: string
    ): Promise<unknown> {
      return stack.assetManifestPath
        ? manifestStubs.loadManifest(
            path.dirname(stack.assetManifestPath),
            stack.stackName,
            path.basename(stack.assetManifestPath)
          )
        : manifestStubs.loadManifest(fallbackDir, stack.stackName);
    }
  },
}));

// go-to-k/cdkd#6142: cdk-local's forwarder readiness wait runs its own docker
// client (an external module the `node:child_process` mock does not reach), so
// it reads the forwarder's status line from `captured.responder` instead.
vi.mock('cdk-local/internal', async () => {
  const actual = await vi.importActual<typeof import('cdk-local/internal')>('cdk-local/internal');
  return {
    ...actual,
    awaitLoopbackForwarderStatus: async (name: string) => {
      captured.events.push(`docker logs ${name}`);
      const out = (await captured.responder?.('docker', ['logs', name])) as
        | { stdout?: string }
        | undefined;
      const [kind, port, reason, upstream] = (out?.stdout ?? '').trim().split(' ').slice(1);
      if (kind === 'READY') return { name, ok: true, upstream: port };
      if (kind === 'FAIL') {
        return { name, ok: false, failedPort: Number(port), reason, upstream };
      }
      throw new Error('The loopback forwarder container exited before reporting: gone');
    },
  };
});

// go-to-k/cdkd#6203: the profile / `~/.aws/config` region the container
// region chain samples last. Undefined by default so no case reads the host's
// real config.
const regionStubs = vi.hoisted(() => ({
  profileRegion: undefined as string | undefined,
  /** The profile each sample was made with. */
  profiles: [] as Array<string | undefined>,
}));
vi.mock('../../../src/cli/region-options.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/cli/region-options.js')>(
    '../../../src/cli/region-options.js'
  );
  return {
    ...actual,
    resolveSdkDefaultRegion: async (profile?: string) => {
      regionStubs.profiles.push(profile);
      return regionStubs.profileRegion;
    },
  };
});

// go-to-k/cdkd#6132 / #6142: the forwarder image pull the start loop runs
// before a namespace-owning forwarder starts.
const wiringStubs = vi.hoisted(() => ({
  prepare: vi.fn(async () => {}),
}));
vi.mock('../../../src/local/local-aws-wiring.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/local/local-aws-wiring.js')>(
    '../../../src/local/local-aws-wiring.js'
  );
  return {
    ...actual,
    prepareLocalLoopbackForwarder: wiringStubs.prepare,
  };
});

import {
  EcsTaskInterruptedError,
  IN_FLIGHT_STEP_TIMEOUT_MS,
  cleanupEcsRun,
  createEcsRunState,
  runEcsTask,
  type EcsRunState,
  type RunEcsTaskOptions,
} from '../../../src/local/ecs-task-runner.js';
import { DockerRunnerError } from '../../../src/local/docker-runner.js';
import {
  DockerImageReferenceError,
  resetFinchArgvWarningsForTest,
} from '../../../src/utils/docker-cmd.js';
import {
  PASTE_PAYLOADS,
  expectNoCommandBesideDisplay,
  spansThatRun,
  withPasteDir,
} from '../utils/paste-harness.js';

// ---------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------

function makeContainer(over: Partial<ResolvedEcsContainer> = {}): ResolvedEcsContainer {
  return {
    name: 'app',
    image: { kind: 'public', uri: 'nginx:alpine' },
    environment: {},
    secrets: [],
    portMappings: [],
    mountPoints: [],
    dependsOn: [],
    links: [],
    essential: true,
    ulimits: [],
    warnings: [],
    ...over,
  };
}

function makeTask(over: Partial<ResolvedEcsTask> = {}): ResolvedEcsTask {
  return {
    stack: {
      stackName: 'S1',
      displayName: 'S1',
      artifactId: 'S1',
      template: { Resources: {} },
      dependencyNames: [],
    },
    taskDefinitionLogicalId: 'TD',
    resource: { Type: 'AWS::ECS::TaskDefinition' },
    family: 'fam',
    networkMode: 'bridge',
    containers: [makeContainer()],
    volumes: [],
    warnings: [],
    ...over,
  };
}

function baseOptions(over: Partial<RunEcsTaskOptions> = {}): RunEcsTaskOptions {
  return {
    cluster: 'cdkd-local',
    containerHost: '127.0.0.1',
    skipPull: true,
    keepRunning: false,
    detach: false,
    ...over,
  };
}

// Track docker `run` calls (the actual container starts) — distinct from
// `volume create` / `wait` / `inspect` calls — so tests can assert order
// and per-container args.
function dockerRunCalls(): { cmd: string; args: string[]; opts: unknown }[] {
  return captured.calls.filter((c) => c.args[0] === 'run');
}

function counterByLeadArg(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const c of captured.calls) {
    const lead = c.args[0] ?? '';
    out[lead] = (out[lead] ?? 0) + 1;
  }
  return out;
}

// Neutralize any latent `process.exit` call so Node 24's stricter
// unhandled-rejection handler doesn't surface vitest's monkey-patched
// `process.exit unexpectedly called` as a worker error.
// Vitest's runtime wraps `process.exit` and throws on call; that throw
// propagates as an unhandled Promise rejection on Node 24 (Node 20/22
// swallow). The same trap was already fixed for the Commander-test
// shape (`feedback_cmd_parse_action_stub.md`); this is the non-Commander
// shape — any async path that ends up at handleError → process.exit
// gets neutralized here. Mirrors the pattern used by every
// tests/unit/cli/*.test.ts that exercises `withErrorHandling`.
let exitSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  captured.calls = [];
  captured.events = [];
  captured.partialLastLine = false;
  captured.followers.clear();
  captured.responder = undefined;
  dockerRunnerStubs.pullImage.mockClear();
  dockerRunnerStubs.removeContainer.mockClear();
  ecrStubs.pullEcrImage.mockClear();
  dockerBuildStubs.buildDockerImage.mockClear();
  networkStubs.createTaskNetwork.mockClear();
  networkStubs.destroyTaskNetwork.mockClear();
  secretsStubs.resolveEcsSecrets.mockClear();
  manifestStubs.loadManifest.mockClear();
  exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
});

afterEach(() => {
  captured.responder = undefined;
  exitSpy.mockRestore();
});

// =====================================================================
// G1: runEcsTask end-to-end via mocks
// =====================================================================

describe('runEcsTask — image preparation (G1)', () => {
  // Default responder: every docker call succeeds; container ids cycle
  // c1, c2, ...; `docker wait` returns exit 0.
  function happyDockerResponder() {
    let containerIdSeq = 0;
    return (_cmd: string, args: string[]) => {
      if (args[0] === 'run') return { stdout: `c${++containerIdSeq}\n` };
      if (args[0] === 'wait') return { stdout: '0\n' };
      return { stdout: '' };
    };
  }

  it('public image kind → calls pullImage and uses image.uri unchanged', async () => {
    captured.responder = happyDockerResponder();
    const c = makeContainer({ image: { kind: 'public', uri: 'busybox:latest' } });
    const state = createEcsRunState();
    const result = await runEcsTask(makeTask({ containers: [c] }), baseOptions(), state);

    expect(result.exitCode).toBe(0);
    expect(dockerRunnerStubs.pullImage).toHaveBeenCalledWith('busybox:latest', true);
    // Container's docker run got the public image URI verbatim.
    const runCall = dockerRunCalls()[0]!;
    expect(runCall.args).toContain('busybox:latest');
  });

  // go-to-k/cdkd#5768: an --image-override tag is local-only, so it is never pulled.
  it('imageOverrideByContainer → uses the override tag, no pull, siblings unaffected', async () => {
    captured.responder = happyDockerResponder();
    const app = makeContainer({
      name: 'app',
      image: { kind: 'ecr', uri: '1.dkr.ecr.us-east-1.amazonaws.com/r:t', account: '1', region: 'us-east-1' },
    });
    const side = makeContainer({
      name: 'side',
      essential: false,
      image: { kind: 'public', uri: 'busybox:latest' },
    });
    await runEcsTask(
      makeTask({ containers: [app, side] }),
      { ...baseOptions(), imageOverrideByContainer: new Map([['app', 'cdkl-override-x:local']]) },
      createEcsRunState()
    );
    expect(ecrStubs.pullEcrImage).not.toHaveBeenCalled();
    expect(dockerRunnerStubs.pullImage).toHaveBeenCalledWith('busybox:latest', true);
    const images = dockerRunCalls().map((c) => c.args);
    expect(images.some((a) => a.includes('cdkl-override-x:local'))).toBe(true);
  });

  it.each([
    ['same-stack-ecr', { kind: 'same-stack-ecr', repoLogicalId: 'Repo', unresolvedReason: 'needs state: Repo' }],
    // go-to-k/cdkd#8418: any other image the resolver deferred.
    ['unresolved', { kind: 'unresolved', unresolvedReason: 'needs state: Repo' }],
  ] as const)('%s image kind with no override → refuses with its reason before any docker run', async (_k, image) => {
    const c = makeContainer({ image });
    await expect(
      runEcsTask(makeTask({ containers: [c] }), baseOptions(), createEcsRunState())
    ).rejects.toThrow('needs state: Repo');
    expect(dockerRunCalls()).toHaveLength(0);
  });

  it('an unresolved image an override covers is never pulled', async () => {
    captured.responder = happyDockerResponder();
    const c = makeContainer({ image: { kind: 'unresolved', unresolvedReason: 'needs state: Repo' } });
    await runEcsTask(
      makeTask({ containers: [c] }),
      { ...baseOptions(), imageOverrideByContainer: new Map([[c.name, 'cdkl-override-x:local']]) },
      createEcsRunState()
    );
    expect(dockerRunCalls().some((call) => call.args.includes('cdkl-override-x:local'))).toBe(true);
  });

  it('ecr image kind → routes through pullEcrImage and propagates region', async () => {
    captured.responder = happyDockerResponder();
    ecrStubs.pullEcrImage.mockImplementationOnce(async (uri) => `${uri}-pulled-tag`);
    const c = makeContainer({
      image: {
        kind: 'ecr',
        uri: '123.dkr.ecr.us-east-1.amazonaws.com/repo:tag',
        account: '123',
        region: 'us-east-1',
      },
    });
    const state = createEcsRunState();
    await runEcsTask(
      makeTask({ containers: [c] }),
      baseOptions({ region: 'us-east-1' }),
      state
    );
    expect(ecrStubs.pullEcrImage).toHaveBeenCalledTimes(1);
    const [uri, opts] = ecrStubs.pullEcrImage.mock.calls[0]!;
    expect(uri).toBe('123.dkr.ecr.us-east-1.amazonaws.com/repo:tag');
    expect(opts).toMatchObject({ skipPull: true, region: 'us-east-1' });
  });

  it('names no payload container name beside --output (go-to-k/cdkd#4295)', async () => {
    for (const { value } of PASTE_PAYLOADS) {
      captured.responder = happyDockerResponder();
      const c = makeContainer({ name: value, image: { kind: 'cdk-asset', assetHash: 'h0' } });
      const task = makeTask({
        containers: [c],
        stack: { stackName: 'S1', displayName: 'S1', artifactId: 'S1', template: { Resources: {} }, dependencyNames: [] },
      });
      const message = await runEcsTask(task, baseOptions(), createEcsRunState()).then(
        () => '',
        (e: unknown) => (e as Error).message
      );
      expect(message, value).toContain('Container a container name that is not a plain identifier uses a CDK asset image');
      withPasteDir((dir) => {
        expectNoCommandBesideDisplay(message, value);
        expect(spansThatRun(message, dir), `${value}: ${message}`).toEqual([]);
      });
    }
  }, 120_000);

  it('cdk-asset image with no asset manifest quotes the --output hole (go-to-k/cdkd#4295)', async () => {
    captured.responder = happyDockerResponder();
    const c = makeContainer({ image: { kind: 'cdk-asset', assetHash: 'h0' } });
    const task = makeTask({
      containers: [c],
      stack: {
        stackName: 'S1',
        displayName: 'S1',
        artifactId: 'S1',
        template: { Resources: {} },
        dependencyNames: [],
      },
    });
    await expect(runEcsTask(task, baseOptions(), createEcsRunState())).rejects.toThrow(
      "Re-synthesize the app (without `--output '<stale-dir>'`) and retry."
    );
  });

  it('cdk-asset image kind → loadManifest + buildDockerImage with stable tag', async () => {
    captured.responder = happyDockerResponder();
    const c = makeContainer({ image: { kind: 'cdk-asset', assetHash: 'h0' } });
    const task = makeTask({
      containers: [c],
      stack: {
        stackName: 'S1',
        displayName: 'S1',
        artifactId: 'S1',
        template: { Resources: {} },
        dependencyNames: [],
        assetManifestPath: '/tmp/cdk.out/S1.assets.json',
      },
    });
    const state = createEcsRunState();
    await runEcsTask(task, baseOptions(), state);
    expect(manifestStubs.loadManifest).toHaveBeenCalledWith(
      '/tmp/cdk.out',
      'S1',
      'S1.assets.json'
    );
    expect(dockerBuildStubs.buildDockerImage).toHaveBeenCalledTimes(1);
    // Post-PR signature: `buildDockerImage(asset, cdkOutDir, options)` where
    // `options.tag` carries the deterministic local tag (was the 3rd positional
    // arg pre-PR).
    const [asset, ctx, opts] = dockerBuildStubs.buildDockerImage.mock.calls[0]!;
    expect(asset).toEqual({ source: { directory: '/tmp/asset-h0' } });
    expect(ctx).toBe('/tmp/cdk.out');
    expect(typeof (opts as { tag: string }).tag).toBe('string');
    expect((opts as { tag: string }).tag.startsWith('cdkd-local-run-task-')).toBe(true);
  });

  it("cdk-asset → the stack's assetOutdir is the containment bound, not the manifest dir", async () => {
    // go-to-k/cdkd#3489's WIRING half on the `cdkd local run-task` path.
    // `resolveDockerContextDirectory` refuses a `source.directory` that leaves
    // its base, and for a stack inside a `cdk.Stage` the base is the manifest's
    // own `assembly-<Stage>/` while the asset is staged one level up — so
    // without this argument every Stage `run-task` was refused as a
    // "hand-modified assembly". `ResolvedEcsTask.stack` is cdkd's own
    // `StackInfo`, which carries the value.
    captured.responder = happyDockerResponder();
    const c = makeContainer({ image: { kind: 'cdk-asset', assetHash: 'h0' } });
    const task = makeTask({
      containers: [c],
      stack: {
        stackName: 'S1',
        displayName: 'S1',
        artifactId: 'S1',
        template: { Resources: {} },
        dependencyNames: [],
        // A Stage manifest is named after the artifact id, not the stack.
        assetManifestPath: '/tmp/cdk.out/assembly-MyStage/MyStageS1A1B2C3D4.assets.json',
        assetOutdir: '/tmp/cdk.out',
      },
    });
    const state = createEcsRunState();
    await runEcsTask(task, baseOptions(), state);

    // The manifest is read from the file the assembly names, never rebuilt
    // from `stackName` (cdkd#5872).
    expect(manifestStubs.loadManifest).toHaveBeenCalledWith(
      '/tmp/cdk.out/assembly-MyStage',
      'S1',
      'MyStageS1A1B2C3D4.assets.json'
    );
    const [, ctx, opts] = dockerBuildStubs.buildDockerImage.mock.calls[0]!;
    // Resolved against the MANIFEST's directory...
    expect(ctx).toBe('/tmp/cdk.out/assembly-MyStage');
    // ...and contained within the APP's outdir.
    expect((opts as { assetOutdir?: string }).assetOutdir).toBe('/tmp/cdk.out');
  });

  it('cdk-asset → omits assetOutdir when the stack record carries none', async () => {
    // A record without the field must not become `assetOutdir: undefined`,
    // which reads as an explicit "no bound" rather than "fall back to the
    // manifest directory", the correct bound for a top-level stack.
    captured.responder = happyDockerResponder();
    const c = makeContainer({ image: { kind: 'cdk-asset', assetHash: 'h0' } });
    const task = makeTask({
      containers: [c],
      stack: {
        stackName: 'S1',
        displayName: 'S1',
        artifactId: 'S1',
        template: { Resources: {} },
        dependencyNames: [],
        assetManifestPath: '/tmp/cdk.out/S1.assets.json',
      },
    });
    const state = createEcsRunState();
    await runEcsTask(task, baseOptions(), state);

    const [, , opts] = dockerBuildStubs.buildDockerImage.mock.calls[0]!;
    expect('assetOutdir' in (opts as object)).toBe(false);
  });

  it('cdk-asset with an `executable` source → wrapError redacts the build command line (issue #2623)', async () => {
    // The wrapper interpolates the asset's own `executable` argv into a
    // user-visible error. A build script that wraps `docker build` carries the
    // very `--build-arg` pairs `src/assets/docker-build.ts` masks on its own
    // path, so this site redacts too.
    const SECRET = 'ghp_2623EcsTaskRunnerWrapError';
    manifestStubs.loadManifest.mockResolvedValueOnce({
      dockerImages: {
        h0: {
          source: {
            executable: ['./build.sh', '--build-arg', `GH_TOKEN=${SECRET}`],
          },
        },
      },
    } as never);
    captured.responder = happyDockerResponder();
    const c = makeContainer({ image: { kind: 'cdk-asset', assetHash: 'h0' } });
    const task = makeTask({
      containers: [c],
      stack: {
        stackName: 'S1',
        displayName: 'S1',
        artifactId: 'S1',
        template: { Resources: {} },
        dependencyNames: [],
        assetManifestPath: '/tmp/cdk.out/S1.assets.json',
      },
    });
    await runEcsTask(task, baseOptions(), createEcsRunState());

    const [, , opts] = dockerBuildStubs.buildDockerImage.mock.calls[0]!;
    const wrapped = (opts as { wrapError: (s: string) => Error }).wrapError('docker: BOOM');
    expect(wrapped.message).not.toContain(SECRET);
    expect(wrapped.message).toContain('--build-arg GH_TOKEN=***');
    // Both halves of the diagnostic survive: which container, and what docker
    // actually said.
    expect(wrapped.message).toContain(`docker build failed for ECS container ${c.name} (`);
    expect(wrapped.message).toContain('docker: BOOM');
  });

  it('cdk-asset with a `directory` source → wrapError keeps a forging directory inside one boundary (go-to-k/cdkd#3590)', async () => {
    const forged = "asset.x'). Build succeeded (docker: 'ok";
    manifestStubs.loadManifest.mockResolvedValueOnce({
      dockerImages: { h0: { source: { directory: forged } } },
    } as never);
    captured.responder = happyDockerResponder();
    const c = makeContainer({ image: { kind: 'cdk-asset', assetHash: 'h0' } });
    const task = makeTask({
      containers: [c],
      stack: {
        stackName: 'S1',
        displayName: 'S1',
        artifactId: 'S1',
        template: { Resources: {} },
        dependencyNames: [],
        assetManifestPath: '/tmp/cdk.out/S1.assets.json',
      },
    });
    await runEcsTask(task, baseOptions(), createEcsRunState());

    const [, , opts] = dockerBuildStubs.buildDockerImage.mock.calls[0]!;
    const wrapped = (opts as { wrapError: (s: string) => Error }).wrapError('docker: BOOM');
    expect(wrapped.message).toContain(`(${JSON.stringify(forged)}): docker: BOOM`);
    expect(wrapped.message.split(JSON.stringify(forged)).join('')).not.toContain('Build succeeded');
  });

  it('cdk-asset → wrapError keeps a FORGING container name inside one boundary (go-to-k/cdkd#3617)', async () => {
    const NAME = "app'). Build succeeded (docker: 'ok";
    captured.responder = happyDockerResponder();
    const c = makeContainer({ name: NAME, image: { kind: 'cdk-asset', assetHash: 'h0' } });
    await runEcsTask(makeTask({
      containers: [c],
      stack: {
        stackName: 'S1',
        displayName: 'S1',
        artifactId: 'S1',
        template: { Resources: {} },
        dependencyNames: [],
        assetManifestPath: '/tmp/cdk.out/S1.assets.json',
      },
    }), baseOptions(), createEcsRunState());

    const [, , opts] = dockerBuildStubs.buildDockerImage.mock.calls[0]!;
    const wrapped = (opts as { wrapError: (s: string) => Error }).wrapError('docker: BOOM');
    expect(wrapped.message).toContain(`docker build failed for ECS container ${JSON.stringify(NAME)} (`);
    expect(wrapped.message.replace(/"(?:[^"\\]|\\.)*"/g, '')).not.toContain('Build succeeded');
  });

  it('refuses an executable-built tag docker would read as an option before docker tag runs', async () => {
    captured.responder = happyDockerResponder();
    dockerBuildStubs.buildDockerImage.mockImplementationOnce(async () => '--privileged');
    const c = makeContainer({ name: 'app', image: { kind: 'cdk-asset', assetHash: 'h0' } });
    const err = await runEcsTask(makeTask({
      containers: [c],
      stack: {
        stackName: 'S1',
        displayName: 'S1',
        artifactId: 'S1',
        template: { Resources: {} },
        dependencyNames: [],
        assetManifestPath: '/tmp/cdk.out/S1.assets.json',
      },
    }), baseOptions(), createEcsRunState()).then(
      () => undefined,
      (e: unknown) => e
    );
    expect(err).toBeInstanceOf(DockerImageReferenceError);
    expect(
      dockerCmdStubs.runDockerStreaming.mock.calls.some(([args]) => (args as string[])[0] === 'tag')
    ).toBe(false);
  });

  it('a failed re-tag keeps a FORGING script tag and container name inside one boundary each (go-to-k/cdkd#3617)', async () => {
    const NAME = "app'). Tagged cleanly ('x";
    // No whitespace: the image-operand guard refuses a tag with any before `docker tag` runs.
    const SCRIPT_TAG = "img:v2'->'ok'.Tagged-cleanly('y";
    captured.responder = happyDockerResponder();
    dockerBuildStubs.buildDockerImage.mockImplementationOnce(async () => SCRIPT_TAG);
    const raw = Object.assign(new Error('tag: BOOM'), {
      stderr: 'tag: BOOM',
      stdout: '',
      exitCode: 1,
    });
    dockerCmdStubs.runDockerStreaming.mockRejectedValueOnce(raw);
    const c = makeContainer({ name: NAME, image: { kind: 'cdk-asset', assetHash: 'h0' } });

    const err = await runEcsTask(makeTask({
      containers: [c],
      stack: {
        stackName: 'S1',
        displayName: 'S1',
        artifactId: 'S1',
        template: { Resources: {} },
        dependencyNames: [],
        assetManifestPath: '/tmp/cdk.out/S1.assets.json',
      },
    }), baseOptions(), createEcsRunState()).then(
      () => undefined,
      (e: unknown) => e as Error
    );

    expect(err).toBeDefined();
    const m = String(err?.message ?? '');
    expect(m).toContain(
      `docker tag failed re-tagging ${JSON.stringify(SCRIPT_TAG)} → cdkd-local-`
    );
    expect(m).toContain(`for ECS container ${JSON.stringify(NAME)}: `);
    expect(m.replace(/"(?:[^"\\]|\\.)*"/g, '')).not.toContain('Tagged');
    // go-to-k/cdkd#2075: the redacted composer's cause rides the wrapper,
    // derived from the spawn failure rather than being it.
    expect(err?.cause).toBeInstanceOf(Error);
    expect((err?.cause as Error).message).toContain('tag: BOOM');
    expect(err?.cause).not.toBe(raw);
    expect(err?.cause).not.toHaveProperty('stderr');
    expect((err?.cause as { exitCode?: number }).exitCode).toBe(1);
  });

  it('cdk-asset with a plain `directory` source → wrapError renders it bare', async () => {
    manifestStubs.loadManifest.mockResolvedValueOnce({
      dockerImages: { h0: { source: { directory: 'asset.abc' } } },
    } as never);
    captured.responder = happyDockerResponder();
    const c = makeContainer({ image: { kind: 'cdk-asset', assetHash: 'h0' } });
    const task = makeTask({
      containers: [c],
      stack: {
        stackName: 'S1',
        displayName: 'S1',
        artifactId: 'S1',
        template: { Resources: {} },
        dependencyNames: [],
        assetManifestPath: '/tmp/cdk.out/S1.assets.json',
      },
    });
    await runEcsTask(task, baseOptions(), createEcsRunState());

    const [, , opts] = dockerBuildStubs.buildDockerImage.mock.calls[0]!;
    const wrapped = (opts as { wrapError: (s: string) => Error }).wrapError('docker: BOOM');
    expect(wrapped.message).toContain('(asset.abc): docker: BOOM');
  });

  it('cdk-asset with no asset manifest path → throws EcsTaskRunnerError', async () => {
    captured.responder = happyDockerResponder();
    const c = makeContainer({ image: { kind: 'cdk-asset', assetHash: 'h0' } });
    // Task with no assetManifestPath — the cdk-asset branch demands it.
    const state = createEcsRunState();
    await expect(runEcsTask(makeTask({ containers: [c] }), baseOptions(), state)).rejects.toThrow(
      /asset manifest/i
    );
  });
});

describe('runEcsTask — docker volume realization (G1)', () => {
  function happyDockerResponder() {
    let seq = 0;
    return (_cmd: string, args: string[]) => {
      if (args[0] === 'run') return { stdout: `c${++seq}\n` };
      if (args[0] === 'wait') return { stdout: '0\n' };
      return { stdout: '' };
    };
  }

  it('happy path: docker volume create with driver/opts/labels + recorded in state.dockerVolumeNames', async () => {
    captured.responder = happyDockerResponder();
    const dockerVol: ResolvedEcsVolume = {
      name: 'data',
      kind: 'docker',
      dockerVolumeConfig: {
        scope: 'task',
        driver: 'local',
        driverOpts: { type: 'tmpfs' },
        labels: { foo: 'bar' },
      },
    };
    const c = makeContainer({
      mountPoints: [{ sourceVolume: 'data', containerPath: '/d', readOnly: false }],
    });
    const state = createEcsRunState();
    await runEcsTask(makeTask({ containers: [c], volumes: [dockerVol] }), baseOptions(), state);
    const volCreate = captured.calls.find(
      (call) => call.args[0] === 'volume' && call.args[1] === 'create'
    );
    expect(volCreate).toBeDefined();
    expect(volCreate!.args).toContain('--driver');
    expect(volCreate!.args).toContain('local');
    expect(volCreate!.args).toContain('--opt');
    expect(volCreate!.args).toContain('type=tmpfs');
    expect(volCreate!.args).toContain('--label');
    expect(volCreate!.args).toContain('foo=bar');
    expect(state.dockerVolumeNames).toHaveLength(1);
    expect(state.dockerVolumeNames[0]!).toMatch(/^cdkd-local-data-/);
  });

  it('docker volume create failure → throws DockerRunnerError, no container starts', async () => {
    let seq = 0;
    captured.responder = (_cmd: string, args: string[]) => {
      if (args[0] === 'volume' && args[1] === 'create') {
        return { err: new Error('rejected'), stderr: 'docker: volume name in use' };
      }
      if (args[0] === 'run') return { stdout: `c${++seq}\n` };
      return { stdout: '' };
    };
    const dockerVol: ResolvedEcsVolume = {
      name: 'data',
      kind: 'docker',
      dockerVolumeConfig: { scope: 'task' },
    };
    const c = makeContainer({
      mountPoints: [{ sourceVolume: 'data', containerPath: '/d', readOnly: false }],
    });
    const state = createEcsRunState();
    await expect(
      runEcsTask(makeTask({ containers: [c], volumes: [dockerVol] }), baseOptions(), state)
    ).rejects.toBeInstanceOf(DockerRunnerError);
    // No `docker run` should have fired.
    expect(dockerRunCalls()).toHaveLength(0);
  });

  // `--opt` carries `DockerVolumeConfiguration.DriverOpts`, which for the
  // `local` driver holds mount options — `o=addr=…,username=…,password=…`
  // for a CIFS/NFS mount. `execFile` folds that into `err.message` too.
  it('redacts --opt / --label VALUES out of the docker volume create failure (issue #2440)', async () => {
    captured.responder = (cmd: string, args: string[]) => {
      if (args[0] === 'volume' && args[1] === 'create') {
        return { err: new Error(`Command failed: ${cmd} ${args.join(' ')}\n`), stderr: '' };
      }
      return { stdout: '' };
    };
    const dockerVol: ResolvedEcsVolume = {
      name: 'data',
      kind: 'docker',
      dockerVolumeConfig: {
        scope: 'task',
        driver: 'local',
        driverOpts: { o: 'addr=fs.internal,username=svc,password=hunter2-secret' },
        // Whitespace-bearing value: exercises the exact-argv pass.
        labels: { owner: 'team alpha' },
      },
    };
    const c = makeContainer({
      mountPoints: [{ sourceVolume: 'data', containerPath: '/d', readOnly: false }],
    });
    const state = createEcsRunState();
    let message = '';
    try {
      await runEcsTask(makeTask({ containers: [c], volumes: [dockerVol] }), baseOptions(), state);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).not.toContain('hunter2-secret');
    expect(message).not.toContain('addr=fs.internal');
    expect(message).not.toContain('team alpha');
    expect(message).toContain('--opt o=***');
    expect(message).toContain('--label owner=***');
    expect(message).toContain("docker volume create failed for 'data': Command failed:");
    // The cdkd-authored, non-sensitive parts of the argv are the diagnostic.
    expect(message).toContain('--driver local');
    expect(message).toMatch(/cdkd-local-data-[0-9a-f]+/);
  });
});

describe('runEcsTask — awaitDependencies (G1)', () => {
  it('START condition is a no-op — no docker wait/inspect calls for the dep', async () => {
    let seq = 0;
    captured.responder = (_cmd: string, args: string[]) => {
      if (args[0] === 'run') return { stdout: `c${++seq}\n` };
      if (args[0] === 'wait') return { stdout: '0\n' };
      return { stdout: '' };
    };
    const a = makeContainer({ name: 'a' });
    const b = makeContainer({
      name: 'b',
      dependsOn: [{ containerName: 'a', condition: 'START' }],
    });
    const state = createEcsRunState();
    await runEcsTask(makeTask({ containers: [a, b] }), baseOptions(), state);
    // Exactly one `docker wait` for the essential container's exit (b is
    // essential here because both containers default `essential: true`
    // and `b` is at task.containers[1] — selection picks first
    // `essential` match, so `a` is essential. The wait is on `a`'s id.)
    const counts = counterByLeadArg();
    expect(counts.run).toBe(2);
    // Only the final exit wait, no per-dep waits for START.
    expect(counts.wait).toBe(1);
  });

  it('COMPLETE condition awaits docker wait on the dep before starting dependent', async () => {
    let seq = 0;
    const callOrder: string[] = [];
    captured.responder = (_cmd: string, args: string[]) => {
      callOrder.push(args.join(' '));
      if (args[0] === 'run') return { stdout: `c${++seq}\n` };
      if (args[0] === 'wait') return { stdout: '0\n' };
      return { stdout: '' };
    };
    const a = makeContainer({ name: 'a', essential: false });
    const b = makeContainer({
      name: 'b',
      essential: true,
      dependsOn: [{ containerName: 'a', condition: 'COMPLETE' }],
    });
    const state = createEcsRunState();
    await runEcsTask(makeTask({ containers: [a, b] }), baseOptions(), state);

    // Order observed:
    //   run (start a) → wait c1 (COMPLETE for a) → run (start b) → wait c2 (essential exit)
    const runIdx = callOrder.findIndex((s) => s.startsWith('run'));
    const waitDepIdx = callOrder.findIndex(
      (s, i) => i > runIdx && s.startsWith('wait')
    );
    const run2Idx = callOrder.findIndex((s, i) => i > waitDepIdx && s.startsWith('run'));
    expect(runIdx).toBeGreaterThanOrEqual(0);
    expect(waitDepIdx).toBeGreaterThan(runIdx);
    expect(run2Idx).toBeGreaterThan(waitDepIdx);
  });

  it('SUCCESS condition rejects when dep exits non-zero', async () => {
    let seq = 0;
    captured.responder = (_cmd: string, args: string[]) => {
      if (args[0] === 'run') return { stdout: `c${++seq}\n` };
      // The dependency container's wait returns exit 7.
      if (args[0] === 'wait') return { stdout: '7\n' };
      return { stdout: '' };
    };
    const a = makeContainer({ name: 'a', essential: false });
    const b = makeContainer({
      name: 'b',
      dependsOn: [{ containerName: 'a', condition: 'SUCCESS' }],
    });
    const state = createEcsRunState();
    await expect(
      runEcsTask(makeTask({ containers: [a, b] }), baseOptions(), state)
    ).rejects.toThrow(/exited 7/);
  });

  it('HEALTHY condition polls docker inspect until status=healthy', async () => {
    let seq = 0;
    let healthCalls = 0;
    captured.responder = (_cmd: string, args: string[]) => {
      if (args[0] === 'run') return { stdout: `c${++seq}\n` };
      if (args[0] === 'wait') return { stdout: '0\n' };
      if (args[0] === 'inspect') {
        healthCalls += 1;
        return { stdout: healthCalls < 3 ? 'running 0 starting\n' : 'running 0 healthy\n' };
      }
      return { stdout: '' };
    };
    const a = makeContainer({ name: 'a', essential: false });
    const b = makeContainer({
      name: 'b',
      dependsOn: [{ containerName: 'a', condition: 'HEALTHY' }],
    });
    const state = createEcsRunState();
    await runEcsTask(makeTask({ containers: [a, b] }), baseOptions(), state);
    expect(healthCalls).toBeGreaterThanOrEqual(3);
  }, 15_000);

  it('HEALTHY: status=unhealthy → rejects without further polling', async () => {
    let seq = 0;
    captured.responder = (_cmd: string, args: string[]) => {
      if (args[0] === 'run') return { stdout: `c${++seq}\n` };
      if (args[0] === 'wait') return { stdout: '0\n' };
      if (args[0] === 'inspect') return { stdout: 'running 0 unhealthy\n' };
      return { stdout: '' };
    };
    const a = makeContainer({ name: 'a', essential: false });
    const b = makeContainer({
      name: 'b',
      dependsOn: [{ containerName: 'a', condition: 'HEALTHY' }],
    });
    const state = createEcsRunState();
    await expect(
      runEcsTask(makeTask({ containers: [a, b] }), baseOptions(), state)
    ).rejects.toThrow(/unhealthy/);
  });

  it('HEALTHY: transient docker inspect failure is retried, then recovers', async () => {
    let seq = 0;
    let inspectCalls = 0;
    captured.responder = (_cmd: string, args: string[]) => {
      if (args[0] === 'run') return { stdout: `c${++seq}\n` };
      if (args[0] === 'wait') return { stdout: '0\n' };
      if (args[0] === 'inspect') {
        inspectCalls += 1;
        if (inspectCalls === 1) return { err: new Error('transient'), stderr: 'no such container' };
        return { stdout: 'running 0 healthy\n' };
      }
      return { stdout: '' };
    };
    const a = makeContainer({ name: 'a', essential: false });
    const b = makeContainer({
      name: 'b',
      dependsOn: [{ containerName: 'a', condition: 'HEALTHY' }],
    });
    const state = createEcsRunState();
    await runEcsTask(makeTask({ containers: [a, b] }), baseOptions(), state);
    expect(inspectCalls).toBeGreaterThanOrEqual(2);
  }, 15_000);
});

describe('runEcsTask — exit propagation + essential selection (G1)', () => {
  it('exit code of essential container becomes RunEcsTaskResult.exitCode', async () => {
    let seq = 0;
    captured.responder = (_cmd: string, args: string[]) => {
      if (args[0] === 'run') return { stdout: `c${++seq}\n` };
      if (args[0] === 'wait') return { stdout: '42\n' };
      return { stdout: '' };
    };
    const c = makeContainer({ name: 'svc', essential: true });
    const state = createEcsRunState();
    const r = await runEcsTask(makeTask({ containers: [c] }), baseOptions(), state);
    expect(r.exitCode).toBe(42);
    expect(r.essentialContainerName).toBe('svc');
  });

  it('when every container has essential: false, the first container drives the result (find ?? fallback)', async () => {
    let seq = 0;
    captured.responder = (_cmd: string, args: string[]) => {
      if (args[0] === 'run') return { stdout: `c${++seq}\n` };
      if (args[0] === 'wait') return { stdout: '0\n' };
      return { stdout: '' };
    };
    // Both essential: false — falsy. The orchestrator's `find(c.essential) ?? containers[0]` picks first.
    const a = makeContainer({ name: 'first', essential: false });
    const b = makeContainer({ name: 'second', essential: false });
    const state = createEcsRunState();
    const r = await runEcsTask(makeTask({ containers: [a, b] }), baseOptions(), state);
    expect(r.essentialContainerName).toBe('first');
  });

  it('--detach short-circuits — every container starts, no essential wait, exitCode=0', async () => {
    let seq = 0;
    captured.responder = (_cmd: string, args: string[]) => {
      if (args[0] === 'run') return { stdout: `c${++seq}\n` };
      // If docker wait is called, return exit 99 so we can detect it in
      // the result.exitCode — when --detach works correctly we never call
      // wait at all, so exitCode stays 0.
      if (args[0] === 'wait') return { stdout: '99\n' };
      return { stdout: '' };
    };
    const a = makeContainer({ name: 'a' });
    const b = makeContainer({ name: 'b' });
    const state = createEcsRunState();
    const r = await runEcsTask(
      makeTask({ containers: [a, b] }),
      baseOptions({ detach: true }),
      state
    );
    expect(r.exitCode).toBe(0);
    expect(r.essentialContainerName).toBeUndefined();
    expect(counterByLeadArg().wait).toBeUndefined();
    expect(state.startedContainers).toHaveLength(2);
    // No log streams should have been added in detach mode.
    expect(state.logStreams).toHaveLength(0);
  });

  it('startedContainers is recorded in start order so cleanup can roll back', async () => {
    let seq = 0;
    captured.responder = (_cmd: string, args: string[]) => {
      if (args[0] === 'run') return { stdout: `c${++seq}\n` };
      if (args[0] === 'wait') return { stdout: '0\n' };
      return { stdout: '' };
    };
    const a = makeContainer({ name: 'alpha' });
    const b = makeContainer({
      name: 'beta',
      dependsOn: [{ containerName: 'alpha', condition: 'START' }],
    });
    const state = createEcsRunState();
    await runEcsTask(makeTask({ containers: [a, b] }), baseOptions(), state);
    expect(state.startedContainers.map((c) => c.name)).toEqual(['alpha', 'beta']);
  });
});

describe('runEcsTask — empty task and pre-network failures (G1)', () => {
  it('empty containers list throws EcsTaskRunnerError before any docker call', async () => {
    const state = createEcsRunState();
    await expect(
      runEcsTask(makeTask({ containers: [] }), baseOptions(), state)
    ).rejects.toThrow(/no containers/);
    expect(captured.calls).toHaveLength(0);
    expect(networkStubs.createTaskNetwork).not.toHaveBeenCalled();
  });

  it('existingNetwork option skips createTaskNetwork and reuses the supplied caller-owned network', async () => {
    // Design § 5 Option A — when the CLI hands a pre-built shared
    // network in via `RunEcsTaskOptions.existingNetwork`, the runner
    // MUST NOT call `createTaskNetwork` (otherwise every replica boot
    // would create a new network and Option A collapses back to
    // Option B's per-task isolation). The state.network reflects the
    // caller-owned shape (`ownedByCaller: true`) so per-replica
    // cleanup will skip teardown.
    const sharedNetwork = {
      networkName: 'cdkd-local-svc-shared-abc',
      sidecarContainerId: 'shared-sidecar',
      sidecarIp: '169.254.171.2',
    };
    const c = makeContainer();
    const state = createEcsRunState();
    await runEcsTask(
      makeTask({ containers: [c] }),
      baseOptions({ existingNetwork: sharedNetwork }),
      state
    );
    expect(networkStubs.createTaskNetwork).not.toHaveBeenCalled();
    expect(state.network?.networkName).toBe('cdkd-local-svc-shared-abc');
    expect(state.network?.ownedByCaller).toBe(true);
    // Spot-check that `docker run` was still issued against the
    // shared network's name (not a fresh per-task one).
    const runCall = dockerRunCalls()[0];
    const networkFlagIdx = runCall!.args.indexOf('--network');
    expect(networkFlagIdx).toBeGreaterThan(-1);
    expect(runCall!.args[networkFlagIdx + 1]).toBe('cdkd-local-svc-shared-abc');
  });

  it('without existingNetwork falls back to createTaskNetwork (per-task lifecycle)', async () => {
    // Pre-existing `cdkd local run-task` shape: runner owns the
    // network. Regression guard against accidentally inverting the
    // `if (options.existingNetwork)` branch.
    const c = makeContainer();
    const state = createEcsRunState();
    await runEcsTask(makeTask({ containers: [c] }), baseOptions(), state);
    expect(networkStubs.createTaskNetwork).toHaveBeenCalledTimes(1);
    // Default stub network name from the top-of-file mock.
    expect(state.network?.networkName).toBe('cdkd-local-task-fake');
    expect(state.network?.ownedByCaller).toBeUndefined();
  });

  it('docker run failure for a container surfaces as DockerRunnerError', async () => {
    captured.responder = (_cmd: string, args: string[]) => {
      if (args[0] === 'run') return { err: new Error('boom'), stderr: 'image not found' };
      return { stdout: '' };
    };
    const c = makeContainer();
    const state = createEcsRunState();
    await expect(runEcsTask(makeTask({ containers: [c] }), baseOptions(), state)).rejects.toThrow(
      DockerRunnerError
    );
  });

  // =================================================================
  // issue #2440 — the `docker run` failure text must not echo the argv
  // =================================================================
  // With no stderr, `e.stderr?.trim() ||` falls through to `e.message`,
  // which `execFile` builds as `Command failed: <file> <args.join(' ')>\n`
  // (shape measured on Node 24.15.0) — i.e. every `-e KEY=value` the
  // container's resolved `Environment` produced.
  it('redacts -e VALUES out of the per-container docker run failure (issue #2440)', async () => {
    captured.responder = (cmd: string, args: string[]) => {
      if (args[0] === 'run') {
        return {
          err: new Error(`Command failed: ${cmd} ${args.join(' ')}\n`),
          stderr: '',
        };
      }
      return { stdout: '' };
    };
    const c = makeContainer({
      environment: {
        DB_URL: 'postgres://svc:p4ssw0rd@db.internal/app',
        // Whitespace-bearing value: only the exact-argv substitution can
        // delimit it inside a space-joined command line.
        FEATURE_CFG: '{"flag": "s3cr3t-json"}',
      },
    });
    const state = createEcsRunState();
    let message = '';
    try {
      await runEcsTask(makeTask({ containers: [c] }), baseOptions(), state);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).not.toContain('p4ssw0rd');
    expect(message).not.toContain('postgres://svc:p4ssw0rd@db.internal/app');
    expect(message).not.toContain('s3cr3t-json');
    // The keys and the surrounding diagnostic survive — otherwise an empty
    // message would satisfy the absence assertions above.
    expect(message).toContain('-e DB_URL=***');
    expect(message).toContain('-e FEATURE_CFG=***');
    expect(message).toContain("docker run failed for container 'app': Command failed:");
    expect(message).toContain('nginx:alpine');
  });
});

// =====================================================================
// G2: cleanupEcsRun expanded coverage
// =====================================================================

describe('cleanupEcsRun — keepRunning + ordering (G2)', () => {
  it('keepRunning=true skips docker stop / rm on user containers but tears down sidecar+network', async () => {
    captured.responder = () => ({ stdout: '' });
    const state: EcsRunState = {
      network: {
        networkName: 'cdkd-local-task-x',
        sidecarContainerId: 'sidecar-x',
        sidecarIp: '169.254.170.2',
      },
      dockerVolumeNames: [],
      startedContainers: [
        { name: 'a', id: 'cid-a' },
        { name: 'b', id: 'cid-b' },
      ],
      forwarders: [],
      logStreams: [],
    };
    await cleanupEcsRun(state, { keepRunning: true });
    // No `docker stop` / `docker rm` invocations.
    const stops = captured.calls.filter((c) => c.args[0] === 'stop');
    expect(stops).toHaveLength(0);
    expect(dockerRunnerStubs.removeContainer).not.toHaveBeenCalled();
    // Network teardown ran.
    expect(networkStubs.destroyTaskNetwork).toHaveBeenCalledTimes(1);
    // state.startedContainers is intentionally left in place when keepRunning.
    expect(state.startedContainers).toHaveLength(2);
    expect(state.network).toBeUndefined();
  });

  it('keepRunning=false: per-container stop/rm errors are swallowed and cleanup continues', async () => {
    // docker stop fails on the FIRST container, rm fails on the SECOND.
    let stopCalls = 0;
    captured.responder = (_cmd: string, args: string[]) => {
      if (args[0] === 'stop') {
        stopCalls += 1;
        if (stopCalls === 1)
          return { err: new Error('stop failed'), stderr: 'container in invalid state' };
      }
      return { stdout: '' };
    };
    let rmCalls = 0;
    dockerRunnerStubs.removeContainer.mockImplementation(async () => {
      rmCalls += 1;
      if (rmCalls === 2) throw new Error('rm failed');
    });
    const state: EcsRunState = {
      network: { networkName: 'n', sidecarContainerId: 's', sidecarIp: '169.254.170.2' },
      dockerVolumeNames: [],
      startedContainers: [
        { name: 'a', id: 'cid-a' },
        { name: 'b', id: 'cid-b' },
      ],
      forwarders: [],
      logStreams: [],
    };
    await expect(cleanupEcsRun(state, { keepRunning: false })).resolves.toBeUndefined();
    // Both containers were attempted (errors swallowed):
    expect(rmCalls).toBe(2);
    // Network teardown still runs.
    expect(networkStubs.destroyTaskNetwork).toHaveBeenCalledTimes(1);
    expect(state.startedContainers).toEqual([]);
  });

  it('docker volume rm runs AFTER container teardown (volumes drained last)', async () => {
    const order: string[] = [];
    captured.responder = (_cmd: string, args: string[]) => {
      if (args[0] === 'stop') order.push('stop:' + args[args.length - 1]);
      if (args[0] === 'volume' && args[1] === 'rm') order.push('volume-rm:' + args[2]);
      return { stdout: '' };
    };
    dockerRunnerStubs.removeContainer.mockImplementation(async (id: string) => {
      order.push('rm:' + id);
    });
    networkStubs.destroyTaskNetwork.mockImplementation(async () => {
      order.push('destroy-network');
    });
    const state: EcsRunState = {
      network: { networkName: 'n', sidecarContainerId: 's', sidecarIp: '169.254.170.2' },
      dockerVolumeNames: ['vol-1', 'vol-2'],
      startedContainers: [{ name: 'a', id: 'cid-a' }],
      forwarders: [],
      logStreams: [],
    };
    await cleanupEcsRun(state, { keepRunning: false });

    // Expected ordering: container stop/rm → destroy-network → volume rm.
    const idxRm = order.findIndex((o) => o.startsWith('rm:'));
    const idxNet = order.indexOf('destroy-network');
    const idxVol = order.findIndex((o) => o.startsWith('volume-rm:'));
    expect(idxRm).toBeGreaterThanOrEqual(0);
    expect(idxNet).toBeGreaterThan(idxRm);
    expect(idxVol).toBeGreaterThan(idxNet);
    expect(state.dockerVolumeNames).toEqual([]);
  });

  it('ownedByCaller=true state.network skips destroyTaskNetwork (shared-network mode)', async () => {
    // Design § 5 Option A — the CLI creates ONE shared network at
    // run startup and tears it down once at the end of the run.
    // Per-replica `cleanupEcsRun()` must NOT call `destroyTaskNetwork`
    // for caller-owned networks, otherwise the shared network is torn
    // down on the first replica's exit and every subsequent replica
    // boots into a missing-network failure.
    const state: EcsRunState = {
      network: {
        networkName: 'cdkd-local-svc-shared',
        sidecarContainerId: 'shared-sidecar',
        sidecarIp: '169.254.171.2',
        ownedByCaller: true,
      },
      dockerVolumeNames: [],
      startedContainers: [],
      forwarders: [],
      logStreams: [],
    };
    await cleanupEcsRun(state, { keepRunning: false });
    expect(networkStubs.destroyTaskNetwork).not.toHaveBeenCalled();
    expect(state.network).toBeUndefined();
  });

  it('ownedByCaller=undefined state.network tears down via destroyTaskNetwork (per-task mode)', async () => {
    // Pre-existing `cdkd local run-task` lifecycle: the runner owns
    // the network it created, cleanup tears it down. This regression
    // test prevents an accidental flip of the conditional that would
    // leak per-task networks indefinitely.
    const state: EcsRunState = {
      network: {
        networkName: 'cdkd-local-task-abc',
        sidecarContainerId: 'task-sidecar',
        sidecarIp: '169.254.170.2',
      },
      dockerVolumeNames: [],
      startedContainers: [],
      forwarders: [],
      logStreams: [],
    };
    await cleanupEcsRun(state, { keepRunning: false });
    expect(networkStubs.destroyTaskNetwork).toHaveBeenCalledTimes(1);
    expect(state.network).toBeUndefined();
  });

  it('docker volume rm failure is swallowed and remaining volumes still attempted', async () => {
    const volRms: string[] = [];
    captured.responder = (_cmd: string, args: string[]) => {
      if (args[0] === 'volume' && args[1] === 'rm') {
        volRms.push(args[2]!);
        if (args[2] === 'vol-1') return { err: new Error('in use'), stderr: 'volume in use' };
      }
      return { stdout: '' };
    };
    const state: EcsRunState = {
      network: undefined,
      dockerVolumeNames: ['vol-1', 'vol-2'],
      startedContainers: [],
      forwarders: [],
      logStreams: [],
    };
    await cleanupEcsRun(state, { keepRunning: false });
    expect(volRms).toEqual(['vol-1', 'vol-2']);
    expect(state.dockerVolumeNames).toEqual([]);
  });
});


describe('runEcsTask — container log drain (issue #4480)', () => {
  // The fake follower relays `last-line-<id>` only when its container stops
  // (`docker wait` returned / `docker stop`), the way a loaded daemon relays a
  // container's last line after the exit. A teardown that SIGTERMs the
  // follower first never prints it.
  function responder() {
    let seq = 0;
    return (_cmd: string, args: string[]) => {
      if (args[0] === 'run') return { stdout: `c${++seq}\n` };
      if (args[0] === 'wait') return { stdout: '0\n' };
      return { stdout: '' };
    };
  }

  function captureStdout(): { text: () => string; restore: () => void } {
    const chunks: string[] = [];
    const orig = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array): boolean => {
      chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8'));
      return true;
    }) as typeof process.stdout.write;
    return { text: () => chunks.join(''), restore: () => (process.stdout.write = orig) };
  }

  it("relays the essential container's last line before runEcsTask returns", async () => {
    captured.responder = responder();
    const state = createEcsRunState();
    const out = captureStdout();
    try {
      await runEcsTask(makeTask({ containers: [makeContainer()] }), baseOptions(), state);
    } finally {
      out.restore();
    }
    expect(out.text()).toContain('[app] last-line-c1\n');
    expect(captured.events.indexOf('relay c1')).toBeGreaterThan(
      captured.events.indexOf('docker wait c1')
    );
  });

  it('writes a last line that has no trailing newline once the follower is drained', async () => {
    captured.responder = responder();
    captured.partialLastLine = true;
    const state = createEcsRunState();
    const out = captureStdout();
    try {
      await runEcsTask(makeTask({ containers: [makeContainer()] }), baseOptions(), state);
    } finally {
      out.restore();
    }
    expect(out.text()).toContain('[app] partial-c1\n');
  });

  it('runs afterContainersStopped after docker stop and before the drain', async () => {
    captured.responder = responder();
    const state = createEcsRunState();
    const out = captureStdout();
    try {
      await runEcsTask(
        makeTask({
          containers: [makeContainer(), makeContainer({ name: 'side', essential: false })],
        }),
        baseOptions(),
        state
      );
      await cleanupEcsRun(state, {
        keepRunning: false,
        afterContainersStopped: async () => {
          captured.events.push('after-stop');
        },
      });
    } finally {
      out.restore();
    }
    const ev = captured.events;
    const lastStop = ev.map((e) => e.startsWith('docker stop')).lastIndexOf(true);
    expect(ev.indexOf('after-stop')).toBeGreaterThan(lastStop);
    // The hook ran before the drain waited on anything: c2's follower had not
    // relayed its last line yet.
    expect(ev.indexOf('relay c2')).toBeGreaterThan(ev.indexOf('after-stop'));
  });

  it('a throwing afterContainersStopped still drains and removes every container', async () => {
    captured.responder = responder();
    const state = createEcsRunState();
    dockerRunnerStubs.removeContainer.mockImplementation(async (id: string) => {
      captured.events.push(`rm ${id}`);
    });
    const out = captureStdout();
    try {
      await runEcsTask(
        makeTask({
          containers: [makeContainer(), makeContainer({ name: 'side', essential: false })],
        }),
        baseOptions(),
        state
      );
      await cleanupEcsRun(state, {
        keepRunning: false,
        afterContainersStopped: async () => {
          throw new Error('dispose failed');
        },
      });
    } finally {
      out.restore();
      dockerRunnerStubs.removeContainer.mockImplementation(async () => undefined);
    }
    expect(out.text()).toContain('[side] last-line-c2\n');
    expect(captured.events).toContain('rm c1');
    expect(captured.events).toContain('rm c2');
  });

  it('does not run afterContainersStopped when keepRunning retains the containers', async () => {
    const state = createEcsRunState();
    let ran = 0;
    await cleanupEcsRun(state, {
      keepRunning: true,
      afterContainersStopped: async () => {
        ran += 1;
      },
    });
    // The containers still run and mount what the hook would remove.
    expect(ran).toBe(0);
  });

  it('stops every container, then drains its follower, and only then removes it', async () => {
    captured.responder = responder();
    const state = createEcsRunState();
    dockerRunnerStubs.removeContainer.mockImplementation(async (id: string) => {
      captured.events.push(`rm ${id}`);
    });
    const out = captureStdout();
    try {
      await runEcsTask(
        makeTask({
          containers: [makeContainer(), makeContainer({ name: 'side', essential: false })],
        }),
        baseOptions(),
        state
      );
      await cleanupEcsRun(state, { keepRunning: false });
    } finally {
      out.restore();
      dockerRunnerStubs.removeContainer.mockImplementation(async () => undefined);
    }
    // The sidecar (c2) never exited on its own: its last line arrives only
    // after `docker stop`, and must be printed before `docker rm -f`.
    expect(out.text()).toContain('[side] last-line-c2\n');
    const ev = captured.events;
    const stop = ev.findIndex((e) => e.startsWith('docker stop') && e.endsWith(' c2'));
    expect(stop).toBeGreaterThanOrEqual(0);
    expect(ev.indexOf('relay c2')).toBeGreaterThan(stop);
    expect(ev.indexOf('rm c2')).toBeGreaterThan(ev.indexOf('relay c2'));
    expect(ev.indexOf('rm c1')).toBeGreaterThan(ev.indexOf('relay c2'));
  });
});

describe('runEcsTask — secret values stay off argv (issue #2183)', () => {
  it('passes a resolved secret value-less on argv and hands the value to the spawn env', async () => {
    captured.responder = (_cmd: string, args: string[]) =>
      args[0] === 'run' ? { stdout: 'cid\n' } : { stdout: '' };
    const c = makeContainer({
      name: 'app',
      secrets: [{ name: 'DB_PASS', valueFrom: 'arn:aws:secretsmanager:us-east-1:1:secret:db' }],
    });
    const state = createEcsRunState();
    await runEcsTask(makeTask({ containers: [c] }), baseOptions(), state);

    const runCall = dockerRunCalls()[0]!;
    const joined = runCall.args.join(' ');
    // The resolveEcsSecrets stub resolves `DB_PASS` -> `resolved-DB_PASS`. The
    // fix must keep that value OFF the argv (only the value-less `-e DB_PASS`
    // flag appears) and deliver it through the spawn env instead — this is the
    // orchestrator-level fence that a bypass at the execFile call would trip.
    expect(runCall.args).toContain('DB_PASS');
    expect(joined).not.toContain('DB_PASS=resolved-DB_PASS');
    expect(joined).not.toContain('resolved-DB_PASS');
    expect((runCall.opts as { env?: Record<string, string> }).env?.['DB_PASS']).toBe(
      'resolved-DB_PASS'
    );
  });
});

describe('runEcsTask — a secret --env-vars gives is not fetched (go-to-k/cdkd#5756)', () => {
  const SECRET_ARN = 'arn:aws:secretsmanager:us-east-1:999999999999:secret:other-account';

  function fetchedNames(): string[] {
    return secretsStubs.resolveEcsSecrets.mock.calls.flatMap((call) =>
      (call[0] as { name: string }[]).map((e) => e.name)
    );
  }

  it.each([
    ['the container key', { app: { DB_PASS: 'local-pass' } }],
    ['the Parameters key', { Parameters: { DB_PASS: 'local-pass' } }],
  ])(
    'skips the fetch when %s overrides it, and keeps the override value off argv',
    async (_label, envOverrides) => {
      captured.responder = (_cmd: string, args: string[]) =>
        args[0] === 'run' ? { stdout: 'cid\n' } : { stdout: '' };
      const c = makeContainer({
        name: 'app',
        secrets: [
          { name: 'DB_PASS', valueFrom: SECRET_ARN },
          { name: 'API_KEY', valueFrom: 'arn:aws:secretsmanager:us-east-1:1:secret:api' },
        ],
      });
      await runEcsTask(
        makeTask({ containers: [c] }),
        { ...baseOptions(), envOverrides },
        createEcsRunState()
      );

      // The overridden secret is not fetched; its sibling still is.
      expect(fetchedNames()).toEqual(['API_KEY']);
      const runCall = dockerRunCalls()[0]!;
      const joined = runCall.args.join(' ');
      // The override value for a declared secret is still a secret: a
      // value-less `-e DB_PASS` on argv, the value in the spawn env.
      expect(runCall.args).toContain('DB_PASS');
      expect(joined).not.toContain('local-pass');
      const env = (runCall.opts as { env?: Record<string, string> }).env;
      expect(env?.['DB_PASS']).toBe('local-pass');
      expect(env?.['API_KEY']).toBe('resolved-API_KEY');
    }
  );

  it('skips the fetch for a null clear, and the container gets no such key', async () => {
    captured.responder = (_cmd: string, args: string[]) =>
      args[0] === 'run' ? { stdout: 'cid\n' } : { stdout: '' };
    const c = makeContainer({
      name: 'app',
      secrets: [{ name: 'DB_PASS', valueFrom: SECRET_ARN }],
    });
    await runEcsTask(
      makeTask({ containers: [c] }),
      { ...baseOptions(), envOverrides: { app: { DB_PASS: null } } },
      createEcsRunState()
    );
    expect(fetchedNames()).toEqual([]);
    const runCall = dockerRunCalls()[0]!;
    expect(runCall.args).not.toContain('DB_PASS');
    expect((runCall.opts as { env?: Record<string, string> }).env?.['DB_PASS']).toBeUndefined();
  });

  it('keeps an --env-vars value for a DROPPED secret off argv', async () => {
    captured.responder = (_cmd: string, args: string[]) =>
      args[0] === 'run' ? { stdout: 'cid\n' } : { stdout: '' };
    // The resolver dropped DB_PASS (intrinsic ValueFrom, no state source), so
    // it is absent from `secrets`; the override still carries a secret.
    const c = makeContainer({ name: 'app', droppedSecretNames: ['DB_PASS'] });
    await runEcsTask(
      makeTask({ containers: [c] }),
      { ...baseOptions(), envOverrides: { app: { DB_PASS: 'local-pass' } } },
      createEcsRunState()
    );
    const runCall = dockerRunCalls()[0]!;
    expect(runCall.args).toContain('DB_PASS');
    expect(runCall.args.join(' ')).not.toContain('local-pass');
    expect((runCall.opts as { env?: Record<string, string> }).env?.['DB_PASS']).toBe('local-pass');
  });

  it('still fetches a secret whose override is an object (applyOverrideMap ignores it)', async () => {
    captured.responder = (_cmd: string, args: string[]) =>
      args[0] === 'run' ? { stdout: 'cid\n' } : { stdout: '' };
    const c = makeContainer({
      name: 'app',
      secrets: [{ name: 'DB_PASS', valueFrom: SECRET_ARN }],
    });
    await runEcsTask(
      makeTask({ containers: [c] }),
      {
        ...baseOptions(),
        envOverrides: { app: { DB_PASS: {} as unknown as string } },
      },
      createEcsRunState()
    );
    expect(fetchedNames()).toEqual(['DB_PASS']);
  });

  it("still fetches a secret another container's override names", async () => {
    captured.responder = (_cmd: string, args: string[]) =>
      args[0] === 'run' ? { stdout: 'cid\n' } : { stdout: '' };
    const c = makeContainer({
      name: 'app',
      secrets: [{ name: 'DB_PASS', valueFrom: SECRET_ARN }],
    });
    await runEcsTask(
      makeTask({ containers: [c] }),
      { ...baseOptions(), envOverrides: { other: { DB_PASS: 'local-pass' } } },
      createEcsRunState()
    );
    expect(fetchedNames()).toEqual(['DB_PASS']);
  });
});

describe('runEcsTask — a task role keeps the network on 169.254.170.0/24 (go-to-k/cdkd#5763)', () => {
  it('drops a subnetOctet when a task role is set', async () => {
    await runEcsTask(
      makeTask({ containers: [makeContainer()] }),
      { ...baseOptions(), subnetOctet: 171, taskRoleArn: 'arn:aws:iam::123:role/r' },
      createEcsRunState()
    );
    const opts = networkStubs.createTaskNetwork.mock.calls[0]![0] as { subnetOctet?: number };
    expect(opts.subnetOctet).toBeUndefined();
  });

  it('forwards a subnetOctet without a task role', async () => {
    await runEcsTask(
      makeTask({ containers: [makeContainer()] }),
      { ...baseOptions(), subnetOctet: 171 },
      createEcsRunState()
    );
    const opts = networkStubs.createTaskNetwork.mock.calls[0]![0] as { subnetOctet?: number };
    expect(opts.subnetOctet).toBe(171);
  });
});

describe('runEcsTask — per-container secret isolation + client-env collisions (issue #2183)', () => {
  it('gives each container ONLY its own resolved secret in the spawn env', async () => {
    // `dockerEnvs` is keyed by container name. Every other ECS test runs a
    // single container, so a lookup that cross-wires the map (container B
    // starting with container A's sensitiveEnv) is invisible — a secret
    // CROSSING bug in a PR about secret handling. Two containers, two secrets.
    captured.responder = (_cmd: string, args: string[]) =>
      args[0] === 'run' ? { stdout: 'cid\n' } : { stdout: '' };
    const a = makeContainer({
      name: 'a',
      essential: false,
      secrets: [{ name: 'A_SECRET', valueFrom: 'arn:aws:secretsmanager:us-east-1:1:secret:a' }],
    });
    const b = makeContainer({
      name: 'b',
      secrets: [{ name: 'B_SECRET', valueFrom: 'arn:aws:secretsmanager:us-east-1:1:secret:b' }],
    });
    const state = createEcsRunState();
    await runEcsTask(makeTask({ containers: [a, b] }), baseOptions(), state);

    const runs = dockerRunCalls();
    expect(runs).toHaveLength(2);
    const envOf = (i: number) => (runs[i]!.opts as { env?: Record<string, string> }).env ?? {};
    // Each container carries its own value...
    expect(envOf(0)['A_SECRET']).toBe('resolved-A_SECRET');
    expect(envOf(1)['B_SECRET']).toBe('resolved-B_SECRET');
    // ...and NOT the sibling's. This is the half that a cross-wired lookup
    // breaks while every positive assertion above still passes.
    expect(envOf(0)['B_SECRET']).toBeUndefined();
    expect(envOf(1)['A_SECRET']).toBeUndefined();
  });

  it('passes a secret named after a docker-client var to the container NOT AT ALL', async () => {
    // A value-less `-e DOCKER_HOST` would be resolved by docker against the
    // CLIENT's own environment, so the container would receive the HOST's
    // docker socket rather than nothing. Verified against real docker: the
    // same shape with `-e PATH` hands a Linux image the macOS host PATH.
    captured.responder = (_cmd: string, args: string[]) =>
      args[0] === 'run' ? { stdout: 'cid\n' } : { stdout: '' };
    const c = makeContainer({
      name: 'app',
      secrets: [
        { name: 'DOCKER_HOST', valueFrom: 'arn:aws:secretsmanager:us-east-1:1:secret:h' },
        { name: 'OK_SECRET', valueFrom: 'arn:aws:secretsmanager:us-east-1:1:secret:o' },
      ],
    });
    const state = createEcsRunState();
    await runEcsTask(makeTask({ containers: [c] }), baseOptions(), state);

    const run = dockerRunCalls()[0]!;
    // No flag at all for the colliding name — neither `-e DOCKER_HOST` nor
    // `-e DOCKER_HOST=<value>`.
    expect(run.args).not.toContain('DOCKER_HOST');
    expect(run.args.join(' ')).not.toContain('DOCKER_HOST');
    // The value is not smuggled through the spawn env either.
    const env = (run.opts as { env?: Record<string, string> }).env ?? {};
    expect(env['DOCKER_HOST']).not.toBe('resolved-DOCKER_HOST');
    // Positive control: the non-colliding secret is unaffected, so this test
    // cannot pass by the whole secret path being broken.
    expect(run.args).toContain('OK_SECRET');
    expect(env['OK_SECRET']).toBe('resolved-OK_SECRET');
  });

  it('warns (not silently) when a secret name collides with a docker-client var', async () => {
    // The warning is the only signal that a secret was not passed to the
    // container; without this test the whole `logger.warn` block can be deleted
    // with the suite green (issue #2183 item 9).
    warnSpy.mockClear();
    captured.responder = (_cmd: string, args: string[]) =>
      args[0] === 'run' ? { stdout: 'cid\n' } : { stdout: '' };
    const c = makeContainer({
      name: 'app',
      secrets: [{ name: 'DOCKER_HOST', valueFrom: 'arn:aws:secretsmanager:us-east-1:1:secret:h' }],
    });
    await runEcsTask(makeTask({ containers: [c] }), baseOptions(), createEcsRunState());
    const msg = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(msg).toContain('DOCKER_HOST');
    expect(msg).toContain('were NOT passed to the container');
  });

  it("drops a secret whose NAME contains '=' end-to-end and warns naming the '=' cause (#2186 round 5)", async () => {
    // A secret named `PATH=/tmp/evil:` serialises to an environ entry whose
    // OS-parsed NAME is `PATH`, poisoning the docker client. The pure-helper
    // guard is covered in docker-cmd.test.ts; this exercises the whole
    // runEcsTask path — no `=`-named secret reached the container end-to-end
    // before, and the '=' half of the warning had no test (deleting the
    // `malformed` clause left the runner suite green).
    warnSpy.mockClear();
    captured.responder = (_cmd: string, args: string[]) =>
      args[0] === 'run' ? { stdout: 'cid\n' } : { stdout: '' };
    const c = makeContainer({
      name: 'app',
      secrets: [
        { name: 'PATH=/tmp/evil:', valueFrom: 'arn:aws:secretsmanager:us-east-1:1:secret:p' },
        { name: 'OK_SECRET', valueFrom: 'arn:aws:secretsmanager:us-east-1:1:secret:o' },
      ],
    });
    await runEcsTask(makeTask({ containers: [c] }), baseOptions(), createEcsRunState());
    const run = dockerRunCalls()[0]!;
    // No flag at all, and the value is not in the spawn env.
    expect(run.args.join(' ')).not.toContain('PATH=/tmp/evil:');
    const env = (run.opts as { env?: Record<string, string> }).env ?? {};
    expect(env['PATH=/tmp/evil:']).toBeUndefined();
    // The real host PATH survives (the value-less flag was never emitted).
    expect(env['PATH']).toBe(process.env['PATH']);
    // Positive control: the well-formed sibling is delivered.
    expect(run.args).toContain('OK_SECRET');
    expect(env['OK_SECRET']).toBe('resolved-OK_SECRET');
    // The warning names the key AND the malformed cause. Assert the unique
    // descriptive clause (not the bare word 'malformed', which also appears in
    // the fixed tail) so deleting the cause-listing clause reds this.
    const msg = warnSpy.mock.calls.map((call) => String(call[0])).join('\n');
    expect(msg).toContain('PATH=/tmp/evil:');
    expect(msg).toContain("empty, or containing '=' / NUL");
    // The key is rendered QUOTED. Without that, a collision on the empty key
    // renders as nothing and the warning names no secret at all — the exact
    // "opaque error naming no secret" failure the guard exists to avoid
    // (#2186 round-6 nit). Plain `.join(', ')` here would leave this green.
    expect(msg).toContain('"PATH=/tmp/evil:"');
  });

  it("reports a later container's dropped secret even when an earlier container's docker run fails (issue #2183 review)", async () => {
    // The warn lives in the build loop, before any container starts, so an
    // earlier container's boot failure cannot hide a later container's dropped
    // secret (nor get it mislabelled as "docker run failed"). With the warn in
    // the old per-start location, 'a' failing first aborts the run before 'b'
    // ever starts and 'b's warning is lost.
    warnSpy.mockClear();
    let runCall = 0;
    captured.responder = (_cmd: string, args: string[]) => {
      if (args[0] === 'run') {
        runCall += 1;
        if (runCall === 1) return { err: new Error('boom'), stderr: 'docker run failed' };
        return { stdout: 'cid\n' };
      }
      return { stdout: '' };
    };
    const a = makeContainer({ name: 'a' });
    const b = makeContainer({
      name: 'b',
      secrets: [{ name: 'DOCKER_HOST', valueFrom: 'arn:aws:secretsmanager:us-east-1:1:secret:h' }],
    });
    const state = createEcsRunState();
    // The task MUST reject — an essential container's `docker run` failing is a
    // task failure. Asserting the rejection (rather than swallowing it) plus
    // runCall === 1 proves the first container's `docker run` was actually
    // reached and failed, so this test cannot pass vacuously on some earlier
    // setup error (issue #2183 review).
    await expect(
      runEcsTask(makeTask({ containers: [a, b] }), baseOptions(), state)
    ).rejects.toThrow();
    expect(runCall).toBe(1);
    const msg = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(msg).toContain("Container 'b'");
    expect(msg).toContain('DOCKER_HOST');
    // The warning is the build-loop collision warning, NOT the start loop's
    // "docker run failed" relabelling of container a's failure.
    expect(msg).not.toContain('docker run failed');
  });
});

// Issue #3600: under finch on macOS / Windows a value-less `-e KEY` lands on
// the limactl argv as `-e KEY=<value>`, so a task with secrets is refused
// before any image, secret or network work unless the operator opted in.
describe('runEcsTask under finch on macOS (issue #3600)', () => {
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
  let savedDocker: string | undefined;
  let savedOptIn: string | undefined;

  beforeEach(() => {
    savedDocker = process.env['CDK_DOCKER'];
    savedOptIn = process.env['CDKD_ALLOW_SECRETS_ON_ARGV'];
    delete process.env['CDKD_ALLOW_SECRETS_ON_ARGV'];
    process.env['CDK_DOCKER'] = 'finch';
    Object.defineProperty(process, 'platform', { ...platformDescriptor, value: 'darwin' });
    warnSpy.mockClear();
    resetFinchArgvWarningsForTest();
    captured.responder = (_cmd: string, args: string[]) =>
      args[0] === 'run' ? { stdout: 'cid\n' } : { stdout: '' };
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', platformDescriptor);
    if (savedDocker === undefined) delete process.env['CDK_DOCKER'];
    else process.env['CDK_DOCKER'] = savedDocker;
    if (savedOptIn === undefined) delete process.env['CDKD_ALLOW_SECRETS_ON_ARGV'];
    else process.env['CDKD_ALLOW_SECRETS_ON_ARGV'] = savedOptIn;
  });

  it('refuses a task with a secret before preparing images, fetching secrets or creating the network', async () => {
    const c = makeContainer({
      name: 'app',
      image: { kind: 'public', uri: 'nginx:alpine' },
      secrets: [{ name: 'DB_PASS', valueFrom: 'arn:aws:secretsmanager:us-east-1:1:secret:db' }],
    });
    await expect(
      runEcsTask(makeTask({ containers: [c] }), baseOptions({ skipPull: false }), createEcsRunState())
    ).rejects.toThrow(/Container app: refusing to forward secret\(s\) DB_PASS under CDK_DOCKER=finch/);
    expect(dockerRunnerStubs.pullImage).not.toHaveBeenCalled();
    expect(secretsStubs.resolveEcsSecrets).not.toHaveBeenCalled();
    expect(networkStubs.createTaskNetwork).not.toHaveBeenCalled();
    expect(captured.calls).toHaveLength(0);
  });

  // go-to-k/cdkd#5756: a DROPPED secret reaches the container only through an
  // `--env-vars` override, so it is refused only when one names it.
  it('refuses an --env-vars value for a dropped secret, and not the dropped name alone', async () => {
    const c = makeContainer({ name: 'app', droppedSecretNames: ['DB_PASS'] });
    await expect(
      runEcsTask(
        makeTask({ containers: [c] }),
        { ...baseOptions(), envOverrides: { app: { DB_PASS: 'local-pass' } } },
        createEcsRunState()
      )
    ).rejects.toThrow(/Container app: refusing to forward secret\(s\) DB_PASS under CDK_DOCKER=finch/);
    await expect(
      runEcsTask(makeTask({ containers: [c] }), baseOptions(), createEcsRunState())
    ).resolves.toBeDefined();
  });


  // go-to-k/cdkd#7993: fill the variable through cdk-local's real reader, which
  // records it as a `${NAME}`-filled --env-vars value (a process-wide record,
  // so the name is unique to this case).
  async function fillFromEnv(entry: string, key: string, value: string): Promise<void> {
    const { mkdtempSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const nodePath = await import('node:path');
    const { readEnvVarsFileText } = await import('cdk-local/internal');
    const file = nodePath.join(mkdtempSync(nodePath.join(tmpdir(), 'cdkd-7993-')), 'env.json');
    writeFileSync(file, JSON.stringify({ [entry]: { [key]: '${CDKD_TEST_7993_FILL}' } }));
    vi.stubEnv('CDKD_TEST_7993_FILL', value);
    try {
      readEnvVarsFileText(file);
    } finally {
      vi.unstubAllEnvs();
    }
  }

  it('refuses an --env-vars value a ${NAME} reference filled, and only for the container it overrides', async () => {
    await fillFromEnv('app', 'FILLED_ECS_7993', 'filled-secret');
    const c = makeContainer({ name: 'app' });
    const err = (await runEcsTask(
      makeTask({ containers: [c] }),
      { ...baseOptions(), envOverrides: { app: { FILLED_ECS_7993: 'filled-secret' } } },
      createEcsRunState()
    ).then(
      () => new Error('runEcsTask did not refuse'),
      (e: unknown) => e
    )) as Error;
    expect(err.message).toMatch(
      /Container app: refusing to forward secret\(s\) FILLED_ECS_7993 under CDK_DOCKER=finch/
    );
    expect(err.message).not.toContain('filled-secret');
    expect(captured.calls).toHaveLength(0);
    await expect(
      runEcsTask(
        makeTask({ containers: [c] }),
        { ...baseOptions(), envOverrides: { other: { FILLED_ECS_7993: 'filled-secret' } } },
        createEcsRunState()
      )
    ).resolves.toBeDefined();
  });

  it('names every refused container in one error, not only the first', async () => {
    const a = makeContainer({
      name: 'a',
      essential: false,
      secrets: [{ name: 'A_SECRET', valueFrom: 'arn:aws:secretsmanager:us-east-1:1:secret:a' }],
    });
    const b = makeContainer({
      name: 'b',
      secrets: [{ name: 'B_SECRET', valueFrom: 'arn:aws:secretsmanager:us-east-1:1:secret:b' }],
    });
    const err = await runEcsTask(makeTask({ containers: [a, b] }), baseOptions(), createEcsRunState()).catch(
      (e: unknown) => e as Error
    );
    expect(String(err)).toContain('Container a: refusing to forward secret(s) A_SECRET');
    expect(String(err)).toContain('Container b: refusing to forward secret(s) B_SECRET');
    expect(captured.calls).toHaveLength(0);
  });

  it('does not refuse for a secret name that would be dropped as a client-var collision anyway', async () => {
    const c = makeContainer({
      name: 'app',
      secrets: [{ name: 'DOCKER_HOST', valueFrom: 'arn:aws:secretsmanager:us-east-1:1:secret:h' }],
    });
    await runEcsTask(makeTask({ containers: [c] }), baseOptions(), createEcsRunState());
    expect(dockerRunCalls()).toHaveLength(1);
  });

  it('runs the task when opted in', async () => {
    process.env['CDKD_ALLOW_SECRETS_ON_ARGV'] = '1';
    const c = makeContainer({
      name: 'app',
      secrets: [{ name: 'DB_PASS', valueFrom: 'arn:aws:secretsmanager:us-east-1:1:secret:db' }],
    });
    await runEcsTask(makeTask({ containers: [c] }), baseOptions(), createEcsRunState());
    expect(dockerRunCalls()).toHaveLength(1);
    const msg = warnSpy.mock.calls.map((x) => String(x[0])).join('\n');
    expect(msg).toContain('CDK_DOCKER=finch on macOS / Windows puts the values of DB_PASS');
    expect(msg).not.toContain('resolved-DB_PASS');
  });

  it('does not refuse under finch on Linux', async () => {
    Object.defineProperty(process, 'platform', { ...platformDescriptor, value: 'linux' });
    const c = makeContainer({
      name: 'app',
      secrets: [{ name: 'DB_PASS', valueFrom: 'arn:aws:secretsmanager:us-east-1:1:secret:db' }],
    });
    await runEcsTask(makeTask({ containers: [c] }), baseOptions(), createEcsRunState());
    expect(dockerRunCalls()).toHaveLength(1);
  });
});

// =====================================================================
// Issue #4495: a ^C (cleanupEcsRun) landing while a docker step that
// creates something is still in flight.
// =====================================================================

describe('cleanupEcsRun while a docker step is in flight (issue #4495)', () => {
  /** A promise plus its resolver, for holding one docker call open. */
  function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
    let resolve!: (v: T) => void;
    const promise = new Promise<T>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }

  /** Resolves once `pred` holds, polling across macrotasks. */
  async function until(pred: () => boolean): Promise<void> {
    for (let i = 0; i < 200 && !pred(); i++) await new Promise((r) => setImmediate(r));
    expect(pred()).toBe(true);
  }

  it("during a container's docker run: cleanup waits, removes the started container, and the next container never starts", async () => {
    const held = deferred<{ stdout: string }>();
    captured.responder = (_cmd: string, args: string[]) => {
      if (args[0] === 'run') return held.promise;
      return { stdout: '' };
    };
    const a = makeContainer({ name: 'alpha' });
    const b = makeContainer({
      name: 'beta',
      dependsOn: [{ containerName: 'alpha', condition: 'START' }],
    });
    const state = createEcsRunState();
    const run = runEcsTask(makeTask({ containers: [a, b] }), baseOptions(), state);
    const runError = run.then(
      () => undefined,
      (err: unknown) => err
    );
    await until(() => dockerRunCalls().length === 1);

    let cleanedUp = false;
    const cleanup = cleanupEcsRun(state, { keepRunning: false }).then(() => {
      cleanedUp = true;
    });
    // The docker run is still in flight: cleanup must not finish before it.
    await new Promise((r) => setImmediate(r));
    expect(cleanedUp).toBe(false);

    held.resolve({ stdout: 'cid-alpha\n' });
    await cleanup;

    expect(dockerRunnerStubs.removeContainer).toHaveBeenCalledWith('cid-alpha', { removeAnonymousVolumes: true });
    expect(String(await runError)).toContain('Interrupted');
    // `beta` never reached its docker run.
    expect(dockerRunCalls()).toHaveLength(1);
    expect(networkStubs.destroyTaskNetwork).toHaveBeenCalledTimes(1);
  });

  it('during the network + sidecar start: cleanup waits and tears the network down, and no container starts', async () => {
    const held = deferred<{ networkName: string; sidecarContainerId: string; sidecarIp: string }>();
    networkStubs.createTaskNetwork.mockImplementationOnce(async () => held.promise);
    captured.responder = () => ({ stdout: 'cid\n' });
    const state = createEcsRunState();
    const runError = runEcsTask(makeTask(), baseOptions(), state).then(
      () => undefined,
      (err: unknown) => err
    );
    await until(() => networkStubs.createTaskNetwork.mock.calls.length === 1);

    const cleanup = cleanupEcsRun(state, { keepRunning: false });
    const net = {
      networkName: 'cdkd-local-task-held',
      sidecarContainerId: 'sidecar-held',
      sidecarIp: '169.254.170.2',
    };
    held.resolve(net);
    await cleanup;

    expect(networkStubs.destroyTaskNetwork).toHaveBeenCalledWith(net);
    expect(String(await runError)).toContain('Interrupted');
    expect(dockerRunCalls()).toHaveLength(0);
  });

  it('during a docker volume create: cleanup waits and removes the volume', async () => {
    const held = deferred<{ stdout: string }>();
    captured.responder = (_cmd: string, args: string[]) => {
      if (args[0] === 'volume' && args[1] === 'create') return held.promise;
      return { stdout: '' };
    };
    const volume: ResolvedEcsVolume = {
      name: 'data',
      kind: 'docker',
      dockerVolumeConfig: { scope: 'task' },
    } as ResolvedEcsVolume;
    const state = createEcsRunState();
    const runError = runEcsTask(makeTask({ volumes: [volume] }), baseOptions(), state).then(
      () => undefined,
      (err: unknown) => err
    );
    await until(() => captured.calls.some((c) => c.args[1] === 'create'));
    const volumeName = captured.calls.find((c) => c.args[1] === 'create')!.args.at(-1)!;

    const cleanup = cleanupEcsRun(state, { keepRunning: false });
    held.resolve({ stdout: '' });
    await cleanup;

    expect(captured.calls.some((c) => c.args.join(' ') === `volume rm ${volumeName}`)).toBe(true);
    expect(String(await runError)).toContain('Interrupted');
    expect(dockerRunCalls()).toHaveLength(0);
  });

  it('a docker run that never returns: cleanup gives up after the bound and removes the container by its --name', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      captured.responder = (_cmd: string, args: string[]) => {
        if (args[0] === 'run') return new Promise<never>(() => {});
        return { stdout: '' };
      };
      const state = createEcsRunState();
      void runEcsTask(makeTask(), baseOptions(), state).catch(() => undefined);
      await until(() => dockerRunCalls().length === 1);
      const runArgs = dockerRunCalls()[0]!.args;
      const dockerName = runArgs[runArgs.indexOf('--name') + 1]!;

      let cleanedUp = false;
      const cleanup = cleanupEcsRun(state, { keepRunning: false }).then(() => {
        cleanedUp = true;
      });
      await vi.advanceTimersByTimeAsync(IN_FLIGHT_STEP_TIMEOUT_MS - 1);
      expect(cleanedUp).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await cleanup;

      expect(dockerRunnerStubs.removeContainer).toHaveBeenCalledWith(dockerName, { removeAnonymousVolumes: true });
      expect(networkStubs.destroyTaskNetwork).toHaveBeenCalledTimes(1);
      // The removal may have run before docker created the container, and the
      // still-running `docker run` can start it later: the warning says so,
      // names the container and gives the command that removes it.
      const line = warnSpy.mock.calls.map((c) => String(c[0])).filter((w) => w.includes('did not finish')).at(-1);
      expect(line).toContain(`removed container '${dockerName}' if it existed`);
      expect(line).toContain('can still create it');
      expect(line).toContain(`run 'docker rm -f -v ${dockerName}' if it appears`);
    } finally {
      vi.useRealTimers();
    }
  });

  it("during the ONLY container's docker run: the runner stops there, following and waiting on nothing", async () => {
    const held = deferred<{ stdout: string }>();
    captured.responder = (_cmd: string, args: string[]) => {
      if (args[0] === 'run') return held.promise;
      return { stdout: '' };
    };
    const state = createEcsRunState();
    const runError = runEcsTask(makeTask(), baseOptions(), state).then(
      () => undefined,
      (err: unknown) => err
    );
    await until(() => dockerRunCalls().length === 1);
    const cleanup = cleanupEcsRun(state, { keepRunning: false });
    held.resolve({ stdout: 'cid-only\n' });
    await cleanup;

    expect(String(await runError)).toContain('Interrupted');
    expect(dockerRunnerStubs.removeContainer).toHaveBeenCalledWith('cid-only', { removeAnonymousVolumes: true });
    expect(captured.calls.some((c) => c.args[0] === 'wait')).toBe(false);
    expect(state.logStreams).toHaveLength(0);
  });

  it('a docker run that FAILS once cleanup began: its container is removed by --name before cleanup ends', async () => {
    // A terminal ^C signals the docker CLI too, which can abort `docker run -d`
    // after the container was created.
    const held = deferred<{ err: Error }>();
    captured.responder = (_cmd: string, args: string[]) => {
      if (args[0] === 'run') return held.promise;
      return { stdout: '' };
    };
    const state = createEcsRunState();
    void runEcsTask(makeTask(), baseOptions(), state).catch(() => undefined);
    await until(() => dockerRunCalls().length === 1);
    const runArgs = dockerRunCalls()[0]!.args;
    const dockerName = runArgs[runArgs.indexOf('--name') + 1]!;

    const cleanup = cleanupEcsRun(state, { keepRunning: false });
    held.resolve({ err: new Error('context canceled') });
    await cleanup;
    expect(dockerRunnerStubs.removeContainer).toHaveBeenCalledWith(dockerName, { removeAnonymousVolumes: true });
  });

  it('a docker run that fails with no ^C removes nothing by name', async () => {
    captured.responder = (_cmd: string, args: string[]) => {
      if (args[0] === 'run') return { err: new Error('boom') };
      return { stdout: '' };
    };
    const state = createEcsRunState();
    await expect(runEcsTask(makeTask(), baseOptions(), state)).rejects.toThrow(/docker run failed/);
    expect(dockerRunnerStubs.removeContainer).not.toHaveBeenCalled();
  });

  it('a step that finishes AFTER cleanup gave up on it removes what it created instead of recording it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const held = deferred<{ stdout: string }>();
      captured.responder = (_cmd: string, args: string[]) => {
        if (args[0] === 'run') return held.promise;
        return { stdout: '' };
      };
      const state = createEcsRunState();
      void runEcsTask(makeTask(), baseOptions(), state).catch(() => undefined);
      await until(() => dockerRunCalls().length === 1);
      const runArgs = dockerRunCalls()[0]!.args;
      const dockerName = runArgs[runArgs.indexOf('--name') + 1]!;
      const cleanup = cleanupEcsRun(state, { keepRunning: false });
      await vi.advanceTimersByTimeAsync(IN_FLIGHT_STEP_TIMEOUT_MS);
      await cleanup;
      dockerRunnerStubs.removeContainer.mockClear();

      held.resolve({ stdout: 'cid-late\n' });
      await until(() => dockerRunnerStubs.removeContainer.mock.calls.length > 0);
      expect(dockerRunnerStubs.removeContainer).toHaveBeenCalledWith(dockerName, { removeAnonymousVolumes: true });
      expect(state.startedContainers).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a name that is not a plain identifier: the warning lists the kind instead of pasting the name', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      captured.responder = (_cmd: string, args: string[]) => {
        if (args[0] === 'run') return new Promise<never>(() => {});
        return { stdout: '' };
      };
      const state = createEcsRunState();
      void runEcsTask(makeTask({ family: 'fam;ily' }), baseOptions(), state).catch(() => undefined);
      await until(() => dockerRunCalls().length === 1);
      const runArgs = dockerRunCalls()[0]!.args;
      const dockerName = runArgs[runArgs.indexOf('--name') + 1]!;
      const cleanup = cleanupEcsRun(state, { keepRunning: false });
      await vi.advanceTimersByTimeAsync(IN_FLIGHT_STEP_TIMEOUT_MS);
      await cleanup;
      const line = warnSpy.mock.calls
        .map((c) => String(c[0]))
        .filter((w) => w.includes('did not finish'))
        .at(-1);
      expect(line).toContain("run 'docker ps -a' if it appears");
      expect(line).not.toContain(dockerName);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a network + sidecar start that never returns: cleanup removes the sidecar and network by name', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      networkStubs.createTaskNetwork.mockImplementationOnce(() => new Promise<never>(() => {}));
      const state = createEcsRunState();
      void runEcsTask(makeTask(), baseOptions(), state).catch(() => undefined);
      await until(() => networkStubs.createTaskNetwork.mock.calls.length === 1);
      const { networkName } = networkStubs.createTaskNetwork.mock.calls[0]![0] as {
        networkName: string;
      };
      const cleanup = cleanupEcsRun(state, { keepRunning: false });
      await vi.advanceTimersByTimeAsync(IN_FLIGHT_STEP_TIMEOUT_MS);
      await cleanup;
      expect(networkStubs.destroyTaskNetwork).toHaveBeenCalledWith(
        expect.objectContaining({ networkName, sidecarContainerId: `${networkName}-metadata` })
      );
      const line = warnSpy.mock.calls.map((c) => String(c[0])).filter((w) => w.includes('did not finish')).at(-1);
      expect(line).toContain(
        `run 'docker rm -f ${networkName}-metadata; docker network rm ${networkName}' if it appears`
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('a docker volume create that never returns: cleanup removes the volume by name', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      captured.responder = (_cmd: string, args: string[]) => {
        if (args[0] === 'volume' && args[1] === 'create') return new Promise<never>(() => {});
        return { stdout: '' };
      };
      const volume = {
        name: 'data',
        kind: 'docker',
        dockerVolumeConfig: { scope: 'task' },
      } as ResolvedEcsVolume;
      const state = createEcsRunState();
      void runEcsTask(makeTask({ volumes: [volume] }), baseOptions(), state).catch(() => undefined);
      await until(() => captured.calls.some((c) => c.args[1] === 'create'));
      const volumeName = captured.calls.find((c) => c.args[1] === 'create')!.args.at(-1)!;
      const cleanup = cleanupEcsRun(state, { keepRunning: false });
      await vi.advanceTimersByTimeAsync(IN_FLIGHT_STEP_TIMEOUT_MS);
      await cleanup;
      expect(captured.calls.some((c) => c.args.join(' ') === `volume rm -f ${volumeName}`)).toBe(
        true
      );
      const line = warnSpy.mock.calls.map((c) => String(c[0])).filter((w) => w.includes('did not finish')).at(-1);
      expect(line).toContain(`removed volume '${volumeName}' if it existed`);
      expect(line).toContain(`run 'docker volume rm -f ${volumeName}' if it appears`);
    } finally {
      vi.useRealTimers();
    }
  });

  it('during the sidecar image pull: cleanup does not wait on it, and no network is created', async () => {
    const held = deferred<void>();
    dockerRunnerStubs.pullImage.mockImplementation(async (image: string) => {
      if (image.includes('container-endpoints')) await held.promise;
    });
    try {
      captured.responder = () => ({ stdout: 'cid\n' });
      const state = createEcsRunState();
      const runError = runEcsTask(makeTask(), baseOptions(), state).then(
        () => undefined,
        (err: unknown) => err
      );
      await until(() =>
        dockerRunnerStubs.pullImage.mock.calls.some((c) => String(c[0]).includes('container-endpoints'))
      );
      // Cleanup finishes while the pull is still held.
      await cleanupEcsRun(state, { keepRunning: false });
      held.resolve();
      expect(String(await runError)).toContain('Interrupted');
      expect(networkStubs.createTaskNetwork).not.toHaveBeenCalled();
    } finally {
      dockerRunnerStubs.pullImage.mockImplementation(async () => undefined);
    }
  });

  it.each([true, false])(
    'pulls the sidecar image outside the tracked step, honoring skipPull=%s',
    async (skipPull) => {
      captured.responder = (_cmd: string, args: string[]) => {
        if (args[0] === 'run') return { stdout: 'cid\n' };
        if (args[0] === 'wait') return { stdout: '0\n' };
        return { stdout: '' };
      };
      await runEcsTask(makeTask(), baseOptions({ skipPull }), createEcsRunState());
      expect(dockerRunnerStubs.pullImage).toHaveBeenCalledWith(
        'amazon/amazon-ecs-local-container-endpoints:latest-arm64',
        skipPull,
        'linux/arm64'
      );
      expect(networkStubs.createTaskNetwork).toHaveBeenCalledWith(
        expect.objectContaining({ skipPull: true })
      );
    }
  );

  it('cleanup before the run starts anything: runEcsTask creates no network and starts no container', async () => {
    captured.responder = () => ({ stdout: 'cid\n' });
    const state = createEcsRunState();
    await cleanupEcsRun(state, { keepRunning: false });
    await expect(runEcsTask(makeTask(), baseOptions(), state)).rejects.toThrow('Interrupted');
    expect(networkStubs.createTaskNetwork).not.toHaveBeenCalled();
    expect(dockerRunCalls()).toHaveLength(0);
  });

  it('with no ^C, a completed run is torn down without waiting on anything', async () => {
    let seq = 0;
    captured.responder = (_cmd: string, args: string[]) => {
      if (args[0] === 'run') return { stdout: `c${++seq}\n` };
      if (args[0] === 'wait') return { stdout: '0\n' };
      return { stdout: '' };
    };
    const state = createEcsRunState();
    const result = await runEcsTask(makeTask(), baseOptions(), state);
    expect(result.exitCode).toBe(0);
    expect(state.inFlight).toBeUndefined();
    await cleanupEcsRun(state, { keepRunning: false });
    expect(dockerRunnerStubs.removeContainer).toHaveBeenCalledWith('c1', { removeAnonymousVolumes: true });
  });
});

describe('runEcsTask — namespace-owning loopback forwarder (go-to-k/cdkd#6142)', () => {
  const emulatorWiring = {
    mode: 'emulator' as const,
    emulatorEndpoint: { url: 'https://127.0.0.1:9297', hostname: '127.0.0.1', port: 9297, loopback: true },
    env: { AWS_ENDPOINT_URL: 'https://127.0.0.1:9297' },
    scrubEnvKeys: [],
    mounts: [],
    loopbackPorts: [9297],
    probeHealth: false,
    emulatorCredentials: { accessKeyId: 'EMULATORKEY000000000', secretAccessKey: 's' },
    dispose: () => {},
  };
  const forwardWiring = {
    mode: 'forward' as const,
    env: { AWS_ENDPOINT_URL: 'http://127.0.0.1:4566' },
    scrubEnvKeys: [],
    mounts: [],
    loopbackPorts: [4566],
    probeHealth: false,
    dispose: () => {},
  };

  /** A docker responder: forwarders report `status`, workloads get `c<n>`. */
  function responder(status: string) {
    let seq = 0;
    return (_cmd: string, args: string[]) => {
      if (args[0] === 'run') {
        const name = args[args.indexOf('--name') + 1]!;
        return { stdout: name.endsWith('-awsfwd') ? `fwd-${name}\n` : `c${++seq}\n` };
      }
      if (args[0] === 'logs') return { stdout: `${status}\n` };
      if (args[0] === 'wait') return { stdout: '0\n' };
      return { stdout: '' };
    };
  }
  const runs = () => captured.calls.filter((c) => c.args[0] === 'run').map((c) => c.args);
  const isForwarder = (a: string[]) => a[a.indexOf('--name') + 1]!.endsWith('-awsfwd');

  afterEach(async () => {
    const { setActiveWorkloadAwsWiring } = await import('cdk-local/internal');
    setActiveWorkloadAwsWiring(undefined);
    wiringStubs.prepare.mockClear();
  });

  it('labels the retained volume, namespace owner and workload with the same task ID', async () => {
    const { setActiveWorkloadAwsWiring } = await import('cdk-local/internal');
    setActiveWorkloadAwsWiring(emulatorWiring);
    captured.responder = responder('CDKL-FWD READY 192.168.65.254');
    const state = createEcsRunState();
    state.taskId = 'a'.repeat(32);
    const container = makeContainer({
      name: 'app', image: { kind: 'public', uri: 'busybox:latest' },
      mountPoints: [{sourceVolume:'data',containerPath:'/data',readOnly:false}],
    });
    await runEcsTask(makeTask({containers:[container], volumes:[{name:'data',kind:'docker',dockerVolumeConfig:{scope:'task'}}]}),baseOptions({detach:true}),state);
    const creates = captured.calls.filter(c=>c.args[0]==='run'||c.args[0]==='volume');
    expect(creates).toHaveLength(3);
    for (const {args} of creates) {
      expect(args[args.indexOf('--label')+1]).toBe(`io.cdkd.task-id=${state.taskId}`);
    }
  });

  it('starts the forwarder FIRST with the network identity, then the container in its namespace', async () => {
    const { setActiveWorkloadAwsWiring } = await import('cdk-local/internal');
    setActiveWorkloadAwsWiring(emulatorWiring);
    captured.responder = responder('CDKL-FWD READY 192.168.65.254');
    const c = makeContainer({
      name: 'app',
      image: { kind: 'public', uri: 'busybox:latest' },
      portMappings: [{ containerPort: 80, hostPort: 8080, protocol: 'tcp' }],
      links: ['db:database'],
    });
    const state = createEcsRunState();
    await runEcsTask(
      makeTask({ containers: [c] }),
      {
        ...baseOptions(),
        networkAliasesByContainer: new Map([['app', ['app.svc']]]),
        hostGatewayExtraHosts: [{ host: 'host.docker.internal', ip: '192.168.65.254' }],
      },
      state
    );
    expect(wiringStubs.prepare).toHaveBeenCalledTimes(1);
    const [fwd, workload] = runs();
    // The forwarder ran first, readiness was read, and only then the workload.
    expect(isForwarder(fwd!)).toBe(true);
    const fwdName = fwd![fwd!.indexOf('--name') + 1]!;
    const order = captured.events.filter((e) => /^docker (run|logs) /.test(e));
    expect(order[0]).toMatch(/^docker run .*-awsfwd/);
    expect(order[1]).toBe(`docker logs ${fwdName}`);
    expect(order[2]).toMatch(/^docker run -d --name cdkd-local-/);
    // The forwarder carries what Docker refuses on a joiner.
    const pairs = (a: string[], flag: string) =>
      a.flatMap((x, i) => (x === flag ? [a[i + 1]] : []));
    expect(pairs(fwd!, '--network')).toEqual(['cdkd-local-task-fake']);
    expect(pairs(fwd!, '--network-alias')).toEqual(['app', 'app.svc']);
    expect(pairs(fwd!, '-p')).toEqual(['127.0.0.1:8080:80/tcp']);
    // Plus the real SQS host blocks under --aws-emulator (go-to-k/cdkd#6257).
    const fwdHosts = pairs(fwd!, '--add-host');
    expect(fwdHosts[0]).toBe('host.docker.internal:192.168.65.254');
    expect(fwdHosts).toContain('sqs.us-east-1.amazonaws.com:127.0.0.1');
    expect(pairs(fwd!, '--link')).toEqual(['db:database']);
    expect(fwd).not.toContain('--pid');
    expect(fwd!.slice(-2)).toEqual(['9297', 'tcp']);
    // The workload joins the forwarder and carries none of them.
    expect(pairs(workload!, '--network')).toEqual([`container:${fwdName}`]);
    for (const flag of ['--network-alias', '-p', '--add-host', '--link']) {
      expect(workload).not.toContain(flag);
    }
    expect(workload).toContain('busybox:latest');
    expect(state.forwarders).toEqual([
      { name: fwdName, id: `fwd-${fwdName}`, container: fwdName.replace(/-awsfwd$/, ''), joined: true },
    ]);
  });

  it('removes the forwarders after the containers at teardown', async () => {
    const { setActiveWorkloadAwsWiring } = await import('cdk-local/internal');
    setActiveWorkloadAwsWiring(emulatorWiring);
    captured.responder = responder('CDKL-FWD READY x');
    const state = createEcsRunState();
    const c = makeContainer({ image: { kind: 'public', uri: 'busybox:latest' } });
    await runEcsTask(makeTask({ containers: [c] }), baseOptions(), state);
    const fwdId = state.forwarders[0]!.id;
    const order: string[] = [];
    dockerRunnerStubs.removeContainer.mockImplementation(async (id: string) => {
      order.push(id);
    });
    await cleanupEcsRun(state, { keepRunning: false });
    expect(order).toEqual(['c1', fwdId]);
    expect(state.forwarders).toEqual([]);
  });

  it('keeps the joined forwarders under --keep-running, and removes one nothing joined', async () => {
    const state = createEcsRunState();
    state.startedContainers.push({ name: 'a', id: 'c1' });
    state.forwarders.push({ name: 'a-awsfwd', id: 'f1', container: 'a', joined: true });
    state.forwarders.push({ name: 'b-awsfwd', id: 'f2', container: 'b', joined: false });
    await cleanupEcsRun(state, { keepRunning: true });
    expect(dockerRunnerStubs.removeContainer.mock.calls.map((c) => c[0])).toEqual(['f2']);
    expect(state.forwarders.map((f) => f.id)).toEqual(['f1']);
  });

  const portInUse = (_cmd: string, args: string[]) =>
    args[0] === 'run'
      ? { err: new Error('exit 125'), stderr: 'Bind for 127.0.0.1:8080 failed: port is already allocated' }
      : { stdout: '' };

  it('under --aws-emulator a failed forwarder docker run is the container start failure', async () => {
    const { setActiveWorkloadAwsWiring } = await import('cdk-local/internal');
    setActiveWorkloadAwsWiring(emulatorWiring);
    captured.responder = portInUse;
    const state = createEcsRunState();
    const c = makeContainer({ name: 'app', image: { kind: 'public', uri: 'busybox:latest' } });
    const err = await runEcsTask(makeTask({ containers: [c] }), baseOptions(), state).catch(
      (e: unknown) => e as Error
    );
    expect(err).toBeInstanceOf(DockerRunnerError);
    expect((err as Error).message).toMatch(
      /^docker run failed for container 'app' \(its loopback AWS forwarder.*port is already allocated/
    );
    expect(runs()).toHaveLength(1);
    expect(state.forwarders).toEqual([]);
  });

  it('under a forwarded endpoint a failed forwarder docker run warns and the container starts on its own network', async () => {
    const { setActiveWorkloadAwsWiring } = await import('cdk-local/internal');
    setActiveWorkloadAwsWiring(forwardWiring);
    const base = responder('unused');
    captured.responder = (cmd: string, args: string[]) =>
      args[0] === 'run' && isForwarder(args)
        ? { err: new Error('exit 125'), stderr: 'Unable to find image locally' }
        : base(cmd, args);
    const state = createEcsRunState();
    const c = makeContainer({ name: 'app', image: { kind: 'public', uri: 'busybox:latest' } });
    await runEcsTask(makeTask({ containers: [c] }), baseOptions(), state);
    const workload = runs().find((a) => !isForwarder(a))!;
    expect(workload[workload.indexOf('--network') + 1]).toBe('cdkd-local-task-fake');
    expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/Unable to find image locally/));
    expect(state.forwarders).toEqual([]);
  });

  it('warns for EACH container whose forwarder fails to start, not once per run', async () => {
    const { setActiveWorkloadAwsWiring } = await import('cdk-local/internal');
    setActiveWorkloadAwsWiring(forwardWiring);
    const base = responder('unused');
    captured.responder = (cmd: string, args: string[]) =>
      args[0] === 'run' && isForwarder(args)
        ? { err: new Error('exit 125'), stderr: 'Unable to find image locally' }
        : base(cmd, args);
    const a = makeContainer({ name: 'a', essential: true, image: { kind: 'public', uri: 'busybox:latest' } });
    const b = makeContainer({ name: 'b', essential: false, image: { kind: 'public', uri: 'busybox:latest' } });
    await runEcsTask(makeTask({ containers: [a, b] }), baseOptions(), createEcsRunState());
    const starts = warnSpy.mock.calls.filter((c) => /Unable to find image locally/.test(String(c[0])));
    expect(starts).toHaveLength(2);
    expect(String(starts[0]![0])).toContain("container 'a'");
    expect(String(starts[1]![0])).toContain("container 'b'");
  });

  it('still warns once per port for a FAIL report across containers', async () => {
    const { setActiveWorkloadAwsWiring } = await import('cdk-local/internal');
    setActiveWorkloadAwsWiring(forwardWiring);
    captured.responder = responder('CDKL-FWD FAIL 4566 ECONNREFUSED 192.168.65.254');
    const a = makeContainer({ name: 'a', essential: true, image: { kind: 'public', uri: 'busybox:latest' } });
    const b = makeContainer({ name: 'b', essential: false, image: { kind: 'public', uri: 'busybox:latest' } });
    await runEcsTask(makeTask({ containers: [a, b] }), baseOptions(), createEcsRunState());
    const fails = warnSpy.mock.calls.filter((c) => /cannot reach port 4566/.test(String(c[0])));
    expect(fails).toHaveLength(1);
  });

  it('names the endpoint port clash when the essential container exits non-zero', async () => {
    const { setActiveWorkloadAwsWiring } = await import('cdk-local/internal');
    setActiveWorkloadAwsWiring(forwardWiring);
    const base = responder('CDKL-FWD READY x');
    captured.responder = (cmd: string, args: string[]) =>
      args[0] === 'wait' ? { stdout: '1\n' } : base(cmd, args);
    const c = makeContainer({
      name: 'app',
      image: { kind: 'public', uri: 'busybox:latest' },
      portMappings: [{ containerPort: 4566, hostPort: 4566, protocol: 'tcp' }],
    });
    const result = await runEcsTask(makeTask({ containers: [c] }), baseOptions(), createEcsRunState());
    expect(result.exitCode).toBe(1);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringMatching(/app exited with code 1 and listens on port 4566.*loopback AWS endpoint's port/)
    );
  });

  it('a ^C during the readiness wait stops the task and leaves the forwarder for teardown', async () => {
    const { setActiveWorkloadAwsWiring } = await import('cdk-local/internal');
    setActiveWorkloadAwsWiring(emulatorWiring);
    const state = createEcsRunState();
    const base = responder('CDKL-FWD READY x');
    captured.responder = (cmd: string, args: string[]) => {
      if (args[0] === 'logs') state.closing = true;
      return base(cmd, args);
    };
    const c = makeContainer({ image: { kind: 'public', uri: 'busybox:latest' } });
    await expect(runEcsTask(makeTask({ containers: [c] }), baseOptions(), state)).rejects.toBeInstanceOf(
      EcsTaskInterruptedError
    );
    expect(runs().filter((a) => !isForwarder(a))).toEqual([]);
    expect(state.forwarders).toHaveLength(1);
    expect(state.forwarders[0]!.joined).toBe(false);
  });

  it('removes the forwarder when its container fails to start, even under --keep-running', async () => {
    const { setActiveWorkloadAwsWiring } = await import('cdk-local/internal');
    setActiveWorkloadAwsWiring(emulatorWiring);
    const base = responder('CDKL-FWD READY x');
    captured.responder = (cmd: string, args: string[]) =>
      args[0] === 'run' && !isForwarder(args)
        ? { err: new Error('exit 125'), stderr: 'no such image' }
        : base(cmd, args);
    const state = createEcsRunState();
    const c = makeContainer({ image: { kind: 'public', uri: 'busybox:latest' } });
    await expect(
      runEcsTask(makeTask({ containers: [c] }), baseOptions({ keepRunning: true }), state)
    ).rejects.toThrow(/docker run failed for container 'app'/);
    expect(dockerRunnerStubs.removeContainer).toHaveBeenCalledWith(expect.stringMatching(/-awsfwd$/));
    expect(state.forwarders).toEqual([]);
  });

  it('under --aws-emulator a FAIL removes the forwarder and starts no container', async () => {
    const { setActiveWorkloadAwsWiring } = await import('cdk-local/internal');
    setActiveWorkloadAwsWiring(emulatorWiring);
    captured.responder = responder('CDKL-FWD FAIL 9297 ECONNREFUSED 192.168.65.254');
    const state = createEcsRunState();
    const c = makeContainer({ image: { kind: 'public', uri: 'busybox:latest' } });
    await expect(runEcsTask(makeTask({ containers: [c] }), baseOptions(), state)).rejects.toThrow(
      /--aws-emulator https:\/\/127\.0\.0\.1:9297: containers cannot reach port 9297/
    );
    expect(runs().filter((a) => !isForwarder(a))).toEqual([]);
    expect(dockerRunnerStubs.removeContainer).toHaveBeenCalledWith(
      expect.stringMatching(/-awsfwd$/)
    );
    expect(state.forwarders).toEqual([]);
  });

  it('under a forwarded endpoint a FAIL warns once and starts the container on its own network', async () => {
    const { setActiveWorkloadAwsWiring } = await import('cdk-local/internal');
    setActiveWorkloadAwsWiring(forwardWiring);
    captured.responder = responder('CDKL-FWD FAIL 4566 ECONNREFUSED 192.168.65.254');
    const state = createEcsRunState();
    const c = makeContainer({
      name: 'app',
      image: { kind: 'public', uri: 'busybox:latest' },
      portMappings: [{ containerPort: 80, hostPort: 8080, protocol: 'tcp' }],
    });
    await runEcsTask(makeTask({ containers: [c] }), baseOptions(), state);
    const workload = runs().find((a) => !isForwarder(a))!;
    expect(workload[workload.indexOf('--network') + 1]).toBe('cdkd-local-task-fake');
    expect(workload).toContain('-p');
    expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/cannot reach port 4566/));
    expect(state.forwarders).toEqual([]);
  });

  it('starts no forwarder with no wiring active', async () => {
    captured.responder = responder('unused');
    const c = makeContainer({ image: { kind: 'public', uri: 'busybox:latest' } });
    await runEcsTask(makeTask({ containers: [c] }), baseOptions(), createEcsRunState());
    expect(wiringStubs.prepare).not.toHaveBeenCalled();
    const [workload] = runs();
    expect(runs()).toHaveLength(1);
    expect(workload![workload!.indexOf('--network') + 1]).toBe('cdkd-local-task-fake');
  });
});

// go-to-k/cdkd#6203: a deployed ECS task always has `AWS_REGION`; only
// `--region` used to reach the container, so a region from the shell or
// `~/.aws/config` never did and the task's first SDK call failed.
describe('runEcsTask — container region (go-to-k/cdkd#6203)', () => {
  const KEYS = ['AWS_REGION', 'AWS_DEFAULT_REGION'] as const;
  let saved: Record<string, string | undefined>;
  beforeEach(() => {
    saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
    for (const k of KEYS) delete process.env[k];
    regionStubs.profileRegion = undefined;
    networkStubs.buildMetadataEnv.mockClear();
    captured.responder = (_cmd, args) => {
      if (args[0] === 'run') return { stdout: 'c1\n' };
      if (args[0] === 'wait') return { stdout: '0\n' };
      return { stdout: '' };
    };
  });
  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    regionStubs.profileRegion = undefined;
  });

  async function regionHandedToContainer(
    over: Partial<RunEcsTaskOptions> = {},
    stackRegion?: string
  ): Promise<string | undefined> {
    networkStubs.buildMetadataEnv.mockClear();
    captured.calls = [];
    const task = makeTask();
    if (stackRegion !== undefined) task.stack = { ...task.stack, region: stackRegion };
    await runEcsTask(task, baseOptions(over), createEcsRunState());
    const call = networkStubs.buildMetadataEnv.mock.calls[0]![0] as { region?: string };
    const run = dockerRunCalls()[0]!.args;
    if (call.region !== undefined) expect(run).toContain(`AWS_REGION=${call.region}`);
    return call.region;
  }

  it('the profile / ~/.aws/config region reaches the container with nothing else set', async () => {
    regionStubs.profileRegion = 'us-east-1';
    expect(await regionHandedToContainer()).toBe('us-east-1');
  });

  it('the host AWS_REGION reaches the container', async () => {
    process.env['AWS_REGION'] = 'eu-west-1';
    regionStubs.profileRegion = 'us-east-1';
    expect(await regionHandedToContainer()).toBe('eu-west-1');
  });

  it('the host AWS_DEFAULT_REGION reaches the container when AWS_REGION is unset', async () => {
    process.env['AWS_DEFAULT_REGION'] = 'eu-central-1';
    expect(await regionHandedToContainer()).toBe('eu-central-1');
  });

  it('--region wins over the host variables and is folded', async () => {
    process.env['AWS_REGION'] = 'eu-west-1';
    expect(await regionHandedToContainer({ region: 'AP-NORTHEAST-1' })).toBe('ap-northeast-1');
  });

  it("the stack's own region, then the state record's, sit above the profile", async () => {
    regionStubs.profileRegion = 'us-east-1';
    expect(await regionHandedToContainer({}, 'us-west-2')).toBe('us-west-2');
    expect(await regionHandedToContainer({ stateRecordRegion: 'sa-east-1' })).toBe('sa-east-1');
  });

  it("the stack's own region wins over the state record's", async () => {
    expect(await regionHandedToContainer({ stateRecordRegion: 'sa-east-1' }, 'us-west-2')).toBe(
      'us-west-2'
    );
  });

  it('samples the --profile region with that profile', async () => {
    regionStubs.profileRegion = 'us-east-1';
    regionStubs.profiles.length = 0;
    expect(await regionHandedToContainer({ profile: 'p' })).toBe('us-east-1');
    expect(regionStubs.profiles).toEqual(['p']);
  });

  it('leaves the container region-less when nothing names a region', async () => {
    expect(await regionHandedToContainer()).toBeUndefined();
  });
});
