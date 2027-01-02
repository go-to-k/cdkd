import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { stripVTControlCharacters } from 'node:util';
import { DeployCancelledError } from '../../../src/utils/error-handler.js';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { stageLoadError } from '../../../src/synthesis/failed-stages.js';


/**
 * go-to-k/cdkd#8870: the deploy command hands each stack's ledger of cdkd-asset-storage assets
 * (work-graph.ts) to its engine (stack-deploy.ts), uploaded and `--skip-assets` runs alike.
 */
const errorSpy = vi.hoisted(() => vi.fn());
/** Observable so the RUN_FINISHED result can be asserted, not just the exit code. */
const runOutcomeSpy = vi.hoisted(() => vi.fn());
const warnSpy = vi.hoisted(() => vi.fn());
const infoSpy = vi.hoisted(() => vi.fn());
const debugSpy = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    setLevel: vi.fn(),
    debug: debugSpy,
    info: infoSpy,
    warn: warnSpy,
    error: errorSpy,
    child: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  }),
}));

vi.mock('@aws-sdk/client-sts', () => ({
  STSClient: vi.fn(() => ({
    send: vi.fn(async () => ({ Account: '111122223333' })),
    destroy: vi.fn(),
  })),
  GetCallerIdentityCommand: vi.fn(),
}));

vi.mock('../../../src/cli/config-loader.js', () => ({
  loadCdkJson: vi.fn(() => null),
  resolveApp: vi.fn(() => 'fake-app-cmd'),
  resolveCaptureObservedState: vi.fn(() => false),
  resolveUpdatePolicy: vi.fn(() => undefined),
  resolveAutoAssetStorage: vi.fn(() => false),
  resolveSkipPrefix: vi.fn(() => false),
  resolveStateBucketWithDefaultAndSource: vi.fn(async () => ({
    bucket: 'test-bucket',
    source: 'default',
  })),
  stateBucketExistenceConfirmed: vi.fn(() => true),
  resolveUseCdkBootstrapAssets: vi.fn(() => false),
  warnDeprecatedNoPrefixCliFlag: vi.fn(),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(() => ({
    get s3() {
      return {};
    },
    destroy: vi.fn(),
  })),
  setAwsClients: vi.fn(),
  getAwsClients: vi.fn(() => ({ destroy: vi.fn() })),
  // The per-stack scope is irrelevant here; run the stack body directly.
  runWithStackAwsClients: vi.fn((_clients: unknown, fn: () => unknown) => fn()),
}));

vi.mock('../../../src/utils/role-arn.js', () => ({
  applyRoleArnIfSet: vi.fn(async () => undefined),
}));

vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    verifyBucketExists: vi.fn(async () => undefined),
    listStacks: vi.fn(async () => []),
    getState: vi.fn(async () => null),
  })),
}));

vi.mock('../../../src/state/export-index-store.js', () => ({
  ExportIndexStore: vi.fn(() => ({})),
}));

vi.mock('../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    acquireLock: vi.fn().mockResolvedValue(true),
    releaseLock: vi.fn(),
    settleDeferredPurges: vi.fn().mockResolvedValue(undefined),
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

vi.mock('../../../src/provisioning/resource-timeout-registry.js', () => ({
  setResolvedResourceTimeouts: vi.fn(),
}));

vi.mock('../../../src/provisioning/nested-stack-context.js', () => ({
  withNestedStackContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
}));

vi.mock('../../../src/analyzer/dag-builder.js', () => ({
  DagBuilder: vi.fn(() => ({})),
}));

vi.mock('../../../src/analyzer/diff-calculator.js', () => ({
  DiffCalculator: vi.fn(() => ({})),
}));

// Hoisted so the OPTIONS the command passes are observable, not just the
// returned node ids: the `assetOutdir` containment bound
// (go-to-k/cdkd#3489) is wired here and nowhere else on the deploy path.
const addAssetsToGraphMock = vi.hoisted(() => vi.fn(() => [] as string[]));
vi.mock('../../../src/assets/asset-publisher.js', () => ({
  AssetPublisher: vi.fn(() => ({
    addAssetsToGraph: addAssetsToGraphMock,
    executeNode: vi.fn(async () => undefined),
  })),
}));

/**
 * Hoisted so the ARGUMENT is observable, not just the returned mode. Issue
 * #2065: `deploy.ts` must hand this resolver the user's RAW region spelling
 * (its second marker probe is what finds a key an unfolded `cdkd bootstrap`
 * wrote) while every other consumer gets the folded one.
 */
const modeResolveSpy = vi.hoisted(() => vi.fn(async () => ({ mode: 'legacy' })));
const loadPublishableManifestMock = vi.hoisted(() => vi.fn(() => null as unknown));

vi.mock('../../../src/assets/asset-storage.js', () => ({
  AssetModeResolver: vi.fn(() => ({ resolve: modeResolveSpy })),
}));

vi.mock('../../../src/assets/asset-redirect.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, loadPublishableAssetManifest: loadPublishableManifestMock };
});

vi.mock('../../../src/cli/commands/prefix-migration-check.js', () => ({
  createPrefixMigrationGate: vi.fn(() => undefined),
}));

vi.mock('../../../src/cli/commands/deployment-events-run.js', () => ({
  startRunRecorder: vi.fn(() => undefined),
  recordRunOutcome: runOutcomeSpy,
  recordRunFailed: vi.fn(),
}));

/**
 * Per-stack deploy results the mocked engine hands back, keyed by stack name.
 * Set by each test before `runDeploy`.
 */
const engineResults = vi.hoisted(
  () =>
    new Map<
      string,
      {
        deleteSkipped: number;
        updatePartial: number;
        nestedUpdatePartial?: number;
        updated?: number;
        crossPrefixKept?: number;
      }
    >()
);

/** Stack names whose deploy should throw, for the failure-precedence case. */
const failingStacks = vi.hoisted(() => new Set<string>());

/** Stack names whose deploy should unwind as a user cancellation. */
const cancelledStacks = vi.hoisted(() => new Set<string>());

vi.mock('../../../src/deployment/deploy-engine.js', () => ({
  DeployEngine: vi.fn(() => ({
    deploy: vi.fn(async (stackName: string) => {
      if (cancelledStacks.has(stackName)) {
        throw new DeployCancelledError(`cancelled ${stackName}`);
      }
      if (failingStacks.has(stackName)) {
        throw new Error(`synthetic provisioning failure in ${stackName}`);
      }
      const counts = engineResults.get(stackName) ?? { deleteSkipped: 0, updatePartial: 0 };
      return {
        stackName,
        created: 1,
        updated: counts.updated ?? 0,
        deleted: 0,
        deleteSkipped: counts.deleteSkipped,
        updatePartial: counts.updatePartial,
        ...(counts.nestedUpdatePartial !== undefined && {
          nestedUpdatePartial: counts.nestedUpdatePartial,
        }),
        ...(counts.crossPrefixKept !== undefined && { crossPrefixKept: counts.crossPrefixKept }),
        unchanged: 0,
        durationMs: 10,
        outputs: {},
        attributeFallbackCount: 0,
      };
    }),
  })),
}));

const synthStacks = vi.hoisted(() => ({ value: [] as unknown[] }));
/** An error synthesis raises, e.g. a Stage that failed to load (go-to-k/cdkd#3507). */
const synthError = vi.hoisted(() => ({ value: undefined as Error | undefined }));

vi.mock('../../../src/synthesis/synthesizer.js', () => ({
  Synthesizer: vi.fn(() => ({
    synthesize: vi.fn(async () => {
      if (synthError.value) throw synthError.value;
      return { stacks: synthStacks.value };
    }),
    expandMacrosForStacks: vi.fn(async () => undefined),
  })),
  synthesisStatusMessage: vi.fn((_app: string, msg: string) => msg),
}));

vi.mock('../../../src/synthesis/stack-messages.js', () => ({
  processStackMessages: vi.fn(),
}));

function makeStack(stackName: string, overrides: Record<string, unknown> = {}) {
  return {
    stackName,
    displayName: stackName,
    artifactId: stackName,
    template: { Resources: {} },
    dependencyNames: [], dependencyIds: [],
    region: 'us-east-1',
    ...overrides,
  };
}

/**
 * Drive the real deploy command and return the code it exited with.
 *
 * `process.exit` is replaced with a throw so the run unwinds at exactly the
 * point the real CLI would terminate; `undefined` means the command returned
 * without calling `process.exit` at all, which is the success path.
 */
async function runDeploy(argv: string[]): Promise<number | undefined> {
  const { createDeployCommand } = await import('../../../src/cli/commands/deploy.js');
  let exitCode: number | undefined;
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    exitCode = code;
    throw new Error('__process_exit__');
  }) as never);
  try {
    // Commander's `parseAsync` expects argv WITHOUT the leading subcommand
    // name when the command object is parsed directly.
    await createDeployCommand().parseAsync(['node', 'cdkd', ...argv]);
  } catch (err) {
    if (!(err instanceof Error) || err.message !== '__process_exit__') throw err;
  } finally {
    exitSpy.mockRestore();
  }
  return exitCode;
}

const HASH = 'c'.repeat(64);
const MARKER = { assetBucket: 'cdkd-assets-bucket', containerRepo: 'cdkd-container-assets' };
const manifest = {
  version: '36.0.0',
  files: {
    [HASH]: {
      source: { path: `asset.${HASH}`, packaging: 'zip' },
      destinations: {
        d: {
          bucketName: 'cdk-hnb659fds-assets-${AWS::AccountId}-${AWS::Region}',
          objectKey: `${HASH}.zip`,
        },
      },
    },
  },
};

describe('the used-asset ledger reaches the deploy engine (go-to-k/cdkd#8870)', () => {
  beforeEach(() => {
    engineResults.clear();
    synthStacks.value = [makeStack('StackA', { assetManifestPath: '/cdk.out/StackA.assets.json' })];
    synthError.value = undefined;
    modeResolveSpy.mockImplementation(async () => ({ mode: 'cdkd-assets', marker: MARKER }) as never);
    loadPublishableManifestMock.mockImplementation(() => manifest);
    process.env['CDKD_NO_LIVE'] = '1';
  });

  afterEach(() => {
    vi.clearAllMocks();
    delete process.env['CDKD_NO_LIVE'];
  });

  it.each([
    ['a publishing run', [] as string[], false],
    ['a --skip-assets run', ['--skip-assets'], true],
  ])('%s passes every asset in cdkd asset storage', async (_label, flags, skipped) => {
    await runDeploy(['--yes', ...flags]);
    const engineCtor = vi.mocked(DeployEngine);
    expect(engineCtor).toHaveBeenCalledOnce();
    const options = engineCtor.mock.calls[0]![5] as {
      usedAssets?: { assets: unknown[]; publishSkipped: boolean };
    };
    expect(options.usedAssets?.assets).toEqual([
      { kind: 'file', bucket: MARKER.assetBucket, key: `${HASH}.zip`, region: 'us-east-1' },
    ]);
    expect(options.usedAssets?.publishSkipped).toBe(skipped);
  });

  it('passes no ledger for a stack publishing to CDK bootstrap storage', async () => {
    modeResolveSpy.mockImplementation(async () => ({ mode: 'legacy' }) as never);
    await runDeploy(['--yes']);
    const options = vi.mocked(DeployEngine).mock.calls[0]![5] as { usedAssets?: unknown };
    expect(options.usedAssets).toBeUndefined();
  });
});
