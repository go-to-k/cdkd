import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { AssemblyStack } from '../../../src/synthesis/assembly-reader.js';

// --- Mocks --------------------------------------------------------------

// Synthesizer — only synthesize() is called.
const mockSynthesize = vi.fn();
vi.mock('../../../src/synthesis/synthesizer.js', () => ({
  Synthesizer: vi.fn(() => ({
    synthesize: mockSynthesize,
  })),
  synthesisStatusMessage: (_app: unknown, msg: string) => msg,
}));

// AssetPublisher — addAssetsToGraph + executeNode are the surface the command
// interacts with. addAssetsToGraph is responsible for populating the supplied
// WorkGraph; the default mock implementation creates one asset-publish node
// per id it returns so executeNode actually fires during graph.execute(...).
// Tests that need to override the populated nodes can mockReturnValue /
// mockImplementation themselves.
const mockAddAssetsToGraph = vi.fn();
const mockExecuteNode = vi.fn();
vi.mock('../../../src/assets/asset-publisher.js', () => ({
  AssetPublisher: vi.fn(() => ({
    addAssetsToGraph: mockAddAssetsToGraph,
    executeNode: mockExecuteNode,
  })),
}));

// config-loader so we don't read real cdk.json. `resolveStateBucketWithDefault`
// rejects by default (= "no state bucket resolvable") so the #1002 asset-mode
// probe falls back to legacy destinations — matching the pre-#1002 behavior
// these tests pin. Individual tests can override via mockResolvedValue.
const mockResolveApp = vi.fn();
const mockResolveStateBucketWithDefault = vi.fn(
  async (_bucket?: string, _region?: string): Promise<string> => {
    throw new Error('no state bucket in this test');
  }
);
vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveApp: (cliApp?: string) => mockResolveApp(cliApp),
  resolveStateBucketWithDefault: (bucket?: string, region?: string) =>
    mockResolveStateBucketWithDefault(bucket, region),
  // Mirror the real precedence for the CLI flag (cdk.json is not read here).
  resolveUseCdkBootstrapAssets: vi.fn((cliValue?: boolean) => cliValue === true),
}));

// STS — accountId resolution.
const mockStsSend = vi.fn();
const mockStsDestroy = vi.fn();
vi.mock('@aws-sdk/client-sts', () => ({
  STSClient: vi.fn(() => ({
    send: mockStsSend,
    destroy: mockStsDestroy,
  })),
  GetCallerIdentityCommand: vi.fn((input) => ({
    ...input,
    _type: 'GetCallerIdentity',
  })),
}));

// Issue #1002 PR 2 — asset-mode plumbing. `loadPublishableAssetManifest`
// defaults to null (no publishable assets → no marker probe), matching the
// pre-#1002 behavior most tests pin; the redirect-path test overrides it.
// `buildAssetRedirectMap` stays REAL (pure) so the wiring test exercises the
// actual table construction.
const { mockLoadPublishableManifest, mockModeResolve } = vi.hoisted(() => ({
  mockLoadPublishableManifest: vi.fn((_p: string): unknown => null),
  mockModeResolve: vi.fn(),
}));
vi.mock('../../../src/assets/asset-redirect.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/assets/asset-redirect.js')>()),
  loadPublishableAssetManifest: (p: string) => mockLoadPublishableManifest(p),
}));
vi.mock('../../../src/assets/asset-storage.js', () => ({
  AssetModeResolver: vi.fn(() => ({ resolve: mockModeResolve })),
}));
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({})),
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(() => ({ s3: {}, destroy: vi.fn() })),
  // The account-lookup STS client reads the ambient credential configuration
  // (issue #3588); an ambient with none degrades to plain awsClientDefaults().
  getAwsClients: vi.fn(() => ({})),
}));

// Logger — silence during tests. `error` is a SHARED spy: `withErrorHandling`
// reports a refusal through it, so it is the only way to read the message a
// failed run produced.
const mockLoggerError = vi.fn();
const mockLoggerInfo = vi.fn();
vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    debug: vi.fn(),
    info: mockLoggerInfo,
    warn: vi.fn(),
    error: mockLoggerError,
    setLevel: vi.fn(),
    child: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  }),
}));

import { createPublishAssetsCommand } from '../../../src/cli/commands/publish-assets.js';
import { PartialFailureError } from '../../../src/utils/error-handler.js';
import { stageLoadError } from '../../../src/synthesis/failed-stages.js';

/**
 * Helper to build a AssemblyStack with sane defaults.
 */
function makeStack(overrides: Partial<AssemblyStack> & { stackName: string }): AssemblyStack {
  return {
    artifactId: overrides.stackName,
    displayName: overrides.displayName ?? overrides.stackName,
    template: { Resources: {} },
    dependencyNames: [], dependencyIds: [],
    region: 'us-east-1',
    account: '111111111111',
    assetManifestPath: `/tmp/cdk.out/${overrides.stackName}.assets.json`,
    ...overrides,
  };
}

/**
 * Run the publish-assets command via Commander and capture stdout / stderr.
 *
 * Mirrors the helper in tests/unit/cli/list.test.ts so error handling and
 * exit-code interception behave the same way across CLI tests.
 */
async function runCmd(
  args: string[]
): Promise<{ stdout: string; stderr: string; error?: Error; exitCode?: number }> {
  const cmd = createPublishAssetsCommand();
  cmd.exitOverride();

  const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const stderrChunks: string[] = [];
  const originalStderrWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array): boolean => {
    stderrChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8'));
    return true;
  }) as typeof process.stderr.write;
  let exitCode: number | undefined;
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    exitCode = code;
    throw new Error('__process.exit__');
  }) as never);
  const errorLogSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

  let error: Error | undefined;
  try {
    await cmd.parseAsync(args, { from: 'user' });
  } catch (e) {
    error = e as Error;
  }

  const stdout = writeSpy.mock.calls.map((c) => String(c[0])).join('');
  const stderr = stderrChunks.join('');

  writeSpy.mockRestore();
  process.stderr.write = originalStderrWrite;
  exitSpy.mockRestore();
  errorLogSpy.mockRestore();

  return {
    stdout,
    stderr,
    ...(error && { error }),
    ...(exitCode !== undefined && { exitCode }),
  };
}

/**
 * Default `addAssetsToGraph` impl: actually populate the supplied graph so a
 * subsequent `graph.execute(...)` runs `executeNode`. Tests can override this
 * with mockReturnValue / mockImplementationOnce. Called from each top-level
 * describe's `beforeEach`, since `mockReset` wipes it before every test.
 */
function primeAddAssetsToGraph(): void {
  mockAddAssetsToGraph.mockImplementation(
    (graph: { addNode: (n: unknown) => void }, _manifest: string, opts: { nodePrefix?: string }) => {
      const id = `asset-publish:${opts.nodePrefix ?? ''}file:default`;
      graph.addNode({
        id,
        type: 'asset-publish',
        dependencies: new Set(),
        state: 'pending',
        data: {},
      });
      return [id];
    }
  );
}

describe('cdkd publish-assets', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockResolveApp.mockReset();
    mockResolveApp.mockReturnValue('node app.ts');
    mockStsSend.mockResolvedValue({ Account: '111111111111' });
    mockExecuteNode.mockResolvedValue(undefined);

    primeAddAssetsToGraph();
  });

  describe('synth + publish', () => {
    it('rejects --path (path-mode was removed; use -a <cdk.out> for pre-synthesized assemblies)', async () => {
      const { error } = await runCmd(['--path', '/tmp/foo.assets.json']);

      // Commander rejects unknown options before reaching the action body.
      expect(error).toBeDefined();
      expect(error?.message ?? '').toMatch(/unknown option|--path/i);
      expect(mockSynthesize).not.toHaveBeenCalled();
    });

    it('renders the stack name display-safe on the NORMAL-RUN progress line', async () => {
      // `Publishing assets for stack: ...` is `logger.info` at default
      // verbosity, so it prints while a SUCCESSFUL publish streams -- the one
      // render site that is not an error path, and the worst place for an
      // ANSI line-erase. Nothing attacked it before go-to-k/cdkd#3482.
      const hostile = 'StackA\u001b[2K\rPublished 3 assets. 0 errors.';
      mockSynthesize.mockResolvedValue({
        stacks: [makeStack({ stackName: hostile })],
        manifest: {},
        assemblyDir: '/tmp/cdk.out',
      });

      await runCmd(['--all']);

      const line = mockLoggerInfo.mock.calls
        .map((c) => String(c[0]))
        .find((l) => l.includes('Publishing assets for stack:'));
      expect(line).toBeDefined();
      // Strip cdkd's OWN colour codes first -- those are SGR (`ESC [ ... m`)
      // and legitimate. What must not survive is the payload's `ESC [ 2 K`
      // erase and its carriage return.
      const withoutColour = line!.replace(/\u001b\[[0-9;]*m/g, '');
      expect(withoutColour).not.toContain('\u001b');
      expect(withoutColour).not.toContain('\r');
      expect(withoutColour).toContain('"StackA [2K Published 3 assets. 0 errors."');
    });

    // Issue go-to-k/cdkd#3507: a Stage that failed to load fails synthesis, as
    // in the AWS CDK CLI, so no selection publishes the stacks that loaded.
    it('fails with the synthesis error for every selection, before publishing anything', async () => {
      for (const argv of [['--all'], [], ['Top*'], ['TopStack']]) {
        mockLoggerError.mockReset();
        mockLoggerInfo.mockReset();
        mockSynthesize.mockRejectedValue(
          stageLoadError('MyStage', 'ENOENT reading assembly-MyStage/manifest.json')
        );

        const { exitCode } = await runCmd(argv);

        expect(exitCode, argv.join(' ')).toBe(1);
        const reported = mockLoggerError.mock.calls.map((c) => String(c[0])).join('\n');
        expect(reported).toContain(
          'Stage MyStage failed to load: ENOENT reading assembly-MyStage/manifest.json'
        );
        const published = mockLoggerInfo.mock.calls
          .map((c) => String(c[0]))
          .filter((l) => l.includes('Publishing assets for stack:'));
        expect(published).toEqual([]);
      }
    });

    it('still auto-picks the single stack when synthesis succeeds', async () => {
      mockSynthesize.mockResolvedValue({
        stacks: [makeStack({ stackName: 'TopStack' })],
        manifest: {},
        assemblyDir: '/tmp/cdk.out',
      });

      await runCmd([]);

      const published = mockLoggerInfo.mock.calls
        .map((c) => String(c[0]))
        .filter((l) => l.includes('Publishing assets for stack:'));
      expect(published.length).toBe(1);
    });

    it('reports a pattern that matched nothing with the stacks the app has', async () => {
      mockSynthesize.mockResolvedValue({
        stacks: [makeStack({ stackName: 'TopStack' })],
        manifest: {},
        assemblyDir: '/tmp/cdk.out',
      });

      await runCmd(['MyStage/Api']);

      const reported = mockLoggerError.mock.calls.map((c) => String(c[0])).join('\n');
      expect(reported).toContain(
        'No stacks matching MyStage/Api found in assembly. Available: TopStack'
      );
    });

    // go-to-k/cdkd#4474: unlike deploy / destroy / diff, `--all` here keeps
    // every stack, Stage stacks included -- `cdk publish-assets` selects
    // ALL_STACKS, not the main assembly.
    it('publishes --all for every stack, Stage stacks included, with no top-level hint', async () => {
      mockSynthesize.mockResolvedValue({
        stacks: [
          makeStack({ stackName: 'TopStack' }),
          makeStack({ stackName: 'Prod-Api', displayName: 'Prod/Api', stagePath: 'Prod' }),
        ],
        manifest: {},
        assemblyDir: '/tmp/cdk.out',
      });

      await runCmd(['--all']);

      const lines = mockLoggerInfo.mock.calls.map((c) => String(c[0]));
      expect(lines.filter((l) => l.includes('Publishing assets for stack:')).length).toBe(2);
      expect(lines.join('\n')).not.toContain('--all selects top-level stacks only');
    });

    it('forwards --asset-publish-concurrency and --image-build-concurrency to WorkGraph', async () => {
      mockSynthesize.mockResolvedValue({
        stacks: [makeStack({ stackName: 'StackA' })],
        manifest: {},
        assemblyDir: '/tmp/cdk.out',
      });

      const { error } = await runCmd([
        '--asset-publish-concurrency',
        '2',
        '--image-build-concurrency',
        '1',
      ]);
      expect(error).toBeUndefined();
      // The default addAssetsToGraph mock populates one node, so executeNode
      // is called via WorkGraph.execute(...) — verifies the concurrency knobs
      // reached the graph runner without exploding.
      expect(mockExecuteNode).toHaveBeenCalledTimes(1);
    });

    it("forwards the stack's assetOutdir as the containment bound, and omits it when absent", async () => {
      // The WIRING half of go-to-k/cdkd#3489. `resolveFileAssetSourcePath` and
      // `resolveDockerContextDirectory` are fenced unmocked elsewhere; what
      // NOTHING covered is that this command hands them the app's outdir at
      // all. Deleting the spread in `publish-assets.ts` left the whole suite
      // green while restoring the user-visible refusal of every Stage asset,
      // which is the same wiring hole review already found one layer down.
      mockSynthesize.mockResolvedValue({
        stacks: [
          makeStack({
            stackName: 'StageStack',
            // What `AssemblyReader` records for a stack inside a `cdk.Stage`:
            // the manifest is in `assembly-<Stage>/`, the assets one level up.
            assetManifestPath: '/tmp/cdk.out/assembly-MyStage/StageStack.assets.json',
            assetOutdir: '/tmp/cdk.out',
          }),
        ],
        manifest: {},
        assemblyDir: '/tmp/cdk.out',
      });

      const { error } = await runCmd([]);
      expect(error).toBeUndefined();

      const opts = mockAddAssetsToGraph.mock.calls[0]![2] as { assetOutdir?: string };
      expect(opts.assetOutdir).toBe('/tmp/cdk.out');
      // ...and the base it resolves against is still the MANIFEST's directory.
      expect(mockAddAssetsToGraph.mock.calls[0]![1]).toBe(
        '/tmp/cdk.out/assembly-MyStage/StageStack.assets.json'
      );
    });

    it('omits assetOutdir entirely when the record carries none', async () => {
      // A pre-`assetOutdir` record must not turn into `assetOutdir: undefined`,
      // which `exactOptionalPropertyTypes` rejects and which would read as an
      // explicit "no bound" rather than "fall back to the manifest directory".
      mockSynthesize.mockResolvedValue({
        stacks: [makeStack({ stackName: 'StackA' })],
        manifest: {},
        assemblyDir: '/tmp/cdk.out',
      });

      const { error } = await runCmd([]);
      expect(error).toBeUndefined();

      const opts = mockAddAssetsToGraph.mock.calls[0]![2] as Record<string, unknown>;
      expect('assetOutdir' in opts).toBe(false);
    });

    it('synthesizes the CDK app, then publishes assets for the auto-detected single stack', async () => {
      mockSynthesize.mockResolvedValue({
        stacks: [makeStack({ stackName: 'StackA' })],
        manifest: {},
        assemblyDir: '/tmp/cdk.out',
      });
      // Use the default addAssetsToGraph mock (populates graph with one node).

      const { error } = await runCmd([]);

      expect(error).toBeUndefined();
      expect(mockSynthesize).toHaveBeenCalledTimes(1);
      // Asset graph populated for the single stack.
      expect(mockAddAssetsToGraph).toHaveBeenCalledTimes(1);
      const call = mockAddAssetsToGraph.mock.calls[0]!;
      expect(call[1]).toBe('/tmp/cdk.out/StackA.assets.json');
      expect(call[2]).toEqual(
        expect.objectContaining({
          accountId: '111111111111',
          region: 'us-east-1',
          nodePrefix: 'StackA:',
        })
      );
      // executeNode is called for the single asset-publish node.
      expect(mockExecuteNode).toHaveBeenCalledTimes(1);
    });

    it('errors when --app cannot be resolved', async () => {
      mockResolveApp.mockReturnValue(undefined);

      const { error, exitCode } = await runCmd([]);
      expect(error).toBeDefined();
      expect(exitCode).toBe(1);
      expect(mockSynthesize).not.toHaveBeenCalled();
    });

    it('errors with helpful message when multiple stacks but none specified', async () => {
      mockSynthesize.mockResolvedValue({
        stacks: [makeStack({ stackName: 'StackA' }), makeStack({ stackName: 'StackB' })],
        manifest: {},
        assemblyDir: '/tmp/cdk.out',
      });

      const { error, exitCode } = await runCmd([]);
      expect(error).toBeDefined();
      expect(exitCode).toBe(1);
      // Synthesizer ran (we needed to know there were multiple stacks).
      expect(mockSynthesize).toHaveBeenCalledTimes(1);
      // But no asset work happened.
      expect(mockAddAssetsToGraph).not.toHaveBeenCalled();
    });

    it('selects all stacks with --all', async () => {
      mockSynthesize.mockResolvedValue({
        stacks: [
          makeStack({ stackName: 'StackA' }),
          makeStack({ stackName: 'StackB' }),
        ],
        manifest: {},
        assemblyDir: '/tmp/cdk.out',
      });
      // Override: each stack contributes zero assets — early return path.
      mockAddAssetsToGraph.mockReturnValue([]);

      await runCmd(['--all']);

      // addAssetsToGraph called once per stack (each with no assets in this case)
      expect(mockAddAssetsToGraph).toHaveBeenCalledTimes(2);
      const stacksHit = mockAddAssetsToGraph.mock.calls.map((c) => c[2].nodePrefix);
      expect(stacksHit).toEqual(['StackA:', 'StackB:']);
    });

    it('filters by a positional pattern', async () => {
      mockSynthesize.mockResolvedValue({
        stacks: [
          makeStack({ stackName: 'MyStage-Api', displayName: 'MyStage/Api' }),
          makeStack({ stackName: 'MyStage-Db', displayName: 'MyStage/Db' }),
          makeStack({ stackName: 'OtherStage-Api', displayName: 'OtherStage/Api' }),
        ],
        manifest: {},
        assemblyDir: '/tmp/cdk.out',
      });
      mockAddAssetsToGraph.mockReturnValue([]); // No assets needed for this test

      await runCmd(['MyStage/*']);

      const prefixes = mockAddAssetsToGraph.mock.calls.map((c) => c[2].nodePrefix);
      expect(prefixes).toEqual(['MyStage-Api:', 'MyStage-Db:']);
    });

    it('publishes both stacks a shared stackName selects, each to its own region (#5176)', async () => {
      mockSynthesize.mockResolvedValue({
        stacks: [
          makeStack({ stackName: 'Shared', displayName: 'UsEast/Api', region: 'us-east-1' }),
          makeStack({ stackName: 'Shared', displayName: 'UsWest/Api', region: 'us-west-2' }),
        ],
        manifest: {},
        assemblyDir: '/tmp/cdk.out',
      });
      mockAddAssetsToGraph.mockReturnValue([]);

      await runCmd(['Shared']);

      expect(mockAddAssetsToGraph.mock.calls.map((c) => c[2].region)).toEqual([
        'us-east-1',
        'us-west-2',
      ]);
    });

    it('errors when no stacks match the positional pattern', async () => {
      mockSynthesize.mockResolvedValue({
        stacks: [makeStack({ stackName: 'StackA' })],
        manifest: {},
        assemblyDir: '/tmp/cdk.out',
      });

      const { error, exitCode } = await runCmd(['DoesNotExist']);
      expect(error).toBeDefined();
      expect(exitCode).toBe(1);
      expect(mockAddAssetsToGraph).not.toHaveBeenCalled();
    });

    it('skips stacks without an asset manifest path silently', async () => {
      mockSynthesize.mockResolvedValue({
        stacks: [makeStack({ stackName: 'StackA', assetManifestPath: undefined })],
        manifest: {},
        assemblyDir: '/tmp/cdk.out',
      });

      const { error } = await runCmd([]);
      expect(error).toBeUndefined();
      // No graph work since no manifest.
      expect(mockAddAssetsToGraph).not.toHaveBeenCalled();
    });

    it('throws PartialFailureError (exit 2) when an asset node fails', async () => {
      mockSynthesize.mockResolvedValue({
        stacks: [makeStack({ stackName: 'StackA' })],
        manifest: {},
        assemblyDir: '/tmp/cdk.out',
      });
      // Default addAssetsToGraph mock populates one node; reject the
      // executeNode call so the WorkGraph rejects.
      mockExecuteNode.mockRejectedValueOnce(new Error('S3 upload failed'));

      const { error, exitCode } = await runCmd([]);

      // withErrorHandling intercepts PartialFailureError and uses its
      // exitCode (2). Our exit spy throws after recording the code.
      expect(error).toBeDefined();
      expect(exitCode).toBe(2);
      expect(mockExecuteNode).toHaveBeenCalled();
    });

    it('PartialFailureError is the exception class chosen for partial failures', async () => {
      // Sanity check that we are not accidentally throwing a plain Error.
      // PartialFailureError exit code is verified above; here we just ensure
      // it remains the canonical class so import refactors don't drift.
      expect(new PartialFailureError('x').exitCode).toBe(2);
    });

    it('accepts --region without a deprecation warning (issue #6504)', async () => {
      mockSynthesize.mockResolvedValue({
        stacks: [makeStack({ stackName: 'StackA' })],
        manifest: {},
        assemblyDir: '/tmp/cdk.out',
      });
      mockAddAssetsToGraph.mockReturnValue([]); // shortcut: no assets

      const { stderr, error } = await runCmd(['--region', 'us-east-1']);
      expect(error).toBeUndefined();
      expect(stderr).not.toMatch(/deprecat/i);
    });
  });

  describe('asset-mode redirection (#1002 PR 2)', () => {
    const CDK_BUCKET = 'cdk-hnb659fds-assets-111111111111-us-east-1';
    const CDKD_BUCKET = 'cdkd-assets-111111111111-us-east-1';

    function publishableManifest() {
      return {
        version: '38.0.0',
        files: {
          aaaa1111: {
            displayName: 'Code',
            source: { path: 'asset.aaaa1111', packaging: 'zip' },
            destinations: { d1: { bucketName: CDK_BUCKET, objectKey: 'aaaa1111.zip' } },
          },
        },
        dockerImages: {},
      };
    }

    // NOTE: per-test stubs below use *Once variants. `mockReset: true`
    // resets every mock before each test, so neither form leaks into a later
    // test; *Once keeps each stub scoped to the one call it describes.
    it('passes the §6 redirect table to addAssetsToGraph in cdkd-assets mode', async () => {
      mockResolveStateBucketWithDefault.mockResolvedValueOnce('test-bucket');
      mockLoadPublishableManifest.mockReturnValueOnce(publishableManifest());
      mockModeResolve.mockResolvedValueOnce({
        mode: 'cdkd-assets',
        marker: {
          assetBucket: CDKD_BUCKET,
          containerRepo: 'cdkd-container-assets-111111111111-us-east-1',
          assetSupportVersion: 1,
          createdAt: '2026-07-15T00:00:00.000Z',
        },
      });
      mockSynthesize.mockResolvedValue({
        stacks: [makeStack({ stackName: 'StackA' })],
        manifest: {},
        assemblyDir: '/tmp/cdk.out',
      });

      const { error } = await runCmd([]);
      expect(error).toBeUndefined();
      expect(mockModeResolve).toHaveBeenCalledWith('us-east-1');
      const opts = mockAddAssetsToGraph.mock.calls[0]![2] as {
        redirect?: { buckets: Map<string, string> };
      };
      expect(opts.redirect).toBeDefined();
      expect(opts.redirect!.buckets.get(CDK_BUCKET)).toBe(CDKD_BUCKET);
    });

    it('hands the RAW region spelling to the marker resolver, and the folded one to everything else', async () => {
      // Issues #2065 / #2021. `AssetModeResolver.resolve` is the ONE consumer
      // that must still see the user's exact spelling: it probes the canonical
      // marker key first and the raw one second, and that second probe exists
      // to find a key an unfolded `cdkd bootstrap` wrote (#1820). Everything
      // else - the redirect map, the publish nodes' client region - must get
      // the folded spelling.
      //
      // Without this the raw capture is dead code: reverting
      // `resolve(stack.region || rawBaseRegion)` to `resolve(assetRegion)`
      // leaves every other assertion in this file green, because they all run
      // with an already-canonical region where the two spellings coincide.
      mockLoadPublishableManifest.mockReturnValueOnce(publishableManifest());
      mockResolveStateBucketWithDefault.mockResolvedValueOnce('cdkd-state-111111111111');
      mockModeResolve.mockResolvedValueOnce({
        mode: 'cdkd-assets',
        marker: {
          assetBucket: CDKD_BUCKET,
          containerRepo: 'cdkd-container-assets-111111111111-us-east-1',
          assetSupportVersion: 1,
          createdAt: '2026-07-15T00:00:00.000Z',
        },
      });
      // An ENV-AGNOSTIC stack, which is the CDK default and the only shape
      // where this matters: `stack.region` comes from the Cloud Assembly and is
      // always canonical, so a stack with `env.region` pinned never reaches the
      // `|| rawBaseRegion` fallback at all. The first draft of this test used
      // the default fixture (region `'us-east-1'`) and passed against BOTH the
      // raw and the folded plumbing - a fixture that pinned the value under
      // test.
      mockSynthesize.mockResolvedValue({
        stacks: [makeStack({ stackName: 'StackA', region: undefined })],
        manifest: {},
        assemblyDir: '/tmp/cdk.out',
      });

      const { error } = await runCmd(['--region', 'US-EAST-1']);
      expect(error).toBeUndefined();
      // RAW to the marker probe...
      expect(mockModeResolve).toHaveBeenCalledWith('US-EAST-1');
      // ...FOLDED to the publish nodes.
      const opts = mockAddAssetsToGraph.mock.calls[0]![2] as { region?: string };
      expect(opts.region).toBe('us-east-1');
    });

    it('publishes verbatim (no redirect) when no state bucket is resolvable', async () => {
      // Default mockResolveStateBucketWithDefault rejects = never bootstrapped.
      mockLoadPublishableManifest.mockReturnValueOnce(publishableManifest());
      mockSynthesize.mockResolvedValue({
        stacks: [makeStack({ stackName: 'StackA' })],
        manifest: {},
        assemblyDir: '/tmp/cdk.out',
      });

      const { error } = await runCmd([]);
      expect(error).toBeUndefined();
      expect(mockModeResolve).not.toHaveBeenCalled();
      const opts = mockAddAssetsToGraph.mock.calls[0]![2] as { redirect?: unknown };
      expect(opts.redirect).toBeUndefined();
    });

    it('publishes verbatim under --use-cdk-bootstrap-assets (no marker probe at all)', async () => {
      // No manifest stub: the opt-out path must never even load the manifest.
      mockSynthesize.mockResolvedValue({
        stacks: [makeStack({ stackName: 'StackA' })],
        manifest: {},
        assemblyDir: '/tmp/cdk.out',
      });

      const { error } = await runCmd(['--use-cdk-bootstrap-assets']);
      expect(error).toBeUndefined();
      expect(mockResolveStateBucketWithDefault).not.toHaveBeenCalled();
      const opts = mockAddAssetsToGraph.mock.calls[0]![2] as { redirect?: unknown };
      expect(opts.redirect).toBeUndefined();
    });
  });
});

// go-to-k/cdkd#5807: a failed context lookup blocks only the stacks it publishes.
describe('cdkd publish-assets and a failed context lookup (go-to-k/cdkd#5807)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockResolveApp.mockReset();
    mockResolveApp.mockReturnValue('node app.ts');
    mockStsSend.mockResolvedValue({ Account: '111111111111' });
    mockExecuteNode.mockResolvedValue(undefined);
    primeAddAssetsToGraph();
    mockSynthesize.mockResolvedValue({
      stacks: [
        makeStack({ stackName: 'Other' }),
        makeStack({
          stackName: 'Asking',
          messages: [{ level: 'error', path: '/Asking', message: 'AccessDenied' }],
        }),
      ],
      manifest: {},
      assemblyDir: '/tmp/cdk.out',
      failedLookups: [{ key: 'ssm:k', error: 'AccessDenied' }],
    });
  });

  it('refuses a selection holding the stack that asked, before publishing', async () => {
    const { exitCode } = await runCmd(['Asking']);

    expect(exitCode).toBe(1);
    expect(mockSynthesize.mock.calls[0]![0]).toMatchObject({ failedLookupsCheckedByCaller: true });
    const reported = mockLoggerError.mock.calls.map((c) => String(c[0])).join('\n');
    expect(reported).toContain('Context lookup failed: ssm:k: AccessDenied');
    expect(mockStsSend).not.toHaveBeenCalled();
    expect(mockAddAssetsToGraph).not.toHaveBeenCalled();
    expect(mockExecuteNode).not.toHaveBeenCalled();
  });

  it('publishes a stack that did not ask', async () => {
    const { error, exitCode } = await runCmd(['Other']);

    expect(error).toBeUndefined();
    expect(exitCode).toBeUndefined();
    expect(mockAddAssetsToGraph).toHaveBeenCalled();
  });
});
